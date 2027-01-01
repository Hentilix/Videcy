import { constants, lstatSync, watch, type FSWatcher } from "node:fs";
import { open, copyFile, cp, mkdir, mkdtemp, readdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import type {
  DirectoryPluginEntry,
  DirectoryPluginManifest,
  PluginStatus,
  PluginVerifyResult,
  VidecyPlugin,
} from "./types";
import type { SessionStore } from "./store";
import { pluginMetadata, PluginScope, toSafeError, VidecyKernel } from "./kernel";
import { isPathInside } from "./process";

export const BUILTIN_PLUGIN_FILES = new Set([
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

const VALID_EXTS = new Set([".ts", ".js", ".mts", ".mjs"]);
const PROMPT_EXTS = new Set([".md", ".txt"]);
const DIR_SLUG_RE = /^[a-z0-9][a-z0-9-_]{0,60}$/;
const RUNTIME_TOKEN_RE = /^[a-zA-Z0-9._/@:+-]+$/;
const DEFAULT_SCRIPT_RUNTIMES: Record<string, string[]> = {
  ".py": ["python3"],
  ".sh": ["bash"],
  ".ps1": ["pwsh", "-File"],
  ".rb": ["ruby"],
  ".pl": ["perl"],
};

function sanitizeToolName(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 60);
  return cleaned && /^[a-z]/.test(cleaned) ? cleaned : `plugin_${cleaned || "tool"}`;
}

function validateSafeRelPath(relPath: string, label: string): string {
  if (typeof relPath !== "string" || !relPath.trim() || relPath.includes("\0") || isAbsolute(relPath)) {
    throw new Error(`Invalid ${label}: "${String(relPath)}"`);
  }
  const normalized = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const parts = normalized.split("/");
  if (parts.some(p => !p || p === "." || p === ".." || p === ".git" || p === "node_modules")) {
    throw new Error(`Unsafe ${label}: "${relPath}"`);
  }
  return normalized;
}

const README_LIMIT = 64 * 1024;
function readmeMetadata(value: unknown) {
  return typeof value === "string" && Buffer.byteLength(value) <= README_LIMIT ? value : undefined;
}

function validateDirectoryManifest(raw: unknown): DirectoryPluginManifest {
  if (!isObject(raw)) throw new Error("manifest.json must be a JSON object");
  if (!localName(raw.name)) throw new Error('manifest.name must be a non-empty string without "core:" prefix');
  const entry = validateSafeRelPath(String(raw.entry ?? ""), "manifest.entry");
  const scope = raw.scope === undefined ? "on-demand" : raw.scope;
  if (scope !== "on-demand" && scope !== "mode") {
    throw new Error('manifest.scope must be "on-demand" or "mode"');
  }
  if (raw.description !== undefined && typeof raw.description !== "string") {
    throw new Error("manifest.description must be a string");
  }
  if (raw.runtime !== undefined && (typeof raw.runtime !== "string" || !raw.runtime.trim())) {
    throw new Error("manifest.runtime must be a non-empty string");
  }
  if (raw.timeoutMs !== undefined && (typeof raw.timeoutMs !== "number" || !Number.isFinite(raw.timeoutMs))) {
    throw new Error("manifest.timeoutMs must be a finite number");
  }
  if (raw.parameters !== undefined && (!isObject(raw.parameters) || !isJson(raw.parameters))) {
    throw new Error("manifest.parameters must be a JSON object");
  }
  return {
    ...pluginMetadata(raw),
    readme: readmeMetadata(raw.readme),
    name: raw.name,
    description: raw.description as string | undefined,
    scope,
    entry,
    language: typeof raw.language === "string" ? raw.language : undefined,
    runtime: raw.runtime as string | undefined,
    timeoutMs: raw.timeoutMs as number | undefined,
    toolName: typeof raw.toolName === "string" ? raw.toolName : undefined,
    parameters: raw.parameters as Record<string, unknown> | undefined,
    mode: isObject(raw.mode)
      ? {
          id: typeof raw.mode.id === "string" ? raw.mode.id : undefined,
          name: typeof raw.mode.name === "string" ? raw.mode.name : undefined,
          description: typeof raw.mode.description === "string" ? raw.mode.description : undefined,
          goodAt: typeof raw.mode.goodAt === "string" ? raw.mode.goodAt : undefined,
        }
      : undefined,
  };
}

function resolveScriptRuntime(entry: string, runtimeOverride?: string): string[] {
  if (runtimeOverride) {
    const tokens = runtimeOverride.trim().split(/\s+/).filter(Boolean);
    if (!tokens.length || !tokens.every(t => RUNTIME_TOKEN_RE.test(t))) {
      throw new Error(`Invalid manifest.runtime "${runtimeOverride}"`);
    }
    return tokens;
  }
  const ext = extname(entry).toLowerCase();
  return DEFAULT_SCRIPT_RUNTIMES[ext] ? [...DEFAULT_SCRIPT_RUNTIMES[ext]] : [];
}

function buildPromptPlugin(slug: string, manifest: DirectoryPluginManifest, content: string): VidecyPlugin {
  if (!content.trim()) throw new Error(`Prompt entry "${manifest.entry}" is empty`);
  const description = manifest.description ?? `Prompt plugin (${slug})`;
  return {
    name: manifest.name,
    description,
    setup(ctx) {
      if (manifest.scope === "mode") {
        ctx.registerPreset({
          id: manifest.mode?.id?.trim() || slug,
          name: manifest.mode?.name?.trim() || manifest.name.replace(/^user:/, ""),
          description: manifest.mode?.description ?? description,
          goodAt: manifest.mode?.goodAt,
          instructions: content,
        });
        return;
      }
      ctx.registerTool({
        name: sanitizeToolName(manifest.toolName || `use_${slug}`),
        description,
        parameters: manifest.parameters ?? {
          type: "object",
          properties: {
            context: { type: "string", description: "Optional task context" },
          },
        },
        execute() {
          return { output: content };
        },
      });
    },
  };
}

function buildScriptPlugin(
  slug: string,
  pluginDir: string,
  entryPath: string,
  manifest: DirectoryPluginManifest,
  runtimeCmd: string[],
): VidecyPlugin {
  const description = manifest.description ?? `Script plugin (${slug})`;
  const timeoutMs = Math.max(500, Math.min(60_000, Math.floor(manifest.timeoutMs ?? 15_000)));
  const toolName = sanitizeToolName(manifest.toolName || slug);
  return {
    name: manifest.name,
    description,
    setup(ctx) {
      ctx.registerTool({
        name: toolName,
        description,
        parameters: manifest.parameters ?? {
          type: "object",
          properties: {
            input: { type: "string", description: "Input text or JSON payload" },
          },
        },
        async execute(args, execCtx) {
          const dataDir = join(pluginDir, ".data");
          await mkdir(dataDir, { recursive: true });
          const cmd = runtimeCmd.length ? [...runtimeCmd, entryPath] : [entryPath];
          const payload = JSON.stringify({
            args: args ?? {},
            pluginDir,
            dataDir,
            sessionId: execCtx.sessionId,
            cwd: execCtx.cwd,
          });
          const proc = Bun.spawn(cmd, {
            cwd: pluginDir,
            stdin: new Blob([payload]),
            stdout: "pipe",
            stderr: "pipe",
          });
          let timedOut = false;
          const timer = setTimeout(() => {
            timedOut = true;
            try { proc.kill(); } catch {}
          }, timeoutMs);
          const onAbort = () => {
            try { proc.kill(); } catch {}
          };
          execCtx.signal?.addEventListener("abort", onAbort, { once: true });
          try {
            const [stdout, stderr, exitCode] = await Promise.all([
              new Response(proc.stdout).text(),
              new Response(proc.stderr).text(),
              proc.exited,
            ]);
            if (timedOut) {
              return { output: `Script plugin "${manifest.name}" timed out after ${timeoutMs}ms`, isError: true };
            }
            if (exitCode !== 0) {
              return { output: (stderr || stdout || `Exited with code ${exitCode}`).trim(), isError: true };
            }
            const trimmed = stdout.trim();
            if (trimmed.startsWith("{")) {
              try {
                const parsed = JSON.parse(trimmed) as Record<string, unknown>;
                if (isObject(parsed) && "output" in parsed) {
                  return {
                    output: typeof parsed.output === "string" ? parsed.output : JSON.stringify(parsed.output),
                    isError: Boolean(parsed.isError),
                  };
                }
              } catch {}
            }
            return { output: stdout.trimEnd() };
          } finally {
            clearTimeout(timer);
            execCtx.signal?.removeEventListener("abort", onAbort);
          }
        },
      });
    },
  };
}

async function listRelativeFiles(dir: string, prefix = ""): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const out: string[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...(await listRelativeFiles(join(dir, entry.name), rel)));
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

export class PluginHostError extends Error {
  constructor(public readonly status: 400 | 403 | 404 | 503, message: string) {
    super(message);
  }
}

function writablePluginName(filename: string) {
  const name = basename(filename);
  if (BUILTIN_PLUGIN_FILES.has(name.trim().toLowerCase())) throw new PluginHostError(403, "内置插件已保护");
  return name;
}

type Config = Record<string, unknown>;

function localConfig(name: string, config: Config) {
  const copy = structuredClone(config);
  if (name === "user:plugin-forge") delete copy.allowOverwriteBuiltin;
  return copy;
}

function isObject(value: unknown): value is Config {
  return value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
}

function isJson(value: unknown, ancestors = new Set<object>()): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if ((!Array.isArray(value) && !isObject(value)) || ancestors.has(value)) return false;
  ancestors.add(value);
  const valid = Object.values(value).every(item => isJson(item, ancestors));
  ancestors.delete(value);
  return valid;
}

function readSetting(store: SessionStore, key: string) {
  try {
    return store.getSetting<unknown>(key);
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

function localName(name: unknown): name is string {
  return typeof name === "string" && !!name.trim() && !name.startsWith("core:");
}

function snapshotPlugin(name: string, plugin: VidecyPlugin, manifest?: DirectoryPluginManifest) {
  const { setup, description, dependencies } = plugin;
  if (typeof setup !== "function") throw new Error(`Plugin "${name}" must export setup(ctx)`);
  const deps = Array.isArray(dependencies) ? [...dependencies] : dependencies;
  if (Array.isArray(deps)) Object.freeze(deps);
  return Object.freeze({
    ...pluginMetadata(plugin),
    ...(manifest && pluginMetadata(manifest)),
    readme: manifest?.readme ?? readmeMetadata(plugin.readme),
    name,
    description: manifest?.description ?? description,
    configSchema: structuredClone(plugin.configSchema),
    dependencies: deps,
    defaultDisabled: plugin.defaultDisabled === true,
    setup: setup.bind(plugin),
  });
}

async function copyVerifySource(pluginsDir: string, filename: string, source: string, tempRoot: string) {
  const plugins = resolve(pluginsDir);
  const project = dirname(plugins);
  const draft = join(plugins, filename);
  const tempPlugins = join(tempRoot, basename(plugins));
  const ignored = new Set([".git", "node_modules"]);

  // Only copy real entries. Linking helpers would share their live module state and writable files.
  async function copyTree(from: string, to: string) {
    await mkdir(to);
    const entries = await readdir(from, {withFileTypes: true}).catch((error: NodeJS.ErrnoException) => {
      if (from === plugins && error.code === "ENOENT") return [];
      throw error;
    });
    for (const entry of entries) {
      const path = join(from, entry.name);
      if (path === draft || path === tempRoot || ignored.has(entry.name)) continue;
      const dest = join(to, entry.name);
      if (entry.isDirectory()) await copyTree(path, dest);
      else if (entry.isFile()) await copyFile(path, dest);
    }
  }
  await copyTree(plugins, tempPlugins);
  const tempPath = join(tempPlugins, filename);
  await writeFile(tempPath, source);

  // Walk only reachable imports outside the plugin tree, preserving their project-relative paths.
  const scanner = new Bun.Transpiler({loader: "ts"});
  const modules = new Set([draft]);
  for (const file of modules) {
    const code = file === draft ? source : await readFile(join(tempRoot, relative(project, file)), "utf8");
    for (const {path, kind} of scanner.scanImports(code)) {
      if (kind !== "import-statement" || !/^\.\.?\//.test(path)) continue;
      const dep = Bun.resolveSync(path, dirname(file));
      const rel = relative(project, dep);
      if (!isPathInside(project, dep) || rel.split(sep).some(part => ignored.has(part))) {
        throw new Error(`Cannot verify import outside local project files: ${path}`);
      }
      if (modules.has(dep)) continue;
      const ext = extname(dep);
      if (ext !== ".json" && !VALID_EXTS.has(ext)) continue;
      if (!isPathInside(plugins, dep)) {
        const dest = join(tempRoot, rel);
        await mkdir(dirname(dest), {recursive:true});
        await copyFile(dep, dest);
      }
      if (ext !== ".json") modules.add(dep);
    }
  }
  return tempPath;
}

function clearVerifyCache(tempRoot: string) {
  const urlPrefix = pathToFileURL(tempRoot).href + "/";
  for (const key of Object.keys(require.cache)) {
    if (isPathInside(tempRoot, key) || key.startsWith(urlPrefix)) delete require.cache[key];
  }
}

async function verifyWithin<T>(work: Promise<T>, phase: string, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Plugin verification ${phase} timed out after ${timeoutMs}ms`)), timeoutMs);
  });
  try {
    // The race keeps a rejection handler on work even if the timer wins.
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer!);
  }
}

// Only local edges affect ordering. The kernel validates all dependencies at mount.
function orderPlugins<T extends Pick<VidecyPlugin, "name" | "dependencies">>(plugins: T[]) {
  const pending = new Map(plugins.map(p => [p.name, 0]));
  const consumers = new Map<string, T[]>();
  for (const plugin of plugins) {
    if (!Array.isArray(plugin.dependencies)) continue;
    for (const dep of plugin.dependencies) {
      if (dep === plugin.name || !pending.has(dep)) continue;
      pending.set(plugin.name, pending.get(plugin.name)! + 1);
      if (!consumers.has(dep)) consumers.set(dep, []);
      consumers.get(dep)!.push(plugin);
    }
  }
  const ordered = plugins.filter(p => pending.get(p.name) === 0);
  for (const plugin of ordered) {
    for (const child of consumers.get(plugin.name) ?? []) {
      const count = pending.get(child.name)! - 1;
      pending.set(child.name, count);
      if (!count) ordered.push(child);
    }
  }
  return { ordered, cyclic: plugins.filter(p => pending.get(p.name)! > 0) };
}

export class PluginHost {
  private enabledOverrides = new Set<string>();
  private defaultDisabledPlugins = new Set<string>();
  private disabled = new Set<string>();
  private configs = new Map<string, Config>();
  private readonly pluginReadme = new Map<string, string>();
  private readonly directoryEntries = new Map<string, string>();
  private readonly fileToPluginName = new Map<string, string>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private watcher: FSWatcher | null = null;
  private reloadSeq = 0;
  private closed = false;
  private tail = Promise.resolve();
  private readonly pendingDisables = new Map<string, { error?: Error }>();
  private readonly conflicts = new Map<string, string>();
  private readonly savedSources = new Map<string, string>();

  public readonly userPluginsDir: string;

  constructor(
    private readonly kernel: VidecyKernel,
    public readonly pluginsDir: string,
    private readonly store?: SessionStore,
    userPluginsDir?: string,
  ) {
    this.userPluginsDir = userPluginsDir ? resolve(userPluginsDir) : resolve(pluginsDir);
    if (!store) return;
    const enabled = readSetting(store, "plugins:enabled");
    if (Array.isArray(enabled)) for (const name of enabled) if (localName(name)) this.enabledOverrides.add(name);
    const disabled = readSetting(store, "plugins:disabled");
    if (Array.isArray(disabled)) {
      for (const name of disabled) if (localName(name)) this.disabled.add(name);
    }
    this.refreshConfigs();
  }

  // Reload only committed configuration. Importing a disabled MCP server must not start it.
  refreshConfigs() {
    if (!this.store) return;
    const configs = readSetting(this.store, "plugins:configs");
    this.configs.clear();
    if (isObject(configs)) {
      for (const [name, config] of Object.entries(configs)) {
        if (localName(name) && isObject(config) && isJson(config)) this.configs.set(name, localConfig(name, config));
      }
    }
  }

  private enqueueOp<T>(operation: () => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new PluginHostError(503, "Plugin host closed"));
    const result = this.tail.then(() => {
      if (this.closed) throw new PluginHostError(503, "Plugin host closed");
      return operation();
    });
    // Keep the queue usable after failure. The caller receives the original rejection.
    this.tail = result.then(() => {}, () => {});
    return result;
  }

  private persistDisabled(next: Set<string>, name: string) {
    const enabled = new Set(this.enabledOverrides);
    if (next.has(name)) enabled.delete(name);
    else enabled.add(name);
    this.store?.setSettings({"plugins:disabled": [...next], "plugins:enabled": [...enabled]});
    this.enabledOverrides = enabled;
    this.disabled = next;
  }

  private persistConfigs(next: Map<string, Config>) {
    this.store?.setSetting("plugins:configs", Object.fromEntries(next));
    this.configs = next;
  }

  isDisabled(name: string): boolean {
    return this.disabled.has(name) || (this.defaultDisabledPlugins.has(name) && !this.enabledOverrides.has(name));
  }

  getPluginConfig(name: string): Config {
    return structuredClone(this.configs.get(name) ?? {});
  }

  listPluginConfigs(): Record<string, Config> {
    return structuredClone(Object.fromEntries(this.configs));
  }

  private owner(name: string) {
    return [...this.fileToPluginName].find(([, plugin]) => plugin === name)?.[0];
  }

  private localPlugin(name: string) {
    if (name.startsWith("core:")) throw new PluginHostError(400, "Cannot modify core plugins");
    const filePath = this.owner(name);
    if (!filePath) throw new PluginHostError(404, `Unknown local plugin "${name}"`);
    const status = this.kernel.listPlugins().find(p => p.name === name);
    return { filePath, status };
  }

  reloadPlugin(name: string): Promise<PluginStatus> {
    return this.enqueueOp(async () => {
      const { filePath } = this.resolvePluginOpenTarget(name);
      const status = await this.reload(filePath, this.isDisabled(name));
      return { ...status, hasReadme: await this.hasPluginReadme(status.name) };
    });
  }

  resolvePluginOpenTarget(name: string) {
    if (name.startsWith("core:")) throw new PluginHostError(400, "Core plugins have no local file");
    const filePath = this.owner(name);
    if (!filePath) throw new PluginHostError(404, "Unknown local plugin");
    const dirPath = dirname(filePath);
    const isDirectory = basename(filePath) === "manifest.json";
    const root = isDirectory ? dirname(dirPath) : dirPath;
    if ((root !== resolve(this.pluginsDir) && root !== this.userPluginsDir) || !isPathInside(root, filePath)
      || !lstatSync(root, { throwIfNoEntry: false })?.isDirectory()
      || !lstatSync(dirPath, { throwIfNoEntry: false })?.isDirectory()
      || !lstatSync(filePath, { throwIfNoEntry: false })?.isFile()) {
      throw new PluginHostError(403, "Unsafe or missing plugin path");
    }
    return { filePath, dirPath, isDirectory };
  }

  private readmeFile(name: string) {
    const { filePath, dirPath, isDirectory } = this.resolvePluginOpenTarget(name);
    // An invalid directory manifest may itself point at README.md as a prompt.
    if (isDirectory && !this.directoryEntries.has(name)) return;
    const stem = basename(filePath, extname(filePath));
    const candidates = isDirectory ? ["README.md", "readme.md"] : [stem + ".README.md", stem + ".md"];
    for (const candidate of candidates) {
      const path = resolve(dirPath, candidate);
      if (isDirectory && this.directoryEntries.get(name)?.toLowerCase() === path.toLowerCase()) continue;
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (!stat) continue;
      if (!isPathInside(dirPath, path) || !stat.isFile() || stat.nlink !== 1 || stat.size > README_LIMIT)
        throw new PluginHostError(403, "Unsafe or oversized plugin README");
      return { path, stat };
    }
  }

  async hasPluginReadme(name: string): Promise<boolean> {
    if (!this.owner(name)) return false;
    try {
      return !!this.readmeFile(name) || this.pluginReadme.has(name);
    } catch (err) {
      // An unsafe document must not prevent listing the other plugins.
      if (err instanceof PluginHostError && err.status === 403) return false;
      throw err;
    }
  }

  async readPluginReadme(name: string): Promise<{ readme: string | null; source: "file" | "metadata" | "none" }> {
    if (name.startsWith("core:") && this.kernel.listPlugins().some(p => p.name === name))
      return { readme: null, source: "none" };
    if (!this.owner(name)) throw new PluginHostError(404, "Unknown plugin");
    const file = this.readmeFile(name);
    if (file) {
      const handle = await open(file.path, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const stat = await handle.stat();
        if (stat.dev !== file.stat.dev || stat.ino !== file.stat.ino || stat.size > README_LIMIT)
          throw new PluginHostError(403, "Plugin README changed while opening");
        const buffer = Buffer.alloc(stat.size);
        const { bytesRead } = await handle.read(buffer);
        return { readme: buffer.toString("utf8", 0, bytesRead), source: "file" };
      } finally {
        await handle.close();
      }
    }
    const readme = this.pluginReadme.get(name);
    return readme ? { readme, source: "metadata" } : { readme: null, source: "none" };
  }

  setPluginEnabled(name: string, enabled: boolean): Promise<PluginStatus> {
    const intent: { error?: Error } = {};
    if (!enabled) this.pendingDisables.set(name, intent);
    return this.enqueueOp(() => {
      if (intent.error) throw intent.error;
      return this.changeEnabled(name, enabled);
    }).finally(() => {
      if (this.pendingDisables.get(name) === intent) this.pendingDisables.delete(name);
    });
  }

  private async changeEnabled(name: string, enabled: boolean): Promise<PluginStatus> {
    const { filePath, status: previous } = this.localPlugin(name);
    const next = new Set(this.disabled);
    if (enabled) next.delete(name);
    else next.add(name);
    this.persistDisabled(next, name);
    if (!enabled) {
      if (previous?.status === "disabled") return previous;
      return this.kernel.markPluginDisabled(name, filePath, previous?.description, previous?.dependencies, undefined, previous?.defaultDisabled, previous);
    }
    const status = await this.reload(filePath);
    if (status.status === "loaded") {
      const recovered = new Set([status.name]);
      const failed = this.kernel.listPlugins().filter(p => p.status === "error" && !this.isDisabled(p.name)
        && p.filePath && this.fileToPluginName.get(p.filePath) === p.name);
      for (const p of orderPlugins(failed).ordered) {
        if (!p.dependencies?.some(d => recovered.has(d))) continue;
        const retry = await this.reload(p.filePath!);
        if (retry.status === "loaded") recovered.add(retry.name);
      }
    }
    return status;
  }

  setPluginConfig(name: string, config: unknown): Promise<PluginStatus> {
    return this.enqueueOp(async () => {
      const {filePath, status} = this.localPlugin(name);
      if (!isObject(config) || !isJson(config)) throw new PluginHostError(400, "Config must be a JSON object");
      if (name === "remote-hosts" && Object.entries(config).some(([key,value]) =>
        typeof value !== "number" || !Number.isInteger(value) || value < 1 ||
        value > (key === "connectTimeoutSec" ? 120 : key === "commandTimeoutMs" ? 120000 : 0)))
        throw new PluginHostError(400, "仅支持有效的 SSH 连接与命令超时设置");
      if (["user:personal-agent", "user:channel-bridge", "user:people-notes", "user:image-gen", "user:memory-maintenance"].includes(name) && Object.keys(config).length)
        throw new PluginHostError(400, "请通过设置中心配置该插件");
      this.persistConfigs(new Map(this.configs).set(name, localConfig(name, config)));
      return status?.status === "disabled" ? status : this.reload(filePath);
    });
  }

  init(enableWatch = true): Promise<PluginStatus[]> {
    return this.enqueueOp(() => this.initialize(enableWatch));
  }

  private async initialize(enableWatch: boolean): Promise<PluginStatus[]> {
    await mkdir(this.pluginsDir, { recursive: true });
    if (this.userPluginsDir !== resolve(this.pluginsDir)) {
      await mkdir(this.userPluginsDir, { recursive: true });
    }
    const entries = await readdir(this.pluginsDir, { withFileTypes: true });
    const statuses: PluginStatus[] = [];
    const paths = new Map<VidecyPlugin, string>();
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isFile() && this.isPluginFile(entry.name)) {
        const path = resolve(this.pluginsDir, entry.name);
        const result = await this.importFile(path);
        if ("setup" in result) paths.set(result, path);
        else statuses.push(result);
      } else if (entry.isDirectory() && DIR_SLUG_RE.test(entry.name)) {
        const manifestPath = resolve(this.pluginsDir, entry.name, "manifest.json");
        if (await Bun.file(manifestPath).exists()) {
          const result = await this.importDirectory(resolve(this.pluginsDir, entry.name));
          if ("setup" in result) paths.set(result, manifestPath);
          else statuses.push(result);
        }
      }
    }
    if (this.userPluginsDir !== resolve(this.pluginsDir)) {
      const userEntries = await readdir(this.userPluginsDir, { withFileTypes: true }).catch(() => []);
      for (const entry of userEntries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (!entry.isDirectory() || !DIR_SLUG_RE.test(entry.name)) continue;
        const manifestPath = resolve(this.userPluginsDir, entry.name, "manifest.json");
        if (!(await Bun.file(manifestPath).exists())) continue;
        const result = await this.importDirectory(resolve(this.userPluginsDir, entry.name));
        if ("setup" in result) paths.set(result, manifestPath);
        else statuses.push(result);
      }
    }

    const enabled: VidecyPlugin[] = [];
    for (const [plugin, path] of paths) {
      if (this.isDisabled(plugin.name)) statuses.push(await this.mount(plugin, path));
      else enabled.push(plugin);
    }
    const { ordered, cyclic } = orderPlugins(enabled);
    for (const plugin of ordered) statuses.push(await this.mount(plugin, paths.get(plugin)!));
    for (const plugin of cyclic) {
      await this.kernel.unmountPlugin(plugin.name);
      statuses.push(this.kernel.recordPluginError(plugin.name, paths.get(plugin),
        `Circular dependency involving "${plugin.name}"`, plugin.description, plugin.dependencies, plugin));
    }
    if (enableWatch) this.startWatch();
    return statuses;
  }

  private isPluginFile(filename: string): boolean {
    if (filename.startsWith("_") || filename.startsWith(".") || filename.endsWith(".d.ts")) {
      return false;
    }
    return VALID_EXTS.has(extname(filename));
  }

  startWatch(): void {
    if (this.closed || this.watcher) return;
    this.watcher = watch(this.pluginsDir, (_event, filename) => {
      if (this.closed || !filename || !this.isPluginFile(filename)) return;
      const fullPath = resolve(this.pluginsDir, filename);
      const prev = this.timers.get(fullPath);
      if (prev) clearTimeout(prev);
      const timer = setTimeout(() => {
        void this.enqueueOp(async () => {
          // A newer write can arrive after debounce while this notification waits in the queue.
          if (this.timers.get(fullPath) !== timer) return;
          this.timers.delete(fullPath);
          await this.handleFileChange(fullPath);
        }).catch(error => {
          if (!(error instanceof PluginHostError && error.status === 503)) {
            console.error(`Plugin watch failed for "${fullPath}"`, error);
          }
        });
      }, 120);
      this.timers.set(fullPath, timer);
    });
  }

  stopWatch(): Promise<void> {
    this.closed = true;
    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
    this.savedSources.clear();
    return this.tail;
  }

  private async handleFileChange(fullPath: string): Promise<void> {
    const saved = this.savedSources.get(fullPath);
    this.savedSources.delete(fullPath);
    if (!(await Bun.file(fullPath).exists())) {
      const name = this.fileToPluginName.get(fullPath);
      if (!name) return;
      // A rename can deliver the removal before the destination's watch event.
      for (const file of await this.listPluginFiles()) {
        if (file.pluginName && this.conflicts.get(file.path) !== name) continue;
        const timer = this.timers.get(file.path);
        if (timer) clearTimeout(timer);
        this.timers.delete(file.path);
        await this.reload(file.path);
        if (this.owner(name) !== fullPath) return;
      }
      await this.forgetFile(fullPath);
      return;
    }
    const prevName = this.fileToPluginName.get(fullPath);
    if (prevName && this.isDisabled(prevName)) return;
    if (saved !== undefined && await readFile(fullPath, "utf8") === saved) return;
    await this.reload(fullPath);
  }

  loadFile(fullPath: string): Promise<PluginStatus> {
    return this.enqueueOp(() => this.reload(fullPath));
  }

  private async reload(fullPath: string, keepDisabled = false): Promise<PluginStatus> {
    const absPath = resolve(fullPath);
    const result = basename(absPath) === "manifest.json"
      ? await this.importDirectory(dirname(absPath))
      : await this.importFile(absPath);
    if (!("setup" in result)) return result;
    // An explicit reload must not opt in a plugin whose new version dropped defaultDisabled.
    if (keepDisabled && !this.isDisabled(result.name)) {
      this.persistDisabled(new Set(this.disabled).add(result.name), result.name);
    }
    return this.mount(result, absPath);
  }

  private async mount(plugin: VidecyPlugin, path: string) {
    if (this.isDisabled(plugin.name)) {
      return this.kernel.markPluginDisabled(plugin.name, path, plugin.description, plugin.dependencies, undefined, plugin.defaultDisabled, plugin);
    }
    const status = await this.kernel.mountPlugin(plugin, path, {
      config: this.configs.get(plugin.name),
      canMount: () => {
        if (this.closed || this.isDisabled(plugin.name)) return false;
        const intent = this.pendingDisables.get(plugin.name);
        if (!intent || intent.error) return true;
        // Cancel the pending scope only if the queued disable can actually be persisted.
        try {
          this.persistDisabled(new Set(this.disabled).add(plugin.name), plugin.name);
          return false;
        } catch (error) {
          intent.error = toSafeError(error);
          return true;
        }
      },
    });
    if (status.status === "disabled" && !this.closed && this.isDisabled(plugin.name)) {
      return this.kernel.markPluginDisabled(plugin.name, path, plugin.description, plugin.dependencies, undefined, plugin.defaultDisabled, plugin);
    }
    return status;
  }

  private async importDirectory(pluginDir: string): Promise<VidecyPlugin | PluginStatus> {
    const absDir = resolve(pluginDir);
    const slug = basename(absDir);
    const manifestPath = join(absDir, "manifest.json");
    const prevName = this.fileToPluginName.get(manifestPath);
    this.conflicts.delete(manifestPath);
    let declaredName: string | undefined;
    let manifest: DirectoryPluginManifest | undefined;
    try {
      const raw = JSON.parse(await readFile(manifestPath, "utf8")) as unknown;
      manifest = validateDirectoryManifest(raw);
      declaredName = manifest.name;
      const entryPath = resolve(absDir, manifest.entry);
      if (!isPathInside(absDir, entryPath)) {
        throw new Error(`Entry "${manifest.entry}" escapes plugin directory "${slug}"`);
      }
      if (!(await Bun.file(entryPath).exists())) {
        throw new Error(`Entry file "${manifest.entry}" not found in "${slug}"`);
      }
      const ext = extname(entryPath).toLowerCase();
      let plugin: VidecyPlugin;
      if (PROMPT_EXTS.has(ext) && !manifest.runtime) {
        const content = await readFile(entryPath, "utf8");
        plugin = buildPromptPlugin(slug, manifest, content);
      } else if (VALID_EXTS.has(ext) && !manifest.runtime) {
        const specifier = `${pathToFileURL(entryPath).href}?v=${++this.reloadSeq}-${Date.now()}`;
        const mod = (await import(specifier)) as { default?: VidecyPlugin };
        const loaded = mod.default;
        if (!loaded || !localName(loaded.name)) {
          throw new Error(`Invalid local plugin export in "${slug}/${manifest.entry}"`);
        }
        if (loaded.name !== manifest.name) {
          throw new Error(`Plugin name mismatch: manifest has "${manifest.name}", entry exports "${loaded.name}"`);
        }
        plugin = loaded;
      } else {
        const runtimeCmd = resolveScriptRuntime(manifest.entry, manifest.runtime);
        if (runtimeCmd.length && !Bun.which(runtimeCmd[0])) {
          throw new Error(`Runtime "${runtimeCmd[0]}" not found in PATH for plugin "${manifest.name}"`);
        }
        plugin = buildScriptPlugin(slug, absDir, entryPath, manifest, runtimeCmd);
      }
      const snapshot = snapshotPlugin(plugin.name, plugin, manifest);
      const owner = this.owner(plugin.name);
      if (owner && owner !== manifestPath) {
        if (await Bun.file(owner).exists()) {
          this.conflicts.set(manifestPath, plugin.name);
          throw new Error(`Duplicate plugin "${plugin.name}" already owned by "${basename(owner)}"`);
        }
        await this.detach(owner);
      }
      if (prevName && prevName !== plugin.name) await this.detach(manifestPath);
      this.fileToPluginName.set(manifestPath, plugin.name);
      this.directoryEntries.set(plugin.name, entryPath);
      if (snapshot.readme) this.pluginReadme.set(plugin.name, snapshot.readme);
      else this.pluginReadme.delete(plugin.name);
      if (snapshot.defaultDisabled) this.defaultDisabledPlugins.add(plugin.name);
      else this.defaultDisabledPlugins.delete(plugin.name);
      return snapshot;
    } catch (err) {
      const message = toSafeError(err).message;
      let errorName = prevName ?? declaredName ?? `dir:${slug}`;
      while (this.owner(errorName) && this.owner(errorName) !== manifestPath) {
        errorName = `dir:${slug}:${errorName}`;
      }
      const previous = this.kernel.listPlugins().find(p => p.name === errorName);
      if (prevName) await this.detach(manifestPath);
      this.fileToPluginName.set(manifestPath, errorName);
      if (manifest) {
        this.directoryEntries.set(errorName, resolve(absDir, manifest.entry));
        if (manifest.readme) this.pluginReadme.set(errorName, manifest.readme);
      }
      const description = manifest?.description ?? previous?.description;
      if (this.isDisabled(errorName)) {
        return this.kernel.markPluginDisabled(errorName, manifestPath, description, previous?.dependencies, message,
          previous?.defaultDisabled, manifest ?? previous);
      }
      return this.kernel.recordPluginError(errorName, manifestPath, message, description, previous?.dependencies, manifest ?? previous);
    }
  }

  private async importFile(absPath: string): Promise<VidecyPlugin | PluginStatus> {
    const prevName = this.fileToPluginName.get(absPath);
    this.conflicts.delete(absPath);
    let declaredName: string | undefined;
    try {
      const specifier = `${pathToFileURL(absPath).href}?v=${++this.reloadSeq}-${Date.now()}`;
      const mod = (await import(specifier)) as { default?: VidecyPlugin };
      const plugin = mod.default;
      const name = plugin?.name;
      if (!plugin || !localName(name)) throw new Error(`Invalid local plugin name in "${basename(absPath)}"`);
      declaredName = name;
      const snapshot = snapshotPlugin(name, plugin);
      const owner = this.owner(name);
      if (owner && owner !== absPath) {
        if (await Bun.file(owner).exists()) {
          this.conflicts.set(absPath, name);
          throw new Error(`Duplicate plugin "${name}" already owned by "${basename(owner)}"`);
        }
        // Transfer the missing file's identity without deleting its persisted settings.
        await this.detach(owner);
      }
      if (prevName && prevName !== name) await this.detach(absPath);
      this.fileToPluginName.set(absPath, name);
      if (snapshot.readme) this.pluginReadme.set(name, snapshot.readme);
      else this.pluginReadme.delete(name);
      if (snapshot.defaultDisabled) this.defaultDisabledPlugins.add(name);
      else this.defaultDisabledPlugins.delete(name);
      return snapshot;
    } catch (err) {
      const message = toSafeError(err).message;
      const fallback = basename(absPath, extname(absPath)).replace(/^core:/, "file:");
      let errorName = prevName ?? declaredName ?? fallback;
      while (this.owner(errorName) && this.owner(errorName) !== absPath) errorName = "file:" + basename(absPath) + ":" + errorName;
      const previous = this.kernel.listPlugins().find(p => p.name === errorName);
      if (prevName) await this.detach(absPath);
      this.fileToPluginName.set(absPath, errorName);
      if (this.isDisabled(errorName)) {
        return this.kernel.markPluginDisabled(errorName, absPath, previous?.description, previous?.dependencies, message, previous?.defaultDisabled, previous);
      }
      return this.kernel.recordPluginError(errorName, absPath, message, previous?.description, previous?.dependencies, previous);
    }
  }

  async verifyPluginSource(
    filename: string,
    source: string,
    options?: { config?: unknown; timeoutMs?: number },
  ): Promise<PluginVerifyResult> {
    if (this.closed) throw new PluginHostError(503, "Plugin host closed");
    const config = options?.config;
    if (config !== undefined && (!isObject(config) || !isJson(config))) {
      throw new PluginHostError(400, "Config must be a JSON object");
    }
    const configSnapshot = structuredClone(config ?? {});
    const timeoutMs = options?.timeoutMs ?? 3000;
    const started = performance.now();
    const result: PluginVerifyResult = {
      ok: false, capabilities: {commands: [], presets: [], widgets: [], backends: [], routes: [], tools: []}, durationMs: 0,
    };
    const trimmed = filename.trim();
    if (!trimmed || basename(trimmed) !== trimmed || !this.isPluginFile(trimmed)) {
      result.error = `Invalid plugin filename "${trimmed}"`;
      result.durationMs = performance.now() - started;
      return result;
    }

    // Isolate registrations and files, not the process. Only run trusted local code.
    const tempKernel = new VidecyKernel({ disposeTimeoutMs: 1000 });
    const tempRoot = await mkdtemp(join(tmpdir(), "videcy-verify-"));
    let scope: PluginScope | undefined;
    try {
      const tempPath = await copyVerifySource(this.pluginsDir, trimmed, source, tempRoot);
      const specifier = `${pathToFileURL(tempPath).href}?v=${++this.reloadSeq}-${Date.now()}`;
      const loading = import(specifier);
      const mod = await verifyWithin(loading, "import", timeoutMs).catch(error => {
        // A timed-out top-level await can still populate Bun's module cache later.
        const clear = () => clearVerifyCache(tempRoot);
        void loading.then(clear, clear);
        throw error;
      });
      const plugin = mod.default as VidecyPlugin | undefined;
      const name = plugin?.name;
      if (!plugin || !localName(name)) throw new Error('Invalid local plugin name (empty or reserved "core:" prefix)');
      const snapshot = snapshotPlugin(name, plugin);
      const { description, dependencies } = snapshot;
      if (description !== undefined && typeof description !== "string") throw new Error("Invalid plugin description");
      if (dependencies !== undefined && (!Array.isArray(dependencies) ||
        !dependencies.every(d => typeof d === "string" && d.trim()))) {
        throw new Error("Plugin dependencies must be an array of non-empty strings");
      }
      Object.assign(result, {pluginName: name, description, dependencies});
      const direct = [...new Set(dependencies)];
      if (direct.includes(name)) throw new Error(`Plugin "${name}" cannot depend on itself`);
      const live = new Map(this.kernel.listPlugins().map(p => [p.name, p]));
      const reachable = new Set(direct);
      for (const dep of reachable) {
        if (dep === name) throw new Error(`Circular dependency involving "${name}"`);
        const status = live.get(dep);
        if (status?.status === "loaded") {
          for (const child of status.dependencies ?? []) reachable.add(child);
        }
      }
      const missing = direct.filter(dep => live.get(dep)?.status !== "loaded");
      if (missing.length) result.missingDependencies = missing;
      for (const dep of direct) await tempKernel.mountPlugin({name: dep, setup() {}});

      // Own the draft scope so rollback errors remain visible alongside setup failures.
      scope = new PluginScope(name);
      const ctx = tempKernel.createContext(scope, configSnapshot);
      await verifyWithin(Promise.resolve(snapshot.setup(ctx)), "setup", timeoutMs);
      result.disposablesCount = scope.size;
      result.capabilities = {
        commands: tempKernel.listCommands().map(c => c.name),
        presets: tempKernel.listPresets().map(p => p.id),
        widgets: tempKernel.listWidgets().map(w => w.id),
        backends: (await verifyWithin(tempKernel.listBackends(), "backend.available", timeoutMs)).map(b => b.id),
        routes: tempKernel.listRoutes().map(r => `${r.method} ${r.fullPath}`),
        tools: tempKernel.listTools().map(t => t.name),
      };
      result.ok = true;
    } catch (error) {
      result.error = toSafeError(error).message;
    } finally {
      try {
        if (scope) {
          const errors = await scope.dispose(1000);
          if (errors.length) {
            result.ok = false;
            result.error = [result.error, ...errors.map(e => `Dispose failed: ${e.message}`)].filter(Boolean).join("\n");
          }
        }
        await tempKernel.disposeAll(1000);
      } finally {
        clearVerifyCache(tempRoot);
        await rm(tempRoot, {recursive: true, force: true});
      }
    }
    result.durationMs = performance.now() - started;
    return result;
  }

  private async detach(path: string) {
    const name = this.fileToPluginName.get(path);
    if (!name || this.owner(name) !== path) return;
    this.fileToPluginName.delete(path);
    this.pluginReadme.delete(name);
    this.directoryEntries.delete(name);
    if (this.kernel.listPlugins().some(p => p.name === name && p.filePath === path)) {
      await this.kernel.unmountPlugin(name);
    }
  }

  async readPluginSource(filename: string): Promise<{ filename: string; path: string; source: string }> {
    const safeName = basename(filename);
    const fullPath = join(this.pluginsDir, safeName);
    const source = await readFile(fullPath, "utf8");
    return { filename: safeName, path: fullPath, source };
  }

  async listPluginFiles(): Promise<Array<{ filename: string; path: string; pluginName?: string }>> {
    await mkdir(this.pluginsDir, { recursive: true });
    const entries = await readdir(this.pluginsDir, { withFileTypes: true });
    return entries
      .filter((e) => e.isFile() && this.isPluginFile(e.name))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((e) => {
        const fullPath = resolve(this.pluginsDir, e.name);
        return {
          filename: e.name,
          path: fullPath,
          pluginName: this.fileToPluginName.get(fullPath),
        };
      });
  }

  /**
   * Self-extending write-and-reload loop: saves source, hot-reloads immediately,
   * and if rollbackOnError is true, restores the previous working version on failure.
   */
  saveAndReloadPlugin(
    filename: string,
    source: string,
    options: { rollbackOnError?: boolean } = {},
  ): Promise<{ status: PluginStatus; rolledBack: boolean; path: string }> {
    return this.enqueueOp(() => this.save(filename, source, options.rollbackOnError));
  }

  private async save(filename: string, source: string, rollbackOnError?: boolean) {
    const safeName = writablePluginName(filename);
    if (!this.isPluginFile(safeName)) {
      throw new Error(`Invalid plugin filename "${safeName}". Must end with .ts or .js.`);
    }
    const fullPath = resolve(this.pluginsDir, safeName);
    const entry = lstatSync(fullPath, { throwIfNoEntry: false });
    if (entry && (!entry.isFile() || entry.nlink !== 1))
      throw new PluginHostError(403, "不能通过链接覆盖插件文件");
    const backup = entry ? await readFile(fullPath, "utf8") : null;

    await writeFile(fullPath, source, "utf8");
    if (this.watcher) this.savedSources.set(fullPath, source);
    const status = await this.reload(fullPath);

    if (status.error && rollbackOnError) {
      const current = await Bun.file(fullPath).exists() ? await readFile(fullPath, "utf8") : null;
      if (current !== source) {
        if (current === null) await this.forgetFile(fullPath);
        else {
          if (this.watcher) this.savedSources.set(fullPath, current);
          await this.reload(fullPath);
        }
        return { status, rolledBack: false, path: fullPath };
      }
      if (backup !== null) {
        await writeFile(fullPath, backup, "utf8");
        if (this.watcher) this.savedSources.set(fullPath, backup);
        await this.reload(fullPath);
      } else {
        await unlink(fullPath);
        this.conflicts.delete(fullPath);
        await this.detach(fullPath);
      }
      return { status, rolledBack: true, path: fullPath };
    }

    return { status, rolledBack: false, path: fullPath };
  }

  async listDirectoryPlugins(): Promise<DirectoryPluginEntry[]> {
    const dirs = [resolve(this.pluginsDir)];
    if (this.userPluginsDir !== dirs[0]) dirs.push(this.userPluginsDir);
    const seen = new Map<string, DirectoryPluginEntry>();
    for (const root of dirs) {
      await mkdir(root, { recursive: true });
      const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (!entry.isDirectory() || !DIR_SLUG_RE.test(entry.name)) continue;
        const dir = resolve(root, entry.name);
        const manifestPath = join(dir, "manifest.json");
        if (!(await Bun.file(manifestPath).exists())) continue;
        let manifest: DirectoryPluginManifest | undefined;
        try {
          manifest = validateDirectoryManifest(JSON.parse(await readFile(manifestPath, "utf8")));
        } catch {}
        const files = await listRelativeFiles(dir);
        seen.set(entry.name, {
          slug: entry.name,
          dir,
          manifestPath,
          manifest,
          pluginName: this.fileToPluginName.get(manifestPath) ?? manifest?.name,
          files,
        });
      }
    }
    return Array.from(seen.values()).sort((a, b) => a.slug.localeCompare(b.slug));
  }

  async readDirectoryPlugin(slug: string): Promise<{
    slug: string;
    dir: string;
    manifest: DirectoryPluginManifest;
    files: Record<string, string>;
  }> {
    if (!DIR_SLUG_RE.test(slug)) throw new PluginHostError(400, `Invalid directory plugin slug "${slug}"`);
    const candidates = [resolve(this.userPluginsDir, slug)];
    const fallback = resolve(this.pluginsDir, slug);
    if (fallback !== candidates[0]) candidates.push(fallback);
    let targetDir: string | undefined;
    for (const dir of candidates) {
      if (await Bun.file(join(dir, "manifest.json")).exists()) {
        targetDir = dir;
        break;
      }
    }
    if (!targetDir) throw new PluginHostError(404, `Directory plugin "${slug}" not found`);
    const manifest = validateDirectoryManifest(JSON.parse(await readFile(join(targetDir, "manifest.json"), "utf8")));
    const relFiles = await listRelativeFiles(targetDir);
    const files: Record<string, string> = {};
    for (const rel of relFiles) {
      if (rel === "manifest.json") continue;
      files[rel] = await readFile(join(targetDir, rel), "utf8");
    }
    return { slug, dir: targetDir, manifest, files };
  }

  async verifyDirectoryPlugin(
    slug: string,
    manifestInput: DirectoryPluginManifest,
    files: Record<string, string>,
    options?: { config?: unknown; timeoutMs?: number },
  ): Promise<PluginVerifyResult> {
    if (this.closed) throw new PluginHostError(503, "Plugin host closed");
    const config = options?.config;
    if (config !== undefined && (!isObject(config) || !isJson(config))) {
      throw new PluginHostError(400, "Config must be a JSON object");
    }
    const configSnapshot = structuredClone(config ?? {});
    const timeoutMs = options?.timeoutMs ?? 3000;
    const started = performance.now();
    const result: PluginVerifyResult = {
      ok: false,
      capabilities: { commands: [], presets: [], widgets: [], backends: [], routes: [], tools: [] },
      durationMs: 0,
    };
    if (!DIR_SLUG_RE.test(slug)) {
      result.error = `Invalid directory plugin slug "${slug}"`;
      result.durationMs = performance.now() - started;
      return result;
    }

    const tempKernel = new VidecyKernel({ disposeTimeoutMs: 1000 });
    const tempRoot = await mkdtemp(join(tmpdir(), "videcy-dir-verify-"));
    let scope: PluginScope | undefined;
    try {
      const manifest = validateDirectoryManifest(manifestInput);
      const pluginDir = join(tempRoot, slug);
      await mkdir(pluginDir, { recursive: true });
      await writeFile(join(pluginDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
      if (!isObject(files)) throw new Error("files must be a record of relative path -> content");
      for (const [relRaw, content] of Object.entries(files)) {
        if (typeof content !== "string") throw new Error(`File "${relRaw}" content must be a string`);
        const rel = validateSafeRelPath(relRaw, "file path");
        if (rel === "manifest.json") continue;
        const dest = resolve(pluginDir, rel);
        if (!isPathInside(pluginDir, dest)) throw new Error(`File "${relRaw}" escapes plugin directory`);
        await mkdir(dirname(dest), { recursive: true });
        await writeFile(dest, content, "utf8");
      }
      const entryPath = resolve(pluginDir, manifest.entry);
      if (!(await Bun.file(entryPath).exists())) {
        throw new Error(`Entry file "${manifest.entry}" is missing from files`);
      }

      const ext = extname(entryPath).toLowerCase();
      let plugin: VidecyPlugin;
      if (PROMPT_EXTS.has(ext) && !manifest.runtime) {
        plugin = buildPromptPlugin(slug, manifest, await readFile(entryPath, "utf8"));
      } else if (VALID_EXTS.has(ext) && !manifest.runtime) {
        const tempPlugins = join(tempRoot, basename(resolve(this.pluginsDir)));
        const copyTarget = join(tempPlugins, slug, manifest.entry);
        await mkdir(dirname(copyTarget), { recursive: true });
        await cp(pluginDir, join(tempPlugins, slug), { recursive: true });
        const specifier = `${pathToFileURL(copyTarget).href}?v=${++this.reloadSeq}-${Date.now()}`;
        const loading = import(specifier);
        const mod = await verifyWithin(loading, "import", timeoutMs).catch(error => {
          const clear = () => clearVerifyCache(tempRoot);
          void loading.then(clear, clear);
          throw error;
        });
        const loaded = mod.default as VidecyPlugin | undefined;
        if (!loaded || !localName(loaded.name)) throw new Error('Invalid local plugin name (empty or reserved "core:" prefix)');
        if (loaded.name !== manifest.name) {
          throw new Error(`Plugin name mismatch: manifest has "${manifest.name}", entry exports "${loaded.name}"`);
        }
        plugin = loaded;
      } else {
        const runtimeCmd = resolveScriptRuntime(manifest.entry, manifest.runtime);
        if (runtimeCmd.length && !Bun.which(runtimeCmd[0])) {
          throw new Error(`Runtime "${runtimeCmd[0]}" not found in PATH`);
        }
        plugin = buildScriptPlugin(slug, pluginDir, entryPath, manifest, runtimeCmd);
      }

      const snapshot = snapshotPlugin(plugin.name, plugin, manifest);
      Object.assign(result, {
        pluginName: snapshot.name,
        description: snapshot.description,
        dependencies: snapshot.dependencies,
      });
      const direct = [...new Set(snapshot.dependencies ?? [])];
      for (const dep of direct) await tempKernel.mountPlugin({ name: dep, setup() {} });

      scope = new PluginScope(snapshot.name);
      const ctx = tempKernel.createContext(scope, configSnapshot);
      await verifyWithin(Promise.resolve(snapshot.setup(ctx)), "setup", timeoutMs);
      result.disposablesCount = scope.size;
      result.capabilities = {
        commands: tempKernel.listCommands().map(c => c.name),
        presets: tempKernel.listPresets().map(p => p.id),
        widgets: tempKernel.listWidgets().map(w => w.id),
        backends: (await verifyWithin(tempKernel.listBackends(), "backend.available", timeoutMs)).map(b => b.id),
        routes: tempKernel.listRoutes().map(r => `${r.method} ${r.fullPath}`),
        tools: tempKernel.listTools().map(t => t.name),
      };
      result.ok = true;
    } catch (error) {
      result.error = toSafeError(error).message;
    } finally {
      try {
        if (scope) {
          const errors = await scope.dispose(1000);
          if (errors.length) {
            result.ok = false;
            result.error = [result.error, ...errors.map(e => `Dispose failed: ${e.message}`)].filter(Boolean).join("\n");
          }
        }
        await tempKernel.disposeAll(1000);
      } finally {
        clearVerifyCache(tempRoot);
        await rm(tempRoot, { recursive: true, force: true });
      }
    }
    result.durationMs = performance.now() - started;
    return result;
  }

  saveDirectoryPlugin(
    slug: string,
    manifestInput: DirectoryPluginManifest,
    files: Record<string, string>,
    options: { rollbackOnError?: boolean } = {},
  ): Promise<{ status: PluginStatus; rolledBack: boolean; dir: string }> {
    return this.enqueueOp(async () => {
      if (!DIR_SLUG_RE.test(slug)) throw new PluginHostError(400, `Invalid directory plugin slug "${slug}"`);
      const manifest = validateDirectoryManifest(manifestInput);
      if (!isObject(files)) throw new PluginHostError(400, "files must be a record of relative path -> content");
      const validatedFiles: Array<[string, string]> = [];
      for (const [relRaw, content] of Object.entries(files)) {
        if (typeof content !== "string") throw new PluginHostError(400, `File "${relRaw}" content must be a string`);
        const rel = validateSafeRelPath(relRaw, "file path");
        if (rel === "manifest.json") continue;
        validatedFiles.push([rel, content]);
      }

      await mkdir(this.userPluginsDir, { recursive: true });
      const targetDir = resolve(this.userPluginsDir, slug);
      const manifestPath = join(targetDir, "manifest.json");
      const existed = Boolean(lstatSync(targetDir, { throwIfNoEntry: false }));
      const backupRoot = existed ? await mkdtemp(join(tmpdir(), "videcy-dir-backup-")) : null;
      const backupDir = backupRoot ? join(backupRoot, slug) : null;
      try {
        if (existed && backupDir) {
          await cp(targetDir, backupDir, { recursive: true });
          // Remove stale files while preserving .data directory if present.
          const existing = await readdir(targetDir, { withFileTypes: true });
          for (const entry of existing) {
            if (entry.name === ".data") continue;
            await rm(join(targetDir, entry.name), { recursive: true, force: true });
          }
        } else {
          await mkdir(targetDir, { recursive: true });
        }

        await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
        for (const [rel, content] of validatedFiles) {
          const dest = resolve(targetDir, rel);
          if (!isPathInside(targetDir, dest)) throw new PluginHostError(400, `File "${rel}" escapes plugin directory`);
          await mkdir(dirname(dest), { recursive: true });
          await writeFile(dest, content, "utf8");
        }

        const status = await this.reload(manifestPath);
        if (status.error && options.rollbackOnError) {
          await rm(targetDir, { recursive: true, force: true });
          if (existed && backupDir) {
            await cp(backupDir, targetDir, { recursive: true });
            await this.reload(manifestPath);
          } else {
            this.conflicts.delete(manifestPath);
            await this.detach(manifestPath);
          }
          return { status, rolledBack: true, dir: targetDir };
        }
        return { status, rolledBack: false, dir: targetDir };
      } finally {
        if (backupRoot) await rm(backupRoot, { recursive: true, force: true });
      }
    });
  }

  deleteDirectoryPlugin(slug: string): Promise<void> {
    return this.enqueueOp(async () => {
      if (!DIR_SLUG_RE.test(slug)) throw new PluginHostError(400, `Invalid directory plugin slug "${slug}"`);
      const targetDir = resolve(this.userPluginsDir, slug);
      const manifestPath = join(targetDir, "manifest.json");
      const name = this.fileToPluginName.get(manifestPath);
      if (!name || this.resolvePluginOpenTarget(name).filePath !== manifestPath)
        throw new PluginHostError(403, "Not a registered user plugin directory");
      await rm(targetDir, { recursive: true, force: true });
      await this.forgetFile(manifestPath);
    });
  }

  deletePlugin(filename: string): Promise<void> {
    return this.enqueueOp(async () => {
      const fullPath = resolve(this.pluginsDir, writablePluginName(filename));
      const backup = await Bun.file(fullPath).exists() ? await readFile(fullPath) : null;
      if (backup) await unlink(fullPath);
      try {
        await this.forgetFile(fullPath);
      } catch (error) {
        if (backup && !(await Bun.file(fullPath).exists())) {
          await writeFile(fullPath, backup, {flag:"wx"});
          if (this.watcher) this.savedSources.set(fullPath, backup.toString("utf8"));
        }
        throw error;
      }
    });
  }

  private async forgetFile(fullPath: string): Promise<void> {
    this.savedSources.delete(fullPath);
    const name = this.fileToPluginName.get(fullPath);
    if (!name || this.owner(name) !== fullPath) return;
    const disabled = new Set(this.disabled);
    const configs = new Map(this.configs);
    const changes: Record<string, unknown> = {};
    const enabled = new Set(this.enabledOverrides);
    if (enabled.delete(name)) changes["plugins:enabled"] = [...enabled];
    if (disabled.delete(name)) changes["plugins:disabled"] = [...disabled];
    if (configs.delete(name)) changes["plugins:configs"] = Object.fromEntries(configs);
    if (Object.keys(changes).length) this.store?.setSettings(changes);
    this.defaultDisabledPlugins.delete(name);
    this.enabledOverrides = enabled;
    this.disabled = disabled;
    this.configs = configs;
    this.conflicts.delete(fullPath);
    await this.detach(fullPath);
  }
}
