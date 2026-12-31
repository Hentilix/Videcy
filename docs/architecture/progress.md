# Videcy Architecture Governance Progress

## Environment & Baseline

- **Repository**: `/home/henti/projects/Videcy` (`Hentilix/Videcy`)
- **Source Branch / Base SHA**: `main` @ `46ad6e8d61bbeb7f988cc36298b28ddc00ece8e4` (`46ad6e8`)
- **Source Working Tree**: Clean at start
- **Isolated Worktree**: `/home/henti/projects/Videcy-arch-gov-20261231`
- **Governance Branch**: `chore/arch-governance-20261231`
- **Toolchain**: Bun `1.5.0`, Go `1.27.5 linux/amd64`, `@mixmark-io/domino@2.3.0` (isolated in `/tmp/videcy-arch-gov-dom-20261231`)

### Baseline CI Matrix (`46ad6e8`)

| Check | Status | Notes |
| --- | --- | --- |
| `bun run typecheck` | PASS | 0 TypeScript errors |
| `bun test` | 781 pass / 2 fail (env path quirk) | 783 tests / 64 files. The 2 failures in `tests/lead-board.test.ts` (`short secrets...`, `numeric secrets...`) occur solely because `fixture()` uses `process.cwd()`, and the worktree directory name `Videcy-arch-gov-20261231` contains digits `"1"` and `"2"` which collide with the tests' single-digit secrets `"1"` and `"2"` during `sessionDirectory(cwd)` secret scanning. Logged as `GOV-07`. |
| `bun run build` | PASS | 12 JS chunks, `index` 169.76 kB + `vendor-react` 223.08 kB (< 500,000 B budget) |
| `bun run scripts/workbench-verify.ts` | PASS | All Domino UI + SSE verification scenarios passed |
| `desktop`: `go test -race ./...` + `go vet ./...` + `GOOS=windows go vet ./...` | PASS | `ok github.com/Hentilix/videcy/desktop` |
| `bun run package:windows` + archive SHA256 verify | PASS | `jsChunks: 12`, `entryBytes: 392840` (< 500,000 B), `videcy-win-x64.zip` & `SHA256SUMS.txt` verified, no `node_modules` |

---

## Completed Batches

### Batch 1 (`23cefd2`) — Built-in Plugin Manifest Authority & Exact-Set Release Checks (`GOV-01`, `GOV-03`)
- **Authoritative location**: `src/core/plugin-host.ts` (`BUILTIN_PLUGIN_FILES`, `isBuiltinPluginFile`), exposed to plugins via `PluginHostService` (`core:plugin-host`).
- **Removed duplication**: Deleted hardcoded `PROTECTED_BUILTIN_FILES` from `plugins/plugin-forge.ts`; unified `GET /api/plugins` and `PUT`/`DELETE /api/plugins/file/:filename` on `isBuiltinPluginFile`; upgraded `scripts/package-windows.ts:checkContents` from count-only to exact set equality against `BUILTIN_PLUGIN_FILES` (rejecting equal-count swaps, missing, extra, non-`.ts`, and nested paths).
- **Docs synced**: `README.md` and `desktop/README.md` updated to 23 built-in plugins (`remote-hosts.ts` added), 29 `/api/health` `pluginsCount` (6 `core:*` + 23 files), and 29 settings pages (主导航 14 含远程主机).
- **Independent review**: Read-only `research` subagent reviewed full diff; both P2 notes (`startsWith("plugins/")` in `checkContents` and backslash normalization in `isBuiltinPluginFile`) addressed and re-verified.
- **Verified**: `tests/package-windows.test.ts`, `tests/plugins-settings.test.ts`, `tests/plugin-forge.test.ts`, `tests/core-boundaries.test.ts` (16/16 pass) + `bun run typecheck` (0 errors).

### Batch 2 (`21859b2`) — Settings Namespace Authority & Fallback Isolation (`GOV-02`)
- **Authoritative location**: `SETTINGS_DEFAULTS` in `src/core/settings-schema.ts`.
- **Removed duplication & mutation hazard**: Replaced 23-item hardcoded namespace list in `src/server/app.ts` (`PUT /api/settings/:section`) with `Object.hasOwn(SETTINGS_DEFAULTS, section)`; cloned fallback defaults via `structuredClone` in `SettingsManager` (`getModels`, `getPersonalAgent`, `getChannels`, `getImageGen`, `getSkills`, `getMemory`); removed duplicate `memory` secret scan in `updateNamespace`.
- **Independent review**: Read-only `research` subagent reviewed full diff; P2 test-ordering finding (exercising the missing-row fallback path before `PUT` persists rows) fixed and re-verified.
- **Verified**: `tests/settings-schema.test.ts`, `tests/settings.test.ts`, `tests/settings-phase4-schema.test.ts`, `tests/data-backup.test.ts`, `tests/core-boundaries.test.ts` (89/89 pass) + `bun run typecheck` (0 errors).

### Batch 3 (pending commit) — Unified `PluginHost` Isolated Verification Lifecycle (`GOV-08`)
- **Authoritative location**: `PluginHost.runIsolatedVerification` in `src/core/plugin-host.ts`.
- **Bug fixed & duplication removed**: Eliminated ~65 lines of duplicated sandbox verification/disposal code between `verifyPluginSource` and `verifyDirectoryPlugin`, fixing missing self-dependency rejection, live transitive cycle detection, `missingDependencies` reporting, and metadata validation in `verifyDirectoryPlugin`.
