import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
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
const provider = "/settings/providers/api%3Adeepseek";
const key = "sk-1234567890abcd";
const secret = crypto.randomUUID();
let oldKey: string | undefined;
beforeEach(async () => {
  oldKey = process.env.DEEPSEEK_API_KEY;
  delete process.env.DEEPSEEK_API_KEY;
  dir = mkdtempSync(join(tmpdir(), "videcy-settings-"));
  app = await createVidecyApp(options());
});
afterEach(async () => {
  if (oldKey === undefined) delete process.env.DEEPSEEK_API_KEY;
  else process.env.DEEPSEEK_API_KEY = oldKey;
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});

async function call(path: string, method = "GET", body?: unknown, status = 200) {
  const res = await app.fetch(new Request("http://localhost/api" + path, { method, body: JSON.stringify(body) }));
  const text = await res.text();
  for (const value of [key, secret, "short-key"]) expect(text.includes(value)).toBe(false);
  expect(res.status).toBe(status);
  return text.startsWith("data:") ? text : JSON.parse(text);
}
const available = async () =>
  (await call("/backends")).backends.find((b: { id: string }) => b.id === "api:deepseek").available;

test("general persists, uses registered default for sessions and rejects invalid values", async () => {
  const general = { language: "zh-CN", translateTargetLanguage: "auto", autoResumeRateLimit: false, recapOnReturn: false, recapAwayMinutes: 30, confirmSessionDelete: true, defaultBackendId: "api:openai", theme: "light", density: "compact", fontSize: "lg" };
  expect(await call("/settings/general", "PUT", general)).toEqual({ general });
  for (const patch of [{ theme: "blue" }, { density: null }, { fontSize: 3 }, { defaultBackendId: "gone" }, []]) {
    await call("/settings/general", "PUT", patch, 400);
  }
  await app.close();
  app = await createVidecyApp(options());
  expect((await call("/settings")).general).toEqual(general);
  for (const body of [{}, { backendId: "" }]) {
    expect((await call("/sessions", "POST", body, 201)).session.backendId).toBe("api:openai");
  }
  app.store.setSetting("settings:general", { ...general, defaultBackendId: "removed" });
  expect((await call("/sessions", "POST", {}, 201)).session.backendId).toBe("local:harness");
});

test("malformed settings degrade independently without touching plugin config", async () => {
  const db = new Database(options().dbPath);
  for (const name of ["general", "providers", "prompts", "secrets"]) {
    db.run("INSERT OR REPLACE INTO kv_settings VALUES (?, ?, ?)", ["settings:" + name, "{", 1]);
  }
  db.close();
  await app.close();
  app = await createVidecyApp(options());
  const locked = await call("/settings");
  expect(locked.secretStorage.decryptErrors).toEqual(["secrets", "providers"]);
  expect(locked.prompts).toEqual([]);
  expect(app.store.deleteSetting("settings:secrets")).toBe(true);
  expect(app.store.deleteSetting("settings:providers")).toBe(true);
  const snapshot = await call("/settings");
  expect(snapshot.general).toEqual({
    language: "zh-CN", translateTargetLanguage: "auto", autoResumeRateLimit: false, recapOnReturn: false, recapAwayMinutes: 30,
    defaultBackendId: "local:harness",
    theme: "light",
    density: "comfortable",
    fontSize: "md",
    confirmSessionDelete: true,
  });
  expect(snapshot.prompts).toEqual([]);
  expect(snapshot.secrets).toEqual([]);
  expect(snapshot.providers).toHaveLength(2);
  expect(app.store.deleteSetting("settings:providers")).toBe(false);
});

test("public responses mask both key sizes, omit secrets and immediately resolve provider changes", async () => {
  const path = "/settings/secrets/MY_DEPLOY_TOKEN";
  expect(await available()).toBe(false);
  const meta = (await call(path, "PUT", { value: secret })).secret;
  expect(meta).toEqual({ key: "MY_DEPLOY_TOKEN", updatedAt: expect.any(Number) });
  const session = (await call("/sessions", "POST", {}, 201)).session;
  for (const [apiKey, apiKeyMask] of [
    ["short-key", "••••••"],
    [key, "sk-••••abcd"],
  ]) {
    const { provider: view } = await call(provider, "PUT", { apiKey });
    expect(view).toMatchObject({ apiKeyMask, apiKeySource: "settings", apiKeyConfigured: true });
    expect(await available()).toBe(true);
    const listed = { ...meta, encrypted: true, decryptError: false };
    expect((await call("/settings")).secrets).toEqual([listed]);
    expect(await call("/settings/secrets")).toEqual({ secrets: [listed] });
    await call("/sessions/" + session.id + "/export?format=json");
  }
  const view = (await call(provider, "PUT", { baseUrl: "https://example.com/v1///" })).provider;
  expect(view).toMatchObject({
    baseUrl: "https://example.com/v1",
    baseUrlSource: "settings",
    apiKeyMask: "sk-••••abcd",
  });
  process.env.DEEPSEEK_API_KEY = "short-key";
  expect((await call(provider, "PUT", { apiKey: null, baseUrl: null })).provider.apiKeySource).toBe("env");
  delete process.env.DEEPSEEK_API_KEY;
  expect(await available()).toBe(false);
  expect(await call(path, "DELETE")).toEqual({ ok: true, secrets: [] });
  await call(path, "DELETE", undefined, 404);
});

test("invalid providers and reserved or oversize secrets are rejected", async () => {
  for (const baseUrl of ["file:///etc/passwd", "javascript:alert(1)", "https://bad\nurl", "https://", 9]) {
    await call(provider, "PUT", { baseUrl }, 400);
  }
  for (const apiKey of ["", " ", "a\nb", "a\0", "a".repeat(513), false]) await call(provider, "PUT", { apiKey }, 400);
  await call("/settings/providers/custom", "PUT", {}, 404);
  for (const name of ["lower", "A B", "PATH", "NODE_OPTIONS", "VIDECY_INSTANCE_TOKEN", "9BAD"]) {
    await call("/settings/secrets/" + encodeURIComponent(name), "PUT", { value: secret }, 400);
  }
  for (const value of ["", "a\0", "中".repeat(5462), 123]) await call("/settings/secrets/TEST", "PUT", { value }, 400);
});

test("prompts normalize names, validate edits and keep sorted unique results", async () => {
  const input = { name: "/Review", title: "Review", description: "test", content: " review this " };
  const path = "/settings/prompts";
  const { prompt } = await call(path, "POST", input, 201);
  expect(prompt.name).toBe("review");
  await call(path, "POST", { ...input, name: "REVIEW" }, 409);
  for (const patch of [
    { name: "bad slug" },
    { title: "" },
    { description: "a".repeat(161) },
    { content: "x".repeat(16001) },
  ]) {
    await call(path, "POST", { ...input, ...patch }, 400);
  }
  const { prompts } = await call(path, "POST", { ...input, name: "abc" }, 201);
  expect(prompts.map((p: { name: string }) => p.name)).toEqual(["abc", "review"]);
  const item = path + "/" + prompt.id;
  await call(item, "PUT", { name: "abc" }, 409);
  const updated = (await call(item, "PUT", { content: "updated", description: null })).prompt;
  expect(updated.description).toBeUndefined();
  expect(updated.content).toBe("updated");
  expect((await call(item, "DELETE")).prompts).toHaveLength(1);
  await call(item, "PUT", {}, 404);
  await call(item, "DELETE", undefined, 404);
});

test("provider changes reach a real OpenAI SSE endpoint without restarting", async () => {
  const seen: unknown[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      seen.push([
        new URL(req.url).pathname,
        req.headers.get("authorization") === "Bearer " + key,
        ((await req.json()) as { model: string }).model,
      ]);
      return new Response('data: {"choices":[{"delta":{"content":"live-reply"}}]}\n\ndata: [DONE]\n\n', {
        headers: { "Content-Type": "text/event-stream" },
      });
    },
  });
  try {
    await call(provider, "PUT", { baseUrl: server.url.origin + "/v1/", apiKey: key, defaultModel: "custom-model" });
    expect(await available()).toBe(true);
    const { session } = await call("/sessions", "POST", { backendId: "api:deepseek" }, 201);
    expect(await call("/sessions/" + session.id + "/run", "POST", { prompt: "hello" })).toContain("live-reply");
    expect(seen).toEqual([["/v1/chat/completions", true, "custom-model"]]);
  } finally {
    server.stop(true);
  }
});

test("capacity limits still allow edits and replacing existing secrets at the UTF-8 boundary", async () => {
  const prompts = "/settings/prompts";
  const secrets = "/settings/secrets/";
  const input = { name: "first", title: "test", content: "text" };
  const { prompt } = await call(prompts, "POST", input, 201);
  for (let i = 0; i < 100; i++) {
    if (i) await call(prompts, "POST", { ...input, name: "p" + i }, 201);
    await call(secrets + "KEY_" + i, "PUT", { value: secret });
  }
  await call(prompts, "POST", { ...input, name: "overflow" }, 400);
  await call(secrets + "EXTRA", "PUT", { value: secret }, 400);
  await call(prompts + "/" + prompt.id, "PUT", { content: "edited" });
  const value = "界".repeat(5461) + "a";
  await call(secrets + "KEY_0", "PUT", { value });
  await call(secrets + "KEY_0", "PUT", { value: value + "a" }, 400);
  const snapshot = await call("/settings");
  expect(snapshot.prompts).toHaveLength(100);
  expect(snapshot.secrets).toHaveLength(100);
  expect(JSON.stringify(snapshot).includes(value)).toBe(false);
});

test("settings mutations recheck shutdown after a delayed body", async () => {
  const gate = Promise.withResolvers<void>();
  const paths = [
    ["general", "PUT"],
    ["providers/api:deepseek", "PUT"],
    ["secrets/A", "PUT"],
    ["prompts", "POST"],
    ["prompts/x", "DELETE"],
  ];
  const pending = paths.map(([path, method]) =>
    app.fetch(
      new Request("http://localhost/api/settings/" + path, {
        method,
        body: new ReadableStream({
          async start(controller) {
            await gate.promise;
            controller.enqueue(new TextEncoder().encode("{}"));
            controller.close();
          },
        }),
      }),
    ),
  );
  await app.close();
  gate.resolve();
  app = await createVidecyApp(options());
  for (const res of await Promise.all(pending)) expect(res.status).toBe(503);
});

test("provider redacts split deltas, tool arguments and results before SSE, history and export", async () => {
  const credential = crypto.randomUUID();
  const first = credential.slice(0, 13);
  const last = credential.slice(13);
  const seen: unknown[] = [];
  await app.kernel.mountPlugin({
    name: "redaction-check",
    setup(ctx) {
      ctx.registerTool({
        name: "probe",
        description: "Check redaction",
        parameters: { type: "object" },
        execute(args) {
          seen.push(args);
          return "result " + credential;
        },
      });
    },
  });
  await call(provider, "PUT", { apiKey: credential, baseUrl: "https://offline.invalid/v1" });
  const { session } = await call("/sessions", "POST", { backendId: "api:deepseek" }, 201);
  const stream = (...deltas: object[]) =>
    new Response(
      new ReadableStream({
        start(controller) {
          for (const delta of deltas) {
            controller.enqueue(new TextEncoder().encode("data: " + JSON.stringify({ choices: [{ delta }] }) + "\n\n"));
          }
          controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
          controller.close();
        },
      }),
    );
  const transport = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(
      stream(
        { reasoning_content: "think " + first, content: "text " + first },
        { reasoning_content: last, content: last },
        { tool_calls: [{ index: 0, id: "id", function: { name: "probe", arguments: '{"nested":["' + first } }] },
        { tool_calls: [{ index: 0, function: { arguments: last + '"]}' } }] },
      ),
    )
    .mockResolvedValueOnce(stream({ content: " end " + credential + " " + first }));
  try {
    const path = "/sessions/" + session.id;
    const sse = await call(path + "/run", "POST", { prompt: "go" });
    const messages = app.store.listMessages(session.id);
    const reply = messages.at(-1)!;
    for (const data of [sse, messages, await call(path + "/export?format=json"), await call(path + "/messages")]) {
      expect(JSON.stringify(data).includes(credential)).toBe(false);
    }
    const frames = sse
      .split("\n")
      .filter((s: string) => s.startsWith("data:"))
      .map((s: string) => JSON.parse(s.slice(5)));
    for (const type of ["text_delta", "thinking_delta"]) {
      const text = frames
        .filter((ev: { type: string }) => ev.type === type)
        .map((ev: { text: string }) => ev.text)
        .join("");
      expect(text.includes(credential)).toBe(false);
      expect(text).toContain("[REDACTED]");
    }
    expect(reply.content).toBe("text [REDACTED] end [REDACTED] " + first);
    expect(reply.meta?.thinking).toBe("think [REDACTED]");
    expect(reply.meta?.toolCalls?.[0]?.output).toBe("result [REDACTED]");
    expect(seen).toEqual([{ nested: ["[REDACTED]"] }]);
    expect(JSON.stringify(transport.mock.calls[1]?.[1]?.body).includes(credential)).toBe(false);
  } finally {
    transport.mockRestore();
  }
});

test("provider redacts transport exceptions and HTTP errors", async () => {
  const credential = crypto.randomUUID();
  await call(provider, "PUT", { apiKey: credential, baseUrl: "https://offline.invalid" });
  const { session } = await call("/sessions", "POST", { backendId: "api:deepseek" }, 201);
  const transport = spyOn(globalThis, "fetch")
    .mockRejectedValueOnce(new Error("transport " + credential))
    .mockResolvedValueOnce(new Response("rejected " + credential, { status: 401 }));
  try {
    for (const label of ["transport", "rejected"]) {
      const sse = await call("/sessions/" + session.id + "/run", "POST", { prompt: "go" });
      expect(sse.includes(credential)).toBe(false);
      expect(sse).toContain(label + " [REDACTED]");
    }
  } finally {
    transport.mockRestore();
  }
});

test("provider conceals credentials split across reasoning and text without losing legitimate prefixes", async () => {
  const credential = crypto.randomUUID();
  await call(provider, "PUT", { apiKey: credential, baseUrl: "https://offline.invalid" });
  const { session } = await call("/sessions", "POST", { backendId: "api:deepseek" }, 201);
  const content = [
    { reasoning_content: "cross " + credential.slice(0, 7) },
    { content: credential.slice(7, 19) },
    { content: credential.slice(19) + " fine " },
    { reasoning_content: "independent " + credential.slice(0, 7) },
    { content: credential.slice(7, 10) },
    { reasoning_content: credential.slice(7) },
  ]
    .map((delta) => "data: " + JSON.stringify({ choices: [{ delta }] }) + "\n\n")
    .join("");
  const transport = spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(content));
  try {
    const sse = await call("/sessions/" + session.id + "/run", "POST", { prompt: "go" });
    const reply = app.store.listMessages(session.id).at(-1)!;
    expect(sse.includes(credential)).toBe(false);
    expect(reply.meta?.thinking?.includes(credential)).toBe(false);
    expect(reply.meta?.thinking).toBe("cross [REDACTED]independent [REDACTED]");
    expect(reply.content).toBe(" fine " + credential.slice(7, 10));
  } finally {
    transport.mockRestore();
  }
});

test("provider rejects non-numeric and negative usage before it reaches SSE", async () => {
  const credential = crypto.randomUUID();
  await call(provider, "PUT", { apiKey: credential, baseUrl: "https://offline.invalid" });
  const { session } = await call("/sessions", "POST", { backendId: "api:deepseek" }, 201);
  const frames = [
    {
      prompt_tokens: credential,
      completion_tokens: { value: credential },
      prompt_tokens_details: { cached_tokens: credential },
    },
    { prompt_tokens: -1, completion_tokens: "12", prompt_cache_hit_tokens: credential },
    {
      prompt_tokens: 0,
      completion_tokens: 3,
      prompt_tokens_details: { cached_tokens: -3 },
      prompt_cache_hit_tokens: 2,
    },
  ]
    .map((usage) => "data: " + JSON.stringify({ usage }) + "\n\n")
    .join("");
  const transport = spyOn(globalThis, "fetch").mockResolvedValueOnce(
    new Response(
      frames +
        'data: {"usage":{"prompt_tokens":1e999,"completion_tokens":-1}}\n\n' +
        'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n',
    ),
  );
  try {
    const sse = await call("/sessions/" + session.id + "/run", "POST", { prompt: "go" });
    expect(sse.includes(credential)).toBe(false);
    const usage = sse
      .split("\n")
      .filter((line: string) => line.startsWith("data:"))
      .map((line: string) => JSON.parse(line.slice(5)))
      .filter((ev: { type: string }) => ev.type === "usage");
    expect(usage).toEqual([{ type: "usage", inputTokens: 0, contextTokens: 0, outputTokens: 3, cachedInputTokens: 2 }]);
    expect(app.store.listMessages(session.id).at(-1)?.meta?.usage).toEqual({
      inputTokens: 0,
      contextTokens: 0,
      outputTokens: 3,
      cachedInputTokens: 2,
    });
  } finally {
    transport.mockRestore();
  }
});

test("provider base URLs reject credentials, queries and fragments and hide unsafe environment URLs", async () => {
  const previous = process.env.DEEPSEEK_BASE_URL;
  const view = async () => (await call("/settings")).providers.find((p: { id: string }) => p.id === "api:deepseek");
  try {
    for (const baseUrl of [
      "https://example.org/v1?key=" + secret,
      "https://example.org/v1#" + secret,
      "https://" + secret + "@example.org",
      "https://user:" + secret + "@example.org",
      "https://example.org/v1?",
      "https://example.org/v1#",
      "https://example.org/\tpath",
      "file:///tmp",
    ]) {
      await call(provider, "PUT", { baseUrl }, 400);
      process.env.DEEPSEEK_BASE_URL = baseUrl;
      expect(await view()).toMatchObject({ baseUrlSource: "default", baseUrl: "https://api.deepseek.com/v1" });
    }
    process.env.DEEPSEEK_BASE_URL = "http://localhost:4567/v1///";
    expect(await view()).toMatchObject({ baseUrlSource: "env", baseUrl: "http://localhost:4567/v1" });
  } finally {
    if (previous === undefined) delete process.env.DEEPSEEK_BASE_URL;
    else process.env.DEEPSEEK_BASE_URL = previous;
  }
});

test("provider usage excludes numeric credentials, fractions and unsafe integers", async () => {
  const number = 1000000000 + crypto.getRandomValues(new Uint32Array(1))[0];
  await call(provider, "PUT", { apiKey: String(number), baseUrl: "https://offline.invalid" });
  const { session } = await call("/sessions", "POST", { backendId: "api:deepseek" }, 201);
  const frames = [
    { prompt_tokens: number, completion_tokens: number, prompt_tokens_details: { cached_tokens: number } },
    { prompt_tokens: 1.5, completion_tokens: Number.MAX_SAFE_INTEGER + 1, prompt_cache_hit_tokens: number },
    { prompt_tokens: 4, completion_tokens: number, prompt_tokens_details: { cached_tokens: 0 } },
  ]
    .map((usage) => "data: " + JSON.stringify({ usage }) + "\n\n")
    .join("");
  const transport = spyOn(globalThis, "fetch").mockResolvedValueOnce(
    new Response(frames + 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n'),
  );
  try {
    const sse = await call("/sessions/" + session.id + "/run", "POST", { prompt: "go" });
    expect(sse.includes(String(number))).toBe(false);
    const usage = sse
      .split("\n")
      .filter((line: string) => line.startsWith("data:"))
      .map((line: string) => JSON.parse(line.slice(5)))
      .filter((ev: { type: string }) => ev.type === "usage");
    expect(usage).toEqual([{ type: "usage", inputTokens: 4, contextTokens: 4, cachedInputTokens: 0 }]);
    expect(app.store.listMessages(session.id).at(-1)?.meta?.usage).toEqual({
      inputTokens: 4,
      contextTokens: 4,
      cachedInputTokens: 0,
    });
  } finally {
    transport.mockRestore();
  }
});

test("provider filters the final merged delta order during streaming and flush", async () => {
  // Keep `a[0]` absent from `a.slice(1)`, `b`, `c`, and `[REDACTED]` so prefix buffering cannot collide at boundaries.
  const [a, b, c] = [
    "x-11111111-1111-4111-8111-111111111111",
    "y-22222222-2222-4222-8222-222222222222",
    "z-33333333-3333-4333-8333-333333333333",
  ];
  for (const [credential, parts, expected] of [
    [a + b + c, [a, b, a + b, b + c], b + "[REDACTED]" + a + b],
    [a + b + c + a, [a + b, a, c], "[REDACTED]"],
  ] as const) {
    await call(provider, "PUT", { apiKey: credential, baseUrl: "https://offline.invalid" });
    const { session } = await call("/sessions", "POST", { backendId: "api:deepseek" }, 201);
    const frames = parts
      .map((part, i) => {
        const delta = i % 2 ? { content: part } : { reasoning_content: part };
        return "data: " + JSON.stringify({ choices: [{ delta }] }) + "\n\n";
      })
      .join("");
    const transport = spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(frames + "data: [DONE]\n\n"));
    try {
      const sse = await call("/sessions/" + session.id + "/run", "POST", { prompt: "go" });
      const merged = sse
        .split("\n")
        .filter((line: string) => line.startsWith("data:"))
        .map((line: string) => JSON.parse(line.slice(5)))
        .filter((event: { type: string }) => ["thinking_delta", "text_delta"].includes(event.type))
        .map((event: { text: string }) => event.text)
        .join("");
      expect(merged.includes(credential)).toBe(false);
      expect(merged).toBe(expected);
    } finally {
      transport.mockRestore();
    }
  }
});

test("provider does not send credentials to an invalid environment URL or silently redirect them", async () => {
  const previous = process.env.DEEPSEEK_BASE_URL;
  process.env.DEEPSEEK_BASE_URL = "https://example.org/v1?value=" + secret;
  const transport = spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("data: [DONE]\n\n"));
  try {
    await call(provider, "PUT", { apiKey: key });
    const { session } = await call("/sessions", "POST", { backendId: "api:deepseek" }, 201);
    const sse = await call("/sessions/" + session.id + "/run", "POST", { prompt: "go" });
    expect(transport.mock.calls.length).toBe(0);
    expect(sse).toContain("DEEPSEEK_BASE_URL");
  } finally {
    transport.mockRestore();
    if (previous === undefined) delete process.env.DEEPSEEK_BASE_URL;
    else process.env.DEEPSEEK_BASE_URL = previous;
  }
});
