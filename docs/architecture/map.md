# Videcy Architecture Map

> Last updated: 2026-12-31 · Base SHA: `46ad6e8` (`main`) · Governance branch: `chore/arch-governance-20261231`
>
> Incremental map of Videcy's runtime boundaries, authoritative write points, derived projections, failure paths, and verification entrypoints.

## Module Dependency Overview

```mermaid
flowchart LR
  Web["src/web/* (React 19 + Vite 6)"]
  Desktop["desktop/* (Pure Go + WebView2)"]
  Server["src/server/app.ts & index.ts"]
  Core["src/core/* (Kernel, Host, Store, Settings, RunManager)"]
  Backends["src/backends/* (CLI, ACP, OpenAI, Anthropic, SSH, Local)"]
  Plugins["plugins/*.ts (23 Built-in Plugins)"]
  Scripts["scripts/package-windows.ts & verify"]

  Web -->|"HTTP / SSE"| Server
  Web -.->|"pure helpers + types only"| Core
  Desktop -->|"spawn + stdin master key + /api/health + SSE"| Server
  Server --> Core
  Server --> Backends
  Core -->|"dynamic import via PluginHost"| Plugins
  Plugins -->|"runtime core helpers + types"| Core
  Backends --> Core
  Scripts -->|"BUILTIN_PLUGIN_FILES"| Core
```

- **Enforced boundary (`tests/core-boundaries.test.ts`)**: `src/core/**/*.ts` MUST NOT runtime-import `src/web` or `plugins`.
- **Browser-safe core subset**: `src/core/types.ts` (types), `src/core/settings-schema.ts`, `src/core/theme-registry.ts`, `src/core/keybinding-registry.ts`, `src/core/context.ts` (pure helpers like `validateRemoteCwd`, `contextHistory`, `parseCompactArgs`) are imported by `src/web/*`. Node/Bun-only modules (`store.ts`, `process.ts`, `plugin-host.ts`, `secret-crypto.ts`, `network.ts`, `data-transfer.ts`) stay server-only.
- **No runtime cycles**: `VidecyKernel` (`src/core/kernel.ts`) decouples `src/core` from `plugins/` via dynamic plugin mounting (`PluginHost`) and named services (`provideService` / `getService`).

---

## Core Business Chains

### 1. Sessions, Branching & Execution

| Aspect | Verified Details |
| --- | --- |
| **Entrypoints** | `src/web/App.tsx`, `src/web/Composer.tsx` → `src/server/app.ts` (`/api/sessions*`, `/api/events`) → `src/core/run-manager.ts`, `src/core/context.ts`, `src/core/store.ts` → `src/backends/*` |
| **Public Contracts** | `POST/GET/PATCH/DELETE /api/sessions`, `POST /api/sessions/:id/{run,cancel,compact,branch,side-chat}`, `GET /api/sessions/:id/stream`, `DELETE /api/sessions/:id/queue/:itemId`, `GET /api/events` (SSE) |
| **Authoritative Writes** | `SessionStore` (`src/core/store.ts`, SQLite WAL: `sessions`, `messages`, `kv_settings`, `memories`, `hooks`, `board_cards`, `projects`, `remote_hosts`). `RunManager` (`src/core/run-manager.ts`) owns in-memory active runs, per-session FIFO queues, abort controllers, and SSE subscribers. |
| **Derived Copies & Invalidation** | Web UI `sessions`, `messages`, `runsBySession`, `streamingText/Thinking/Tools`, draft text/attachments in `App.tsx`; invalidated on session switch, SSE `run:start`/`run:end`/`queue:updated`, and `sessionsReqIdRef` monotonic guards. |
| **Failure Paths** | 409 conflict when session is running (unless `enqueue: true` or `steer: true` or `keepWorking: false` single-field PATCH); 413 >12 MiB run payload; `AbortSignal` propagation to backend + tool calls; per-subscriber stream redactor (`createDeltaRedactor`) buffers split secrets across replay/live boundaries. |
| **Representative Tests** | `tests/server.test.ts`, `tests/auto-compact-failover.test.ts`, `tests/turn-limits.test.ts`, `tests/openai-tool-loop.test.ts`, `tests/acp-backend.test.ts`, `scripts/workbench-verify.ts` |

### 2. Microkernel & Plugin Lifecycle

| Aspect | Verified Details |
| --- | --- |
| **Entrypoints** | `src/core/kernel.ts` (`VidecyKernel`, `PluginScope`), `src/core/plugin-host.ts` (`PluginHost`, `BUILTIN_PLUGIN_FILES`), `src/core/types.ts`, `src/backends/builtin-plugin.ts`, `plugins/*.ts`, `src/web/PluginStudio.tsx` |
| **Core Plugins (6)** | `core:backends` (`src/backends/builtin-plugin.ts`), `core:memory`, `core:settings`, `core:plugin-host`, `core:runtime`, `core:lead` (`src/server/app.ts`) |
| **Built-in Plugin Files (23)** | `plugins/*.ts` — authoritative list is `BUILTIN_PLUGIN_FILES` in `src/core/plugin-host.ts`. `/api/health` `pluginsCount` = 6 core + 23 file plugins = 29 (when all enabled). |
| **Authoritative Writes** | `VidecyKernel` stages registrations in `RegistrationStage` and commits atomically on `setup()` resolution; `PluginHost` serializes lifecycle ops via `enqueueOp`, persists `plugins:disabled` & `plugins:configs` in `SessionStore`. |
| **Failure & Rollback** | Failed `setup()` disposes `PluginScope` in LIFO order without exposing partial registrations; hot-reload failure restores previous plugin version; dry-run `POST /api/plugins/verify` executes in an isolated `VidecyKernel`. |
| **Representative Tests** | `tests/kernel.test.ts`, `tests/plugin-host.test.ts`, `tests/plugins-settings.test.ts`, `tests/plugin-forge.test.ts` |

### 3. Local & Remote Workspaces

| Aspect | Verified Details |
| --- | --- |
| **Entrypoints** | `src/web/App.tsx`, `src/web/ArtifactPanel.tsx`, `src/web/Composer.tsx`, `src/web/Sidebar.tsx`, `src/web/CommandPalette.tsx` → `src/server/app.ts` → `plugins/workspace-{artifacts,runner,tools,widget}.ts`, `plugins/remote-hosts.ts`, `src/backends/remote-ssh.ts` |
| **Authoritative Writes** | Session workspace binding (`cwd`, `remoteHostId`, `remoteCwd`) persisted in `SessionStore`; remote host records in `remote_hosts` table; local/remote terminal runs tracked in `workspace-runner.ts` / `remote-hosts.ts`. |
| **Isolation & Locking** | Server independently blocks local `workspace-artifacts`/`workspace-runner` routes on remote sessions (`app.ts:2422`), validates `remoteHostId`/`remoteCwd` (`remoteBinding`), and rejects mismatched `ssh:<hostId>:*` backends (`mismatchedHost`). UI separates `terminalStartLocked` (`localSubmitting \|\| remoteSubmitting \|\| changingRemoteCwd`) from `remoteCwdLocked` (`sessionLocked \|\| terminalStartLocked \|\| remoteTerminalBusy`). |
| **Stale-Response Guards** | `workspaceEpoch`, `treeReqId`, `fileReqId`, `changesReqId`, `termListReqId`, `searchReqId`, `mentionLoadReqRef`, `cwdCheck` AbortController. |
| **Representative Tests** | `tests/remote-hosts.test.ts`, `tests/remote-hosts-runner-agent.test.ts`, `tests/workspace-artifacts.test.ts`, `tests/workspace-runner.test.ts`, `tests/projects-worktree.test.ts`, `scripts/workbench-verify.ts` |

### 4. Settings & Data Transfer

| Aspect | Verified Details |
| --- | --- |
| **Entrypoints** | `src/core/settings-schema.ts` (`SETTINGS_DEFAULTS`, validators, `SETTINGS_ITEM_REGISTRY`), `src/core/settings.ts` (`SettingsManager`), `src/core/secret-crypto.ts`, `src/core/data-transfer.ts`, `src/core/theme-registry.ts`, `src/core/keybinding-registry.ts`, `src/web/settings/*` |
| **Authoritative Writes** | `SettingsManager` writes `settings:<namespace>`, `settings:providers`, `settings:acpProviders`, `settings:prompts`, `settings:secrets`, `settings:customThemes`, `settings:schema_version` to `SessionStore` (`kv_settings`). |
| **Encryption & Redaction** | AES-256-GCM per-field encryption via `SecretCrypto`; DPAPI on Windows desktop shell, `0600` `master.key` on CLI/Linux. `isFixedSetting` exempts closed enum values from false-positive secret blocking. |
| **Data Transfer** | `exportBackup` / `importBackup` / `syncBackup` / `diagnostics` in `src/core/data-transfer.ts`; `localOnly` namespaces excluded from sync; 20 MiB backup limit; prototype-pollution & path-traversal scan. |
| **Representative Tests** | `tests/settings.test.ts`, `tests/settings-schema.test.ts`, `tests/settings-phase4-schema.test.ts`, `tests/data-backup.test.ts`, `tests/secret-crypto.test.ts` |

### 5. Desktop Shell & Release Packaging

| Aspect | Verified Details |
| --- | --- |
| **Entrypoints** | `desktop/*.go` (pure Go `CGO_ENABLED=0`), `src/server/index.ts`, `scripts/package-windows.ts`, `scripts/start-windows.ps1`, `vite.config.ts`, `.github/workflows/ci.yml` |
| **Lifecycle** | Desktop launcher probes WebView2, resolves `cwd` (`src/server/index.ts`), passes 32-byte DPAPI master key via private stdin, polls `/api/health` with `VIDECY_INSTANCE_TOKEN`, subscribes to SSE for keep-awake, sends stdin EOF on exit. |
| **Packaging & Budgets** | `package-windows.ts` builds `dist/web/` + `dist/Videcy.exe` (PE32+ x64 GUI), validates chunk budgets (`<500,000` bytes per JS chunk and entry total), checks built-in plugins against `BUILTIN_PLUGIN_FILES`, writes deterministic sorted ZIP + `SHA256SUMS.txt` with atomic swap & rollback. |
| **Representative Tests** | `desktop/*_test.go`, `tests/package-windows.test.ts`, CI workflow `.github/workflows/ci.yml` |

---

## Cross-Cutting Subsystems

- **Orchestration & Scheduler**: `src/core/orchestration.ts`, `plugins/lead-mode.ts`, `plugins/scheduler.ts`, `plugins/personal-agent.ts`, `plugins/channel-bridge.ts` (`tests/lead-board.test.ts`, `tests/scheduler.test.ts`, `tests/personal-agent-guard.test.ts`, `tests/channel-bridge.test.ts`).
- **Memory & Hooks**: `plugins/memory.ts`, `plugins/memory-maintenance.ts`, `src/core/hooks.ts` (`tests/memory-hooks-phase2.test.ts`, `tests/phase6-a-ux-skills-people.test.ts`).
- **MCP & Web Tools**: `plugins/mcp-client.ts`, `plugins/web-tools.ts`, `src/core/web-guard.ts`, `src/core/network.ts` (`tests/mcp-client.test.ts`, `tests/web-tools.test.ts`, `tests/network-config.test.ts`, `tests/proxy-tunnel.test.ts`).
- **Redaction & Process Safety**: `src/core/redaction.ts`, `src/core/process.ts` (`terminateProcessTree`, `writeStdinFrame`, `isPathInside`, `resolveShellCommand`).
- **UI Infrastructure**: `src/web/i18n.ts`, `src/web/keybindings.ts`, `src/web/LazyPanel.tsx`, `src/web/styles.css`, `scripts/workbench-verify.ts` (Domino DOM harness).

---

# Videcy 增量架构地图

> 基线分支：`chore/settings-ux-font-gov-20270101`（基线 `30f0775`，覆盖 Batch 1–3）。全部行号与路径均以当前仓库代码实证为准。

## 1. 五条核心业务链路索引

| 链路 | UI / 入口 | HTTP / 协议编排 | 内核 / 领域逻辑 | 持久化 / 外部运行时 | 关键回归测试 |
| --- | --- | --- | --- | --- | --- |
| **1. 会话、分支与执行** | `src/web/Composer.tsx:171,405-410,503`<br>`src/web/App.tsx:1623,1996-2005,2100` | `src/server/app.ts:1947-1958,1964,1999-2037,2343-2351` | `src/core/run-manager.ts:321,372,427,511,534,659,744`<br>`src/core/context.ts:598`<br>`src/core/kernel.ts:881,944`<br>`src/backends/builtin-plugin.ts:44-53,72,99` | `src/core/store.ts:1279-1304,1515`（SQLite 事务分叉、前缀复制、切后端清 model） | `tests/branch-tree.test.ts:36,46,329,349`<br>`tests/context.test.ts:16`<br>`tests/server.test.ts:1797` |
| **2. 微核与插件生命周期** | `src/web/PluginStudio.tsx:232,261,295,325,389` | `src/server/app.ts:2381,2408,2429,2453` | `src/core/plugin-host.ts:17,268,464,687,690,975-1006`<br>`src/core/kernel.ts:182-205,255,497-583,615-638`<br>`src/core/types.ts:858-867` | `plugins/*.ts`（23 个受保护内置插件，如 `workspace-tools.ts:237`、`workspace-widget.ts:14`） | `tests/kernel.test.ts:345,387,423,489,537,561,609`<br>`tests/plugin-host.test.ts:18`<br>`tests/plugins-settings.test.ts:56-63` |
| **3. 本机与远程工作区** | `src/web/App.tsx:200-208,921`<br>`src/web/ArtifactPanel.tsx:426-435,722`<br>`src/web/CommandPalette.tsx:148` | `src/server/app.ts:2641`（隔离本机插件对远程会话访问） | `plugins/workspace-artifacts.ts:510,588-589`<br>`plugins/workspace-runner.ts:658,740,849,880`<br>`plugins/remote-hosts.ts:565,1061`<br>`src/backends/remote-ssh.ts:247,281-283` | `src/core/store.ts:815-840,1461` + 本机 Git / PTY / 系统原生 `ssh` | `tests/remote-hosts.test.ts:44,308,390`<br>`tests/remote-hosts-runner-agent.test.ts:123,141,282` |
| **4. 设置中心与数据迁移** | `src/web/settings/controls.tsx:50`<br>`src/web/settings/SettingsShell.tsx:425`<br>`src/web/App.tsx:1054-1060,3383` | `src/server/app.ts:1088-1093,1553-1567` | `src/core/settings.ts:524-537,835,992`<br>`src/core/settings-schema.ts:226-270`<br>`src/core/theme-registry.ts:15`<br>`src/core/keybinding-registry.ts:50-56`<br>`src/core/data-transfer.ts:244-258,379-420` | `src/core/store.ts:1747` + 脱敏导出 / 本地同步目录 / AES-256-GCM 密钥存储 | `tests/settings-schema.test.ts:36,61,116`<br>`tests/data-backup.test.ts:27,136,169` |
| **5. 桌面壳与 Windows 发布** | `desktop/main.go:101,156`<br>`desktop/daemon.go:160-219,261,290-302` | `src/server/index.ts:38,50,69,84` | `vite.config.ts:12-18`（`dist/web` + `vendor-react` 分包）<br>`scripts/package-windows.ts:80-110,208-226` | `dist/release/videcy-win-x64{,.zip,.zip.sha256}`<br>`.github/workflows/ci.yml:28-37` | `desktop/daemon_test.go:33,48`<br>`tests/package-windows.test.ts:9,40,48,66,119,152` |

## 2. 跨模块依赖与边界守卫

图例：实线箭头（`-->`）表示**运行时依赖**，虚线箭头（`-.->`）表示**仅类型引用**，带叉实线（`--x`）表示**受守卫禁止的运行时依赖**。

```mermaid
flowchart LR
  subgraph Desktop["桌面与发布层"]
    Go["desktop/*.go (Windows 壳与守护)"]
    Pkg["scripts/package-windows.ts"]
  end

  subgraph Web["前端层 (src/web)"]
    App["App / Composer / ArtifactPanel / PluginStudio"]
    SettingsUI["src/web/settings/* (29 分区)"]
  end

  subgraph Server["HTTP / SSE 组装层 (src/server)"]
    SrvIndex["src/server/index.ts"]
    SrvApp["src/server/app.ts"]
  end

  subgraph Core["微核与领域层 (src/core)"]
    Kernel["kernel.ts / plugin-host.ts"]
    Runtime["run-manager.ts / context.ts / store.ts"]
    Cfg["settings.ts / settings-schema.ts / data-transfer.ts"]
    Types["types.ts"]
  end

  subgraph Ext["扩展与后端实现"]
    Backends["src/backends/* (builtin-plugin, remote-ssh)"]
    Plugins["plugins/*.ts (23 受保护内置插件)"]
  end

  Go -->|"拉起 Bun + /health 探活"| SrvIndex
  Pkg -->|"复用 BUILTIN_PLUGIN_FILES"| Kernel
  App -->|"HTTP / SSE"| SrvApp
  SettingsUI -->|"复用 schema / registry"| Cfg
  SettingsUI -.->|"type import"| Types
  App -.->|"type import"| Types

  SrvIndex --> SrvApp
  SrvApp --> Kernel
  SrvApp --> Runtime
  SrvApp --> Cfg
  SrvApp -->|"组装核心插件"| Backends
  SrvApp -->|"挂载本地插件目录"| Plugins

  Kernel --> Runtime
  Runtime --> Cfg
  Backends --> Kernel
  Plugins -.->|"PluginContext / types"| Types
  Plugins -->|"经 ctx 注册路由/工具/挂件"| Kernel

  Core --x|"禁止运行时导入 (core-boundaries)"| Web
  Core --x|"禁止运行时导入 (core-boundaries)"| Plugins
```

### 边界守卫说明（`tests/core-boundaries.test.ts`）

- **强约束**：使用 `Bun.Transpiler({ loader: "ts" }).scanImports()` 扫描 `src/core/**/*.ts` 的全部运行时导入，按文件所在目录解析目标路径，禁止任何 `src/core` 文件在运行时导入 `src/web/` 或 `plugins/`。
- **已知边界**：该扫描只覆盖静态相对路径运行时导入，未覆盖路径别名、动态拼接路径或反向依赖（如 `src/web` → `src/server`）；`src/server/app.ts` 作为应用组装层允许直接引用 `src/backends/*` 与装配插件。
- **权威清单单点源**：受保护内置插件文件名集合以 `src/core/plugin-host.ts` 的 `BUILTIN_PLUGIN_FILES` 为唯一真相源，`tests/plugins-settings.test.ts` 校验源码目录与之精确一致，`scripts/package-windows.ts` 的 `checkContents` 校验发布清单与之精确一致。
