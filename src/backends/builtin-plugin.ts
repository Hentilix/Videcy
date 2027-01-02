import { BUILTIN_ACP_PROVIDERS, type SettingsManager } from "../core/settings";
import {
  AcpIdlePool,
  createAcpBackend,
  type AcpMcpServerInput,
  type AcpPermissionDecision,
  type AcpPermissionRequest,
  type AcpSessionStateStore,
} from "./acp-backend";
import { getAcpBinBaseDir, installManagedBinary } from "./acp-binary-manager";
import type { ChatSettings, ProviderDescriptor, ProviderRuntimeOverride, RunRequest, VidecyPlugin } from "../core/types";
import { createAgyBackend } from "./cli-agy";
import { createCodexBackend } from "./cli-codex";
import { createOpenAiCompatBackend } from "./api-openai";
import { createLocalHarnessBackend } from "./local-harness";

export const BUILTIN_API_PROVIDERS: readonly ProviderDescriptor[] = [
  {
    id: "api:deepseek",
    name: "DeepSeek Official API",
    description: "Official DeepSeek Chat Completions SSE API (requires DEEPSEEK_API_KEY).",
    baseUrlEnv: "DEEPSEEK_BASE_URL",
    apiKeyEnv: "DEEPSEEK_API_KEY",
    defaultBaseUrl: "https://api.deepseek.com/v1",
    defaultModel: "deepseek-chat",
  },
  {
    id: "api:openai",
    name: "OpenAI Official API",
    description: "Official OpenAI-compatible SSE API (requires OPENAI_API_KEY).",
    baseUrlEnv: "OPENAI_BASE_URL",
    apiKeyEnv: "OPENAI_API_KEY",
    defaultBaseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4o-mini",
  },
];

export function createBuiltinBackendsPlugin(
  options: {
    settings?: SettingsManager;
    guardedFetch?:import("../core/network").GuardedFetch;
    selectTools?: import("./api-openai").OpenAiCompatConfig["selectTools"];
    resolveChatSettings?: () => ChatSettings;
    getRedactionValues?: () => readonly string[];
    resolveProviderOverride?: (id: string) => ProviderRuntimeOverride | undefined;
    dataDir?: string;
    acpSessionState?: AcpSessionStateStore;
    requestAcpPermission?: (req: AcpPermissionRequest) => Promise<AcpPermissionDecision>;
    isWorkspaceUntrusted?: (cwd: string) => boolean;
    resolveMcpServers?: (req: RunRequest) => AcpMcpServerInput[];
  } = {},
): VidecyPlugin & { syncProviders: (id?: string) => void; setAcpModels: (id: string, models: string[]) => void; closePool: () => Promise<void> } {
  const { settings } = options;
  let sync: (id?: string) => void;
  const pool = new AcpIdlePool();
  const discoveredModels = new Map<string, string[]>();
  const acpBackends = new Map<string, ReturnType<typeof createAcpBackend>>();
  return {
    name: "core:backends",
    description: "Registers official CLI, API, ACP and diagnostic backends.",
    closePool: () => pool.close(),
    syncProviders(id) {
      sync(id);
    },
    setAcpModels(id, models) {
      if (models.length) discoveredModels.set(id, [...models]);
      acpBackends.get(id)?.setModels(models);
    },
    setup(ctx) {
      ctx.registerBackend(createLocalHarnessBackend());
      ctx.registerBackend(createCodexBackend());
      ctx.registerBackend(createAgyBackend());
      const remove = new Map<string, () => void>();
      ctx.effect(() => () => {
        for (const dispose of remove.values()) dispose();
      });
      sync = (id) => {
        const acp = settings?.acpConfigs();
        for (const [key, dispose] of remove)
          if (
            !id ||
            key === id ||
            (key.startsWith("acp:") && acp?.find((p) => p.id === key)?.linkedProviderId === id)
          ) {
            dispose();
            remove.delete(key);
          }
        for (const p of settings?.apiDescriptors() ?? BUILTIN_API_PROVIDERS) {
          if (remove.has(p.id)) continue;
          const override = options.resolveProviderOverride?.(p.id);
          const dispose = ctx.registerBackend(
            createOpenAiCompatBackend({
              ...p,
              guardedFetch:options.guardedFetch,
              resolveNetworkSettings:settings && (()=>settings.getNetwork()),
              checkCredentials:()=>settings?.requireUnlocked(),
              name: override?.name ?? p.name,
              description: override?.description ?? p.description,
              kernel: ctx.kernel,
              resolveMaxToolRounds: () => settings?.getAgents().maxToolRounds ?? 8,
              selectTools: options.selectTools,
              resolveChatSettings: options.resolveChatSettings,
              getRedactionValues: options.getRedactionValues,
              resolveOverride: () => options.resolveProviderOverride?.(p.id),
            }),
          );
          remove.set(p.id, dispose);
        }
        for (const p of acp ??
          BUILTIN_ACP_PROVIDERS.map((d) => ({ ...d, command: d.defaultCommand, args: d.defaultArgs }))) {
          if (remove.has(p.id)) continue;
          const binaryDist = "binaryDistribution" in p ? p.binaryDistribution : undefined;
          const registryId = "registryId" in p ? p.registryId : undefined;
          const registryVersion = "registryVersion" in p ? p.registryVersion : undefined;
          const backend = createAcpBackend({
            ...p,
            pool,
            dataDir: options.dataDir,
            models: discoveredModels.get(p.id),
            onModelsDiscovered: (models) => {
              if (models.length) discoveredModels.set(p.id, [...models]);
            },
            resolvePoolPolicy: options.resolveChatSettings,
            resolveEnv: settings && "env" in p ? () => settings.acpEnv(p) : undefined,
            sessionState: options.acpSessionState,
            requestPermission: options.requestAcpPermission,
            isWorkspaceUntrusted: options.isWorkspaceUntrusted,
            resolveMcpServers: options.resolveMcpServers,
            ensureManagedBinary: binaryDist
              ? async () => {
                  await installManagedBinary({
                    agentId: registryId ?? p.id,
                    version: registryVersion,
                    binaryDistribution: binaryDist,
                    baseDir: options.dataDir ? getAcpBinBaseDir(options.dataDir) : undefined,
                    guardedFetch: options.guardedFetch,
                  });
                }
              : undefined,
          });
          acpBackends.set(p.id, backend);
          const dispose = ctx.registerBackend(backend);
          remove.set(p.id, () => {
            acpBackends.delete(p.id);
            backend.dispose();
            dispose();
          });
        }
      };
      sync();
    },
  };
}
export const builtinBackendsPlugin = createBuiltinBackendsPlugin();
