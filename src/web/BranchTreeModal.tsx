import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { MAX_MERGE_SUMMARY_CHARS } from "../core/context";
import type { BranchMergePreview, BranchTreeNode, BranchTreeResponse, MergeBackResult, SessionRecord } from "../core/types";
import { Icon } from "./icons";
import { authFetch } from "./PairingGate";

interface Props {
  activeSession: SessionRecord;
  backends: {id: string; name: string}[];
  isRunning(id: string): boolean;
  initialMode: "tree" | "merge";
  escapeHandlerRef: RefObject<(() => boolean) | null>;
  api(path: string, init?: RequestInit): Promise<Response>;
  onClose(): void;
  onSelectSession(id: string): void;
  onMerged(result: MergeBackResult, jump: boolean): void;
}

function outline(root: BranchTreeNode) {
  const rows: {node: BranchTreeNode; depth: number}[] = [];
  const stack = [{node:root, depth:0}];
  while (stack.length) {
    const row = stack.pop()!;
    rows.push(row);
    for (let i = row.node.children.length - 1; i >= 0; i--)
      stack.push({node:row.node.children[i], depth:row.depth+1});
  }
  return rows;
}

export function BranchTreeModal({
  activeSession, backends, isRunning, initialMode, escapeHandlerRef, api, onClose, onSelectSession, onMerged,
}: Props) {
  const {id, branch} = activeSession;
  const base = "/api/sessions/" + encodeURIComponent(id);
  const dialog = useRef<HTMLDivElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const [tree, setTree] = useState<BranchTreeResponse>();
  const [loadError, setLoadError] = useState("");
  const [retry, setRetry] = useState(0);
  const [expanded, setExpanded] = useState(initialMode === "merge");
  const [extracting, setExtracting] = useState(true);
  const [preview, setPreview] = useState<BranchMergePreview>();
  const [draft, setDraft] = useState<{text: string; handwritten: boolean}>();
  const [jump, setJump] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const rows = tree ? outline(tree.root) : [];
  const parent = rows.find(row => row.node.id === branch?.parentId)?.node;
  const readOnly = !branch ? "当前会话是根会话，没有可合流的父分支" :
    branch.parentId === id ? "分支父级引用无效" : !parent ? "父分支会话不存在或已被删除" : "";
  const running = parent && isRunning(parent.id) ? "父分支会话正在运行" : isRunning(id) ? "会话正在运行" : "";
  const summary = draft?.text ?? preview?.summary ?? "";

  useLayoutEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    dialog.current?.focus();
    return () => previous?.focus();
  }, []);
  useLayoutEffect(() => {
    if (expanded && tree) editor.current?.focus();
  }, [expanded, tree]);
  useLayoutEffect(() => {
    escapeHandlerRef.current = () => busy;
    return () => { escapeHandlerRef.current = null; };
  }, [busy, escapeHandlerRef]);

  useEffect(() => {
    const controller = new AbortController();
    const {signal} = controller;
    setLoadError("");
    api(base + "/branch-tree", {signal}).then(res => res.json()).then(data => {
      if (!signal.aborted) setTree(data);
    }).catch(err => {
      if (!signal.aborted) setLoadError(err instanceof Error ? err.message : String(err));
    });
    return () => controller.abort();
  }, [base, api, retry]);

  // The open chat may predate a change to the configured redaction values.
  useEffect(() => {
    if (!expanded || !extracting || readOnly) return;
    const controller = new AbortController();
    const {signal} = controller;
    setError("");
    api(base + "/merge-preview", {signal}).then(res => res.json()).then((data: BranchMergePreview) => {
      if (signal.aborted) return;
      setPreview(data);
      setDraft(undefined);
      setExtracting(false);
      editor.current?.focus();
    }).catch(err => {
      if (signal.aborted) return;
      setExtracting(false);
      setError(err instanceof Error ? err.message : String(err));
    });
    return () => controller.abort();
  }, [base, api, expanded, extracting, readOnly]);

  async function submit() {
    if (!preview || busy || extracting || readOnly || running || !summary.trim()) return;
    setBusy(true);
    setError("");
    try {
      const response = await authFetch(base + "/merge-back", {
        method:"POST", headers:{"Content-Type":"application/json"},
        body:JSON.stringify({
          expectedRedactionVersion:preview.redactionVersion,
          ...(draft === undefined ? {expectedSourceMessageId:preview.sourceMessageId} : {summary:draft.text}),
        }),
      });
      const data = await response.json();
      if (!response.ok) {
        if (response.status === 409 && data.code === "redaction_changed") {
          // Only edits derived from a preview can carry a newly sensitive truncated prefix.
          if (!draft?.handwritten) setDraft(undefined);
          setPreview(data.preview);
        }
        throw new Error(`${data.error} (${response.status})`);
      }
      onMerged(data, jump);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }

  return <div className="branch-tree-backdrop" onClick={e => {
    if (!busy && e.target === e.currentTarget) onClose();
  }}>
    <div className="branch-tree-modal" ref={dialog} tabIndex={-1} role="dialog" aria-modal="true" aria-label="分支树"
      onKeyDown={e => {
        if (e.key !== "Tab") return;
        const nodes = e.currentTarget.querySelectorAll<HTMLElement>("button:enabled,input:enabled,textarea:enabled");
        const first = nodes[0], last = nodes[nodes.length-1];
        if (!first || e.target === dialog.current || e.target === (e.shiftKey ? first : last)) {
          e.preventDefault();
          ((e.shiftKey ? last : first) ?? dialog.current)?.focus();
        }
      }}>
      <header>
        <Icon name="branch"/><strong>分支树</strong>
        {tree && <span>{tree.totalNodes} 个会话</span>}
        <button className="icon-btn" aria-label="关闭分支树" disabled={busy} onClick={onClose}><Icon name="close"/></button>
      </header>
      {loadError ? <div role="alert">{loadError} <button className="btn btn-ghost" onClick={()=>setRetry(n=>n+1)}>重试</button></div>
        : !tree && <div role="status">正在读取分支…</div>}
      {tree && <>
        <div className="branch-tree-list" role="tree" aria-label="会话分支">
          {rows.map(({node,depth}) => {
            const current = node.id === id;
            const name = backends.find(b=>b.id===node.backendId)?.name;
            const select = () => {
              if (!current && !busy) {
                onClose();
                onSelectSession(node.id);
              }
            };
            return <button key={node.id} role="treeitem" aria-level={depth+1} aria-selected={current}
              data-branch-id={node.id} className="branch-tree-node" disabled={busy}
              style={{marginInlineStart:Math.min(depth,10)*16}} onClick={select}
              onKeyDown={e=>{
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  select();
                } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  e.preventDefault();
                  const next = e.key === "ArrowDown" ? e.currentTarget.nextElementSibling : e.currentTarget.previousElementSibling;
                  (next as HTMLElement | null)?.focus();
                }
              }}>
              <span>
                {isRunning(node.id) && <i aria-label="运行中" title="运行中"/>}
                <strong>{node.title}</strong>
                {current && <b>当前</b>}{node.archivedAt != null && <span>已归档</span>}
                {node.parentMissing && <span>父分支已删除</span>}
              </span>
              <span>
                <span className="branch-backend-badge">{name && name !== node.backendId && name+" · "}{node.backendId}{node.model && " · "+node.model}</span>
                {node.messageCount} 条消息 · {new Date(node.updatedAt).toLocaleString()}
              </span>
              {node.branchExcerpt && <span className="branch-excerpt" title={node.branchExcerpt}>起点 · {node.branchExcerpt}</span>}
            </button>;
          })}
        </div>
        <div className="branch-merge-box">
          {readOnly ? <span>{readOnly}</span> : <>
            <div>
              <button className="btn btn-ghost" aria-expanded={expanded} disabled={busy} onClick={()=>setExpanded(!expanded)}>
                <Icon name="branch"/> 合流到父分支
              </button>
              <strong>{parent?.title}</strong>
              {expanded && <button className="btn btn-ghost" disabled={busy || extracting} onClick={()=>setExtracting(true)}>重新提取最近回复</button>}
            </div>
            {expanded && <>
              <textarea ref={editor} data-merge-summary aria-label="合流结论" value={summary} disabled={busy} readOnly={extracting || !preview} aria-busy={extracting}
                maxLength={MAX_MERGE_SUMMARY_CHARS} placeholder="请填写要带回父分支的结论"
                onChange={e=>setDraft({text:e.target.value, handwritten:draft?.handwritten ?? !preview?.summary})}/>
              {error && <div role="alert">{error}</div>}
              <div>
                <label><input type="checkbox" checked={jump} disabled={busy} onChange={e=>setJump(e.target.checked)}/> 合流后跳转到父分支</label>
                {running && <span>{running}</span>}
                <button className="btn btn-primary" disabled={!preview || busy || extracting || !!running || !summary.trim()} onClick={()=>void submit()}>
                  {busy ? "正在合流…" : "确认合流"}
                </button>
              </div>
            </>}
          </>}
        </div>
      </>}
    </div>
  </div>;
}
