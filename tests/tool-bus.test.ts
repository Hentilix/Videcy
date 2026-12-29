import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PluginScope, VidecyKernel } from "../src/core/kernel";
import { PluginHost } from "../src/core/plugin-host";
import { createVidecyApp } from "../src/server/app";
import type { Disposable, ToolExecutionContext } from "../src/core/types";

function makeCtx(overrides: Partial<ToolExecutionContext> = {}): ToolExecutionContext {
  return {
    sessionId: "sess-1",
    cwd: process.cwd(),
    signal: new AbortController().signal,
    ...overrides,
  };
}

describe("Kernel Tool Bus", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("registers, lists, calls, and cleans up tools on plugin unmount", async () => {
    const kernel = new VidecyKernel();
    const schema = {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
    };

    const status = await kernel.mountPlugin({
      name: "demo-tools",
      setup(ctx) {
        ctx.registerTool({
          name: "echo_text",
          description: "Echo input text",
          parameters: schema,
          execute(args) {
            return `echo:${String(args.text)}`;
          },
        });
      },
    });
    expect(status.status).toBe("loaded");

    // Mutating original schema does not mutate registered metadata
    schema.properties.text.type = "number";
    const listed = kernel.listTools();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      pluginName: "demo-tools",
      name: "echo_text",
      description: "Echo input text",
      parameters: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
      },
    });

    const res = await kernel.callTool("echo_text", { text: "hello" }, makeCtx());
    expect(res).toEqual({ output: "echo:hello", isError: false });

    await kernel.unmountPlugin("demo-tools");
    expect(kernel.listTools()).toEqual([]);
    const afterUnload = await kernel.callTool("echo_text", { text: "hello" }, makeCtx());
    expect(afterUnload).toEqual({ output: "Unknown tool: echo_text", isError: true });
  });

  test("validates tool names, description, parameters schema, execute, and timeoutMs", async () => {
    const kernel = new VidecyKernel();

    const cases = [
      {
        name: "bad.name",
        description: "Invalid dot",
        parameters: { type: "object" },
        execute: () => "ok",
      },
      {
        name: "a".repeat(65),
        description: "Too long",
        parameters: { type: "object" },
        execute: () => "ok",
      },
      {
        name: "valid_name",
        description: "   ",
        parameters: { type: "object" },
        execute: () => "ok",
      },
      {
        name: "valid_name",
        description: "Bad schema",
        parameters: { type: "array" },
        execute: () => "ok",
      },
      {
        name: "valid_name",
        description: "Bad timeout",
        parameters: { type: "object" },
        timeoutMs: 0,
        execute: () => "ok",
      },
      {
        name: "valid_name",
        description: "No execute",
        parameters: { type: "object" },
        execute: null as never,
      },
    ];

    for (let i = 0; i < cases.length; i++) {
      const st = await kernel.mountPlugin({
        name: `invalid-${i}`,
        setup(ctx) {
          ctx.registerTool(cases[i]!);
        },
      });
      expect(st.status).toBe("error");
    }
    expect(kernel.listTools()).toEqual([]);
  });

  test("rejects duplicate tools across or within plugins and rolls back failed setup atomically", async () => {
    const kernel = new VidecyKernel();
    const s1 = await kernel.mountPlugin({
      name: "p1",
      setup(ctx) {
        ctx.registerTool({
          name: "shared_tool",
          description: "Tool from p1",
          parameters: { type: "object" },
          execute: () => "p1",
        });
      },
    });
    expect(s1.status).toBe("loaded");

    // Cross-plugin duplicate rolls back earlier tools in the failing plugin
    const s2 = await kernel.mountPlugin({
      name: "p2",
      setup(ctx) {
        ctx.registerTool({
          name: "p2_only",
          description: "Should be rolled back",
          parameters: { type: "object" },
          execute: () => "p2",
        });
        ctx.registerTool({
          name: "shared_tool",
          description: "Duplicate",
          parameters: { type: "object" },
          execute: () => "p2",
        });
      },
    });
    expect(s2.status).toBe("error");
    expect(s2.error).toContain("Duplicate tool: shared_tool");
    expect(kernel.listTools().map((t) => t.name)).toEqual(["shared_tool"]);

    // Within-plugin duplicate
    const s3 = await kernel.mountPlugin({
      name: "p3",
      setup(ctx) {
        ctx.registerTool({
          name: "dup_inner",
          description: "First",
          parameters: { type: "object" },
          execute: () => "1",
        });
        ctx.registerTool({
          name: "dup_inner",
          description: "Second",
          parameters: { type: "object" },
          execute: () => "2",
        });
      },
    });
    expect(s3.status).toBe("error");
    expect(kernel.listTools().map((t) => t.name)).toEqual(["shared_tool"]);
  });

  test("supports dynamic Disposable handle before and after commit", async () => {
    const kernel = new VidecyKernel();
    let disposeDynamic: Disposable | undefined;
    let registerLate!: (name: string) => Disposable;

    const status = await kernel.mountPlugin({
      name: "dyn",
      setup(ctx) {
        const earlyDispose = ctx.registerTool({
          name: "ephemeral",
          description: "Removed before commit",
          parameters: { type: "object" },
          execute: () => "no",
        });
        earlyDispose();
        // Idempotent second call
        earlyDispose();

        disposeDynamic = ctx.registerTool({
          name: "live_tool",
          description: "Removed after commit",
          parameters: { type: "object" },
          execute: () => "yes",
        });

        registerLate = (name) =>
          ctx.registerTool({
            name,
            description: "Registered after setup",
            parameters: { type: "object" },
            execute: () => `late:${name}`,
          });
      },
    });
    expect(status.status).toBe("loaded");
    expect(kernel.listTools().map((t) => t.name)).toEqual(["live_tool"]);

    // Dispose after commit
    await disposeDynamic?.();
    expect(kernel.listTools()).toEqual([]);

    // Dynamic registration after setup + cleanup on unmount
    const lateDispose = registerLate("late_one");
    registerLate("late_two");
    expect(kernel.listTools().map((t) => t.name).sort()).toEqual(["late_one", "late_two"]);

    await lateDispose();
    expect(kernel.listTools().map((t) => t.name)).toEqual(["late_two"]);

    // Repeated dynamic register + manual dispose should not leak scope disposables
    const scope = new PluginScope("leak-check");
    const scopedCtx = kernel.createContext(scope);
    for (let i = 0; i < 20; i++) {
      const d = scopedCtx.registerTool({
        name: `temp_${i}`,
        description: "Temporary tool",
        parameters: { type: "object" },
        execute: () => "ok",
      });
      await d();
    }
    expect(scope.size).toBe(0);
    expect(kernel.listTools().map((t) => t.name)).toEqual(["late_two"]);

    await kernel.unmountPlugin("dyn");
    expect(kernel.listTools()).toEqual([]);
  });

  test("callTool isolates errors, invalid args, invalid results, timeout, abort, and truncates huge output", async () => {
    const kernel = new VidecyKernel();
    await kernel.mountPlugin({
      name: "edge-tools",
      setup(ctx) {
        ctx.registerTool({
          name: "throws",
          description: "Throws an error",
          parameters: { type: "object" },
          execute() {
            throw new Error("boom!");
          },
        });
        ctx.registerTool({
          name: "bad_return",
          description: "Returns invalid shape",
          parameters: { type: "object" },
          execute() {
            return 12345 as never;
          },
        });
        ctx.registerTool({
          name: "hangs",
          description: "Ignores abort and hangs",
          parameters: { type: "object" },
          timeoutMs: 120,
          async execute() {
            await Bun.sleep(5_000);
            return "never";
          },
        });
        ctx.registerTool({
          name: "huge",
          description: "Returns > 200k chars",
          parameters: { type: "object" },
          execute() {
            return "x".repeat(210_000);
          },
        });
        ctx.registerTool({
          name: "echo_default",
          description: "Accepts undefined args",
          parameters: { type: "object" },
          execute(args) {
            return JSON.stringify(args);
          },
        });
      },
    });

    expect(await kernel.callTool("throws", {}, makeCtx())).toEqual({
      output: "boom!",
      isError: true,
    });

    expect(await kernel.callTool("bad_return", {}, makeCtx())).toEqual({
      output: "Invalid tool result",
      isError: true,
    });

    expect(await kernel.callTool("echo_default", undefined, makeCtx())).toEqual({
      output: "{}",
      isError: false,
    });

    for (const badArgs of [null, [], "str", 42, true]) {
      expect(await kernel.callTool("echo_default", badArgs, makeCtx())).toEqual({
        output: "Tool arguments must be a JSON object",
        isError: true,
      });
    }

    // Pre-aborted signal
    const preAborted = new AbortController();
    preAborted.abort();
    expect(await kernel.callTool("echo_default", {}, makeCtx({ signal: preAborted.signal }))).toEqual({
      output: 'Tool "echo_default" aborted',
      isError: true,
    });

    // Timeout isolation
    const timedOut = await kernel.callTool("hangs", {}, makeCtx());
    expect(timedOut.isError).toBe(true);
    expect(timedOut.output).toContain("timed out");

    // In-flight abort isolation
    const liveAbort = new AbortController();
    const pending = kernel.callTool("hangs", {}, makeCtx({ signal: liveAbort.signal, timeoutMs: 5_000 }));
    setTimeout(() => liveAbort.abort(), 30);
    const aborted = await pending;
    expect(aborted).toEqual({ output: 'Tool "hangs" aborted', isError: true });

    // Output truncation
    const huge = await kernel.callTool("huge", {}, makeCtx());
    expect(huge.isError).toBe(false);
    expect(huge.output.length).toBeLessThanOrEqual(200_020);
    expect(huge.output.endsWith("\n...[truncated]")).toBe(true);
  });

  test("verifyPluginSource and HTTP API expose tools without polluting live kernel", async () => {
    const dir = mkdtempSync(join(tmpdir(), "videcy-tool-bus-"));
    tempDirs.push(dir);
    const pluginsDir = join(dir, "plugins");

    const app = await createVidecyApp({
      cwd: dir,
      pluginsDir,
      dbPath: ":memory:",
      watchPlugins: false,
    });

    try {
      const draftSource = `
        export default {
          name: "draft-tool-plugin",
          description: "Registers a test tool",
          setup(ctx) {
            ctx.registerTool({
              name: "draft_ping",
              description: "Ping tool",
              parameters: { type: "object", properties: {} },
              execute() { return "pong"; }
            });
          }
        };
      `;

      // Dry-run via /api/plugins/verify
      const verifyRes = await app.fetch(
        new Request("http://localhost/api/plugins/verify", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ filename: "draft-tool.ts", source: draftSource }),
        }),
      );
      expect(verifyRes.status).toBe(200);
      const verifyData = (await verifyRes.json()) as {
        ok: boolean;
        pluginName: string;
        capabilities: { tools: string[] };
      };
      expect(verifyData.ok).toBe(true);
      expect(verifyData.pluginName).toBe("draft-tool-plugin");
      expect(verifyData.capabilities.tools).toEqual(["draft_ping"]);

      // Live kernel must remain clean
      expect(app.kernel.listTools()).toEqual([]);
      const toolsBefore = await (await app.fetch(new Request("http://localhost/api/tools"))).json();
      expect(toolsBefore).toEqual({ tools: [] });

      // Mount for real via saveAndReloadPlugin
      const saved = await app.pluginHost.saveAndReloadPlugin("draft-tool.ts", draftSource);
      expect(saved.status.status).toBe("loaded");

      const toolsRes = await app.fetch(new Request("http://localhost/api/tools"));
      expect(toolsRes.status).toBe(200);
      expect(toolsRes.headers.get("cache-control")).toBe("no-store");
      const toolsAfter = (await toolsRes.json()) as { tools: Array<{ name: string; pluginName: string }> };
      expect(toolsAfter.tools).toHaveLength(1);
      expect(toolsAfter.tools[0]).toMatchObject({ name: "draft_ping", pluginName: "draft-tool-plugin" });

      const pluginsRes = await app.fetch(new Request("http://localhost/api/plugins"));
      const pluginsData = (await pluginsRes.json()) as { tools: Array<{ name: string }> };
      expect(pluginsData.tools.map((t) => t.name)).toEqual(["draft_ping"]);

      // Disable removes tool
      await app.pluginHost.setPluginEnabled("draft-tool-plugin", false);
      expect(app.kernel.listTools()).toEqual([]);
    } finally {
      await app.close();
    }
  });
});
