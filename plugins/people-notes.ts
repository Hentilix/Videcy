import type { RuntimeService, VidecyPlugin } from "../src/core/types";

export default {
  name: "user:people-notes",
  defaultDisabled: true,
  description: "本地联系人笔记与跨渠道身份映射",
  setup(ctx) {
    const runtime = ctx.getService<RuntimeService>("runtime")!;
    const { people } = runtime.store;
    const clean = (value: unknown) => JSON.stringify(runtime.redactData(value));
    function save(args: Record<string, unknown>, update: boolean) {
      const previous = update && typeof args.id === "string" ? people.get(args.id) : null;
      if (update && !previous) return { error: "联系人不存在" };
      const { name, aliases = [], notes = "", role = "", tags = [], identities = {} } = { ...previous, ...args };
      const valid = (v: unknown): v is string => typeof v === "string" && v.length <= 10000;
      const strings = (v: unknown): v is string[] => Array.isArray(v) && v.length <= 100 && v.every(valid);
      if (
        !valid(name) ||
        !name.trim() ||
        !valid(notes) ||
        !valid(role) ||
        !strings(aliases) ||
        !strings(tags) ||
        !identities ||
        typeof identities !== "object" ||
        Array.isArray(identities)
      )
        return { error: "联系人字段无效" };
      const mapping: Record<string, string> = {};
      if (Object.keys(identities).length > 50) return { error: "身份数量过多" };
      for (const [channel, id] of Object.entries(identities)) {
        if (
          !/^[a-z][a-z0-9_-]{0,63}$/i.test(channel) ||
          runtime.redact(channel) !== channel ||
          !valid(id) ||
          !id.trim() ||
          runtime.redact(id) !== id
        )
          return { error: "身份无效" };
        const existing = people.resolveIdentity(channel, id.trim());
        if (existing && existing.id !== previous?.id) return { error: "该身份已绑定其他联系人" };
        mapping[channel] = id.trim();
      }
      const now = Date.now();
      return {
        person: people.save({
          id: previous?.id ?? crypto.randomUUID(),
          name: runtime.redact(name.trim()),
          aliases: runtime.redactData(aliases),
          role: runtime.redact(role),
          notes: runtime.redact(notes),
          tags: runtime.redactData(tags),
          identities: mapping,
          createdAt: previous?.createdAt ?? now,
          updatedAt: now,
        }),
      };
    }
    for (const [method, path] of [
      ["GET", "/list"],
      ["GET", "/resolve"],
      ["POST", "/create"],
      ["PUT", "/update"],
      ["POST", "/delete"],
    ] as const) {
      ctx.registerRoute({
        method,
        path,
        async handler({ req, url }) {
          const args =
            method === "GET"
              ? Object.fromEntries(url.searchParams)
              : ((await req.json()) as Record<string, unknown>);
          if (!args || typeof args !== "object" || Array.isArray(args))
            return Response.json({ error: "参数无效" }, { status: 400 });
          const data =
            path === "/list"
              ? { people: people.list(String(args.q ?? "")) }
              : path === "/resolve"
                ? { person: people.resolveIdentity(String(args.channel), String(args.identity)) }
                : path === "/delete"
                  ? { deleted: people.delete(String(args.id)) }
                  : save(args, path === "/update");
          return new Response(clean(data), {
            status: "error" in data ? 400 : 200,
            headers: { "Content-Type": "application/json" },
          });
        },
      });
    }
    ctx.registerTool({
      name: "people_search",
      description: "搜索本地联系人",
      parameters: { type: "object", properties: { q: { type: "string" } } },
      execute: (args) => clean(people.list(String(args.q ?? ""))),
    });
    ctx.registerTool({
      name: "people_save",
      description: "创建或按 id 更新联系人",
      parameters: {
        type: "object",
        properties: {
          id: { type: "string" },
          name: { type: "string" },
          notes: { type: "string" },
          role: { type: "string" },
          identities: { type: "object", additionalProperties: { type: "string" } },
          aliases: { type: "array", items: { type: "string" } },
          tags: { type: "array", items: { type: "string" } },
        },
      },
      execute(args) {
        const data = save(args, "id" in args);
        return { output: clean(data), isError: "error" in data };
      },
    });
  },
} satisfies VidecyPlugin;
