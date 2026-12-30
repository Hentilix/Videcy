import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { VidecyKernel, isMutatingTool } from "../src/core/kernel";
import workspaceTools from "../plugins/workspace-tools";
import { existsSync, readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createVidecyApp, type VidecyApp } from "../src/server/app";

let app: VidecyApp;
let dir: string;
const options = () => ({
  cwd: dir,
  pluginsDir: join(dir, "plugins"),
  dbPath: join(dir, "test.db"),
  watchPlugins: false,
});
const secret = crypto.randomUUID();
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "videcy-settings-"));
  app = await createVidecyApp(options());
});
afterEach(async () => {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});

async function call(path: string, method = "GET", body?: unknown, status = 200) {
  const res = await app.fetch(new Request("http://localhost/api" + path, { method, body: JSON.stringify(body) }));
  const text = await res.text();
  expect(text).not.toContain(secret);
  expect(res.status).toBe(status);
  return text.startsWith("data:") ? text : JSON.parse(text);
}

test("ask without an approval handler fails closed for mutating tools", async () => {
  const kernel = new VidecyKernel({
    getToolApprovalPolicy: () => ({ defaultToolMode: "ask", autoApproveTools: false }),
  });
  await kernel.mountPlugin(workspaceTools, undefined, { config: { allowWrite: true } });
  try {
    for (const name of [
      "workspace_write_file",
      "workspace_run_command",
      "plugin_forge_install",
      "lead_spawn",
      "lead_send",
      "mcp__test",
    ])
      expect(isMutatingTool(name)).toBe(true);
    expect(isMutatingTool("workspace_read_file")).toBe(false);
    const result = await kernel.callTool(
      "workspace_write_file",
      { path: "denied", content: "x" },
      {
        sessionId: "s",
        cwd: dir,
        signal: new AbortController().signal,
      },
    );
    expect(result.isError).toBe(true);
    expect(result.output).toContain("批准");
    expect(existsSync(join(dir, "denied"))).toBe(false);
  } finally {
    await kernel.disposeAll();
  }
});

test("ask denies without listeners, supports decisions and abort, bypass retains workspace boundaries", async () => {
  await app.kernel.mountPlugin(workspaceTools, undefined, { config: { allowWrite: true } });
  const ctx = { sessionId: "s", cwd: dir, signal: new AbortController().signal };
  const write = (path: string, signal = ctx.signal) =>
    app.kernel.callTool("workspace_write_file", { path, content: "test" }, { ...ctx, signal });
  const policy = (defaultToolMode: string, autoApproveTools = false) =>
    call("/settings/security", "PUT", { defaultToolMode, autoApproveTools });
  await call("/settings/secrets/TEST", "PUT", { value: secret });
  await policy("ask");
  expect((await write("deny")).output).toContain("批准");
  expect(existsSync(join(dir, "deny"))).toBe(false);
  for (const mode of ["ask", "bypass", "auto"]) {
    await policy(mode, mode === "ask");
    expect((await write(mode)).isError).toBe(false);
    expect(readFileSync(join(dir, mode), "utf8")).toBe("test");
    expect((await write(".git/config")).isError).toBe(true);
  }
  await policy("ask");
  expect((await app.kernel.callTool("workspace_read_file", { path: "auto" }, ctx)).output).toContain("test");
  const reader = (await app.fetch(new Request("http://localhost/api/events"))).body!.getReader();
  const frame = async () => JSON.parse(new TextDecoder().decode((await reader.read()).value).slice(5));
  await frame();
  for (const decision of ["yes", "no", "abort"]) {
    const controller = new AbortController();
    const result = app.kernel.callTool(
      "workspace_write_file",
      { path: decision, content: secret },
      { ...ctx, signal: controller.signal },
    );
    const { event, payload } = await frame();
    expect(event).toBe("tool:approval_requested");
    expect(payload.inputSummary).not.toContain(secret);
    expect(payload.inputSummary).toContain("[REDACTED]");
    const path = "/approvals/" + payload.id;
    const approved = decision === "yes";
    expect(existsSync(join(dir, decision))).toBe(false);
    await call(path, "POST", { approved: 1 }, 400);
    if (decision === "abort") controller.abort();
    else expect(await call(path, "POST", { approved })).toEqual({ ok: true, approved, id: payload.id });
    expect(await frame()).toMatchObject({ event: "tool:approval_resolved", payload: { id: payload.id, approved } });
    expect((await result).isError).toBe(!approved);
    expect(existsSync(join(dir, decision))).toBe(approved);
    await call(path, "POST", { approved: true }, 404);
  }
  const pending = write("closing");
  await frame();
  await app.close();
  expect((await pending).isError).toBe(true);
  expect(existsSync(join(dir, "closing"))).toBe(false);
});

test("non-stream OpenAI reasoning, tools and usage share redaction and persistence, reset returns to SSE", async () => {
  await app.kernel.mountPlugin(workspaceTools);
  await call("/settings/providers/api%3Aopenai", "PUT", { apiKey: secret, baseUrl: "https://offline.invalid" });
  await call("/settings/chat", "PUT", {
    newChatModel: "api:openai::gpt-4o",
    temperature: 0.3,
    maxTokens: 512,
    streamResponse: false,
    defaultReasoningEffort: "high",
  });
  const create = async () => (await call("/sessions", "POST", { backendId: "api:openai" }, 201)).session;
  const run = (id: string) => call("/sessions/" + id + "/run", "POST", { prompt: "go" });
  const transport = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(
      Response.json({
        choices: [
          {
            message: {
              reasoning_content: "think " + secret,
              tool_calls: [{ id: "tc", type: "function", function: { name: "workspace_list_files", arguments: "{}" } }],
            },
            finish_reason: "tool_calls",
          },
        ],
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        choices: [{ message: { content: "answer " + secret }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 4 },
      }),
    )
    .mockResolvedValueOnce(new Response('data: {"choices":[{"delta":{"content":"optimized"}}]}\n\ndata: [DONE]\n\n'))
    .mockResolvedValueOnce(new Response('data: {"choices":[{"delta":{"content":"streamed"}}]}\n\ndata: [DONE]\n\n'));
  try {
    const first = await create();
    const output = await run(first.id);
    const body = (index: number) => JSON.parse(String(transport.mock.calls[index][1]?.body));
    expect(body(0)).toMatchObject({
      temperature: 0.3,
      max_tokens: 512,
      stream: false,
      reasoning_effort: "high",
      model: "gpt-4o",
    });
    expect(body(1).messages.at(-1).role).toBe("tool");
    expect(JSON.stringify(body(1))).not.toContain(secret);
    expect(output).toContain("answer");
    const reply = app.store.listMessages(first.id).at(-1)!;
    expect(reply.content).toBe("answer [REDACTED]");
    expect(reply.meta?.thinking).toBe("think [REDACTED]");
    expect(reply.meta?.usage).toMatchObject({ inputTokens: 10, outputTokens: 4 });
    expect(reply.meta?.toolCalls?.[0].status).toBe("ok");
    expect((await call("/prompts/optimize", "POST", { sessionId: first.id, prompt: "hello" })).optimized).toBe(
      "optimized",
    );
    expect(body(2).stream).toBe(true);
    for (const key of ["temperature", "max_tokens", "tools"]) expect(body(2)).not.toHaveProperty(key);
    await call("/settings/reset", "POST", { namespace: "chat" });
    expect(await run((await create()).id)).toContain("streamed");
    expect(body(3).stream).toBe(true);
    for (const key of ["max_tokens", "temperature", "reasoning_effort"]) expect(body(3)).not.toHaveProperty(key);
  } finally {
    transport.mockRestore();
  }
});

test("ask executes only the approved file write even when the caller mutates the request", async () => {
  await app.kernel.mountPlugin(workspaceTools, undefined, { config: { allowWrite: true } });
  await call("/settings/security", "PUT", { defaultToolMode: "ask" });
  const reader = (await app.fetch(new Request("http://localhost/api/events"))).body!.getReader();
  try {
    await reader.read();
    const args = { path: "one.txt", content: "approved" };
    const ctx = { sessionId: "s", cwd: dir, signal: new AbortController().signal };
    const pending = app.kernel.callTool("workspace_write_file", args, ctx);
    const { event, payload } = JSON.parse(new TextDecoder().decode((await reader.read()).value).slice(5));
    expect(event).toBe("tool:approval_requested");
    expect(JSON.parse(payload.inputSummary)).toEqual(args);
    args.path = "two.txt";
    args.content = "changed";
    ctx.cwd = mkdtempSync(join(dir, "other-"));
    await call("/approvals/" + payload.id, "POST", { approved: true });
    expect((await pending).isError).toBe(false);
    expect(readFileSync(join(dir, "one.txt"), "utf8")).toBe("approved");
    expect(existsSync(join(dir, "two.txt"))).toBe(false);
    expect(existsSync(join(ctx.cwd, "two.txt"))).toBe(false);
  } finally {
    await reader.cancel();
  }
});

test("a corrupt note does not discard any secret when adding another key", async () => {
  const values = { A: crypto.randomUUID(), B: crypto.randomUUID(), C: crypto.randomUUID() };
  for (const key of ["A", "B"] as const)
    await call("/settings/secrets/" + key, "PUT", { value: values[key], note: "saved" });
  const rows = app.store.getSetting<Record<string, {note: unknown}>>("settings:secrets")!;
  rows.B.note = 42;
  app.store.setSetting("settings:secrets", rows);
  const { secrets } = await call("/settings/secrets/C", "PUT", { value: values.C });
  expect(secrets.map((row: {key: string}) => row.key).sort()).toEqual(["A", "B", "C"]);
  expect(secrets.find((row: {key: string}) => row.key === "B")).not.toHaveProperty("note");
  const saved = app.store.getSetting<Record<string, {value: string; note?: string}>>("settings:secrets")!;
  expect(saved.A.note).toBe("saved");
  for (const key of ["A", "B", "C"] as const) {
    expect(saved[key].value).toStartWith("enc:v1:aes-256-gcm:");
    expect(saved[key].value).not.toContain(values[key]);
  }
  expect(app.kernel.getService<import("../src/core/types").SecretsService>("secrets")!.resolveEnv(["A","B","C"])).toEqual(values);
});

test("rotating a secret or provider key masks earlier settings on read, reset and update", async () => {
  for (const provider of [false, true]) {
    const value = crypto.randomUUID();
    const model = "api:openai::" + value;
    await call("/settings/chat", "PUT", { newChatModel: model });
    if (provider) await call("/settings/providers/api%3Aopenai", "PUT", { apiKey: value });
    else await call("/settings/secrets/ROTATING", "PUT", { value });
    const snapshot = await call("/settings");
    const reset = await call("/settings/reset", "POST", { namespace: "ui" });
    const update = await call("/settings/chat", "PUT", { maxTokens: 512 });
    for (const data of [snapshot, reset, update]) expect(JSON.stringify(data).includes(value)).toBe(false);
    for (const data of [snapshot, reset.settings, update]) expect(data.chat.newChatModel).toBe("api:openai::[REDACTED]");
    expect(app.store.getSetting<{newChatModel: string}>("settings:chat")!.newChatModel === model).toBe(true);
  }
});
