import type { AgentBackend, KernelView, RunRequest, UnifiedEvent } from "../core/types";

export interface OpenAiCompatConfig {
  id: string;
  name: string;
  description: string;
  baseUrlEnv: string;
  apiKeyEnv: string;
  defaultBaseUrl: string;
  defaultModel: string;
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
  const resolveApiKey = () => process.env[config.apiKeyEnv]?.trim() || "";
  const resolveBaseUrl = () =>
    (process.env[config.baseUrlEnv]?.trim() || config.defaultBaseUrl).replace(/\/+$/, "");
  const maxToolRounds =
    typeof config.maxToolRounds === "number" && Number.isFinite(config.maxToolRounds) && config.maxToolRounds >= 0
      ? Math.floor(config.maxToolRounds)
      : 8;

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
          throw err;
        }

        if (!response.ok || !response.body) {
          const errBody = await response.text().catch(() => "");
          throw new Error(`HTTP ${response.status}: ${errBody.slice(0, 300)}`);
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
          try {
            const chunk = JSON.parse(payload) as StreamChunk;
            const choice = chunk.choices?.[0];
            if (choice?.delta?.reasoning_content) {
              reasoningContent += choice.delta.reasoning_content;
              emit({ type: "thinking_delta", text: choice.delta.reasoning_content });
            }
            if (choice?.delta?.content) {
              assistantContent += choice.delta.content;
              emit({ type: "text_delta", text: choice.delta.content });
            }
            if (Array.isArray(choice?.delta?.tool_calls)) {
              for (const tc of choice.delta.tool_calls) {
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
            if (chunk.usage) {
              emit({
                type: "usage",
                inputTokens: chunk.usage.prompt_tokens,
                outputTokens: chunk.usage.completion_tokens,
                cachedInputTokens:
                  chunk.usage.prompt_tokens_details?.cached_tokens ?? chunk.usage.prompt_cache_hit_tokens,
                contextTokens: chunk.usage.prompt_tokens,
              });
            }
          } catch {
            // Ignore malformed SSE keep-alive frames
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
          throw err;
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
            id: tc.id || `call_${round}_${idx}`,
            name: tc.name,
            arguments: tc.arguments,
          }))
          .filter((tc) => tc.name.length > 0);

        if (pendingToolCalls.length === 0) {
          emit({ type: "done", finishReason: finishReason || "stop" });
          return;
        }

        if (round >= maxToolRounds) {
          emit({ type: "error", message: `Exceeded max tool rounds (${maxToolRounds})` });
          emit({ type: "done", finishReason: "max_tool_rounds" });
          return;
        }

        messages.push({
          role: "assistant",
          content: assistantContent || null,
          ...(reasoningContent ? { reasoning_content: reasoningContent } : {}),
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
              parsedArgs = JSON.parse(rawArgs);
            } catch (err) {
              parseError = err instanceof Error ? err.message : String(err);
            }
          }

          if (parseError !== undefined) {
            const errOutput = `Invalid JSON arguments: ${parseError}`;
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

          emit({
            type: "tool_result",
            id: tc.id,
            name: tc.name,
            output: result.output,
            isError: result.isError === true,
          });
          messages.push({ role: "tool", tool_call_id: tc.id, content: result.output });

          if (req.signal.aborted) {
            emit({ type: "done", finishReason: "aborted" });
            return;
          }
        }
      }
    },
  };
}
