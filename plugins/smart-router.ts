import type { VidecyPlugin } from "../src/core/types";

interface SmartRouteRule {
  id?: string;
  match?: string;
  branchOnly?: boolean;
  presetId?: string;
  targetBackendId: string;
  targetModel?: string;
}

export default {
  name: "user:smart-router",
  description: "Route turns to registered backends using ordered prompt, branch and preset rules.",
  setup(ctx) {
    const { rules = [] } = ctx.getConfig<{ rules?: SmartRouteRule[] }>();
    const activeRules: Array<SmartRouteRule & {number: number; regex?: RegExp}> = [];
    const invalidRules: string[] = [];
    if (!Array.isArray(rules)) {
      invalidRules.push("Invalid rules: expected an array");
    } else {
      for (const [index, rule] of rules.entries()) {
        const number = index + 1;
        if (!rule || typeof rule !== "object" || Array.isArray(rule) ||
          typeof rule.targetBackendId !== "string" || !rule.targetBackendId.trim() ||
          (rule.id !== undefined && typeof rule.id !== "string") ||
          (rule.branchOnly !== undefined && typeof rule.branchOnly !== "boolean") ||
          (rule.presetId !== undefined && typeof rule.presetId !== "string") ||
          (rule.match !== undefined && typeof rule.match !== "string") ||
          (rule.targetModel !== undefined && typeof rule.targetModel !== "string")) {
          invalidRules.push(`Invalid rule #${number}: ${JSON.stringify(rule)}`);
          continue;
        }
        try {
          const regex = rule.match === undefined ? undefined : new RegExp(rule.match);
          activeRules.push({...rule, number, regex});
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
          invalidRules.push(`Invalid rule #${number} ${rule.id ?? ""} match=${rule.match}: ${error.message}`);
        }
      }
    }

    ctx.registerCommand({
      name: "routes",
      description: "Show active routing rules and ignored configuration errors",
      run() {
        const lines = activeRules.map(rule => {
          const conditions = [
            rule.match && "match=" + rule.match,
            rule.branchOnly !== undefined && "branchOnly=" + rule.branchOnly,
            rule.presetId && "presetId=" + rule.presetId,
          ].filter(Boolean).join(", ") || "always";
          const state = ctx.kernel.getBackend(rule.targetBackendId) ? "registered" : "unregistered";
          const model = rule.targetModel?.trim();
          return `#${rule.number} ${rule.id ?? ""} [${conditions}] → ${rule.targetBackendId} (${state})${model ? " model=" + model : ""}`;
        });
        if (!lines.length) lines.push("No active routing rules.");
        return [...lines, ...invalidRules].join("\n");
      },
    });

    if (!activeRules.length) return;
    // The kernel clears an unchanged model after a backend switch, even if the
    // new backend explicitly requested the same name. Apply it after that check.
    const targetModels = new WeakMap<object, string>();
    ctx.onBeforeRun(({request, metadata}) => {
      for (const rule of activeRules) {
        if (rule.branchOnly && !request.branch) continue;
        if (rule.presetId && request.presetId !== rule.presetId) continue;
        if (rule.regex && !rule.regex.test(request.prompt)) continue;
        if (ctx.kernel.getBackend(rule.targetBackendId)) {
          request.backendId = rule.targetBackendId;
          const model = rule.targetModel?.trim();
          if (model) targetModels.set(request, model);
          metadata.matchedRoute = rule.id || rule.number;
        }
        break;
      }
    }, 30);
    if (activeRules.some(rule => rule.targetModel?.trim())) {
      ctx.onBeforeRun(({request}) => {
        const model = targetModels.get(request);
        if (model) request.model = model;
      }, 30);
    }
  },
} satisfies VidecyPlugin;
