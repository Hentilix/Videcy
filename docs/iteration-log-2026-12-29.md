# Videcy 自主迭代日志（2026-12-29 夜间运行）

- **项目路径**：`/home/henti/projects/Videcy`
- **运行窗口**：2026-12-29 00:44 – 05:21 (UTC+8)
- **编排模式**：`multi-model-dev`（Alma Lead 单层星型调度，52 个子线程，每轮均经「规划契约 → 开发实施 → 独立隔离对抗盲审 → 返工复验 → 独立隔离红线审计」）
- **最终基线**：
  - `bun run typecheck`：PASS（0 错误）
  - `bun test`：**217 pass / 0 fail / 12,175 assertions**（10 个测试文件，初始基线为 12 pass / 105 assertions）
  - `bun run build`：PASS（35 modules，零新增 npm 依赖）
  - `scripts/workbench-smoke.ts`：PASS（原文件零改动）
  - `scripts/workbench-verify.ts`：**66/66 组 PASS**（离线 React + Domino + 内存 SQLite 端到端交互与故障注入）
- **最终额度**：Codex 周额度 `18.0%` used（剩余 `82.0%`，远高于 30% 下限 / 35% 警戒线）；Antigravity CLI (`antigravity-acp`) 7 日累计消耗见 Alma usage 统计（官方 CLI 无周剩余百分比接口）。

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

- **最新实测基线（R17-Evaluator-2 #95）**：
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

## 后续接手指引
- **启动服务**：`bun run build && bun run dev`（默认监听 `http://127.0.0.1:3840`），或前端热更新开发 `bun run dev` + `bun run dev:web`（`5173`）；Windows 亦可使用 `.\scripts\start-windows.ps1` 或交叉编译 `desktop/` 生成 `videcy-desktop.exe`。
- **验证命令**：
  ```bash
  bun run typecheck
  bun test
  bun run build
  DOMINO_PATH=/usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@mixmark-io/domino bun run scripts/workbench-verify.ts
  ```
- **已知限制**：
  1. 沙箱限制 `EPERM` 阻止了本机无头 Chromium 与 Alma Preview 连接，所有 72 组交互与窄屏 CSS 规则已在 Domino + PostCSS 离线实测，真实浏览器像素级渲染待宿主机打开 `http://127.0.0.1:3840` 目检一次。
  2. `acp-backend.ts` 与 `mcp-client.ts` 的非 Linux `ps` 后代清理回退分支未在 macOS/Windows 实测；Bun 1.5.0 在受限 Linux 下对子进程 `stdin.flush()` 报 `EPERM`，当前使用 `_getFd()` + POSIX `writeSync` 绕过。
