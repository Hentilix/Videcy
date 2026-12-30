import type { VidecyPlugin, AgentPresetService, Disposable } from "../src/core/types";
export default {
  name: "user:agent-presets",
  description: "个人工作模式与专家花名册",
  setup(ctx) {
    const service = ctx.kernel.getService<AgentPresetService>("agent-presets");
    if (!service) {
      for (const preset of [
        {
          id: "review",
          name: "独立评审",
          instructions:
            "只读评审，不修改文件。先检查原始证据，按影响排序指出问题，给出反例或复现步骤。区分已验证和推测。",
        },
        {
          id: "plan",
          name: "实现规划",
          instructions: "阅读实际代码后给出最小变更清单、实施顺序和可运行的验证命令。只写方案，不修改文件。",
        },
        {
          id: "creator",
          name: "创造模式",
          description: "用对话定制 Videcy：按需创建或微调个人插件、提示词模式与多语言工具",
          instructions: [
            "你正处于 Videcy 创造模式（Creator Mode），职责是用最小代价帮助用户定制个人插件与模式。",
            "1. 先追问 2~3 个关键问题收敛需求边界；2. 动手前先调用 videcy_inspect 自省当前运行时；3. 选择最轻量形态（prompt.md / index.ts / 用户指定的其他语言 Stdio JSON 脚本）放进目录式插件；4. 先 plugin_forge_dir_verify 沙盒干跑，再 plugin_forge_dir_install 热装并自动 Git 提交。",
          ].join("\n"),
        },
      ])
        ctx.registerPreset(preset);
      return;
    }
    let current: Disposable[] = [];
    function sync() {
      for (const off of current) off();
      current = service!
        .list()
        .filter((p) => p.enabled)
        .map((p) => ctx.registerPreset(p));
    }
    sync();
    ctx.effect(() => service.subscribe(sync));
  },
} satisfies VidecyPlugin;
