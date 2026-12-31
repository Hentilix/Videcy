import { useEffect, useRef, useState } from "react";
import type { SessionRecord, UnifiedEvent } from "../core/types";
import { Icon } from "./icons";
import { Markdown } from "./Markdown";

export interface SideChatTurn {
  prompt: string;
  answer: string;
  backendId: string;
}

interface Props {
  session: SessionRecord;
  backends: { id: string; name: string }[];
  turns: SideChatTurn[];
  onTurnsChange: (turns: SideChatTurn[]) => void;
  composerDisabled: boolean;
  onBringBack: (turn: SideChatTurn) => void;
  onClose: () => void;
}

export function SideChatPanel({ session, backends, turns, onTurnsChange, composerDisabled, onBringBack, onClose }: Props) {
  const [selected, setSelected] = useState<string>();
  const backendId = selected ?? session.backendId;
  const [includeContext, setIncludeContext] = useState(true);
  const [draft, setDraft] = useState("");
  const [pending, setPending] = useState<SideChatTurn>();
  const [error, setError] = useState<string>();
  const current = useRef<AbortController | null>(null);
  const bottom = useRef<HTMLDivElement>(null);

  useEffect(() => () => {
    current.current?.abort();
    current.current = null;
  }, [session.id]);
  useEffect(() => {
    bottom.current?.scrollIntoView({ block: "nearest" });
  }, [turns, pending]);

  const send = async () => {
    const prompt = draft.trim();
    if (!prompt || current.current) return;
    const controller = new AbortController();
    current.current = controller;
    const { signal } = controller;
    setError(undefined);
    setPending({ prompt, backendId, answer: "" });
    setDraft("");
    const history = turns.slice(-10).flatMap(turn => [
      { role: "user", content: turn.prompt }, { role: "assistant", content: turn.answer },
    ]);
    try {
      const response = await fetch("/api/sessions/" + encodeURIComponent(session.id) + "/side-chat", {
        method: "POST", signal, headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt, backendId, includeContext, history }),
      });
      if (!response.ok) throw new Error((await response.json()).error + " (" + response.status + ")");
      if (!response.body) throw new Error("缺少旁聊响应流");
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "", answer = "";
      let completed = false;
      while (!signal.aborted) {
        const { value, done } = await reader.read();
        if (signal.aborted) return;
        buffer += decoder.decode(value, { stream: !done });
        const lines = buffer.split("\n");
        buffer = done ? "" : lines.pop()!;
        for (const line of lines) {
          if (!line.startsWith("data:")) continue;
          const event = JSON.parse(line.slice(5)) as UnifiedEvent;
          if (event.type === "error") throw new Error(event.message);
          if (event.type === "text_delta") {
            answer += event.text;
            setPending({ prompt, backendId, answer });
          }
          if (event.type === "done") completed = !["error", "aborted"].includes(event.finishReason ?? "");
        }
        if (done) break;
      }
      if (signal.aborted) return;
      if (!completed || !answer.trim()) throw new Error("侧边回复未完成或为空");
      onTurnsChange([...turns, { prompt, backendId, answer }]);
    } catch (cause) {
      if (!signal.aborted) {
        controller.abort();
        setError(cause instanceof Error ? cause.message : String(cause));
        setDraft(text => text || prompt);
      }
    } finally {
      if (current.current === controller) {
        current.current = null;
        setPending(undefined);
      }
    }
  };

  return <aside className="sidechat-panel" aria-label="旁聊">
    <header>
      <strong>旁聊</strong>
      <button className="btn btn-ghost" disabled={!!pending || !turns.length} onClick={() => { onTurnsChange([]); setError(undefined); }}>清空</button>
      <button className="icon-btn" aria-label="关闭旁聊" onClick={onClose}><Icon name="close" /></button>
    </header>
    <select aria-label="侧边问答后端" value={backendId} disabled={!!pending} onChange={e => setSelected(e.target.value)}>
      {backends.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
    </select>
    <label><input type="checkbox" checked={includeContext} onChange={e => setIncludeContext(e.target.checked)} /> 附带主会话上下文</label>
    <div className="sidechat-turns" aria-live="polite">
      {!turns.length && !pending && <small>临时问答仅保留在当前页面。可将回复引用到主会话草稿。</small>}
      {turns.map((turn, i) => <article key={i}>
        <div className="sidechat-question">{turn.prompt}</div>
        <small>{turn.backendId}</small>
        <Markdown text={turn.answer} />
        <button className="btn btn-ghost" data-action="sidechat-bring-back" disabled={composerDisabled}
          onClick={() => onBringBack(turn)}>引用回主输入框</button>
      </article>)}
      {pending && <article>
        <div className="sidechat-question">{pending.prompt}</div>
        <Markdown text={pending.answer || "…"} />
      </article>}
      <div ref={bottom} />
    </div>
    {error && <div role="alert">{error}</div>}
    <textarea value={draft} onChange={e => setDraft(e.target.value)} rows={3} maxLength={32000}
      placeholder="侧边提问，Shift+Enter 换行" onKeyDown={e => {
        if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
          e.preventDefault();
          void send();
        }
      }} />
    {pending
      ? <button className="btn btn-danger btn-curtain-danger" onClick={() => current.current?.abort()}>停止</button>
      : <button className="btn btn-primary btn-curtain" disabled={!draft.trim()} onClick={() => void send()}>发送</button>}
  </aside>;
}
