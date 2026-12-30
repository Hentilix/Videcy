import {setTimeout as delay} from "node:timers/promises";
import { resolveToolsForRequest,contextHistory } from "../core/context";
import { anthropicBody,anthropicDecoder } from "./api-anthropic";
import { SENSITIVE_PROVIDER_HEADER,buildCloudflareGatewayUrl,normalizeProviderBaseUrl } from "../core/settings";
import { createDeltaRedactor, omitImageData, redactText, redactToolOutput, snapshotToolInput } from "../core/redaction";
import type { ChatSettings, AgentBackend, KernelView, ProviderDescriptor, ProviderRuntimeOverride, RunRequest, SecretsService, UnifiedEvent } from "../core/types";

import {createGuardedFetch,type GuardedFetch} from "../core/network";
export interface OpenAiCompatConfig extends ProviderDescriptor {
  guardedFetch?:GuardedFetch;
  resolveNetworkSettings?:()=>import("../core/types").NetworkSettings;
  checkCredentials?:()=>void;
  resolveChatSettings?: () => ChatSettings;
  resolveOverride?: () => ProviderRuntimeOverride | undefined;
  kernel?: KernelView;
  getRedactionValues?: () => readonly string[];
  maxToolRounds?: number;
  resolveMaxToolRounds?:()=>number;
  selectTools?:(req:RunRequest,prompt:string,signal:AbortSignal)=>Promise<string|undefined>;
}

type UserPart = {type:"text"; text:string} | {type:"image_url"; image_url:{url:string}};

function userMessage(text: string, attachments?: RunRequest["attachments"]): OpenAiMessage {
  if (!attachments?.length) return {role:"user",content:text};
  const content: UserPart[] = text ? [{type:"text",text}] : [];
  for (const image of attachments) content.push({type:"image_url",image_url:{url:image.dataUrl}});
  return {role:"user",content};
}

export type OpenAiMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string | UserPart[] }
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
  | { role: "tool"; tool_call_id: string; content: string; isError?:boolean };

export interface StreamChunk {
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
    cache_write_tokens?:number;
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
    prompt_cache_hit_tokens?: number;
  };
}

export function apiTransport(
  config: ProviderDescriptor,
  override: ProviderRuntimeOverride = {},
  model = override.defaultModel || config.defaultModel,
) {
  const anthropic = override.format === "anthropic";
  const key =
    override.modelApiKeys && Object.hasOwn(override.modelApiKeys, model)
      ? override.modelApiKeys[model]
      : override.apiKey || process.env[config.apiKeyEnv]?.trim() || "";
  if (override.enabled === false) throw new Error("Provider disabled");
  if (override.requireApiKey !== false && !key)
    throw new Error(
      "Configure " +
        config.id +
        " in Settings → Providers" +
        (config.apiKeyEnv ? " or set " + config.apiKeyEnv : "") +
        ".",
    );
  const raw = override.cloudflare
    ? buildCloudflareGatewayUrl(override.cloudflare)
    : override.baseUrl || process.env[config.baseUrlEnv] || config.defaultBaseUrl;
  const url = normalizeProviderBaseUrl(raw);
  if (!url) throw new Error("Invalid Base URL. Check Settings or " + config.baseUrlEnv + ".");
  const headers: Record<string, string> = { "Content-Type": "application/json", ...override.customHeaders };
  const { azure } = override;
  if (anthropic) headers["anthropic-version"] = "2023-06-01";
  if (key) {
    if (azure) headers["api-key"] = key;
    else if (anthropic) headers["x-api-key"] = key;
    else headers.Authorization = "Bearer " + key;
  }
  const root = azure
    ? url.replace(/\/(openai|v1)$/, "") + "/openai"
    : anthropic && !url.endsWith("/v1")
      ? url + "/v1"
      : url;
  const query = azure ? "?api-version=" + azure.apiVersion : "";
  const chat = azure
    ? "/deployments/" + encodeURIComponent(azure.deployment || model) + "/chat/completions"
    : anthropic
      ? "/messages"
      : "/chat/completions";
  return {
    key,
    headers,
    anthropic,
    chatUrl: root + chat + query,
    modelsUrl: root + "/models" + query,
    tagsUrl: url.replace(/\/v1$/, "") + "/api/tags",
  };
}

export async function fetchProviderModels(
  provider: ProviderDescriptor,
  config: ProviderRuntimeOverride,
  signal: AbortSignal,
  guardedFetch=createGuardedFetch(),
  redactions = new Set<string>(),
) {
  const { headers, modelsUrl, tagsUrl } = apiTransport(provider, config);
  const request = (url: string) => guardedFetch(url, { headers, signal, redirect: "error" }, { redactions, providerHeaders: config.customHeaders });
  let res = await request(modelsUrl);
  if (res.status === 404 && config.requireApiKey === false) {
    await res.body?.cancel();
    res = await request(tagsUrl);
  }
  const reader = res.body?.getReader();
  if (!reader) throw new Error("HTTP " + res.status);
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > 2097152) {
      await reader.cancel();
      throw new Error("模型列表超过 2 MiB");
    }
    chunks.push(value);
  }
  const text = Buffer.concat(chunks).toString();
  if (!res.ok) throw Object.assign(new Error("HTTP " + res.status + ": " + redactText(text, redactions)), { status: res.status });
  const data = JSON.parse(text);
  const list: unknown[] = data.data ?? data.models;
  if (!Array.isArray(list)) throw new Error("无效的模型列表");
  return [
    ...new Set(
      list
        .map((item: any) => item?.id ?? item?.name ?? item?.model)
        .filter((v): v is string => typeof v === "string" && !!v.trim() && v.length <= 160 && !/[\x00-\x1f]/.test(v))
        .map((id) => redactText(id, redactions)),
    ),
  ];
}

export function createOpenAiCompatBackend(config: OpenAiCompatConfig): AgentBackend {
  const send=config.guardedFetch??createGuardedFetch({settings:config.resolveNetworkSettings});
  const defaultMaxToolRounds =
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
    get models(){return config.resolveOverride?.()?.models?.filter(m=>m.enabled).map(m=>m.id)},
    available() {
      const o=config.resolveOverride?.();
      return o?.enabled!==false&&(o?.requireApiKey===false||!!(o?.apiKey||process.env[config.apiKeyEnv]?.trim()||Object.keys(o?.modelApiKeys??{}).length));
    },
    async run(req: RunRequest, emit: (event: UnifiedEvent) => void): Promise<void> {
      config.checkCredentials?.();
      const override = config.resolveOverride?.();
      const model = req.model?.trim() || override?.defaultModel?.trim() || config.defaultModel;
      const options = override?.models?.find((m) => m.id === model);
      if (options?.enabled === false) throw new Error("Model disabled");
      const { key: apiKey, headers, chatUrl, anthropic } = apiTransport(config, override, model);
      const tokenCount = (value: unknown) =>
        typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && !secrets.has(String(value))
          ? value : undefined;
      const secrets = new Set(apiKey ? [apiKey] : []);
      for (const key of [override?.apiKey, ...Object.values(override?.modelApiKeys ?? {})]) if (key) secrets.add(key);
      for (const [name, value] of Object.entries(override?.customHeaders ?? {}))
        if (SENSITIVE_PROVIDER_HEADER.test(name)) {
          secrets.add(value);
          const token = value.replace(/^Bearer\s+/i, "").trim();
          if (token) secrets.add(token);
        }
      const refresh = () => {
        const values = config.getRedactionValues?.() ??
          config.kernel?.getService<SecretsService>("secrets")?.getRedactionValues() ?? [];
        for (const value of values) if (value) secrets.add(value);
      };
      refresh();
      const redact = (text: string) => redactText(text, secrets);
      const safeError = (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        const safe = redact(omitImageData(message));
        return safe === message ? error : new Error(safe);
      };
      const deltas = createDeltaRedactor(secrets, (type, text) => emit({ type, text }));
      // Decode JSON escapes before masking. Preserve malformed tool calls for the usual error path.
      const safeArguments = (raw: string) => {
        if (!raw.trim()) return "{}";
        try {
          return JSON.stringify(snapshotToolInput(JSON.parse(raw), [...secrets]));
        } catch (error) {
          if (error instanceof SyntaxError) return redact(raw);
          throw error;
        }
      };
      const messages: OpenAiMessage[] = [
        ...(req.systemPrompt.trim() ? [{ role: "system" as const, content: req.systemPrompt.trim() }] : []),
        ...contextHistory(req.backendId, req.history).map((m): OpenAiMessage =>
          m.role === "user" ? userMessage(m.content,m.meta?.attachments) : {role:m.role,content:m.content}),
        userMessage(req.prompt,req.attachments),
      ];

      const utility = req.sessionId.startsWith("utility:");
      const optimizing = req.sessionId.startsWith("optimize:") || utility;
      const prefs = config.resolveChatSettings?.();
      const chat = optimizing ? undefined : prefs;
      if (chat?.imageOffloadAt) {
        let remaining = Math.max(0, chat.imageOffloadAt - (req.attachments?.length ?? 0));
        for (let i = messages.length - 2; i >= 0; i--) {
          const msg = messages[i];
          if (msg.role !== "user" || !Array.isArray(msg.content)) continue;
          for (let j = msg.content.length - 1; j >= 0; j--)
            if (msg.content[j].type === "image_url" && remaining-- <= 0)
              msg.content[j] = { type: "text", text: "[已卸载历史图片: " + (i + 1) + "]" };
        }
      }
      const stream = (utility ? prefs : chat)?.streamResponse ?? true;
      const allowTools = req.allowTools !== false && !optimizing && options?.capabilities?.tools !== false;
      // In all mode a tool may install more tools during this very turn.
      const tools = () =>
        (config.kernel?.listTools() ?? []).filter((tool) => {
          if (!req.allowedMcpServers || !tool.name.startsWith("mcp__")) return true;
          const mcp = config.kernel?.getService<import("../../plugins/mcp-client").McpService>("mcp");
          const owner = mcp?.toolServer?.(tool.name);
          return owner
            ? req.allowedMcpServers.includes(owner)
            : req.allowedMcpServers.includes(tool.name.split("__")[1]);
        });
      const selected = !allowTools
        ? []
        : !chat || chat.defaultToolSelection === "all"
          ? undefined
          : await resolveToolsForRequest(
              tools(),
              chat,
              req,
              config.selectTools ? (prompt, signal) => config.selectTools!(req, prompt, signal) : undefined,
            );
      for (let round = 0; ; round++) {
        const maxToolRounds = Math.min(32, config.resolveMaxToolRounds?.() ?? defaultMaxToolRounds);
        if (req.signal.aborted) {
          emit({ type: "done", finishReason: "aborted" });
          return;
        }

        // Revisit earlier rounds when a tool has added credentials during this turn.
        refresh();
        for (const message of messages) {
          if (Array.isArray(message.content)) {
            for (const part of message.content) if (part.type === "text") part.text = redact(part.text);
          } else if (message.content) message.content = message.role === "tool" ? redactToolOutput(message.content,secrets) : redact(message.content);
          if (message.role === "tool") message.tool_call_id = redact(message.tool_call_id);
          if (message.role !== "assistant") continue;
          if (message.reasoning_content) message.reasoning_content = redact(message.reasoning_content);
          for (const call of message.tool_calls ?? []) {
            call.id = redact(call.id);
            call.function.name = redact(call.function.name);
            call.function.arguments = safeArguments(call.function.arguments);
          }
        }

        const availableTools = selected ?? tools();
        const extra = { ...options?.extraBody };
        for (const k of [
          "tools",
          "tool_choice",
          "max_tokens",
          "max_completion_tokens",
          "reasoning_effort",
          "system",
          "thinking",
          "output_config",
        ])
          delete extra[k];
        const max = options?.maxOutputTokens ?? chat?.maxTokens;
        const requestBody: Record<string, unknown> = {
          ...extra,model,
          messages,
          stream,
          ...(chat?.temperature != null && { temperature: chat.temperature }),
          ...(max != null && { [override?.useMaxCompletionTokens?"max_completion_tokens":"max_tokens"]: max }),
          ...(options?.capabilities?.reasoning!==false && req.reasoningEffort && { reasoning_effort: req.reasoningEffort }),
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
              ? `${stream ? "Streaming from" : "Waiting for"} ${config.name} (${model})...`
              : `Continuing ${config.name} (${model}, round ${round + 1})...`,
        });

        let response: Response;
        try {
          for(let attempt=0;;attempt++){
          response = await send(chatUrl, {
            method: "POST",
            headers,
            redirect: "error",
            body: JSON.stringify(anthropic ? anthropicBody(requestBody, messages) : requestBody),
            signal: req.signal,
          },{llm:true, redactions:secrets, providerHeaders:override?.customHeaders});
          if(response.status!==429||!req.autoResumeRateLimit||attempt>=3)break;
          const header=response.headers.get("Retry-After");
          const wait=header?(/^\d+$/.test(header)?Number(header)*1000:Date.parse(header)-Date.now()):NaN;
          const ms=Number.isFinite(wait)?Math.max(0,wait):1000*2**attempt;
          if(ms>2147483647)break;
          await response.body?.cancel();
          emit({type:"status",message:"HTTP 429，"+Math.ceil(ms/1000)+" 秒后重试"});
          await delay(ms,undefined,{signal:req.signal});
          }
        } catch (err) {
          if (req.signal.aborted) {
            emit({ type: "done", finishReason: "aborted" });
            return;
          }
          throw safeError(err);
        }

        if (!response.ok || !response.body) {
          const errBody = await response.text();
          refresh();
          throw new Error(`HTTP ${response.status}: ${redact(omitImageData(errBody)).slice(0, 300)}`);
        }

        const reader = stream ? response.body.getReader() : undefined;
        const decoder = new TextDecoder();
        let buffer = "";
        let assistantContent = "";
        let reasoningContent = "";
        let finishReason: string | undefined;
        let sawDone = false;
        const toolCallMap = new Map<number, { id: string; name: string; arguments: string }>();

        const processChunk = (chunk: StreamChunk) => {
          const choice = chunk?.choices?.[0];
          if (typeof choice?.delta?.reasoning_content === "string") {
            reasoningContent += choice.delta.reasoning_content;
            deltas.write("thinking_delta", choice.delta.reasoning_content);
          }
          if (typeof choice?.delta?.content === "string") {
            assistantContent += choice.delta.content;
            deltas.write("text_delta", choice.delta.content);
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
            const rawInput = tokenCount(chunk.usage.prompt_tokens);
            const cacheWriteTokens=tokenCount(chunk.usage.cache_write_tokens);
            const outputTokens = tokenCount(chunk.usage.completion_tokens);
            const cachedInputTokens = tokenCount(chunk.usage.prompt_tokens_details?.cached_tokens)
              ?? tokenCount(chunk.usage.prompt_cache_hit_tokens);
            const inputTokens =
              anthropic && rawInput !== undefined ? tokenCount(rawInput + (cachedInputTokens ?? 0)) : rawInput;
            if (
              cacheWriteTokens !== undefined ||
              inputTokens !== undefined ||
              outputTokens !== undefined ||
              cachedInputTokens !== undefined
            ) {
              emit({
                type: "usage",
                inputTokens,
                outputTokens,
                cachedInputTokens,
                ...(cacheWriteTokens !== undefined && { cacheWriteTokens }),
                ...(options?.contextWindow && { contextWindow: options.contextWindow }),
                contextTokens: inputTokens,
              });
            }
          }
        };

        const decode=anthropicDecoder(processChunk);
        const processLine = (rawLine: string): boolean => {
          const line = rawLine.trim();
          if (!line.startsWith("data:")) return false;
          const payload = line.slice(5).trim();
          if (!payload) return false;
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
          if (anthropic) {
            sawDone = decode(chunk);
            return sawDone;
          }
          processChunk(chunk);
          return false;
        };

        try {
          if (!stream) {
            const result = await response.json();
            if(anthropic)decode(result,true);
            else {
            const choice = result?.choices?.[0];
            if (!choice?.message || typeof choice.message !== "object" || Array.isArray(choice.message))
              throw new Error("Invalid chat completion message");
            processChunk({choices:[{delta:choice.message, finish_reason:choice.finish_reason}], usage:result.usage});
            }
          }
          const idle=config.resolveNetworkSettings?.().streamIdleTimeoutMs;
          while (reader && !sawDone) {
            let timer:ReturnType<typeof setTimeout>|undefined;
            const read=reader.read();
            const {done,value}=await (idle ? Promise.race([read,new Promise<never>((_,reject)=>{
              timer=setTimeout(()=>reject(new Error("SSE 流空闲超时")),idle);
            })]).finally(()=>clearTimeout(timer)) : read);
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
          if(anthropic&&stream&&!sawDone)throw new Error("Incomplete Messages stream");
        } catch (err) {
          if (req.signal.aborted) {
            emit({ type: "done", finishReason: "aborted" });
            return;
          }
          throw safeError(err);
        } finally {
          // An error frame may terminate decoding while the upstream connection stays open.
          // Cleanup failures must not replace the protocol error.
          if (reader) await reader.cancel().catch(() => {});
          reader?.releaseLock();
        }

        if (req.signal.aborted) {
          emit({ type: "done", finishReason: "aborted" });
          return;
        }

        refresh();
        const pendingToolCalls = Array.from(toolCallMap.entries())
          .sort((a, b) => a[0] - b[0])
          .map(([idx, tc]) => ({
            id: redact(tc.id) || `call_${round}_${idx}`,
            name: redact(tc.name),
            arguments: tc.arguments.trim() ? tc.arguments : "{}",
          }))
          .filter((tc) => tc.name.length > 0);

        if (!pendingToolCalls.length || round >= maxToolRounds) {
          deltas.flush();
        }
        if (pendingToolCalls.length === 0) {
          emit({ type: "done", finishReason: redact(finishReason || "stop") });
          return;
        }

        if (optimizing) throw new Error("提示词优化不能调用工具");
        if (
          (req.allowedMcpServers !== undefined ||
            chat?.defaultToolSelection === "none" ||
            options?.capabilities?.tools === false ||
            chat?.defaultToolSelection === "auto" ||
            anthropic) &&
          pendingToolCalls.some((tc) => !availableTools.some((t) => t.name === tc.name))
        )
          throw new Error("Tool not selected");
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
            function: { name: tc.name, arguments: tc.arguments },
          })),
        });

        for (const tc of pendingToolCalls) {
          if (req.signal.aborted) {
            emit({ type: "done", finishReason: "aborted" });
            return;
          }

          refresh();
          tc.id = redact(tc.id);
          tc.name = redact(tc.name);
          let parsedArgs: unknown;
          let parseError: string | undefined;
          try {
            parsedArgs = snapshotToolInput(JSON.parse(tc.arguments), [...secrets]);
          } catch (err) {
            if (!(err instanceof SyntaxError)) throw err;
            parseError = err.message;
          }

          if (parseError !== undefined) {
            const errOutput = redact(`Invalid JSON arguments: ${parseError}`);
            emit({ type: "tool_call", id: tc.id, name: tc.name, input: redact(tc.arguments) });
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

          refresh();
          const output = redactToolOutput(result.output,secrets);
          emit({
            type: "tool_result",
            id: tc.id,
            name: tc.name,
            output,
            isError: result.isError === true,
          });
          messages.push({ role: "tool", tool_call_id: tc.id, content: output,...(anthropic&&{isError:result.isError}) });

          if (req.signal.aborted) {
            emit({ type: "done", finishReason: "aborted" });
            return;
          }
        }
      }
    },
  };
}
