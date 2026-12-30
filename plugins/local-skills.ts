import { linkSync, unlinkSync, writeFileSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, sep, relative, isAbsolute } from "node:path";
import { rm, rename, writeFile, readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { MemoryService, RuntimeService, SecretsService, VidecyPlugin } from "../src/core/types";

const validName = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function parseSkill(source: string, directory: string, path: string) {
  const lines = source.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
  const end = lines[0] === "---" ? lines.indexOf("---", 1) : -1;
  let name = directory;
  let description = "";
  for (let i = 1; i < end; i++) {
    const field = /^(name|description):\s*(.*)$/.exec(lines[i]);
    if (!field) continue;
    let value = field[2].trim();
    if (value === ">" || value === "|") {
      const block: string[] = [];
      while (i + 1 < end && /^(?:\s|$)/.test(lines[i + 1])) block.push(lines[++i].trim());
      value = block.join(value === ">" ? " " : "\n").trim();
    } else if (/^'.*'$/.test(value)) {
      value = value.slice(1, -1).replace(/''/g, "'");
    } else if (/^".*"$/.test(value)) {
      value = value.slice(1, -1).replace(/\\(["\\])/g, "$1");
    }
    if (field[1] === "name") name = validName.test(value) ? value : directory;
    else description = value;
  }
  if (!validName.test(name)) return;
  let first = end + 1;
  let last = lines.length;
  while (first < last && !lines[first].trim()) first++;
  while (first < last && !lines[last - 1].trim()) last--;
  const body = lines.slice(first, last).join("\n");
  return { name, description: description || body.split("\n", 1)[0].trim(), body, path };
}

function skipUnreadable(error: NodeJS.ErrnoException) {
  if (!["ENOENT", "ENOTDIR", "EISDIR", "EACCES", "EPERM", "ELOOP", "ENAMETOOLONG"].includes(error.code!)) {
    throw error;
  }
}

export default {
  name: "user:local-skills",
  description: "Discover local SKILL.md files and inject instructions on $skill references.",
  configSchema: [
    { key: "dirs", label: "外部目录", type: "string[]" },
    { key: "disabledSkills", label: "禁用技能", type: "string[]" },
  ],
  setup(ctx) {
    const runtime = ctx.kernel.getService<RuntimeService>("runtime");
    const disabled = new Set(ctx.getConfig<{ disabledSkills?: string[] }>().disabledSkills);

    const { dirs } = ctx.getConfig<{ dirs?: unknown }>();
    async function scan(cwd: string) {
      const roots = new Set([resolve(cwd, ".videcy/skills")]);
      if (Array.isArray(dirs)) {
        for (const dir of dirs) {
          if (typeof dir !== "string" || !dir.trim() || dir.includes("\0")) continue;
          const path = dir.trim();
          roots.add(path === "~" || path.startsWith("~/") || path.startsWith("~\\")
            ? resolve(homedir(), path.slice(2)) : resolve(cwd, path));
        }
      }
      const skills = new Map<string, NonNullable<ReturnType<typeof parseSkill>>>();
      for (const root of roots) {
        const entries = await readdir(root, {withFileTypes:true}).catch(skipUnreadable);
        if (!entries) continue;
        for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
          if (entry.name.startsWith(".") || !(entry.isDirectory() || entry.isSymbolicLink())) continue;
          const path = join(root, entry.name, "SKILL.md");
          const source = await readFile(path, "utf8").catch(skipUnreadable);
          if (source === undefined) continue;
          const skill = parseSkill(source, entry.name, path);
          if (skill && !skills.has(skill.name)) skills.set(skill.name, skill);
        }
      }
      return {roots, skills};
    }

    const denied = () => Response.json({ error: "不允许访问该目录" }, { status: 403 });
    function inside(base: string, path: string) {
      const rel = relative(base, path);
      return !!rel && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
    }
    function directory(base: string, path: string, create: boolean) {
      if (!inside(base, path)) return false;
      let dir = base;
      for (const part of relative(base, path).split(sep)) {
        dir = join(dir, part);
        if (create && !lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir);
        if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return false;
      }
      return true;
    }
    type Draft = { id: string; name: string; sourceText: string };
    const queueKey = (cwd: string) => "local-skills:drafts:" + cwd;
    const drafts = (cwd: string) => runtime!.store.kv.get<Draft[]>(queueKey(cwd)) ?? [];
    function publish(cwd: string, draft: Draft) {
      if (!validName.test(draft.name)) return false;
      const dest = join(cwd, ".videcy/skills", draft.name);
      if (!directory(cwd, dest, true)) return false;
      const tmp = join(dest, "." + crypto.randomUUID());
      writeFileSync(tmp, runtime!.redact(draft.sourceText), { flag: "wx", mode: 0o600 });
      try {
        // A hard link publishes the complete file only if the destination is still absent.
        linkSync(tmp, join(dest, "SKILL.md"));
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
        throw error;
      } finally {
        unlinkSync(tmp);
      }
    }
    ctx.onAfterRun(({ request, assistantText, error, toolCalls = [] }) => {
      const settings = runtime?.settings?.getSkills();
      if (
        !runtime ||
        !settings?.extractionEnabled ||
        error ||
        request.signal.aborted ||
        !toolCalls.length ||
        ctx.getService<MemoryService>("memory")?.isIsolated(request.sessionId) ||
        ctx.getService<SecretsService>("secrets")?.isReady?.() === false
      )
        return;
      // Count calls across turns. Completed groups do not retrigger on every short follow-up.
      const prior = request.history.flatMap((m) => {
        if (m.role !== "assistant" || m.meta?.error || !Array.isArray(m.meta?.toolCalls)) return [];
        const { isolated, presetId } = m.meta;
        // A preset's current settings cannot establish isolation for a legacy turn.
        return isolated === false || (isolated === undefined && presetId == null) ? m.meta.toolCalls : [];
      });
      const pending = prior.length % settings.minToolCalls;
      if (pending + toolCalls.length < settings.minToolCalls) return;
      const calls = pending ? [...prior.slice(-pending), ...toolCalls] : toolCalls;
      const cwd = realpathSync(request.cwd);
      const goal = runtime.redact(request.prompt).trim().slice(0, 500);
      const name = "workflow-" + new Bun.CryptoHasher("sha256").update(goal).digest("hex").slice(0, 12);
      const steps = calls
        .map((tool, i) => i + 1 + ". " + runtime.redact(tool.name) + " (" + tool.status + ")")
        .join("\n");
      const sourceText = [
        "---",
        "name: " + name,
        "description: " + JSON.stringify(goal.split("\n")[0]),
        "---",
        "## 目标",
        goal,
        "## 操作步骤",
        steps,
        "## 验证结果",
        runtime.redact(assistantText).slice(0, 4000),
      ].join("\n");
      const draft = { id: crypto.randomUUID(), name, sourceText };
      if (settings.autoSave && publish(cwd, draft)) return;
      const queue = drafts(cwd);
      if (!queue.some((d) => d.sourceText === draft.sourceText))
        runtime.store.kv.set(queueKey(cwd), [...queue, draft]);
    });
    for (const path of ["/drafts", "/drafts/approve", "/drafts/dismiss"]) {
      ctx.registerRoute({
        method: path === "/drafts" ? "GET" : "POST",
        path,
        async handler(route) {
          const args =
            path === "/drafts"
              ? Object.fromEntries(route.url.searchParams)
              : ((await route.req.json()) as Record<string, unknown>);
          const workspace = args.sessionId ? route.resolveSessionCwd(String(args.sessionId)) : route.cwd;
          if (!workspace) return denied();
          const cwd = realpathSync(workspace),
            queue = drafts(cwd);
          if (path === "/drafts")
            return Response.json({
              drafts: queue.map((d) => ({ ...d, sourceText: runtime!.redact(d.sourceText) })),
            });
          const draft = queue.find((d) => d.id === args.id);
          if (!draft) return Response.json({ error: "草稿不存在" }, { status: 404 });
          if (path === "/drafts/approve" && !publish(cwd, draft))
            return Response.json({ error: "技能已存在或目录不安全" }, { status: 409 });
          runtime!.store.kv.set(
            queueKey(cwd),
            queue.filter((d) => d !== draft),
          );
          return Response.json({ ok: true });
        },
      });
    }
    for (const action of ["list", "detail", "delete", "open-folder", "sync-external"]) {
      const method = action === "list" || action === "detail" ? "GET" : "POST";
      ctx.registerRoute({
        method,
        path: "/" + action,
        async handler(route) {
          const args =
            method === "GET"
              ? Object.fromEntries(route.url.searchParams)
              : ((await route.req.json().catch((error) => {
                  if (error instanceof SyntaxError) return null;
                  throw error;
                })) as Record<string, unknown> | null);
          if (!args || typeof args !== "object" || Array.isArray(args))
            return Response.json({ error: "参数无效" }, { status: 400 });
          const workspace = args.sessionId ? route.resolveSessionCwd(String(args.sessionId)) : route.cwd;
          if (!workspace) return denied();
          const cwd = realpathSync(workspace);
          const root = join(cwd, ".videcy/skills");
          const { skills } = await scan(cwd);
          const secrets = ctx.kernel.getService<SecretsService>("secrets")?.getRedactionValues() ?? [];
          const reply = (data: unknown) =>
            Response.json(
              JSON.parse(
                JSON.stringify(data, (_, v) =>
                  typeof v === "string" ? secrets.reduce((s, key) => s.replaceAll(key, "[REDACTED]"), v) : v,
                ),
              ),
            );
          const list = [...skills.values()].map((s) => ({
            ...s,
            source: inside(root, s.path) ? "workspace" : "external",
            enabled: !disabled.has(s.name),
          }));
          const skill = list.find((s) => s.name === args.name);
          if (action === "list")
            return reply({
              skills: list
                .filter((s) =>
                  (s.name + " " + s.description).toLowerCase().includes(String(args.q ?? "").toLowerCase()),
                )
                .map(({ body, ...s }) => s),
            });
          if (action === "open-folder") {
            if (!directory(cwd, root, true)) return denied();
            if (args.dryRun !== true && process.env.VIDECY_NO_OPEN !== "1")
              Bun.spawn([
                process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer.exe" : "xdg-open",
                root,
              ]).unref();
            return reply({ path: root });
          }
          if (action === "sync-external") {
            const { target } = args;
            if (
              typeof target !== "string" ||
              !target.trim() ||
              target.includes("\0") ||
              target.split(/[\\/]/).includes("..")
            )
              return denied();
            const dest = target.startsWith("~/") ? resolve(homedir(), target.slice(2)) : resolve(cwd, target);
            const base = [cwd, homedir()].find((b) => inside(b, dest));
            if (!base || !directory(base, dest, true)) return denied();
            const synced: string[] = [];
            for (const s of list) {
              if (s.source !== "workspace" || !s.enabled) continue;
              const to = join(dest, s.name),
                file = join(to, "SKILL.md");
              if (
                !directory(cwd, dirname(s.path), false) ||
                !lstatSync(s.path).isFile() ||
                !directory(base, to, true) ||
                lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()
              )
                return denied();
              const tmp = join(to, crypto.randomUUID());
              await writeFile(tmp, await readFile(s.path), { flag: "wx" });
              await rename(tmp, file);
              synced.push(s.name);
            }
            return reply({ synced });
          }
          if (!skill) return Response.json({ error: "技能不存在" }, { status: 404 });
          if (action === "detail") return reply({ ...skill, sourceText: await readFile(skill.path, "utf8") });
          if (
            skill.source !== "workspace" ||
            !directory(cwd, dirname(skill.path), false) ||
            !lstatSync(skill.path).isFile()
          )
            return denied();
          await rm(dirname(skill.path), { recursive: true });
          return Response.json({ ok: true });
        },
      });
    }
    ctx.registerCommand({
      name: "skills",
      description: "List local skills available in this workspace",
      async run(_args, {cwd}) {
        const {roots, skills} = await scan(cwd);
        if (!skills.size) return ["No local skills found. Scanned directories", ...roots].join("\n");
        return [...skills.values()].map(s => "- $" + s.name + " — " + s.description).join("\n");
      },
    });
    ctx.registerCommand({
      name: "skill",
      description: "Show a local skill's full instructions",
      async run(args, {cwd}) {
        const name = args.trim().replace(/^\$/, "");
        if (!name) return "Usage: /skill <name>";
        const {skills} = await scan(cwd);
        const skill = skills.get(name);
        if (!skill) return "Skill not found: " + name + "\nAvailable: " +
          ([...skills.keys()].map(n => "$" + n).join(", ") || "none");
        return ["### $" + name, skill.description, skill.path, skill.body].join("\n\n");
      },
    });

    ctx.onBeforeRun(async ({request, metadata}) => {
      const chat=runtime?.settings?.getChat();
      const mode=chat?.defaultSkillSelection??"explicit";
      if(mode==="none"||mode==="explicit"&&!request.prompt.includes("$"))return;
      const {skills} = await scan(request.cwd);
      for(const key of disabled)skills.delete(key);
      const matched = new Set<NonNullable<ReturnType<typeof parseSkill>>>();
      for (const [, token] of request.prompt.matchAll(/(?:^|[^\w$])\$([A-Za-z0-9][A-Za-z0-9._-]*)/g)) {
        const skill = skills.get(token) ?? (token.endsWith(".") ? skills.get(token.slice(0, -1)) : undefined);
        if (!skill || /^\d+$/.test(skill.name) || /^[A-Z][A-Z0-9_]*$/.test(skill.name)) continue;
        matched.add(skill);
      }
      if (mode === "all") for (const skill of skills.values()) matched.add(skill);
      if (mode === "auto" && skills.size) {
        const spec = chat?.skillModel || runtime?.settings?.getModels().toolModel;
        if (spec && runtime?.runUtilityTurn) {
          const selected = await runtime.runUtilityTurn(
            spec,
            request,
            "选择相关技能，回答技能名 JSON 数组。",
            JSON.stringify({
              prompt: request.prompt,
              skills: [...skills.values()].map(({ name, description }) => ({ name, description })),
            }),
            request.signal,
          );
          const names = JSON.parse(selected);
          if (!Array.isArray(names)) throw Error("技能模型返回格式无效");
          for (const name of names) {
            const s = skills.get(name);
            if (s) matched.add(s);
          }
        } else {
          const terms = request.prompt.toLowerCase().match(/[\p{L}\p{N}_-]{2,}/gu) ?? [];
          for (const s of skills.values())
            if (
              request.prompt.toLowerCase().includes(s.name.toLowerCase()) ||
              terms.some((t) => s.description.toLowerCase().includes(t))
            )
              matched.add(s);
        }
        const rest = [...skills.values()].filter((s) => !matched.has(s));
        if (chat?.listUnpickedSkills && rest.length) {
          const block = "<available_skills>\n" + rest.map((s) => s.name).join("\n") + "\n</available_skills>";
          request.systemPrompt = [request.systemPrompt, block].filter(Boolean).join("\n\n");
        }
      }
      if (!matched.size) return;

      const blocks = [...matched].map(s => '<skill name="' + s.name + '">\n' + s.body + "\n</skill>");
      request.systemPrompt = [request.systemPrompt, ...blocks].filter(Boolean).join("\n\n");
      metadata.injectedSkills = [...matched].map(s => s.name);
    }, 60);
  },
} satisfies VidecyPlugin;
