# Videcy

> **Personal Agentic Development Environment (ADE)** — DeepSeek Harness Microkernel × Alma Workbench Experience.
>
> 本地运行的个人 AI 开发工作台，统一编排 CLI、ACP 和 API 后端。Phase 1–5 覆盖 206 项设置与能力，方向 C 将 5 个面板按需加载。详见[快速启动](#快速启动quick-start)、[设置中心](#设置中心)与[验证基线](#验证与质量基线verification)。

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
    Lazy["按需加载<br/>设置中心 · Artifact · Plugin Studio · Board · Side Chat"]
    Desktop["Windows Desktop Shell (desktop/)<br/>纯 Go (CGO_ENABLED=0) egoist/mygo + Edge WebView2 + 系统托盘"]
  end

  subgraph Server["本地守护进程 (Bun + TypeScript · src/server/)"]
    HTTP["HTTP / SSE Router (src/server/app.ts)<br/>/api/sessions · /api/sessions/search · /api/plugins · /api/tools · /api/ext/*"]
  end

  subgraph Core["微核与运行时 (src/core/)"]
    Kernel["VidecyKernel<br/>Backends · Tools · Routes · Commands · Widgets · Presets · Hooks · Services"]
    Host["PluginHost<br/>文件监听 · 依赖拓扑 · 原子热重载/回滚 · 隔离干跑 Verify"]
    Store["SessionStore (bun:sqlite WAL)<br/>sessions · messages + 图片 · settings · memories · hooks · board"]
    Settings["Settings · Schema v1<br/>代理 · 凭据加密 · 备份与同步"]
    Runs["RunManager<br/>多会话并发 · 显式取消 · FIFO / Steer · SSE 重连续订"]
  end

  subgraph Ecosystem["内置后端与本地插件 (src/backends/ & plugins/)"]
    Backends["core:backends<br/>local:harness · cli:codex · cli:agy<br/>OpenAI 兼容 · Anthropic Messages SSE · ACP"]
    Plugins["plugins/*.ts · 22 个受保护内置插件<br/>工作区 · 工具 · 编排 · 命令 · 挂件"]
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

### 3. 多协议后端、工具总线与自扩展生态
- **多协议订阅后端**：内置 `local:harness`（本地诊断）、官方 CLI（`cli:codex`、`cli:agy`）、官方 ACP stdio JSON-RPC 2.0（`acp:agy`、`acp:dsh`、`acp:codex`）以及 OpenAI 兼容 API（`api:deepseek`、`api:openai`）和原生 Anthropic Messages SSE。支持多轮工具调用、模型级请求参数与定价、后台工具模型和视觉转写。
- **微核工具总线与本地 MCP**：通过 `ctx.registerTool` 统一注册工具并自动暴露给 API Tool-Use Loop；内置 `plugins/workspace-tools.ts`（`workspace_list_files`、`workspace_read_file`、`workspace_search_text`、`workspace_git_diff` 及可选 `workspace_write_file`）与纯插件实现的支持 Stdio、Streamable HTTP 与 SSE 响应的 MCP 客户端（`plugins/mcp-client.ts`）。
- **可编程编排与自动化**：本地 Skills 注入（`plugins/local-skills.ts`）、可编程模型路由（`plugins/smart-router.ts`）、多订阅并发对比与多角色工作流（`plugins/multi-opinion.ts`：`/compare`、`/council`、`/workflows`）、定时任务调度（`plugins/scheduler.ts`：`/schedule`）。
- **Self-Extending Plugin Forge（`plugins/plugin-forge.ts`）**：让 Agent 在对话中查看、隔离微核干跑验证、安装与原子热重载/回滚自定义插件。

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

## 设置中心

按 `Mod+,` 打开设置中心。24 页共用一个双栏弹窗，窄屏改为单栏返回栈。搜索可直接定位控件，支持分项、分页和全部偏好重置。恢复偏好保留用户实体、提供商、密钥与自定义主题。其他页面通过 SSE 接收更新。

| 导航 | 页面（按界面顺序） |
| --- | --- |
| 主导航（13） | 通用、聊天、外观、配色方案、语音、提供商、智能体团队、项目、技能、MCP、定时任务、快捷键、关于 Videcy |
| 更多（11） | 网络、数据、Token 节省、插件、网络搜索、Git、提示词模板、密钥、记忆、钩子、使用量 |

按[设置中心路线图](docs/settings-roadmap.md)口径，Phase 1–5 合计 **206 项设置与能力**，包含运行时和桌面端能力。

| 阶段 | 项数 | 主要能力 |
| --- | ---: | --- |
| 1 | 27 | Schema v1、旧库兼容、搜索、重置、跨标签同步、工具审批、聊天与外观、模板变量和密钥备注 |
| 2 | 34 | API / ACP 热注册与测试、模型列表与定价、输出前回退、自动压缩、记忆预算、钩子、按模型统计用量 |
| 3 | 41 | 技能管理、MCP、专家预设与 Worker 限额、项目信任与受管工作树、Git、插件、调度、搜索引擎 |
| 4 | 82 | 快捷键、明暗主题、语音、代码排版、划词操作、追问建议、命令输出精简、轮次预算与中断重试 |
| 5 | 24 | 凭据加密、代理、备份、存储与归档清理、更新检查、Windows 托盘与开机启动 |

- **密钥存储**　Secret、Provider 与模型密钥、敏感请求头和 ACP 环境变量逐字段使用 AES-256-GCM。Windows 桌面壳用当前账户的 DPAPI 保护主密钥，通过私有 stdin 传给守护进程。CLI/Linux 使用独立的 `master.key`（权限 `0600`），需与数据库分开保管。密钥页可查看迁移和解密状态。
- **网络**　支持直连、系统环境变量、HTTP(S) 代理、搜索独立代理、自定义 PEM CA、幂等重试与首响应、流空闲超时。回环地址直连。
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

输入框用 `@` 补全文件，`/` 补全模板或输入命令。运行中可用 `Mod+Shift+Enter` 插队。看板和灯箱内的 Tab / Shift+Tab 循环移动焦点。编辑卡片时，第一次 Esc 取消编辑，第二次关闭看板。灯箱关闭后焦点回到图片按钮。

## 前端分包（方向 C）

Vite 入口仅静态加载 `index` 和 `vendor-react`（React、React DOM、scheduler 及打包辅助代码）。命令面板与检查器随入口加载。其余 5 个模块首次打开时通过 `React.lazy` 加载，成功后复用。设置中心的 24 页及控件在同一异步包内，切换页面无需额外加载 JS。

`LazyPanelBoundary` 用 Suspense 显示加载状态，跟随系统减少动态效果的偏好。加载异常时可重试或关闭。代码块复制结果显示 2 秒。未选会话时禁用「在编辑器中打开」。

| JS 模块 | 体积 kB | gzip kB |
| --- | ---: | ---: |
| index | 144.11 | 51.42 |
| vendor-react | 223.08 | 69.17 |
| SettingsShell | 102.71 | 32.39 |
| ArtifactPanel | 21.92 | 6.94 |
| PluginStudio | 13.86 | 4.71 |
| BoardModal | 6.41 | 2.61 |
| SideChatPanel | 3.70 | 1.89 |

按原始字节计算，首屏 JS 从 510.99 kB 降至 **367.18 kB**，减少 143.80 kB（28.1%）。入口本身缩小 71.8%。表中使用十进制 kB，各项独立四舍五入。

## HTTP API

以下路径以 `/api` 为前缀。花括号表示并列的路径选项。

| 功能 | 方法与路径 |
| --- | --- |
| 服务与事件 | `GET /health`、`GET /backends`、`GET /stats`、`GET /runs`、`GET /events`（SSE） |
| 会话 | `GET/POST /sessions`、`PATCH/DELETE /sessions/:id`、`GET /sessions/search`、`GET /sessions/:id/{messages,context,export}`、`POST /sessions/import`、`POST /sessions/:id/branch` |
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
| `PORT` / `VIDECY_PORT` | 守护进程监听端口（绑定 `127.0.0.1`） | `3840` |
| `VIDECY_CWD` | 默认工作区根目录 | 当前启动目录 |
| `VIDECY_PLUGINS_DIR` | 本地插件目录 | `<cwd>/plugins` |
| `VIDECY_DB_PATH` | SQLite 数据库路径 | `<cwd>/.videcy/videcy.db` |
| `DEEPSEEK_API_KEY` / `DEEPSEEK_BASE_URL` | `api:deepseek` 凭证与接口地址 | `https://api.deepseek.com/v1` |
| `OPENAI_API_KEY` / `OPENAI_BASE_URL` | `api:openai` 凭证与接口地址 | `https://api.openai.com/v1` |

### 2. Windows 一键启动脚本

在 PowerShell 中直接运行（自动检查 `bun`、按需构建 `dist/web`、等待 `/api/health` 就绪并打开浏览器，按 `Ctrl+C` 清理进程树）：

```powershell
.\scripts\start-windows.ps1
```

### 3. Windows 纯 Go 原生桌面壳（`desktop/` · `egoist/mygo`）

`desktop/` 提供了一个无 CGO（`CGO_ENABLED=0`）的轻量 Go 桌面壳，启动本地 Bun 守护进程并托管 Edge WebView2 窗口与系统托盘（`显示 Videcy` / `退出 Videcy`）。

在仓库根目录安装依赖后执行以下命令。构建机需要 Bun 和 Go 1.27.3+。

```bash
bun run build:exe
```

脚本先将前端写入 `dist/web/`，再交叉编译 Windows x64 GUI 启动器 `dist/Videcy.exe`。在 Windows 上保留仓库、依赖与 `dist/` 目录结构，确保 PATH 中有 Bun 并已安装 Edge WebView2 Runtime，然后双击启动器。单独复制 exe 缺少后端和工作台资源。

桌面壳查找含 `src/server/index.ts` 的工作目录，也可通过 `-cwd` 或 `VIDECY_CWD` 指定。缺少 `dist/web/index.html` 时会自动执行 `bun run build`。默认优先使用 `127.0.0.1:3840`，端口占用时选择空闲端口。可用 `-port` 或 `VIDECY_PORT` 显式指定。关闭窗口隐藏到托盘，选择「退出 Videcy」停止守护进程。

更多细节参见 [desktop/README.md](desktop/README.md)。

---

## 插件开发与 Self-Extending Plugin Forge

### 22 个受保护内置插件

Phase 6 的五个可选插件默认停用。搜索「联系人」「图像生成」「睡眠整理」「渠道桥」或「个人代理」可按需启用。渠道凭据先保存在「密钥」，配置中只选择键名。渠道会话默认隐藏，空白名单拒绝所有消息，工具默认关闭。邮箱只生成待审草稿。开启个人代理后，定时任务和显式路由共用后台审批及每日预算。

下表列出 `plugins/` 中的文件，文件保护限制覆写和删除。内核注册的 `core:*` 服务另计。

| 文件 | 主要职责 |
| --- | --- |
| `agent-presets.ts` | 工作模式与专家预设 |
| `channel-bridge.ts` | 可选 · Telegram、Discord、飞书、Lark、钉钉与邮箱草稿 |
| `image-gen.ts` | 可选 · 图像模型、画幅与生图工具 |
| `memory-maintenance.ts` | 可选 · 向量检索、记忆整理与可逆归档 |
| `people-notes.ts` | 可选 · 联系人笔记和跨渠道身份 |
| `personal-agent.ts` | 可选 · 后台权限、审批、预算、汇报和审计 |
| `command-compactor.ts` | 折叠命令输出、统计节省量 |
| `lead-mode.ts` | Lead / Worker 派发、查询与追问 |
| `local-skills.ts` | 本地技能发现、同步、选择与注入 |
| `mcp-client.ts` | MCP 连接、工具发现与调用 |
| `memory.ts` | 长期记忆管理与召回 |
| `multi-opinion.ts` | 多模型比较、议事与工作流 |
| `plugin-forge.ts` | 列出、读取、验证与安装插件 |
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
内置 `user:plugin-forge` 插件向 Agent 与用户提供安全的自我扩展闭环：
- **Agent 工具集**：`plugin_forge_list`、`plugin_forge_read`、`plugin_forge_verify`、`plugin_forge_install`。
- **斜杠命令**：`/forge` 查看当前用户插件与工坊状态。
- **安全边界**：强制小写白名单文件名（`/^[a-z0-9][a-z0-9-_]{0,60}\.ts$/`）、符号链接逃逸校验、安装前强制隔离干跑验证、覆盖出错时自动回滚，并默认保护全部 22 个内置插件文件（含 `lead-mode.ts`、`memory.ts`、`web-tools.ts` 和 `command-compactor.ts`）不被覆写（`PROTECTED_BUILTIN_FILES`）。

---

## 验证与质量基线（Verification）

2026-12-30 在 Linux、Bun 1.5.0、Vite 6.4.6 下实测。DOM 测试复用环境已有的 `@mixmark-io/domino`。以下路径对应本机安装，其他环境可通过 `DOMINO_PATH` 指向该包目录。部分离线集成测试需允许监听本机临时端口。

```bash
export DOMINO_PATH=/usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@mixmark-io/domino
bun run typecheck
bun test
bun run build
bun run scripts/workbench-verify.ts
git diff --check
```

| 命令 | 实测结果 |
| --- | --- |
| `bun run typecheck` | 通过，0 个 TypeScript 错误 |
| `bun test tests/lazy-panel.test.ts` | 2 项通过，覆盖懒加载拒绝与重试、复制反馈复位和文本切换 |
| `bun test` | 宿主机实测 54 个文件，620 项全部通过（620 pass / 0 fail），19,619 次断言 |
| `bun run build` | 84 个模块，7 个 JS 包，无 500 kB 告警，首屏 JS 367,184 字节 |
| `scripts/workbench-verify.ts` | 152/152 组通过，使用 React、Domino、内存 SQLite 和本地 SSE 流 |
| `git diff --check` | 通过 |

---

## License

本项目基于 [MIT License](LICENSE) 开源。
