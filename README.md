# Videcy

> **Personal Agentic Development Environment (ADE)** — DeepSeek Harness Microkernel × Alma Workbench Experience.
>
> 一个以「万物皆插件」微核架构与本地会话主权为核心的个人 AI 开发工作台：统一编排多订阅 CLI / ACP / API 模型后端，原生支持跨会话全文检索、工作区侧边栏、工具总线、MCP 客户端与 Agent 自扩展插件工坊（Plugin Forge）。

---

## 设计理念（Philosophy）

- **DeepSeek Harness 微核架构（Everything is a Plugin）**：微核（`VidecyKernel`）仅提供最小、强隔离的原语——`registerBackend`、`registerTool`、`registerRoute`、`registerCommand`、`registerWidget`、`registerPreset`、`onBeforeRun`/`onAfterRun` 钩子与 `provideService`/`getService` 服务注册；连内置订阅后端也是以标准插件（`core:backends`）挂载。
- **Alma 风格 ADE 工作台体验**：聚焦本地开发者的日常高频闭环——多会话并发与 FIFO 队列、工作区 4 标签页 Artifact 侧边栏（Files / Changes / Terminal / Live Preview）、`@file` 上下文补全注入、桌面级命令面板（`Ctrl/Cmd+K`、`Ctrl/Cmd+Shift+F`）与上下文/用量检查器。
- **极致轻量与零运行时冗余**：除 `react` 与 `react-dom` 外，服务端与微核 **零新增第三方 npm 运行时依赖**，全部基于 Bun 内置能力（`bun:sqlite`、`Bun.serve`、`Bun.spawn`）构建；会话历史、分支血缘、轨迹（思考/工具调用/用量）与插件配置均以本地 SQLite WAL 持久化，完全归属于用户。

---

## 架构总览（Architecture）

```mermaid
flowchart TB
  subgraph Clients["客户端层"]
    WebUI["Web Workbench (React 19 + Vite 6)<br/>Chat · Artifact 4-Tab · Inspector · CommandPalette · Plugin Studio"]
    Desktop["Windows Desktop Shell (desktop/)<br/>纯 Go (CGO_ENABLED=0) egoist/mygo + Edge WebView2 + 系统托盘"]
  end

  subgraph Server["本地守护进程 (Bun + TypeScript · src/server/)"]
    HTTP["HTTP / SSE Router (src/server/app.ts)<br/>/api/sessions · /api/sessions/search · /api/plugins · /api/tools · /api/ext/*"]
  end

  subgraph Core["微核与运行时 (src/core/)"]
    Kernel["VidecyKernel<br/>Backends · Tools · Routes · Commands · Widgets · Presets · Hooks · Services"]
    Host["PluginHost<br/>文件监听 · 依赖拓扑 · 原子热重载/回滚 · 隔离干跑 Verify"]
    Store["SessionStore (bun:sqlite WAL)<br/>sessions · branches · messages · kv_settings · 参数化全文检索"]
    Runs["RunManager<br/>多会话并发 · 显式取消 · FIFO 队列 · SSE 重连续订"]
  end

  subgraph Ecosystem["内置后端与本地插件 (src/backends/ & plugins/)"]
    Backends["core:backends<br/>local:harness · cli:codex · cli:agy<br/>api:deepseek · api:openai · acp:agy/dsh/codex"]
    Plugins["plugins/*.ts<br/>workspace-artifacts · workspace-tools · workspace-runner<br/>mcp-client · plugin-forge · scheduler · local-skills · smart-router · multi-opinion"]
  end

  Desktop -->|管理子进程 + WebView2| HTTP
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
- **4 标签页 Artifact 侧边栏（`Ctrl/Cmd+Shift+E`）**：
  - **Files**：工作区文件树浏览与只读预览；输入框支持 `@file` 自动补全与安全体积上限的文件上下文注入。
  - **Changes**：实时查看工作区 Git 变更与 Diff。
  - **Terminal**：基于 `plugins/workspace-runner.ts` 的受控工作区命令 SSE 实时输出流、并发上限保护、超时控制与进程树停止。
  - **Preview**：自动捕获本地开发服务器 URL 并在白名单校验后的沙箱 `iframe` 中实时预览。
- **上下文与用量检查器（`Ctrl/Cmd+Shift+I`）**：查看当前会话上下文窗口占比、按后端聚合的 Token/费用/耗时统计与插件插槽（`sidebar` / `header` / `inspector` / `composer`）。

### 3. 多协议后端、工具总线与自扩展生态
- **多协议订阅后端**：内置 `local:harness`（本地诊断）、官方 CLI（`cli:codex`、`cli:agy`）、官方 ACP stdio JSON-RPC 2.0（`acp:agy`、`acp:dsh`、`acp:codex`）以及 OpenAI 兼容 API（`api:deepseek`、`api:openai`，支持多轮 Tool-Use Loop）。
- **微核工具总线与本地 MCP**：通过 `ctx.registerTool` 统一注册工具并自动暴露给 API Tool-Use Loop；内置 `plugins/workspace-tools.ts`（`workspace_list_files`、`workspace_read_file`、`workspace_search_text`、`workspace_git_diff` 及可选 `workspace_write_file`）与纯插件实现的本地 Stdio MCP 客户端（`plugins/mcp-client.ts`）。
- **可编程编排与自动化**：本地 Skills 注入（`plugins/local-skills.ts`）、可编程模型路由（`plugins/smart-router.ts`）、多订阅并发对比与多角色工作流（`plugins/multi-opinion.ts`：`/compare`、`/council`、`/workflows`）、定时任务调度（`plugins/scheduler.ts`：`/schedule`）。
- **Self-Extending Plugin Forge（`plugins/plugin-forge.ts`）**：让 Agent 在对话中安全查看、沙箱干跑验证、安装与原子热重载/回滚自定义插件。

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

- **运行环境（Windows）**：`PATH` 中存在 `bun`、系统已装 Microsoft Edge WebView2 Runtime（Windows 10/11 默认预装），且已在仓库根目录执行过 `bun run build`。
- **构建环境**：Go `1.27.3+`。

```bash
# 1. 运行桌面壳单元测试与静态检查
cd desktop
go test -v ./...
go vet ./...

# 2. 交叉编译 Windows x64 无控制台窗口可执行文件
CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -ldflags="-s -w -H=windowsgui" -o videcy-desktop.exe .
```

将生成的 `videcy-desktop.exe` 置于仓库根目录或 `desktop/`（或通过 `-cwd <path>` 指定仓库路径）即可直接双击或运行：

```powershell
.\videcy-desktop.exe
```

更多细节参见 [desktop/README.md](desktop/README.md)。

---

## 插件开发与 Self-Extending Plugin Forge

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
- **Plugin Studio** 内置 **Verify** 按钮，调用 `POST /api/plugins/verify` 在隔离微核中试跑源码与未保存配置，返回能力清单（`commands` / `presets` / `widgets` / `backends` / `routes` / `tools`）与缺失依赖，绝不污染运行中的主微核或磁盘文件。
- 保存时由 `PluginHost` 执行原子热重载，若加载失败自动回滚到上一可用版本。

### Self-Extending Plugin Forge（`plugins/plugin-forge.ts`）
内置 `user:plugin-forge` 插件向 Agent 与用户提供安全的自我扩展闭环：
- **Agent 工具集**：`plugin_forge_list`、`plugin_forge_read`、`plugin_forge_verify`、`plugin_forge_install`。
- **斜杠命令**：`/forge` 查看当前用户插件与工坊状态。
- **安全边界**：强制小写白名单文件名（`/^[a-z0-9][a-z0-9-_]{0,60}\.ts$/`）、符号链接逃逸校验、安装前强制隔离干跑验证、覆盖失败自动回滚，并默认保护全部 13 个内置插件文件不被覆写（`PROTECTED_BUILTIN_FILES`）。

---

## 验证与质量基线（Verification）

仓库内置完整的离线类型检查、单元/集成测试、生产构建与无头 Domino 端到端工作台回归套件：

```bash
bun run typecheck
bun test
bun run build
DOMINO_PATH=/usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@mixmark-io/domino bun run scripts/workbench-verify.ts
```

R16（`00fdefa`）加入跨会话全文检索，R17（`df682b4`）新增 Plugin Studio 能力全景、插件模板与会话 JSON 迁移。

当前实测基线（2026-12-29，R17-Evaluator-2 #95）：
- `bun run typecheck`：PASS（0 错误）
- `bun test`：**280 pass / 0 fail / 12,898 assertions**（17 个测试文件）
- `bun run build`：PASS（36 modules）
- `scripts/workbench-verify.ts`：**72/72 PASS**
- 在 `desktop/` 运行 `CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build`：PASS（基于 pure-Go `egoist/mygo` 的 Windows `.exe`）

---

## License

本项目基于 [MIT License](LICENSE) 开源。
