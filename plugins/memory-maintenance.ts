import type {
  MemoryEnhancerService,
  MemoryRecord,
  MemoryService,
  RuntimeService,
  SecretsService,
  VidecyPlugin,
} from "../src/core/types";

const day = 86400000;
const documentText = (m: MemoryRecord) => [m.title, m.content, ...m.tags].join("\n");
const isTemp = (m: MemoryRecord) => m.tags.some((tag) => ["temp", "temporary", "临时"].includes(tag.toLowerCase()));
const keepPriority = (m: MemoryRecord) => m.pinned ? 2 : isTemp(m) ? 0 : 1;
const hash = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");
export function cosine(a: Float32Array, b: Float32Array) {
  if (a.length !== b.length) throw Error("向量维度不一致，请重建");
  let dot = 0,
    x = 0,
    y = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    x += a[i] ** 2;
    y += b[i] ** 2;
  }
  return x && y ? dot / Math.sqrt(x * y) : 0;
}
function grams(text: string) {
  const s = text.toLowerCase().replace(/\s+/g, " ").trim();
  return new Set(Array.from({ length: Math.max(1, s.length - 1) }, (_, i) => s.slice(i, i + 2)));
}
function overlap(a: Set<string>, b: Set<string>) {
  let n = 0;
  for (const t of a) if (b.has(t)) n++;
  return (2 * n) / (a.size + b.size);
}
type SleepRun = { id: string; at: number; count: number; purged: number; scheduled: boolean };
export default {
  name: "user:memory-maintenance",
  defaultDisabled: true,
  description: "记忆召回、向量索引与可逆归档",
  setup(ctx) {
    const runtime = ctx.getService<RuntimeService>("runtime")!,
      memory = ctx.getService<MemoryService>("memory")!,
      secrets = ctx.getService<SecretsService>("secrets")!;
    const { memoryArchives: archives, memoryEmbeddings: vectors, kv } = runtime.store;
    const settings = () => runtime.settings!.getMemory();
    const documentHash = (m: MemoryRecord) => hash(runtime.redact(documentText(m)));
    const ready = () => secrets.isReady?.() !== false;
    const lifetime = new AbortController();
    const runs = () => kv.get<SleepRun[]>("memory-maintenance:runs") ?? [];
    const model = () => settings().memoryToolModel || runtime.settings!.getModels().toolModel;
    const reply = (data: unknown) =>
      new Response(JSON.stringify(runtime.redactData(data)), {
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
      });
    async function embed(input: string[], signal: AbortSignal) {
      const s = settings();
      if (!ready() || !s.embeddingEnabled) throw Error("向量服务未启用或密钥已锁定");
      const url = (s.embeddingBaseUrl || "https://api.openai.com/v1").replace(/\/+$/, "") + "/embeddings";
      if (runtime.redact(url) !== url) throw Error("向量地址含有密钥");
      const target = await runtime.validateOutboundEndpointUrl(url, {
        allowLocalEndpoint: s.embeddingAllowLocalEndpoint,
        ownPort: runtime.ownPort,
        preferIpv4: runtime.settings!.getNetwork().preferIpv4,
      });
      if (!target.ok) throw Error("向量服务地址被阻止");
      const key = s.embeddingApiKeySecret || (!s.embeddingBaseUrl ? "OPENAI_API_KEY" : "");
      const token = key && secrets.has(key) ? secrets.resolveEnv([key])[key]?.trim() : undefined;
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (token) headers.Authorization = `Bearer ${token}`;
      const res = await runtime.guardedFetch(
        target.url,
        {
          method: "POST",
          signal: AbortSignal.any([lifetime.signal, signal]),
          headers,
          body: JSON.stringify({ model: s.embeddingModel, input: runtime.redactData(input) }),
        },
        { ip: target.resolvedIps[0] },
      );
      if (!res.ok) throw Error("向量服务 HTTP " + res.status);
      const { data } = (await res.json()) as { data: { index: number; embedding: number[] }[] };
      if (!Array.isArray(data) || data.length !== input.length) throw Error("向量数量不符");
      return data
        .sort((a, b) => a.index - b.index)
        .map(({ index, embedding }, i) => {
          if (
            index !== i ||
            !Array.isArray(embedding) ||
            !embedding.length ||
            embedding.length > 65536 ||
            embedding.length !== data[0].embedding.length ||
            !embedding.every((n) => Number.isFinite(n) && Number.isFinite(Math.fround(n)))
          )
            throw Error("向量数据无效");
          return Float32Array.from(embedding);
        });
    }
    function currentVectors(records: readonly MemoryRecord[], selected: string) {
      const hashes = new Map(records.map((m) => [m.id, documentHash(m)]));
      return vectors.list().filter((v) => v.model === selected && hashes.get(v.memoryId) === v.contentHash);
    }
    ctx.provideService<MemoryEnhancerService>("memory-enhancer", {
      async rewriteQuery(query, session, signal) {
        if (!settings().queryRewriting) return query;
        const rewritten = await runtime.runUtilityTurn!(
          model(),
          session,
          "将用户问题重写为检索长期记忆的简短关键词，仅返回查询。",
          query,
          signal,
        );
        if (!rewritten.trim()) throw Error("记忆查询为空");
        return runtime.redact(rewritten.trim());
      },
      async scoreVectors(query, records, signal) {
        const scores = new Map<string, number>();
        if (!settings().embeddingEnabled) return scores;
        const current = currentVectors(records, settings().embeddingModel);
        if (current.length) {
          const [q] = await embed([query], signal);
          for (const v of current) scores.set(v.memoryId, cosine(q, v.vector));
        }
        return scores;
      },
    });
    ctx.onAfterRun(async ({ request, assistantText, error }) => {
      const canSummarize = () => {
        if (request.signal.aborted || lifetime.signal.aborted || !ready()) return false;
        const s = settings();
        return s.enabled && s.autoSummarize && s.source === "builtin" && !memory.isIsolated(request.sessionId);
      };
      if (error || !assistantText.trim() || !canSummarize()) return;
      const spec = model();
      const summary = spec
        ? await runtime.runUtilityTurn!(
            spec,
            request,
            "总结可复用的偏好或结论，只输出简短记忆正文。",
            request.prompt + "\n" + assistantText,
            request.signal,
          )
        : runtime.redact(request.prompt).slice(0, 300) + "\n" + runtime.redact(assistantText).slice(0, 800);
      const content = runtime.redact(summary).trim().slice(0, 3500);
      if (!content || !canSummarize()) return;
      if (!memory.list({ scope: "workspace", workspacePath: request.cwd }).some((m) => m.content === content))
        memory.create({ content, tags: ["auto"], scope: "workspace", workspacePath: request.cwd });
    });
    async function plan(signal: AbortSignal) {
      const s = settings(),
        now = Date.now();
      const actions: { id: string; title: string; reason: string; mergedIntoId?: string }[] = [];
      const keep: { item: MemoryRecord; terms: Set<string> }[] = [];
      const channel = (m: MemoryRecord) => m.tags.find((t) => t.startsWith("channel:"));
      for (const item of memory.list().sort((a, b) => keepPriority(b) - keepPriority(a))) {
        signal.throwIfAborted();
        if (actions.length >= s.sleepBatchSize) break;
        if (!item.pinned && isTemp(item) && item.updatedAt < now - s.sleepTempRetentionDays * day) {
          actions.push({ id: item.id, title: item.title, reason: "expired" });
          continue;
        }
        const terms = grams(item.content);
        let duplicate: string | undefined;
        if (!item.pinned)
          for (const prior of keep) {
            if (
              prior.item.scope !== item.scope ||
              prior.item.workspacePath !== item.workspacePath ||
              (isTemp(prior.item) && !isTemp(item)) ||
              (!s.sleepCrossChannelDedup && channel(item) !== channel(prior.item))
            )
              continue;
            const score = overlap(terms, prior.terms);
            if (score >= s.sleepMergeThreshold) {
              duplicate = prior.item.id;
              break;
            }
            if (s.sleepModelMergeEnabled && score >= s.sleepModelMergeMinScore) {
              const spec = model();
              if (!ready()) throw Error("密钥已锁定");
              if (!spec || spec === "auto") throw Error("模型去重需要指定记忆工具模型");
              const decision = await runtime.runUtilityTurn!(
                spec,
                { cwd: runtime.cwd, backendId: "" },
                "前者是否完整覆盖后者？仅回答 YES 或 NO。",
                JSON.stringify([prior.item.content, item.content]),
                signal,
              );
              if (!/^(YES|NO)$/i.test(decision.trim())) throw Error("模型去重结果无效");
              if (decision.trim().toUpperCase() === "YES") {
                duplicate = prior.item.id;
                break;
              }
            }
          }
        if (duplicate)
          actions.push({ id: item.id, title: item.title, reason: "duplicate", mergedIntoId: duplicate });
        else keep.push({ item, terms });
      }
      return actions;
    }
    let busy = false;
    async function sleep(scheduled: boolean, signal: AbortSignal) {
      if (busy) throw Error("正在整理");
      busy = true;
      try {
        const before = JSON.stringify(memory.list());
        const actions = await plan(signal);
        signal.throwIfAborted();
        if (!ready() || before !== JSON.stringify(memory.list())) throw Error("记忆已变更或密钥已锁定，请重试");
        const id = crypto.randomUUID(),
          at = Date.now();
        for (const action of actions) archives.archive(action.id, action.reason, id, action.mergedIntoId);
        const purged = archives.purgeExpired(at - settings().sleepArchiveRetentionDays * day);
        const run = { id, at, count: actions.length, purged, scheduled };
        kv.set("memory-maintenance:runs", [run, ...runs().slice(0, 99)]);
        return { run, actions };
      } finally {
        busy = false;
      }
    }
    ctx.effect(() => {
      const timer = setInterval(() => {
        if (!ready() || busy) return;
        const s = settings(),
          now = new Date();
        if (
          !s.enabled ||
          !s.sleepEnabled ||
          now.toTimeString().slice(0, 5) !== s.sleepTime ||
          runs().some((r) => r.scheduled && new Date(r.at).toDateString() === now.toDateString())
        )
          return;
        void sleep(true, lifetime.signal).catch((error) =>
          console.error("定时记忆整理失败", runtime.redact(String(error))),
        );
      }, 30000);
      return () => {
        clearInterval(timer);
        lifetime.abort();
      };
    });
    for (const [method, path] of [
      ["GET", "/embeddings/status"],
      ["POST", "/embeddings/rebuild"],
      ["POST", "/sleep/preview"],
      ["POST", "/sleep/run"],
      ["GET", "/sleep/runs"],
      ["GET", "/archives"],
      ["POST", "/archives/restore"],
      ["GET", "/export"],
    ] as const) {
      ctx.registerRoute({
        method,
        path,
        async handler({ req }) {
          const signal = AbortSignal.any([req.signal, lifetime.signal]);
          try {
            switch (path) {
              case "/embeddings/status": {
                const records = memory.list();
                const model = settings().embeddingModel;
                const count = currentVectors(records, model).length;
                return reply({ count, total: records.length, pending: records.length - count, model });
              }
              case "/embeddings/rebuild": {
                const s = settings(),
                  records = memory.list();
                if (!s.embeddingEnabled) throw Error("请先启用向量服务");
                for (let i = 0; i < records.length; i += s.sleepBatchSize) {
                  const batch = records.slice(i, i + s.sleepBatchSize),
                    input = batch.map(documentText);
                  const rows = await embed(input, signal);
                  signal.throwIfAborted();
                  if (!ready() || JSON.stringify(settings()) !== JSON.stringify(s)) throw Error("向量配置已变化");
                  batch.forEach((m, j) => vectors.upsert(m.id, s.embeddingModel, documentHash(m), rows[j]));
                }
                return reply({ count: records.length });
              }
              case "/sleep/preview":
                return reply({ actions: await plan(signal) });
              case "/sleep/run":
                return reply(await sleep(false, signal));
              case "/sleep/runs":
                return reply({ runs: runs() });
              case "/archives":
                return reply({ archives: archives.list() });
              case "/archives/restore": {
                const args = (await req.json()) as { id?: string; archiveId?: string };
                const restored = archives.restore(args.id ?? args.archiveId ?? "");
                if (!restored) return Response.json({ error: "归档不存在" }, { status: 404 });
                return reply({ memory: restored });
              }
              case "/export":
                return reply({ memories: memory.list(), archives: archives.list(), runs: runs() });
            }
          } catch (error) {
            return Response.json(
              { error: error instanceof SyntaxError ? "无效的 JSON" : runtime.redact(String(error)) },
              { status: 400 },
            );
          }
        },
      });
    }
  },
} satisfies VidecyPlugin;
