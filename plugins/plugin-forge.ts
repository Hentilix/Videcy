import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import type {
  PluginHostService,
  ToolExecutionResult,
  VidecyPlugin,
} from "../src/core/types";

export interface PluginForgeConfig {
  enabled?: boolean;
  allowOverwriteBuiltin?: boolean;
  maxSourceBytes?: number;
  verifyTimeoutMs?: number;
}

const FORGE_FILENAME_RE = /^[a-z0-9][a-z0-9-_]{0,60}\.ts$/;
const READ_FILENAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,80}\.(ts|js|mts|mjs)$/;

const PROTECTED_BUILTIN_FILES = new Set([
  "agent-presets.ts",
  "lead-mode.ts",
  "local-skills.ts",
  "mcp-client.ts",
  "memory.ts",
  "multi-opinion.ts",
  "plugin-forge.ts",
  "scheduler.ts",
  "slash-commands.ts",
  "smart-router.ts",
  "system-prompt.ts",
  "web-tools.ts",
  "workspace-artifacts.ts",
  "workspace-runner.ts",
  "workspace-tools.ts",
  "workspace-widget.ts",
]);

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function isPathInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== "" && !rel.startsWith("..") && rel !== ".." && !isAbsolute(rel);
}

function jsonResult(payload: unknown, isError = false): ToolExecutionResult {
  return {
    output: JSON.stringify(payload, null, 2),
    isError,
  };
}

function validateForgeFilename(raw: unknown): { ok: true; filename: string } | { ok: false; error: string } {
  if (typeof raw !== "string" || !raw.length || raw.includes("\0")) {
    return { ok: false, error: "Invalid filename: must be a non-empty string" };
  }
  if (!FORGE_FILENAME_RE.test(raw)) {
    return {
      ok: false,
      error: `Invalid forge filename "${raw}". Must match ${FORGE_FILENAME_RE.source} (lowercase alphanumeric, '-', '_', ending in '.ts', no paths or '.d.ts').`,
    };
  }
  return { ok: true, filename: raw };
}

function validateReadFilename(raw: unknown): { ok: true; filename: string } | { ok: false; error: string } {
  if (typeof raw !== "string" || !raw.length || raw.includes("\0")) {
    return { ok: false, error: "Invalid filename: must be a non-empty string" };
  }
  if (
    raw.includes("/") ||
    raw.includes("\\") ||
    raw.includes("..") ||
    raw.startsWith(".") ||
    raw.startsWith("_") ||
    raw.endsWith(".d.ts") ||
    !READ_FILENAME_RE.test(raw)
  ) {
    return {
      ok: false,
      error: `Invalid plugin filename "${raw}". Only top-level .ts/.js/.mts/.mjs plugin files inside pluginsDir are allowed.`,
    };
  }
  return { ok: true, filename: raw };
}

async function assertSafeReadTarget(pluginsDir: string, filename: string): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const realRoot = await realpath(resolve(pluginsDir));
    const target = resolve(realRoot, filename);
    if (!isPathInside(realRoot, target)) {
      return { ok: false, error: `Path escapes pluginsDir: ${filename}` };
    }
    const lst = await lstat(target);
    if (lst.isSymbolicLink()) {
      return { ok: false, error: `Refusing to read symbolic link: ${filename}` };
    }
    if (!lst.isFile()) {
      return { ok: false, error: `Target is not a regular file: ${filename}` };
    }
    const realTarget = await realpath(target);
    if (!isPathInside(realRoot, realTarget)) {
      return { ok: false, error: `Resolved path escapes pluginsDir: ${filename}` };
    }
    return { ok: true };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") {
      return { ok: false, error: `Plugin file "${filename}" not found` };
    }
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function assertSafeWriteTarget(pluginsDir: string, filename: string): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const realRoot = await realpath(resolve(pluginsDir));
    const target = resolve(realRoot, filename);
    if (!isPathInside(realRoot, target)) {
      return { ok: false, error: `Path escapes pluginsDir: ${filename}` };
    }
    try {
      const lst = await lstat(target);
      if (lst.isSymbolicLink()) {
        return { ok: false, error: `Refusing to overwrite symbolic link: ${filename}` };
      }
      if (!lst.isFile()) {
        return { ok: false, error: `Refusing to overwrite non-regular file: ${filename}` };
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ENOENT") throw err;
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function sanitizeSlug(raw: string | undefined): string {
  const cleaned = (raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/\.ts$/, "")
    .replace(/[^a-z0-9-_]+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 48);
  return cleaned && /^[a-z0-9]/.test(cleaned) ? cleaned : "custom-tool";
}

function buildStarterTemplate(rawName?: string): string {
  const slug = sanitizeSlug(rawName);
  const toolName = slug.replace(/-/g, "_");
  return `import type { VidecyPlugin } from "../src/core/types";

const plugin: VidecyPlugin = {
  name: "user:${slug}",
  description: "Custom forged plugin (${slug}).",
  setup(ctx) {
    ctx.registerTool({
      name: "${toolName}",
      description: "Example tool registered by user:${slug}.",
      parameters: {
        type: "object",
        properties: {
          input: { type: "string", description: "Input text" },
        },
        required: ["input"],
      },
      execute(args) {
        return { output: \`[${slug}] \${String(args.input ?? "")}\` };
      },
    });
  },
};

export default plugin;
`;
}

function buildSdkGuide() {
  return {
    filenameRule: FORGE_FILENAME_RE.source,
    pluginNameRule: 'Use a unique non-empty name without the reserved "core:" prefix (recommended: "user:<slug>").',
    importsRule: 'Prefer `import type { VidecyPlugin } from "../src/core/types"` and Node built-ins; avoid non-existent external packages.',
    workflow: [
      "1. Inspect existing plugins with plugin_forge_list / plugin_forge_read.",
      "2. Draft TypeScript plugin exporting default VidecyPlugin with setup(ctx).",
      "3. Dry-run with plugin_forge_verify (zero side effects).",
      "4. Persist & hot-reload with plugin_forge_install (automatically verifies first and rolls back on reload error).",
    ],
    starterTemplate: buildStarterTemplate("custom-tool"),
  };
}

const pluginForgePlugin: VidecyPlugin = {
  name: "user:plugin-forge",
  description: "Self-Extending Plugin Forge: inspect, dry-run verify, and atomically hot-install local Videcy plugins.",
  setup(ctx) {
    const rawCfg = ctx.getConfig<PluginForgeConfig>();
    const enabled = rawCfg.enabled !== false;
    const allowOverwriteBuiltin = rawCfg.allowOverwriteBuiltin === true;
    const maxSourceBytes = clampInt(rawCfg.maxSourceBytes, 131_072, 1024, 524_288);
    const verifyTimeoutMs = clampInt(rawCfg.verifyTimeoutMs, 3000, 200, 15_000);

    const forgeConfig = {
      enabled,
      allowOverwriteBuiltin,
      maxSourceBytes,
      verifyTimeoutMs,
    };

    const getHost = (): PluginHostService | undefined =>
      ctx.kernel.getService<PluginHostService>("plugin-host");

    ctx.registerTool({
      name: "plugin_forge_list",
      description: "List local plugin files, mounted plugin statuses, live kernel capabilities, and optional VidecyPlugin SDK guide.",
      parameters: {
        type: "object",
        properties: {
          includeTemplate: {
            type: "boolean",
            description: "Include VidecyPlugin SDK guide and starter template (default true).",
          },
        },
      },
      async execute(args): Promise<ToolExecutionResult> {
        const host = getHost();
        if (!host) {
          return jsonResult({ ok: false, error: 'Required service "plugin-host" is unavailable' }, true);
        }
        const includeTemplate = args.includeTemplate !== false;
        const files = await host.listPluginFiles();
        const plugins = ctx.kernel.listPlugins();
        const statusByName = new Map(plugins.map((p) => [p.name, p.status]));

        const payload: Record<string, unknown> = {
          pluginsDir: host.pluginsDir,
          forgeConfig,
          protectedFiles: [...PROTECTED_BUILTIN_FILES].sort(),
          files: files
            .slice()
            .sort((a, b) => a.filename.localeCompare(b.filename))
            .map((f) => ({
              filename: f.filename,
              pluginName: f.pluginName ?? null,
              protected: PROTECTED_BUILTIN_FILES.has(f.filename),
              status: f.pluginName ? statusByName.get(f.pluginName) ?? "unknown" : "unloaded",
            })),
          plugins: plugins.map((p) => ({
            name: p.name,
            status: p.status,
            description: p.description,
            dependencies: p.dependencies,
            disposablesCount: p.disposablesCount,
            ...(p.error ? { error: p.error } : {}),
          })),
          capabilities: {
            tools: ctx.kernel.listTools().map((t) => t.name),
            commands: ctx.kernel.listCommands().map((c) => c.name),
            routes: ctx.kernel.listRoutes().map((r) => `${r.method} ${r.fullPath}`),
            widgets: ctx.kernel.listWidgets().map((w) => `${w.slot}:${w.id}`),
            presets: ctx.kernel.listPresets().map((p) => p.id),
          },
        };
        if (includeTemplate) {
          payload.sdkGuide = buildSdkGuide();
        }
        return jsonResult(payload, false);
      },
    });

    ctx.registerTool({
      name: "plugin_forge_read",
      description: "Read the source code of a local plugin file inside pluginsDir (read-only, path-traversal protected).",
      parameters: {
        type: "object",
        properties: {
          filename: {
            type: "string",
            description: "Plugin filename inside pluginsDir (e.g. slash-commands.ts).",
          },
        },
        required: ["filename"],
      },
      async execute(args): Promise<ToolExecutionResult> {
        const host = getHost();
        if (!host) {
          return jsonResult({ ok: false, error: 'Required service "plugin-host" is unavailable' }, true);
        }
        const check = validateReadFilename(args.filename);
        if (!check.ok) {
          return jsonResult({ ok: false, error: check.error }, true);
        }
        const safeTarget = await assertSafeReadTarget(host.pluginsDir, check.filename);
        if (!safeTarget.ok) {
          return jsonResult({ ok: false, error: safeTarget.error }, true);
        }
        const file = await host.readPluginSource(check.filename);
        return jsonResult({
          filename: file.filename,
          protected: PROTECTED_BUILTIN_FILES.has(file.filename),
          bytes: Buffer.byteLength(file.source, "utf8"),
          source: file.source,
        });
      },
    });

    ctx.registerTool({
      name: "plugin_forge_verify",
      description: "Dry-run verify a TypeScript plugin draft in an isolated sandbox without writing to pluginsDir.",
      parameters: {
        type: "object",
        properties: {
          filename: {
            type: "string",
            description: "Target plugin filename (must match ^[a-z0-9][a-z0-9-_]{0,60}\\.ts$).",
          },
          source: {
            type: "string",
            description: "Full TypeScript source code of the plugin.",
          },
          config: {
            type: "object",
            description: "Optional JSON object config passed to ctx.getConfig() during verification.",
          },
        },
        required: ["filename", "source"],
      },
      async execute(args): Promise<ToolExecutionResult> {
        const host = getHost();
        if (!host) {
          return jsonResult({ ok: false, error: 'Required service "plugin-host" is unavailable' }, true);
        }
        const check = validateForgeFilename(args.filename);
        if (!check.ok) {
          return jsonResult({ ok: false, error: check.error }, true);
        }
        if (typeof args.source !== "string" || !args.source.trim()) {
          return jsonResult({ ok: false, error: "Parameter `source` must be a non-empty string" }, true);
        }
        const bytes = Buffer.byteLength(args.source, "utf8");
        if (bytes > maxSourceBytes) {
          return jsonResult(
            { ok: false, error: `Plugin source exceeds maxSourceBytes (${bytes} > ${maxSourceBytes})` },
            true,
          );
        }
        try {
          const result = await host.verifyPluginSource(check.filename, args.source, {
            config: args.config,
            timeoutMs: verifyTimeoutMs,
          });
          return jsonResult(result, !result.ok);
        } catch (err) {
          return jsonResult({ ok: false, error: err instanceof Error ? err.message : String(err) }, true);
        }
      },
    });

    ctx.registerTool({
      name: "plugin_forge_install",
      description: "Verify a TypeScript plugin draft in an isolated sandbox, then atomically write and hot-reload it (with automatic rollback on reload failure).",
      parameters: {
        type: "object",
        properties: {
          filename: {
            type: "string",
            description: "Target plugin filename (must match ^[a-z0-9][a-z0-9-_]{0,60}\\.ts$).",
          },
          source: {
            type: "string",
            description: "Full TypeScript source code of the plugin.",
          },
        },
        required: ["filename", "source"],
      },
      async execute(args): Promise<ToolExecutionResult> {
        const host = getHost();
        if (!host) {
          return jsonResult({ ok: false, error: 'Required service "plugin-host" is unavailable' }, true);
        }
        // 1. Check enabled flag
        if (!enabled) {
          return jsonResult(
            { ok: false, stage: "guard", error: "Plugin Forge install is disabled by configuration" },
            true,
          );
        }
        // 2. Validate filename against strict whitelist
        const check = validateForgeFilename(args.filename);
        if (!check.ok) {
          return jsonResult({ ok: false, stage: "guard", error: check.error }, true);
        }
        const filename = check.filename;
        // 3. Protect built-in plugins unless explicitly unlocked
        if (PROTECTED_BUILTIN_FILES.has(filename) && !allowOverwriteBuiltin) {
          return jsonResult(
            {
              ok: false,
              stage: "guard",
              filename,
              error: `Refusing to overwrite protected built-in plugin "${filename}" (allowOverwriteBuiltin is false)`,
            },
            true,
          );
        }
        // 4. Validate source content and byte limit
        if (typeof args.source !== "string" || !args.source.trim()) {
          return jsonResult(
            { ok: false, stage: "guard", filename, error: "Parameter `source` must be a non-empty string" },
            true,
          );
        }
        const bytes = Buffer.byteLength(args.source, "utf8");
        if (bytes > maxSourceBytes) {
          return jsonResult(
            {
              ok: false,
              stage: "guard",
              filename,
              error: `Plugin source exceeds maxSourceBytes (${bytes} > ${maxSourceBytes})`,
            },
            true,
          );
        }
        // 5. Verify target path stays inside realpath(pluginsDir) and is not a symlink/directory
        const safeTarget = await assertSafeWriteTarget(host.pluginsDir, filename);
        if (!safeTarget.ok) {
          return jsonResult({ ok: false, stage: "guard", filename, error: safeTarget.error }, true);
        }
        // 6. Mandatory isolated sandbox dry-run before touching disk
        let verify;
        try {
          verify = await host.verifyPluginSource(filename, args.source, {
            timeoutMs: verifyTimeoutMs,
          });
        } catch (err) {
          return jsonResult(
            {
              ok: false,
              stage: "verify",
              filename,
              error: err instanceof Error ? err.message : String(err),
            },
            true,
          );
        }
        if (!verify.ok) {
          return jsonResult(
            {
              ok: false,
              stage: "verify",
              filename,
              error: verify.error,
              capabilities: verify.capabilities,
            },
            true,
          );
        }
        // 7. Atomic write & hot-reload with automatic rollback on error
        try {
          const saved = await host.saveAndReloadPlugin(filename, args.source, {
            rollbackOnError: true,
          });
          if (saved.status.status === "error" || saved.rolledBack) {
            return jsonResult(
              {
                ok: false,
                stage: "reload",
                filename,
                rolledBack: saved.rolledBack,
                error: saved.status.error,
                status: saved.status,
              },
              true,
            );
          }
          // 8. Success
          return jsonResult({
            ok: true,
            filename,
            pluginName: saved.status.name,
            status: saved.status.status,
            capabilities: verify.capabilities,
            missingDependencies: verify.missingDependencies,
            disposablesCount: saved.status.disposablesCount,
          });
        } catch (err) {
          return jsonResult(
            {
              ok: false,
              stage: "reload",
              filename,
              rolledBack: false,
              error: err instanceof Error ? err.message : String(err),
            },
            true,
          );
        }
      },
    });

    ctx.registerCommand({
      name: "forge",
      description: "Inspect Plugin Forge status, generate a starter template, or dry-run verify a local plugin (/forge [list|template [name]|verify <file>])",
      async run(rawArgs) {
        const host = getHost();
        const trimmed = rawArgs.trim();
        const [sub = "list", ...rest] = trimmed ? trimmed.split(/\s+/) : ["list"];
        const action = sub.toLowerCase();

        if (action === "template") {
          const name = rest[0];
          const slug = sanitizeSlug(name);
          return [
            `### Plugin Forge Template (\`${slug}.ts\`)`,
            "```ts",
            buildStarterTemplate(slug).trimEnd(),
            "```",
          ].join("\n");
        }

        if (!host) {
          return "Error: `plugin-host` service is unavailable.";
        }

        if (action === "verify") {
          const filename = rest[0];
          if (!filename) {
            return "Usage: `/forge verify <filename>`";
          }
          const check = validateReadFilename(filename);
          if (!check.ok) {
            return `Verification rejected: ${check.error}`;
          }
          const safeTarget = await assertSafeReadTarget(host.pluginsDir, check.filename);
          if (!safeTarget.ok) {
            return `Verification rejected: ${safeTarget.error}`;
          }
          const file = await host.readPluginSource(check.filename);
          const result = await host.verifyPluginSource(file.filename, file.source, {
            timeoutMs: verifyTimeoutMs,
          });
          const capSummary = [
            `tools: ${result.capabilities.tools.join(", ") || "none"}`,
            `commands: ${result.capabilities.commands.join(", ") || "none"}`,
            `routes: ${result.capabilities.routes.join(", ") || "none"}`,
            `widgets: ${result.capabilities.widgets.join(", ") || "none"}`,
            `presets: ${result.capabilities.presets.join(", ") || "none"}`,
          ];
          return [
            `### Forge Verify: \`${file.filename}\``,
            `- **Status**: ${result.ok ? "PASS" : "FAIL"} (${Math.round(result.durationMs)}ms)`,
            ...(result.pluginName ? [`- **Plugin**: \`${result.pluginName}\``] : []),
            ...(result.error ? [`- **Error**: ${result.error}`] : []),
            `- **Capabilities**: ${capSummary.join(" | ")}`,
          ].join("\n");
        }

        if (action === "list" || !trimmed) {
          const files = await host.listPluginFiles();
          const statusByName = new Map(ctx.kernel.listPlugins().map((p) => [p.name, p.status]));
          const mode = enabled ? (allowOverwriteBuiltin ? "UNLOCKED" : "SAFE") : "READONLY";
          const lines = [
            "### Plugin Forge",
            `- **Mode**: \`${mode}\` | **Builtin Guard**: \`${allowOverwriteBuiltin ? "unlocked" : "protected"}\``,
            `- **Plugins Dir**: \`${host.pluginsDir}\``,
            "",
            ...files
              .slice()
              .sort((a, b) => a.filename.localeCompare(b.filename))
              .map((f) => {
                const tag = PROTECTED_BUILTIN_FILES.has(f.filename) ? "[builtin]" : "[user]";
                const status = f.pluginName ? statusByName.get(f.pluginName) ?? "unknown" : "unloaded";
                return `- \`${f.filename}\` ${tag} — ${f.pluginName ?? "(unnamed)"} [\`${status}\`]`;
              }),
          ];
          return lines.join("\n");
        }

        return "Unknown subcommand. Usage: `/forge [list | template [name] | verify <filename>]`";
      },
    });

    ctx.registerWidget({
      id: "plugin-forge-status",
      title: "Plugin Forge",
      slot: "inspector",
      async render() {
        const host = getHost();
        const files = host ? await host.listPluginFiles() : [];
        const userCount = files.filter((f) => !PROTECTED_BUILTIN_FILES.has(f.filename)).length;
        const badge = enabled
          ? allowOverwriteBuiltin
            ? "FORGE·UNLOCKED"
            : "FORGE·SAFE"
          : "FORGE·READONLY";

        return {
          badge,
          kv: [
            { label: "Mode", value: enabled ? "Enabled" : "Read-Only" },
            { label: "Builtin Guard", value: allowOverwriteBuiltin ? "Unlocked" : "Protected" },
            { label: "User Plugins", value: String(userCount) },
            { label: "Live Tools", value: String(ctx.kernel.listTools().length) },
          ],
          actions: [
            { label: "Forge 列表", command: "forge", args: "list" },
            { label: "插件模板", command: "forge", args: "template" },
          ],
        };
      },
    });
  },
};

export default pluginForgePlugin;
