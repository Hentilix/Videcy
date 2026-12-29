import type { SessionStore } from "./store";
import type {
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

export class SettingsError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 = 400,
  ) {
    super(message);
  }
}

export const DEFAULT_GENERAL_SETTINGS: GeneralSettings = {
  defaultBackendId: "local:harness",
  theme: "light",
  fontSize: "md",
  density: "comfortable",
};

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

type ProviderRecord = ProviderRuntimeOverride & { updatedAt: number };
type SecretRecord = { value: string; updatedAt: number };
type PromptInput = Omit<PromptTemplate, "id" | "updatedAt">;
type PromptPatch = Partial<Omit<PromptInput, "description"> & { description: string | null }>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function checkFields(input: object, fields: string[]) {
  if (Object.keys(input).some((key) => !fields.includes(key))) throw new SettingsError("未知设置字段");
}

function generalSettings({ defaultBackendId, theme, fontSize, density }: GeneralSettings): GeneralSettings {
  if (
    typeof defaultBackendId !== "string" ||
    !defaultBackendId.trim() ||
    !["dark", "light"].includes(theme) ||
    !["sm", "md", "lg"].includes(fontSize) ||
    !["compact", "comfortable"].includes(density)
  )
    throw new SettingsError("无效的通用设置");
  return { defaultBackendId, theme, fontSize, density };
}

export function normalizeProviderBaseUrl(raw: string | undefined): string | undefined {
  // Check raw delimiters as URL.search and URL.hash omit empty '?' and '#'.
  if (!raw || /[?#\x00-\x1f\x7f-\x9f]/.test(raw)) return;
  const url = URL.parse(raw);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) return;
  return raw.trim().replace(/\/+$/, "");
}

function providerPatch(current: ProviderRuntimeOverride, patch: ProviderConfigPatch): ProviderRuntimeOverride {
  const next: ProviderRuntimeOverride = {};
  for (const field of ["apiKey", "baseUrl", "defaultModel"] as const) {
    const raw = patch[field] === undefined ? current[field] : patch[field];
    if (raw == null) continue;
    if (typeof raw !== "string" || !raw.trim() || /[\r\n\0]/.test(raw)) throw new SettingsError("无效的 Provider 配置");
    const value = raw.trim();
    if (field === "apiKey" && raw.length > 512) throw new SettingsError("API Key 过长");
    if (field === "baseUrl") {
      const baseUrl = normalizeProviderBaseUrl(raw);
      if (!baseUrl) throw new SettingsError("请输入不含凭据、查询参数和片段的 HTTP(S) Base URL");
      next.baseUrl = baseUrl;
    } else {
      next[field] = value;
    }
  }
  return next;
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

export class SettingsManager {
  constructor(
    private store: SessionStore,
    private providers: readonly ProviderDescriptor[],
  ) {}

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

  getPublicSnapshot(): PublicSettingsSnapshot {
    return {
      general: this.getGeneral(),
      providers: this.listProviders(),
      prompts: this.listPrompts(),
      secrets: this.listSecrets(),
    };
  }

  getGeneral(): GeneralSettings {
    return this.read("general", { ...DEFAULT_GENERAL_SETTINGS }, (value) => generalSettings(value as GeneralSettings));
  }

  resolveDefaultBackendId(hasBackend: (id: string) => boolean): string {
    const id = this.getGeneral().defaultBackendId;
    return hasBackend(id) ? id : DEFAULT_GENERAL_SETTINGS.defaultBackendId;
  }

  updateGeneral(patch: Partial<GeneralSettings>, hasBackend: (id: string) => boolean): GeneralSettings {
    checkFields(patch, Object.keys(DEFAULT_GENERAL_SETTINGS));
    const next = generalSettings({ ...this.getGeneral(), ...patch });
    if (patch.defaultBackendId !== undefined && !hasBackend(next.defaultBackendId))
      throw new SettingsError("后端未注册");
    this.store.setSetting("settings:general", next);
    return next;
  }

  private readProviders(): Record<string, ProviderRecord> {
    return this.read("providers", {}, (value) => {
      const result: Record<string, ProviderRecord> = {};
      if (!isRecord(value)) return result;
      for (const { id } of this.providers) {
        const row = value[id];
        if (isRecord(row) && typeof row.updatedAt === "number") {
          result[id] = { ...providerPatch({}, row), updatedAt: row.updatedAt };
        }
      }
      return result;
    });
  }

  listProviders(): ProviderStatusView[] {
    const records = this.readProviders();
    return this.providers.map((provider) => {
      const row = records[provider.id];
      const envUrl = normalizeProviderBaseUrl(process.env[provider.baseUrlEnv]);
      const apiKey = row?.apiKey || process.env[provider.apiKeyEnv]?.trim();
      return {
        ...provider,
        baseUrl: (row?.baseUrl || envUrl || provider.defaultBaseUrl).replace(/\/+$/, ""),
        defaultModel: row?.defaultModel || provider.defaultModel,
        baseUrlSource: row?.baseUrl ? "settings" : envUrl ? "env" : "default",
        apiKeyConfigured: Boolean(apiKey),
        apiKeySource: row?.apiKey ? "settings" : apiKey ? "env" : "none",
        apiKeyMask: apiKey ? maskApiKey(apiKey) : null,
        updatedAt: row?.updatedAt,
      };
    });
  }

  resolveProviderOverride(providerId: string): ProviderRuntimeOverride | undefined {
    const records = this.readProviders();
    if (!Object.hasOwn(records, providerId)) return undefined;
    const row = records[providerId];
    const { updatedAt, ...override } = row;
    return override;
  }

  updateProvider(providerId: string, patch: ProviderConfigPatch): ProviderStatusView {
    if (!this.providers.some((p) => p.id === providerId)) throw new SettingsError("未知 Provider", 404);
    checkFields(patch, ["baseUrl", "apiKey", "defaultModel"]);
    const records = this.readProviders();
    const next = providerPatch(records[providerId] ?? {}, patch);
    if (Object.keys(next).length) records[providerId] = { ...next, updatedAt: Date.now() };
    else delete records[providerId];
    this.store.setSetting("settings:providers", records);
    return this.listProviders().find((p) => p.id === providerId)!;
  }

  listPrompts(): PromptTemplate[] {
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
    const prompts = this.listPrompts();
    const current = prompts.find((p) => p.id === id);
    if (id !== undefined && !current) throw new SettingsError("模板不存在", 404);
    const fields = { ...current, ...patch };
    if (current && fields.description === null) delete fields.description;
    const input = promptFields(fields as PromptInput);
    if (prompts.some((p) => p.id !== id && p.name === input.name)) throw new SettingsError("模板名已存在", 409);
    if (!current && prompts.length >= 100) throw new SettingsError("最多保存 100 条模板");
    const prompt = { ...input, id: id ?? crypto.randomUUID(), updatedAt: Date.now() };
    this.store.setSetting("settings:prompts", [...prompts.filter((p) => p !== current), prompt].sort(byName));
    return prompt;
  }

  deletePrompt(id: string): boolean {
    const prompts = this.listPrompts();
    const next = prompts.filter((p) => p.id !== id);
    if (next.length === prompts.length) return false;
    this.store.setSetting("settings:prompts", next);
    return true;
  }

  private readSecrets(): Record<string, SecretRecord> {
    return this.read("secrets", {}, (value) => {
      const result: Record<string, SecretRecord> = {};
      if (!isRecord(value)) return result;
      for (const [key, row] of Object.entries(value)) {
        if (validKey(key) && isRecord(row) && typeof row.updatedAt === "number" && validSecret(row.value)) {
          result[key] = { value: row.value, updatedAt: row.updatedAt };
        }
      }
      return result;
    });
  }

  collectPrivateEnvKeys(): Set<string> {
    return new Set([...PRIVATE_PROVIDER_ENV_KEYS, ...this.providers.map(p => p.apiKeyEnv),
      ...this.listSecrets().map(s => s.key)].map(key => key.toUpperCase()));
  }

  private secretValues(): Set<string> {
    const values = new Set<string>();
    for (const {value} of Object.values(this.readSecrets())) {
      values.add(value);
      if (value.trim()) values.add(value.trim());
    }
    return values;
  }

  collectRedactionValues(): string[] {
    const values = this.secretValues();
    for (const {apiKey} of Object.values(this.readProviders())) if (apiKey) values.add(apiKey);
    const keys = this.collectPrivateEnvKeys();
    for (const [key, value] of Object.entries(process.env)) {
      if (value && keys.has(key.toUpperCase())) {
        values.add(value);
        if (value.trim()) values.add(value.trim());
      }
    }
    return [...values].sort((a,b) => b.length - a.length);
  }

  listSecrets(): SecretMetadata[] {
    return Object.entries(this.readSecrets()).map(([key, { updatedAt }]) => ({ key, updatedAt }));
  }

  setSecret(key: string, value: string): SecretMetadata {
    if (!validKey(key)) throw new SettingsError("无效或保留的环境变量名");
    if (!validSecret(value)) throw new SettingsError("值须非空、无 NUL 且不超过 16384 字节");
    const secrets = this.readSecrets();
    if (!secrets[key] && Object.keys(secrets).length >= 100) throw new SettingsError("最多保存 100 条密钥");
    const updatedAt = Date.now();
    secrets[key] = { value, updatedAt };
    this.store.setSetting("settings:secrets", secrets);
    return { key, updatedAt };
  }

  deleteSecret(key: string): boolean {
    if (!validKey(key)) throw new SettingsError("无效或保留的环境变量名");
    const secrets = this.readSecrets();
    if (!secrets[key]) return false;
    delete secrets[key];
    this.store.setSetting("settings:secrets", secrets);
    return true;
  }

  createSecretsService(): SecretsService {
    return {
      listKeys: () => this.listSecrets(),
      getRedactionValues: () => this.collectRedactionValues(),
      has: (key) => validKey(key) && Object.hasOwn(this.readSecrets(), key),
      resolveEnv: (keys) => {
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
