import { test, expect, spyOn } from "bun:test";
import { fixture, completion } from "./phase2-fixture";
test("utility reasoning and title instructions, isolated vision transcription", async () => {
  await using f = await fixture();
  await f.create(undefined, { models: [{ id: "m", enabled: true, capabilities: { vision: false } }] });
  await f.create("api:tool");
  await f.call("settings/chat", "PUT", { streamResponse: false });
  const id = await f.session();
  const transport = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(completion("sample"))
    .mockResolvedValueOnce(completion("description"))
    .mockResolvedValueOnce(completion("reply"))
    .mockResolvedValueOnce(completion("[P2] title"));
  const body = (i: number) => JSON.parse(String(transport.mock.calls[i][1]?.body));
  try {
    await f.call("settings/models", "PUT", { toolModel: "api:tool::fast", visionFallbackModel: "api:tool::vision" });
    expect((await f.call("settings/tool-model/test", "POST", {})).ok).toBe(true);
    expect(body(0).model).toBe("fast");
    expect(body(0).reasoning_effort).toBeUndefined();
    await f.call("settings/models", "PUT", { titleInstructions: "前缀 [P2]", toolModelReasoning: "high" });
    const dataUrl =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    await f.run(id, "look", { attachments: [{ id: "img", name: "a.png", mimeType: "image/png", size: 68, dataUrl }] });
    expect(JSON.stringify(body(1))).toContain(dataUrl);
    expect(JSON.stringify(body(2))).not.toContain(dataUrl);
    expect(JSON.stringify(body(2))).toContain("<image_descriptions>");
    expect((await f.call("sessions/" + id + "/title", "POST", {})).title).toBe("[P2] title");
    expect(body(3)).toMatchObject({ reasoning_effort: "high", model: "fast" });
    expect(body(3).messages[0].content).toContain("前缀 [P2]");
    expect(body(3).tools).toBeUndefined();
  } finally {
    transport.mockRestore();
  }
});
test("tool filters and timeout only affect routing, never expose tools to selector", async () => {
  await using f = await fixture();
  await f.create();
  const { app, session, run, call } = f;
  await app.kernel.mountPlugin({
    name: "selectors",
    setup(ctx) {
      for (const name of ["write_file", "search_docs"])
        ctx.registerTool({ name, description: name, parameters: { type: "object" }, execute: () => "ok" });
    },
  });
  const id = await session();
  const selected: string[][] = [];
  let aborted = 0;
  const transport = spyOn(globalThis, "fetch").mockImplementation((async (_, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.model === "router") {
      expect(body.tools).toBeUndefined();
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 1500);
        init?.signal?.addEventListener("abort", () => {
          aborted++;
          clearTimeout(timer);
          reject(init.signal?.reason);
        });
      });
      return completion('["search_docs"]');
    }
    selected.push((body.tools ?? []).map((t: any) => t.function.name));
    return completion("done");
  }) as typeof fetch);
  try {
    for (const defaultToolSelection of ["all", "none", "auto"]) {
      await call("settings/chat", "PUT", { streamResponse: false, defaultToolSelection });
      await run(id, "write_file");
    }
    await call("settings/models", "PUT", { toolModel: "api:sample::router" });
    for (const autoSelectWaitSeconds of [1, 5]) {
      await call("settings/chat", "PUT", { autoSelectWaitSeconds });
      await run(id, "write_file");
    }
    expect(aborted).toBe(1);
    expect(selected).toEqual([["write_file", "search_docs"], [], ["write_file"], ["write_file"], ["search_docs"]]);
  } finally {
    transport.mockRestore();
  }
}, 10000);
test("background title is opt-in, does not hold the reply and is cancelled at shutdown", async () => {
  await using f = await fixture();
  await f.create();
  const id = await f.session();
  await f.call("settings/chat", "PUT", { streamResponse: false });
  let signal: AbortSignal | undefined;
  let cleaned = false;
  const transport = spyOn(globalThis, "fetch").mockImplementation((async (_, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.model !== "title") return completion("done");
    signal = init!.signal!;
    await new Promise<void>((resolve) => signal!.addEventListener("abort", () => resolve(), { once: true }));
    await Bun.sleep(80);
    cleaned = true;
    throw signal.reason;
  }) as typeof fetch);
  try {
    await f.run(id, "first");
    await f.run(id);
    expect(transport.mock.calls.length).toBe(2);
    expect(f.app.store.getSession(id)?.title).toBe("first");
    await f.call("settings/models", "PUT", { toolModel: "api:sample::title", autoUpdateTitle: true });
    expect(await f.run(id)).toContain("done");
    expect(signal?.aborted).toBe(false);
    await f.app.close();
    expect(signal?.aborted).toBe(true);
    expect(cleaned).toBe(true);
    await f.call("sessions/" + id + "/title", "POST", {}, 503);
  } finally {
    transport.mockRestore();
  }
});

for (const manual of [false, true]) {
  test("late background title cannot overwrite " + (manual ? "manual rename" : "newer title"), async () => {
    await using f = await fixture();
    await f.create();
    const id = await f.session();
    await f.call("settings/chat", "PUT", { streamResponse: false });
    await f.call("settings/models", "PUT", { toolModel: "api:sample::title", autoUpdateTitle: true });
    const first = Promise.withResolvers<Response>();
    let titles = 0;
    const transport = spyOn(globalThis, "fetch").mockImplementation((async (_, init) => {
      const body = JSON.parse(String(init!.body));
      if (body.model !== "title") return completion("reply");
      return ++titles === 1 ? first.promise : completion("new title");
    }) as typeof fetch);
    try {
      await f.run(id, "one");
      await f.run(id, "two");
      expect(titles).toBe(1);
      if (manual) await f.call("sessions/" + id, "PATCH", { title: "manual" });
      else await f.run(id, "three");
      const title = () => f.app.store.getSession(id)?.title;
      const expected = manual ? "manual" : "new title";
      for (let i = 0; i < 50 && title() !== expected; i++) await Bun.sleep(10);
      expect(title()).toBe(expected);
      first.resolve(completion("old title"));
      await Bun.sleep(50);
      expect(title()).toBe(expected);
    } finally {
      first.resolve(completion("old title"));
      transport.mockRestore();
    }
  });
}

test("a title written during the next reply does not suppress that reply's newer title", async () => {
  await using f = await fixture();
  await f.create();
  const id = await f.session();
  await f.call("settings/chat", "PUT", { streamResponse: false });
  await f.call("settings/models", "PUT", { toolModel: "api:sample::title", autoUpdateTitle: true });
  const secondTitle = Promise.withResolvers<Response>();
  const thirdStarted = Promise.withResolvers<void>();
  const thirdReply = Promise.withResolvers<Response>();
  let titles = 0;
  const transport = spyOn(globalThis, "fetch").mockImplementation((async (_, init) => {
    const body = JSON.parse(String(init!.body));
    if (body.model === "title") return ++titles === 1 ? secondTitle.promise : completion("third title");
    if (body.messages.at(-1).content === "three") {
      thirdStarted.resolve();
      return thirdReply.promise;
    }
    return completion("reply");
  }) as typeof fetch);
  const waitForTitle = async (expected: string) => {
    for (let i = 0; i < 100 && f.app.store.getSession(id)?.title !== expected; i++) await Bun.sleep(10);
    expect(f.app.store.getSession(id)?.title).toBe(expected);
  };
  try {
    await f.run(id, "one");
    await f.run(id, "two");
    expect(titles).toBe(1);
    const third = f.run(id, "three");
    await thirdStarted.promise;
    secondTitle.resolve(completion("second title"));
    await waitForTitle("second title");
    thirdReply.resolve(completion("third reply"));
    expect(await third).toContain("third reply");
    expect(titles).toBe(2);
    await waitForTitle("third title");
  } finally {
    secondTitle.resolve(completion("second title"));
    thirdReply.resolve(completion("third reply"));
    transport.mockRestore();
  }
});
