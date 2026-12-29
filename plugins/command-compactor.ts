import type { CommandCompactorService, RuntimeService, VidecyPlugin } from "../src/core/types";

// Only fold known progress records. Unrecognized output and stack frames pass through verbatim.
const progress =
  /^(?:\(pass\)|PASS\b|[✓✔]|ok \d+ -|\[\s*\d+%\]\s+(?:Building|Linking|Built)|(?:Compiling|Checking|Generating|Transforming|Bundling)\s|(?:create|delete) mode \d+|[^|]+\s\|\s+\d+\s+[+-]+$)/i;
export function compactOutput(raw: string) {
  const lines = raw.split("\n"),
    out: string[] = [];
  let count = 0;
  function flush(i: number) {
    if (count > 3) out.push(lines[i - count], "... " + (count - 2) + " 行进度已折叠 ...", lines[i - 1]);
    else while (count) out.push(lines[i - count--]);
    count = 0;
  }
  lines.forEach((line, i) => {
    const clean = line.replace(/\x1b\[[\d;]*m/g, "").trimStart();
    if ((progress.test(clean) || /^(?:[MADRCU]{1,2}|\?\?)\s+/.test(clean)) && !/(?:error|fail|warn|exception|panic|traceback|\bat\s)/i.test(clean)) count++;
    else {
      flush(i);
      out.push(line);
    }
  });
  flush(lines.length);
  const output = out.join("\n");
  return output.length < raw.length ? output : raw;
}
export default {
  name: "command-compactor",
  description: "折叠命令进度并统计节省量",
  setup(ctx) {
    const runtime = ctx.getService<RuntimeService>("runtime")!;
    const enabled = () => runtime.settings!.getTools().compressCommandOutput;
    ctx.provideService<CommandCompactorService>("command-compactor", {
      compact(command, raw, opts) {
        const active = enabled(),
          output = active ? compactOutput(raw) : raw;
        const rawChars = raw.length,
          compactChars = output.length,
          savedTokens = Math.floor((rawChars - compactChars) / 4);
        if (active && opts?.record !== false)
          runtime.commandSavings.record({ commandPrefix: command, rawChars, compactChars, savedTokens });
        return { rawChars, compactChars, savedTokens, output, compacted: rawChars > compactChars };
      },
    });
    ctx.registerRoute({
      method: "GET",
      path: "/stats",
      handler: ({ url }) => {
        const limit = Number(url.searchParams.get("limit") ?? 50);
        if (!Number.isInteger(limit) || limit < 1 || limit > 500)
          return Response.json({ error: "无效记录数" }, { status: 400 });
        return Response.json({ enabled: enabled(), ...runtime.commandSavings.stats(limit) });
      },
    });
    ctx.registerRoute({
      method: "POST",
      path: "/stats/clear",
      handler: () => Response.json({ ok: true, cleared: runtime.commandSavings.clear() }),
    });
  },
} satisfies VidecyPlugin;
