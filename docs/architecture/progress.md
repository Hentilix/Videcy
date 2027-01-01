# Videcy 架构与体验治理进度台账

- **工作分支**：`chore/settings-ux-font-gov-20270101`
- **起始基线**：`30f0775`（`docs(readme): sync Slice 3 branch tree features, bundle sizes, and CI baseline`）

| 批次 | 提交 / 状态 | 核心改动范围 | 实测验证摘要 |
| --- | --- | --- | --- |
| **Baseline** | `30f0775` | Slice 3 分支树与合并回主线、bundle 体积与 CI 基线对齐 | 既有主线基线 |
| **Batch 1** | `adaa73e`、`f4c088c`（已提交） | 1. 扁平化共享设置控件与 `Providers` / `ProviderDetailView` / `ModelOptionsView` / `Secrets` / `Hooks`。<br>2. 修复 `styles.css` 等宽字体 CJK 回退并兼容 `hover-curtain-policy` 契约。<br>3. 修复 `tests/lead-board.test.ts` 临时目录含数字触发脱敏假阴性。 | 10 + 1 个文件变更；字体契约与脱敏回归通过 |
| **Batch 2** | `fdadb02`（已提交） | 1. 扁平化剩余全部设置分区（共覆盖 29 分区，`.settings-card` 零残留）。<br>2. `NetworkSection.tsx` 代理重置逻辑去重。<br>3. 统一应用级排版与 `InfographicBlock.tsx` 字体变量消费。 | 23 个文件变更；设置中心全分区覆盖完成 |
| **Batch 3** | 工作区未提交（待审核） | 1. **Candidate 1**：`scripts/package-windows.ts` 导出并升级 `checkContents` 为 `BUILTIN_PLUGIN_FILES` 精确集合校验；`tests/package-windows.test.ts` 补齐合法、等量替换、缺 1、多 1、子目录 `.ts` 与非 `.ts` 测试。<br>2. **Candidate 4**：`src/core/kernel.ts` 增加按挂载实例标识的 `mounting` 映射守卫、`disposeAll()` 两轮取消进行中挂载及依赖/冲突检查前状态构造与克隆重入保护；`tests/kernel.test.ts` 补齐并发拒绝、失败重试、卸载重挂载、单/双挂载 `disposeAll()` 交错取消、getter 抛错与重入冲突测试。<br>3. 建立 `docs/architecture/{map,backlog,decisions,progress}.md` 增量架构治理档案。 | `bun run typecheck` 通过；定向 5 个测试文件（`core-boundaries` / `package-windows` / `plugins-settings` / `kernel` / `plugin-host`）`67 pass / 0 fail`；`git diff --check` 通过；全量 `bun test`（上一轮 `824 pass / 0 fail`）待合入前复验 |
