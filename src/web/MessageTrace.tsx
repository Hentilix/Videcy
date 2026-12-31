import { Icon } from "./icons";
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
      <summary>
        <span className="trace-chevron"><Icon name="forward" /></span>思考
        <span className="trace-summary-meta">{streaming && !hasOutputText ? "推理中…" : thinking.split("\n").length + " 行"}</span>
      </summary>
      <pre>{thinking}</pre>
    </details>}
    {tools.map(tool => (
      <details key={tool.id} className="trace-tool" data-status={tool.status}
        open={toolCardDefaultExpand==="always" || (toolCardDefaultExpand==="auto" && tool.status!=="ok")}>
        <summary>
          <span className="trace-chevron"><Icon name="forward" /></span>
          <span className="trace-status-dot" />
          <code className="trace-tool-name">{tool.name}</code>
          <span className="trace-status-pill">{{running:"运行中",ok:"完成",error:"失败"}[tool.status]}</span>
        </summary>
        <div className="trace-io-label">参数</div>
        <pre>{typeof tool.input === "string" ? tool.input : JSON.stringify(tool.input, null, 2)}</pre>
        {tool.output !== undefined && <div className="trace-io-label">结果</div>}
        {tool.output !== undefined && (["workspace_write_file","workspace_hashline_edit"].includes(tool.name)&&tool.output.includes("\n@@ ")?
        <div data-diff-preview={showEditDiffPreview?"on":"off"}><pre>{tool.output.split("\n",1)[0]}</pre>
        {showEditDiffPreview&&<CodeBlock language="diff" text={tool.output.slice(tool.output.indexOf("\n")+1)}/>}</div>:<pre>{tool.output}</pre>)}
      </details>
    ))}
  </>;
}
