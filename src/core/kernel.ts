import type { SecuritySettings } from "./types";
import { omitImageData, snapshotToolInput, redactText, redactToolFields, redactToolOutput } from "./redaction";
import { applyToolEvent, mergeUsage } from "./context";
import type {
  AfterRunContext,
  MessageTraceMeta,
  MemoryService,
  AgentBackend,
  AgentPreset,
  Disposable,
  HttpMethod,
  KernelEventMap,
  KernelView,
  PluginContext,
  PluginRoute,
  PluginStatus,
  PluginMetadata,
  PluginHookSummary,
  PluginWidget,
  RegisteredPluginRoute,
  RunHookContext,
  RunRequest,
  SecretsService,
  SlashCommand,
  ToolDefinition,
  ToolExecutionContext,
  ToolExecutionResult,
  ToolMetadata,
  UnifiedEvent,
  VidecyPlugin,
} from "./types";

const ALLOWED_HTTP_METHODS = new Set<HttpMethod>(["GET", "POST", "PUT", "PATCH", "DELETE"]);
const VALID_PLUGIN_ROUTE_NAMESPACE = /^[a-zA-Z0-9._:@-]+$/;
const VALID_ROUTE_PATH = /^\/[a-zA-Z0-9._~/-]+$/;
const VALID_TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/;
const MAX_TOOL_OUTPUT_CHARS = 200_000;

interface RegisteredTool extends ToolMetadata {
  execute: ToolDefinition["execute"];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
}

export function pluginMetadata(input: PluginMetadata): PluginMetadata {
  const result: PluginMetadata = {};
  for (const key of ["displayName", "version", "author", "category", "icon"] as const) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) result[key] = value.trim();
  }
  if (isPlainObject(input.links)) {
    for (const key of ["homepage", "repository", "docs", "issues"] as const) {
      const value = input.links[key];
      if (typeof value === "string" && value.trim()) (result.links ??= {})[key] = value.trim();
    }
  }
  return result;
}

function normalizeToolDefinition(pluginName: string, tool: ToolDefinition): RegisteredTool {
  if (!tool || typeof tool !== "object") {
    throw new Error("Invalid tool definition");
  }
  if (typeof tool.name !== "string" || !VALID_TOOL_NAME.test(tool.name)) {
    throw new Error(`Invalid tool name: "${String(tool.name)}"`);
  }
  if (typeof tool.description !== "string" || !tool.description.trim()) {
    throw new Error(`Tool "${tool.name}" description must be a non-empty string`);
  }
  if (!isPlainObject(tool.parameters) || tool.parameters.type !== "object") {
    throw new Error(`Tool "${tool.name}" parameters must be a JSON Schema object with type "object"`);
  }
  if (typeof tool.execute !== "function") {
    throw new Error(`Tool "${tool.name}" execute must be a function`);
  }
  if (tool.timeoutMs !== undefined && (typeof tool.timeoutMs !== "number" || !Number.isFinite(tool.timeoutMs) || tool.timeoutMs <= 0)) {
    throw new Error(`Tool "${tool.name}" timeoutMs must be a positive finite number`);
  }
  return {
    pluginName,
    name: tool.name,
    description: tool.description,
    parameters: structuredClone(tool.parameters),
    ...(tool.timeoutMs !== undefined ? { timeoutMs: tool.timeoutMs } : {}),
    execute: tool.execute,
  };
}

function capToolOutput(result: ToolExecutionResult): ToolExecutionResult {
  if (result.output.length <= MAX_TOOL_OUTPUT_CHARS) return result;
  return {
    output: result.output.slice(0, MAX_TOOL_OUTPUT_CHARS) + "\n...[truncated]",
    isError: result.isError,
  };
}

function normalizePluginRoute(pluginName: string, route: PluginRoute): RegisteredPluginRoute {
  if (!VALID_PLUGIN_ROUTE_NAMESPACE.test(pluginName) || pluginName === "." || pluginName === "..") {
    throw new Error(`Invalid plugin namespace for route: "${pluginName}"`);
  }
  if (!route || typeof route !== "object") {
    throw new Error("Invalid plugin route definition");
  }
  const rawMethod = typeof route.method === "string" ? route.method.trim().toUpperCase() : "";
  if (!ALLOWED_HTTP_METHODS.has(rawMethod as HttpMethod)) {
    throw new Error(`Invalid route HTTP method: "${String(route.method)}"`);
  }
  const method = rawMethod as HttpMethod;
  if (typeof route.path !== "string" || !route.path.length) {
    throw new Error("Route path must be a non-empty string");
  }
  if (/[?#\\\s]/.test(route.path) || route.path.includes("//")) {
    throw new Error(`Invalid route path: "${route.path}"`);
  }
  let normalizedPath = route.path.startsWith("/") ? route.path : "/" + route.path;
  if (normalizedPath.length > 1 && normalizedPath.endsWith("/")) {
    normalizedPath = normalizedPath.slice(0, -1);
  }
  if (!VALID_ROUTE_PATH.test(normalizedPath) || normalizedPath.includes("//")) {
    throw new Error(`Invalid route path: "${route.path}"`);
  }
  const segments = normalizedPath.slice(1).split("/");
  if (segments.length === 0 || segments.some((seg) => !seg || seg === "." || seg === "..")) {
    throw new Error(`Invalid route path segments: "${route.path}"`);
  }
  if (typeof route.handler !== "function") {
    throw new Error(`Route "${method} ${normalizedPath}" handler must be a function`);
  }
  return {
    pluginName,
    method,
    path: normalizedPath,
    fullPath: `/api/ext/${["user:personal-agent","user:channel-bridge","user:local-skills","user:mcp-client","user:people-notes","user:image-gen","user:memory-maintenance"].includes(pluginName) ? pluginName.slice(5) : pluginName}${normalizedPath}`,
    handler: route.handler,
  };
}

function validDependencies(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(d => typeof d === "string" && d.trim().length > 0);
}

export function toSafeError(err: unknown): Error {
  try {
    if (err instanceof Error) return err;
    return new Error(String(err));
  } catch {
    return new Error("Unknown non-stringifiable error");
  }
}

interface RegistrationStage {
  checks: Array<() => void>;
  writes: Array<() => void>;
  committed: boolean;
}

interface HookEntry<T> {
  pluginName: string;
  priority: number;
  fn: (ctx: T) => void | Promise<void>;
}

/**
 * Cordis-inspired disposable scope: every resource registered by a plugin
 * is bound to its scope and automatically torn down in LIFO order on reload/unload.
 */
export class PluginScope {
  private readonly disposables: Disposable[] = [];
  private disposed = false;

  constructor(public readonly name: string) {}

  add(disposable: Disposable): void {
    if (this.disposed) {
      const report = (error: unknown) => console.error(`Late cleanup failed for "${this.name}"`, error);
      try {
        void Promise.resolve(disposable()).catch(report);
      } catch (error) {
        report(error);
      }
      return;
    }
    this.disposables.push(disposable);
  }

  remove(disposable: Disposable): void {
    const idx = this.disposables.lastIndexOf(disposable);
    if (idx >= 0) this.disposables.splice(idx, 1);
  }

  get size(): number {
    return this.disposables.length;
  }

  async dispose(timeoutMs = 5000): Promise<Error[]> {
    if (this.disposed) return [];
    this.disposed = true;
    const errors: Error[] = [];
    while (this.disposables.length > 0) {
      const fn = this.disposables.pop()!;
      try {
        const result = fn();
        if (!result || typeof result.then !== "function") continue;
        const work = Promise.resolve(result);
        work.catch(() => {}); // A timed-out cleanup may still reject later.
        let timer: ReturnType<typeof setTimeout>;
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Plugin "${this.name}" disposal timed out after ${timeoutMs}ms`)), timeoutMs);
        });
        try {
          await Promise.race([work, timeout]);
        } finally {
          clearTimeout(timer!);
        }
      } catch (err) {
        errors.push(toSafeError(err));
      }
    }
    return errors;
  }
}

export function isMutatingTool(name: string) {
  return name.startsWith("mcp__") || ["people_save","image_generate","workspace_hashline_edit","workspace_write_file","workspace_run_command","plugin_forge_install","plugin_forge_dir_install","plugin_forge_dir_delete","plugin_forge_git_rollback","plugin_forge_git_sync","lead_spawn","lead_send"].includes(name);
}

export function isHighRiskToolCall(name: string, args: unknown) {
  if (!isPlainObject(args)) return true;
  if (name === "workspace_run_command")
    return (
      typeof args.command !== "string" ||
      !/^git\s+status(?:\s+(?:-s|-b|--short|--branch|--porcelain))*$/.test(args.command.trim())
    );
  if(name==="workspace_hashline_edit")return true;
  if (name === "workspace_write_file")
    return (
      typeof args.path !== "string" ||
      /(^|[\\/])(\.|package\.json$|.*lock(?:\.json)?$|dockerfile$|makefile$|.*\.(?:sh|bat|cmd|ps1|exe)$)/i.test(
        args.path.trim(),
      )
    );
  return isMutatingTool(name);
}

interface KernelOptions {
  getToolPolicy?:()=>ReturnType<import("./run-manager").RunManager["currentToolPolicy"]>;
  getAgentsPolicy?:()=>Pick<import("./types").AgentsSettings,"enabled"|"subAgentsEnabled">;
  isWorkspaceUntrusted?:(cwd:string)=>boolean;
  hookRunner?:import("./hooks").HookRunner;
  disposeTimeoutMs?: number;
  getRedactionValues?: () => readonly string[];
  getToolApprovalPolicy?: () => Pick<SecuritySettings,"defaultToolMode"|"autoApproveTools">&{highRiskOnly?:boolean};
  requestToolApproval?: (req: { sessionId:string; toolName:string; inputSummary:string; signal:AbortSignal }) => Promise<boolean>;
}

export class VidecyKernel implements KernelView {
  private readonly backends = new Map<string, AgentBackend>();
  private readonly presets = new Map<string, AgentPreset>();
  private readonly commands = new Map<string, SlashCommand>();
  private readonly widgets = new Map<string, PluginWidget>();
  private readonly presetOwners = new Map<string, string>();
  private readonly commandOwners = new Map<string, string>();
  private readonly widgetOwners = new Map<string, string>();
  private readonly routes = new Map<string, RegisteredPluginRoute>();
  private readonly tools = new Map<string, RegisteredTool>();
  private readonly services = new Map<string, unknown>();
  private readonly scopes = new Map<string, PluginScope>();
  private readonly mounting = new Map<string, { scope: PluginScope; cancelled: boolean }>();
  private readonly pluginStatuses = new Map<string, PluginStatus>();
  private readonly beforeRunHooks: Array<HookEntry<RunHookContext>> = [];
  private readonly afterRunHooks: Array<HookEntry<AfterRunContext>> = [];
  private readonly listeners = new Map<
    keyof KernelEventMap,
    Set<(payload: never) => void>
  >();

  private readonly disposeTimeoutMs: number;

  private readonly getRedactionValues: () => readonly string[];

  constructor(private readonly options: KernelOptions = {}) {
    this.getRedactionValues = options?.getRedactionValues ??
      (() => this.getService<SecretsService>("secrets")?.getRedactionValues() ?? []);
    this.disposeTimeoutMs = options?.disposeTimeoutMs ?? 5000;
  }

  emitEvent<K extends keyof KernelEventMap>(event: K, payload: KernelEventMap[K]): void {
    const handlers = this.listeners.get(event);
    if (!handlers) return;
    for (const handler of handlers) {
      try {
        (handler as (p: KernelEventMap[K]) => void)(payload);
      } catch {
        // Isolate listener failures so a faulty plugin cannot break kernel events
      }
    }
  }

  on<K extends keyof KernelEventMap>(
    event: K,
    handler: (payload: KernelEventMap[K]) => void,
  ): Disposable {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(handler as (payload: never) => void);
    return () => {
      set?.delete(handler as (payload: never) => void);
    };
  }

  createContext(scope: PluginScope, config: Record<string, unknown> = {}, stage?: RegistrationStage): PluginContext {
    const baseConfig = structuredClone(config);
    const owned = new Set<string>();
    const localServices = new Map<string, unknown>();
    function publish(write: () => void) {
      if (stage && !stage.committed) stage.writes.push(write);
      else write();
    }
    function register<T>(
      kind: string,
      registry: Map<string, T>,
      key: string,
      value: T,
      owners?: Map<string, string>,
    ) {
      const id = kind + ":" + key;
      const first = !owned.has(id);
      let active = true;
      if (first) {
        const check = () => {
          if (active && registry.has(key)) throw new Error(`Duplicate ${kind}: ${key}`);
        };
        check();
        if (stage && !stage.committed) stage.checks.push(check);
      } else if (kind === "preset" || kind === "route") {
        throw new Error(`Duplicate ${kind}: ${key}`);
      }
      publish(() => {
        if (!active) return;
        registry.set(key, value);
        owners?.set(key, scope.name);
      });
      if (!first) return;
      owned.add(id);
      const dispose = () => {
        if (!active) return;
        active = false;
        scope.remove(dispose);
        owned.delete(id);
        if (!stage || stage.committed) {
          registry.delete(key);
          owners?.delete(key);
        }
      };
      scope.add(dispose);
      return dispose;
    }
    return {
      pluginName: scope.name,
      kernel: this,
      getConfig: <T>() => structuredClone(baseConfig) as T,
      effect: (fn) => {
        const cleanup = fn();
        if (typeof cleanup === "function") {
          scope.add(cleanup);
        }
      },
      registerBackend: (record) => {
        const id = "backend:" + record.id;
        if (owned.has(id) || this.backends.has(record.id)) {
          throw new Error(`Duplicate backend: ${record.id}`);
        }
        let active = true;
        const check = () => {
          if (!active) return;
          if (this.backends.has(record.id)) throw new Error(`Duplicate backend: ${record.id}`);
        };
        const write = () => {
          if (!active) return;
          this.backends.set(record.id, record);
        };
        if (stage && !stage.committed) {
          stage.checks.push(check);
          stage.writes.push(write);
        } else {
          write();
        }
        owned.add(id);
        const dispose: Disposable = () => {
          if (!active) return;
          active = false;
          owned.delete(id);
          scope.remove(dispose);
          if (this.backends.get(record.id) === record) {
            this.backends.delete(record.id);
          }
        };
        scope.add(dispose);
        return dispose;
      },
      registerPreset: (preset) => {
        if (!preset.id.trim() || this.presets.has(preset.id)) {
          throw new Error("Invalid or duplicate preset: " + preset.id);
        }
        if (preset.model && !preset.backendId) throw new Error("Model requires a backend");
        return register("preset", this.presets, preset.id, preset, this.presetOwners)!;
      },
      registerCommand: (command) => {
        const key = command.name.replace(/^\//, "");
        register("command", this.commands, key, { ...command, name: key }, this.commandOwners);
      },
      registerWidget: widget => register("widget", this.widgets, widget.id, widget, this.widgetOwners),
      registerRoute: (route) => {
        const record = normalizePluginRoute(scope.name, route);
        register("route", this.routes, `${record.method} ${record.fullPath}`, record);
      },
      registerTool: (tool) => {
        const record = normalizeToolDefinition(scope.name, tool);
        const id = "tool:" + record.name;
        if (owned.has(id) || this.tools.has(record.name)) {
          throw new Error(`Duplicate tool: ${record.name}`);
        }
        let active = true;
        const check = () => {
          if (!active) return;
          if (this.tools.has(record.name)) throw new Error(`Duplicate tool: ${record.name}`);
        };
        const write = () => {
          if (!active) return;
          this.tools.set(record.name, record);
        };
        if (stage && !stage.committed) {
          stage.checks.push(check);
          stage.writes.push(write);
        } else {
          write();
        }
        owned.add(id);
        const dispose: Disposable = () => {
          if (!active) return;
          active = false;
          owned.delete(id);
          scope.remove(dispose);
          if (this.tools.get(record.name) === record) {
            this.tools.delete(record.name);
          }
        };
        scope.add(dispose);
        return dispose;
      },
      onBeforeRun: (fn, priority = 100) => {
        const entry: HookEntry<RunHookContext> = { pluginName: scope.name, priority, fn };
        publish(() => {
          this.beforeRunHooks.push(entry);
          this.beforeRunHooks.sort((a, b) => a.priority - b.priority);
        });
        scope.add(() => {
          const idx = this.beforeRunHooks.indexOf(entry);
          if (idx >= 0) this.beforeRunHooks.splice(idx, 1);
        });
      },
      onAfterRun: (fn, priority = 100) => {
        const entry: HookEntry<AfterRunContext> = { pluginName: scope.name, priority, fn };
        publish(() => {
          this.afterRunHooks.push(entry);
          this.afterRunHooks.sort((a, b) => a.priority - b.priority);
        });
        scope.add(() => {
          const idx = this.afterRunHooks.indexOf(entry);
          if (idx >= 0) this.afterRunHooks.splice(idx, 1);
        });
      },
      provideService: (key, service) => {
        register("service", this.services, key, service);
        if (stage && !stage.committed) localServices.set(key, service);
      },
      getService: <T = unknown>(key: string) =>
        (stage && !stage.committed && localServices.has(key) ? localServices : this.services).get(key) as T | undefined,
      on: (event, handler) => {
        let off: Disposable | undefined;
        publish(() => { off = this.on(event, handler); });
        scope.add(() => off?.());
      },
    };
  }

  private checkDependencies(pluginName: string, dependencies: string[]) {
    for (const name of dependencies) {
      if (name === pluginName) throw new Error(`Plugin "${name}" cannot depend on itself`);
      const dependency = this.pluginStatuses.get(name);
      if (dependency?.status !== "loaded") {
        throw new Error(`Dependency "${name}" is ${dependency?.status ?? "missing"}`);
      }
    }
    const pending = [...dependencies];
    const visited = new Set<string>();
    while (pending.length) {
      const name = pending.pop()!;
      if (name === pluginName) throw new Error(`Circular dependency involving "${name}"`);
      if (visited.has(name)) continue;
      visited.add(name);
      const dependency = this.pluginStatuses.get(name);
      if (dependency?.status === "loaded" && dependency.dependencies) pending.push(...dependency.dependencies);
    }
  }

  async mountPlugin(
    plugin: VidecyPlugin, filePath?: string, options?: { config?: Record<string, unknown>; canMount?: () => boolean },
  ): Promise<PluginStatus> {
    const name = plugin.name;
    if (this.mounting.has(name)) {
      return {
        name,
        filePath,
        status: "error",
        error: `Plugin "${name}" is already mounting`,
        loadedAt: Date.now(),
        disposablesCount: 0,
      };
    }
    const scope = new PluginScope(name);
    const pending = { scope, cancelled: false };
    this.mounting.set(name, pending);
    const stage: RegistrationStage = { checks: [], writes: [], committed: false };
    let metadata: PluginMetadata = {};
    let description: string | undefined;
    let dependencies: string[] | undefined;
    const cancelledStatus = (): PluginStatus => ({
      name,
      filePath,
      description,
      dependencies,
      status: "error",
      error: `Plugin "${name}" mount cancelled during kernel disposal`,
      loadedAt: Date.now(),
      disposablesCount: 0,
    });
    try {
      metadata = pluginMetadata(plugin);
      if (this.scopes.has(name)) await this.unmountPlugin(name);
      if (pending.cancelled) {
        await scope.dispose(this.disposeTimeoutMs);
        return cancelledStatus();
      }
      description = plugin.description;
      if (description !== undefined && typeof description !== "string") {
        description = undefined;
        throw new Error("Invalid plugin description");
      }
      const declared = plugin.dependencies;
      if (declared !== undefined) {
        if (!validDependencies(declared)) throw new Error("Plugin dependencies must be an array of non-empty strings");
        dependencies = [...declared];
        Object.freeze(dependencies);
      }
      if (dependencies) this.checkDependencies(name, dependencies);
      if (!options?.canMount || options.canMount()) {
        const setup = plugin.setup(this.createContext(scope, options?.config, stage));
        if (setup) await setup;
      }
      if (pending.cancelled) {
        await scope.dispose(this.disposeTimeoutMs);
        return cancelledStatus();
      }
      if (options?.canMount && !options.canMount()) {
        await scope.dispose(this.disposeTimeoutMs);
        return { ...metadata, name, filePath, description, dependencies, status: "disabled", loadedAt: Date.now(), disposablesCount: 0 };
      }
      const status: PluginStatus = {
        ...metadata, name, filePath, description, dependencies, defaultDisabled: plugin.defaultDisabled, configSchema: plugin.configSchema, status: "loaded",
        loadedAt: Date.now(), disposablesCount: scope.size,
      };
      const clonedStatus = structuredClone(status);
      if (pending.cancelled) {
        await scope.dispose(this.disposeTimeoutMs);
        return cancelledStatus();
      }
      if (dependencies) this.checkDependencies(name, dependencies);
      // Every potentially conflicting registration is checked before publishing any of them.
      for (const check of stage.checks) check();
      stage.committed = true;
      for (const write of stage.writes) write();
      this.scopes.set(name, scope);
      this.pluginStatuses.set(name, clonedStatus);
      this.emitEvent("plugin:loaded", { name, filePath });
      return status;
    } catch (err) {
      await scope.dispose(this.disposeTimeoutMs);
      if (pending.cancelled) return cancelledStatus();
      return this.recordPluginError(name, filePath, toSafeError(err).message, description, dependencies, metadata);
    } finally {
      stage.checks.length = stage.writes.length = 0;
      if (this.mounting.get(name) === pending) this.mounting.delete(name);
    }
  }

  async markPluginDisabled(
    name: string, filePath?: string, description?: string, dependencies?: string[], error?: string, defaultDisabled?: boolean,
    plugin?: PluginMetadata & Pick<PluginStatus, "configSchema">,
  ): Promise<PluginStatus> {
    await this.unmountPlugin(name);
    const status: PluginStatus = {
      ...pluginMetadata(plugin ?? {}), configSchema: plugin?.configSchema,
      name, filePath, description,
      dependencies: validDependencies(dependencies) ? dependencies : undefined,
      status: "disabled", defaultDisabled, error, loadedAt: Date.now(), disposablesCount: 0,
    };
    this.pluginStatuses.set(name, structuredClone(status));
    this.emitEvent("plugin:disabled", { name, filePath });
    return status;
  }

  recordPluginError(
    name: string, filePath: string | undefined, error: string, description?: string, dependencies?: string[],
    metadata: PluginMetadata = {},
  ): PluginStatus {
    const status: PluginStatus = {
      ...pluginMetadata(metadata),
      name, filePath, description,
      dependencies: validDependencies(dependencies) ? dependencies : undefined,
      status: "error",
      error,
      loadedAt: Date.now(),
      disposablesCount: 0,
    };
    this.pluginStatuses.set(name, structuredClone(status));
    this.emitEvent("plugin:error", { name, filePath, error });
    return status;
  }

  async unmountPlugin(name: string, timeoutMs = this.disposeTimeoutMs): Promise<Error[]> {
    const scope = this.scopes.get(name);
    this.pluginStatuses.delete(name);
    if (!scope) return [];
    this.scopes.delete(name);
    const errors = await scope.dispose(timeoutMs);
    this.emitEvent("plugin:unloaded", { name });
    return errors;
  }

  async disposeAll(timeoutMs?: number): Promise<void> {
    const pending = Array.from(this.mounting.entries()).reverse();
    for (const [name, entry] of pending) {
      entry.cancelled = true;
      if (this.mounting.get(name) === entry) this.mounting.delete(name);
    }
    for (const [, entry] of pending) {
      await entry.scope.dispose(timeoutMs ?? this.disposeTimeoutMs);
    }
    const names = Array.from(this.scopes.keys()).reverse();
    for (const name of names) {
      await this.unmountPlugin(name, timeoutMs);
    }
  }

  async listBackends(): Promise<
    Array<Omit<AgentBackend, "available" | "run"> & { available: boolean }>
  > {
    const result = [];
    for (const backend of this.backends.values()) {
      let available = false;
      try {
        available = await backend.available();
      } catch {
        available = false;
      }
      result.push({
        id: backend.id,
        name: backend.name,
        kind: backend.kind,
        description: backend.description,
        defaultModel: backend.defaultModel,
        models: backend.models,
        available,
      });
    }
    return result;
  }

  getBackend(id: string): AgentBackend | undefined {
    return this.backends.get(id);
  }

  listPresets(): AgentPreset[] {
    return Array.from(this.presets.values());
  }

  listCommands(): SlashCommand[] {
    return Array.from(this.commands.values());
  }

  listWidgets(): PluginWidget[] {
    return Array.from(this.widgets.values());
  }

  getCapabilityOwner(kind: "command" | "preset" | "widget", key: string): string | undefined {
    if (kind === "command") return this.commandOwners.get(key);
    if (kind === "preset") return this.presetOwners.get(key);
    return this.widgetOwners.get(key);
  }

  listRoutes(): Array<Omit<RegisteredPluginRoute, "handler">> {
    return Array.from(this.routes.values(), ({ handler: _handler, ...meta }) => ({ ...meta }));
  }

  private teamDisabled() {
    const policy = this.options.getAgentsPolicy?.();
    return policy && (!policy.enabled || !policy.subAgentsEnabled);
  }
  listTools(): ToolMetadata[] {
    const disabled=this.teamDisabled();
    const enabled=this.getService<MemoryService>("memory")?.isEnabled()!==false;
    return Array.from(this.tools.values()).filter(t=>!disabled||!t.name.startsWith("lead_")).filter(t=>enabled||!["memory_search","memory_save","memory_delete"].includes(t.name)).map( ({ execute: _execute, parameters, ...meta }) => ({
      ...meta,
      parameters: structuredClone(parameters),
    }));
  }

  async callTool(name: string, args: unknown, ctx: ToolExecutionContext): Promise<ToolExecutionResult> {
    const current=this.options.getToolPolicy?.();
    if(current?.allowTools===false)return {output:"渠道工具已禁用",isError:true};
    const record = this.tools.get(name);
    if (!record) {
      return { output: `Unknown tool: ${name}`, isError: true };
    }
    if (ctx.signal.aborted) {
      return { output: `Tool "${name}" aborted`, isError: true };
    }
    const memoryDenied = (): ToolExecutionResult | undefined => {
      if (!["memory_search", "memory_save", "memory_delete"].includes(name)) return;
      const memory = this.getService<MemoryService>("memory");
      if (memory?.isEnabled() === false) return {output:"长期记忆已禁用", isError:true};
      if (memory?.isIsolated(ctx.sessionId)) return {output:"隔离上下文禁止访问长期记忆", isError:true};
    };
    if (name.startsWith("lead_") && this.teamDisabled()) return { output: "团队已禁用", isError: true };
    const denied = memoryDenied();
    if (denied) return denied;
    const normalizedArgs = args === undefined ? {} : args;
    if (!isPlainObject(normalizedArgs)) {
      return { output: "Tool arguments must be a JSON object", isError: true };
    }

    const policy = isMutatingTool(name) && this.options.getToolApprovalPolicy?.();
    const needsApproval =
      isMutatingTool(name) &&
      (this.options.isWorkspaceUntrusted?.(ctx.cwd) ||
        (policy &&
          policy.defaultToolMode === "ask" &&
          !policy.autoApproveTools &&
          (!policy.highRiskOnly || isHighRiskToolCall(name, normalizedArgs))));
    // Detach approval and execution from caller-owned data. Keep cancellation live.
    const executionArgs =
      current?.background || needsApproval || (policy && policy.highRiskOnly) ? structuredClone(normalizedArgs) : normalizedArgs;
    if (current?.background) {
      const { background, guard } = current;
      const summary = omitImageData(
        JSON.stringify(snapshotToolInput(executionArgs, this.getRedactionValues())),
      ).slice(0, 360);
      if (
        !guard ||
        guard !== this.getService("background-guard") ||
        background.signal.aborted ||
        !(await guard.authorizeAction(background, name, summary)) ||
        background.signal.aborted ||
        ctx.signal.aborted ||
        this.tools.get(name) !== record
      ) {
        background.block("blocked_policy");
        return { output: "后台权限已拒绝", isError: true };
      }
      ctx = { ...ctx, signal: AbortSignal.any([background.signal, ctx.signal]) };
    }
    if (needsApproval) {
      ctx = { ...ctx };
      const secrets = this.getRedactionValues();
      const approved = await this.options.requestToolApproval?.({
        sessionId: ctx.sessionId, signal: ctx.signal, toolName: redactText(name, secrets),
        inputSummary: omitImageData(JSON.stringify(snapshotToolInput(executionArgs, secrets))).slice(0, 360),
      });
      if (!approved || ctx.signal.aborted || this.tools.get(name) !== record)
        return { output: `工具 "${name}" 需要用户批准（当前权限模式：ask）。请在提示条确认或在设置中调整权限模式。`, isError: true };
    }

    const hooks = this.options.hookRunner;
    const hookContext = { sessionId: ctx.sessionId, workspacePath: ctx.cwd, toolName: name, signal: ctx.signal };
    if (hooks) {
      const blocked = await hooks.runToolBefore(hookContext);
      if (blocked || ctx.signal.aborted || this.tools.get(name) !== record) {
        await hooks.trigger("tool_error", hookContext);
        return { output: "工具执行被阻止 " + (blocked?.hookName ?? name), isError: true };
      }
    }
    const rawTimeout = ctx.timeoutMs ?? record.timeoutMs ?? 15_000;
    const timeoutMs = Number.isFinite(rawTimeout)
      ? Math.max(100, Math.min(120_000, Math.floor(rawTimeout)))
      : 15_000;

    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;

    const abortPromise = new Promise<ToolExecutionResult>((resolve) => {
      onAbort = () => {
        controller.abort(ctx.signal.reason ?? new Error(`Tool "${name}" aborted`));
        resolve({ output: `Tool "${name}" aborted`, isError: true });
      };
      ctx.signal.addEventListener("abort", onAbort, { once: true });
    });

    const timeoutPromise = new Promise<ToolExecutionResult>((resolve) => {
      timer = setTimeout(() => {
        const err = new Error(`Tool "${name}" timed out after ${timeoutMs}ms`);
        controller.abort(err);
        resolve({ output: err.message, isError: true });
      }, timeoutMs);
    });

    const execPromise = Promise.resolve().then(() =>
      memoryDenied() ?? record.execute(executionArgs, {
        sessionId: ctx.sessionId,
        cwd: ctx.cwd,
        signal: controller.signal,
        timeoutMs,
      }),
    );
    // Prevent unhandled rejections if timeout or abort wins the race.
    execPromise.catch(() => {});

    let result:ToolExecutionResult;
    try {
      const raced = await Promise.race([
        execPromise.then((value): ToolExecutionResult => {
          if (typeof value === "string") {
            return { output: value, isError: false };
          }
          if (value && typeof value === "object" && typeof (value as ToolExecutionResult).output === "string") {
            return {
              output: (value as ToolExecutionResult).output,
              isError: (value as ToolExecutionResult).isError === true,
            };
          }
          return { output: "Invalid tool result", isError: true };
        }),
        abortPromise,
        timeoutPromise,
      ]);
      result=capToolOutput({...raced,output:redactToolOutput(raced.output, this.getRedactionValues())});
    } catch (err) {
      result=capToolOutput({ output: redactText(toSafeError(err).message, this.getRedactionValues()), isError: true });
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort) ctx.signal.removeEventListener("abort", onAbort);
    }
    if(hooks)await hooks.trigger(result.isError?"tool_error":"tool_after",hookContext);
    return result;
  }

  matchRoute(
    method: string,
    pathname: string,
  ):
    | { kind: "ok"; route: RegisteredPluginRoute }
    | { kind: "method_not_allowed"; allowedMethods: HttpMethod[] }
    | { kind: "not_found" } {
    const normalizedPath = pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
    const upper = method.toUpperCase() as HttpMethod;
    const exact = this.routes.get(`${upper} ${normalizedPath}`);
    if (exact) return { kind: "ok", route: exact };
    const allowedMethods: HttpMethod[] = [];
    for (const route of this.routes.values()) {
      if (route.fullPath === normalizedPath) {
        allowedMethods.push(route.method);
      }
    }
    if (allowedMethods.length > 0) {
      return { kind: "method_not_allowed", allowedMethods };
    }
    return { kind: "not_found" };
  }

  listPluginHooks(): PluginHookSummary[] {
    return [
      ...this.beforeRunHooks.map(({ pluginName, priority }) => ({ pluginName, priority, stage: "beforeRun" as const })),
      ...this.afterRunHooks.map(({ pluginName, priority }) => ({ pluginName, priority, stage: "afterRun" as const })),
    ];
  }

  listPlugins(): PluginStatus[] {
    return Array.from(this.pluginStatuses.values(), status => structuredClone(status));
  }

  listServices(): string[] {
    return Array.from(this.services.keys()).sort();
  }

  getService<T = unknown>(key: string): T | undefined {
    return this.services.get(key) as T | undefined;
  }

  get hasBeforeRunHooks(): boolean {
    return this.beforeRunHooks.length > 0;
  }

  async runTurn(
    req: RunRequest,
    emit: (event: UnifiedEvent) => void,
    beforeRunScope?: (invoke: () => void | Promise<void>) => Promise<void>,
  ): Promise<MessageTraceMeta & { assistantText: string; error?: string; durationMs: number; backendId: string; model?: string; finishReason?: string }> {
    const startedAt = Date.now();
    const hookCtx: RunHookContext = {
      request: { ...req },
      metadata: {},
    };

    let assistantText = "";
    const trace: MessageTraceMeta = {};
    let runError: string | undefined;
    let finishReason: string | undefined;
    let responder: string | undefined;

    for (const hook of [...this.beforeRunHooks]) {
      if (req.signal.aborted) break;
      const { backendId, model } = hookCtx.request;
      try {
        if (beforeRunScope) await beforeRunScope(() => hook.fn(hookCtx));
        else await hook.fn(hookCtx);
      } catch (err) {
        emit({
          type: "status",
          message: `[plugin:${hook.pluginName}] beforeRun hook failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
      if (backendId !== hookCtx.request.backendId && model === hookCtx.request.model) {
        hookCtx.request.model = undefined;
      }
      if (hookCtx.shortCircuitResponse !== undefined) {
        responder = `plugin:${hook.pluginName}`;
        break;
      }
    }

    const backendId = responder ?? hookCtx.request.backendId;
    const backend = this.backends.get(backendId);
    const model = responder ? undefined : hookCtx.request.model?.trim() || backend?.defaultModel;
    this.emitEvent("run:start", { sessionId: req.sessionId, backendId });
    emit({ type: "source", backendId, model });

    try {
      if (req.signal.aborted) {
        finishReason = "aborted";
        emit({ type: "done", finishReason });
      } else if (hookCtx.shortCircuitResponse !== undefined) {
        assistantText = hookCtx.shortCircuitResponse;
        finishReason = "plugin_short_circuit";
        emit({ type: "text_delta", text: assistantText });
        emit({ type: "done", finishReason });
      } else {
        if (!backend) {
          throw new Error(`Backend "${hookCtx.request.backendId}" is not registered.`);
        }

        if(this.options.getToolPolicy?.()?.background&&(backend.kind==="cli"||backend.kind==="acp"))throw Error("后台运行需要受控工具后端");
        if (req.allowTools===false) {
          if(backend.kind==="cli"||backend.kind==="acp")throw Error("该后端无法强制禁用工具");
          hookCtx.request.allowTools=false;
        }
        await backend.run(hookCtx.request, (ev) => {
          if (ev.type === "text_delta") {
            assistantText += ev.text;
          } else if (ev.type === "thinking_delta") {
            trace.thinking = (trace.thinking ?? "") + ev.text;
          } else if (ev.type === "tool_call" || ev.type === "tool_result") {
            // Capture provider-owned input once, before both trace collection and SSE replay buffering.
            ev = redactToolFields(ev, this.getRedactionValues());
            trace.toolCalls = applyToolEvent(trace.toolCalls ?? [], ev);
          } else if (ev.type === "usage") {
            const usage = mergeUsage(trace.usage, ev);
            if (Object.keys(usage).length) trace.usage = usage;
          } else if (ev.type === "error") {
            runError = ev.message;
          } else if (ev.type === "done") {
            finishReason = ev.finishReason;
          }
          emit(ev);
        });
      }
    } catch (err) {
      runError = err instanceof Error ? err.message : String(err);
      emit({ type: "error", message: runError });
      emit({ type: "done", finishReason: "error" });
    }

    const durationMs = Date.now() - startedAt;
    if (!trace.thinking?.trim()) delete trace.thinking;
    const afterCtx: AfterRunContext = {
      ...structuredClone(trace),
      request: hookCtx.request,
      assistantText,
      durationMs,
      error: runError,
      metadata: hookCtx.metadata,
    };

    for (const hook of [...this.afterRunHooks]) {
      try {
        await hook.fn(afterCtx);
      } catch {
        // Isolate afterRun hook errors
      }
    }

    this.emitEvent("run:end", {
      sessionId: req.sessionId,
      backendId,
      durationMs,
      error: runError,
    });

    return { ...trace, assistantText, error: runError, durationMs, backendId, model, finishReason };
  }
}
