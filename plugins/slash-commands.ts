import type { RuntimeService, VidecyPlugin } from "../src/core/types";

/**
 * Even Slash Command routing is a hot-reloadable personal plugin.
 * Edit this file and save — Videcy will dispose old hooks/commands and mount the new ones live.
 */
const slashCommandsPlugin: VidecyPlugin = {
  name: "user:slash-commands",
  description: "Intercepts /commands in beforeRun and provides /help, /plugins, /backends.",
  setup(ctx) {
    ctx.registerCommand({
      name: "compact",
      description: "压缩较早上下文，保留原始消息 · /compact [keep=N] [关注点]",
      async run(args, {kernel, sessionId}) {
        const runtime = kernel.getService<RuntimeService>("runtime");
        if (!runtime) throw new Error("Runtime service unavailable");
        const parsed = runtime.parseCompactArgs(args);
        if (!parsed.ok || !sessionId) throw Object.assign(new Error(parsed.ok ? "请选择会话" : parsed.error), {status:400});
        const result = await runtime.compactSession(sessionId, parsed);
        if (!result.ok) throw Object.assign(new Error(result.error), {status:result.status});
        const {stats} = result;
        return (result.compacted ? "### 已压缩上下文" : "### 跳过压缩 · " + result.reason) +
          "\n\n- 累计折叠 " + stats.totalCoveredMessages + " 条，保留 " + stats.keptCount +
          " 条原文\n- 预计节省 " + stats.savedTokens + " Token";
      },
    });

    ctx.registerCommand({
      name: "help",
      description: "List all currently mounted slash commands",
      run(_args, { kernel }) {
        const cmds = kernel.listCommands();
        if (cmds.length === 0) return "No slash commands registered.";
        return [
          "### Mounted Slash Commands",
          ...cmds.map((c) => `- \`/${c.name}\` — ${c.description}`),
        ].join("\n");
      },
    });

    ctx.registerCommand({
      name: "plugins",
      description: "Show all mounted plugins and their disposable resource count",
      run(_args, { kernel }) {
        const list = kernel.listPlugins();
        return [
          "### Mounted Plugins",
          ...list.map(
            (p) =>
              `- **${p.name}** [\`${p.status}\`] (disposables: ${p.disposablesCount})${p.error ? ` — Error: ${p.error}` : ""}`,
          ),
        ].join("\n");
      },
    });

    ctx.registerCommand({
      name: "backends",
      description: "Show all registered subscription backends and availability",
      async run(_args, { kernel }) {
        const backends = await kernel.listBackends();
        return [
          "### Registered Backends",
          ...backends.map(
            (b) =>
              `- **${b.name}** (\`${b.id}\`, ${b.kind}) — ${b.available ? "Available" : "Unavailable"}`,
          ),
        ].join("\n");
      },
    });

    ctx.onBeforeRun(async (runCtx) => {
      const text = runCtx.request.prompt.trim();
      if (!text.startsWith("/")) return;
      const [rawCmd, ...rest] = text.slice(1).split(/\s+/);
      const cmdName = rawCmd?.toLowerCase();
      if (!cmdName) return;

      const cmd = ctx.kernel.listCommands().find((c) => c.name === cmdName);
      if (!cmd) {
        if (cmdName === "lead") runCtx.shortCircuitResponse = "Lead Mode 插件未启用";
        if (cmdName === "remember") runCtx.shortCircuitResponse = "记忆插件未启用";
        return;
      }

      try {
        runCtx.shortCircuitResponse = await cmd.run(rest.join(" "), {
          sessionId: runCtx.request.sessionId,
          cwd: runCtx.request.cwd,
          kernel: ctx.kernel,
        });
      } catch (error) {
        // A failed beforeRun hook normally allows backend execution. Keep /compact offline.
        if (cmdName !== "compact" || !(error instanceof Error)) throw error;
        runCtx.shortCircuitResponse = "压缩失败：" + error.message;
      }
    }, 10);
  },
};

export default slashCommandsPlugin;
