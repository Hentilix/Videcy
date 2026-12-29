import { readdir } from "node:fs/promises";
import type { VidecyPlugin } from "../src/core/types";

/**
 * Demonstrates a Plugin UI Slot: renders live workspace & kernel telemetry
 * into the Videcy workbench sidebar.
 */
const workspaceWidgetPlugin: VidecyPlugin = {
  name: "user:workspace-widget",
  description: "Adds a live workspace & kernel telemetry widget to the sidebar slot.",
  setup(ctx) {
    const cfg = ctx.getConfig<{ badge?: unknown }>();
    const badge = typeof cfg.badge === "string" && cfg.badge.trim() ? cfg.badge : "LIVE";
    ctx.registerWidget({
      id: "workspace-telemetry",
      title: "Kernel Telemetry",
      slot: "sidebar",
      async render({ cwd }) {
        let topLevelEntries = 0;
        try {
          const entries = await readdir(cwd);
          topLevelEntries = entries.length;
        } catch {
          topLevelEntries = 0;
        }
        const plugins = ctx.kernel.listPlugins();
        const backends = await ctx.kernel.listBackends();
        const readyBackends = backends.filter((b) => b.available).length;

        return {
          badge,
          actions: [
            { label: "插件状态", command: "plugins" },
            { label: "后端检查", command: "backends" },
          ],
          kv: [
            { label: "Plugins", value: `${plugins.filter((p) => p.status === "loaded").length} / ${plugins.length}` },
            { label: "Backends Ready", value: `${readyBackends} / ${backends.length}` },
            { label: "Commands", value: String(ctx.kernel.listCommands().length) },
            { label: "CWD Entries", value: String(topLevelEntries) },
          ],
        };
      },
    });
  },
};

export default workspaceWidgetPlugin;
