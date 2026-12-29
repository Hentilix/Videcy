import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createVidecyApp, type VidecyApp } from "../src/server/app";

interface MockRequestBody {
  model: string;
  messages: Array<{
    role: string;
    content?: string | null;
    tool_call_id?: string;
    tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }>;
  }>;
  tools?: Array<{ type: string; function: { name: string; description: string; parameters: Record<string, unknown> } }>;
  tool_choice?: string;
}

function sseResponse(frames: Array<Record<string, unknown> | "[DONE]">): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) {
        const line = frame === "[DONE]" ? "data: [DONE]\n\n" : `data: ${JSON.stringify(frame)}\n\n`;
        controller.enqueue(encoder.encode(line));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream; charset=utf-8" },
  });
}

function parseSseEvents(text: string): Array<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) continue;
    const payload = trimmed.slice(5).trim();
    if (!payload) continue;
    try {
      events.push(JSON.parse(payload) as Record<string, unknown>);
    } catch {
      // ignore non-JSON
    }
  }
  return events;
}

function toolCtx(cwd: string) {
  return {
    sessionId: "test-session",
    cwd,
    signal: new AbortController().signal,
  };
}

const DEMO_PLUGIN_SOURCE = `
export default {
  name: "user:demo",
  description: "Demo forged plugin with tool, command, and route",
  setup(ctx) {
    ctx.registerTool({
      name: "demo_echo",
      description: "Echo input text",
      parameters: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
      },
      execute(args) {
        return { output: "echo:" + String(args.text ?? "") };
      },
    });
    ctx.registerCommand({
      name: "demo",
      description: "Demo forged command",
      run(args) {
        return "demo-cmd:" + args.trim();
      },
    });
    ctx.registerRoute({
      method: "GET",
      path: "/ping",
      handler() {
        return new Response(JSON.stringify({ ok: true, from: "user:demo" }), {
          headers: { "Content-Type": "application/json" },
        });
      },
    });
  },
};
`;

const LUCKY_CALC_SOURCE = `
export default {
  name: "user:lucky-calc",
  description: "Doubles a lucky number",
  setup(ctx) {
    ctx.registerTool({
      name: "lucky_double",
      description: "Double a number n",
      parameters: {
        type: "object",
        properties: { n: { type: "number" } },
        required: ["n"],
      },
      execute(args) {
        const n = Number(args.n ?? 0);
        return { output: String(n * 2) };
      },
    });
  },
};
`;

describe("Self-Extending Plugin Forge (offline)", () => {
  let rootDir: string;
  let pluginsDir: string;
  let workspaceDir: string;
  let app: VidecyApp | undefined;
  let server: ReturnType<typeof Bun.serve> | undefined;
  let origBaseUrl: string | undefined;
  let origApiKey: string | undefined;

  beforeEach(async () => {
    rootDir = mkdtempSync(join(tmpdir(), "videcy-forge-test-"));
    pluginsDir = join(rootDir, "plugins");
    workspaceDir = join(rootDir, "workspace");
    mkdirSync(pluginsDir, { recursive: true });
    mkdirSync(workspaceDir, { recursive: true });

    // Copy real plugin-forge.ts and slash-commands.ts into isolated temp pluginsDir
    copyFileSync(resolve("plugins/plugin-forge.ts"), join(pluginsDir, "plugin-forge.ts"));
    copyFileSync(resolve("plugins/slash-commands.ts"), join(pluginsDir, "slash-commands.ts"));

    origBaseUrl = process.env.DEEPSEEK_BASE_URL;
    origApiKey = process.env.DEEPSEEK_API_KEY;

    app = await createVidecyApp({
      cwd: workspaceDir,
      pluginsDir,
      dbPath: ":memory:",
      watchPlugins: false,
    });
  });

  afterEach(async () => {
    if (server) {
      server.stop(true);
      server = undefined;
    }
    if (app) {
      await app.close();
      app = undefined;
    }
    if (origBaseUrl === undefined) delete process.env.DEEPSEEK_BASE_URL;
    else process.env.DEEPSEEK_BASE_URL = origBaseUrl;
    if (origApiKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = origApiKey;
    rmSync(rootDir, { recursive: true, force: true });
  });

  test("list / read / verify / install full lifecycle mounts tool, command, and route live", async () => {
    const ctx = toolCtx(workspaceDir);

    // 1. plugin_forge_list
    const listRes = await app!.kernel.callTool("plugin_forge_list", {}, ctx);
    expect(listRes.isError).toBeFalsy();
    const listData = JSON.parse(listRes.output);
    expect(listData.pluginsDir).toBe(pluginsDir);
    expect(listData.forgeConfig.enabled).toBe(true);
    expect(listData.forgeConfig.allowOverwriteBuiltin).toBe(false);
    expect(listData.files.map((f: { filename: string }) => f.filename)).toEqual([
      "plugin-forge.ts",
      "slash-commands.ts",
    ]);
    expect(listData.capabilities.tools).toContain("plugin_forge_install");
    expect(listData.sdkGuide?.starterTemplate).toContain("VidecyPlugin");

    const listNoTpl = await app!.kernel.callTool("plugin_forge_list", { includeTemplate: false }, ctx);
    expect(JSON.parse(listNoTpl.output).sdkGuide).toBeUndefined();

    // 2. plugin_forge_read
    const readRes = await app!.kernel.callTool("plugin_forge_read", { filename: "slash-commands.ts" }, ctx);
    expect(readRes.isError).toBeFalsy();
    const readData = JSON.parse(readRes.output);
    expect(readData.filename).toBe("slash-commands.ts");
    expect(readData.protected).toBe(true);
    expect(readData.source).toContain("user:slash-commands");

    // 3. plugin_forge_verify (zero disk side effects)
    const verifyRes = await app!.kernel.callTool(
      "plugin_forge_verify",
      { filename: "user-demo.ts", source: DEMO_PLUGIN_SOURCE },
      ctx,
    );
    expect(verifyRes.isError).toBeFalsy();
    const verifyData = JSON.parse(verifyRes.output);
    expect(verifyData.ok).toBe(true);
    expect(verifyData.pluginName).toBe("user:demo");
    expect(verifyData.capabilities.tools).toEqual(["demo_echo"]);
    expect(verifyData.capabilities.commands).toEqual(["demo"]);
    expect(verifyData.capabilities.routes).toEqual(["GET /api/ext/user:demo/ping"]);
    expect(existsSync(join(pluginsDir, "user-demo.ts"))).toBe(false);

    // 4. plugin_forge_install -> writes & hot-reloads
    const installRes = await app!.kernel.callTool(
      "plugin_forge_install",
      { filename: "user-demo.ts", source: DEMO_PLUGIN_SOURCE },
      ctx,
    );
    expect(installRes.isError).toBeFalsy();
    const installData = JSON.parse(installRes.output);
    expect(installData.ok).toBe(true);
    expect(installData.pluginName).toBe("user:demo");
    expect(installData.status).toBe("loaded");
    expect(existsSync(join(pluginsDir, "user-demo.ts"))).toBe(true);

    // Immediately verify tool, command, and route are live
    const toolRes = await app!.kernel.callTool("demo_echo", { text: "hello" }, ctx);
    expect(toolRes.isError).toBeFalsy();
    expect(toolRes.output).toBe("echo:hello");

    const cmd = app!.kernel.listCommands().find((c) => c.name === "demo");
    expect(cmd).toBeDefined();
    expect(await cmd!.run("world", { sessionId: "s1", cwd: workspaceDir, kernel: app!.kernel })).toBe("demo-cmd:world");

    const routeRes = await app!.fetch(new Request("http://localhost/api/ext/user:demo/ping"));
    expect(routeRes.status).toBe(200);
    expect(await routeRes.json()).toEqual({ ok: true, from: "user:demo" });
  });

  test("blocks syntax error, missing setup, and runtime throw in sandbox without writing to disk", async () => {
    const ctx = toolCtx(workspaceDir);
    const badDrafts = [
      { filename: "bad-syntax.ts", source: "export default { name: 'user:bad', setup( { ;;; }" },
      { filename: "no-setup.ts", source: "export default { name: 'user:nosetup' };" },
      {
        filename: "boom.ts",
        source: `export default { name: "user:boom", setup() { throw new Error("kaboom in setup"); } };`,
      },
    ];

    for (const draft of badDrafts) {
      const res = await app!.kernel.callTool("plugin_forge_install", draft, ctx);
      expect(res.isError).toBe(true);
      const parsed = JSON.parse(res.output);
      expect(parsed.ok).toBe(false);
      expect(parsed.stage).toBe("verify");
      expect(existsSync(join(pluginsDir, draft.filename))).toBe(false);
    }
  });

  test("automatically rolls back to v1 when overwriting an existing user plugin fails hot-reload", async () => {
    const ctx = toolCtx(workspaceDir);
    const v1Source = `
export default {
  name: "user:calc",
  setup(ctx) {
    ctx.registerTool({
      name: "calc_v1",
      description: "v1 calc",
      parameters: { type: "object" },
      execute: () => ({ output: "v1-ok" }),
    });
    ctx.registerCommand({
      name: "calcv1",
      description: "v1 cmd",
      run: () => "calcv1-ok",
    });
  },
};
`;
    const installV1 = await app!.kernel.callTool(
      "plugin_forge_install",
      { filename: "user-calc.ts", source: v1Source },
      ctx,
    );
    expect(installV1.isError).toBeFalsy();
    expect((await app!.kernel.callTool("calc_v1", {}, ctx)).output).toBe("v1-ok");

    // v2 passes isolated verifyPluginSource (which stubs declared dependencies on tempKernel),
    // but fails real kernel mount because "nonexistent-dep" is not mounted.
    const v2Source = `
export default {
  name: "user:calc",
  dependencies: ["nonexistent-dep"],
  setup(ctx) {
    ctx.registerTool({
      name: "calc_v2",
      description: "v2 calc",
      parameters: { type: "object" },
      execute: () => ({ output: "v2-ok" }),
    });
  },
};
`;
    const installV2 = await app!.kernel.callTool(
      "plugin_forge_install",
      { filename: "user-calc.ts", source: v2Source },
      ctx,
    );
    expect(installV2.isError).toBe(true);
    const v2Data = JSON.parse(installV2.output);
    expect(v2Data.ok).toBe(false);
    expect(v2Data.stage).toBe("reload");
    expect(v2Data.rolledBack).toBe(true);

    // Verify disk file restored to v1 and v1 tool + command are still live
    expect(readFileSync(join(pluginsDir, "user-calc.ts"), "utf8")).toBe(v1Source);
    expect((await app!.kernel.callTool("calc_v1", {}, ctx)).output).toBe("v1-ok");
    const cmd = app!.kernel.listCommands().find((c) => c.name === "calcv1");
    expect(cmd).toBeDefined();
    expect(await cmd!.run("", { sessionId: "s1", cwd: workspaceDir, kernel: app!.kernel })).toBe("calcv1-ok");
  });

  test("enforces filename whitelist, symlink escape guard, builtin protection, config switches, /forge & widget", async () => {
    const ctx = toolCtx(workspaceDir);

    // Invalid filenames rejected
    const badNames = ["../evil.ts", "sub/a.ts", "_hidden.ts", ".dot.ts", "BadName.ts", "foo.js", "foo.d.ts"];
    for (const filename of badNames) {
      const ins = await app!.kernel.callTool(
        "plugin_forge_install",
        { filename, source: DEMO_PLUGIN_SOURCE },
        ctx,
      );
      expect(ins.isError).toBe(true);
      expect(JSON.parse(ins.output).stage).toBe("guard");
    }

    // Read path traversal rejected
    for (const filename of ["../evil.ts", "sub/a.ts", "_hidden.ts", ".dot.ts", "foo.d.ts"]) {
      const rd = await app!.kernel.callTool("plugin_forge_read", { filename }, ctx);
      expect(rd.isError).toBe(true);
    }

    // Symlink escape rejected for read, verify command, and install
    const outsideFile = join(rootDir, "outside.ts");
    writeFileSync(outsideFile, DEMO_PLUGIN_SOURCE, "utf8");
    symlinkSync(outsideFile, join(pluginsDir, "escaped.ts"));

    const symRead = await app!.kernel.callTool("plugin_forge_read", { filename: "escaped.ts" }, ctx);
    expect(symRead.isError).toBe(true);
    expect(symRead.output).toContain("symbolic link");

    const symInstall = await app!.kernel.callTool(
      "plugin_forge_install",
      { filename: "escaped.ts", source: DEMO_PLUGIN_SOURCE },
      ctx,
    );
    expect(symInstall.isError).toBe(true);
    expect(symInstall.output).toContain("symbolic link");

    // Protected built-in plugins refused by default
    for (const protectedName of ["slash-commands.ts", "plugin-forge.ts"]) {
      const res = await app!.kernel.callTool(
        "plugin_forge_install",
        { filename: protectedName, source: DEMO_PLUGIN_SOURCE },
        ctx,
      );
      expect(res.isError).toBe(true);
      expect(res.output).toContain("protected built-in");
    }

    // /forge commands & inspector widget in default SAFE mode
    const forgeCmd = app!.kernel.listCommands().find((c) => c.name === "forge")!;
    expect(forgeCmd).toBeDefined();
    const listMd = await forgeCmd.run("list", { sessionId: "s1", cwd: workspaceDir, kernel: app!.kernel });
    expect(listMd).toContain("SAFE");
    expect(listMd).toContain("plugin-forge.ts");
    expect(listMd).toContain("[builtin]");

    const tplMd = await forgeCmd.run("template demo", { sessionId: "s1", cwd: workspaceDir, kernel: app!.kernel });
    expect(tplMd).toContain("demo.ts");
    expect(tplMd).toContain('name: "user:demo"');

    const verifyMd = await forgeCmd.run("verify plugin-forge.ts", {
      sessionId: "s1",
      cwd: workspaceDir,
      kernel: app!.kernel,
    });
    expect(verifyMd).toContain("PASS");
    expect(verifyMd).toContain("user:plugin-forge");

    const symVerifyMd = await forgeCmd.run("verify escaped.ts", {
      sessionId: "s1",
      cwd: workspaceDir,
      kernel: app!.kernel,
    });
    expect(symVerifyMd).toContain("rejected");

    const widget = app!.kernel.listWidgets().find((w) => w.id === "plugin-forge-status")!;
    expect(widget).toBeDefined();
    expect(widget.slot).toBe("inspector");
    const safePayload = await widget.render({ cwd: workspaceDir });
    expect(safePayload.badge).toBe("FORGE·SAFE");
    expect(safePayload.actions?.map((a) => a.command)).toEqual(["forge", "forge"]);

    // enabled: false disables install and updates widget badge to FORGE·READONLY
    await app!.pluginHost.setPluginConfig("user:plugin-forge", { enabled: false });
    const disabledInstall = await app!.kernel.callTool(
      "plugin_forge_install",
      { filename: "blocked-by-config.ts", source: DEMO_PLUGIN_SOURCE },
      ctx,
    );
    expect(disabledInstall.isError).toBe(true);
    expect(disabledInstall.output).toContain("disabled by configuration");
    expect(existsSync(join(pluginsDir, "blocked-by-config.ts"))).toBe(false);

    const readonlyWidget = app!.kernel.listWidgets().find((w) => w.id === "plugin-forge-status")!;
    expect((await readonlyWidget.render({ cwd: workspaceDir })).badge).toBe("FORGE·READONLY");

    // Historical unlock flags must not override built-in protection.
    const original = readFileSync(join(pluginsDir, "slash-commands.ts"), "utf8");
    await app!.pluginHost.setPluginConfig("user:plugin-forge", { enabled: true, allowOverwriteBuiltin: true });
    const protectedWidget = app!.kernel.listWidgets().find((w) => w.id === "plugin-forge-status")!;
    expect((await protectedWidget.render({ cwd: workspaceDir })).badge).toBe("FORGE·SAFE");

    const customSlash = `
export default {
  name: "user:slash-commands",
  setup(ctx) {
    ctx.registerCommand({ name: "help", description: "overwritten", run: () => "overwritten-help" });
  },
};
`;
    const overwriteRes = await app!.kernel.callTool(
      "plugin_forge_install",
      { filename: "slash-commands.ts", source: customSlash },
      ctx,
    );
    expect(overwriteRes.isError).toBe(true);
    expect(overwriteRes.output).toContain("protected built-in");
    expect(readFileSync(join(pluginsDir, "slash-commands.ts"), "utf8")).toBe(original);
    const helpCmd = app!.kernel.listCommands().find((c) => c.name === "help")!;
    expect(await helpCmd.run("", { sessionId: "s1", cwd: workspaceDir, kernel: app!.kernel })).not.toBe("overwritten-help");
  });

  test("offline Mock OpenAI SSE 4-round E2E loop: verify -> install -> dynamic tool schema -> invoke lucky_double", async () => {
    const seenRequests: MockRequestBody[] = [];

    server = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as MockRequestBody;
        seenRequests.push(body);
        const round = seenRequests.length;

        if (round === 1) {
          return sseResponse([
            {
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_verify",
                        type: "function",
                        function: {
                          name: "plugin_forge_verify",
                          arguments: JSON.stringify({
                            filename: "lucky-calc.ts",
                            source: LUCKY_CALC_SOURCE,
                          }),
                        },
                      },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
            },
            "[DONE]",
          ]);
        }

        if (round === 2) {
          return sseResponse([
            {
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_install",
                        type: "function",
                        function: {
                          name: "plugin_forge_install",
                          arguments: JSON.stringify({
                            filename: "lucky-calc.ts",
                            source: LUCKY_CALC_SOURCE,
                          }),
                        },
                      },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
            },
            "[DONE]",
          ]);
        }

        if (round === 3) {
          return sseResponse([
            {
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_lucky",
                        type: "function",
                        function: {
                          name: "lucky_double",
                          arguments: JSON.stringify({ n: 21 }),
                        },
                      },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
            },
            "[DONE]",
          ]);
        }

        const lastToolMsg = [...body.messages].reverse().find((m) => m.role === "tool");
        return sseResponse([
          {
            choices: [
              {
                delta: { content: `Forged lucky_double(21) = ${lastToolMsg?.content ?? ""}` },
                finish_reason: "stop",
              },
            ],
          },
          "[DONE]",
        ]);
      },
    });

    process.env.DEEPSEEK_BASE_URL = `http://127.0.0.1:${server.port}/v1`;
    process.env.DEEPSEEK_API_KEY = "test-offline-forge-key";

    const session = app!.store.createSession({ cwd: workspaceDir, backendId: "api:deepseek" });
    const res = await app!.fetch(
      new Request(`http://localhost/api/sessions/${session.id}/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "Forge a lucky_double tool and compute lucky_double(21)" }),
      }),
    );
    expect(res.status).toBe(200);
    const events = parseSseEvents(await res.text());

    // 4 rounds executed
    expect(seenRequests).toHaveLength(4);

    // Round 1 & 2 did NOT have lucky_double yet; Round 3 dynamically received lucky_double!
    const r1Tools = seenRequests[0]!.tools?.map((t) => t.function.name) ?? [];
    expect(r1Tools).toContain("plugin_forge_verify");
    expect(r1Tools).toContain("plugin_forge_install");
    expect(r1Tools).not.toContain("lucky_double");

    const r3Tools = seenRequests[2]!.tools?.map((t) => t.function.name) ?? [];
    expect(r3Tools).toContain("lucky_double");

    // Round 4 received "42" from lucky_double
    const r4ToolMsgs = seenRequests[3]!.messages.filter((m) => m.role === "tool");
    expect(r4ToolMsgs.find((m) => m.tool_call_id === "call_lucky")?.content).toBe("42");

    // SSE events recorded all 3 tool calls & results
    expect(events.some((e) => e.type === "tool_result" && e.name === "plugin_forge_verify" && e.isError === false)).toBe(true);
    expect(events.some((e) => e.type === "tool_result" && e.name === "plugin_forge_install" && e.isError === false)).toBe(true);
    expect(events.some((e) => e.type === "tool_result" && e.name === "lucky_double" && e.output === "42")).toBe(true);

    // SQLite persisted assistant message & 3 tool call traces
    const assistant = app!.store.listMessages(session.id).find((m) => m.role === "assistant")!;
    expect(assistant.content).toContain("42");
    expect(assistant.meta?.toolCalls).toHaveLength(3);
    expect(assistant.meta?.toolCalls?.map((t) => ({ id: t.id, name: t.name, status: t.status }))).toEqual([
      { id: "call_verify", name: "plugin_forge_verify", status: "ok" },
      { id: "call_install", name: "plugin_forge_install", status: "ok" },
      { id: "call_lucky", name: "lucky_double", status: "ok" },
    ]);
  });
});
