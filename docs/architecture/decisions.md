# Architecture Decision Records (ADRs)

## ADR-001: `BUILTIN_PLUGIN_FILES` in `src/core/plugin-host.ts` as Sole Built-in Plugin Authority

- **Date**: 2026-12-31
- **Status**: Accepted (Batch 1)
- **Context**: Built-in plugin filenames were maintained in two separate hardcoded sets (`BUILTIN_PLUGIN_FILES` in `src/core/plugin-host.ts` and `PROTECTED_BUILTIN_FILES` in `plugins/plugin-forge.ts`), while `scripts/package-windows.ts` only checked plugin file count (`length !== BUILTIN_PLUGIN_FILES.size`) rather than exact set equality, and `src/server/app.ts` checked `protected` status without case normalization on `GET /api/plugins`.
- **Decision**:
  1. Keep `BUILTIN_PLUGIN_FILES` in `src/core/plugin-host.ts` as the single authoritative set of built-in top-level plugin filenames, paired with an exported `isBuiltinPluginFile(filename: string)` helper that normalizes `basename(filename.trim()).toLowerCase()`.
  2. Expose `builtinPluginFiles` and `isBuiltinPluginFile` on `PluginHostService` via `core:plugin-host` so `plugins/plugin-forge.ts` remains free of runtime relative imports (preserving standalone/relocatable loading when copied to a temp `pluginsDir`) while deleting `PROTECTED_BUILTIN_FILES`.
  3. Have `src/server/app.ts` use `isBuiltinPluginFile` for both `GET /api/plugins` `protected` projection and `PUT`/`DELETE /api/plugins/file/:filename` enforcement.
  4. Export `checkContents` from `scripts/package-windows.ts` and verify exact set equality against `BUILTIN_PLUGIN_FILES` (failing on missing, extra, or equal-count substituted plugins), backed by unit tests in `tests/package-windows.test.ts`.
- **Consequences**: Adding or removing a built-in plugin now requires updating only `BUILTIN_PLUGIN_FILES` (enforced against disk by `tests/plugins-settings.test.ts` and against release artifacts by `scripts/package-windows.ts`). Core boundary rules (`src/core` never runtime-imports `plugins` or `src/web`) remain intact.

## ADR-002: Unified Isolated Verification Lifecycle in `PluginHost`

- **Date**: 2026-12-31
- **Status**: Proposed (Batch 3)
- **Context**: `PluginHost.verifyPluginSource` and `PluginHost.verifyDirectoryPlugin` duplicated ~45 lines of sandbox verification, capability extraction, and `PluginScope`/`tempKernel` cleanup, and `verifyDirectoryPlugin` drifted by omitting self-dependency rejection, transitive cycle detection against live plugins, `missingDependencies` reporting, and metadata validation.
- **Decision**: Extract a single private `runIsolatedVerification` method inside `PluginHost` used by both `verifyPluginSource` and `verifyDirectoryPlugin`, ensuring identical dependency validation, cycle detection, capability reporting, and LIFO disposal guarantees.
- **Consequences**: Single authoritative dry-run verification lifecycle in `src/core/plugin-host.ts`; both single-file and directory plugins get identical safety guarantees.
