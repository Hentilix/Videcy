# Videcy 架构决策记录（ADR）

## ADR-01：等宽字体 CJK 回退修复与测试契约兼容

- **状态**：已实施（Batch 1 `adaa73e`、Batch 2 `fdadb02`）
- **背景**：`src/web/styles.css` 曾将 `--font-mono` 设为 `"JetBrains Mono", "Songti SC", "STSong", "SimSun", "NSimSun", "Noto Serif CJK SC", monospace`，导致代码块与等宽数字中的中文回退为宋体衬线字形；同时 `tests/hover-curtain-policy.test.ts:56` 对 `--font-sans` 完整字面量存在契约断言，且用户可通过外观设置覆写 `--font-sans` / `--font-mono`。
- **决策**：
  1. 原样保留 `--font-sans` 声明字符串，确保 `tests/hover-curtain-policy.test.ts` 契约不受破坏。
  2. 新增 `--font-sans-fallback`、`--font-mono-fallback`（系统等宽 + 无衬线 CJK：`ui-monospace, "SF Mono", "Cascadia Mono", "Cascadia Code", Menlo, Consolas, "DejaVu Sans Mono", "Noto Sans Mono CJK SC", "PingFang SC", "Microsoft YaHei", monospace`）与组合变量 `--font-ui` / `--font-code`，并在正文、`code/pre/kbd/samp`、`.kv-v` 及内联图表（`InfographicBlock.tsx`）统一消费。
- **后果**：移除宋体回退锯齿感，用户自定义字体缺失中文或图标字形时仍能稳定回退至系统无衬线/等宽栈，零新增字体文件与运行时依赖。

## ADR-02：设置中心全面去卡片化与原生保存语义保留

- **状态**：已实施（Batch 1 `adaa73e`、Batch 2 `fdadb02`）
- **背景**：设置中心 29 个分区中部分页面混用 `.settings-card` 嵌套卡片，造成层级冗余、边框堆叠与视觉密度不均；同时各分区的编辑/保存/重置（`PreferenceContext`、局部表单提交、原地确认 `InlineConfirm`、代理重置逻辑）已与服务端 schema 及测试紧密耦合。
- **决策**：
  1. 以 `SettingGroup` / `SettingRow` 及扁平分隔行统一全部 29 个分区，彻底清除 `src/web/settings/` 与 `src/web/styles.css` 中的 `.settings-card`（当前残留为 0）。
  2. 严格保留既有表单绑定、实时/手动保存与原地确认语义；在 `NetworkSection.tsx` 对重复的代理重置逻辑去重，不更改设置命名空间结构或 HTTP 接口契约。
- **后果**：设置中心在主导航 14 页与「更多」15 页间维持一致的 Apple-like 扁平列表节奏，不引入额外状态抽象或回归风险。

## ADR-03：发布包内置插件精确集合校验与微核同名并发挂载互斥

- **状态**：工作区已实施、待提交审核（Batch 3）
- **背景**：
  1. `scripts/package-windows.ts` 的 `checkContents` 原本只检查 `plugins/*.ts` 的文件数量是否等于 `BUILTIN_PLUGIN_FILES.size`，存在“删 1 增 1 等量错名”被静默放行的发布风险。
  2. `src/core/kernel.ts` 的 `mountPlugin` 在 `await setup` 之前检查 `scopes` 并在提交时覆写，若脱离 `PluginHost` 队列直接并发调用同名 `mountPlugin`，会产生双 `loaded` 返回与孤儿服务/清理钩子泄漏；同时进行中的异步挂载在 `disposeAll()` 后可能复活服务，且 `configSchema` 等元数据 getter 在写入 `scopes` 后抛错会残留无效 scope。
- **决策**：
  1. 导出 `checkContents` 并直接复用 `src/core/plugin-host.ts` 的 `BUILTIN_PLUGIN_FILES` 作为唯一权威清单，对发布清单中所有 `plugins/` 路径执行 `plugins/<basename>` 精确集合差集比对，不硬编码数量、不复制清单、不改变用户插件加载策略，并在错误中明确列出 `missing` 与 `extra`。
  2. 在 `VidecyKernel` 增加 `private readonly mounting = new Map<string, { scope: PluginScope; cancelled: boolean }>()`，于 `mountPlugin` 首个 `await` 之前同步检查并登记；重叠挂载立即返回 `{ status: "error", error: 'Plugin "<name>" is already mounting' }` 且不覆写 `pluginStatuses` 或活跃 `scope`；`disposeAll()` 采用两轮循环先同步取消并移除全部进行中条目再逐个 `await scope.dispose(...)`；`mountPlugin` 将 `PluginStatus` 构造与 `structuredClone` 前移至最终依赖与注册冲突检查之前，并在克隆后复检 `pending.cancelled`，`finally` 仅按实例身份删除条目。
- **后果**：补齐源码清单到 Windows 发布包的精确集合校验，并关闭内核直接 API 在并发挂载、`disposeAll()` 多挂载交错取消与元数据 getter 异常/重入下的残留与泄漏路径；零新增运行时依赖，已通过 `bun run typecheck` 与定向 5 文件 67 项测试（含 `tests/core-boundaries.test.ts`）。
