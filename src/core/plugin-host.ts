import { lstatSync, watch, type FSWatcher } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import type { PluginStatus, PluginVerifyResult, VidecyPlugin } from "./types";
import type { SessionStore } from "./store";
import { PluginScope, toSafeError, VidecyKernel } from "./kernel";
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
  "workspace-runner.ts",
  "workspace-tools.ts",
  "workspace-widget.ts",
]);

const VALID_EXTS = new Set([".ts", ".js", ".mts", ".mjs"]);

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

function snapshotPlugin(name: string, plugin: VidecyPlugin) {
  const { setup, description, dependencies } = plugin;
  if (typeof setup !== "function") throw new Error(`Plugin "${name}" must export setup(ctx)`);
  const deps = Array.isArray(dependencies) ? [...dependencies] : dependencies;
  if (Array.isArray(deps)) Object.freeze(deps);
  return Object.freeze({
    name,
    description,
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
  private readonly fileToPluginName = new Map<string, string>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private watcher: FSWatcher | null = null;
  private reloadSeq = 0;
  private closed = false;
  private tail = Promise.resolve();
  private readonly pendingDisables = new Map<string, { error?: Error }>();
  private readonly conflicts = new Map<string, string>();
  private readonly savedSources = new Map<string, string>();

  constructor(
    private readonly kernel: VidecyKernel,
    public readonly pluginsDir: string,
    private readonly store?: SessionStore,
  ) {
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
      return this.kernel.markPluginDisabled(name, filePath, previous?.description, previous?.dependencies, undefined, previous?.defaultDisabled);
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
    const entries = await readdir(this.pluginsDir, { withFileTypes: true });
    const statuses: PluginStatus[] = [];
    const paths = new Map<VidecyPlugin, string>();
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isFile() || !this.isPluginFile(entry.name)) continue;
      const path = resolve(this.pluginsDir, entry.name);
      const result = await this.importFile(path);
      if ("setup" in result) paths.set(result, path);
      else statuses.push(result);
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
        `Circular dependency involving "${plugin.name}"`, plugin.description, plugin.dependencies));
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

  private async reload(fullPath: string): Promise<PluginStatus> {
    const absPath = resolve(fullPath);
    const result = await this.importFile(absPath);
    return "setup" in result ? this.mount(result, absPath) : result;
  }

  private async mount(plugin: VidecyPlugin, path: string) {
    if (this.isDisabled(plugin.name)) {
      return this.kernel.markPluginDisabled(plugin.name, path, plugin.description, plugin.dependencies, undefined, plugin.defaultDisabled);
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
      return this.kernel.markPluginDisabled(plugin.name, path, plugin.description, plugin.dependencies, undefined, plugin.defaultDisabled);
    }
    return status;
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
        return this.kernel.markPluginDisabled(errorName, absPath, previous?.description, previous?.dependencies, message);
      }
      return this.kernel.recordPluginError(errorName, absPath, message);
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
