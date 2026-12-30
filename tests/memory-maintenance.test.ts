import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { Database } from "bun:sqlite";
import { fixture } from "./phase2-fixture";
import { filterAndRankMemories } from "../src/core/context";
import type { MemoryEnhancerService } from "../src/core/types";
const base = "ext/memory-maintenance/";
async function enable(f: Awaited<ReturnType<typeof fixture>>) {
  expect((await f.app.pluginHost.loadFile(resolve("plugins/memory-maintenance.ts"))).status).toBe("disabled");
  await f.call(base + "archives", "GET", undefined, 404);
  await f.call("plugins/user%3Amemory-maintenance/enabled", "PUT", { enabled: true });
  return f.app.kernel.getService<MemoryEnhancerService>("memory-enhancer")!;
}
const item = { title: "alpha", content: "short", tags: [], scope: "global", pinned: false } as const;
test("weak lexical matches, vector ordering and actual Float32 cascade", async () => {
  await using f = await fixture();
  const store = f.app.store;
  const a = store.createMemory({ ...item, tags: [] }),
    b = store.createMemory({ ...item, title: "beta", tags: [] });
  expect(filterAndRankMemories([a, b], { q: "alpha other", minSimilarity: 0 })).toEqual([a]);
  expect(filterAndRankMemories([a, b], { q: "alpha other", minSimilarity: 0.95 })).toEqual([]);
  expect(
    filterAndRankMemories([a, b], {
      q: "alpha",
      vectorScores: new Map([
        [a.id, 0],
        [b.id, 1],
      ]),
    })[0],
  ).toEqual(b);
  store.memoryEmbeddings.upsert(a.id, "model", "hash", new Float32Array([1, 0.25]));
  expect([...store.memoryEmbeddings.list()[0].vector]).toEqual([1, 0.25]);
  store.deleteMemory(a.id);
  expect(store.memoryEmbeddings.list()).toEqual([]);
});
test("preview has no writes, expiration and duplicate archive restore is idempotent", async () => {
  await using f = await fixture();
  await enable(f);
  const store = f.app.store;
  const original = store.createMemory({ ...item, tags: [] });
  store.createMemory({ ...item, tags: [] });
  const temp = store.createMemory({ ...item, content: "ephemeral", tags: ["temp"] });
  const db = new Database(f.options.dbPath);
  db.run("UPDATE memories SET updated_at=1 WHERE id=?", [temp.id]);
  db.close();
  await f.call("settings/memory", "PUT", { sleepTime: "24:00" }, 400);
  await f.call("settings/memory", "PUT", { sleepMergeThreshold: 1 }, 400);
  expect((await f.call(base + "sleep/preview", "POST", {})).actions).toHaveLength(2);
  expect(store.countMemories()).toBe(3);
  expect((await f.call(base + "archives")).archives).toEqual([]);
  expect((await f.call(base + "sleep/runs")).runs).toEqual([]);
  await f.call(base + "sleep/run", "POST", {});
  expect(store.countMemories()).toBe(1);
  const archives = (await f.call(base + "archives")).archives;
  expect(archives).toHaveLength(2);
  for (const a of archives)
    for (let i = 0; i < 2; i++) await f.call(base + "archives/restore", "POST", { id: a.id });
  expect(store.countMemories()).toBe(3);
  expect(store.getMemory(original.id)).toEqual(original);
  expect(store.getMemory(temp.id)).toEqual({ ...temp, updatedAt: 1 });
});
test("real turns rewrite only recall, auto-summarize once and respect isolation", async () => {
  await using f = await fixture();
  await enable(f);
  const { kernel, store } = f.app;
  const prompts: string[] = [];
  await kernel.mountPlugin({
    name: "local-test",
    setup(ctx) {
      ctx.registerBackend({
        id: "trace",
        kind: "local",
        name: "trace",
        description: "",
        available: () => true,
        async run(req, emit) {
          if (!req.sessionId.startsWith("utility:")) prompts.push(req.systemPrompt);
          emit({ type: "text_delta", text: req.sessionId.startsWith("utility:") ? "alpha" : "done" });
        },
      });
    },
  });
  const session = store.createSession({ cwd: f.options.cwd, backendId: "trace" });
  store.createMemory({ ...item, tags: [] });
  await f.run(session.id, "nothing");
  expect(prompts[0]).not.toContain("short");
  expect(store.countMemories()).toBe(1);
  await f.call("settings/memory", "PUT", { queryRewriting: true, autoSummarize: true, memoryToolModel: "trace" });
  await f.run(session.id, "nothing");
  await f.run(session.id, "nothing");
  expect(prompts[1]).toContain("short");
  expect(store.countMemories()).toBe(2);
  await f.run(store.createSession({ cwd: f.options.cwd, backendId: "trace", isolated: true }).id, "private");
  expect(prompts[3]).not.toContain("short");
  expect(store.countMemories()).toBe(2);
});
test("embedding endpoint rejects private hosts", async () => {
  await using f = await fixture();
  await enable(f);
  f.app.store.createMemory({ ...item, tags: [] });
  await f.call("settings/memory", "PUT", {
    embeddingEnabled: true,
    embeddingAllowLocalEndpoint: true,
    embeddingBaseUrl: "http://10.0.0.1",
  });
  await f.call(base + "embeddings/rebuild", "POST", {}, 400);
});
test("local embedding batches redact secrets, omit missing auth and retain cosine scores after rebuild", async () => {
  await using f = await fixture();
  const service = await enable(f);
  const a = f.app.store.createMemory({ ...item, tags: [] }),
    b = f.app.store.createMemory({ ...item, title: "beta", content: "saved " + f.secret, tags: [] });
  await f.call("settings/secrets/PRIVATE_TEXT", "PUT", { value: f.secret });
  const requests: { hasAuth: boolean; input: string[] }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname !== "/embeddings") return new Response(null, { status: 404 });
      const { input } = (await req.json()) as { input: string[] };
      requests.push({ hasAuth: req.headers.has("Authorization"), input });
      return Response.json({
        data: input.map((s, index) => ({ index, embedding: s.includes("alpha") ? [1, 0] : [0, 1] })),
      });
    },
  });
  try {
    await f.call("settings/memory", "PUT", {
      embeddingEnabled: true,
      embeddingAllowLocalEndpoint: true,
      embeddingBaseUrl: server.url.origin,
      embeddingApiKeySecret: "UNCONFIGURED",
    });
    await f.call(base + "embeddings/rebuild", "POST", {});
    expect(f.app.store.memoryEmbeddings.list()).toHaveLength(2);
    const scores = await service.scoreVectors("query " + f.secret, [a, b], new AbortController().signal);
    expect(requests.map((r) => r.hasAuth)).toEqual([false, false]);
    expect(JSON.stringify(requests).includes(f.secret)).toBe(false);
    expect(requests[0].input).toContain("beta\nsaved [REDACTED]");
    expect(requests[1].input).toEqual(["query [REDACTED]"]);
    expect(scores.get(a.id)).toBe(0);
    expect(scores.get(b.id)).toBe(1);
  } finally {
    server.stop(true);
  }
});

test("cosine is normalized, orthogonal scores are zero and wrong dimensions fail", async () => {
  const { cosine } = await import("../plugins/memory-maintenance");
  const a = new Float32Array([3, 4]);
  expect(cosine(a, new Float32Array([6, 8]))).toBeCloseTo(1);
  expect(cosine(a, new Float32Array([4, -3]))).toBe(0);
  expect(() => cosine(a, new Float32Array([1]))).toThrow();
});
test("expiration requires a temporary tag and preserves pinned, ordinary and cross-workspace notes", async () => {
  await using f = await fixture();
  await enable(f);
  const store = f.app.store;
  const pinned = store.createMemory({ ...item, tags: ["temp"], pinned: true });
  const ordinary = store.createMemory({ ...item, tags: [], content: "long-term" });
  const expired = ["temp", "Temporary", "临时"].map((tag) =>
    store.createMemory({ ...item, tags: [tag], content: "old " + tag }),
  );
  const local = store.createMemory({ ...item, tags: [], scope: "workspace", workspacePath: f.options.cwd });
  const other = store.createMemory({ ...item, tags: [], scope: "workspace", workspacePath: resolve(f.options.cwd, "other") });
  const db = new Database(f.options.dbPath);
  db.run("UPDATE memories SET updated_at=1");
  db.close();
  const fresh = store.createMemory({ ...item, tags: ["TEMP"], content: "fresh" });
  const { actions } = await f.call(base + "sleep/preview", "POST", {});
  expect(actions.map((a: { id: string }) => a.id).sort()).toEqual(expired.map((m) => m.id).sort());
  await f.call(base + "sleep/run", "POST", {});
  for (const m of expired) expect(store.getMemory(m.id)).toBeNull();
  for (const m of [pinned, ordinary, local, other]) expect(store.getMemory(m.id)).toEqual({ ...m, updatedAt: 1 });
  expect(store.getMemory(fresh.id)).toEqual(fresh);
  expect(store.memoryArchives.list().map((a) => a.reason)).toEqual(["expired", "expired", "expired"]);
});

test("sleep threshold and channel boundaries change the plan, not pinned data", async () => {
  await using f = await fixture();
  await enable(f);
  const { store } = f.app;
  store.createMemory({ ...item, content: "abcdefghij", tags: ["channel:one"], pinned: true });
  store.createMemory({ ...item, content: "abcdefghik", tags: ["channel:two"] });
  const preview = async () => (await f.call(base + "sleep/preview", "POST", {})).actions;
  await f.call("settings/memory", "PUT", { sleepCrossChannelDedup: false });
  expect(await preview()).toEqual([]);
  await f.call("settings/memory", "PUT", { sleepCrossChannelDedup: true, sleepMergeThreshold: 0.99 });
  expect(await preview()).toEqual([]);
  await f.call("settings/memory", "PUT", { sleepMergeThreshold: 0.85 });
  expect(await preview()).toHaveLength(1);
  expect(store.countMemories()).toBe(2);
});

test("memory tool model must name a registered backend", async () => {
  await using f = await fixture();
  await f.call("settings/memory", "PUT", { memoryToolModel: "missing::test" }, 400);
});

test("sleep keeps pinned and durable records ahead of newer temporary duplicates", async () => {
  await using f = await fixture();
  await enable(f);
  const { store } = f.app;
  const durable = store.createMemory({ ...item, tags: [] });
  const pinned = store.createMemory({ ...item, content: "pinned", tags: [], pinned: true });
  const pinnedTemp = store.createMemory({ ...item, content: "protected", tags: ["temp"], pinned: true });
  const db = new Database(f.options.dbPath);
  db.run("UPDATE memories SET updated_at=1");
  db.close();
  const newer = store.createMemory({ ...item, tags: ["temporary"] });
  const copy = store.createMemory({ ...item, content: "pinned", tags: [] });
  const protectedLongTerm = store.createMemory({ ...item, content: "protected", tags: [] });
  const { actions } = await f.call(base + "sleep/run", "POST", {});
  expect(actions).toHaveLength(2);
  expect(actions).toContainEqual(expect.objectContaining({ id: newer.id, mergedIntoId: durable.id }));
  expect(actions).toContainEqual(expect.objectContaining({ id: copy.id, mergedIntoId: pinned.id }));
  await f.call(base + "sleep/run", "POST", {});
  expect(store.getMemory(durable.id)).toEqual({ ...durable, updatedAt: 1 });
  expect(store.getMemory(pinned.id)).toEqual({ ...pinned, updatedAt: 1 });
  expect(store.getMemory(pinnedTemp.id)).toEqual({ ...pinnedTemp, updatedAt: 1 });
  expect(store.getMemory(protectedLongTerm.id)).toEqual(protectedLongTerm);
});

test("an in-flight summary cannot write after memory settings or isolation change", async () => {
  await using f = await fixture();
  await enable(f);
  const { store, kernel } = f.app;
  let started = Promise.withResolvers<void>();
  let resume = Promise.withResolvers<void>();
  await kernel.mountPlugin({
    name: "delayed-summary",
    setup(ctx) {
      ctx.registerBackend({
        id: "summary", kind: "local", name: "summary", description: "", available: () => true,
        async run(req, emit) {
          if (req.sessionId.startsWith("utility:")) {
            started.resolve();
            await resume.promise;
          }
          emit({ type: "text_delta", text: "summary result" });
        },
      });
    },
  });
  for (const patch of [{ enabled: false }, { autoSummarize: false }, { source: "mcp:other" }, null]) {
    await f.call("settings/memory", "PUT", { enabled: true, autoSummarize: true, source: "builtin", memoryToolModel: "summary" });
    const session = store.createSession({ cwd: f.options.cwd, backendId: "summary" });
    started = Promise.withResolvers<void>();
    resume = Promise.withResolvers<void>();
    const run = f.run(session.id, "remember");
    await started.promise;
    try {
      if (patch) await f.call("settings/memory", "PUT", patch);
      else store.updateSession(session.id, { isolated: true });
    } finally {
      resume.resolve();
      await run;
    }
    expect(store.countMemories()).toBe(0);
  }
});

test("restore at capacity refuses without consuming the archive and is idempotent once restored", async () => {
  await using f = await fixture();
  await enable(f);
  const { store } = f.app;
  const saved = store.createMemory({ ...item, tags: [] });
  const id = store.archiveMemory(saved.id, "expired", "test")!;
  for (let i = 0; i < 500; i++) store.createMemory({ ...item, content: String(i), tags: [] });
  await f.call(base + "archives/restore", "POST", { id }, 400);
  expect(store.countMemories()).toBe(500);
  expect(store.memoryArchives.list()[0].restoredAt).toBeNull();
  store.deleteMemory(store.listMemories()[0].id);
  for (let i = 0; i < 2; i++) {
    expect((await f.call(base + "archives/restore", "POST", { id })).memory).toEqual(saved);
    expect(store.countMemories()).toBe(500);
  }
});

test("embedding status ignores outdated model and content hashes", async () => {
  await using f = await fixture();
  await enable(f);
  const { store } = f.app;
  const record = store.createMemory({ ...item, tags: [] });
  const status = () => f.call(base + "embeddings/status");
  await f.call("settings/memory", "PUT", { embeddingModel: "m1" });
  const digest = new Bun.CryptoHasher("sha256").update("alpha\nshort").digest("hex");
  store.memoryEmbeddings.upsert(record.id, "m1", digest, new Float32Array([1, 0]));
  expect(await status()).toMatchObject({ count: 1, total: 1, model: "m1" });
  await f.call("settings/memory", "PUT", { embeddingModel: "m2" });
  expect(await status()).toMatchObject({ count: 0, total: 1, pending: 1, model: "m2" });
  await f.call("settings/memory", "PUT", { embeddingModel: "m1" });
  store.updateMemory(record.id, { ...item, content: "changed", tags: [] });
  expect(await status()).toMatchObject({ count: 0, total: 1, pending: 1 });
});
