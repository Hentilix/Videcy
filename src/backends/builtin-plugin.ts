import { createAcpBackend } from "./acp-backend";
import type { ChatSettings, ProviderDescriptor, ProviderRuntimeOverride, VidecyPlugin } from "../core/types";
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

export function createBuiltinBackendsPlugin(options: {
  resolveChatSettings?: () => ChatSettings;
  getRedactionValues?: () => readonly string[];
  resolveProviderOverride?: (id: string) => ProviderRuntimeOverride | undefined;
} = {}): VidecyPlugin {
  return {
    name: "core:backends",
    description: "Registers built-in official CLI, OpenAI-compatible API, and local diagnostic backends.",
    setup(ctx) {
      ctx.registerBackend(createLocalHarnessBackend());
      ctx.registerBackend(createCodexBackend());
      ctx.registerBackend(createAgyBackend());
      for (const provider of BUILTIN_API_PROVIDERS) {
        ctx.registerBackend(createOpenAiCompatBackend({
          ...provider,
          kernel: ctx.kernel,
          resolveChatSettings: options.resolveChatSettings,
          getRedactionValues: options.getRedactionValues,
          resolveOverride: () => options.resolveProviderOverride?.(provider.id),
        }));
      }
      ctx.registerBackend(createAcpBackend({
        id: "acp:agy", name: "Antigravity ACP", description: "Antigravity via agy acp.",
        command: "agy", args: ["acp"],
      }));
      ctx.registerBackend(createAcpBackend({
        id: "acp:dsh", name: "DSH ACP", description: "DSH via the ACP profile.",
        command: "dsh", args: ["--profile", "acp"],
      }));
      ctx.registerBackend(createAcpBackend({
        id: "acp:codex", name: "Codex ACP", description: "Codex via codex-acp.",
        command: "codex-acp", args: [],
      }));
    },
  };
}

export const builtinBackendsPlugin = createBuiltinBackendsPlugin();
