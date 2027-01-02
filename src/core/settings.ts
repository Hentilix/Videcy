import { presets, validTheme } from "./theme-registry";
import type { CustomThemeDefinition, UiSettings, VoiceSettings } from "./types";
import {validateToolsPatch,validateKeybindingsPatch,validateVoicePatch,validateThemesPatch} from "./settings-schema";
import { dirname, resolve } from "node:path";
import { SecretCrypto, SecretCryptoError } from "./secret-crypto";
import { isIP } from "node:net";
import type { SecretStorageStatus, NetworkSettings } from "./types";
import { validateNetworkPatch,validateSystemPatch,validateDesktopPatch,validateDataPatch,validateUpdatesPatch } from "./settings-schema";
import { readFileSync, statSync } from "node:fs";
import { resolveExecutable } from "./process";
import { publicBackendId, sensitiveBackendId, snapshotToolInput, redactText, secretAtModelSeparator } from "./redaction";
import type { SessionStore } from "./store";
import type {
  AcpBinaryDistribution,
  AcpBinaryPlatform,
  AcpLaunchMode,
  AcpPermissionPolicy,
  AcpProviderConfigPatch,
  AcpProviderDescriptor,
  AcpProviderStatusView,
  CloudflareGatewayConfig,
  AgentsSettings,
  ChatSettings,
  GeneralSettings,
  PromptTemplate,
  ProviderConfigPatch,
  ProviderDescriptor,
  ProviderRuntimeOverride,
  ProviderStatusView,
  PublicSettingsSnapshot,
  SecretMetadata,
  SecretsService,
} from "./types";

import type { SessionRecord, SettingsNamespace } from "./types";
import {
  SettingsError, SETTINGS_SCHEMA_VERSION, SETTINGS_DEFAULTS, DEFAULT_GENERAL_SETTINGS, isFixedSetting, mergePersonalAgent, mergeChannels, normalizeImageGen,
  validateAgentsPatch,validateProjectsPatch,validateGitPatch,validateWebSearchPatch,validateModelsPatch,validateSkillsPatch,validateImageGenPatch,validateMemoryPatch,decodeChat, decodeGeneral, decodeUi, decodeSecurity, parseNewChatModelSpec,
  validateChatPatch, validateGeneralPatch, validateUiPatch, validateSecurityPatch,
} from "./settings-schema";
export { SettingsError, DEFAULT_GENERAL_SETTINGS };

export const RESERVED_SECRET_KEYS = new Set([
  "PATH",
  "HOME",
  "USERPROFILE",
  "SHELL",
  "COMSPEC",
  "PWD",
  "TMPDIR",
  "TEMP",
  "TMP",
  "NODE_OPTIONS",
  "BUN_OPTIONS",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "PYTHONPATH",
  "RUBYOPT",
  "VIDECY_KEY_BOOTSTRAP","VIDECY_MASTER_KEY",
  "VIDECY_CWD",
  "VIDECY_PORT",
  "VIDECY_PLUGINS_DIR",
  "VIDECY_DB_PATH",
  "VIDECY_INSTANCE_TOKEN",
  "VIDECY_EXIT_ON_STDIN_EOF",
]);

export function maskApiKey(raw: string): string {
  return raw.length >= 12 ? raw.slice(0, 3) + "••••" + raw.slice(-4) : "••••••";
}

type ProviderRecord = ProviderRuntimeOverride & { custom?:boolean;updatedAt?:number };
type SecretRecord = Omit<SecretMetadata, "key"> & { value: string };
type PromptInput = Omit<PromptTemplate, "id" | "updatedAt">;
type PromptPatch = Partial<Omit<PromptInput, "description"> & { description: string | null }>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function checkFields(input: object, fields: string[]) {
  if (Object.keys(input).some((key) => !fields.includes(key))) throw new SettingsError("未知设置字段");
}

function secretNote(note: unknown, value: string | null): {note?: string} {
  if (note == null) return {};
  if (typeof note !== "string" || /[\x00-\x1f\x7f-\x9f]/.test(note) || note.trim().length > 160 ||
      (value && (note.includes(value) || (value.trim() && note.includes(value.trim())))))
    throw new SettingsError("备注限 160 字符，不能包含控制字符或密钥");
  return note.trim() ? { note: note.trim() } : {};
}

export function normalizeProviderBaseUrl(raw: string | undefined): string | undefined {
  // Check raw delimiters as URL.search and URL.hash omit empty '?' and '#'.
  if (!raw || /[?#\x00-\x1f\x7f-\x9f]/.test(raw)) return;
  const url = URL.parse(raw);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) return;
  return raw.trim().replace(/\/+$/, "");
}

export const BUILTIN_ACP_PROVIDERS: AcpProviderDescriptor[] = [
  {
    id: "acp:agy",
    name: "Antigravity ACP",
    description: "通过本机 agy acp 直连 Antigravity 订阅，自动探测本地 CLI 与登录态。",
    defaultCommand: "agy",
    defaultArgs: ["acp"],
    installHint: "安装 Antigravity CLI 并确保 agy 位于 PATH 或 ~/.local/bin",
    loginCommand: "agy login",
  },
  {
    id: "acp:dsh",
    name: "DSH ACP",
    description: "通过本机 dsh 或按需 npx 运行 @deepseek-ai/dsh 接入 DeepSeek Harness。",
    defaultCommand: "dsh",
    defaultArgs: ["--profile", "acp"],
    npxPackage: "@deepseek-ai/dsh@latest",
    npxArgs: ["--profile", "acp"],
    installHint: "npm install -g @deepseek-ai/dsh",
    loginCommand: "dsh login",
  },
  {
    id: "acp:codex",
    name: "Codex ACP",
    description: "通过本机 codex-acp 或按需 npx 零预装直连 Codex 订阅。",
    defaultCommand: "codex-acp",
    defaultArgs: [],
    companionCommand: "codex",
    npxPackage: "@agentclientprotocol/codex-acp@latest",
    deprecatedPackages: ["@zed-industries/codex-acp"],
    installHint: "npm install -g @agentclientprotocol/codex-acp",
    loginCommand: "codex login",
  },
  {
    id: "acp:claude",
    name: "Claude Code ACP",
    description: "通过本机 claude-code-acp 或按需 npx 运行 acp-extension-claude 接入 Claude Code。",
    defaultCommand: "claude-code-acp",
    defaultArgs: [],
    companionCommand: "claude",
    npxPackage: "acp-extension-claude",
    installHint: "npm install -g acp-extension-claude",
    loginCommand: "claude login",
  },
  {
    id: "acp:gemini",
    name: "Gemini CLI ACP",
    description: "通过本机 gemini --experimental-acp 或按需 npx 运行 @google/gemini-cli 接入 Gemini。",
    defaultCommand: "gemini",
    defaultArgs: ["--experimental-acp"],
    npxPackage: "@google/gemini-cli",
    npxArgs: ["--experimental-acp"],
    installHint: "npm install -g @google/gemini-cli",
    loginCommand: "gemini",
  },
];
const ACP_BINARY_PLATFORMS = new Set<AcpBinaryPlatform>([
  "darwin-aarch64",
  "darwin-x64",
  "linux-aarch64",
  "linux-x64",
  "windows-x64",
  "windows-aarch64",
]);
function validateBinaryDistribution(value: unknown): asserts value is AcpBinaryDistribution {
  requireValid(isRecord(value));
  safeObject(value);
  const entries = Object.entries(value);
  requireValid(entries.length > 0 && entries.length <= 12);
  for (const [platform, target] of entries) {
    requireValid(ACP_BINARY_PLATFORMS.has(platform as AcpBinaryPlatform) && isRecord(target));
    checkFields(target, ["archive", "cmd", "args", "env"]);
    field(target.archive, 2048);
    const parsed = URL.parse(target.archive);
    requireValid(parsed && parsed.protocol === "https:" && !parsed.username && !parsed.password);
    field(target.cmd, 256);
    if (target.args !== undefined) {
      requireValid(Array.isArray(target.args) && target.args.every((v) => typeof v === "string" && !v.includes("\0")));
    }
    if (target.env !== undefined) {
      requireValid(isRecord(target.env));
      safeObject(target.env);
      for (const [k, v] of Object.entries(target.env)) {
        requireValid(validKey(k) && !k.startsWith("VIDECY_"));
        field(v, 4096);
      }
    }
  }
}
type AcpRecord = Partial<Omit<AcpProviderStatusView, "available" | "builtin" | "id">> & { custom?: boolean };
export const SENSITIVE_PROVIDER_HEADER = /auth|key|token|secret|cookie|bearer|pass|credential|sig/i;
function requireValid(ok: unknown): asserts ok {
  if (!ok) throw new SettingsError("无效的 Provider 配置");
}
function field(value: unknown, max: number): asserts value is string {
  requireValid(
    typeof value === "string" && !!value.trim() && value.length <= max && !/[\x00-\x1f\x7f-\x9f]/.test(value),
  );
}
function safeObject(value: unknown) {
  if (value && typeof value === "object")
    for (const [key, v] of Object.entries(value)) {
      requireValid(!["__proto__", "constructor", "prototype"].includes(key));
      safeObject(v);
    }
}
function validateModels(models: unknown) {
  requireValid(Array.isArray(models) && models.length <= 200);
  const ids = new Set<string>();
  for (const m of models) {
    requireValid(isRecord(m));
    checkFields(m, [
      "id",
      "name",
      "enabled",
      "contextWindow",
      "maxOutputTokens",
      "capabilities",
      "pricing",
      "extraBody",
    ]);
    field(m.id, 160);
    requireValid(m.id === m.id.trim() && !ids.has(m.id) && typeof m.enabled === "boolean");
    ids.add(m.id);
    if (m.name !== undefined) field(m.name, 120);
    for (const [v, min, max] of [
      [m.contextWindow, 1024, 10000000],
      [m.maxOutputTokens, 1, 1000000],
    ] as const)
      if (v !== undefined) requireValid(typeof v === "number" && Number.isInteger(v) && v >= min && v <= max);
    if (m.capabilities !== undefined) {
      requireValid(isRecord(m.capabilities));
      checkFields(m.capabilities, ["vision", "tools", "reasoning"]);
      requireValid(Object.values(m.capabilities).every((v) => typeof v === "boolean"));
    }
    if (m.pricing !== undefined) {
      requireValid(isRecord(m.pricing));
      checkFields(m.pricing, ["inputPerMillion", "outputPerMillion", "cacheReadPerMillion", "cacheWritePerMillion"]);
      requireValid(Object.values(m.pricing).every((v) => typeof v === "number" && Number.isFinite(v) && v >= 0));
    }
    if (m.extraBody !== undefined) {
      requireValid(isRecord(m.extraBody) && Buffer.byteLength(JSON.stringify(m.extraBody)) <= 8192);
      safeObject(m.extraBody);
    }
  }
}
function mergeFields(current: ProviderRecord | AcpRecord, patch: ProviderConfigPatch | AcpProviderConfigPatch) {
  const next: Record<string, unknown> = { ...current };
  for (const [key, v] of Object.entries(patch)) {
    if (["enabled", "requireApiKey", "useMaxCompletionTokens"].includes(key)) requireValid(typeof v === "boolean");
    if (key === "format") requireValid(v === "openai" || v === "anthropic");
    if (v === null) {
      delete next[key];
      continue;
    }
    if (["customHeaders", "modelApiKeys", "env", "modelMapping"].includes(key)) {
      requireValid(isRecord(v));
      safeObject(v);
      const map: Record<string, string> = { ...(next[key] as Record<string, string>) };
      for (const [name, val] of Object.entries(v)) {
        field(name, 160);
        if (key === "customHeaders") {
          requireValid(
            /^[A-Za-z0-9-]+$/.test(name) && !/^(host|content-length|transfer-encoding|connection)$/i.test(name),
          );
          for (const old of Object.keys(map)) if (old.toLowerCase() === name.toLowerCase()) delete map[old];
        }
        if (key === "env") requireValid(validKey(name) && !name.startsWith("VIDECY_"));
        if (val === null) delete map[name];
        else {
          field(val, key === "env" ? 16384 : key === "modelMapping" ? 160 : 1024);
          map[name] = key === "modelApiKeys" ? val.trim() : val;
        }
      }
      requireValid(Object.keys(map).length <= (key === "customHeaders" ? 20 : 200));
      next[key] = map;
      continue;
    }
    if (
      [
        "name",
        "description",
        "icon",
        "defaultModel",
        "apiKey",
        "command",
        "baseUrl",
        "linkedProviderId",
        "npxPackage",
        "registryId",
        "registryVersion",
      ].includes(key)
    ) {
      field(
        v,
        ({ name: 80, description: 240, icon: 256, defaultModel: 160, apiKey: 512, npxPackage: 256, registryId: 120, registryVersion: 64 } as Record<string, number>)[key] ??
          2048,
      );
      next[key] = v.trim();
      continue;
    }
    next[key] = v;
  }
  return next;
}
export function buildCloudflareGatewayUrl(c: CloudflareGatewayConfig) {
  return "https://gateway.ai.cloudflare.com/v1/" + [c.accountId, c.gatewayId, c.providerSlug].join("/");
}
function providerPatch(current: ProviderRecord, patch: ProviderConfigPatch): ProviderRecord {
  checkFields(patch, [
    "name",
    "description",
    "icon",
    "enabled",
    "format",
    "baseUrl",
    "apiKey",
    "defaultModel",
    "requireApiKey",
    "useMaxCompletionTokens",
    "customHeaders",
    "modelApiKeys",
    "azure",
    "cloudflare",
    "models",
  ]);
  const next = mergeFields(current, patch) as ProviderRecord;
  if (next.baseUrl !== undefined) {
    const url = normalizeProviderBaseUrl(next.baseUrl);
    requireValid(url);
    next.baseUrl = url;
  }
  if (next.models !== undefined) validateModels(next.models);
  const { azure, cloudflare } = next;
  if (azure !== undefined) {
    requireValid(!cloudflare && next.format !== "anthropic" && isRecord(azure));
    checkFields(azure, ["apiVersion", "deployment"]);
    field(azure.apiVersion, 64);
    requireValid(/^[a-zA-Z0-9._-]+$/.test(azure.apiVersion));
    if (azure.deployment !== undefined) {
      field(azure.deployment, 128);
      requireValid(!/^\.+$/.test(azure.deployment));
    }
  }
  if (cloudflare !== undefined) {
    requireValid(isRecord(cloudflare));
    checkFields(cloudflare, ["accountId", "gatewayId", "providerSlug"]);
    for (const v of [cloudflare.accountId, cloudflare.gatewayId, cloudflare.providerSlug])
      requireValid(typeof v === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(v));
  }
  return next;
}
function acpPatch(current: AcpRecord, patch: AcpProviderConfigPatch) {
  checkFields(patch, [
    "name",
    "description",
    "enabled",
    "command",
    "args",
    "env",
    "secretKeys",
    "defaultModel",
    "linkedProviderId",
    "modelMapping",
    "permissionPolicy",
    "npxPackage",
    "npxArgs",
    "binaryDistribution",
    "registryId",
    "registryVersion",
    "icon",
  ]);
  const next = mergeFields(current, patch) as AcpRecord;
  if (next.args !== undefined)
    requireValid(Array.isArray(next.args) && next.args.every((v) => typeof v === "string" && !v.includes("\0")));
  if (next.npxArgs !== undefined)
    requireValid(Array.isArray(next.npxArgs) && next.npxArgs.every((v) => typeof v === "string" && !v.includes("\0")));
  if (next.secretKeys !== undefined)
    requireValid(
      Array.isArray(next.secretKeys) && next.secretKeys.every((k) => validKey(k) && !k.startsWith("VIDECY_")),
    );
  if (next.linkedProviderId) requireValid(/^api:[a-z0-9][a-z0-9_-]{0,47}$/.test(next.linkedProviderId));
  if (next.permissionPolicy !== undefined) {
    requireValid(["ask", "allow_all", "deny_all"].includes(next.permissionPolicy));
  }
  if (next.binaryDistribution !== undefined) {
    validateBinaryDistribution(next.binaryDistribution);
  }
  return next;
}
// User-defined map keys are free text. Protocol field names and typed counters are not.
function publicProviderFields<T>(value: T, values: readonly string[]): T {
  return JSON.parse(
    JSON.stringify(value, (field, item) => {
      if (["modelApiKeyMasks", "customHeaders", "modelMapping", "env", "extraBody"].includes(field))
        return snapshotToolInput(item, values);
      return typeof item === "string" ? redactText(item, values) : item;
    }),
  );
}
export function publicModelSpec(spec: string, values: readonly string[], hasBackend: (id: string) => boolean) {
  if (spec === "auto") return spec;
  const { backendId, model } = parseNewChatModelSpec(spec);
  if (!backendId) return spec;
  const id = publicBackendId(backendId, values, hasBackend);
  if (!model) return id;
  const visible = id + "::" + redactText(model, values);
  return secretAtModelSeparator(spec, values) || secretAtModelSeparator(visible, values) ? "" : visible;
}

function promptFields({ name, title, description, content }: PromptInput): PromptInput {
  if (typeof name !== "string") throw new SettingsError("缺少模板名");
  name = name.replace(/^\//, "").toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(name))
    throw new SettingsError("模板名限 1–32 位小写字母、数字、_、-，以字母或数字开头");
  if (typeof title !== "string" || !title.trim() || title.length > 80) throw new SettingsError("标题限 1–80 个字符");
  if (description !== undefined && (typeof description !== "string" || description.length > 160)) {
    throw new SettingsError("描述最多 160 个字符");
  }
  if (typeof content !== "string" || !content.trim() || content.length > 16000)
    throw new SettingsError("正文限 1–16000 个字符");
  return { name, title, description, content };
}

function validKey(key: string): boolean {
  return typeof key === "string" && /^[A-Z_][A-Z0-9_]{0,63}$/.test(key) && !RESERVED_SECRET_KEYS.has(key);
}

function validSecret(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !value.includes("\0") && Buffer.byteLength(value) <= 16384;
}

function byName(a: PromptTemplate, b: PromptTemplate) {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

export const PRIVATE_PROVIDER_ENV_KEYS = [
  "DEEPSEEK_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY",
  "GOOGLE_API_KEY", "OPENROUTER_API_KEY", "VIDECY_INSTANCE_TOKEN",
] as const;

export { publicBackendId };

export class SettingsManager {
  constructor(
    private store: SessionStore,
    private providers: readonly ProviderDescriptor[],
    material?:Uint8Array,
  ) {
    this.ensureSchemaVersion();
    this.crypto=new SecretCrypto(store.dbPath===":memory:" ? undefined : dirname(resolve(store.dbPath)),material);
    this.store.transaction(()=>this.inspectCredentials(true));
  }

  private crypto: SecretCrypto;
  private acpLaunchResolver?: (spec: {
    id: string;
    command: string;
    args: string[];
    defaultCommand?: string;
    npxPackage?: string;
    npxArgs?: string[];
    binaryDistribution?: AcpBinaryDistribution;
    deprecatedPackages?: string[];
    registryId?: string;
    registryVersion?: string;
  }) => { launcher: AcpLaunchMode; source: string; command: string } | null;

  setAcpLaunchResolver(
    resolver: (spec: {
      id: string;
      command: string;
      args: string[];
      defaultCommand?: string;
      npxPackage?: string;
      npxArgs?: string[];
      binaryDistribution?: AcpBinaryDistribution;
      deprecatedPackages?: string[];
      registryId?: string;
      registryVersion?: string;
    }) => { launcher: AcpLaunchMode; source: string; command: string } | null,
  ) {
    this.acpLaunchResolver = resolver;
  }

  // Only detached SQLite JSON or a fresh clone is transformed here.
  private mapCredentials(ns: string, rows: unknown, map: (value: string, scope: string) => string | null) {
    if (!isRecord(rows)) return;
    for (const [id, row] of Object.entries(rows)) {
      if (!isRecord(row)) continue;
      if (ns === "secrets") {
        if (typeof row.value === "string") row.value = map(row.value, "secret:" + id);
        continue;
      }
      const acp = ns === "acp_providers";
      const base = (acp ? "acp:" : "provider:") + id + ":";
      if (!acp && typeof row.apiKey === "string") row.apiKey = map(row.apiKey, base + "apiKey");
      for (const [field, label] of acp
        ? [["env", "env"]]
        : [
            ["modelApiKeys", "model"],
            ["customHeaders", "header"],
          ]) {
        const values = row[field];
        if (isRecord(values))
          for (const [k, v] of Object.entries(values))
            if (typeof v === "string" && (label === "model" || SENSITIVE_PROVIDER_HEADER.test(k)))
              values[k] = map(v, base + label + ":" + k);
      }
    }
  }

  private inspectCredentials(migrate: boolean) {
    const status: SecretStorageStatus = {
      ...this.crypto.info,
      ready: this.crypto.info.backend !== "dpapi-locked",
      encryptedCount: 0,
      plaintextCount: 0,
      decryptErrors: [],
    };
    const changes: Record<string, unknown> = {};
    for (const ns of ["secrets", "providers", "acp_providers"]) {
      const key = "settings:" + ns;
      let rows;
      try {
        rows = this.store.getSetting(key);
      } catch (e) {
        if (!(e instanceof SyntaxError)) throw e;
        status.decryptErrors.push(ns);
        continue;
      }
      this.mapCredentials(ns, rows, (value, scope) => {
        if (value.startsWith("enc:v1:")) {
          status.encryptedCount++;
          try {
            this.crypto.decrypt(value, scope);
          } catch (e) {
            if (!(e instanceof SecretCryptoError)) throw e;
            status.decryptErrors.push(scope);
          }
        } else {
          status.plaintextCount++;
          if (migrate && status.ready) {
            changes[key] = rows;
            return this.crypto.encrypt(value, scope);
          }
        }
        return value;
      });
    }
    if (status.decryptErrors.length || !status.ready) {
      status.error = status.ready ? "密钥解密失败，请先修复密钥或恢复数据库" : "请使用 Windows 桌面端解锁主密钥";
      status.ready = false;
    } else if (migrate && status.plaintextCount) this.store.setSettings(changes);
    return status;
  }

  getSecretStorageStatus() {
    return this.inspectCredentials(false);
  }
  requireUnlocked(status = this.getSecretStorageStatus()) {
    if (!status.ready) throw new SecretCryptoError(status.error);
  }
  migratePlaintextSecrets() {
    const status = this.store.transaction(() => this.inspectCredentials(true));
    this.requireUnlocked(status);
    return status.plaintextCount;
  }

  private decodeCredential(value: string, scope: string, metadataOnly: boolean) {
    try {
      return this.crypto.decrypt(value, scope);
    } catch (e) {
      if (!(e instanceof SecretCryptoError) || !metadataOnly) throw e;
      // Provider patches remove null fields, including individual model keys.
      return null;
    }
  }

  private saveCredentials(ns: string, rows: unknown) {
    this.requireUnlocked();
    const copy = structuredClone(rows);
    this.mapCredentials(ns, copy, (value, scope) => this.crypto.encrypt(value, scope));
    this.store.setSetting("settings:" + ns, copy);
  }

  exportProviderSettings() {
    const records = { ...this.readProviders(), ...this.readAcp() };
    for (const row of Object.values(records)) {
      if ("apiKey" in row) delete row.apiKey;
      if ("modelApiKeys" in row) delete row.modelApiKeys;
      const fields = "env" in row ? row.env : "customHeaders" in row ? row.customHeaders : undefined;
      if (fields)
        for (const name of Object.keys(fields)) if (SENSITIVE_PROVIDER_HEADER.test(name)) delete fields[name];
    }
    return records;
  }

  exportRawCredentials() {
    this.requireUnlocked();
    return { secrets: this.readSecrets(true), providers: this.readProviders(), acpProviders: this.readAcp() };
  }

  getNetwork() {
    return this.read("network", structuredClone(SETTINGS_DEFAULTS.network), (v) =>
      this.mergeNetwork(SETTINGS_DEFAULTS.network, v),
    );
  }
  getData() {
    return this.read("data", structuredClone(SETTINGS_DEFAULTS.data), (v) => ({
      ...SETTINGS_DEFAULTS.data,
      ...validateDataPatch(v),
    }));
  }
  getSystem() {
    return this.read("system", structuredClone(SETTINGS_DEFAULTS.system), (v) => ({
      ...SETTINGS_DEFAULTS.system,
      ...validateSystemPatch(v),
    }));
  }
  getDesktop() {
    return this.read("desktop", structuredClone(SETTINGS_DEFAULTS.desktop), (v) => ({
      ...SETTINGS_DEFAULTS.desktop,
      ...validateDesktopPatch(v),
    }));
  }
  getUpdates() {
    return this.read("updates", structuredClone(SETTINGS_DEFAULTS.updates), (v) => ({
      ...SETTINGS_DEFAULTS.updates,
      ...validateUpdatesPatch(v),
    }));
  }

  private publicNetwork(network: NetworkSettings) {
    return {
      ...this.publicFields(network),
      proxy: this.publicFields(network.proxy, ["host", "username", "noProxy", "passwordSecret"]),
    };
  }
  testNetwork(input: Record<string, unknown>) {
    this.checkSecrets(input, "network");
    return this.mergeNetwork(this.getNetwork(), "proxy" in input ? { proxy: input.proxy } : {});
  }
  mergeNetwork(current: NetworkSettings, patch: unknown) {
    const changes = validateNetworkPatch(patch);
    const proxy = { ...current.proxy, ...changes.proxy };
    if (proxy.enabled && ["http", "https"].includes(proxy.type) && (!proxy.host || !proxy.port))
      throw new SettingsError("代理主机与端口不能为空");
    return { ...current, ...changes, proxy };
  }

  private ensureSchemaVersion() {
    this.store.ensureSetting("settings:schema_version", SETTINGS_SCHEMA_VERSION);
  }

  // Only malformed saved data falls back. SQLite failures still propagate.
  private read<T>(key: string, fallback: T, decode: (value: unknown) => T): T {
    try {
      const value = this.store.getSetting<unknown>("settings:" + key);
      return value === null ? fallback : decode(value);
    } catch (error) {
      if (error instanceof SyntaxError || error instanceof SettingsError) return fallback;
      throw error;
    }
  }

  private publicGeneral(general: GeneralSettings, hasBackend: (id: string) => boolean) {
    return { ...general, defaultBackendId: publicBackendId(general.defaultBackendId, this.collectRedactionValues(), hasBackend) };
  }

  private publicChat(chat: ChatSettings, hasBackend: (id: string) => boolean): ChatSettings {
    const values = this.collectRedactionValues();
    const show = (v: string) => publicModelSpec(v, values, hasBackend);
    return {
      ...chat,
      selectionActions: chat.selectionActions
        .filter(a => isFixedSetting("selectionActions", "id", a.id) || redactText(a.id, values) === a.id)
        .map(a => ({ ...a, label: redactText(a.label, values), prompt: redactText(a.prompt, values) })),
      skillModel: show(chat.skillModel),
      newChatModel: show(chat.newChatModel),
      fallbackModels: chat.fallbackModels.map(show).filter(Boolean),
      autoCompactSummaryModel: show(chat.autoCompactSummaryModel),
    };
  }
  getAgents() {
    return this.read("agents", { ...SETTINGS_DEFAULTS.agents }, (v) => ({
      ...SETTINGS_DEFAULTS.agents,
      ...validateAgentsPatch(v),
    }));
  }
  private publicAgents(agents: AgentsSettings, hasBackend: (id: string) => boolean) {
    const values = this.collectRedactionValues();
    return {
      ...agents,
      codingAgentBackendId: publicBackendId(agents.codingAgentBackendId, values, hasBackend),
      externalEditor: agents.externalEditor === "auto" ? "auto" : redactText(agents.externalEditor, values),
    };
  }
  getProjects() {
    return this.read("projects", { ...SETTINGS_DEFAULTS.projects }, (v) => ({
      ...SETTINGS_DEFAULTS.projects,
      ...validateProjectsPatch(v),
    }));
  }
  getGit() {
    return this.read("git", { ...SETTINGS_DEFAULTS.git }, (v) => ({
      ...SETTINGS_DEFAULTS.git,
      ...validateGitPatch(v),
    }));
  }
  getWebSearch() {
    return this.read("webSearch", { ...SETTINGS_DEFAULTS.webSearch }, (v) => ({
      ...SETTINGS_DEFAULTS.webSearch,
      ...validateWebSearchPatch(v),
    }));
  }
  private publicFields<T extends object>(data: T, fields = Object.keys(data)): T {
    const copy = { ...data },
      values = this.collectRedactionValues();
    for (const [k, v] of Object.entries(copy)) if (fields.includes(k) && typeof v === "string") Reflect.set(copy, k, redactText(v, values));
    return copy;
  }
  getModels() {
    const defaults = structuredClone(SETTINGS_DEFAULTS.models);
    return this.read("models", defaults, (v) => ({
      ...defaults,
      ...validateModelsPatch(v),
    }));
  }
  getPersonalAgent() {
    const defaults = structuredClone(SETTINGS_DEFAULTS.personalAgent);
    return this.read("personalAgent", defaults, (v) => mergePersonalAgent(defaults, v));
  }
  getChannels() {
    const defaults = structuredClone(SETTINGS_DEFAULTS.channels);
    return this.read("channels", defaults, (v) => mergeChannels(defaults, v));
  }
  private publicNested<T>(value: T): T {
    const values = this.collectRedactionValues();
    return JSON.parse(JSON.stringify(value, (_, v) => (typeof v === "string" ? redactText(v, values) : v)));
  }
  getImageGen() {
    const defaults = structuredClone(SETTINGS_DEFAULTS.imageGen);
    return this.read("imageGen", defaults, (v) => ({ ...defaults, ...validateImageGenPatch(v) }));
  }
  private publicImageGen() {
    const settings=this.getImageGen();
    return {...this.publicFields(settings),customEndpoints:settings.customEndpoints.map(e=>this.publicFields(e))};
  }
  getSkills() {
    const defaults = structuredClone(SETTINGS_DEFAULTS.skills);
    return this.read("skills", defaults, (v) => ({ ...defaults, ...validateSkillsPatch(v) }));
  }
  getMemory() {
    const defaults = structuredClone(SETTINGS_DEFAULTS.memory);
    return this.read("memory", defaults, (v) => ({
      ...defaults,
      ...validateMemoryPatch(v),
    }));
  }
  private publicModels(hasBackend: (id: string) => boolean) {
    const models = this.getModels(),
      values = this.collectRedactionValues();
    return {
      ...models,
      titleInstructions: redactText(models.titleInstructions, values),
      toolModel: publicModelSpec(models.toolModel, values, hasBackend),
      visionFallbackModel: publicModelSpec(models.visionFallbackModel, values, hasBackend),
    };
  }
  private checkSpecs(specs: (string | undefined)[], hasBackend: (id: string) => boolean) {
    const values = this.collectRedactionValues();
    for (const spec of specs)
      if (spec && spec !== "auto") {
        const { backendId } = parseNewChatModelSpec(spec);
        if (backendId && !hasBackend(backendId)) throw new SettingsError("后端未注册");
        if (backendId && publicModelSpec(spec, values, hasBackend) !== spec)
          throw new SettingsError("模型规格含有密钥");
      }
  }

  getTools() {
    const defaults = structuredClone(SETTINGS_DEFAULTS.tools);
    return this.read("tools", defaults, (v) => ({ ...defaults, ...validateToolsPatch(v) }));
  }
  getThemes() {
    const defaults = structuredClone(SETTINGS_DEFAULTS.themes);
    return this.read("themes", defaults, (v) => ({ ...defaults, ...validateThemesPatch(v) }));
  }
  getKeybindings() {
    const defaults = structuredClone(SETTINGS_DEFAULTS.keybindings);
    return this.read("keybindings", defaults, (v) => ({ ...defaults, ...validateKeybindingsPatch(v) }));
  }
  getVoice() {
    const defaults = structuredClone(SETTINGS_DEFAULTS.voice);
    return this.read("voice", defaults, (v) => ({ ...defaults, ...validateVoicePatch(v) }));
  }

  getCustomThemes() {
    return this.read<CustomThemeDefinition[]>("customThemes", [], (v) => {
      if (!Array.isArray(v) || !v.every((x) => validTheme(x) && Number.isFinite(Reflect.get(x, "updatedAt"))))
        throw new SettingsError("主题格式错误");
      return v;
    });
  }
  private publicUi(ui: UiSettings) {
    return this.publicFields(ui, ["fontFamily", "codeFontFamily", "terminalFontFamily"]);
  }

  private publicVoice(voice: VoiceSettings) {
    return this.publicFields(voice, [
      "asrBaseUrl",
      "asrModel",
      "ttsBaseUrl",
      "ttsModel",
      "ttsVoice",
      "ttsCloudVoice",
      "ttsStyle",
    ]);
  }

  private publicThemes() {
    const values = this.collectRedactionValues();
    return this.getCustomThemes()
      .filter((theme) => redactText(theme.id, values) === theme.id)
      .map((theme) => ({ ...theme, name: redactText(theme.name, values) }));
  }
  private publicThemePreferences(themes = this.getThemes()) {
    const values = this.collectRedactionValues();
    for (const key of ["lightPreset", "darkPreset"] as const) {
      const id = themes[key];
      if (!presets.some(p => p.id === id) && redactText(id, values) !== id)
        themes[key] = SETTINGS_DEFAULTS.themes[key];
    }
    return themes;
  }
  private checkSecrets(input: unknown, namespace: string) {
    const values = this.collectRedactionValues();
    function visit(v: unknown, parent: string, key: string) {
      if (typeof v === "string" && !isFixedSetting(parent, key, v) &&
          (redactText(v, values) !== v || /\bsk-[\w-]{10,}/.test(v)))
        throw new SettingsError("设置包含密钥");
      if (Array.isArray(v)) v.forEach(item => visit(item, parent, key));
      else if (v && typeof v === "object")
        for (const [field, child] of Object.entries(v)) visit(child, key, field);
    }
    visit(input, "", namespace);
  }
  customTheme(method: string, id: string | undefined, body: Record<string, unknown>) {
    const customThemes = this.getCustomThemes(),
      themes = this.getThemes();
    const create = method === "POST";
    if (create ? !!id : !id) throw new SettingsError("主题路径错误");
    checkFields(
      body,
      method === "DELETE" ? [] : create ? ["id", "name", "base", "colors"] : ["name", "base", "colors"],
    );
    this.checkSecrets(body, "customThemes");
    const index = customThemes.findIndex((t) => t.id === id);
    if (!create && index < 0) throw new SettingsError("主题不存在", 404);
    let theme: CustomThemeDefinition | undefined;
    if (method === "DELETE") customThemes.splice(index, 1);
    else {
      const next = { ...(create ? { id: crypto.randomUUID() } : customThemes[index]), ...body, updatedAt: Date.now() };
      if (!validTheme(next)) throw new SettingsError("无效主题或颜色");
      theme = next;
      if (create) {
        if ([...presets, ...customThemes].some((t) => t.id === next.id)) throw new SettingsError("主题已存在", 409);
        if (customThemes.length >= 30) throw new SettingsError("最多 30 个主题");
        customThemes.push(next);
      } else customThemes[index] = next;
    }
    if (themes.lightPreset === id && theme?.base !== "light") themes.lightPreset = SETTINGS_DEFAULTS.themes.lightPreset;
    if (themes.darkPreset === id && theme?.base !== "dark") themes.darkPreset = SETTINGS_DEFAULTS.themes.darkPreset;
    this.store.setSettings({ "settings:customThemes": customThemes, "settings:themes": themes });
    const visible = this.publicThemes();
    return { ok: true, theme: visible.find((item) => item.id === theme?.id), customThemes: visible, themes: this.publicThemePreferences(themes) };
  }
  getPublicSnapshot(hasBackend: (id: string) => boolean, secretStorage = this.getSecretStorageStatus()): PublicSettingsSnapshot {
    if (!secretStorage.ready) {
      // Never copy free text from the database without a complete redaction set.
      const defaults = structuredClone(SETTINGS_DEFAULTS);
      const chat = this.getChat(), ui = this.getUi();
      return {
        ...defaults, desktop: this.getDesktop(), security: this.getSecurity(), tools: this.getTools(),
        general: { ...this.getGeneral(), defaultBackendId: defaults.general.defaultBackendId },
        chat: { ...chat, selectionActions: defaults.chat.selectionActions, fallbackModels: [],
          skillModel: "", newChatModel: "", autoCompactSummaryModel: "" },
        ui: { ...ui, fontFamily: "", codeFontFamily: "", terminalFontFamily: "", strongColor: "" },
        providers: [], acpProviders: [], customThemes: [], prompts: [],
        secretStorage, secrets: this.listSecrets(secretStorage),
      };
    }
    return {
      network:this.publicNetwork(this.getNetwork()), data:this.publicFields(this.getData()), system:this.publicFields(this.getSystem(),["terminalShell"]),
      desktop:this.getDesktop(), updates:this.publicFields(this.getUpdates(),["skippedVersion"]),
      tools:this.getTools(), themes:this.publicThemePreferences(), keybindings:this.getKeybindings(), voice:this.publicVoice(this.getVoice()), customThemes:this.publicThemes(),
      agents: this.publicAgents(this.getAgents(), hasBackend),
      projects: this.publicFields(this.getProjects()),
      git: this.publicFields(this.getGit(), ["commitInstructions", "defaultRemote", "defaultBaseBranch", "branchPrefix"]),
      webSearch: this.publicFields(this.getWebSearch(), ["proxyUrl", "apiKeySecret", "mcpServer", "mcpTool"]),
      general: this.publicGeneral(this.getGeneral(), hasBackend),
      chat: this.publicChat(this.getChat(), hasBackend),
      ui: this.publicUi(this.getUi()),
      security: this.getSecurity(),
      models: this.publicModels(hasBackend),
      skills: this.getSkills(),
      personalAgent:this.publicNested(this.getPersonalAgent()),
      channels:this.publicNested(this.getChannels()),
      imageGen: this.publicImageGen(),
      memory: this.publicFields(this.getMemory()),
      acpProviders: this.listAcpProviders(),
      providers: this.listProviders(),
      prompts: this.listPrompts(),
      secretStorage,
      secrets: this.listSecrets(secretStorage),
    };
  }

  getGeneral(): GeneralSettings {
    return this.read("general", { ...DEFAULT_GENERAL_SETTINGS }, decodeGeneral);
  }

  resolveDefaultBackendId(hasBackend: (id: string) => boolean): string {
    const id = this.getGeneral().defaultBackendId;
    return hasBackend(id) ? id : DEFAULT_GENERAL_SETTINGS.defaultBackendId;
  }

  updateGeneral(patch: Partial<GeneralSettings>, hasBackend: (id: string) => boolean): GeneralSettings {
    const next = { ...this.getGeneral(), ...validateGeneralPatch(patch) };
    if (patch.defaultBackendId !== undefined) {
      if (!hasBackend(next.defaultBackendId)) throw new SettingsError("后端未注册");
      if (publicBackendId(next.defaultBackendId, this.collectRedactionValues(), hasBackend) !== next.defaultBackendId)
        throw new SettingsError("后端标识符含有密钥");
    }
    this.store.setSetting("settings:general", next);
    return next;
  }

  getChat() { return this.read("chat", structuredClone(SETTINGS_DEFAULTS.chat), decodeChat); }
  getUi() { return this.read("ui", structuredClone(SETTINGS_DEFAULTS.ui), decodeUi); }
  getSecurity() { return this.read("security", { ...SETTINGS_DEFAULTS.security }, decodeSecurity); }

  updateChat(input: unknown, hasBackend: (id: string) => boolean) {
    const patch = validateChatPatch(input);
    this.checkSpecs(
      [patch.skillModel, patch.newChatModel, patch.autoCompactSummaryModel, ...(patch.fallbackModels ?? [])],
      hasBackend,
    );
    const next = { ...this.getChat(), ...patch };
    this.store.setSetting("settings:chat", next);
    return next;
  }

  updateUi(patch: unknown) {
    const next = { ...this.getUi(), ...validateUiPatch(patch) };
    this.store.setSetting("settings:ui", next);
    return next;
  }

  updateSecurity(patch: unknown) {
    const next = { ...this.getSecurity(), ...validateSecurityPatch(patch) };
    this.store.setSetting("settings:security", next);
    return next;
  }

  updateNamespace(ns: string, patch: Record<string, unknown>, hasBackend: (id: string) => boolean) {
    if (["agents", "git", "projects", "webSearch"].includes(ns)) {
      const values = this.collectRedactionValues();
      if (Object.entries(patch).some(([key, v]) => {
        if (typeof v !== "string" || isFixedSetting(ns, key, v)) return false;
        if (ns === "agents" && key === "codingAgentBackendId") return sensitiveBackendId(v, values);
        return redactText(v, values) !== v;
      }))
        throw new SettingsError("设置包含密钥");
    }
    if(ns==="chat")this.checkSecrets(patch.selectionActions, "selectionActions");
    if(["network","system","updates","data","desktop","ui","voice","keybindings","themes","tools"].includes(ns))this.checkSecrets(patch, ns);
    switch (ns) {
      case "network": {
        const next = this.mergeNetwork(this.getNetwork(), patch);
        if (next.bindHost && !isIP(next.bindHost)) throw new SettingsError("监听地址必须是有效的 IPv4 或 IPv6 地址");
        const path = next.caCertPath;
        if (
          path &&
          (!statSync(path, { throwIfNoEntry: false })?.isFile() ||
            !readFileSync(path, "utf8").includes("-----BEGIN CERTIFICATE-----"))
        )
          throw new SettingsError("需要有效的 PEM 文件");
        this.store.setSetting("settings:network", next);
        return this.publicNetwork(next);
      }
      case "data": {
        const next = { ...this.getData(), ...validateDataPatch(patch) };
        if (next.syncDir && !statSync(next.syncDir, { throwIfNoEntry: false })?.isDirectory())
          throw new SettingsError("同步目录不存在");
        this.store.setSetting("settings:data", next);
        return this.publicFields(next);
      }
      case "system": {
        const next = { ...this.getSystem(), ...validateSystemPatch(patch) };
        if (
          next.terminalShell &&
          !statSync(Bun.which(next.terminalShell) ?? "", { throwIfNoEntry: false })?.isFile()
        )
          throw new SettingsError("Shell 必须是可执行文件");
        this.store.setSetting("settings:system", next);
        return this.publicFields(next, ["terminalShell"]);
      }
      case "desktop": {
        const next = { ...this.getDesktop(), ...validateDesktopPatch(patch) };
        if (next.hideTrayIcon)
          Object.assign(next, { startMinimized: false, minimizeToTray: false, closeToTray: false });
        this.store.setSetting("settings:desktop", next);
        return next;
      }
      case "updates": {
        const next = { ...this.getUpdates(), ...validateUpdatesPatch(patch) };
        this.store.setSetting("settings:updates", next);
        return this.publicFields(next, ["skippedVersion"]);
      }

      case "tools": {
        const next = { ...this.getTools(), ...validateToolsPatch(patch) };
        this.store.setSetting("settings:tools", next);
        return next;
      }
      case "themes": {
        const next = { ...this.getThemes(), ...validateThemesPatch(patch) };
        const all = [...presets, ...this.getCustomThemes()];
        if (
          !all.some((t) => t.id === next.lightPreset && t.base === "light") ||
          !all.some((t) => t.id === next.darkPreset && t.base === "dark")
        )
          throw new SettingsError("主题不存在或明暗模式不匹配");
        this.store.setSetting("settings:themes", next);
        return this.publicThemePreferences(next);
      }
      case "keybindings": {
        const next = { ...this.getKeybindings(), ...validateKeybindingsPatch(patch) };
        this.store.setSetting("settings:keybindings", next);
        return next;
      }
      case "voice": {
        const next = { ...this.getVoice(), ...validateVoicePatch(patch) };
        this.store.setSetting("settings:voice", next);
        return this.publicVoice(next);
      }

      case "agents": {
        const next = { ...this.getAgents(), ...validateAgentsPatch(patch) };
        if (next.codingAgentBackendId && !hasBackend(next.codingAgentBackendId)) throw new SettingsError("后端未注册");
        this.store.setSetting("settings:agents", next);
        return this.publicAgents(next, hasBackend);
      }
      case "projects": {
        const next = { ...this.getProjects(), ...validateProjectsPatch(patch) };
        for (const path of [next.defaultCwd, next.worktreesDir])
          if (path && !statSync(path, { throwIfNoEntry: false })?.isDirectory()) throw new SettingsError("目录不存在");
        this.store.setSetting("settings:projects", next);
        return this.publicFields(next);
      }
      case "git": {
        const next = { ...this.getGit(), ...validateGitPatch(patch) };
        this.store.setSetting("settings:git", next);
        return this.publicFields(next);
      }
      case "webSearch": {
        const next = { ...this.getWebSearch(), ...validateWebSearchPatch(patch) };
        this.store.setSetting("settings:webSearch", next);
        return this.publicFields(next);
      }

      case "models": {
        const fields = validateModelsPatch(patch);
        this.checkSpecs([fields.toolModel, fields.visionFallbackModel], hasBackend);
        this.store.setSetting("settings:models", { ...this.getModels(), ...fields });
        return this.publicModels(hasBackend);
      }
      case "personalAgent": {
        this.checkSecrets(patch,ns);
        const next=mergePersonalAgent(this.getPersonalAgent(),patch);
        this.store.setSetting("settings:personalAgent",next);
        return this.publicNested(next);
      }
      case "channels": {
        this.checkSecrets(patch,ns);
        const next=mergeChannels(this.getChannels(),patch);
        this.store.setSetting("settings:channels",next);
        return this.publicNested(next);
      }
      case "imageGen": {
        this.checkSecrets(patch,ns);
        const next=normalizeImageGen({...this.getImageGen(),...validateImageGenPatch(patch)});
        this.store.setSetting("settings:imageGen",next);
        return this.publicImageGen();
      }
      case "skills": {
        const next = {...this.getSkills(), ...validateSkillsPatch(patch)};
        this.store.setSetting("settings:skills", next);
        return next;
      }
      case "memory": {
        this.checkSecrets(patch,ns);
        const fields = validateMemoryPatch(patch);
        if (fields.memoryToolModel) this.checkSpecs([fields.memoryToolModel],hasBackend);
        const next = { ...this.getMemory(), ...fields };
        this.store.setSetting("settings:memory", next);
        return this.publicFields(next);
      }
      case "general":
        return this.publicGeneral(this.updateGeneral(patch, hasBackend), hasBackend);
      case "chat":
        return this.publicChat(this.updateChat(patch, hasBackend), hasBackend);
      case "ui":
        return this.publicUi(this.updateUi(patch));
      case "security":
        return this.updateSecurity(patch);
      default:
        throw new SettingsError("未知设置分区");
    }
  }

  resetSettings(req: unknown): SettingsNamespace[] {
    if (!isRecord(req)) throw new SettingsError("无效的重置请求");
    let targets: unknown[] = [req];
    if ("scope" in req) {
      checkFields(req, ["scope"]);
      if (req.scope !== "all") throw new SettingsError("无效的重置范围");
      targets = Object.keys(SETTINGS_DEFAULTS).map(namespace => ({namespace}));
    } else if ("targets" in req) {
      checkFields(req, ["targets"]);
      if (!Array.isArray(req.targets) || !req.targets.length) throw new SettingsError("缺少重置目标");
      targets = req.targets;
    }
    const current = {
      network:this.getNetwork(), data:this.getData(), system:this.getSystem(), desktop:this.getDesktop(), updates:this.getUpdates(),
      tools:this.getTools(), themes:this.getThemes(), keybindings:this.getKeybindings(), voice:this.getVoice(),
      agents: this.getAgents(),
      projects: this.getProjects(),
      git: this.getGit(),
      webSearch: this.getWebSearch(),
      models: this.getModels(),
      skills: this.getSkills(),
      personalAgent:this.getPersonalAgent(),
      channels:this.getChannels(),
      imageGen: this.getImageGen(),
      memory: this.getMemory(),
      general: this.getGeneral(),
      chat: this.getChat(),
      security: this.getSecurity(),
      ui: this.getUi(),
    };
    const reset = new Set<SettingsNamespace>();
    for (const target of targets) {
      if (!isRecord(target) || typeof target.namespace !== "string" || !Object.hasOwn(SETTINGS_DEFAULTS,target.namespace))
        throw new SettingsError("无效的重置目标");
      checkFields(target, ["namespace","field"]);
      const ns = target.namespace as SettingsNamespace;
      const defaults = structuredClone(SETTINGS_DEFAULTS[ns]);
      const field = target.field;
      if (field === undefined) Object.assign(current[ns], defaults);
      else {
        if (typeof field !== "string" || !Object.hasOwn(defaults,field)) throw new SettingsError("未知设置字段");
        Object.assign(current[ns], { [field]: Reflect.get(defaults,field) });
      }
      reset.add(ns);
    }
    if (reset.has("imageGen")) current.imageGen = normalizeImageGen(current.imageGen);
    if (current.desktop.hideTrayIcon) Object.assign(current.desktop,{closeToTray:false,minimizeToTray:false,startMinimized:false});
    this.store.setSettings(Object.fromEntries([...reset].map(ns => ["settings:" + ns,current[ns]])));
    return [...reset];
  }

  resolveNewSessionDefaults(hasBackend: (id: string) => boolean, latest?: SessionRecord) {
    const { newChatModel, defaultReasoningEffort: effort, isolatedByDefault } = this.getChat();
    const spec = newChatModel === "lastUsed" ? latest : parseNewChatModelSpec(newChatModel);
    const selected = spec?.backendId && hasBackend(spec.backendId) ? spec : undefined;
    return {
      backendId: selected?.backendId ?? this.resolveDefaultBackendId(hasBackend),
      model: selected?.model,
      reasoningEffort: effort === "lastUsed" ? latest?.reasoningEffort : effort === "default" ? undefined : effort,
      isolated: isolatedByDefault,
    };
  }

  private readProviders() {
    return this.read<Record<string, ProviderRecord>>("providers", {}, (value) => {
      this.mapCredentials("providers", value, (v, scope) => this.decodeCredential(v, scope, true));
      const result: Record<string, ProviderRecord> = {};
      if (isRecord(value))
        for (const [id, row] of Object.entries(value)) {
          if (!isRecord(row) || typeof row.updatedAt !== "number" || !/^api:[a-z0-9][a-z0-9_-]{0,47}$/.test(id))
            continue;
          const { custom, updatedAt, ...rest } = row;
          if (custom === true || this.providers.some((p) => p.id === id))
            result[id] = providerPatch({ custom: custom === true, updatedAt }, rest);
        }
      return result;
    });
  }
  private readAcp() {
    return this.read<Record<string, AcpRecord>>("acp_providers", {}, (value) => {
      this.mapCredentials("acp_providers", value, (v, scope) => this.decodeCredential(v, scope, true));
      const result: Record<string, AcpRecord> = {};
      if (isRecord(value))
        for (const [id, row] of Object.entries(value)) {
          if (!isRecord(row) || typeof row.updatedAt !== "number" || !/^acp:[a-z0-9][a-z0-9_-]{0,47}$/.test(id))
            continue;
          const { custom, updatedAt, ...rest } = row;
          if (custom === true || BUILTIN_ACP_PROVIDERS.some((p) => p.id === id))
            result[id] = acpPatch({ custom: custom === true, updatedAt }, rest);
        }
      return result;
    });
  }
  apiDescriptors(): ProviderDescriptor[] {
    return [
      ...this.providers,
      ...Object.entries(this.readProviders())
        .filter(([, r]) => r.custom)
        .map(([id]) => ({
          id,
          name: id,
          description: "",
          defaultBaseUrl: "",
          defaultModel: "",
          apiKeyEnv: "",
          baseUrlEnv: "",
        })),
    ];
  }
  listProviders(): ProviderStatusView[] {
    const records = this.readProviders(),
      values = this.collectRedactionValues();
    return this.apiDescriptors().map((p) => {
      const row = records[p.id] ?? {};
      const { apiKey, modelApiKeys, customHeaders, custom, ...rest } = row;
      const envUrl = normalizeProviderBaseUrl(process.env[p.baseUrlEnv]);
      const key = apiKey || process.env[p.apiKeyEnv]?.trim();
      const headers = Object.entries(customHeaders ?? {});
      const view = {
        ...p,
        ...rest,
        builtin: !custom,
        enabled: row.enabled ?? true,
        models: row.models ?? [],
        requireApiKey: row.requireApiKey ?? true,
        useMaxCompletionTokens: row.useMaxCompletionTokens ?? false,
        baseUrl: row.cloudflare
          ? buildCloudflareGatewayUrl(row.cloudflare)
          : row.baseUrl || envUrl || p.defaultBaseUrl,
        customHeaders: Object.fromEntries(
          headers.map(([k, v]) => [k, SENSITIVE_PROVIDER_HEADER.test(k) ? maskApiKey(v) : v]),
        ),
        sensitiveHeaderNames: headers.map(([k]) => k).filter((k) => SENSITIVE_PROVIDER_HEADER.test(k)),
        modelApiKeyMasks: Object.fromEntries(
          Object.entries(modelApiKeys ?? {}).map(([k, v]) => [k, maskApiKey(v)]),
        ),
      };
      return {
        ...publicProviderFields(view, values),
        id: publicBackendId(p.id, values, () => true),
        format: row.format ?? "openai",
        baseUrlSource: row.baseUrl || row.cloudflare ? "settings" : envUrl ? "env" : "default",
        apiKeyConfigured: !!key,
        apiKeySource: apiKey ? "settings" : key ? "env" : "none",
        apiKeyMask: key ? maskApiKey(key) : null,
      };
    });
  }
  resolveProviderOverride(id: string, metadataOnly=false): ProviderRuntimeOverride | undefined {
    if(!id.startsWith("api:"))return;
    if(!metadataOnly)this.requireUnlocked();
    const row = this.readProviders()[id];
    if (!row) return;
    const { updatedAt, custom, ...rest } = row;
    return rest;
  }
  acpConfigs(): AcpProviderStatusView[] {
    const records = this.readAcp();
    const items: AcpProviderDescriptor[] = [
      ...BUILTIN_ACP_PROVIDERS,
      ...Object.entries(records)
        .filter(([, r]) => r.custom)
        .map(([id]) => ({ id, name: id, description: "", defaultArgs: [], defaultCommand: "" })),
    ];
    return items.map((p) => {
      const row = records[p.id] ?? {};
      const command = row.command ?? p.defaultCommand;
      const args = row.args ?? p.defaultArgs;
      const enabled = row.enabled ?? true;
      const npxPackage = row.npxPackage ?? p.npxPackage;
      const npxArgs = row.npxArgs ?? p.npxArgs;
      const binaryDistribution = row.binaryDistribution ?? p.binaryDistribution;
      const registryId = row.registryId ?? p.registryId;
      const registryVersion = row.registryVersion ?? p.registryVersion;
      const launch = this.acpLaunchResolver
        ? this.acpLaunchResolver({
            id: p.id,
            command,
            args,
            defaultCommand: p.defaultCommand,
            npxPackage,
            npxArgs,
            binaryDistribution,
            deprecatedPackages: p.deprecatedPackages,
            registryId,
            registryVersion,
          })
        : null;
      const localResolved = command ? resolveExecutable(command) : null;
      const fallbackLaunch =
        launch ??
        (localResolved
          ? { launcher: "local" as AcpLaunchMode, source: localResolved, command: localResolved }
          : npxPackage && (!row.command || row.command === p.defaultCommand)
            ? resolveExecutable("npx")
              ? { launcher: "npx" as AcpLaunchMode, source: npxPackage, command: resolveExecutable("npx")! }
              : resolveExecutable("bunx")
                ? { launcher: "bunx" as AcpLaunchMode, source: npxPackage, command: resolveExecutable("bunx")! }
                : null
            : null);
      const resolvedCommand =
        fallbackLaunch?.launcher === "local" || fallbackLaunch?.launcher === "managed-binary"
          ? fallbackLaunch.source
          : null;
      const companionDetected = p.companionCommand ? resolveExecutable(p.companionCommand) !== null : undefined;
      return {
        id: p.id,
        name: row.name ?? p.name,
        description: row.description ?? p.description,
        builtin: !row.custom,
        command,
        args,
        env: row.env ?? {},
        secretKeys: row.secretKeys ?? [],
        modelMapping: row.modelMapping ?? {},
        permissionPolicy: (row.permissionPolicy ?? "ask") as AcpPermissionPolicy,
        enabled,
        linkedProviderId: row.linkedProviderId,
        defaultModel: row.defaultModel ?? p.defaultModel,
        updatedAt: row.updatedAt,
        available: enabled && fallbackLaunch !== null,
        resolvedCommand,
        launchMode: fallbackLaunch?.launcher ?? null,
        launchSource: fallbackLaunch?.source ?? null,
        defaultCommand: p.defaultCommand,
        defaultArgs: p.defaultArgs,
        companionCommand: p.companionCommand,
        companionDetected,
        installHint: p.installHint,
        loginCommand: p.loginCommand,
        npxPackage,
        npxArgs,
        binaryDistribution,
        deprecatedPackages: p.deprecatedPackages,
        registryId,
        registryVersion,
        icon: row.icon ?? p.icon,
      };
    });
  }
  listAcpProviders() {
    const values = this.collectRedactionValues();
    return this.acpConfigs().map((p) => ({
      ...publicProviderFields(p, values),
      id: publicBackendId(p.id, values, () => true),
      linkedProviderId: p.linkedProviderId && !sensitiveBackendId(p.linkedProviderId, values) ? p.linkedProviderId : undefined,
    }));
  }
  acpEnv(p: AcpProviderStatusView) {
    if (p.secretKeys.length > 0 || Boolean(p.linkedProviderId) || Object.keys(p.env).length > 0) {
      this.requireUnlocked();
    }
    const privateKeys = this.collectPrivateEnvKeys();
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env))
      if (v && !privateKeys.has(k.toUpperCase()) && !SENSITIVE_PROVIDER_HEADER.test(k)) env[k] = v;
    const secrets = this.readSecrets();
    for (const k of p.secretKeys) {
      const value = secrets[k]?.value ?? process.env[k];
      if (!value) throw new SettingsError("指定的 ACP 密钥不存在");
      env[k] = value;
    }
    if (p.linkedProviderId) {
      const descriptor = this.apiDescriptors().find((a) => a.id === p.linkedProviderId);
      if (!descriptor) throw new SettingsError("关联提供商不存在");
      const config = this.resolveProviderOverride(descriptor.id);
      if (config?.enabled === false) throw new SettingsError("关联提供商已停用");
      const key = config?.apiKey || process.env[descriptor.apiKeyEnv];
      const prefix = config?.format === "anthropic" ? "ANTHROPIC" : "OPENAI";
      if (key) env[prefix + "_API_KEY"] = key;
      env[prefix + "_BASE_URL"] = config?.cloudflare
        ? buildCloudflareGatewayUrl(config.cloudflare)
        : config?.baseUrl || process.env[descriptor.baseUrlEnv] || descriptor.defaultBaseUrl;
    }
    return { ...env, ...p.env };
  }
  updateProvider(id: string, patch: ProviderConfigPatch) {
    this.changeProvider(id, patch, "update");
    return this.listProviders().find((p) => p.id === id)!;
  }
  changeProvider(
    id: string,
    patch: ProviderConfigPatch | AcpProviderConfigPatch,
    action: "create" | "update" | "delete",
  ) {
    const acp = id.startsWith("acp:");
    const records = acp ? this.readAcp() : this.readProviders();
    const builtin = (acp ? BUILTIN_ACP_PROVIDERS : this.providers).some((p) => p.id === id);
    const exists = builtin || Object.hasOwn(records, id);
    if (action === "create") {
      requireValid(/^(api|acp):[a-z0-9][a-z0-9_-]{0,47}$/.test(id));
      if (exists) throw new SettingsError("Provider 已存在", 409);
      requireValid(Object.values(records).filter((r) => r.custom).length < (acp ? 30 : 50));
    } else if (!exists) throw new SettingsError("未知 Provider", 404);
    if (action === "delete") {
      if (builtin) throw new SettingsError("内置提供商不可删除");
      delete records[id];
    } else {
      const current = { ...records[id], custom: !builtin, updatedAt: Date.now() };
      if (acp) {
        const next = acpPatch(current as AcpRecord, patch);
        if ("linkedProviderId" in patch && next.linkedProviderId && sensitiveBackendId(next.linkedProviderId, this.collectRedactionValues()))
          throw new SettingsError("关联后端标识符含有密钥");
        requireValid(builtin || next.command || next.npxPackage || next.binaryDistribution);
        records[id] = next;
      } else {
        const next = providerPatch(current as ProviderRecord, patch);
        requireValid(builtin || next.baseUrl || next.cloudflare);
        records[id] = next;
      }
    }
    this.saveCredentials(acp ? "acp_providers" : "providers", records);
  }

  private publicPrompt(prompt: PromptTemplate, secrets: string[]): PromptTemplate {
    return {
      ...prompt,
      name: redactText(prompt.name, secrets),
      title: redactText(prompt.title, secrets),
      description: prompt.description && redactText(prompt.description, secrets),
      content: redactText(prompt.content, secrets),
    };
  }

  listPrompts(): PromptTemplate[] {
    const secrets = this.collectRedactionValues();
    return this.readPrompts().map(prompt => this.publicPrompt(prompt, secrets));
  }

  private readPrompts(): PromptTemplate[] {
    return this.read<PromptTemplate[]>("prompts", [], (value) => {
      if (!Array.isArray(value) || value.length > 100) return [];
      return value
        .map((row) => {
          if (!row || typeof row.id !== "string" || typeof row.updatedAt !== "number")
            throw new SettingsError("模板损坏");
          return { id: row.id, updatedAt: row.updatedAt, ...promptFields(row) };
        })
        .sort(byName);
    });
  }

  createPrompt(input: PromptInput): PromptTemplate {
    return this.savePrompt(input);
  }

  updatePrompt(id: string, patch: PromptPatch): PromptTemplate {
    return this.savePrompt(patch, id);
  }

  private savePrompt(patch: PromptPatch, id?: string): PromptTemplate {
    checkFields(patch, ["name", "title", "description", "content"]);
    const prompts = this.readPrompts();
    const current = prompts.find((p) => p.id === id);
    if (id !== undefined && !current) throw new SettingsError("模板不存在", 404);
    const fields = { ...current, ...patch };
    if (current && fields.description === null) delete fields.description;
    const input = promptFields(fields as PromptInput);
    if (prompts.some((p) => p.id !== id && p.name === input.name)) throw new SettingsError("模板名已存在", 409);
    if (!current && prompts.length >= 100) throw new SettingsError("最多保存 100 条模板");
    const prompt = { ...input, id: id ?? crypto.randomUUID(), updatedAt: Date.now() };
    this.store.setSetting("settings:prompts", [...prompts.filter((p) => p !== current), prompt].sort(byName));
    return this.publicPrompt(prompt, this.collectRedactionValues());
  }

  deletePrompt(id: string): boolean {
    const prompts = this.readPrompts();
    const next = prompts.filter((p) => p.id !== id);
    if (next.length === prompts.length) return false;
    this.store.setSetting("settings:prompts", next);
    return true;
  }

  private readSecrets(forWrite = false): Record<string, SecretRecord> {
    let value: unknown;
    try {
      value = this.store.getSetting("settings:secrets", {});
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      if (forWrite) throw new SettingsError("密钥数据损坏，无法保存", 409);
      return {};
    }
    const result: Record<string, SecretRecord> = {};
    if (!isRecord(value)) {
      if (forWrite) throw new SettingsError("密钥数据损坏，无法保存", 409);
      return {};
    }
    for (const [key, row] of Object.entries(value)) {
      if (!validKey(key) || !isRecord(row) || typeof row.updatedAt !== "number" || typeof row.value !== "string") {
        if (forWrite) throw new SettingsError("密钥数据损坏，无法保存", 409);
        continue;
      }
      const decoded = this.decodeCredential(row.value, "secret:" + key, !forWrite);
      if (decoded !== null && !validSecret(decoded)) {
        if (forWrite) throw new SettingsError("密钥数据损坏，无法保存", 409);
        continue;
      }
      // A damaged optional note must never invalidate the credential or its siblings.
      const record: SecretRecord = { value: decoded ?? "", updatedAt: row.updatedAt };
      if (!forWrite) {
        record.encrypted = row.value.startsWith("enc:v1:");
        record.decryptError = decoded === null;
      }
      try {
        Object.assign(record, secretNote(row.note, decoded));
      } catch (error) {
        if (!(error instanceof SettingsError)) throw error;
      }
      result[key] = record;
    }
    return result;
  }

  collectPrivateEnvKeys(): Set<string> {
    return new Set(
      [
        ...PRIVATE_PROVIDER_ENV_KEYS,
        ...this.providers.map((p) => p.apiKeyEnv),
        ...Object.keys(this.readSecrets()),
        ...Object.values(this.readAcp()).flatMap((p) => p.secretKeys ?? []),
      ].map((key) => key.toUpperCase()),
    );
  }

  collectRedactionValues(): string[] {
    const values = new Set<string>();
    function add(value: string | undefined) {
      if (!value) return;
      values.add(value);
      const trimmed = value.trim();
      if (trimmed) values.add(trimmed);
    }
    for (const { value, decryptError } of Object.values(this.readSecrets())) if (!decryptError) add(value);
    for (const { apiKey, modelApiKeys, customHeaders } of Object.values(this.readProviders())) {
      add(apiKey);
      for (const value of Object.values(modelApiKeys ?? {})) add(value);
      for (const [name, value] of Object.entries(customHeaders ?? {})) {
        if (!SENSITIVE_PROVIDER_HEADER.test(name)) continue;
        add(value);
        if (/^\s*Bearer\s+/i.test(value)) add(value.replace(/^\s*Bearer\s+/i, ""));
      }
    }
    for (const p of Object.values(this.readAcp()))
      for (const [name, value] of Object.entries(p.env ?? {})) if (SENSITIVE_PROVIDER_HEADER.test(name)) add(value);
    // Includes ACP secretKeys alongside built-in and settings-managed credentials.
    const keys = this.collectPrivateEnvKeys();
    for (const [key, value] of Object.entries(process.env)) if (keys.has(key.toUpperCase())) add(value);
    return [...values].sort((a, b) => b.length - a.length);
  }

  listSecrets(status = this.getSecretStorageStatus()): SecretMetadata[] {
    // A later key rotation can make a previously harmless note sensitive.
    const rows = Object.entries(this.readSecrets());
    if (!status.ready) return rows.map(([key, { updatedAt, encrypted, decryptError }]) => ({
      key, updatedAt, encrypted, decryptError,
    }));
    const values = rows.some(([,row])=>row.note) ? this.collectRedactionValues() : [];
    return rows.map(([key,{updatedAt,note,encrypted,decryptError}]) => ({
      key, updatedAt, encrypted, decryptError, ...(note && {note:redactText(note,values)}),
    }));
  }

  setSecret(key: string, value: string, note?: unknown): SecretMetadata {
    if (!validKey(key)) throw new SettingsError("无效或保留的环境变量名");
    if (!validSecret(value)) throw new SettingsError("值须非空、无 NUL 且不超过 16384 字节");
    const secrets = this.readSecrets(true);
    if (!secrets[key] && Object.keys(secrets).length >= 100) throw new SettingsError("最多保存 100 条密钥");
    const updatedAt = Date.now();
    const metadata = { updatedAt, ...secretNote(note,value) };
    if (metadata.note && redactText(metadata.note,this.collectRedactionValues()) !== metadata.note)
      throw new SettingsError("备注不能包含密钥");
    secrets[key] = { value, ...metadata };
    this.saveCredentials("secrets", secrets);
    return {key,...metadata};
  }

  deleteSecret(key: string): boolean {
    if (!validKey(key)) throw new SettingsError("无效或保留的环境变量名");
    const secrets = this.readSecrets(true);
    if (!secrets[key]) return false;
    delete secrets[key];
    this.saveCredentials("secrets", secrets);
    return true;
  }

  createSecretsService(): SecretsService {
    return {
      isReady: () => this.getSecretStorageStatus().ready,
      listKeys: () => this.listSecrets(),
      getRedactionValues: () => this.collectRedactionValues(),
      has: (key) => validKey(key) && Object.hasOwn(this.readSecrets(), key),
      resolveEnv: (keys) => {
        this.requireUnlocked();
        const secrets = this.readSecrets();
        const env: Record<string, string> = {};
        for (const key of keys) {
          if (!validKey(key) || !secrets[key]) throw new SettingsError("密钥无效或不存在");
          env[key] = secrets[key].value;
        }
        return env;
      },
    };
  }
}
