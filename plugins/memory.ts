import type { MemoryInput, MemoryListFilter, MemoryService, SlashCommand, VidecyPlugin } from "../src/core/types";

const plugin: VidecyPlugin = {
  name: "memory",
  description: "长期记忆检索、保存与删除",
  setup(ctx) {
    function service() {
      const memory = ctx.kernel.getService<MemoryService>("memory");
      if (!memory) throw new Error("Memory service unavailable");
      return memory;
    }
    function save(input: Omit<MemoryInput, "title"> & { title?: string }, cwd: string) {
      const { content, scope = "global", tags, pinned } = input;
      if (typeof content !== "string") throw new Error("请填写记忆正文");
      return service().create({
        title: input.title,
        content,
        scope,
        tags,
        pinned,
        workspacePath: scope === "workspace" ? cwd : undefined,
      });
    }
    ctx.registerTool({
      name: "memory_search",
      description: "检索全局与当前工作区记忆",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string" },
          scope: { type: "string", enum: ["all", "global", "workspace"] },
          limit: { type: "integer", minimum: 1 },
        },
      },
      async execute({ query, scope, limit }, { cwd, signal }) {
        const settings = ctx.getService<import("../src/core/types").RuntimeService>("runtime")?.settings?.getMemory();
        if (settings?.source.startsWith("mcp:")) {
          const mcp = ctx.getService<import("./mcp-client").McpService>("mcp");
          if (!mcp) throw Error("MCP 记忆服务不可用");
          const result = await mcp.callTool(settings.source.slice(4), "memory_search", {
            query,
            limit: limit ?? settings.maxRetrievedMemories,
          }, signal);
          const keys =
            ctx.getService<import("../src/core/types").SecretsService>("secrets")?.getRedactionValues() ?? [];
          return { output: keys.reduce((s, k) => s.replaceAll(k, "[REDACTED]"), result.text), isError: result.isError };
        }
        return JSON.stringify(service().list({ q: query, scope, limit, workspacePath: cwd } as MemoryListFilter));
      },
    });
    ctx.registerTool({
      name: "memory_save",
      description: "保存长期记忆",
      parameters: {
        type: "object",
        required: ["content"],
        properties: {
          title: { type: "string" },
          content: { type: "string" },
          tags: { type: "array", items: { type: "string" } },
          scope: { type: "string", enum: ["global", "workspace"] },
          pinned: { type: "boolean" },
        },
      },
      execute(args, { cwd }) {
        return JSON.stringify(save(args as unknown as MemoryInput, cwd));
      },
    });
    ctx.registerTool({
      name: "memory_delete",
      description: "按 ID 删除记忆",
      parameters: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
      execute({ id }) {
        if (typeof id !== "string" || !service().delete(id)) return { output: "记忆不存在", isError: true };
        return JSON.stringify({ ok: true });
      },
    });
    const usage = "/remember [--global] [--pin] [#tag ...] [标题 :: ] <内容>";
    const remember: SlashCommand = {
      name: "remember",
      description: usage,
      run(args, { cwd, sessionId }) {
        if (!service().isEnabled())throw Object.assign(new Error("长期记忆已禁用"),{status:400});
        if (service().isIsolated(sessionId))
          throw Object.assign(new Error("隔离上下文禁止访问长期记忆"), { status: 400 });
        const words = args.trim().split(/\s+/);
        let pinned = false,
          global = false;
        const tags: string[] = [];
        while (words.length) {
          const word = words[0]!;
          if (word === "--global") global = true;
          else if (word === "--pin") pinned = true;
          else if (/^#.+/.test(word)) tags.push(word.slice(1));
          else break;
          words.shift();
        }
        const text = words.join(" ");
        const split = text.indexOf("::");
        const content = split < 0 ? text : text.slice(split + 2).trim();
        if (!content) return "用法：" + usage;
        const title = split < 0 ? undefined : text.slice(0, split).trim();
        const m = save({ title, content, tags, pinned, scope: global ? "global" : "workspace" }, cwd);
        return "已记住：" + m.title;
      },
    };
    ctx.registerCommand(remember);
    // Own local dispatch even if the generic slash router is unloaded.
    ctx.onBeforeRun(async (turn) => {
      const { prompt, sessionId, cwd } = turn.request;
      const match = /^\/remember(?:\s+([\s\S]*))?$/i.exec(prompt.trim());
      if (!match) return;
      try {
        turn.shortCircuitResponse = await remember.run(match[1] ?? "", { sessionId, cwd, kernel: ctx.kernel });
      } catch (error) {
        const detail =
          error instanceof Error && "status" in error && error.status === 400 ? error.message : "无法写入本地记忆";
        turn.shortCircuitResponse = "记忆保存失败：" + detail;
      }
    }, 9);
  },
};
export default plugin;
