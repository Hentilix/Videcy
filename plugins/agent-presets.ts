import type { VidecyPlugin } from "../src/core/types";

export default {
  name: "user:agent-presets",
  description: "个人工作模式。可选 backendId 限定适用订阅，model 只影响本轮。",
  setup(ctx) {
    ctx.registerPreset({
      id: "review",
      name: "独立评审",
      instructions: "只读评审，不修改文件。先检查原始证据，按影响排序指出问题，给出反例或复现步骤。区分已验证和推测。",
    });
    ctx.registerPreset({
      id: "plan",
      name: "实现规划",
      instructions: "阅读实际代码后给出最小变更清单、实施顺序和可运行的验证命令。只写方案，不修改文件。",
    });
  },
} satisfies VidecyPlugin;
