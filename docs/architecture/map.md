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
