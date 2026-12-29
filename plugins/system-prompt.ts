import type { VidecyPlugin } from "../src/core/types";

/**
 * Personal system prompt & working rules injector.
 * Customize this file anytime; changes take effect on the very next turn via hot-reload.
 */
const personalSystemPromptPlugin: VidecyPlugin = {
  name: "user:system-prompt",
  description: "Injects your personal engineering principles into every backend turn.",
  setup(ctx) {
    ctx.onBeforeRun((runCtx) => {
      const rules = [
        "You are operating inside Videcy, a personal malleable Agent Development Environment.",
        "Be direct, accurate, and high-signal. Prefer minimal changes and real verification over speculation.",
      ].join(" ");

      runCtx.request.systemPrompt = runCtx.request.systemPrompt
        ? `${rules}\n\n${runCtx.request.systemPrompt}`
        : rules;
    }, 50);
  },
};

export default personalSystemPromptPlugin;
