import { mergeUsage } from "../core/context";
import type { MessageTraceMeta } from "../core/types";

export function MessageMetrics({durationMs, usage: rawUsage}: MessageTraceMeta) {
  const usage = rawUsage ? mergeUsage(undefined, rawUsage) : undefined;
  return <>
    {typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 0 && <span className="msg-duration">{durationMs} ms</span>}
    {usage && Object.keys(usage).length > 0 && <span className="msg-usage">
      {usage.inputTokens !== undefined && "输入 " + usage.inputTokens + " Token "}
      {usage.outputTokens !== undefined && "输出 " + usage.outputTokens + " Token "}
      {usage.cachedInputTokens !== undefined && "缓存 " + usage.cachedInputTokens + " "}
      {usage.costUsd !== undefined && "$" + usage.costUsd + " "}
      {usage.contextTokens !== undefined && "上下文 " + usage.contextTokens}
      {usage.contextWindow !== undefined && " / " + usage.contextWindow}
    </span>}
  </>;
}

export function MessageTrace({thinking, toolCalls}: MessageTraceMeta) {
  const tools = Array.isArray(toolCalls) ? toolCalls.filter(tool =>
    tool !== null && typeof tool === "object" &&
    typeof tool.id === "string" && typeof tool.name === "string" &&
    ["running", "ok", "error"].includes(tool.status) &&
    (tool.output === undefined || typeof tool.output === "string")
  ) : [];
  return <>
    {typeof thinking === "string" && thinking && <details className="trace-thinking">
      <summary>思考</summary><pre>{thinking}</pre>
    </details>}
    {tools.map(tool => (
      <details key={tool.id} className="trace-tool" data-status={tool.status}>
        <summary>{tool.name} · <span>{tool.status}</span></summary>
        <pre>{typeof tool.input === "string" ? tool.input : JSON.stringify(tool.input, null, 2)}</pre>
        {tool.output !== undefined && <pre>{tool.output}</pre>}
      </details>
    ))}
  </>;
}
