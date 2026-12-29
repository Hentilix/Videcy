import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { McpService } from "../plugins/mcp-client";
import { createOpenAiCompatBackend } from "../src/backends/api-openai";
import { createVidecyApp } from "../src/server/app";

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

describe("OpenAI-compatible Tool-Use Loop (offline E2E)", () => {
  let dir: string;
  let origBaseUrl: string | undefined;
  let origApiKey: string | undefined;
  let server: ReturnType<typeof Bun.serve> | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "videcy-tool-loop-"));
    writeFileSync(join(dir, "hello.txt"), "Videcy Harness 42\n");
    writeFileSync(
      join(dir, "mock-mcp.ts"),
      String.raw`
        import { createInterface } from "node:readline";
        const send = (frame: object) => console.log(JSON.stringify({ jsonrpc: "2.0", ...frame }));
        for await (const line of createInterface({ input: process.stdin })) {
          const { method, id, params } = JSON.parse(line);
          if (method === "initialize") {
            send({ id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "mock", version: "1" } } });
          } else if (method === "tools/list") {
            send({ id, result: { tools: [{ name: "greet", description: "Greet someone", inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } }] } });
          } else if (method === "tools/call") {
            send({ id, result: { content: [{ type: "text", text: "Hello from MCP, " + String(params.arguments?.name ?? "") + "!" }] } });
          }
        }
      `,
    );
    origBaseUrl = process.env.DEEPSEEK_BASE_URL;
    origApiKey = process.env.DEEPSEEK_API_KEY;
  });

  afterEach(async () => {
    if (server) {
      server.stop(true);
      server = undefined;
    }
    if (origBaseUrl === undefined) delete process.env.DEEPSEEK_BASE_URL;
    else process.env.DEEPSEEK_BASE_URL = origBaseUrl;
    if (origApiKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = origApiKey;
    rmSync(dir, { recursive: true, force: true });
  });

  test("executes multi-round workspace + MCP tool calls, persists trace & usage in SQLite", async () => {
    const seenRequests: MockRequestBody[] = [];

    server = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as MockRequestBody;
        seenRequests.push(body);
        const round = seenRequests.length;

        if (round === 1) {
          // Stream chunked tool call arguments for workspace_read_file + mcp__mock__greet
          return sseResponse([
            { choices: [{ delta: { reasoning_content: "Need to read file and greet." } }] },
            {
              choices: [
                {
                  delta: {
                    tool_calls: [
                      { index: 0, id: "call_ws", type: "function", function: { name: "workspace_read_file", arguments: '{"pa' } },
                    ],
                  },
                },
              ],
            },
            {
              choices: [
                {
                  delta: {
                    tool_calls: [
                      { index: 0, function: { arguments: 'th":"hello.txt"}' } },
                      { index: 1, id: "call_mcp", type: "function", function: { name: "mcp__mock__greet", arguments: '{"name":"Hentilix"}' } },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
            },
            { usage: { prompt_tokens: 100, completion_tokens: 20 } },
            "[DONE]",
          ]);
        }

        // Round 2: inspect tool results and produce final answer
        const toolMessages = body.messages.filter((m) => m.role === "tool");
        const combined = toolMessages.map((m) => m.content).join(" | ");
        return sseResponse([
          { choices: [{ delta: { content: `Final: ${combined}` }, finish_reason: "stop" }] },
          { usage: { prompt_tokens: 150, completion_tokens: 30 } },
          "[DONE]",
        ]);
      },
    });

    process.env.DEEPSEEK_BASE_URL = `http://127.0.0.1:${server.port}/v1`;
    process.env.DEEPSEEK_API_KEY = "test-offline-key";

    const app = await createVidecyApp({
      cwd: dir,
      pluginsDir: resolve("plugins"),
      dbPath: ":memory:",
      watchPlugins: false,
    });

    try {
      // Configure MCP server and discover its tools so they bridge into the kernel
      await app.pluginHost.setPluginConfig("user:mcp-client", {
        servers: {
          mock: { command: process.execPath, args: ["mock-mcp.ts"], cwd: dir, timeoutMs: 3000 },
        },
      });
      const mcp = app.kernel.getService<McpService>("mcp")!;
      await mcp.listTools("mock");

      const session = app.store.createSession({ cwd: dir, backendId: "api:deepseek" });
      const res = await app.fetch(
        new Request(`http://localhost/api/sessions/${session.id}/run`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ prompt: "Read hello.txt and greet me" }),
        }),
      );
      expect(res.status).toBe(200);
      const events = parseSseEvents(await res.text());

      // Verify tools schema was sent to OpenAI endpoint
      expect(seenRequests).toHaveLength(2);
      const sentToolNames = seenRequests[0]!.tools?.map((t) => t.function.name) ?? [];
      expect(sentToolNames).toContain("workspace_read_file");
      expect(sentToolNames).toContain("mcp__mock__greet");
      expect(seenRequests[0]!.tool_choice).toBe("auto");

      // Verify round 2 received tool results
      const round2Tools = seenRequests[1]!.messages.filter((m) => m.role === "tool");
      expect(round2Tools).toHaveLength(2);
      expect(round2Tools[0]).toEqual({
        role: "tool",
        tool_call_id: "call_ws",
        content: "Videcy Harness 42\n",
      });
      expect(round2Tools[1]).toEqual({
        role: "tool",
        tool_call_id: "call_mcp",
        content: "Hello from MCP, Hentilix!",
      });

      // Verify SSE events
      expect(events.some((e) => e.type === "tool_call" && e.name === "workspace_read_file")).toBe(true);
      expect(events.some((e) => e.type === "tool_result" && e.name === "mcp__mock__greet" && e.isError === false)).toBe(true);

      // Verify SQLite persistence of trace & accumulated usage
      const messages = app.store.listMessages(session.id);
      const assistant = messages.find((m) => m.role === "assistant")!;
      expect(assistant.content).toContain("Videcy Harness 42");
      expect(assistant.content).toContain("Hello from MCP, Hentilix!");
      expect(assistant.meta?.thinking).toBe("Need to read file and greet.");
      expect(assistant.meta?.toolCalls).toHaveLength(2);
      expect(assistant.meta?.toolCalls?.[0]).toMatchObject({
        id: "call_ws",
        name: "workspace_read_file",
        status: "ok",
        isError: false,
      });
      expect(assistant.meta?.toolCalls?.[1]).toMatchObject({
        id: "call_mcp",
        name: "mcp__mock__greet",
        status: "ok",
        isError: false,
      });
      expect(assistant.meta?.usage?.inputTokens).toBe(250);
      expect(assistant.meta?.usage?.outputTokens).toBe(50);
    } finally {
      await app.close();
    }
  });

  test("recovers from malformed JSON tool arguments and isolates unknown tool errors", async () => {
    const seenRequests: MockRequestBody[] = [];

    server = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as MockRequestBody;
        seenRequests.push(body);
        if (seenRequests.length === 1) {
          return sseResponse([
            {
              choices: [
                {
                  delta: {
                    tool_calls: [
                      { index: 0, id: "bad_json", type: "function", function: { name: "workspace_read_file", arguments: "{broken" } },
                      { index: 1, id: "missing_tool", type: "function", function: { name: "does_not_exist", arguments: "{}" } },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
            },
            "[DONE]",
          ]);
        }
        return sseResponse([
          { choices: [{ delta: { content: "Recovered cleanly" }, finish_reason: "stop" }] },
          "[DONE]",
        ]);
      },
    });

    process.env.DEEPSEEK_BASE_URL = `http://127.0.0.1:${server.port}/v1`;
    process.env.DEEPSEEK_API_KEY = "test-offline-key";

    const app = await createVidecyApp({
      cwd: dir,
      pluginsDir: resolve("plugins"),
      dbPath: ":memory:",
      watchPlugins: false,
    });

    try {
      const session = app.store.createSession({ cwd: dir, backendId: "api:deepseek" });
      const res = await app.fetch(
        new Request(`http://localhost/api/sessions/${session.id}/run`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ prompt: "Test error recovery" }),
        }),
      );
      expect(res.status).toBe(200);
      await res.text();

      const round2Tools = seenRequests[1]!.messages.filter((m) => m.role === "tool");
      expect(round2Tools[0]?.content).toContain("Invalid JSON arguments");
      expect(round2Tools[1]?.content).toBe("Unknown tool: does_not_exist");

      const assistant = app.store.listMessages(session.id).find((m) => m.role === "assistant")!;
      expect(assistant.content).toBe("Recovered cleanly");
      expect(assistant.meta?.toolCalls).toMatchObject([
        { id: "bad_json", status: "error", isError: true },
        { id: "missing_tool", status: "error", isError: true },
      ]);
    } finally {
      await app.close();
    }
  });

  test("enforces maxToolRounds circuit breaker", async () => {
    let rounds = 0;
    server = Bun.serve({
      port: 0,
      async fetch() {
        rounds++;
        return sseResponse([
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, id: `loop_${rounds}`, type: "function", function: { name: "ping_tool", arguments: "{}" } },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          },
          "[DONE]",
        ]);
      },
    });

    process.env.DEEPSEEK_BASE_URL = `http://127.0.0.1:${server.port}/v1`;
    process.env.DEEPSEEK_API_KEY = "test-offline-key";

    const app = await createVidecyApp({
      cwd: dir,
      pluginsDir: join(dir, "empty-plugins"),
      dbPath: ":memory:",
      watchPlugins: false,
    });

    try {
      await app.kernel.mountPlugin({
        name: "test:loop-cap",
        setup(ctx) {
          ctx.registerTool({
            name: "ping_tool",
            description: "Simple ping",
            parameters: { type: "object" },
            execute: () => "pong",
          });
          ctx.registerBackend(
            createOpenAiCompatBackend({
              id: "api:capped",
              name: "Capped API",
              description: "Test maxToolRounds",
              baseUrlEnv: "DEEPSEEK_BASE_URL",
              apiKeyEnv: "DEEPSEEK_API_KEY",
              defaultBaseUrl: "http://127.0.0.1:1/v1",
              defaultModel: "test-model",
              kernel: ctx.kernel,
              maxToolRounds: 2,
            }),
          );
        },
      });

      const session = app.store.createSession({ cwd: dir, backendId: "api:capped" });
      const res = await app.fetch(
        new Request(`http://localhost/api/sessions/${session.id}/run`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ prompt: "Loop forever" }),
        }),
      );
      expect(res.status).toBe(200);
      const events = parseSseEvents(await res.text());
      expect(rounds).toBe(3);
      expect(events.some((e) => e.type === "error" && String(e.message).includes("Exceeded max tool rounds (2)"))).toBe(true);
      expect(events.some((e) => e.type === "done" && e.finishReason === "max_tool_rounds")).toBe(true);
    } finally {
      await app.close();
    }
  });

  test("cancelling an active run propagates AbortSignal to the running tool", async () => {
    const toolStarted = Promise.withResolvers<void>();
    let toolAborted = false;

    server = Bun.serve({
      port: 0,
      async fetch() {
        return sseResponse([
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, id: "slow_1", type: "function", function: { name: "slow_tool", arguments: "{}" } },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          },
          "[DONE]",
        ]);
      },
    });

    process.env.DEEPSEEK_BASE_URL = `http://127.0.0.1:${server.port}/v1`;
    process.env.DEEPSEEK_API_KEY = "test-offline-key";

    const app = await createVidecyApp({
      cwd: dir,
      pluginsDir: join(dir, "empty-plugins"),
      dbPath: ":memory:",
      watchPlugins: false,
    });

    try {
      await app.kernel.mountPlugin({
        name: "test:slow-tool",
        setup(ctx) {
          ctx.registerTool({
            name: "slow_tool",
            description: "Waits until aborted",
            parameters: { type: "object" },
            execute(_args, execCtx) {
              toolStarted.resolve();
              return new Promise((resolve) => {
                execCtx.signal.addEventListener(
                  "abort",
                  () => {
                    toolAborted = true;
                    resolve({ output: "aborted inside tool", isError: true });
                  },
                  { once: true },
                );
              });
            },
          });
        },
      });

      const session = app.store.createSession({ cwd: dir, backendId: "api:deepseek" });
      const runRes = await app.fetch(
        new Request(`http://localhost/api/sessions/${session.id}/run`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ prompt: "Run slow tool" }),
        }),
      );
      expect(runRes.status).toBe(200);
      const streamPromise = runRes.text();

      await toolStarted.promise;
      const cancelRes = await app.fetch(
        new Request(`http://localhost/api/sessions/${session.id}/cancel`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        }),
      );
      expect(cancelRes.status).toBe(200);

      const events = parseSseEvents(await streamPromise);
      expect(toolAborted).toBe(true);
      expect(events.some((e) => e.type === "done" && e.finishReason === "aborted")).toBe(true);
    } finally {
      await app.close();
    }
  });

  test("normalizes empty streamed tool arguments to '{}' when echoing assistant tool_calls on next round", async () => {
    const seenRequests: MockRequestBody[] = [];

    server = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as MockRequestBody;
        seenRequests.push(body);
        if (seenRequests.length === 1) {
          return sseResponse([
            {
              choices: [
                {
                  delta: {
                    tool_calls: [
                      { index: 0, id: "empty_arg_call", type: "function", function: { name: "workspace_list_files", arguments: "" } },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
            },
            "[DONE]",
          ]);
        }
        return sseResponse([
          { choices: [{ delta: { content: "Listed with empty args" }, finish_reason: "stop" }] },
          "[DONE]",
        ]);
      },
    });

    process.env.DEEPSEEK_BASE_URL = `http://127.0.0.1:${server.port}/v1`;
    process.env.DEEPSEEK_API_KEY = "test-offline-key";

    const app = await createVidecyApp({
      cwd: dir,
      pluginsDir: resolve("plugins"),
      dbPath: ":memory:",
      watchPlugins: false,
    });

    try {
      const session = app.store.createSession({ cwd: dir, backendId: "api:deepseek" });
      const res = await app.fetch(
        new Request(`http://localhost/api/sessions/${session.id}/run`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ prompt: "List files" }),
        }),
      );
      expect(res.status).toBe(200);
      await res.text();

      expect(seenRequests).toHaveLength(2);
      const assistantMsg = seenRequests[1]!.messages.find((m) => m.role === "assistant");
      expect(assistantMsg?.tool_calls?.[0]?.function.arguments).toBe("{}");
    } finally {
      await app.close();
    }
  });
});
