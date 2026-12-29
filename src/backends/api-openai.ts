import type { AgentBackend, RunRequest, UnifiedEvent } from "../core/types";

export interface OpenAiCompatConfig {
  id: string;
  name: string;
  description: string;
  baseUrlEnv: string;
  apiKeyEnv: string;
  defaultBaseUrl: string;
  defaultModel: string;
}

export function createOpenAiCompatBackend(config: OpenAiCompatConfig): AgentBackend {
  const resolveApiKey = () => process.env[config.apiKeyEnv]?.trim() || "";
  const resolveBaseUrl = () =>
    (process.env[config.baseUrlEnv]?.trim() || config.defaultBaseUrl).replace(/\/+$/, "");

  return {
    id: config.id,
    name: config.name,
    kind: "api",
    description: config.description,
    defaultModel: config.defaultModel,
    available() {
      return resolveApiKey().length > 0;
    },
    async run(req: RunRequest, emit: (event: UnifiedEvent) => void): Promise<void> {
      const apiKey = resolveApiKey();
      if (!apiKey) {
        throw new Error(`Missing environment variable ${config.apiKeyEnv} for ${config.name}.`);
      }

      const baseUrl = resolveBaseUrl();
      const model = req.model?.trim() || config.defaultModel;
      const messages = [
        ...(req.systemPrompt.trim() ? [{ role: "system", content: req.systemPrompt.trim() }] : []),
        ...req.history.map((m) => ({ role: m.role, content: m.content })),
        { role: "user", content: req.prompt },
      ];

      emit({ type: "status", message: `Streaming from ${config.name} (${model})...` });
      const response = await fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          messages,
          stream: true,
        }),
        signal: req.signal,
      });

      if (!response.ok || !response.body) {
        const errBody = await response.text().catch(() => "");
        throw new Error(`HTTP ${response.status}: ${errBody.slice(0, 300)}`);
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let idx = buffer.indexOf("\n");
        while (idx !== -1) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          idx = buffer.indexOf("\n");

          if (!line.startsWith("data:")) continue;
          const payload = line.slice(5).trim();
          if (payload === "[DONE]") {
            emit({ type: "done", finishReason: "stop" });
            return;
          }

          try {
            const chunk = JSON.parse(payload) as {
              choices?: Array<{
                delta?: { content?: string; reasoning_content?: string };
                finish_reason?: string | null;
              }>;
              usage?: {
                prompt_tokens?: number;
                completion_tokens?: number;
                prompt_tokens_details?: { cached_tokens?: number };
                prompt_cache_hit_tokens?: number;
              };
            };
            const choice = chunk.choices?.[0];
            if (choice?.delta?.reasoning_content) {
              emit({ type: "thinking_delta", text: choice.delta.reasoning_content });
            }
            if (choice?.delta?.content) {
              emit({ type: "text_delta", text: choice.delta.content });
            }
            if (chunk.usage) {
              emit({
                type: "usage",
                inputTokens: chunk.usage.prompt_tokens,
                outputTokens: chunk.usage.completion_tokens,
                cachedInputTokens: chunk.usage.prompt_tokens_details?.cached_tokens ?? chunk.usage.prompt_cache_hit_tokens,
                contextTokens: chunk.usage.prompt_tokens,
              });
            }
          } catch {
            // Ignore malformed SSE keep-alive frames
          }
        }
      }

      emit({ type: "done", finishReason: "stop" });
    },
  };
}
