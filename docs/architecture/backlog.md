# Videcy 架构治理任务池（Backlog）

> 状态口径：**已证实并修复** / **已解决跳过** / **未证实跳过** / **待确认**。所有判断均以代码与测试实证为依据，不凭猜测重构。

## 1. 架构治理候选核查总表

| 编号 | 议题 | 核查结论 | 证据与处理结果 |
| --- | --- | --- | --- |
| **Candidate 1** | 发布包内置插件清单校验缺口 | **已证实并修复** | 原 `scripts/package-windows.ts:86-88` 仅校验 `plugins/*.ts` 数量等于 `BUILTIN_PLUGIN_FILES.size`，等量替换错名仍放行。Batch 3 已在 `checkContents` 改为复用 `BUILTIN_PLUGIN_FILES` 的精确集合比对并输出具体 `missing` / `extra`，并在 `tests/package-windows.test.ts` 补齐合法、等量替换、缺失 1、多余 1、子目录 `.ts` 与非 `.ts` 合成清单回归。 |
| **Candidate 2** | 远程工作区动作锁与过期响应统一重构 | **已解决跳过** | 核查 `src/web/App.tsx` 与 `src/web/ArtifactPanel.tsx` 证实：普通发送、切远程目录、选主机、启终端已有分层禁用条件，旧响应由请求号 / epoch / abort / `workspaceKey` 隔离，服务端 `src/server/app.ts`、`src/core/run-manager.ts`、`plugins/remote-hosts.ts` 独立拒绝非法请求。强行合并为单一全局锁会误伤聊天运行期间起终端或排队/steer 语义，收益不足故跳过重构；仅保留“可选 UI 动作矩阵测试”于待确认池。 |
| **Candidate 3** | 设置字段 Schema / 导出导入漂移重构 | **未证实跳过** | 实测 `src/core/settings-schema.ts:226-270` 与 `src/server/app.ts:1560` 的 23 个命名空间完全相等，21 个 `validate*Patch` 及 2 个 merge 函数原样接受默认值，字体与终端字号链路一致，旧库缺失字段由 decoder 补齐、损坏行回退。未发现真实漂移，故跳过大重构；后续新增字段只需补非默认值 PUT→快照→导出→新库导入→重读验证。 |
| **Candidate 4** | 微核同名插件并发 `mountPlugin` 泄漏 | **已证实并修复** | 原 `src/core/kernel.ts:496-531` 在 `await setup` 前检查 `scopes` 并在提交时覆盖，并发 `Promise.all([mount(p("a")), mount(p("b"))])` 会双返回 `loaded` 且泄漏 `a` 的服务与清理钩子。Batch 3 已引入 `private readonly mounting = new Map<string, { scope: PluginScope; cancelled: boolean }>()` 在首个 `await` 前互斥，`disposeAll()` 同步取消并释放进行中的挂载，提交前完成状态构造与 `structuredClone` 防止元数据 getter 抛错残留 `scopes`，并在 `tests/kernel.test.ts` 补齐并发、失败重试、卸载重挂载、`disposeAll()` 交错取消与 getter 抛错回归。 |
| **Follow-up A** | 远程动作 UI 矩阵回归测试 | **待确认** | 覆盖 `ArtifactPanel.tsx:355-356` 与 `App.tsx:932-946` 动作禁用差异、切目录后旧响应与未完成 POST 边界（不改变现有并发语义）。 |
| **Follow-up B** | 真机 / 浏览器端视觉与交互抽检 | **待确认** | 覆盖 `docs/overnight-report-2027-01-01.md` 提及的真实浏览器渲染、Windows 桌面壳实机字体回退与移动端抽屉回归。 |

## 2. 设置中心 29 分区扁平化覆盖表

全部 29 个设置分区（主导航 14 页 +「更多」15 页）已完成去卡片化统一，仓库内 `.settings-card` 残留数为 **0**（已由 `src/web/settings/` 与 `src/web/styles.css` 检索验证）。

| 导航分组 | Tab ID | 显示名称 | 分区组件 | 治理批次 / 状态 |
| --- | --- | --- | --- | --- |
| 主导航 (14) | `general` | 通用 | `GeneralSection.tsx` | 原生扁平（`SettingGroup`/`SettingRow`） |
| 主导航 | `chat` | 聊天 | `ChatSection.tsx` | 原生扁平 |
| 主导航 | `appearance` | 外观 | `AppearanceSection.tsx` | 原生扁平 |
| 主导航 | `themes` | 配色方案 | `ThemesSection.tsx` | Batch 2 (`fdadb02`) 扁平化完成 |
| 主导航 | `voice` | 语音 | `VoiceSection.tsx` | 原生扁平 |
| 主导航 | `providers` | 提供商 | `ProvidersSection.tsx` + `ProviderDetailView.tsx` + `ModelOptionsView.tsx` | Batch 1 (`adaa73e`) 扁平化完成 |
| 主导航 | `agents` | 智能体团队 | `AgentsSection.tsx` | 原生扁平 |
| 主导航 | `projects` | 项目 | `ProjectsSection.tsx` | Batch 2 (`fdadb02`) 统一完成 |
| 主导航 | `remoteHosts` | 远程主机 | `RemoteHostsSection.tsx` | Batch 2 (`fdadb02`) 扁平化完成 |
| 主导航 | `skills` | 技能 | `SkillsSection.tsx` | Batch 2 (`fdadb02`) 扁平化完成 |
| 主导航 | `mcp` | MCP | `McpSection.tsx` | Batch 2 (`fdadb02`) 统一完成 |
| 主导航 | `scheduler` | 定时任务 | `SchedulerSection.tsx` | Batch 2 (`fdadb02`) 统一完成 |
| 主导航 | `keybindings` | 快捷键 | `KeybindingsSection.tsx` | Batch 2 (`fdadb02`) 扁平化完成 |
| 主导航 | `about` | 关于 Videcy | `AboutSection.tsx` | Batch 2 (`fdadb02`) 扁平化完成 |
| 更多 (15) | `channels` | 渠道桥 *(按需插件)* | `ChannelsSection.tsx` | Batch 2 (`fdadb02`) 扁平化完成 |
| 更多 | `personalAgent` | 个人代理 *(按需插件)* | `PersonalAgentSection.tsx` | Batch 2 (`fdadb02`) 扁平化完成 |
| 更多 | `imageGen` | 图像生成 *(按需插件)* | `ImageGenSection.tsx` | 原生扁平 |
| 更多 | `people` | 联系人 *(按需插件)* | `PeopleSection.tsx` | Batch 2 (`fdadb02`) 统一完成 |
| 更多 | `network` | 网络 | `NetworkSection.tsx` | Batch 2 (`fdadb02`) 扁平化 + 代理重置去重 |
| 更多 | `data` | 数据 | `DataSection.tsx` | Batch 2 (`fdadb02`) 扁平化完成 |
| 更多 | `prompts` | 提示词模板 | `PromptsSection.tsx` | Batch 2 (`fdadb02`) 扁平化完成 |
| 更多 | `memory` | 记忆 | `MemorySection.tsx` | Batch 2 (`fdadb02`) 扁平化完成 |
| 更多 | `plugins` | 插件 | `PluginsSection.tsx` | Batch 2 (`fdadb02`) 扁平化完成 |
| 更多 | `hooks` | 钩子 | `HooksSection.tsx` | Batch 1 (`adaa73e`) 扁平化完成 |
| 更多 | `webSearch` | 网络搜索 | `WebSearchSection.tsx` | 原生扁平 |
| 更多 | `git` | Git | `GitSection.tsx` | 原生扁平 |
| 更多 | `tokenSavings` | Token 节省 | `TokenSavingsSection.tsx` | Batch 2 (`fdadb02`) 扁平化完成 |
| 更多 | `secrets` | 密钥 | `SecretsSection.tsx` | Batch 1 (`adaa73e`) 扁平化完成 |
| 更多 | `usage` | 使用量 | `UsageSection.tsx` | Batch 2 (`fdadb02`) 统一完成 |
