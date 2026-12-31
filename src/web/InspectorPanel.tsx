import type { SessionContextSnapshot, UsageStatsSummary, WidgetAction, WidgetPayload } from "../core/types";
import { Markdown } from "./Markdown";

function Totals({value}: {value: UsageStatsSummary["totals"]}) {
  return <div className="usage-totals">
    <div>{value.replies} 条回复 · 平均 {Math.round(value.avgDurationMs)} ms</div>
    <div>输入 {value.inputTokens} · 输出 {value.outputTokens} Token</div>
    <div>缓存输入 {value.cachedInputTokens} · ${value.costUsd}</div>
  </div>;
}

// Plugin modules can return untyped data. Keep valid fields and rows independently.
export function widgetPayload(payload: WidgetPayload): WidgetPayload {
  return {
    badge: typeof payload?.badge === "string" ? payload.badge : undefined,
    markdown: typeof payload?.markdown === "string" ? payload.markdown : undefined,
    kv: Array.isArray(payload?.kv) ? payload.kv.filter(row =>
      typeof row?.label === "string" && typeof row.value === "string") : undefined,
    actions: Array.isArray(payload?.actions) ? payload.actions.filter(action =>
      typeof action?.label === "string" && typeof action.command === "string" &&
      (action.args === undefined || typeof action.args === "string")) : undefined,
  };
}

interface ActionProps {
  onRunAction?: (action: WidgetAction) => void;
  runningAction?: string | null;
}

export function WidgetActions({actions, onRunAction, runningAction}: ActionProps & { actions?: WidgetAction[] }) {
  if (!actions?.length || !onRunAction) return null;
  return <div className="widget-actions">
    {actions.map((action, i) => <button key={i} className="btn widget-action-btn"
      disabled={!!runningAction} onClick={() => onRunAction(action)}>
      {action.label}{runningAction === action.command ? "…" : ""}
    </button>)}
  </div>;
}

export function InspectorPanel({data, inspectorError, widgets, onRunAction, runningAction,
  compacting, isRunning, compactNotice, onCompact, onClose}: ActionProps & {
  onClose?: () => void;
  compacting?: boolean;
  isRunning?: boolean;
  compactNotice?: string | null;
  onCompact?: () => void;
  data: {context: SessionContextSnapshot; stats: UsageStatsSummary} | null;
  inspectorError: string | null;
  widgets: Array<{id: string; title: string; payload: WidgetPayload}>;
}) {
  const context = data?.context;
  const anchor = context?.lastContextAnchor;
  return <aside className="inspector-panel" aria-label="Inspector">
    {inspectorError ? <div className="inspector-error" role="alert">{inspectorError}</div>
      : !data && <div>读取上下文和用量中…</div>}
    {context && data && <>
      <section>
        <h3>下一轮上下文</h3>
        <div>{context.backendId} · 约 {context.estimatedTokens} Token</div>
        <div>预设 {context.systemPromptChars} 字符 · 约 {context.systemPromptEstimatedTokens} Token</div>
        {context.memories && context.memories.count > 0 &&
          <div>只读记忆 {context.memories.count} 条 · 约 {context.memories.estimatedTokens} Token</div>}
        {context.hasBeforeRunHooks && <small>发送时插件可能修改请求，估算未计入钩子和草稿。</small>}
        <div className="inspector-compaction">
          {context.compaction.compacted && <div>已折叠 {context.compaction.coveredCount} 条 · 约节省 {context.compaction.savedTokens} Token</div>}
          <div>可压缩 {context.compaction.compactableCount} 条</div>
          <button className="btn" data-action="compact-now" onClick={onCompact}
            disabled={isRunning || compacting || !context.compaction.canCompact}>
            {compacting ? "压缩中…" : "Compact now"}
          </button>
          {compactNotice && <div role="status">{compactNotice}</div>}
        </div>
        <div className="inspector-anchor">
          {anchor ? <>
            <strong>最近{anchor.isFallbackInputTokens ? "输入用量（替代值）" : "上下文记录"} · {anchor.backendId}</strong>
            <div>{anchor.contextTokens} / {anchor.contextWindow || "窗口未知"} Token</div>
            <div>新增约 {anchor.deltaEstimatedTokensSinceAnchor} · 预计 {anchor.projectedContextTokens} Token</div>
            {!!anchor.contextWindow && <>
              <progress value={anchor.projectedContextTokens} max={anchor.contextWindow} />
              <span> 约 {Math.round(anchor.projectedContextTokens / anchor.contextWindow * 100)}%</span>
            </>}
          </> : "暂无上下文用量记录"}
        </div>
        <div>历史消息 · 纳入 {context.messages.filter(m=>m.included).length} / {context.messages.length}</div>
        <ol className="inspector-list">
          {context.messages.map(item => <li key={item.id} data-included={item.included}>
            <div>{item.included ? (item.isCompaction ? "摘要 · 纳入" : "纳入")
              : item.isCompacted ? "已压缩" : "截断"} · {item.role} · 约 {item.estimatedTokens} Token</div>
            <small>{item.preview}</small>
          </li>)}
        </ol>
      </section>
      <section className="inspector-session">
        <h3>本会话累计计费</h3>
        <Totals value={context.sessionTotals} />
      </section>
      <section className="inspector-stats">
        <h3>全部订阅累计计费</h3>
        <Totals value={data.stats.totals} />
        <small>不重复计算分支继承记录，未上报用量按 0 统计。</small>
        {data.stats.byBackend.map(row => <div key={row.backendId} data-backend={row.backendId}>
          <strong>{row.backendId}</strong>
          <Totals value={row} />
        </div>)}
      </section>
    </>}
    {widgets.map(widget => {
      const {id, title} = widget;
      const payload = widgetPayload(widget.payload);
      return <section className="widget-card" key={id}>
        <div className="widget-header">{title}{payload.badge && <span className="badge">{payload.badge}</span>}</div>
        {payload.kv?.map(row => <div key={row.label} className="kv-row"><span>{row.label}</span><span>{row.value}</span></div>)}
        {payload.markdown && <div className="widget-md"><Markdown text={payload.markdown} /></div>}
        <WidgetActions actions={payload.actions} onRunAction={onRunAction} runningAction={runningAction} />
      </section>;
    })}
    {onClose && <button className="btn inspector-close" aria-label="关闭检查器" onClick={onClose}>关闭</button>}
  </aside>;
}
