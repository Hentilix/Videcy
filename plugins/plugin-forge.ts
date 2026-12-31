import { lstatSync } from "node:fs";
import { lstat, mkdir, realpath, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import type {
  DirectoryPluginManifest,
  PluginHostService,
  ToolExecutionResult,
  VidecyPlugin,
} from "../src/core/types";

export interface PluginForgeConfig {
  enabled?: boolean;
  maxSourceBytes?: number;
  verifyTimeoutMs?: number;
  gitAutoCommit?: boolean;
}

const FORGE_FILENAME_RE = /^[a-z0-9][a-z0-9-_]{0,60}\.ts$/;
const FORGE_SLUG_RE = /^[a-z0-9][a-z0-9-_]{0,60}$/;
const GIT_COMMIT_RE = /^([a-fA-F0-9]{6,40}|HEAD(~\d+)?)$/;
const GIT_REMOTE_RE = /^(https:\/\/[^\s]+|git@[^\s:]+:[^\s]+)$/;
const READ_FILENAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,80}\.(ts|js|mts|mjs)$/;

const PROTECTED_BUILTIN_FILES = new Set([
  "agent-presets.ts",
  "command-compactor.ts",
  "lead-mode.ts",
  "local-skills.ts",
  "mcp-client.ts",
  "image-gen.ts",
  "memory-maintenance.ts",
  "memory.ts",
  "personal-agent.ts",
  "channel-bridge.ts",
  "people-notes.ts",
  "multi-opinion.ts",
  "plugin-forge.ts",
  "scheduler.ts",
  "slash-commands.ts",
  "smart-router.ts",
  "system-prompt.ts",
  "web-tools.ts",
  "workspace-artifacts.ts",
  "remote-hosts.ts",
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
    slugRule: FORGE_SLUG_RE.source,
    pluginNameRule: 'Use a unique non-empty name without the reserved "core:" prefix (recommended: "user:<slug>").',
    importsRule: 'Prefer `import type { VidecyPlugin } from "../src/core/types"` and Node built-ins; avoid non-existent external packages.',
    directoryManifestSchema: {
      name: "user:<slug>",
      description: "Concise description shown to the agent for on-demand routing",
      scope: '"on-demand" (default, registers lazy tool) | "mode" (registers standalone AgentPreset)',
      entry: '"prompt.md" (prompt plugin) | "index.ts" (native TS plugin) | "main.py" (stdio JSON script)',
      runtime: 'Optional override for non-TS scripts (e.g. "python3", "uv run --script", "bash")',
      mode: 'Optional { id, name, description, goodAt } when scope === "mode"',
    },
    workflow: [
      "1. Call videcy_inspect to discover live services, tools, routes, widgets, and presets before writing code.",
      "2. Choose the lightest form: prompt.md (on-demand or mode) -> native TS plugin -> user-requested script.",
      "3. Dry-run with plugin_forge_dir_verify (or plugin_forge_verify) with zero side effects.",
      "4. Persist & hot-reload with plugin_forge_dir_install (verifies first, rolls back on error, auto-commits to Git).",
    ],
    starterTemplate: buildStarterTemplate("custom-tool"),
  };
}

function canManageGitRepo(host: PluginHostService): boolean {
  const userDir = resolve(host.userPluginsDir);
  const builtinDir = resolve(host.pluginsDir);
  if (userDir !== builtinDir) return true;
  return Boolean(lstatSync(join(userDir, ".git"), { throwIfNoEntry: false }));
}

async function runGit(cwd: string, args: string[], timeoutMs = 15_000): Promise<{ ok: boolean; stdout: string; stderr: string; code: number }> {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
    },
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try { proc.kill(); } catch {}
  }, timeoutMs);
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (timedOut) {
      return { ok: false, stdout: stdout.trim(), stderr: `git timed out after ${timeoutMs}ms`, code: -1 };
    }
    return { ok: code === 0, stdout: stdout.trim(), stderr: stderr.trim(), code };
  } finally {
    clearTimeout(timer);
  }
}

async function ensureGitRepo(repoDir: string): Promise<{ ok: boolean; error?: string }> {
  await mkdir(repoDir, { recursive: true });
  if (!lstatSync(join(repoDir, ".git"), { throwIfNoEntry: false })) {
    const init = await runGit(repoDir, ["init"]);
    if (!init.ok) return { ok: false, error: init.stderr || init.stdout || "git init failed" };
    const gitignorePath = join(repoDir, ".gitignore");
    if (!lstatSync(gitignorePath, { throwIfNoEntry: false })) {
      await writeFile(gitignorePath, "**/.data/\nnode_modules/\n", "utf8");
    }
  }
  return { ok: true };
}

async function commitPluginChange(repoDir: string, slug: string, message: string): Promise<{ committed: boolean; commit?: string; error?: string }> {
  const ready = await ensureGitRepo(repoDir);
  if (!ready.ok) return { committed: false, error: ready.error };
  const add = await runGit(repoDir, ["add", "-A", "--", slug, ".gitignore"]);
  if (!add.ok) {
    // Retry adding only the slug if .gitignore didn't exist or wasn't matched.
    const addSlug = await runGit(repoDir, ["add", "-A", "--", slug]);
    if (!addSlug.ok) return { committed: false, error: addSlug.stderr || addSlug.stdout };
  }
  const diff = await runGit(repoDir, ["diff", "--cached", "--quiet"]);
  if (diff.ok) return { committed: false };
  const commit = await runGit(repoDir, [
    "-c", "user.name=Videcy Forge",
    "-c", "user.email=forge@videcy.local",
    "commit",
    "-m",
    message,
  ]);
  if (!commit.ok) return { committed: false, error: commit.stderr || commit.stdout };
  const rev = await runGit(repoDir, ["rev-parse", "--short", "HEAD"]);
  return { committed: true, commit: rev.ok ? rev.stdout : undefined };
}

const pluginForgePlugin: VidecyPlugin = {
  name: "user:plugin-forge",
  configSchema: [
    { key: "enabled", label: "允许安装", type: "boolean", default: true },
    { key: "gitAutoCommit", label: "自动 Git 提交", type: "boolean", default: true },
    { key: "maxSourceBytes", label: "源码字节上限", type: "number", min: 1024, max: 524288, default: 131072 },
  ],
  description: "Self-Extending Plugin Forge: runtime inspection, directory/polyglot plugin forging, sandbox verification, and Git-backed rollback.",
  setup(ctx) {
    const rawCfg = ctx.getConfig<PluginForgeConfig>();
    const enabled = rawCfg.enabled !== false;
    const gitAutoCommit = rawCfg.gitAutoCommit !== false;
    const maxSourceBytes = clampInt(rawCfg.maxSourceBytes, 131_072, 1024, 524_288);
    const verifyTimeoutMs = clampInt(rawCfg.verifyTimeoutMs, 3000, 200, 15_000);

    const forgeConfig = {
      enabled,
      gitAutoCommit,
      allowOverwriteBuiltin: false,
      maxSourceBytes,
      verifyTimeoutMs,
    };

    const getHost = (): PluginHostService | undefined =>
      ctx.kernel.getService<PluginHostService>("plugin-host");

    ctx.registerTool({
      name: "videcy_inspect",
      description: "Read-only runtime API inspection (inspired by DSH cordis_inspect). Query live services, tools, routes, widgets, presets, plugins, or SDK rules on demand without bloating prompts.",
      parameters: {
        type: "object",
        properties: {
          section: {
            type: "string",
            enum: ["summary", "services", "tools", "routes", "widgets", "presets", "plugins", "sdk"],
            description: "Which runtime slice to inspect (default: summary).",
          },
          name: {
            type: "string",
            description: "Optional case-insensitive substring filter for the selected section.",
          },
        },
      },
      async execute(args): Promise<ToolExecutionResult> {
        const host = getHost();
        const section = typeof args.section === "string" ? args.section : "summary";
        const filter = typeof args.name === "string" ? args.name.trim().toLowerCase() : "";
        const match = (value: string) => !filter || value.toLowerCase().includes(filter);

        if (section === "summary") {
          const dirPlugins = host ? await host.listDirectoryPlugins() : [];
          return jsonResult({
            sections: ["services", "tools", "routes", "widgets", "presets", "plugins", "sdk"],
            counts: {
              services: ctx.kernel.listServices().length,
              tools: ctx.kernel.listTools().length,
              routes: ctx.kernel.listRoutes().length,
              widgets: ctx.kernel.listWidgets().length,
              presets: ctx.kernel.listPresets().length,
              plugins: ctx.kernel.listPlugins().length,
              directoryPlugins: dirPlugins.length,
            },
            userPluginsDir: host?.userPluginsDir ?? null,
            gitRepoReady: host ? canManageGitRepo(host) : false,
          });
        }
        if (section === "services") {
          return jsonResult({ services: ctx.kernel.listServices().filter(match) });
        }
        if (section === "tools") {
          const tools = ctx.kernel.listTools().filter(t => match(t.name) || match(t.description));
          return jsonResult({ tools });
        }
        if (section === "routes") {
          const routes = ctx.kernel.listRoutes().filter(r => match(`${r.method} ${r.fullPath}`));
          return jsonResult({ routes });
        }
        if (section === "widgets") {
          const widgets = ctx.kernel.listWidgets()
            .filter(w => match(w.id) || match(w.title) || match(w.slot))
            .map(w => ({ id: w.id, title: w.title, slot: w.slot }));
          return jsonResult({ widgets });
        }
        if (section === "presets") {
          const presets = ctx.kernel.listPresets()
            .filter(p => match(p.id) || match(p.name))
            .map(p => ({ id: p.id, name: p.name, description: p.description, builtin: p.builtin }));
          return jsonResult({ presets });
        }
        if (section === "plugins") {
          const plugins = ctx.kernel.listPlugins().filter(p => match(p.name));
          const directoryPlugins = host ? (await host.listDirectoryPlugins()).filter(d => match(d.slug) || match(d.pluginName ?? "")) : [];
          return jsonResult({ plugins, directoryPlugins });
        }
        if (section === "sdk") {
          return jsonResult({ sdkGuide: buildSdkGuide() });
        }
        return jsonResult({ ok: false, error: `Unknown inspect section "${section}"` }, true);
      },
    });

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
        // 3. Protect built-in plugins
        if (PROTECTED_BUILTIN_FILES.has(filename)) {
          return jsonResult(
            {
              ok: false,
              stage: "guard",
              filename,
              error: `Refusing to overwrite protected built-in plugin "${filename}"`,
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

    ctx.registerTool({
      name: "plugin_forge_dir_read",
      description: "Read a directory-based plugin's manifest.json and source files.",
      parameters: {
        type: "object",
        properties: {
          slug: { type: "string", description: "Directory plugin slug (^[a-z0-9][a-z0-9-_]{0,60}$)." },
        },
        required: ["slug"],
      },
      async execute(args): Promise<ToolExecutionResult> {
        const host = getHost();
        if (!host) return jsonResult({ ok: false, error: 'Required service "plugin-host" is unavailable' }, true);
        const slug = String(args.slug ?? "");
        if (!FORGE_SLUG_RE.test(slug)) return jsonResult({ ok: false, error: `Invalid slug "${slug}"` }, true);
        try {
          const data = await host.readDirectoryPlugin(slug);
          return jsonResult({ ok: true, ...data });
        } catch (err) {
          return jsonResult({ ok: false, error: err instanceof Error ? err.message : String(err) }, true);
        }
      },
    });

    ctx.registerTool({
      name: "plugin_forge_dir_verify",
      description: "Dry-run verify a directory-based plugin (prompt.md, native TS, or polyglot stdio script) in an isolated sandbox without writing to disk.",
      parameters: {
        type: "object",
        properties: {
          slug: { type: "string", description: "Directory plugin slug (^[a-z0-9][a-z0-9-_]{0,60}$)." },
          manifest: { type: "object", description: "DirectoryPluginManifest object." },
          files: { type: "object", description: "Map of relative file path -> UTF-8 content." },
          config: { type: "object", description: "Optional plugin config JSON object." },
        },
        required: ["slug", "manifest", "files"],
      },
      async execute(args): Promise<ToolExecutionResult> {
        const host = getHost();
        if (!host) return jsonResult({ ok: false, error: 'Required service "plugin-host" is unavailable' }, true);
        const slug = String(args.slug ?? "");
        if (!FORGE_SLUG_RE.test(slug)) return jsonResult({ ok: false, error: `Invalid slug "${slug}"` }, true);
        const files = (args.files ?? {}) as Record<string, string>;
        const totalBytes = Object.values(files).reduce((sum, v) => sum + (typeof v === "string" ? Buffer.byteLength(v, "utf8") : 0), 0);
        if (totalBytes > maxSourceBytes) {
          return jsonResult({ ok: false, error: `Total plugin files exceed maxSourceBytes (${totalBytes} > ${maxSourceBytes})` }, true);
        }
        try {
          const result = await host.verifyDirectoryPlugin(slug, args.manifest as DirectoryPluginManifest, files, {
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
      name: "plugin_forge_dir_install",
      description: "Verify a directory-based plugin in sandbox, atomically write & hot-reload it into userPluginsDir (with rollback on error), and auto-commit to Git.",
      parameters: {
        type: "object",
        properties: {
          slug: { type: "string", description: "Directory plugin slug (^[a-z0-9][a-z0-9-_]{0,60}$)." },
          manifest: { type: "object", description: "DirectoryPluginManifest object." },
          files: { type: "object", description: "Map of relative file path -> UTF-8 content." },
          commitMessage: { type: "string", description: "Optional Git commit message." },
        },
        required: ["slug", "manifest", "files"],
      },
      async execute(args): Promise<ToolExecutionResult> {
        const host = getHost();
        if (!host) return jsonResult({ ok: false, error: 'Required service "plugin-host" is unavailable' }, true);
        if (!enabled) return jsonResult({ ok: false, stage: "guard", error: "Plugin Forge install is disabled by configuration" }, true);
        const slug = String(args.slug ?? "");
        if (!FORGE_SLUG_RE.test(slug)) return jsonResult({ ok: false, stage: "guard", error: `Invalid slug "${slug}"` }, true);
        const files = (args.files ?? {}) as Record<string, string>;
        const totalBytes = Object.values(files).reduce((sum, v) => sum + (typeof v === "string" ? Buffer.byteLength(v, "utf8") : 0), 0);
        if (totalBytes > maxSourceBytes) {
          return jsonResult({ ok: false, stage: "guard", error: `Total plugin files exceed maxSourceBytes (${totalBytes} > ${maxSourceBytes})` }, true);
        }
        const manifest = args.manifest as DirectoryPluginManifest;
        const verify = await host.verifyDirectoryPlugin(slug, manifest, files, { timeoutMs: verifyTimeoutMs });
        if (!verify.ok) {
          return jsonResult({ ok: false, stage: "verify", slug, error: verify.error, capabilities: verify.capabilities }, true);
        }
        try {
          const saved = await host.saveDirectoryPlugin(slug, manifest, files, { rollbackOnError: true });
          if (saved.status.status === "error" || saved.rolledBack) {
            return jsonResult({ ok: false, stage: "reload", slug, rolledBack: saved.rolledBack, error: saved.status.error, status: saved.status }, true);
          }
          let git: { committed: boolean; commit?: string; error?: string } | undefined;
          if (gitAutoCommit && canManageGitRepo(host)) {
            const msg = typeof args.commitMessage === "string" && args.commitMessage.trim()
              ? args.commitMessage.trim()
              : `forge(${slug}): install ${saved.status.name}`;
            git = await commitPluginChange(host.userPluginsDir, slug, msg);
          }
          return jsonResult({
            ok: true,
            slug,
            dir: saved.dir,
            pluginName: saved.status.name,
            status: saved.status.status,
            capabilities: verify.capabilities,
            disposablesCount: saved.status.disposablesCount,
            ...(git ? { git } : {}),
          });
        } catch (err) {
          return jsonResult({ ok: false, stage: "reload", slug, error: err instanceof Error ? err.message : String(err) }, true);
        }
      },
    });

    ctx.registerTool({
      name: "plugin_forge_dir_delete",
      description: "Delete a directory-based user plugin, unmount it, and optionally record a Git commit.",
      parameters: {
        type: "object",
        properties: {
          slug: { type: "string", description: "Directory plugin slug." },
        },
        required: ["slug"],
      },
      async execute(args): Promise<ToolExecutionResult> {
        const host = getHost();
        if (!host) return jsonResult({ ok: false, error: 'Required service "plugin-host" is unavailable' }, true);
        if (!enabled) return jsonResult({ ok: false, error: "Plugin Forge is disabled by configuration" }, true);
        const slug = String(args.slug ?? "");
        if (!FORGE_SLUG_RE.test(slug)) return jsonResult({ ok: false, error: `Invalid slug "${slug}"` }, true);
        try {
          await host.deleteDirectoryPlugin(slug);
          let git: { committed: boolean; commit?: string; error?: string } | undefined;
          if (gitAutoCommit && canManageGitRepo(host)) {
            git = await commitPluginChange(host.userPluginsDir, slug, `forge(${slug}): delete plugin`);
          }
          return jsonResult({ ok: true, slug, ...(git ? { git } : {}) });
        } catch (err) {
          return jsonResult({ ok: false, error: err instanceof Error ? err.message : String(err) }, true);
        }
      },
    });

    ctx.registerTool({
      name: "plugin_forge_git_status",
      description: "Inspect the personal Git-backed plugin repository status, remote, and recent commit history.",
      parameters: {
        type: "object",
        properties: {
          slug: { type: "string", description: "Optional plugin slug to filter commit history." },
          limit: { type: "number", description: "Max commits to list (default 10, max 30)." },
        },
      },
      async execute(args): Promise<ToolExecutionResult> {
        const host = getHost();
        if (!host) return jsonResult({ ok: false, error: 'Required service "plugin-host" is unavailable' }, true);
        if (!canManageGitRepo(host)) {
          return jsonResult({ ok: false, error: "Git repository management requires an isolated userPluginsDir" }, true);
        }
        const repoDir = host.userPluginsDir;
        const initialized = Boolean(lstatSync(join(repoDir, ".git"), { throwIfNoEntry: false }));
        if (!initialized) {
          return jsonResult({ ok: true, repoDir, initialized: false, commits: [], status: "" });
        }
        const slug = typeof args.slug === "string" && args.slug.trim() ? args.slug.trim() : undefined;
        if (slug && !FORGE_SLUG_RE.test(slug)) return jsonResult({ ok: false, error: `Invalid slug "${slug}"` }, true);
        const limit = clampInt(args.limit, 10, 1, 30);
        const logArgs = ["log", `-n`, String(limit), "--format=%h\t%ci\t%s"];
        if (slug) logArgs.push("--", slug);
        const [statusRes, logRes, remoteRes] = await Promise.all([
          runGit(repoDir, ["status", "--short"]),
          runGit(repoDir, logArgs),
          runGit(repoDir, ["remote", "get-url", "origin"]),
        ]);
        const commits = logRes.ok && logRes.stdout
          ? logRes.stdout.split("\n").map(line => {
              const [hash, date, ...msg] = line.split("\t");
              return { hash, date, message: msg.join("\t") };
            })
          : [];
        return jsonResult({
          ok: true,
          repoDir,
          initialized: true,
          remote: remoteRes.ok ? remoteRes.stdout : null,
          status: statusRes.stdout,
          commits,
        });
      },
    });

    ctx.registerTool({
      name: "plugin_forge_git_rollback",
      description: "Roll back a directory plugin to a previous Git commit and hot-reload it.",
      parameters: {
        type: "object",
        properties: {
          slug: { type: "string", description: "Directory plugin slug to roll back." },
          commit: { type: "string", description: "Git commit hash or HEAD~N ref." },
        },
        required: ["slug", "commit"],
      },
      async execute(args): Promise<ToolExecutionResult> {
        const host = getHost();
        if (!host) return jsonResult({ ok: false, error: 'Required service "plugin-host" is unavailable' }, true);
        if (!enabled) return jsonResult({ ok: false, error: "Plugin Forge is disabled by configuration" }, true);
        if (!canManageGitRepo(host)) {
          return jsonResult({ ok: false, error: "Git rollback requires an isolated userPluginsDir" }, true);
        }
        const slug = String(args.slug ?? "");
        const commitRef = String(args.commit ?? "").trim();
        if (!FORGE_SLUG_RE.test(slug)) return jsonResult({ ok: false, error: `Invalid slug "${slug}"` }, true);
        if (!GIT_COMMIT_RE.test(commitRef)) return jsonResult({ ok: false, error: `Invalid commit ref "${commitRef}"` }, true);
        const repoDir = host.userPluginsDir;
        const checkout = await runGit(repoDir, ["checkout", commitRef, "--", slug]);
        if (!checkout.ok) {
          return jsonResult({ ok: false, error: checkout.stderr || checkout.stdout || "git checkout failed" }, true);
        }
        try {
          const data = await host.readDirectoryPlugin(slug);
          const saved = await host.saveDirectoryPlugin(slug, data.manifest, data.files, { rollbackOnError: true });
          const git = gitAutoCommit
            ? await commitPluginChange(repoDir, slug, `forge(${slug}): rollback to ${commitRef}`)
            : undefined;
          return jsonResult({
            ok: saved.status.status === "loaded",
            slug,
            rolledBackTo: commitRef,
            status: saved.status,
            ...(git ? { git } : {}),
          }, saved.status.status !== "loaded");
        } catch (err) {
          return jsonResult({ ok: false, error: err instanceof Error ? err.message : String(err) }, true);
        }
      },
    });

    ctx.registerTool({
      name: "plugin_forge_git_sync",
      description: "Configure a private GitHub remote or pull/push the personal plugin repository.",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["set-remote", "pull", "push"] },
          remoteUrl: { type: "string", description: "Required when action === 'set-remote' (https:// or git@ URL)." },
        },
        required: ["action"],
      },
      async execute(args): Promise<ToolExecutionResult> {
        const host = getHost();
        if (!host) return jsonResult({ ok: false, error: 'Required service "plugin-host" is unavailable' }, true);
        if (!enabled) return jsonResult({ ok: false, error: "Plugin Forge is disabled by configuration" }, true);
        if (!canManageGitRepo(host)) {
          return jsonResult({ ok: false, error: "Git sync requires an isolated userPluginsDir" }, true);
        }
        const repoDir = host.userPluginsDir;
        const ready = await ensureGitRepo(repoDir);
        if (!ready.ok) return jsonResult({ ok: false, error: ready.error }, true);
        const action = String(args.action ?? "");
        if (action === "set-remote") {
          const url = String(args.remoteUrl ?? "").trim();
          if (!GIT_REMOTE_RE.test(url)) return jsonResult({ ok: false, error: `Invalid remote URL "${url}"` }, true);
          const existing = await runGit(repoDir, ["remote", "get-url", "origin"]);
          const res = existing.ok
            ? await runGit(repoDir, ["remote", "set-url", "origin", url])
            : await runGit(repoDir, ["remote", "add", "origin", url]);
          return jsonResult({ ok: res.ok, remote: url, error: res.ok ? undefined : res.stderr || res.stdout }, !res.ok);
        }
        if (action === "pull") {
          const res = await runGit(repoDir, ["pull", "--rebase"]);
          return jsonResult({ ok: res.ok, stdout: res.stdout, stderr: res.stderr }, !res.ok);
        }
        if (action === "push") {
          const res = await runGit(repoDir, ["push", "-u", "origin", "HEAD"]);
          return jsonResult({ ok: res.ok, stdout: res.stdout, stderr: res.stderr }, !res.ok);
        }
        return jsonResult({ ok: false, error: `Unknown sync action "${action}"` }, true);
      },
    });

    ctx.registerCommand({
      name: "forge",
      description: "Inspect Plugin Forge status, directory plugins, Git history, template, or dry-run verify (/forge [list|history [slug]|template [name]|verify <file>])",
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

        if (action === "history") {
          if (!canManageGitRepo(host)) {
            return "Git history is only available when using an isolated `userPluginsDir`.";
          }
          const slug = rest[0];
          if (slug && !FORGE_SLUG_RE.test(slug)) return `Invalid slug "${slug}".`;
          if (!lstatSync(join(host.userPluginsDir, ".git"), { throwIfNoEntry: false })) {
            return `### Plugin Forge Git History\n- Repo: \`${host.userPluginsDir}\`\n- Not initialized yet (install a directory plugin first).`;
          }
          const logArgs = ["log", "-n", "10", "--format=%h %ci %s"];
          if (slug) logArgs.push("--", slug);
          const res = await runGit(host.userPluginsDir, logArgs);
          const entries = res.ok && res.stdout ? res.stdout.split("\n").map(l => `- \`${l}\``) : ["- (no commits yet)"];
          return ["### Plugin Forge Git History", `- **Repo**: \`${host.userPluginsDir}\``, "", ...entries].join("\n");
        }

        if (action === "list" || !trimmed) {
          const [files, dirPlugins] = await Promise.all([host.listPluginFiles(), host.listDirectoryPlugins()]);
          const statusByName = new Map(ctx.kernel.listPlugins().map((p) => [p.name, p.status]));
          const mode = enabled ? "SAFE" : "READONLY";
          const lines = [
            "### Plugin Forge",
            `- **Mode**: \`${mode}\` | **Builtin Guard**: \`protected\``,
            `- **Plugins Dir**: \`${host.pluginsDir}\``,
            `- **User Plugins Repo**: \`${host.userPluginsDir}\``,
            "",
            ...files
              .slice()
              .sort((a, b) => a.filename.localeCompare(b.filename))
              .map((f) => {
                const tag = PROTECTED_BUILTIN_FILES.has(f.filename) ? "[builtin]" : "[user]";
                const status = f.pluginName ? statusByName.get(f.pluginName) ?? "unknown" : "unloaded";
                return `- \`${f.filename}\` ${tag} — ${f.pluginName ?? "(unnamed)"} [\`${status}\`]`;
              }),
            ...(dirPlugins.length
              ? [
                  "",
                  "#### Directory Plugins",
                  ...dirPlugins.map((d) => {
                    const status = d.pluginName ? statusByName.get(d.pluginName) ?? "unknown" : "unloaded";
                    const kind = d.manifest ? `${d.manifest.scope ?? "on-demand"}:${d.manifest.entry}` : "invalid-manifest";
                    return `- \`${d.slug}/\` [${kind}] — ${d.pluginName ?? "(unnamed)"} [\`${status}\`]`;
                  }),
                ]
              : []),
          ];
          return lines.join("\n");
        }

        return "Unknown subcommand. Usage: `/forge [list | history [slug] | template [name] | verify <filename>]`";
      },
    });

    ctx.registerWidget({
      id: "plugin-forge-status",
      title: "Plugin Forge",
      slot: "inspector",
      async render() {
        const host = getHost();
        const [files, dirPlugins] = host
          ? await Promise.all([host.listPluginFiles(), host.listDirectoryPlugins()])
          : [[], []];
        const userCount =
          files.filter((f) => !PROTECTED_BUILTIN_FILES.has(f.filename)).length + dirPlugins.length;
        const gitReady = host ? canManageGitRepo(host) && Boolean(lstatSync(join(host.userPluginsDir, ".git"), { throwIfNoEntry: false })) : false;
        const badge = enabled ? "FORGE·SAFE" : "FORGE·READONLY";

        return {
          badge,
          kv: [
            { label: "Mode", value: enabled ? "Enabled" : "Read-Only" },
            { label: "Builtin Guard", value: "Protected" },
            { label: "User Plugins", value: String(userCount) },
            { label: "Git Repo", value: gitReady ? "Active" : "Standby" },
            { label: "Live Tools", value: String(ctx.kernel.listTools().length) },
          ],
          actions: [
            { label: "Forge 列表", command: "forge", args: "list" },
            ...(gitReady ? [{ label: "Git 历史", command: "forge", args: "history" }] : []),
            { label: "插件模板", command: "forge", args: "template" },
          ],
        };
      },
    });
  },
};

export default pluginForgePlugin;
