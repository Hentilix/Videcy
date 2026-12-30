import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createVidecyApp, type VidecyApp } from "../src/server/app";
import { isHighRiskToolCall } from "../src/core/kernel";
import pluginForge from "../plugins/plugin-forge";
import agentPresets from "../plugins/agent-presets";

let tempDirs: string[] = [];
let apps: VidecyApp[] = [];

async function setupApp() {
  const root = mkdtempSync(join(tmpdir(), "videcy-creator-forge-"));
  tempDirs.push(root);
  const pluginsDir = join(root, "plugins");
  const userPluginsDir = join(root, "user-plugins");
  const app = await createVidecyApp({
    cwd: root,
    pluginsDir,
    userPluginsDir,
    dbPath: join(root, "videcy.db"),
    watchPlugins: false,
  });
  apps.push(app);
  await app.kernel.mountPlugin(agentPresets);
  await app.kernel.mountPlugin(pluginForge);
  return { root, pluginsDir, userPluginsDir, app };
}

afterEach(async () => {
  while (apps.length) {
    await apps.pop()!.close();
  }
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const execCtx = (cwd: string) => ({
  sessionId: "creator-test",
  cwd,
  signal: new AbortController().signal,
});

describe("Creator Mode, videcy_inspect, Directory/Polyglot Plugins & Git Rollback", () => {
  test("exposes builtin creator preset and classifies mutating vs read-only forge tools", async () => {
    const { app } = await setupApp();
    const presets = app.kernel.listPresets();
    const creator = presets.find((p) => p.id === "creator");
    expect(creator).toBeDefined();
    expect(creator?.name).toBe("创造模式");
    expect(creator?.instructions).toContain("videcy_inspect");

    for (const mutating of [
      "plugin_forge_dir_install",
      "plugin_forge_dir_delete",
      "plugin_forge_git_rollback",
      "plugin_forge_git_sync",
    ]) {
      expect(isHighRiskToolCall(mutating, {})).toBe(true);
    }
    for (const readOnly of ["videcy_inspect", "plugin_forge_dir_verify", "plugin_forge_git_status"]) {
      expect(isHighRiskToolCall(readOnly, {})).toBe(false);
    }
  });

  test("videcy_inspect returns compact summary and filtered runtime sections", async () => {
    const { root, app } = await setupApp();
    const summaryRes = await app.kernel.callTool("videcy_inspect", {}, execCtx(root));
    expect(summaryRes.isError).toBeFalsy();
    const summary = JSON.parse(summaryRes.output);
    expect(summary.counts.services).toBeGreaterThan(0);
    expect(summary.counts.presets).toBeGreaterThanOrEqual(3);
    expect(summary.gitRepoReady).toBe(true);

    const servicesRes = await app.kernel.callTool(
      "videcy_inspect",
      { section: "services", name: "plugin" },
      execCtx(root),
    );
    expect(JSON.parse(servicesRes.output).services).toContain("plugin-host");

    const sdkRes = await app.kernel.callTool("videcy_inspect", { section: "sdk" }, execCtx(root));
    const sdk = JSON.parse(sdkRes.output).sdkGuide;
    expect(sdk.directoryManifestSchema.scope).toContain("on-demand");
  });

  test("directory prompt plugins support both on-demand lazy tool and standalone mode preset", async () => {
    const { root, app } = await setupApp();

    // 1. On-demand prompt plugin
    const onDemandRes = await app.kernel.callTool(
      "plugin_forge_dir_install",
      {
        slug: "code-critic",
        manifest: {
          name: "user:code-critic",
          description: "Quick code review checklist",
          scope: "on-demand",
          entry: "prompt.md",
        },
        files: {
          "prompt.md": "# Code Critic\nCheck edge cases, error handling, and performance.",
        },
      },
      execCtx(root),
    );
    expect(onDemandRes.isError).toBeFalsy();
    const onDemandData = JSON.parse(onDemandRes.output);
    expect(onDemandData.ok).toBe(true);
    expect(onDemandData.capabilities.tools).toContain("use_code_critic");
    expect(onDemandData.git?.committed).toBe(true);

    const invoked = await app.kernel.callTool("use_code_critic", {}, execCtx(root));
    expect(invoked.output).toContain("Check edge cases");

    // 2. Standalone mode prompt plugin
    const modeRes = await app.kernel.callTool(
      "plugin_forge_dir_install",
      {
        slug: "paper-review",
        manifest: {
          name: "user:paper-review",
          description: "Peer-anchored paper review mode",
          scope: "mode",
          entry: "prompt.md",
          mode: { id: "paper-review", name: "论文预审" },
        },
        files: {
          "prompt.md": "You are a rigorous conference reviewer. Check novelty and proofs.",
        },
      },
      execCtx(root),
    );
    expect(modeRes.isError).toBeFalsy();
    const modeData = JSON.parse(modeRes.output);
    expect(modeData.capabilities.presets).toContain("paper-review");
    expect(app.kernel.listPresets().some((p) => p.id === "paper-review" && p.name === "论文预审")).toBe(true);
  });

  test("polyglot stdio JSON script plugin executes real external runtime and rejects missing runtime", async () => {
    const { root, app } = await setupApp();

    // Missing runtime rejected during verify
    const badVerify = await app.kernel.callTool(
      "plugin_forge_dir_verify",
      {
        slug: "missing-rt",
        manifest: {
          name: "user:missing-rt",
          entry: "run.xyz",
          runtime: "nonexistent-runtime-xyz-999",
        },
        files: { "run.xyz": "echo hi" },
      },
      execCtx(root),
    );
    expect(badVerify.isError).toBe(true);
    expect(badVerify.output).toContain("not found in PATH");

    // Real bash or python3 script plugin
    const hasPython = Boolean(Bun.which("python3"));
    const scriptManifest = hasPython
      ? {
          name: "user:py-adder",
          description: "Add two numbers using Python3 stdio JSON",
          entry: "main.py",
          language: "python",
          parameters: {
            type: "object",
            properties: { a: { type: "number" }, b: { type: "number" } },
            required: ["a", "b"],
          },
        }
      : {
          name: "user:sh-echo",
          description: "Echo input via bash",
          entry: "main.sh",
          language: "bash",
        };
    const scriptFiles = hasPython
      ? {
          "main.py": [
            "import json, sys",
            "req = json.load(sys.stdin)",
            "a = req['args'].get('a', 0)",
            "b = req['args'].get('b', 0)",
            "print(json.dumps({'output': f'sum={a + b}', 'isError': False}))",
          ].join("\n"),
        }
      : {
          "main.sh": "cat >/dev/null; echo '{\"output\":\"sum=42\",\"isError\":false}'",
        };

    const installRes = await app.kernel.callTool(
      "plugin_forge_dir_install",
      { slug: "polyglot-calc", manifest: scriptManifest, files: scriptFiles },
      execCtx(root),
    );
    expect(installRes.isError).toBeFalsy();
    const callRes = await app.kernel.callTool("polyglot_calc", { a: 19, b: 23 }, execCtx(root));
    expect(callRes.isError).toBeFalsy();
    expect(callRes.output).toBe("sum=42");
  });

  test("directory TS plugin supports Git auto-commit, history inspection, and rollback with hot-reload", async () => {
    const { root, app } = await setupApp();

    const makeTs = (version: string) => `
export default {
  name: "user:versioned-greeter",
  description: "Greeter ${version}",
  setup(ctx) {
    ctx.registerTool({
      name: "versioned_greet",
      description: "Return greeter version",
      parameters: { type: "object", properties: {} },
      execute() {
        return { output: "hello-${version}" };
      },
    });
  },
};
`;

    // Install v1
    const v1Res = await app.kernel.callTool(
      "plugin_forge_dir_install",
      {
        slug: "versioned-greeter",
        manifest: { name: "user:versioned-greeter", entry: "index.ts", language: "typescript" },
        files: { "index.ts": makeTs("v1") },
        commitMessage: "feat: greeter v1",
      },
      execCtx(root),
    );
    expect(v1Res.isError).toBeFalsy();
    const v1Hash = JSON.parse(v1Res.output).git?.commit;
    expect(typeof v1Hash).toBe("string");
    expect((await app.kernel.callTool("versioned_greet", {}, execCtx(root))).output).toBe("hello-v1");

    // Upgrade to v2
    const v2Res = await app.kernel.callTool(
      "plugin_forge_dir_install",
      {
        slug: "versioned-greeter",
        manifest: { name: "user:versioned-greeter", entry: "index.ts", language: "typescript" },
        files: { "index.ts": makeTs("v2") },
        commitMessage: "feat: greeter v2",
      },
      execCtx(root),
    );
    expect(v2Res.isError).toBeFalsy();
    expect((await app.kernel.callTool("versioned_greet", {}, execCtx(root))).output).toBe("hello-v2");

    // Inspect Git history
    const gitStatus = await app.kernel.callTool(
      "plugin_forge_git_status",
      { slug: "versioned-greeter" },
      execCtx(root),
    );
    const gitData = JSON.parse(gitStatus.output);
    expect(gitData.ok).toBe(true);
    expect(gitData.commits.length).toBeGreaterThanOrEqual(2);

    // Rollback to v1 and verify live hot-reload
    const rollbackRes = await app.kernel.callTool(
      "plugin_forge_git_rollback",
      { slug: "versioned-greeter", commit: v1Hash },
      execCtx(root),
    );
    expect(rollbackRes.isError).toBeFalsy();
    expect((await app.kernel.callTool("versioned_greet", {}, execCtx(root))).output).toBe("hello-v1");

    // Delete plugin cleanly
    const delRes = await app.kernel.callTool("plugin_forge_dir_delete", { slug: "versioned-greeter" }, execCtx(root));
    expect(delRes.isError).toBeFalsy();
    expect(app.kernel.listTools().some((t) => t.name === "versioned_greet")).toBe(false);
  });
});
