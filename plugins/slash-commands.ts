import type { VidecyPlugin } from "../src/core/types";

/**
 * Even Slash Command routing is a hot-reloadable personal plugin.
 * Edit this file and save — Videcy will dispose old hooks/commands and mount the new ones live.
 */
const slashCommandsPlugin: VidecyPlugin = {
  name: "user:slash-commands",
  description: "Intercepts /commands in beforeRun and provides /help, /plugins, /backends.",
  setup(ctx) {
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
      if (!cmd) return;

      runCtx.shortCircuitResponse = await cmd.run(rest.join(" "), {
        sessionId: runCtx.request.sessionId,
        cwd: runCtx.request.cwd,
        kernel: ctx.kernel,
      });
    }, 10);
  },
};

export default slashCommandsPlugin;
