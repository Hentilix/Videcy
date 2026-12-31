import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { Icon } from "./icons";
import type {
  BoardCardInput,
  BoardCardRecord,
  BoardCardStatus,
  SessionRecord,
  SessionRunSnapshot,
} from "../core/types";

interface Props {
  open: boolean;
  escapeHandlerRef?: RefObject<(() => boolean) | null>;
  revision: number;
  onWrite(method: string, path: string, body?: object): Promise<{session?: SessionRecord}>;
  activeSession: SessionRecord | null;
  activeWorkspace?: string;
  backends: { id: string; name: string; available: boolean }[];
  runsBySession: Record<string, SessionRunSnapshot>;
  onClose(): void;
  onOpenSession(session: SessionRecord): void;
  onSelectSessionById(id: string): void;
}

const columns = { todo: "To Do", in_progress: "In Progress", review: "Review", done: "Done" };
const priorities = { low: "低", medium: "中", high: "高" };
const statusOptions = Object.entries(columns).map(([key, label]) => (
  <option key={key} value={key}>
    {label}
  </option>
));
const base = "/api/board/cards";

export function BoardModal(props: Props) {
  return props.open ? <BoardDialog {...props} /> : null;
}

function BoardDialog({
  escapeHandlerRef,
  revision,
  onWrite,
  activeSession,
  activeWorkspace,
  backends,
  runsBySession,
  onClose,
  onOpenSession,
  onSelectSessionById,
}: Props) {
  const dialog = useRef<HTMLDivElement>(null);
  const [cards, setCards] = useState<BoardCardRecord[]>([]);
  const [local, setLocal] = useState(false);
  const [asWorker, setAsWorker] = useState(false);
  const [isolated, setIsolated] = useState(false);
  const [backendId, setBackendId] = useState("");
  const [draft, setDraft] = useState<(BoardCardInput & { id?: string }) | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const original = useRef<BoardCardInput | null>(null);
  const canLead = activeSession && !activeSession.parentSessionId;
  const filter = local && activeWorkspace ? "?workspacePath=" + encodeURIComponent(activeWorkspace) : "";

  useLayoutEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    dialog.current?.focus();
    return () => previous?.focus();
  }, []);

  useLayoutEffect(() => {
    if (!escapeHandlerRef) return;
    escapeHandlerRef.current = () => {
      if (!draft) return false;
      setDraft(null);
      dialog.current?.focus();
      return true;
    };
    return () => { escapeHandlerRef.current = null; };
  }, [draft, escapeHandlerRef]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      const response = await fetch(base + filter, { signal });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error);
      if (!signal.aborted) setCards(data.cards);
    }
    setError("");
    load().catch((error) => {
      if (!signal.aborted) setError(error.message);
    });
    return () => controller.abort();
  }, [filter, revision]);

  async function write(method: string, path: string, body?: object) {
    setBusy(true);
    setError("");
    try {
      const data = await onWrite(method, path, body);
      if (!dialog.current) return;
      if (data.session) {
        onClose();
        onOpenSession(data.session);
      } else {
        setDraft(null);
      }
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  function save() {
    if (!draft) return;
    const { id, ...input } = draft;
    if (!id) return void write("POST", "", input);
    const changes = Object.entries(input).filter(([key,value]) => original.current![key as keyof BoardCardInput] !== value);
    if (!changes.length) return setDraft(null);
    void write("PUT", "/" + id, Object.fromEntries(changes));
  }

  return (
    <div
      className="board-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="board-modal" role="dialog" aria-modal="true" aria-label="任务看板" tabIndex={-1} ref={dialog}
        onKeyDown={e => {
          if (e.key !== "Tab") return;
          const nodes = Array.from(e.currentTarget.querySelectorAll<HTMLElement>(
            "button:enabled,input:enabled,textarea:enabled,select:enabled,summary,a[href]",
          )).filter(node => node.getClientRects().length);
          const first = nodes[0], last = nodes.at(-1);
          if (!first || e.target === dialog.current || e.target === (e.shiftKey ? first : last)) {
            e.preventDefault();
            ((e.shiftKey ? last : first) ?? dialog.current)?.focus();
          }
        }}
      >
        <header>
          <strong>任务看板</strong>
          <select
            aria-label="筛选工作区"
            value={local ? "current" : "all"}
            onChange={(e) => setLocal(e.target.value === "current")}
          >
            <option value="all">全部工作区</option>
            <option value="current" disabled={!activeWorkspace}>
              当前工作区
            </option>
          </select>
          <label>
            <input
              name="asWorker"
              type="checkbox"
              checked={!!canLead && asWorker}
              disabled={!canLead}
              onChange={(e) => setAsWorker(e.target.checked)}
            />{" "}
            作为当前 Lead 的 Worker
          </label>
          <label>
            <input name="isolated" type="checkbox" checked={isolated} onChange={(e) => setIsolated(e.target.checked)} />{" "}
            隔离盲审
          </label>
          <select
            aria-label="派发后端"
            name="backendId"
            value={backendId}
            onChange={(e) => setBackendId(e.target.value)}
          >
            <option value="">{canLead && asWorker ? "继承 Lead 后端" : "默认后端"}</option>
            {backends.map((b) => (
              <option key={b.id} value={b.id} disabled={!b.available}>
                {b.name}
              </option>
            ))}
          </select>
          <button
            className="btn btn-primary"
            data-action="new-card"
            disabled={busy || !!draft}
            onClick={() =>
              setDraft({
                title: "",
                description: "",
                workspacePath: activeWorkspace,
                priority: "medium",
                status: "todo",
              })
            }
          >
            + 新建卡片
          </button>
          <button className="icon-btn" aria-label="关闭看板" onClick={onClose}>
            <Icon name="close" />
          </button>
        </header>
        {error && <div role="alert">{error}</div>}
        {draft && (
          <div className="board-editor">
            <input
              autoFocus
              name="title"
              aria-label="卡片标题"
              placeholder="任务标题"
              value={draft.title}
              maxLength={200}
              onChange={(e) => setDraft({ ...draft, title: e.target.value })}
            />
            <input
              name="workspacePath"
              aria-label="工作目录"
              placeholder="默认工作目录"
              value={draft.workspacePath ?? ""}
              onChange={(e) => setDraft({ ...draft, workspacePath: e.target.value || undefined })}
            />
            <select
              name="priority"
              aria-label="优先级"
              value={draft.priority}
              onChange={(e) => setDraft({ ...draft, priority: e.target.value as BoardCardInput["priority"] })}
            >
              {Object.entries(priorities).map(([key, label]) => (
                <option key={key} value={key}>
                  {label}优先级
                </option>
              ))}
            </select>
            <select
              name="status"
              aria-label="任务状态"
              value={draft.status}
              onChange={(e) => setDraft({ ...draft, status: e.target.value as BoardCardStatus })}
            >
              {statusOptions}
            </select>
            <textarea
              name="description"
              aria-label="任务描述"
              placeholder="补充任务描述"
              rows={2}
              maxLength={8000}
              value={draft.description}
              onChange={(e) => setDraft({ ...draft, description: e.target.value })}
            />
            <button
              className="btn btn-primary"
              data-action="save-card"
              disabled={busy || !draft.title.trim()}
              onClick={save}
            >
              保存卡片
            </button>
            <button className="btn" disabled={busy} onClick={() => setDraft(null)}>
              取消编辑
            </button>
          </div>
        )}
        <div className="board-columns">
          {Object.entries(columns).map(([status, label]) => {
            const group = cards.filter((c) => c.status === status);
            return (
              <section key={status} data-board-column={status}>
                <h3>
                  {label} <span>{group.length}</span>
                </h3>
                {group.map((card) => {
                  const { id, title, description, priority, workspacePath, sessionId } = card;
                  const run = sessionId ? runsBySession[sessionId] : undefined;
                  const locked = busy || !!draft;
                  return (
                    <article className="board-card" key={id} data-board-card={id}>
                      <div className="board-meta">
                        <span data-priority={priority}>{priorities[priority]}优先级</span>
                        <span title={workspacePath}>{workspacePath.split(/[\\/]/).pop() || workspacePath}</span>
                      </div>
                      <strong>{title}</strong>
                      {description && <p>{description}</p>}
                      {sessionId && (
                        <button
                          className="btn"
                          data-action="open-card-session"
                          onClick={() => {
                            onClose();
                            onSelectSessionById(sessionId);
                          }}
                        >
                          {run?.running && <span className="session-run-dot" />}
                          {run?.running ? "运行中" : run?.queue.length ? "排队中" : "空闲"} · 打开会话
                        </button>
                      )}
                      <footer>
                        <select
                          aria-label="移动卡片"
                          data-action="move-status"
                          disabled={locked}
                          value={status}
                          onChange={(e) => void write("PUT", "/" + id, { status: e.target.value })}
                        >
                          {statusOptions}
                        </select>
                        <button
                          className="btn btn-ghost"
                          data-action="edit-card"
                          disabled={locked}
                          onClick={() => {
                            original.current = card;
                            setDraft({ id, title, description, priority, workspacePath, status: card.status });
                          }}
                        >
                          编辑
                        </button>
                        <button
                          className="btn btn-ghost"
                          data-action="delete-card"
                          disabled={locked}
                          onClick={() => void write("DELETE", "/" + id)}
                        >
                          删除卡片
                        </button>
                        <button
                          className="btn btn-primary"
                          data-action="dispatch-card"
                          disabled={locked || run?.running}
                          onClick={() =>
                            void write("POST", "/" + id + "/dispatch", {
                              leadSessionId: canLead && asWorker ? activeSession.id : undefined,
                              isolated,
                              backendId: backendId || undefined,
                            })
                          }
                        >
                          派发
                        </button>
                      </footer>
                    </article>
                  );
                })}
              </section>
            );
          })}
        </div>
      </div>
    </div>
  );
}
