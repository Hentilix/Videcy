# Architecture Decision Records (ADRs)

## ADR-001: `BUILTIN_PLUGIN_FILES` in `src/core/plugin-host.ts` as Sole Built-in Plugin Authority

- **Date**: 2026-12-31
- **Status**: Accepted (Batch 1)
- **Context**: Built-in plugin filenames were maintained in two separate hardcoded sets (`BUILTIN_PLUGIN_FILES` in `src/core/plugin-host.ts` and `PROTECTED_BUILTIN_FILES` in `plugins/plugin-forge.ts`), while `scripts/package-windows.ts` only checked plugin file count (`length !== BUILTIN_PLUGIN_FILES.size`) rather than exact set equality, and `src/server/app.ts` checked `protected` status without case normalization on `GET /api/plugins`.
- **Decision**:
  1. Keep `BUILTIN_PLUGIN_FILES` in `src/core/plugin-host.ts` as the single authoritative set of built-in top-level plugin filenames, paired with an exported `isBuiltinPluginFile(filename: string)` helper that normalizes `basename(filename.trim()).toLowerCase()`.
  2. Expose `builtinPluginFiles` and `isBuiltinPluginFile` on `PluginHostService` via `core:plugin-host` so `plugins/plugin-forge.ts` remains free of runtime relative imports (preserving standalone/relocatable loading when copied to a temp `pluginsDir`) while deleting `PROTECTED_BUILTIN_FILES`.
  3. Have `src/server/app.ts` use `isBuiltinPluginFile` for both `GET /api/plugins` `protected` projection and `PUT`/`DELETE /api/plugins/file/:filename` enforcement.
  4. Export `checkContents` from `scripts/package-windows.ts` and verify exact set equality against `BUILTIN_PLUGIN_FILES` (failing on missing, extra, or equal-count substituted plugins), backed by unit tests in `tests/package-windows.test.ts`.
- **Consequences**: Adding or removing a built-in plugin now requires updating only `BUILTIN_PLUGIN_FILES` (enforced against disk by `tests/plugins-settings.test.ts` and against release artifacts by `scripts/package-windows.ts`). Core boundary rules (`src/core` never runtime-imports `plugins` or `src/web`) remain intact.

## ADR-002: Unified Isolated Verification Lifecycle in `PluginHost`

- **Date**: 2026-12-31
- **Status**: Accepted (Batch 3)
- **Context**: `PluginHost.verifyPluginSource` and `PluginHost.verifyDirectoryPlugin` duplicated ~45 lines of sandbox verification, capability extraction, and `PluginScope`/`tempKernel` cleanup, and `verifyDirectoryPlugin` drifted by omitting self-dependency rejection, transitive cycle detection against live plugins, `missingDependencies` reporting, and metadata validation.
- **Decision**: Extract a single private `runIsolatedVerification` method inside `PluginHost` used by both `verifyPluginSource` and `verifyDirectoryPlugin`, ensuring identical dependency validation, cycle detection, capability reporting, and LIFO disposal guarantees.
- **Consequences**: Single authoritative dry-run verification lifecycle in `src/core/plugin-host.ts`; both single-file and directory plugins get identical safety guarantees.

---

## Settings UX and Kernel Governance Decisions

## ADR-003：等宽字体 CJK 回退修复与测试契约兼容

- **状态**：已实施（Batch 1 `adaa73e`、Batch 2 `fdadb02`）
- **背景**：`src/web/styles.css` 曾将 `--font-mono` 设为 `"JetBrains Mono", "Songti SC", "STSong", "SimSun", "NSimSun", "Noto Serif CJK SC", monospace`，导致代码块与等宽数字中的中文回退为宋体衬线字形；同时 `tests/hover-curtain-policy.test.ts:56` 对 `--font-sans` 完整字面量存在契约断言，且用户可通过外观设置覆写 `--font-sans` / `--font-mono`。
- **决策**：
  1. 原样保留 `--font-sans` 声明字符串，确保 `tests/hover-curtain-policy.test.ts` 契约不受破坏。
  2. 新增 `--font-sans-fallback`、`--font-mono-fallback`（系统等宽 + 无衬线 CJK：`ui-monospace, "SF Mono", "Cascadia Mono", "Cascadia Code", Menlo, Consolas, "DejaVu Sans Mono", "Noto Sans Mono CJK SC", "PingFang SC", "Microsoft YaHei", monospace`）与组合变量 `--font-ui` / `--font-code`，并在正文、`code/pre/kbd/samp`、`.kv-v` 及内联图表（`InfographicBlock.tsx`）统一消费。
- **后果**：移除宋体回退锯齿感，用户自定义字体缺失中文或图标字形时仍能稳定回退至系统无衬线/等宽栈，零新增字体文件与运行时依赖。

## ADR-004：设置中心全面去卡片化与原生保存语义保留

- **状态**：已实施（Batch 1 `adaa73e`、Batch 2 `fdadb02`）
- **背景**：设置中心 29 个分区中部分页面混用 `.settings-card` 嵌套卡片，造成层级冗余、边框堆叠与视觉密度不均；同时各分区的编辑/保存/重置（`PreferenceContext`、局部表单提交、原地确认 `InlineConfirm`、代理重置逻辑）已与服务端 schema 及测试紧密耦合。
- **决策**：
  1. 以 `SettingGroup` / `SettingRow` 及扁平分隔行统一全部 29 个分区，彻底清除 `src/web/settings/` 与 `src/web/styles.css` 中的 `.settings-card`（当前残留为 0）。
  2. 严格保留既有表单绑定、实时/手动保存与原地确认语义；在 `NetworkSection.tsx` 对重复的代理重置逻辑去重，不更改设置命名空间结构或 HTTP 接口契约。
- **后果**：设置中心在主导航 14 页与「更多」15 页间维持一致的 Apple-like 扁平列表节奏，不引入额外状态抽象或回归风险。

## ADR-005：发布包内置插件精确集合校验与微核同名并发挂载互斥

- **状态**：工作区已实施、待提交审核（Batch 3）
- **背景**：
  1. `scripts/package-windows.ts` 的 `checkContents` 原本只检查 `plugins/*.ts` 的文件数量是否等于 `BUILTIN_PLUGIN_FILES.size`，存在“删 1 增 1 等量错名”被静默放行的发布风险。
  2. `src/core/kernel.ts` 的 `mountPlugin` 在 `await setup` 之前检查 `scopes` 并在提交时覆写，若脱离 `PluginHost` 队列直接并发调用同名 `mountPlugin`，会产生双 `loaded` 返回与孤儿服务/清理钩子泄漏；同时进行中的异步挂载在 `disposeAll()` 后可能复活服务，且 `configSchema` 等元数据 getter 在写入 `scopes` 后抛错会残留无效 scope。
- **决策**：
  1. 导出 `checkContents` 并直接复用 `src/core/plugin-host.ts` 的 `BUILTIN_PLUGIN_FILES` 作为唯一权威清单，对发布清单中所有 `plugins/` 路径执行 `plugins/<basename>` 精确集合差集比对，不硬编码数量、不复制清单、不改变用户插件加载策略，并在错误中明确列出 `missing` 与 `extra`。
  2. 在 `VidecyKernel` 增加 `private readonly mounting = new Map<string, { scope: PluginScope; cancelled: boolean }>()`，于 `mountPlugin` 首个 `await` 之前同步检查并登记；重叠挂载立即返回 `{ status: "error", error: 'Plugin "<name>" is already mounting' }` 且不覆写 `pluginStatuses` 或活跃 `scope`；`disposeAll()` 采用两轮循环先同步取消并移除全部进行中条目再逐个 `await scope.dispose(...)`；`mountPlugin` 将 `PluginStatus` 构造与 `structuredClone` 前移至最终依赖与注册冲突检查之前，并在克隆后复检 `pending.cancelled`，`finally` 仅按实例身份删除条目。
- **后果**：补齐源码清单到 Windows 发布包的精确集合校验，并关闭内核直接 API 在并发挂载、`disposeAll()` 多挂载交错取消与元数据 getter 异常/重入下的残留与泄漏路径；零新增运行时依赖，已通过 `bun run typecheck` 与定向 5 文件 67 项测试（含 `tests/core-boundaries.test.ts`）。
