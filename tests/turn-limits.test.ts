import { test, expect } from "bun:test";
import { fixture } from "./phase4-fixture";
const f = fixture(),
  { call } = f;
import { RunManager } from "../src/core/run-manager";
import { SettingsManager } from "../src/core/settings";
import { createOpenAiCompatBackend } from "../src/backends/api-openai";
test("soft time and cumulative turn cost persist terminal reasons", async () => {
  const { kernel, store } = f.app;
  const settings = new SettingsManager(store, []);
  const manager = new RunManager(kernel, store, { settings, minuteMs: 15 });
  await kernel.mountPlugin({
    name: "limits",
    setup(ctx) {
      ctx.registerBackend({
        id: "local:limits",
        name: "limits",
        description: "limits",
        kind: "local",
        available: () => true,
        async run(req, emit) {
          emit({ type: "text_delta", text: "first" });
          for (let i = 0; i < 2 && !req.signal.aborted; i++) {
            emit({ type: "usage", costUsd: 0.006 });
            await Bun.sleep(25);
          }
          emit({ type: "done", finishReason: req.signal.aborted ? "aborted" : "stop" });
        },
      });
    },
  });
  for (const [minutes, cost, reason] of [
    [0, 0, "stop"],
    [1, 0, "time_limit"],
    [0, 0.01, "cost_limit"],
  ] as const) {
    await call("/settings/chat", "PUT", { maxTurnMinutes: minutes, maxTurnCostUsd: cost });
    const session = store.createSession({ backendId: "local:limits", cwd: f.dir });
    const result = manager.submit({ sessionId: session.id, prompt: "test" });
    if (result.kind !== "stream") throw Error(result.kind);
    expect(await new Response(result.stream).text()).toContain(reason);
    expect(store.listMessages(session.id).at(-1)?.meta?.finishReason).toBe(reason);
  }
  await manager.close();
});
test("HTTP 429 backoff, cancellation and image offload", async () => {
  let count = 0,
    images = 0;
  const original = globalThis.fetch;
  globalThis.fetch = Object.assign(async (url: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(url, init);
    images = ((await req.text()).match(/"type":"image_url"/g) ?? []).length;
    if (++count === 1) return new Response("", { status: 429, headers: { "Retry-After": "1" } });
    return Response.json({ choices: [{ message: { content: "success" }, finish_reason: "stop" }] });
  }, original) as typeof fetch;
  try {
    const settings = new SettingsManager(f.app.store, []);
    const backend = createOpenAiCompatBackend({
      id: "api:limits",
      name: "test",
      description: "",
      baseUrlEnv: "",
      apiKeyEnv: "",
      defaultBaseUrl: "https://example.org/v1",
      defaultModel: "test",
      resolveOverride: () => ({ requireApiKey: false }),
      resolveChatSettings: () => settings.getChat(),
    });
    await f.app.kernel.mountPlugin({
      name: "limited",
      setup(ctx) {
        ctx.registerBackend(backend);
      },
    });
    for (const mode of ["disabled", "retry", "cancel"]) {
      count = 0;
      await call("/settings/general", "PUT", { autoResumeRateLimit: mode !== "disabled" });
      await call("/settings/chat", "PUT", { imageOffloadAt: mode === "disabled" ? 0 : 2, streamResponse: false });
      const { id } = f.app.store.createSession({ backendId: backend.id, cwd: f.dir });
      const image = () => ({
        id: crypto.randomUUID(),
        name: "a.png",
        size: 68,
        mimeType: "image/png" as const,
        dataUrl:
          "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      });
      f.app.store.appendMessage({
        sessionId: id,
        role: "user",
        content: "history",
        meta: { attachments: [image(), image(), image()] },
      });
      const result = f.app.runManager.submit({ sessionId: id, prompt: "test", attachments: [image()] });
      if (result.kind !== "stream") throw Error(result.kind);
      if (mode === "cancel") setTimeout(() => f.app.runManager.cancel(id), 80);
      const out = await new Response(result.stream).text();
      expect(out).toContain(mode === "disabled" ? "HTTP 429" : mode === "retry" ? "success" : "aborted");
      expect(images).toBe(mode === "disabled" ? 4 : 2);
      expect(count).toBe(mode === "retry" ? 2 : 1);
    }
  } finally {
    globalThis.fetch = original;
  }
});
test("configured token pricing stops OpenAI before a second tool round", async () => {
  await call(
    "/settings/providers",
    "POST",
    {
      id: "api:sample",
      baseUrl: "https://example.invalid/v1",
      defaultModel: "m",
      requireApiKey: false,
      models: [{ id: "m", enabled: true, pricing: { inputPerMillion: 10 } }],
    },
    201,
  );
  let requests = 0,
    executed = 0;
  await f.app.kernel.mountPlugin({
    name: "budget-probe",
    setup(ctx) {
      ctx.registerTool({
        name: "budget_read",
        description: "read",
        parameters: { type: "object", properties: {} },
        async execute() {
          executed++;
          return { output: "ok", isError: false };
        },
      });
    },
  });
  const original = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async () =>
      Response.json({
        usage: { prompt_tokens: 1200 },
        choices: [
          ++requests === 1
            ? {
                finish_reason: "tool_calls",
                message: {
                  content: "",
                  tool_calls: [{ id: "one", type: "function", function: { name: "budget_read", arguments: "{}" } }],
                },
              }
            : { finish_reason: "stop", message: { content: "answer" } },
        ],
      }),
    original,
  );
  try {
    for (const limit of [0, 0.01]) {
      requests = executed = 0;
      await call("/settings/chat", "PUT", { streamResponse: false, maxTurnCostUsd: limit });
      const session = f.app.store.createSession({ backendId: "api:sample", cwd: f.dir });
      await call("/sessions/" + session.id + "/run", "POST", { prompt: "read" });
      expect(f.app.store.listMessages(session.id).at(-1)?.meta?.finishReason).toBe(limit ? "cost_limit" : "stop");
      expect(requests).toBe(limit ? 1 : 2);
      expect(executed).toBe(limit ? 0 : 1);
    }
  } finally {
    globalThis.fetch = original;
  }
});
