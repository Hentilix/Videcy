# Videcy

> **Personal Agentic Development Environment (ADE)** — DeepSeek Harness Microkernel × Alma Workbench Experience.
>
> 本地运行的个人 AI 开发工作台，统一编排 CLI、ACP 和 API 后端。Phase 1–5 覆盖 206 项设置与能力，现有 **23 个内置插件**、**29 页设置**（主导航 14 页 + 更多 15 页，首次启动可见 25 项）。可用原生 SSH 操作远程主机，在创造模式（Creator Mode）中扩展插件，也可从手机或 iPad 经局域网 / Tailscale 配对访问响应式工作台。Windows x64 便携版可从源码一键打包。详见[快速启动](#快速启动quick-start)、[设置中心](#设置中心)与[验证基线](#验证与质量基线verification)。

---

## 设计理念（Philosophy）

- **DeepSeek Harness 微核架构（Everything is a Plugin）**：微核（`VidecyKernel`）仅提供最小、强隔离的原语——`registerBackend`、`registerTool`、`registerRoute`、`registerCommand`、`registerWidget`、`registerPreset`、`onBeforeRun`/`onAfterRun` 钩子与 `provideService`/`getService` 服务注册；连内置订阅后端也是以标准插件（`core:backends`）挂载。
- **Alma 风格 ADE 工作台体验**：聚焦本地开发者的日常高频闭环——多会话并发与 FIFO 队列、工作区 5 标签页 Artifact 侧边栏（文件、变更、提交、终端、浏览器）、`@file` 上下文补全注入、桌面级命令面板（`Ctrl/Cmd+K`、`Ctrl/Cmd+Shift+F`）与上下文/用量检查器。
- **极致轻量与零运行时冗余**：除 `react` 与 `react-dom` 外，服务端与微核 **零新增第三方 npm 运行时依赖**，全部基于 Bun 内置能力（`bun:sqlite`、`Bun.serve`、`Bun.spawn`）构建；会话历史、分支血缘、轨迹（思考/工具调用/用量）与插件配置均以本地 SQLite WAL 持久化，完全归属于用户。

---

## 架构总览（Architecture）

```mermaid
flowchart TB
  subgraph Clients["客户端层"]
    WebUI["Web Workbench (React 19 + Vite 6)<br/>Chat · Composer · Command Palette · Inspector"]
    Lazy["按需加载<br/>设置中心 · Artifact · Plugin Studio · Board · Side Chat · Branch Tree"]
    Desktop["Windows Desktop Shell (desktop/)<br/>纯 Go (CGO_ENABLED=0) egoist/mygo + Edge WebView2 + 系统托盘"]
  end

  subgraph Server["本地守护进程 (Bun + TypeScript · src/server/)"]
    HTTP["HTTP / SSE Router (src/server/app.ts)<br/>/api/sessions · /api/sessions/search · /api/auth/* · /api/plugins · /api/tools · /api/ext/*"]
  end

  subgraph Core["微核与运行时 (src/core/)"]
    Kernel["VidecyKernel<br/>Backends · Tools · Routes · Commands · Widgets · Presets · Hooks · Services"]
    Host["PluginHost<br/>文件监听 · 依赖拓扑 · 原子热重载/回滚 · 隔离干跑 Verify"]
    Store["SessionStore (bun:sqlite WAL)<br/>sessions · messages + 图片 · settings · memories · hooks · board · remote_hosts · paired_devices"]
    Settings["Settings · Schema v1<br/>代理 · 凭据加密 · 备份与同步"]
    Runs["RunManager<br/>多会话并发 · 显式取消 · FIFO / Steer · SSE 重连续订"]
  end

  subgraph Ecosystem["内置后端与本地插件 (src/backends/ & plugins/)"]
    Backends["core:backends<br/>local:harness · cli:codex · cli:agy<br/>OpenAI 兼容 · Anthropic Messages SSE · ACP"]
    Plugins["plugins/*.ts · 23 个受保护内置插件<br/>工作区 · 远程主机 · 工具 · 编排 · 命令 · 挂件"]
  end

  Desktop -->|管理子进程 + WebView2| HTTP
  WebUI -->|React.lazy| Lazy
  HTTP --> Settings
  WebUI -->|HTTP / SSE / EventSource| HTTP
  HTTP --> Kernel
  HTTP --> Host
  HTTP --> Store
  HTTP --> Runs
  Host --> Kernel
  Runs --> Kernel
  Runs --> Store
  Backends --> Kernel
  Plugins --> Kernel
```

---

## 核心能力（Implemented Capabilities）

### 1. 会话主权与高效检索
- **跨订阅统一会话与分支**：所有对话与轨迹（思考过程、工具调用、Token 用量与耗时）持久化在本地 SQLite（`.videcy/videcy.db`），可从任意已完成回复创建分支并自由切换订阅后端。
- **可视化分支树与跨订阅结论合流（Slice 3，`3265837`）**
  - 点击根会话顶栏面包屑的「N 个分支」可打开按需加载的[分支树弹窗](src/web/BranchTreeModal.tsx)。**分支计数**只统计直接子分支，包括已归档分支，不含孙分支。JSON 导出时移除 `childBranchCount`。也可从顶栏「更多标签页」、子分支横幅（`.branch-origin`）或命令面板（`Mod+K`）进入。面板提供「分支树」（`action:branch-tree`），子分支另有「合流到父分支」（`action:merge-back`）。弹窗沿用 Slice 1.5 交互分级，不使用窗帘扫入。
  - 从根、兄弟或孙节点均可查看**完整的跨订阅分支树**，包含已归档节点，排除 Lead Worker 派生会话。分叉摘录先脱敏，再截取最多 120 个字符。原消息删除后改用最后一条继承消息。遍历时跳过重复节点以防循环引用。父分支删除后，子节点标记为 `parentMissing`，合流区变为只读。
  - **合流预览**跳过前 `inheritedCount` 条继承消息，提取最近一条已完成的助手回复，忽略中断或失败的回复。回复先脱敏，再默认截取最多 4,000 个字符，保留完整的 UTF-16 代理对。预览返回 `sourceMessageId` 和 `redactionVersion`，后者由服务进程使用独立密钥通过 HMAC 签发。可重新提取、手写或编辑结论（上限 16,000 字符），并选择合流后跳转到父分支。
  - **确认合流**时，客户端通过 `authFetch` 复用 Slice 5 配对鉴权，设备被撤销后收到 401 会自动返回配对页。服务端在事务中向父会话追加一条以 `**[分支合流]**` 开头的消息（`role: "system"`、`meta.kind === "branch_merge"`）。结论进入父会话下一轮上下文，合流本身不调用模型，也不改变已读状态或用量统计。消息带「分支合流」徽标，可点击「查看源分支」跳转。脱敏保留消息类型、来源 ID 和时间等结构字段，也覆盖跨越 `分支 · …` 自动标题截断点的敏感内容。
  - 父会话或子会话运行时，弹窗禁用提交，服务端拒绝写入并返回 **409**。脱敏配置变化时，弹窗收到 409 `redaction_changed` 后刷新预览，保留从空预览开始的纯手写草稿，重置基于旧预览的编辑，避免泄露截断的敏感前缀。直接使用预览合流时，若新增已完成回复，服务端返回 409 `source_changed`，需重新提取并确认。
- **多会话并发与 FIFO 队列**：多会话互不阻塞运行，支持后台执行解耦、显式 `Stop` 取消、FIFO 排队、页面刷新/重连后的 SSE 流续订。
- **跨会话消息全文检索**：`GET /api/sessions/search` 基于参数化 `LIKE ? ESCAPE '\'`（无额外表结构迁移，防 SQL 注入与通配符误匹配），通过命令面板 `Ctrl/Cmd+K` 或 **`Ctrl/Cmd+Shift+F`** 直达，支持 150ms 防抖与 `AbortController` 竞态取消、安全 `<mark>` 关键词高亮，点击一键跨分组/跨归档状态切换目标会话。
- **安全渲染与便携导出**：支持安全 Markdown、Diff 代码块、GFM 表格（带 `MAX_TABLE_CELLS` 保护）与便携式会话 Markdown 导出。
- **会话迁移**：支持无损 JSON 导出。导入时流式读取并限制为 5 MiB，防止超大请求耗尽内存。通过原型污染与嵌套深度校验后，在同一事务中为会话和消息分配全新 UUID 并写入。

### 2. Alma 风格工作区与 ADE 闭环
- **5 标签页 Artifact 侧边栏（`Ctrl/Cmd+Shift+E`）**：
  - **Files**：工作区文件树浏览与只读预览；输入框支持 `@file` 自动补全与安全体积上限的文件上下文注入。
  - **Changes**：实时查看工作区 Git 变更与 Diff。
  - **Commit**：查看 Git 信息、暂存文件、生成提交说明与提交变更。
  - **Terminal**：基于 `plugins/workspace-runner.ts` 的受控工作区命令 SSE 实时输出流、并发上限保护、超时控制与进程树停止。
  - **Preview**：自动捕获本地开发服务器 URL 并在白名单校验后的沙箱 `iframe` 中实时预览。
- **上下文与用量检查器（`Ctrl/Cmd+Shift+I`）**：查看当前会话上下文窗口占比、按后端聚合的 Token/费用/耗时统计与插件插槽（`sidebar` / `header` / `inspector` / `composer`）。
- **交互分级**（[Slice 1.5](docs/overnight-report-2027-01-01.md#s15-交互分级判断清单)，`6e46fea`）仅为 10 组、11 个显式标记的实体按钮保留窗帘扫入。核心动作使用 8 个蓝色 `.btn-curtain`，中止等高风险动作使用 3 个红色 `.btn-curtain-danger`。空闲发送键为纸飞机圆钮。侧栏、导航、列表、回到底部、弹窗和审批区使用中性悬停反馈，危险操作仅用浅红提示。

### 3. 多协议后端、远程主机与自扩展生态
- **远程主机**由 [remote-hosts.ts](plugins/remote-hosts.ts) 调用系统原生 `ssh`。在「设置 → 远程主机」添加主机或导入 SSH Config，连接后可浏览远程文件树、检索并用 `@file` 引用文件、查看 Git 变更。远程终端通过 SSE 输出命令结果，也可向远程主机派发 Agent。
- **多协议订阅后端**：内置 `local:harness`（本地诊断）、官方 CLI（`cli:codex`、`cli:agy`）、官方 ACP stdio JSON-RPC 2.0（`acp:agy`、`acp:dsh`、`acp:codex`）以及 OpenAI 兼容 API（`api:deepseek`、`api:openai`）和原生 Anthropic Messages SSE。支持多轮工具调用、模型级请求参数与定价、后台工具模型和视觉转写。
- **微核工具总线与本地 MCP**：通过 `ctx.registerTool` 统一注册工具并自动暴露给 API Tool-Use Loop；内置 `plugins/workspace-tools.ts`（`workspace_list_files`、`workspace_read_file`、`workspace_search_text`、`workspace_git_diff` 及可选 `workspace_write_file`）与纯插件实现的支持 Stdio、Streamable HTTP 与 SSE 响应的 MCP 客户端（`plugins/mcp-client.ts`）。
- **可编程编排与自动化**：本地 Skills 注入（`plugins/local-skills.ts`）、可编程模型路由（`plugins/smart-router.ts`）、多订阅并发对比与多角色工作流（`plugins/multi-opinion.ts`：`/compare`、`/council`、`/workflows`）、定时任务调度（`plugins/scheduler.ts`：`/schedule`）。
- **Self-Extending Plugin Forge（`plugins/plugin-forge.ts`）**　选择[创造模式](plugins/agent-presets.ts)（`creator`），用 `videcy_inspect` 查询运行时能力。支持单文件插件和目录式多语言插件，后者由 `manifest.json` 指定 `prompt.md`、原生 TS 或 Stdio JSON 脚本入口，可自动提交到个人 Git 仓库并按版本回滚。

### 4. R18–R23 工作流

| 轮次 | 工作台与运行时 |
| --- | --- |
| R18 | 桌面壳自动构建缺失的前端、默认端口冲突时选择空闲端口。会话可置顶、收藏与筛选，支持切换主题、折叠侧栏和按会话暂存或交换文字草稿。 |
| R19 | 设置中心管理主题、字号、密度、默认后端。Providers 的地址、模型和密钥可动态更新。Prompts 支持增删改与输入框补全，Secrets 只返回元信息。 |
| R20 | `/compact [keep=N] [关注点]` 保留原始历史，默认保留最近 4 条消息。Side Chat 可基于主会话快照临时追问，用 Bring back 引回草稿。Steer 中断当前轮并插到 FIFO 队首。 |
| R21 | 用 `/remember [--global] [--pin] [#tag ...] [标题 :: ] 内容` 保存长期记忆。支持全局与工作区召回、`memory_search`、`memory_save`、`memory_delete` 三个工具和设置中心管理。Hooks 支持 `session_created`、`before_run`、`after_run`、`after_compact`、`tool_before`、`tool_after`、`tool_error`，可测试命令并查看脱敏日志，仅运行前可注入提示。 |
| R22 | `/lead [--role 角色] [--isolated] [--backend id] 任务` 创建 Worker，`/lead status` 查看进度。每个 Lead 默认最多 8 个 Worker（可设 1–16），Worker 不能再派生，隔离模式禁用长期记忆。工具为 `lead_spawn`、`lead_status`、`lead_read`、`lead_send`。Board 支持待办、进行中、评审、完成四列，可派给独立会话或 Worker。 |
| R23 | 联网工具、图片附件、语音听写与朗读。图片随会话持久化，待发图片只保留在页面内存，刷新即丢失。 |

**联网工具**由本地热重载插件 `plugins/web-tools.ts` 注册，可在 Plugin Studio 停用。空插件目录不会注册工具。

- `web_search({query, limit?, timeoutMs?})` 按网络搜索设置选择引擎。查询长度 1–400 字符，默认 5 条，最多 10 条，返回标题、URL 和摘要。
- `web_fetch({url, maxChars?, raw?, timeoutMs?})` 返回起止 URL、状态码、内容类型、可选标题、正文和截断标记。默认提取 HTML 纯文本，`raw: true` 保留源码。默认 12,000 字符，可调至 200–50,000。
- 插件配置支持 `searchEndpoint`、`userAgent`、`timeoutMs`（默认 8 秒，范围 1–15 秒）及 `maxBytes`（默认 200,000，范围 4,096–1,000,000）。仅请求公开 HTTP(S) 文本资源，校验 DNS 全部地址，连接固定到已验证 IP，最多手动跟随 3 跳并逐跳复查。每跳在 DNS 解析前检查 URL、主机名、查询参数与 User-Agent，命中 Secrets、Provider 密钥或受保护环境变量值时拒绝请求。响应跨块脱敏，截断时隐藏可能的密钥前缀，错误也会脱敏。搜索词和网页地址会发给外部站点。

**图片和语音**可直接从聊天输入框操作。

- 选择或粘贴 PNG、JPEG、WebP、GIF，每条最多 4 张，每张解码后最多 2 MiB。可移除缩略图、仅发送图片、排队或插队。点击历史图片放大，按 Esc 关闭。OpenAI 兼容 API 会向所选服务发送当前和有效历史中的用户图片，请选择支持 Vision 的模型。CLI、ACP 和本地诊断只接收或显示图片信息摘要。
- 图片存入 SQLite 的 `messages.meta_json`。上下文按每张 256 Token 估算。读取旧消息时会丢弃非法附件。压缩摘要、Side Chat 快照、`lead_read` 与 Markdown 导出不含图片字节。Vision 错误和全局事件用 `[IMAGE_DATA_OMITTED]` 替代回显的图片数据 URL。JSON 导出含图片，超过 5 MiB 的文件无法通过会话导入接口回灌。
- 点击「听写」授权麦克风，确定的语句会追加到草稿，发送时停止。已完成的助手回复可切换「朗读」与「停止朗读」。发送、排队或插队时立即停读。切换会话、切换标签页或卸载时停止语音。支持浏览器 Web Speech 和配置 OpenAI 兼容音频服务，后者通过密钥名称引用凭据。使用外部服务时，音频或朗读文本会发送给所选服务。

### 5. 局域网 / Tailscale 安全配对与移动端适配

Slice 5（`e97dbf7`）加入远程配对。默认只监听 `127.0.0.1`，本机回环免鉴权。要从手机或 iPad 访问，请在可信网络中启用「设置 → 网络 → 局域网 / Tailscale 远程访问」并重启守护进程。也可用 `VIDECY_HOST` 指定监听地址。HTTP 本身不加密。

1. 首次配对保留回环入口。开启远程访问后，监听地址留空会绑定所有 IPv4 接口（`0.0.0.0`）。在本机打开网络页生成一次性配对码。
2. 在目标设备打开配对链接。若链接指向回环地址，改用主机的局域网或 Tailscale 地址访问并输入配对码。配对后可在网络页撤销单台或全部设备，对应的远程 SSE 流立即断开。

**代理与鉴权**　使用非回环监听时，服务按直连对端地址识别本机，远端访问受保护 API 必须配对。若用本机反代或 Tailscale Serve 终止 HTTPS，回环转发会被视作本机访问，须在代理侧限制访问。

[配对服务](src/core/lan-auth.ts)生成 128-bit 一次性配对码，5 分钟有效，用 `timingSafeEqual` 比较摘要。15 分钟滑动窗口内，单 IP 配对失败达 5 次或全局达 20 次，后续尝试返回 429 和 `Retry-After`。设备会话 Cookie 有效期 30 天，设置 `HttpOnly; SameSite=Lax`，HTTPS 下附加 `Secure`。远程访问开启时，写请求按 `Origin`、`Sec-Fetch-Site`、`Referer` 顺序检查来源，跨站请求返回 403。

[Web App Manifest](public/manifest.webmanifest) 和 iPadOS 元信息支持独立窗口显示。宽度 ≤1024px 时，左右侧栏改为互斥抽屉，≤768px 时右侧面板占满屏宽。界面适配安全区，并在 `pointer: coarse` 下扩大常用按钮的触控热区。

## 设置中心

按 `Mod+,` 打开设置中心。共 29 页，首次启动时 4 个 Phase 6 可选插件页隐藏，可见 25 项。各页共用一个双栏弹窗，窄屏改为单栏返回栈。搜索可直接定位控件，支持分项、分页和全部偏好重置。恢复偏好保留用户实体、提供商、密钥与自定义主题。其他页面通过 SSE 接收更新。

| 导航 | 页面（按界面顺序） |
| --- | --- |
| 主导航（14） | 通用、聊天、外观、配色方案、语音、提供商、智能体团队、项目、远程主机、技能、MCP、定时任务、快捷键、关于 Videcy |
| 更多（15） | 渠道桥、个人代理、联系人、图像生成、网络、数据、Token 节省、插件、网络搜索、Git、提示词模板、密钥、记忆、钩子、使用量 |

按[设置中心路线图](docs/settings-roadmap.md)口径，Phase 1–5 合计 **206 项设置与能力**，包含运行时和桌面端能力。

| 阶段 | 项数 | 主要能力 |
| --- | ---: | --- |
| 1 | 27 | Schema v1、旧库兼容、搜索、重置、跨标签同步、工具审批、聊天与外观、模板变量和密钥备注 |
| 2 | 34 | API / ACP 热注册与测试、模型列表与定价、输出前回退、自动压缩、记忆预算、钩子、按模型统计用量 |
| 3 | 41 | 技能管理、MCP、专家预设与 Worker 限额、项目信任与受管工作树、Git、插件、调度、搜索引擎 |
| 4 | 82 | 快捷键、明暗主题、语音、代码排版、划词操作、追问建议、命令输出精简、轮次预算与中断重试 |
| 5 | 24 | 凭据加密、代理、备份、存储与归档清理、更新检查、Windows 托盘与开机启动 |

- **密钥存储**　Secret、Provider 与模型密钥、敏感请求头和 ACP 环境变量逐字段使用 AES-256-GCM。Windows 桌面壳用当前账户的 DPAPI 保护主密钥，通过私有 stdin 传给守护进程。CLI/Linux 使用独立的 `master.key`（权限 `0600`），需与数据库分开保管。密钥页可查看迁移和解密状态。
- **网络**　支持直连、系统环境变量、HTTP(S) 代理、搜索独立代理、自定义 PEM CA、幂等重试与首响应、流空闲超时。回环地址直连。「局域网 / Tailscale 远程访问」可编辑 `network.remoteAccessEnabled` 和 `network.bindHost`，查看当前监听状态、生成配对码和链接、管理已配对设备。
- **数据**　可手动同步脱敏偏好、模板和主题，预览归档清理，回收 SQLite 空闲空间，选择备份内容与导入冲突策略。明文凭据导出需二次确认。导入的钩子和 MCP 默认停用。诊断包按需生成，排除聊天正文与原始日志输出。

## 快捷键

[快捷键注册表](src/core/keybinding-registry.ts)共 **5 组 43 项**，支持录制、冲突检测、清除和恢复。下表列出部分默认组合。Mod 在 Windows / Linux 上对应 Ctrl，在 macOS 上对应 Cmd。

| 分组 | 项数 | 默认操作举例 |
| --- | ---: | --- |
| 对话 | 18 | 新建 `Mod+N`、历史搜索 `Mod+Shift+F`、旁聊 `Mod+Alt+S`、归档 `Mod+Shift+A`、删除 `Mod+Shift+Backspace`、重试 `Mod+Shift+Y` |
| 应用 | 5 | 命令面板 `Mod+K`、设置 `Mod+,`、使用量 `Mod+U`、主题快选 `Mod+Alt+A` |
| 侧栏与面板 | 8 | 侧栏 `Mod+B`、工作区 `Mod+Shift+E`、看板 `Mod+Shift+K`、检查器 `Mod+Shift+I`、终端 `Mod+J` |
| 项目 | 6 | 找文件 `Mod+P`、项目搜索 `Mod+Alt+P`、编辑器 `Mod+O`、上个工作树 `Mod+Alt+W` |
| 输入 | 6 | 聚焦 `Mod+L`、暂存草稿 `Mod+S`、模型选择 `Mod+Shift+M`、听写 `Mod+Shift+V` |

输入框用 `@` 补全文件，`/` 补全模板或输入命令。运行中可用 `Mod+Shift+Enter` 插队。看板和灯箱内的 Tab / Shift+Tab 循环移动焦点。编辑卡片时，第一次 Esc 取消编辑，第二次关闭看板。灯箱关闭后焦点回到图片按钮。分支树弹窗内用 `Tab / Shift+Tab` 循环移动焦点，`ArrowUp / ArrowDown` 在节点间移动，`Enter / Space` 切换分支，`Esc` 关闭弹窗（提交中拦截，关闭后焦点回到触发按钮）。

## 前端分包（方向 C）

Vite 转换 93 个模块并生成 13 个 JS 分包。首屏静态加载 `index` 和 `vendor-react`，配对界面 `PairingGate`、命令面板与检查器随入口加载。其余 11 个包按需加载，包括六个工作台面板（含新增的 `BranchTreeModal`）、信息图和 Phase 6 的四个独立设置页。设置中心其余 25 页共用 `SettingsShell`。

`LazyPanelBoundary` 用 Suspense 显示加载状态，跟随系统减少动态效果的偏好。加载异常时可重试或关闭。代码块复制结果显示 2 秒。未选会话时禁用「在编辑器中打开」。

| JS 模块 | 原始字节 | gzip kB |
| --- | ---: | ---: |
| index | 176,549 | 62.39 |
| vendor-react | 223,078 | 69.17 |
| SettingsShell | 118,360 | 37.28 |
| ArtifactPanel | 28,430 | 9.15 |
| PluginStudio | 15,279 | 5.09 |
| BoardModal | 6,482 | 2.64 |
| BranchTreeModal | 6,066 | 2.69 |
| ChannelsSection | 5,813 | 2.72 |
| PersonalAgentSection | 4,576 | 2.12 |
| ImageGenSection | 3,832 | 1.59 |
| SideChatPanel | 3,785 | 1.92 |
| InfographicBlock | 2,378 | 1.35 |
| PeopleSection | 2,145 | 1.13 |

首屏 JS 共 **399,627 字节**，首屏合计及每个 JS 文件均小于 500,000 字节。含响应式样式的入口 CSS 为 78,414 字节（gzip 16.20 kB），另计。gzip 体积取自 Vite 构建输出，使用十进制 kB。

## HTTP API

以下路径以 `/api` 为前缀。花括号表示并列的路径选项。非回环监听时，远端可在配对前查询基本状态、配对或退出，访问其他 API 未认证返回 401。非安全方法的 CSRF 检查失败返回 403。

| 功能 | 方法与路径 |
| --- | --- |
| 局域网配对与认证 | `GET /auth/status`、`POST /auth/{pair,logout,pairing-code,devices/revoke-all}`、`DELETE /auth/devices/:id` |
| 服务与事件 | `GET /health`、`GET /backends`、`GET /stats`、`GET /runs`、`GET /events`（SSE） |
| 会话 | `GET/POST /sessions`、`PATCH/DELETE /sessions/:id`、`GET /sessions/search`、`GET /sessions/:id/{messages,context,export,branch-tree,merge-preview}`、`POST /sessions/import`、`POST /sessions/:id/{branch,merge-back}` |
| 对话 | `POST /sessions/:id/{run,cancel,compact,side-chat}`、`GET /sessions/:id/stream`、`DELETE /sessions/:id/queue/:itemId` |
| 会话辅助 | `GET /sessions/groups`、`PUT/DELETE /sessions/groups/:name`、`POST /sessions/:id/{title,suggestions}`、`POST /approvals/:id` |
| 偏好 | `GET /settings`、`PUT /settings/:namespace`、`POST /settings/{reset,test-proxy,tool-model/test}` |
| 提供商 | `POST /settings/providers`、`PUT/DELETE /settings/providers/:id`、`POST /settings/providers/:id/{test,models/fetch}` |
| 模板与主题 | `POST /settings/{prompts,custom-themes}`、`PUT/DELETE /settings/{prompts,custom-themes}/:id`、`POST /prompts/optimize` |
| 密钥 | `GET /settings/secrets`、`PUT/DELETE /settings/secrets/:key`、`POST /settings/secrets/migrate` |
| 系统与语音 | `GET /system/about`、`POST /system/{check-update,open-editor,open-log-folder}`、`POST /voice/{tts,tts/test,transcribe}` |
| 数据 | `GET /data/{storage,stats}`、`POST /data/{reclaim,prune-history,export,import,sync,diagnostics}` |
| 记忆与钩子 | `GET/POST /{memories,hooks}`、`PUT/DELETE /{memories,hooks}/:id`、`DELETE /memories`、`GET /{memories,hooks}/export`、`POST /hooks/import`、`POST /hooks/:id/test`、`GET /hooks/logs` |
| 专家预设 | `GET/POST /agents/presets`、`PUT/DELETE /agents/presets/:id`、`POST /agents/presets/restore-builtins` |
| 项目 | `GET/POST /projects`、`PUT/DELETE /projects/:id`、`POST /projects/:id/{open,move-top}`、`POST /projects/worktrees/cleanup` |
| 编排看板 | `GET/POST /sessions/:id/workers`、`POST /sessions/:id/workers/:workerId/send`、`GET/POST /board/cards`、`PUT/DELETE /board/cards/:id`、`POST /board/cards/:id/dispatch` |
| 插件 | `GET /{plugins,tools,widgets}`、`POST /plugins/verify`、`PUT /plugins/:name/{enabled,config}`、`GET/PUT/DELETE /plugins/file/:filename`、`POST /commands/:name` |

`PUT /settings/:namespace` 支持 `general`、`chat`、`ui`、`security`、`models`、`memory`、`network`、`system`、`data`、`updates`、`desktop`、`voice`、`themes`、`tools`、`keybindings`、`agents`、`git`、`projects`、`webSearch`、`skills`、`imageGen`、`channels`、`personalAgent`。统计可按 `range` 和 `model` 查询。

插件路由以 `/api/ext/<插件路径>` 为前缀，随插件挂载和卸载变化。用 `GET /api/plugins` 的 `routes` 获取当前完整路径。

| 插件路径 | 方法与子路径 |
| --- | --- |
| workspace-artifacts | `GET /{tree,file,changes,git-info,branches,search}`、`POST /{checkout,commit-message,apply-ignore,stage,commit}` |
| remote-hosts | `GET /{hosts,ssh-config,runs,stream,search,tree,file,changes,branches}`、`POST /{hosts,import-ssh-config,probe,run,stop}`、`PUT/DELETE /hosts` |
| workspace-runner | `GET /{stream,list}`、`POST /{run,stop}` |
| local-skills | `GET /{list,detail}`、`POST /{delete,open-folder,sync-external}` |
| mcp-client | `GET /{servers,tools}`、`POST /{connect,disconnect,import-preview}` |
| scheduler | `GET/POST/PUT /jobs`、`POST /{toggle,delete,trigger}` |
| command-compactor | `GET /stats`、`POST /stats/clear` |

`GET /sessions?favorite=1` 筛选收藏，`PATCH /sessions/:id` 支持布尔字段 `pinned` 和 `favorite`。导出可指定 `?format=json&includeTrace=0`。压缩接口接受 `keepRecent`（0–50）和 `focus`。

`POST /api/sessions/:id/run` 接受 JSON 对象，流式限制 **12 MiB**，超限返回 413。`prompt` 与 `attachments` 至少一项非空。附件为 `{id, name, mimeType, size, dataUrl}` 数组，`dataUrl` 使用匹配 MIME 的 base64 数据 URL。服务端校验文件头和格式尾部或 RIFF 长度，重算大小并清理名称。附件 ID 仅允许 1–64 个 ASCII 字母、数字、下划线和连字符，不合规时由服务端生成 UUID。可指定 `backendId`、`model`、`presetId`。运行中使用互斥的 `enqueue: true` 或 `steer: true`，立即执行返回 200 SSE，入队或插队返回 202 JSON。202 响应、运行列表和全局事件的队列只含附件元信息。

---

## 快速启动（Quick Start）

### 前置条件
- 已安装 [Bun](https://bun.sh)（本项目在 Bun 1.5.0 下验证通过）。

### 1. Web 模式（Linux / macOS / Windows）

```bash
# 安装依赖（仅 React + Vite + TypeScript 开发依赖）
bun install

# 构建前端静态资源到 dist/web/
bun run build

# 启动 Videcy 本地守护进程（默认监听 http://127.0.0.1:3840）
bun run dev
```

前端开发热更新模式（双终端）：

```bash
# 终端 1：启动后端 API/SSE 守护进程（:3840）
bun run dev

# 终端 2：启动 Vite 开发服务器（:5173，自动代理 /api）
bun run dev:web
```

#### 常用环境变量
| 变量 | 说明 | 默认值 |
| :--- | :--- | :--- |
| `PORT` / `VIDECY_PORT` | 守护进程监听端口，优先使用 `PORT` | `3840` |
| `VIDECY_HOST` | 守护进程监听的 IPv4 或 IPv6 地址，优先于 `settings.network`。非回环监听自动要求远程设备配对 | `127.0.0.1`（未启用远程访问时） |
| `VIDECY_CWD` | 默认工作区根目录 | 当前启动目录 |
| `VIDECY_PLUGINS_DIR` | 本地插件目录 | `<cwd>/plugins` |
| `VIDECY_DB_PATH` | SQLite 数据库路径。设为 `:memory:` 时使用内存数据库，日志仍在 `<cwd>/.videcy/logs` | `<cwd>/.videcy/videcy.db` |
| `DEEPSEEK_API_KEY` / `DEEPSEEK_BASE_URL` | `api:deepseek` 凭证与接口地址 | `https://api.deepseek.com/v1` |
| `OPENAI_API_KEY` / `OPENAI_BASE_URL` | `api:openai` 凭证与接口地址 | `https://api.openai.com/v1` |

### 2. Windows 浏览器启动脚本

在 PowerShell 中执行 `.\scripts\start-windows.ps1`。脚本检查 Bun、前端资源和端口，在 20 秒内确认 `/api/health` 返回当前实例标识后打开浏览器。默认端口为 3840，可设置 `VIDECY_PORT`（1–65535）。按 Ctrl+C 退出时先等待 1.5 秒，仍在运行才强制结束进程树。

### 3. Windows x64 桌面版与便携包

安装 [Bun](https://bun.sh) 并加入 PATH，安装 [Microsoft Edge WebView2 Runtime](https://developer.microsoft.com/microsoft-edge/webview2/)。校验 ZIP，完整解压后双击 `videcy-win-x64\Videcy.exe`。保留同级的服务端源码、插件与前端资源。运行便携版无需 Go 或 `node_modules`。

在 PowerShell 中进入下载目录，先核对 ZIP，再按清单检查解压后的文件。

```powershell
$zip = "videcy-win-x64.zip"
$expected = (Get-Content -LiteralPath "$zip.sha256" -Raw).Split(" ")[0]
if ((Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash -ne $expected) { throw "ZIP checksum mismatch" }
Expand-Archive -LiteralPath $zip -DestinationPath .
Get-Content -LiteralPath .\videcy-win-x64\SHA256SUMS.txt | ForEach-Object {
    $hash, $path = $_ -split "  ", 2
    if ((Get-FileHash -LiteralPath (Join-Path "videcy-win-x64" $path) -Algorithm SHA256).Hash -ne $hash) {
        throw "Checksum mismatch for $path"
    }
}
```

从源码构建需要 Bun 和 Go 1.27.3+。在仓库根目录执行以下命令。

```bash
bun install --frozen-lockfile
bun run package:windows
cd dist/release
sha256sum -c videcy-win-x64.zip.sha256
unzip -tq videcy-win-x64.zip
(cd videcy-win-x64 && sha256sum -c SHA256SUMS.txt)
```

`bun run build:exe` 构建 `dist/web/` 和纯 Go 的 `dist/Videcy.exe`。`bun run package:windows` 调用该构建，再用 Bun 内置的 `node:zlib` 生成固定时间戳、按路径排序的 ZIP。相同工具链与输入下可比较两次构建的 EXE 和 ZIP 哈希。

重复打包会先校验原发布目录的 `SHA256SUMS.txt`。若已运行便携版并生成了 `.videcy/`，或目录中有额外文件、文件改动、清单缺失，打包会中止。请先退出程序并将原目录整体移至安全位置。

```text
dist/release/
├── videcy-win-x64.zip
├── videcy-win-x64.zip.sha256
└── videcy-win-x64/
    ├── Videcy.exe
    ├── dist/web/
    ├── src/{server,core,backends}/
    ├── plugins/
    ├── scripts/start-windows.ps1
    ├── package.json
    ├── LICENSE
    ├── README.md
    └── SHA256SUMS.txt
```

桌面壳默认使用 `127.0.0.1:3840`，被占用时选择空闲端口。可用 `-port` 或 `VIDECY_PORT` 固定端口，用 `-cwd` 或 `VIDECY_CWD` 指定含 `src/server/index.ts` 的目录。默认关闭窗口会隐藏到托盘，选择「退出 Videcy」停止守护进程。

默认数据目录为工作目录下的 `.videcy`，包含 `videcy.db`、`master.key.dpapi` 和 `logs`。指定数据库文件时使用其父目录。WebView2 数据保存在 `%LOCALAPPDATA%\Videcy\WebView2`。登录启动使用 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` 下的 `Videcy` 值。详见[桌面壳文档](desktop/README.md)。

---

## 插件开发与 Self-Extending Plugin Forge

### 23 个受保护内置插件

Phase 6 的五个可选插件默认停用。搜索「联系人」「图像生成」「睡眠整理」「渠道桥」或「个人代理」可按需启用。渠道凭据先保存在「密钥」，配置中只选择键名。渠道会话默认隐藏，空白名单拒绝所有消息，工具默认关闭。邮箱只生成待审草稿。开启个人代理后，定时任务和显式路由共用后台审批及每日预算。

下表列出 `plugins/` 中的文件，文件保护限制覆写和删除。内核注册的 `core:*` 服务另计。

| 文件 | 主要职责 |
| --- | --- |
| `agent-presets.ts` | 工作模式与专家预设 |
| `channel-bridge.ts` | 可选 · Telegram、Discord、飞书、Lark、钉钉与邮箱草稿 |
| `command-compactor.ts` | 折叠命令输出、统计节省量 |
| `image-gen.ts` | 可选 · 图像模型、画幅与生图工具 |
| `lead-mode.ts` | Lead / Worker 派发、查询与追问 |
| `local-skills.ts` | 本地技能发现、同步、选择与注入 |
| `mcp-client.ts` | MCP 连接、工具发现与调用 |
| `memory-maintenance.ts` | 可选 · 向量检索、记忆整理与可逆归档 |
| `memory.ts` | 长期记忆管理与召回 |
| `multi-opinion.ts` | 多模型比较、议事与工作流 |
| `people-notes.ts` | 可选 · 联系人笔记和跨渠道身份 |
| `personal-agent.ts` | 可选 · 后台权限、审批、预算、汇报和审计 |
| `plugin-forge.ts` | 列出、读取、验证与安装插件 |
| `remote-hosts.ts` | 原生 SSH 主机管理、远程工作区浏览、终端 SSE 与远程 Agent 派发 |
| `scheduler.ts` | 定时任务管理与触发 |
| `slash-commands.ts` | 斜杠命令分发、帮助和上下文压缩 |
| `smart-router.ts` | 按规则选择后端 |
| `system-prompt.ts` | 注入系统提示词 |
| `web-tools.ts` | 网络搜索与网页读取 |
| `workspace-artifacts.ts` | 文件树、内容搜索、变更与 Git 操作 |
| `workspace-runner.ts` | 运行工作区命令、流式输出与停止 |
| `workspace-tools.ts` | 文件读取、搜索、Diff 与可选写入 |
| `workspace-widget.ts` | 工作区和微核状态挂件 |

### 最小插件示例

在 `plugins/` 目录（或 Web 端 **Plugin Studio**）新建任意 `.ts` / `.js` / `.mts` / `.mjs` 文件即可热加载：

```ts
import type { VidecyPlugin } from "../src/core/types";

export default {
  name: "user:hello",
  description: "最小自定义插件示例",
  setup(ctx) {
    ctx.registerCommand({
      name: "hello",
      description: "打印当前工作目录问候",
      run(args, { cwd }) {
        return `Hello ${args || "Videcy"} from ${cwd}`;
      },
    });

    ctx.registerTool({
      name: "user_echo",
      description: "原样返回传入文本",
      parameters: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
      },
      execute(args) {
        return String(args.text ?? "");
      },
    });
  },
} satisfies VidecyPlugin;
```

### 隔离干跑验证（Dry-Run Verify）与热重载
- **Plugin Studio** 按插件展示 Tools、Routes、Commands、Widgets、Presets 5 类能力。点击「新建插件模板」即可一键预填最小插件源码。
- **Plugin Studio** 内置 **Verify** 按钮，调用 `POST /api/plugins/verify` 在隔离微核中试跑源码与未保存配置，返回能力清单（`commands` / `presets` / `widgets` / `backends` / `routes` / `tools`）与缺失依赖，注册结果与主微核隔离。插件代码仍有本地进程权限，只验证可信源码。
- 保存时由 `PluginHost` 执行原子热重载，若加载出错则自动回滚到上一可用版本。

### Self-Extending Plugin Forge（`plugins/plugin-forge.ts`）

内置 `creator` 预设提供创造模式。用 `/forge` 查看插件与工坊状态，Agent 可调用以下 12 个工具。

| 用途 | 工具 |
| --- | --- |
| 只读自省 | `videcy_inspect` |
| 单文件 | `plugin_forge_list`、`plugin_forge_read`、`plugin_forge_verify`、`plugin_forge_install` |
| 目录式插件 | `plugin_forge_dir_read`、`plugin_forge_dir_verify`、`plugin_forge_dir_install`、`plugin_forge_dir_delete` |
| 个人插件 Git 仓库 | `plugin_forge_git_status`、`plugin_forge_git_rollback`、`plugin_forge_git_sync` |

- 单文件写入要求文件名匹配 `/^[a-z0-9][a-z0-9-_]{0,60}\.ts$/`，检查符号链接，禁止覆写 `PROTECTED_BUILTIN_FILES` 中的 23 个内置文件（含 `remote-hosts.ts`）。
- [目录式插件](src/core/plugin-host.ts)用 `manifest.json` 声明入口。提示词文件可注册为预设或工具，也支持 TS 模块及通过标准输入输出交换 JSON 的多语言脚本。
- 安装前先隔离干跑，热重载失败时回滚。个人插件目录支持 Git 管理时，目录插件的安装、删除和版本回滚默认自动提交，可用 `gitAutoCommit` 关闭。

---

## 验证与质量基线（Verification）

2027-01-01 基于 `main @ 3265837`，在 Linux x86-64、Bun 1.5.0、Vite 6.4.6 下采集。DOM 测试使用 `@mixmark-io/domino@2.3.0`，可将 `DOMINO_PATH` 指向已安装的包目录。CI 在临时目录安装该测试工具。完整集成测试需要允许监听本机临时端口和启动子进程。

```bash
export DOMINO_PATH=/usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@mixmark-io/domino
bun run typecheck
bun test
bun run build
bun run scripts/workbench-verify.ts
git diff --check
```

| 命令 | 覆盖范围与构建基线 |
| --- | --- |
| `bun run typecheck` | 0 个 TypeScript 错误 |
| `bun test` | CI 全量覆盖 68 个文件、821 项，821 pass / 0 fail |
| `bun test tests/branch-tree.test.ts tests/settings.test.ts` | 2 个文件在 CI 中共 33 pass / 0 fail。受限沙箱本地重跑为 32 pass / 1 fail，`tests/settings.test.ts:159` 的 SSE 测试监听回环端口时遇到 `EPERM` |
| `bun run build` | 93 个模块、13 个 JS 包，首屏 399,627 字节，最大单包 `vendor-react` 223,078 字节，新增懒加载分包 `BranchTreeModal` 6,066 字节 |
| `bun run scripts/workbench-verify.ts` | 输出 186 条 PASS，含 4 条新增的 Slice 3 验收用例，使用 React、Domino、内存 SQLite 和本地 SSE 流 |
| `git diff --check` | 通过 |

- [GitHub Actions CI 53096403156](https://github.com/Hentilix/Videcy/actions/runs/53096403156)（`3265837`，Slice 3）全部通过，821 pass / 0 fail。`tests/branch-tree.test.ts` 新增 17 项，`tests/lan-pairing-ui.test.ts` 新增 1 项设备撤销回归测试。
- [GitHub Actions CI 53088556410](https://github.com/Hentilix/Videcy/actions/runs/53088556410)（`ca317ab`，Task 0）全部通过，67 个文件、803 pass / 0 fail。`tests/settings.test.ts` 的流式输出与 flush 脱敏顺序测试改用固定且互不重叠的分段，消除随机 UUID 引发的前缀边界碰撞。
- [过夜报告](docs/overnight-report-2027-01-01.md)记录了此前 `e97dbf7` 的验证结果（[GitHub Actions CI 53057170952](https://github.com/Hentilix/Videcy/actions/runs/53057170952)）。

新解压的便携包包含 23 个受保护插件。通过 `/api/plugins` 可区分文件插件与 6 个核心服务（`core:backends`、`core:memory`、`core:settings`、`core:plugin-host`、`core:runtime`、`core:lead`）。`/api/health` 的 `pluginsCount` 统计两者，合计 29。Linux 交叉编译验证覆盖二进制格式和包内容。Windows 真机检查清单见[桌面壳文档](desktop/README.md)。

---

## License

本项目基于 [MIT License](LICENSE) 开源。
