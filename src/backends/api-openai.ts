import { normalizeProviderBaseUrl } from "../core/settings";
import { createStreamRedactor } from "../core/redaction";
import type { AgentBackend, KernelView, ProviderDescriptor, ProviderRuntimeOverride, RunRequest, UnifiedEvent } from "../core/types";

export interface OpenAiCompatConfig extends ProviderDescriptor {
  resolveOverride?: () => ProviderRuntimeOverride | undefined;
  kernel?: KernelView;
  maxToolRounds?: number;
}

type OpenAiMessage =
  | { role: "system" | "user"; content: string }
  | {
      role: "assistant";
      content: string | null;
      reasoning_content?: string;
      tool_calls?: Array<{
        id: string;
        type: "function";
        function: { name: string; arguments: string };
      }>;
    }
  | { role: "tool"; tool_call_id: string; content: string };

interface StreamChunk {
  choices?: Array<{
    delta?: {
      content?: string;
      reasoning_content?: string;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        type?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
    prompt_cache_hit_tokens?: number;
  };
}

export function createOpenAiCompatBackend(config: OpenAiCompatConfig): AgentBackend {
  const resolveApiKey = (override?: ProviderRuntimeOverride) =>
    override?.apiKey?.trim() || process.env[config.apiKeyEnv]?.trim() || "";
  const resolveBaseUrl = (override?: ProviderRuntimeOverride) => {
    const raw = override?.baseUrl || process.env[config.baseUrlEnv];
    if (!raw?.trim()) return config.defaultBaseUrl.replace(/\/+$/, "");
    const url = normalizeProviderBaseUrl(raw);
    if (!url) throw new Error(`Invalid Base URL. Check Settings or ${config.baseUrlEnv}.`);
    return url;
  };
  const maxToolRounds =
    typeof config.maxToolRounds === "number" && Number.isFinite(config.maxToolRounds) && config.maxToolRounds >= 0
      ? Math.floor(config.maxToolRounds)
      : 8;

  return {
    id: config.id,
    name: config.name,
    kind: "api",
    description: config.description,
    get defaultModel() {
      return config.resolveOverride?.()?.defaultModel?.trim() || config.defaultModel;
    },
    available() {
      return resolveApiKey(config.resolveOverride?.()).length > 0;
    },
    async run(req: RunRequest, emit: (event: UnifiedEvent) => void): Promise<void> {
      const override = config.resolveOverride?.();
      const apiKey = resolveApiKey(override);
      if (!apiKey) {
        throw new Error(`Configure ${config.name} in Settings → Providers or set ${config.apiKeyEnv}.`);
      }

      const tokenCount = (value: unknown) =>
        typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && String(value) !== apiKey
          ? value : undefined;
      const redact = (text: string) => text.replaceAll(apiKey, "[REDACTED]");
      const safeError = (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        return message.includes(apiKey) ? new Error(redact(message)) : error;
      };
      // Check wire order as well as each logical stream (reasoning and text can interleave).
      type Delta = "thinking_delta" | "text_delta";
      // Channel buffers can release text in a different order from the wire.
      const merged = createStreamRedactor<Delta>([apiKey], (type, text) => emit({ type, text }));
      const channels = {
        text_delta: createStreamRedactor([apiKey], merged.write),
        thinking_delta: createStreamRedactor([apiKey], merged.write),
      };
      const wire = createStreamRedactor<Delta>([apiKey], (type, text) => channels[type].write(type, text));
      function delta(type: Delta, text: string) {
        // Resolve an earlier prefix on this channel before matching across channels.
        if (channels[type].hasPending) wire.flush();
        wire.write(type, text);
      }
      const baseUrl = resolveBaseUrl(override);
      const model = req.model?.trim() || override?.defaultModel?.trim() || config.defaultModel;
      const messages: OpenAiMessage[] = [
        ...(req.systemPrompt.trim() ? [{ role: "system" as const, content: req.systemPrompt.trim() }] : []),
        ...req.history.map((m) => ({
          role: m.role as "user" | "assistant" | "system",
          content: m.content,
        })),
        { role: "user" as const, content: req.prompt },
      ];

      for (let round = 0; ; round++) {
        if (req.signal.aborted) {
          emit({ type: "done", finishReason: "aborted" });
          return;
        }

        const availableTools = config.kernel?.listTools() ?? [];
        const requestBody: Record<string, unknown> = {
          model,
          messages,
          stream: true,
        };
        if (availableTools.length > 0) {
          requestBody.tools = availableTools.map((t) => ({
            type: "function",
            function: {
              name: t.name,
              description: t.description,
              parameters: t.parameters,
            },
          }));
          requestBody.tool_choice = "auto";
        }

        emit({
          type: "status",
          message:
            round === 0
              ? `Streaming from ${config.name} (${model})...`
              : `Continuing ${config.name} (${model}, round ${round + 1})...`,
        });

        let response: Response;
        try {
          response = await fetch(`${baseUrl}/chat/completions`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify(requestBody),
            signal: req.signal,
          });
        } catch (err) {
          if (req.signal.aborted) {
            emit({ type: "done", finishReason: "aborted" });
            return;
          }
          throw safeError(err);
        }

        if (!response.ok || !response.body) {
          const errBody = await response.text().catch(() => "");
          throw new Error(`HTTP ${response.status}: ${redact(errBody).slice(0, 300)}`);
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let assistantContent = "";
        let reasoningContent = "";
        let finishReason: string | undefined;
        let sawDone = false;
        const toolCallMap = new Map<number, { id: string; name: string; arguments: string }>();

        const processLine = (rawLine: string): boolean => {
          const line = rawLine.trim();
          if (!line.startsWith("data:")) return false;
          const payload = line.slice(5).trim();
          if (payload === "[DONE]") {
            sawDone = true;
            return true;
          }
          let chunk: StreamChunk;
          try {
            chunk = JSON.parse(payload);
          } catch (err) {
            if (err instanceof SyntaxError) return false; // Ignore non-JSON keep-alives.
            throw err;
          }
          const choice = chunk?.choices?.[0];
          if (typeof choice?.delta?.reasoning_content === "string") {
            reasoningContent += choice.delta.reasoning_content;
            delta("thinking_delta", choice.delta.reasoning_content);
          }
          if (typeof choice?.delta?.content === "string") {
            assistantContent += choice.delta.content;
            delta("text_delta", choice.delta.content);
          }
          if (Array.isArray(choice?.delta?.tool_calls)) {
            for (const tc of choice.delta.tool_calls) {
              if (!tc) continue;
              const idx = typeof tc.index === "number" ? tc.index : toolCallMap.size;
              let entry = toolCallMap.get(idx);
              if (!entry) {
                entry = { id: "", name: "", arguments: "" };
                toolCallMap.set(idx, entry);
              }
              if (typeof tc.id === "string" && tc.id) entry.id = tc.id;
              if (typeof tc.function?.name === "string" && tc.function.name) {
                entry.name += tc.function.name;
              }
              if (typeof tc.function?.arguments === "string" && tc.function.arguments) {
                entry.arguments += tc.function.arguments;
              }
            }
          }
          if (typeof choice?.finish_reason === "string" && choice.finish_reason) {
            finishReason = choice.finish_reason;
          }
          if (chunk?.usage) {
            const inputTokens = tokenCount(chunk.usage.prompt_tokens);
            const outputTokens = tokenCount(chunk.usage.completion_tokens);
            const cachedInputTokens = tokenCount(chunk.usage.prompt_tokens_details?.cached_tokens)
              ?? tokenCount(chunk.usage.prompt_cache_hit_tokens);
            if (inputTokens !== undefined || outputTokens !== undefined || cachedInputTokens !== undefined) {
              emit({ type: "usage", inputTokens, outputTokens, cachedInputTokens, contextTokens: inputTokens });
            }
          }
          return false;
        };

        try {
          while (!sawDone) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });

            let idx = buffer.indexOf("\n");
            while (idx !== -1) {
              const line = buffer.slice(0, idx);
              buffer = buffer.slice(idx + 1);
              if (processLine(line)) break;
              idx = buffer.indexOf("\n");
            }
          }
          buffer += decoder.decode();
          if (!sawDone && buffer.trim()) {
            for (const line of buffer.split("\n")) {
              if (processLine(line)) break;
            }
          }
        } catch (err) {
          if (req.signal.aborted) {
            emit({ type: "done", finishReason: "aborted" });
            return;
          }
          throw safeError(err);
        } finally {
          if (sawDone) {
            await reader.cancel().catch(() => {});
          }
          reader.releaseLock();
        }

        if (req.signal.aborted) {
          emit({ type: "done", finishReason: "aborted" });
          return;
        }

        const pendingToolCalls = Array.from(toolCallMap.entries())
          .sort((a, b) => a[0] - b[0])
          .map(([idx, tc]) => ({
            id: redact(tc.id) || `call_${round}_${idx}`,
            name: redact(tc.name),
            arguments: redact(tc.arguments),
          }))
          .filter((tc) => tc.name.length > 0);

        if (!pendingToolCalls.length || round >= maxToolRounds) {
          wire.flush();
          channels.thinking_delta.flush();
          channels.text_delta.flush();
          merged.flush();
        }
        if (pendingToolCalls.length === 0) {
          emit({ type: "done", finishReason: redact(finishReason || "stop") });
          return;
        }

        if (round >= maxToolRounds) {
          emit({ type: "error", message: `Exceeded max tool rounds (${maxToolRounds})` });
          emit({ type: "done", finishReason: "max_tool_rounds" });
          return;
        }

        messages.push({
          role: "assistant",
          content: redact(assistantContent) || null,
          ...(reasoningContent ? { reasoning_content: redact(reasoningContent) } : {}),
          tool_calls: pendingToolCalls.map((tc) => ({
            id: tc.id,
            type: "function",
            function: { name: tc.name, arguments: tc.arguments.trim() ? tc.arguments : "{}" },
          })),
        });

        for (const tc of pendingToolCalls) {
          if (req.signal.aborted) {
            emit({ type: "done", finishReason: "aborted" });
            return;
          }

          const rawArgs = tc.arguments.trim();
          let parsedArgs: unknown;
          let parseError: string | undefined;
          if (!rawArgs) {
            parsedArgs = {};
          } else {
            try {
              parsedArgs = JSON.parse(rawArgs, (_key, value) => {
                if (typeof value === "string") return redact(value);
                if (value && typeof value === "object" && !Array.isArray(value)) {
                  return Object.fromEntries(Object.entries(value).map(([key, v]) => [redact(key), v]));
                }
                return value;
              });
            } catch (err) {
              parseError = err instanceof Error ? err.message : String(err);
            }
          }

          if (parseError !== undefined) {
            const errOutput = redact(`Invalid JSON arguments: ${parseError}`);
            emit({ type: "tool_call", id: tc.id, name: tc.name, input: tc.arguments });
            emit({ type: "tool_result", id: tc.id, name: tc.name, output: errOutput, isError: true });
            messages.push({ role: "tool", tool_call_id: tc.id, content: errOutput });
            continue;
          }

          emit({ type: "tool_call", id: tc.id, name: tc.name, input: parsedArgs });
          emit({ type: "status", message: `Running tool ${tc.name}...` });
          const result = config.kernel
            ? await config.kernel.callTool(tc.name, parsedArgs, {
                sessionId: req.sessionId,
                cwd: req.cwd,
                signal: req.signal,
              })
            : { output: `Unknown tool: ${tc.name}`, isError: true };

          const output = redact(result.output);
          emit({
            type: "tool_result",
            id: tc.id,
            name: tc.name,
            output,
            isError: result.isError === true,
          });
          messages.push({ role: "tool", tool_call_id: tc.id, content: output });

          if (req.signal.aborted) {
            emit({ type: "done", finishReason: "aborted" });
            return;
          }
        }
      }
    },
  };
}
