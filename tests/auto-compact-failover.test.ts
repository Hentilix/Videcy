import { test, expect, spyOn } from "bun:test";
import { fixture, completion } from "./phase2-fixture";
test("503 switches before output only and attributes backup usage", async () => {
  await using f = await fixture();
  await f.create();
  await f.create("api:backup");
  const id = await f.session();
  await f.call("settings/chat", "PUT", { streamResponse: false });
  const transport = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(new Response("", { status: 503 }))
    .mockResolvedValueOnce(new Response("", { status: 503 }))
    .mockResolvedValueOnce(completion("recovered"));
  try {
    expect(await f.run(id)).toContain("HTTP 503");
    await f.call("settings/chat", "PUT", { fallbackModels: ["api:backup::m2"] });
    const sse = await f.run(id);
    expect(sse).toContain("recovered");
    expect(sse).not.toContain('"type":"error"');
    expect(f.app.store.listMessages(id).at(-1)).toMatchObject({
      backendId: "api:backup",
      model: "m2",
      meta: { fallbackFrom: "api:sample" },
    });
  } finally {
    transport.mockRestore();
  }
});
test("automatic compaction respects model window, threshold, keepRecent and summary net reduction", async () => {
  await using f = await fixture();
  await f.create(undefined, { models: [{ id: "m", enabled: true, contextWindow: 4096 }] });
  const id = await f.session();
  for (let i = 0; i < 8; i++)
    f.app.store.appendMessage({
      sessionId: id,
      role: "assistant",
      content: "history".repeat(200),
      meta: { usage: { contextTokens: 3072 } },
    });
  const prefs = (patch: object) => f.call("settings/chat", "PUT", patch);
  await prefs({ streamResponse: false, autoCompactKeepRecent: 2, autoCompactThreshold: 65 });
  expect((await f.call("sessions/" + id + "/context")).compaction.compactableCount).toBe(6);
  const answer = () => Response.json({ choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 3072 } });
  const transport = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(answer())
    .mockResolvedValueOnce(answer())
    .mockResolvedValueOnce(completion("semantic summary"))
    .mockResolvedValueOnce(answer());
  const summaries = () => f.app.store.listMessages(id).filter((m) => m.meta?.compaction);
  try {
    await f.run(id);
    expect(summaries()).toHaveLength(0);
    await prefs({ autoCompactEnabled: true, autoCompactThreshold: 90 });
    await f.run(id);
    expect(summaries()).toHaveLength(0);
    await prefs({ autoCompactThreshold: 65, autoCompactSummaryModel: "api:sample::summary" });
    await f.run(id);
    expect(summaries()).toHaveLength(1);
    expect(summaries()[0].content).toContain("semantic summary");
    expect(JSON.parse(String(transport.mock.calls[3][1]?.body)).messages).toHaveLength(4);
  } finally {
    transport.mockRestore();
  }
});
test("no fallback after first content, on 401 or after abort", async () => {
  await using f = await fixture();
  await f.create();
  const id = await f.session();
  await f.call("settings/chat", "PUT", { fallbackModels: ["api:sample::fallback"] });
  await f.app.kernel.mountPlugin({
    name: "fault",
    setup(ctx) {
      ctx.registerBackend({
        id: "fault",
        kind: "local",
        name: "fault",
        description: "",
        available: () => true,
        async run(req, emit) {
          if (req.prompt === "partial") emit({ type: "thinking_delta", text: "emitted" });
          if (req.prompt === "cancel") f.app.runManager.cancel(req.sessionId);
          throw Error(req.prompt === "denied" ? "HTTP 401" : "HTTP 503");
        },
      });
    },
  });
  const transport = spyOn(globalThis, "fetch").mockResolvedValue(new Response("unexpected"));
  try {
    for (const prompt of ["partial", "denied", "cancel"]) {
      const sse = await f.run(id, prompt, { backendId: "fault" });
      expect(sse).not.toContain("切换至备用模型");
      expect(sse).toContain(prompt === "cancel" ? "aborted" : prompt === "partial" ? "emitted" : "HTTP 401");
    }
    expect(transport.mock.calls).toHaveLength(0);
  } finally {
    transport.mockRestore();
  }
});
test("short history cannot grow from automatic summaries", async () => {
  await using f = await fixture();
  const id = await f.session("local:harness");
  for (let i = 0; i < 5; i++)
    f.app.store.appendMessage({
      sessionId: id,
      role: "assistant",
      content: "a",
      meta: { usage: { contextTokens: 900, contextWindow: 1000 } },
    });
  await f.call("settings/chat", "PUT", { autoCompactEnabled: true });
  await f.run(id);
  expect(f.app.store.listMessages(id).some((m) => m.meta?.compaction)).toBe(false);
});
test("manual compaction and slash command use selected summary, fail back to local text without losing recent messages", async () => {
  await using f = await fixture();
  await f.create();
  await f.app.kernel.mountPlugin((await import("../plugins/slash-commands")).default);
  await f.call("settings/chat", "PUT", {
    streamResponse: false,
    autoCompactKeepRecent: 2,
    autoCompactSummaryModel: "api:sample::summary",
  });
  const transport = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(completion("manual summary"))
    .mockResolvedValueOnce(completion("slash summary"))
    .mockResolvedValueOnce(new Response("", { status: 503 }));
  try {
    for (const expected of ["manual summary", "slash summary", "## 上下文摘要"]) {
      const id = await f.session();
      for (let n = 0; n < 8; n++)
        f.app.store.appendMessage({ sessionId: id, role: "user", content: "history".repeat(200) });
      if (expected === "slash summary") await f.run(id, "/compact");
      else await f.call("sessions/" + id + "/compact", "POST", {});
      const summary = f.app.store.listMessages(id).find((m) => m.meta?.compaction);
      expect(summary?.content).toContain(expected);
      expect(summary?.meta?.compaction).toMatchObject({ keptRecentCount: 2 });
    }
  } finally {
    transport.mockRestore();
  }
});
test("unavailable providers are skipped in order before invocation", async () => {
  await using f = await fixture();
  const ids = ["offline", "offline-two", "online"];
  const calls: string[] = [];
  await f.app.kernel.mountPlugin({
    name: "routes",
    setup(ctx) {
      for (const id of ids)
        ctx.registerBackend({
          id,
          name: id,
          description: "",
          kind: "local",
          available: () => id === "online",
          async run(req, emit) {
            calls.push(id);
            emit({ type: "text_delta", text: "reply" });
            emit({ type: "done", finishReason: "stop" });
          },
        });
    },
  });
  await f.call("settings/chat", "PUT", { fallbackModels: ids.slice(1) });
  await f.run(await f.session(ids[0]));
  expect(calls).toEqual(["online"]);
});

test("compaction redacts rotated headers from historical goals and focus before persistence", async () => {
  await using f = await fixture();
  await f.create();
  const id = await f.session();
  f.app.store.appendMessage({ sessionId: id, role: "user", content: "goal " + f.secret + " notes".repeat(500) });
  await f.call("settings/providers/api:sample", "PUT", { customHeaders: { "X-Token": f.secret } });
  const response = await f.call("sessions/" + id + "/compact", "POST", { keepRecent: 0, focus: f.secret });
  expect(response.message.content).toContain("goal [REDACTED]");
  const saved = f.app.store.listMessages(id).at(-1)!;
  expect(saved.meta?.compaction).toMatchObject({ focus: "[REDACTED]" });
  expect(JSON.stringify(saved).includes(f.secret)).toBe(false);
});

test("a failed second summary preserves the first model's free text", async () => {
  await using f = await fixture();
  await f.create();
  const id = await f.session();
  await f.call("settings/chat", "PUT", { streamResponse: false, autoCompactSummaryModel: "api:sample" });
  const transport = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(completion("retain original objective"))
    .mockResolvedValueOnce(new Response("", { status: 503 }))
    .mockResolvedValueOnce(new Response("", { status: 503 }));
  try {
    const compact = async () => {
      f.app.store.appendMessage({ sessionId: id, role: "user", content: "notes ".repeat(500) });
      return f.call("sessions/" + id + "/compact", "POST", { keepRecent: 0 });
    };
    expect((await compact()).message.content).toBe("retain original objective");
    f.app.store.appendMessage({ sessionId: id, role: "user", content: "x" });
    expect((await f.call("sessions/" + id + "/compact", "POST", { keepRecent: 0 })).compacted).toBe(false);
    expect(f.app.store.listMessages(id).at(-1)?.content).toBe("x");
    const again = await compact();
    expect(again.message.content).toContain("## 上下文摘要");
    expect(again.message.content).toContain("retain original objective");
    expect(again.stats.savedTokens).toBeGreaterThan(0);
  } finally {
    transport.mockRestore();
  }
});

for (const stop of ["cancel", "close"]) {
  test(stop + " interrupts a pending fallback availability check", async () => {
    await using f = await fixture();
    const started = Promise.withResolvers<void>(),
      gate = Promise.withResolvers<boolean>();
    let invoked = false;
    await f.app.kernel.mountPlugin({
      name: "pending",
      setup(ctx) {
        ctx.registerBackend({
          id: "slow",
          name: "slow",
          kind: "local",
          description: "",
          available() {
            started.resolve();
            return gate.promise;
          },
          async run() {
            invoked = true;
          },
        });
      },
    });
    await f.create(undefined, { enabled: false });
    await f.call("settings/chat", "PUT", { fallbackModels: ["slow"] });
    const id = await f.session();
    const pending = f.run(id);
    await started.promise;
    const done = stop === "close" ? f.app.close() : (f.app.runManager.cancel(id), pending);
    const timely = await Promise.race([done.then(() => true), Bun.sleep(350).then(() => false)]);
    gate.resolve(true);
    await done;
    expect(await pending).toContain("aborted");
    expect(invoked).toBe(false);
    expect(timely).toBe(true);
  });
}

test("a short secret does not break registered API source IDs or usage pricing", async () => {
  await using f = await fixture();
  await f.create(undefined, { models: [{ id: "m", enabled: true, pricing: { inputPerMillion: 2 } }] });
  const id = await f.session();
  await f.call("settings/chat", "PUT", { streamResponse: false });
  await f.call("settings/secrets/SHORT", "PUT", { value: "api" });
  const transport = spyOn(globalThis, "fetch").mockResolvedValueOnce(
    Response.json({ choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 1000 } }),
  );
  try {
    const stream = await f.run(id);
    expect(f.app.store.listMessages(id).at(-1)?.backendId).toBe("api:sample");
    expect((await f.call("stats")).totals.costUsd).toBeCloseTo(0.002, 8);
    const frames = stream
      .trim()
      .split("\n\n")
      .map((line: string) => JSON.parse(line.slice(5)));
    expect(frames.find((e: any) => e.type === "source").backendId).toBe("api:sample");
    expect(frames.find((e: any) => e.type === "assistant_message").message.backendId).toBe("api:sample");
    expect((await f.call("sessions/" + id + "/messages")).messages.at(-1).backendId).toBe("api:sample");
  } finally {
    transport.mockRestore();
  }
});

test("same-provider fallback records the original backend even with a short secret", async () => {
  await using f = await fixture();
  await f.create();
  await f.call("settings/chat", "PUT", { streamResponse: false, fallbackModels: ["api:sample::other"] });
  await f.call("settings/secrets/SHORT", "PUT", { value: "api" });
  const transport = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(new Response("", { status: 503 }))
    .mockResolvedValueOnce(completion("recovered"));
  try {
    const id = await f.session();
    const stream = await f.run(id);
    const reply = f.app.store.listMessages(id).at(-1)!;
    expect(reply.model).toBe("other");
    expect(reply.meta?.fallbackFrom).toBe("api:sample");
    expect(stream).toContain('"fallbackFrom":"api:sample"');
  } finally {
    transport.mockRestore();
  }
});
