import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { VidecyPlugin } from "../src/core/types";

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
  setup(ctx) {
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
      if (!request.prompt.includes("$")) return;
      const {skills} = await scan(request.cwd);
      const matched = new Set<NonNullable<ReturnType<typeof parseSkill>>>();
      for (const [, token] of request.prompt.matchAll(/(?:^|[^\w$])\$([A-Za-z0-9][A-Za-z0-9._-]*)/g)) {
        const skill = skills.get(token) ?? (token.endsWith(".") ? skills.get(token.slice(0, -1)) : undefined);
        if (!skill || /^\d+$/.test(skill.name) || /^[A-Z][A-Z0-9_]*$/.test(skill.name)) continue;
        matched.add(skill);
      }
      if (!matched.size) return;
      const blocks = [...matched].map(s => '<skill name="' + s.name + '">\n' + s.body + "\n</skill>");
      request.systemPrompt = [request.systemPrompt, ...blocks].filter(Boolean).join("\n\n");
      metadata.injectedSkills = [...matched].map(s => s.name);
    }, 60);
  },
} satisfies VidecyPlugin;
