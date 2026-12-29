import {CodeBlock} from "./Markdown";
import { mergeUsage } from "../core/context";
import type { MessageTraceMeta, ToolCardExpandMode } from "../core/types";

export function MessageMetrics({durationMs, usage: rawUsage, showTokenUsage=true}: MessageTraceMeta & {showTokenUsage?:boolean}) {
  const usage = rawUsage ? mergeUsage(undefined, rawUsage) : undefined;
  return <>
    {typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 0 && <span className="msg-duration">{durationMs} ms</span>}
    {showTokenUsage && usage && Object.keys(usage).length > 0 && <span className="msg-usage">
      {usage.inputTokens !== undefined && "输入 " + usage.inputTokens + " Token "}
      {usage.outputTokens !== undefined && "输出 " + usage.outputTokens + " Token "}
      {usage.cachedInputTokens !== undefined && "缓存 " + usage.cachedInputTokens + " "}
      {usage.costUsd !== undefined && "$" + usage.costUsd + " "}
      {usage.contextTokens !== undefined && "上下文 " + usage.contextTokens}
      {usage.contextWindow !== undefined && " / " + usage.contextWindow}
    </span>}
  </>;
}

export function MessageTrace({showEditDiffPreview=true,thinking, toolCalls, streaming=false, hasOutputText=false,
  autoCollapseReasoning=true, toolCardDefaultExpand="auto"}: MessageTraceMeta & {
  showEditDiffPreview?:boolean; streaming?:boolean; hasOutputText?:boolean; autoCollapseReasoning?:boolean; toolCardDefaultExpand?:ToolCardExpandMode;
}) {
  const tools = Array.isArray(toolCalls) ? toolCalls.filter(tool =>
    tool !== null && typeof tool === "object" &&
    typeof tool.id === "string" && typeof tool.name === "string" &&
    ["running", "ok", "error"].includes(tool.status) &&
    (tool.output === undefined || typeof tool.output === "string")
  ) : [];
  return <>
    {typeof thinking === "string" && thinking && <details className="trace-thinking" open={!autoCollapseReasoning || (streaming && !hasOutputText)}>
      <summary>思考</summary><pre>{thinking}</pre>
    </details>}
    {tools.map(tool => (
      <details key={tool.id} className="trace-tool" data-status={tool.status}
        open={toolCardDefaultExpand==="always" || (toolCardDefaultExpand==="auto" && tool.status!=="ok")}>
        <summary>{tool.name} · <span>{tool.status}</span></summary>
        <pre>{typeof tool.input === "string" ? tool.input : JSON.stringify(tool.input, null, 2)}</pre>
        {tool.output !== undefined && (["workspace_write_file","workspace_hashline_edit"].includes(tool.name)&&tool.output.includes("\n@@ ")?
        <div data-diff-preview={showEditDiffPreview?"on":"off"}><pre>{tool.output.split("\n",1)[0]}</pre>
        {showEditDiffPreview&&<CodeBlock language="diff" text={tool.output.slice(tool.output.indexOf("\n")+1)}/>}</div>:<pre>{tool.output}</pre>)}
      </details>
    ))}
  </>;
}
