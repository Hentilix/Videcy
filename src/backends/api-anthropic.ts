import type { OpenAiMessage, StreamChunk } from "./api-openai";

// Translate only at the wire boundary so both protocols share tool execution,
// cancellation, trace snapshots and the live, cross-delta credential filter.
export function anthropicBody(body: Record<string, unknown>, messages: OpenAiMessage[]) {
  const { tools, tool_choice, reasoning_effort, max_tokens, max_completion_tokens, ...fields } = body;
  const turns: Array<{ role: string; content: unknown[] }> = [];
  let system: string | undefined;
  for (const m of messages) {
    if (m.role === "system") {
      system = [system, m.content].filter(Boolean).join("\n\n");
      continue;
    }
    if (m.role === "tool") {
      const result = { type: "tool_result", tool_use_id: m.tool_call_id, content: m.content, is_error: m.isError };
      const last = turns.at(-1);
      if (last?.role === "user") last.content.push(result);
      else turns.push({ role: "user", content: [result] });
      continue;
    }
    const content: unknown[] = Array.isArray(m.content)
      ? m.content.map((part) => {
          if (part.type === "text") return part;
          const [prefix, data] = part.image_url.url.split(",");
          return { type: "image", source: { type: "base64", media_type: prefix.slice(5, -7), data } };
        })
      : m.content
        ? [{ type: "text", text: m.content }]
        : [];
    if (m.role === "assistant")
      for (const call of m.tool_calls ?? []) {
        let input;
        try {
          input = JSON.parse(call.function.arguments);
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
          input = {};
        }
        content.push({ type: "tool_use", id: call.id, name: call.function.name, input });
      }
    turns.push({ role: m.role, content });
  }
  return {
    ...fields,
    system,
    max_tokens: max_tokens ?? max_completion_tokens ?? 4096,
    messages: turns,
    ...(!!reasoning_effort && { output_config: { effort: reasoning_effort } }),
    tools: Array.isArray(tools)
      ? tools.map(({ function: f }) => ({ name: f.name, description: f.description, input_schema: f.parameters }))
      : undefined,
  };
}

export function anthropicDecoder(consume: (chunk: StreamChunk) => void) {
  const counts: Record<string, number> = {};
  function block(b: Record<string, any>, index: number, complete = false) {
    const delta =
      b.type === "tool_use"
        ? {
            tool_calls: [
              {
                index,
                id: b.id,
                function: {
                  name: b.name,
                  arguments: complete || Object.keys(b.input ?? {}).length ? JSON.stringify(b.input) : "",
                },
              },
            ],
          }
        : b.type === "input_json_delta"
          ? { tool_calls: [{ index, function: { arguments: b.partial_json } }] }
          : { content: b.text, reasoning_content: b.thinking };
    consume({ choices: [{ delta }] });
  }
  return (frame: Record<string, any>, complete = false) => {
    if (frame.type === "error" || frame.error) throw new Error(frame.error?.message ?? "Anthropic API error");
    Object.assign(counts, frame.message?.usage, frame.usage);
    if (complete) {
      if (!Array.isArray(frame.content)) throw new Error("Invalid Anthropic message");
      frame.content.forEach((b: Record<string, any>, i: number) => block(b, i, true));
    } else if (frame.type === "content_block_start") block(frame.content_block, frame.index);
    else if (frame.type === "content_block_delta") block(frame.delta, frame.index);
    if (complete || frame.type === "message_delta")
      consume({ choices: [{ finish_reason: frame.stop_reason ?? frame.delta?.stop_reason }] });
    if (complete || frame.type === "message_stop") {
      consume({
        usage: {
          prompt_tokens: counts.input_tokens,
          completion_tokens: counts.output_tokens,
          prompt_cache_hit_tokens: counts.cache_read_input_tokens,
          cache_write_tokens: counts.cache_creation_input_tokens,
        },
      });
      return true;
    }
    return false;
  };
}
