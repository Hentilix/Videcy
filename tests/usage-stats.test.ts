import { test, expect } from "bun:test";
import { fixture } from "./phase2-fixture";
test("rank before branch filters, reprice historical cache usage", async () => {
  await using f = await fixture();
  await f.create();
  const store = f.app.store,
    id = await f.session();
  store.appendMessage({ sessionId: id, role: "user", content: "hi" });
  const entry = {
    sessionId: id,
    role: "assistant" as const,
    backendId: "api:sample",
    model: "m",
    content: "answer",
    meta: { usage: { inputTokens: 100, cachedInputTokens: 20, outputTokens: 10, cacheWriteTokens: 5 } },
  };
  const msg = store.appendMessage(entry);
  const child = store.branchSession(id, msg.id, "api:sample");
  if (typeof child === "string") throw Error(child);
  store.appendMessage({ ...entry, sessionId: child.id, model: "other" });
  const stats = () => f.call("stats?range=today&model=m");
  expect((await stats()).unpricedModels).toEqual([{ backendId: "api:sample", model: "m" }]);
  await f.call("settings/providers/api:sample", "PUT", {
    models: [
      {
        id: "m",
        enabled: true,
        pricing: { inputPerMillion: 1, outputPerMillion: 2, cacheReadPerMillion: 3, cacheWritePerMillion: 4 },
      },
    ],
  });
  expect(await stats()).toMatchObject({
    totals: { replies: 1, costUsd: 0.00018 },
    cacheHitRate: 0.2,
    unpricedModels: [],
  });
  expect((await f.call("stats?range=all")).totals.replies).toBe(2);
  await f.call("stats?range=bad", "GET", undefined, 400);
});
test("UTC windows use injected now and exclude inherited messages before filtering", async () => {
  await using f = await fixture();
  const { store } = f.app;
  const sessionId = await f.session("local:harness");
  const msg = store.appendMessage({
    sessionId,
    role: "assistant",
    model: "a",
    content: "old",
    meta: { usage: { costUsd: 0.123 } },
  });
  const nowMs = msg.createdAt + 10 * 86400000;
  for (const range of ["today", "7d", "week"] as const)
    expect(store.getDetailedUsageStats({ range, nowMs }).totals.replies).toBe(0);
  for (const range of ["30d", "all"] as const)
    expect(store.getDetailedUsageStats({ range, nowMs }).totals.costUsd).toEqual(0.123);
});
