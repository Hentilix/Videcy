# Videcy 自主迭代日志（2026-12-29 夜间运行）

- **项目路径**：`/home/henti/projects/Videcy`
- **运行窗口**：2026-12-29 00:44 – 05:21 (UTC+8)
- **编排模式**：`multi-model-dev`（Alma Lead 单层星型调度，52 个子线程，每轮均经「规划契约 → 开发实施 → 独立隔离对抗盲审 → 返工复验 → 独立隔离红线审计」）
- **R10 阶段基线**：
  - `bun run typecheck`：PASS（0 错误）
  - `bun test`：**217 pass / 0 fail / 12,175 assertions**（10 个测试文件，初始基线为 12 pass / 105 assertions）
  - `bun run build`：PASS（35 modules，零新增 npm 依赖）
  - `scripts/workbench-smoke.ts`：PASS（原文件零改动）
  - `scripts/workbench-verify.ts`：**66/66 组 PASS**（离线 React + Domino + 内存 SQLite 端到端交互与故障注入）
- **R10 阶段额度**：Codex 周额度 `18.0%` used（剩余 `82.0%`，远高于 30% 下限 / 35% 警戒线）；Antigravity CLI (`antigravity-acp`) 7 日累计消耗见 Alma usage 统计（官方 CLI 无周剩余百分比接口）。

## 10 轮迭代总览

| 轮次 | 阶段 | 主题 | 关键交付文件 | 盲审与红线审计 |
| :--- | :--- | :--- | :--- | :--- |
| R1 | P0 | 前端工作台闭环与跨订阅会话分支 | `src/web/{App.tsx,styles.css}`, `scripts/workbench-verify.ts` | Evaluator ×3 发现 14 项竞态/容错缺陷全部修复；`R1-Audit`: `AUDIT_PASS` |
| R2 | P1 | 多会话并发运行、后台执行解耦、显式取消、FIFO 队列与流续订 | `src/core/{run-manager,types,kernel}.ts`, `src/backends/cli-{codex,agy}.ts`, `src/server/app.ts`, `src/web/{App.tsx,styles.css}`, `tests/server.test.ts` | Evaluator (`high`) ×2 发现 13 项并发/关闭/栈溢出问题全部修复；`R2-Audit`: `AUDIT_PASS` |
| R3 | P1 | 轨迹持久化（思考/工具/用量）、安全 Markdown/Diff 与上下文/用量检查器 | `src/core/{types,context,kernel,run-manager,store}.ts`, `src/backends/api-openai.ts`, `src/server/app.ts`, `src/web/{Markdown,MessageTrace,InspectorPanel,App}.tsx`, `tests/markdown.test.ts` | Evaluator ×2 发现 7 项引用隔离/BigInt/SQLite JSON 深度问题全部修复；`R3-Audit`: `AUDIT_PASS` |
| R4 | P1 | 官方 ACP stdio JSON-RPC 2.0 后端 + 会话搜索/重命名/归档/分组/工作目录管理 | `src/backends/{acp-backend,builtin-plugin}.ts`, `src/core/{types,store,context}.ts`, `src/server/app.ts`, `src/web/{App.tsx,styles.css}`, `tests/acp-backend.test.ts` | Evaluator (`high`) ×2 发现 16 项管道背压/孤儿进程/Unicode/筛选问题全部修复；`R4-Audit`: `AUDIT_PASS` |
| R5 | P2 | 微核强化（启停/配置/依赖拓扑/`dispose` 超时隔离）+ 4 类声明式 UI 插槽与零 Token 动作 | `src/core/{types,kernel,plugin-host,store}.ts`, `src/server/app.ts`, `plugins/workspace-widget.ts`, `src/web/{App.tsx,InspectorPanel.tsx,styles.css}` | Evaluator (`high`) ×2 发现 22 项并发重载/原子回滚/命名劫持问题全部修复；`R5-Audit`: `AUDIT_PASS` |
| R6 | P2/P3 | 隔离插件干跑验证（`POST /api/plugins/verify` + Studio `Verify`）+ 本地 Skills 插件 + 可编程路由插件 | `src/core/{types,plugin-host}.ts`, `src/server/app.ts`, `src/web/App.tsx`, `plugins/{local-skills,smart-router}.ts` | Evaluator ×2 发现 10 项干跑隔离/缓存泄漏/超时问题全部修复；`R6-Audit`: `AUDIT_PASS` |
| R7 | P2 | 纯插件模式本地 Stdio MCP 客户端与微核服务编排 | `plugins/mcp-client.ts`, `tests/mcp-client.test.ts` | Evaluator (`high`) ×2 发现 12 项孤儿进程/JSON-RPC/UTF-8/分页问题全部修复；`R7-Audit`: `AUDIT_PASS` |
| R8 | P1/P3 | 桌面级命令面板（`Ctrl/Cmd+K`）、快捷键与便携式会话 Markdown 导出 | `src/core/context.ts`, `src/server/app.ts`, `src/web/{CommandPalette,App}.tsx`, `src/web/styles.css` | Evaluator ×2 发现 6 项注入清洗/过期错误/编码边界全部修复；`R8-Audit`: `AUDIT_PASS` |
| R9 | P2/P3 | 纯插件模式多订阅并发对比（`/compare`）与自定义多角色协作工作流（`/council`、`/workflows`） | `plugins/multi-opinion.ts`, `tests/multi-opinion.test.ts` | Evaluator (`high`) ×2 发现 9 项异步交接/卸载防穿透/代码围栏闭合问题全部修复；`R9-Audit`: `AUDIT_PASS` |
| R10 | P1/P3 | 安全 GFM Markdown 表格渲染（含 `MAX_TABLE_CELLS` 防放大与窄屏横向滚动） | `src/web/{Markdown.tsx,styles.css}`, `tests/markdown.test.ts`, `scripts/workbench-verify.ts` | Evaluator ×2（R2 直接 `PASS`）；`R10-Audit`: `AUDIT_PASS` |

## R11–R17 迭代演进（日间持续迭代与开源收尾）

- **阶段实测基线（R17-Evaluator-2 #95）**：
  - `bun run typecheck`：PASS（0 错误）
  - `bun test`：**280 pass / 0 fail / 12,898 assertions**（17 个测试文件）
  - `bun run build`：PASS（36 modules，零新增运行依赖）
  - `scripts/workbench-verify.ts`：**72/72 PASS**（离线 React + Domino + 内存 SQLite 端到端交互与故障注入）
  - 在 `desktop/` 运行 `CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build`：PASS（基于 pure-Go `egoist/mygo` 的 Windows `.exe`）

| 轮次 | Commit | 主题 | 关键交付文件 |
| :--- | :--- | :--- | :--- |
| R11 | `45f2d0e` | MIT License、Windows 兼容性修复与纯 Go `egoist/mygo` Windows 桌面壳（`CGO_ENABLED=0`）及一键启动脚本 | `LICENSE`, `desktop/*`, `scripts/start-windows.ps1`, `src/core/process.ts` |
| R12 | `14982a4` | 微核 `registerRoute` 原语、Alma 风格 Artifact 文件侧边栏（Files / Changes / Diff）与 `@file` 补全注入 | `src/core/{types,kernel,plugin-host}.ts`, `plugins/workspace-artifacts.ts`, `src/web/{ArtifactPanel.tsx,App.tsx,styles.css}` |
| R13 | `a8ff34c` | 微核 `registerTool` 工具总线、`workspace-tools.ts`、MCP 工具桥接与 OpenAI 兼容 API 多轮 Tool-Use Loop | `src/core/{types,kernel,plugin-host}.ts`, `src/backends/api-openai.ts`, `plugins/{workspace-tools,mcp-client}.ts`, `tests/{tool-bus,api-tool-loop}.test.ts` |
| R14 | `e3e178a` | Self-Extending Plugin Forge 插件（`plugin_forge_*` 工具集、隔离干跑验证、原子热重载回滚与内置插件保护） | `src/core/{types,plugin-host}.ts`, `src/server/app.ts`, `plugins/plugin-forge.ts`, `tests/plugin-forge.test.ts` |
| R15 | `a4caef6` | 工作区 SSE 终端执行器、Artifact 4 标签页 Live Preview 沙箱与定时调度插件（`/schedule`） | `plugins/{workspace-runner,scheduler}.ts`, `src/web/{ArtifactPanel.tsx,App.tsx,styles.css}`, `tests/{workspace-runner,scheduler}.test.ts` |
| R16 | `00fdefa` | 跨会话消息全文检索（参数化 `LIKE ? ESCAPE '\'` + `GET /api/sessions/search` + 命令面板 `Ctrl/Cmd+Shift+F` 防抖取消、安全 `<mark>` 高亮与跨归档跳转）及开源旗舰 `README.md` 与迭代日志同步 | `src/core/{types,store}.ts`, `src/server/app.ts`, `src/web/{CommandPalette.tsx,App.tsx,styles.css}`, `tests/{store,server}.test.ts`, `scripts/workbench-verify.ts`, `README.md`, `docs/iteration-log-2026-12-29.md` |
| R17 | `df682b4` | Plugin Studio 5 类能力全景与「新建插件模板」一键预填、会话无损 JSON 导出与事务化导入（会话和消息均使用全新 UUID，流式限制 5 MiB 防 OOM，校验原型污染风险与嵌套深度） | `src/core/{context,kernel,store,types}.ts`, `src/server/app.ts`, `src/web/{App.tsx,styles.css}`, `tests/{kernel,server,store}.test.ts`, `scripts/workbench-verify.ts` |

## R18–R23 工作台、编排和多模态

| 轮次 | 版本 | 实现与边界 |
| --- | --- | --- |
| R18 | `250ea2e` | 桌面壳检测缺失的 Web 构建，3840 被占用时自动选端口。会话置顶、收藏和过滤，主题与侧栏切换，按会话暂存或交换文字草稿。 |
| R19 | `2d0b454` | 设置中心统一管理外观与默认订阅，Providers 动态更新，Prompts 模板库与斜杠补全，Secrets 只写与运行时脱敏。 |
| R20 | `dde5cc1` | `/compact [keep=N] [关注点]` 折叠上下文并保留原始消息。Side Chat 使用可选快照临时追问，Bring back 将答案引回草稿。Steer 先中止当前轮，再从队首执行。 |
| R21 | `4ecbb67` | `/remember` 与 `memory_search`、`memory_save`、`memory_delete` 管理全局或工作区记忆。生命周期钩子覆盖创建会话、运行前后、压缩后，支持注入提示、命令测试和日志。 |
| R22 | `92c33fd` | `/lead` 与 `lead_spawn`、`lead_read`、`lead_send`、`lead_status` 编排单层 Worker。每个 Lead 上限 8 个，支持隔离记忆。Board 提供四列流转、卡片管理、独立会话或 Worker 派发。 |
| R23 | 工作区 | `web-tools.ts` 注册 `web_search` 和 `web_fetch`，逐跳校验公网地址、固定连接 IP、限流和脱敏。Forge 新增三个受保护文件。图片选择、粘贴、移除、失败恢复和灯箱贯通 HTTP、队列、SQLite 与 Vision，听写与朗读按浏览器能力启用。 |

R23 每轮请求上限 12 MiB，可仅发图片。PNG、JPEG、GIF、WebP 每条最多 4 张，单张最多 2 MiB。图片存入 `messages.meta_json`，维持原表结构。每张图片估算 256 Token。Vision 使用 `image_url`，CLI、ACP、本地诊断、Side Chat、压缩与 Markdown 使用摘要。队列和全局事件不带 data URL，待发图片不写入浏览器存储。JSON 导出包含图片，导入上限仍为 5 MiB。

R23 盲审修复覆盖 9 项问题。联网工具在 DNS 前用 Secrets、Provider 密钥和受保护环境变量值检查原始及规范化 URL、查询参数与 User-Agent。响应跨块脱敏，截断时隐藏可疑密钥前缀，超时后取消迟到响应并处理取消失败。旧消息过滤非法附件，`lead_read` 仅转发图片元信息，Vision 错误和全局事件剔除图片数据 URL。发送、排队与 Steer 均同步停止朗读。

在仓库根目录执行 `bun run build:exe`，先构建 `dist/web`，再生成 Windows x64 GUI 桌面壳 `dist/Videcy.exe`。启动时保留项目源码和依赖，需要 Bun 与 Edge WebView2。可通过 `-cwd` 和 `-port` 显式选择目录及端口。

### 快捷键

下表的 Mod 在 Windows / Linux 上表示 Ctrl，在 macOS 上表示 Cmd。Alt 对应 Option。

| 快捷键 | 操作 |
| --- | --- |
| Mod+Shift+K | 任务看板 |
| Mod+K | 命令面板 |
| Mod+, | 设置中心 |
| Mod+Shift+F | 搜索历史消息 |
| Mod+B | 切换侧边栏 |
| Mod+Alt+Shift+A | 切换主题 |
| Mod+Shift+I | 上下文检查器 |
| Mod+Shift+E | 工作区文件 |
| Mod+Alt+S | Side Chat |
| Mod+Shift+Enter | 运行中立即插队 |
| Mod+S | 暂存或恢复文字草稿 |
| Mod+Shift+P | 收藏或取消收藏 |
| Enter / Shift+Enter | 发送消息 / 换行 |
| `@` / `/` | 补全工作区文件 / 补全模板或输入命令 |
| ↑ / ↓ | 选择候选项 |
| Enter / Tab | 插入补全内容 |
| Esc | 优先关闭图片灯箱、关闭最上层弹窗或取消编辑 |

### HTTP API

以下路径以 `/api` 为前缀。花括号表示并列的路径选项。

| 功能 | 方法与路径 |
| --- | --- |
| 服务与事件 | `GET /health`、`GET /backends`、`GET /stats`、`GET /runs`、`GET /events`（SSE） |
| 会话 | `GET/POST /sessions`、`PATCH/DELETE /sessions/:id`、`GET /sessions/search`、`GET /sessions/:id/{messages,context,export}`、`POST /sessions/import`、`POST /sessions/:id/branch` |
| 对话 | `POST /sessions/:id/{run,cancel,compact,side-chat}`、`GET /sessions/:id/stream`、`DELETE /sessions/:id/queue/:itemId` |
| 设置 | `GET /settings`、`PUT /settings/general`、`PUT /settings/providers/:id`、`POST /settings/prompts`、`PUT/DELETE /settings/prompts/:id`、`GET /settings/secrets`、`PUT/DELETE /settings/secrets/:key` |
| 记忆与钩子 | `GET/POST /{memories,hooks}`、`PUT/DELETE /{memories,hooks}/:id`、`POST /hooks/:id/test`、`GET /hooks/logs` |
| 编排看板 | `GET/POST /sessions/:id/workers`、`POST /sessions/:id/workers/:workerId/send`、`GET/POST /board/cards`、`PUT/DELETE /board/cards/:id`、`POST /board/cards/:id/dispatch` |
| 插件 | `GET /{plugins,tools,widgets}`、`POST /plugins/verify`、`PUT /plugins/:name/{enabled,config}`、`GET/PUT/DELETE /plugins/file/:filename`、`POST /commands/:name`，插件路由位于 `/ext/*` |

`GET /sessions?favorite=1` 筛选收藏，`PATCH /sessions/:id` 支持布尔字段 `pinned` 和 `favorite`。导出可指定 `?format=json&includeTrace=0`。压缩接口接受 `keepRecent`（0–50）和 `focus`。

`POST /api/sessions/:id/run` 接受 JSON 对象，流式限制 **12 MiB**，超限返回 413。`prompt` 与 `attachments` 至少一项非空。附件为 `{id, name, mimeType, size, dataUrl}` 数组，`dataUrl` 使用匹配 MIME 的 base64 数据 URL。服务端校验文件头和格式尾部或 RIFF 长度，重算大小并清理名称。附件 ID 仅允许 1–64 个 ASCII 字母、数字、下划线和连字符，不合规时由服务端生成 UUID。可指定 `backendId`、`model`、`presetId`。运行中使用互斥的 `enqueue: true` 或 `steer: true`，立即执行返回 200 SSE，入队或插队返回 202 JSON。202 响应、运行列表和全局事件的队列只含附件元信息。

### R23 验收记录

R23 在 2026-12-29 的 Linux 受限环境中使用 Bun 1.5.0 实测。全量验收仍受本地端口权限限制。

| 命令 | 实测结果 |
| --- | --- |
| `bun run typecheck` | 通过，0 个 TypeScript 错误 |
| `bun test tests/web-tools.test.ts tests/multimodal.test.ts` | 新增离线测试 21 项通过，329 条断言 |
| `bun test tests/web-tools.test.ts tests/multimodal.test.ts tests/lead-board.test.ts tests/server.test.ts` | 107 项通过，11,520 条断言 |
| `bun test` | 22 个文件，共 398 项，**391 通过、7 失败**，15,606 条断言 |
| `bun run build` | 通过，Vite 转换 41 个模块 |
| `scripts/workbench-verify.ts` | React + Domino + 内存 SQLite 共 115 组通过，含 5 组 R23 交互 |
| `bun run build:exe` | 交叉编译通过，`file dist/Videcy.exe` 识别为 PE32+ GUI x86-64。未在 Windows 上启动 |

全量测试失败均发生在既有用例调用 `Bun.serve` 时，沙箱返回 `EPERM: operation not permitted, listen`。`tests/settings.test.ts` 1 项、`tests/api-tool-loop.test.ts` 5 项、`tests/plugin-forge.test.ts` 1 项需要允许本机监听的环境复验。新增联网测试全部注入 DNS 和 HTTP 响应，语音由浏览器 API 测试替身驱动。

## 后续接手指引
- **启动服务**：`bun run build && bun run dev`（默认监听 `http://127.0.0.1:3840`），或前端热更新开发 `bun run dev` + `bun run dev:web`（`5173`）；Windows 亦可使用 `.\scripts\start-windows.ps1` 或使用 `bun run build:exe` 生成 `dist/Videcy.exe`。
- **验证命令**：
  ```bash
  bun run typecheck
  bun test
  bun run build
  DOMINO_PATH=/usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@mixmark-io/domino bun run scripts/workbench-verify.ts
  ```
- **已知限制**：
  1. 当前沙箱禁止本地网络连接与监听。Domino 验证覆盖离线交互，未实测浏览器像素布局、麦克风、扬声器、真实外网和 Windows WebView2。
  2. `acp-backend.ts` 与 `mcp-client.ts` 的非 Linux `ps` 后代清理回退分支未在 macOS/Windows 实测；Bun 1.5.0 在受限 Linux 下对子进程 `stdin.flush()` 报 `EPERM`，当前使用 `_getFd()` + POSIX `writeSync` 绕过。
