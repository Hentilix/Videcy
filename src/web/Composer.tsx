import {
  useState,
  useRef,
  useLayoutEffect,
  useEffect,
  type RefObject,
  type ReactNode,
  type KeyboardEvent,
  type ChangeEventHandler,
} from "react";
import type { FollowUpBehavior, SendShortcut, ImageAttachment, RemoteHostRecord, SessionRecord, SessionUpdatePatch, ToolMetadata } from "../core/types";
import { Icon } from "./icons";
import { pathBasename } from "./Sidebar";

type Props = {
  sendLabel:string;
  followUpBehavior?: FollowUpBehavior;
  sendShortcut?: SendShortcut;
  session: SessionRecord | null;
  prompt: string;
  composerRef: RefObject<HTMLTextAreaElement | null>;
  locked: boolean;
  disabled: boolean;
  sendDisabled: boolean;
  attachmentDisabled: boolean;
  attachments: ImageAttachment[];
  removeAttachment: (id: string) => void;
  running: boolean;
  cancelling?: boolean;
  remaining?: number;
  onChange: ChangeEventHandler<HTMLTextAreaElement>;
  update: (text: string) => void;
  complete: (e: KeyboardEvent<HTMLTextAreaElement>) => boolean;
  attachImages: (files: File[]) => void;
  send: (steer?: boolean) => void;
  stop: () => void;
  repeat?: () => void;
  remove: () => void;
  patch: (p: SessionUpdatePatch, onSaved?: () => void) => void;
  model: string;
  modelPicker: ReactNode;
  directories: string[];
  remoteHostStatus?: RemoteHostRecord["status"];
  remoteTerminalBusy?: boolean;
  request: (url: string, init?: RequestInit) => Promise<Response>;
  reportError: (err: unknown) => void;
};
type Menu = "options" | "schedule" | "tools" | "cwd" | "effort";
const efforts = { default: "默认", low: "低", medium: "中", high: "高" };
function isImeEvent(e: KeyboardEvent, composingRef: RefObject<boolean>) {
  return composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229 || e.nativeEvent.keyCode === 229;
}
export function Composer(p: Props) {
  const { session: s, prompt, composerRef, attachImages, request, reportError } = p;
  const steer = p.running && p.followUpBehavior === "steer";
  const shortcut = p.sendShortcut === "mod+enter" ? "⌘ / Ctrl + Enter" : "Enter";
  const primary = p.running ? (steer ? "立即插队" : "加入队列") : p.sendLabel;
  const imageInput = useRef<HTMLInputElement>(null);
  const composingRef = useRef(false);
  const compositionEnd = useRef<number | undefined>(undefined);
  const [expanded, setExpanded] = useState(false);
  const [menu, setMenu] = useState<Menu>();
  const [cwdDraft, setCwdDraft] = useState("");
  const [original, setOriginal] = useState<{ text: string; mode: string }>();
  const [optimizing, setOptimizing] = useState(false);
  const [tools, setTools] = useState<{ items: ToolMetadata[]; skills: string }>();
  const [interval, setIntervalSeconds] = useState(3600);
  const [scheduled, setScheduled] = useState("");
  const [scheduling, setScheduling] = useState(false);
  const container = useRef<HTMLDivElement>(null);
  const task = useRef<AbortController | null>(null);
  const latest = useRef(prompt);
  useLayoutEffect(() => {
    latest.current = prompt;
    const el = composerRef.current!;
    el.style.height = "auto";
    if (el.scrollHeight) el.style.height = (expanded ? el.scrollHeight : Math.min(220, el.scrollHeight)) + "px";
    if (!prompt) setOriginal(undefined);
  }, [prompt, expanded]);
  useEffect(
    () => () => {
      task.current?.abort();
      window.clearTimeout(compositionEnd.current);
    },
    [],
  );
  useEffect(() => {
    if (!menu) return;
    function dismiss(event: Event) {
      if (!container.current?.contains(event.target as Node)) setMenu(undefined);
    }
    function escape(e: globalThis.KeyboardEvent) {
      if (e.key === "Escape" && !e.isComposing && e.keyCode !== 229) setMenu(undefined);
    }
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("keydown", escape);
    };
  }, [menu]);
  function toggle(value: Menu) {
    setMenu(menu === value ? undefined : value);
  }
  const cwdLocked = p.locked || p.remoteTerminalBusy;
  function saveCwd(cwd: string) {
    if (cwdLocked) return;
    p.patch(s?.remoteHostId ? { remoteCwd:cwd } : { cwd }, () => setMenu(current => current === "cwd" ? undefined : current));
  }
  function expand() {
    const el = composerRef.current!;
    const { selectionStart, selectionEnd, selectionDirection } = el;
    setExpanded(!expanded);
    requestAnimationFrame(() => {
      el.focus({ preventScroll: true });
      el.setSelectionRange(selectionStart, selectionEnd, selectionDirection);
    });
  }
  async function post(path: string, body: object, signal?: AbortSignal) {
    const response = await request(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });
    return response.json();
  }
  async function optimize() {
    const controller = new AbortController();
    task.current = controller;
    setOptimizing(true);
    try {
      const data = await post("/api/prompts/optimize", { sessionId: s!.id, prompt }, controller.signal);
      if (controller.signal.aborted || latest.current !== prompt) return;
      setOriginal({ text: original?.text ?? prompt, mode: data.mode });
      p.update(data.optimized);
    } catch (err) {
      if (!controller.signal.aborted) reportError(err);
    } finally {
      setOptimizing(false);
    }
  }
  async function schedule() {
    setScheduling(true);
    try {
      await post("/api/ext/scheduler/jobs", { sessionId: s!.id, prompt, intervalSeconds: interval });
      setScheduled("已设置每 " + interval + " 秒发送");
      setMenu(undefined);
    } catch (err) {
      reportError(err);
    } finally {
      setScheduling(false);
    }
  }
  async function showTools() {
    setMenu("tools");
    setTools(undefined);
    try {
      const [data, skills] = await Promise.all([
        request("/api/tools").then((res) => res.json()),
        post("/api/commands/skills", { sessionId: s!.id, args: "" }),
      ]);
      setTools({ items: data.tools, skills: skills.output });
    } catch (err) {
      setMenu(undefined);
      reportError(err);
    }
  }
  const effortSupported = s && (["api:openai", "api:deepseek", "cli:codex", "local:harness"].includes(s.backendId) || /^ssh:[^:]+:(?:codex|agy)$/.test(s.backendId));
  const hasFiles = p.attachments.length > 0;
  const noSend = p.sendDisabled || (!prompt.trim() && !hasFiles);
  return (
    <div ref={container} className={"composer" + (expanded ? " expanded" : "")}>
      {menu && (
        <div className="floating-menu composer-menu" data-menu={menu}>
          {menu === "options" && (
            <>
              <button
                aria-pressed={!!s?.keepWorking}
                disabled={p.locked && !s?.keepWorking}
                onClick={() => {
                  p.patch({ keepWorking: !s?.keepWorking });
                  setMenu(undefined);
                }}
              >
                让此会话持续工作
              </button>
              <button
                disabled={!prompt.trim() || hasFiles}
                title="按固定间隔重复发送文字"
                onClick={() => setMenu("schedule")}
              >
                定时发送
              </button>
              <button disabled={p.locked} onClick={()=>{setMenu(undefined);p.remove();}}>
                删除
              </button>
              <button
                disabled={!p.repeat || p.locked || p.sendDisabled}
                onClick={() => {
                  setMenu(undefined);
                  p.repeat!();
                }}
              >
                重复回复
              </button>
              <button onClick={() => void showTools()}>工具与技能</button>
              <button
                title="不读取共享记忆，聊天记录仍保存在本机"
                aria-pressed={!!s?.isolated}
                disabled={p.locked}
                onClick={() => {
                  p.patch({ isolated: !s?.isolated });
                  setMenu(undefined);
                }}
              >
                隐身模式
              </button>
            </>
          )}
          {menu === "tools" &&
            (tools ? (
              <>
                <strong>工具</strong>
                {tools.items.map((t) => (
                  <div key={t.name} title={t.description}>
                    {t.name}
                  </div>
                ))}
                <strong>技能</strong>
                <pre>{tools.skills}</pre>
              </>
            ) : (
              <div className="skeleton" />
            ))}
          {menu === "schedule" && (
            <>
              <label>
                重复发送间隔（秒）
                <input
                  type="number"
                  min="1"
                  value={interval}
                  onChange={(e) => setIntervalSeconds(Number(e.target.value))}
                />
              </label>
              <button
                disabled={scheduling || !prompt.trim() || hasFiles || interval < 1}
                onClick={() => void schedule()}
              >
                创建重复发送任务
              </button>
            </>
          )}
          {menu === "cwd" && (
            <>
              <form className="session-edit" onSubmit={e => { e.preventDefault(); saveCwd(cwdDraft); }}>
                <input
                  autoFocus
                  className="workspace-cwd-input"
                  aria-label={s?.remoteHostId?"远程工作目录":"工作目录"}
                  placeholder="工作目录"
                  value={cwdDraft}
                  disabled={cwdLocked}
                  onChange={e => setCwdDraft(e.target.value)}
                  onKeyDown={e => {
                    if (isImeEvent(e, composingRef)) return;
                    if (e.key === "Enter") {
                      e.preventDefault();
                      saveCwd(cwdDraft);
                    }
                  }}
                />
                <button className="btn" type="button" disabled={cwdLocked} onClick={() => saveCwd(cwdDraft)}>
                  保存目录
                </button>
                <button className="btn" type="button" onClick={() => setMenu(undefined)}>取消编辑</button>
              </form>
              {p.directories.map((cwd) => (
                <button
                  key={cwd}
                  title={cwd}
                  disabled={cwdLocked}
                  onClick={() => saveCwd(cwd)}
                >
                  {cwd}
                </button>
              ))}
            </>
          )}
          {menu === "effort" && (
            <>
              <small>
                {effortSupported ? "适用于支持推理强度的模型" : "当前后端不支持，设置仅在切换到兼容后端后生效"}
              </small>
              {(Object.keys(efforts) as (keyof typeof efforts)[]).map((key) => (
                <button
                  key={key}
                  aria-pressed={(s?.reasoningEffort ?? "default") === key}
                  onClick={() => {
                    p.patch({ reasoningEffort: key === "default" ? null : key });
                    setMenu(undefined);
                  }}
                >
                  {efforts[key]}
                </button>
              ))}
            </>
          )}
        </div>
      )}
      {(original || scheduled || s?.keepWorking || s?.isolated) && (
        <div className="composer-notice">
          {s?.isolated && <span>隐身 · 不读取共享记忆</span>}
          {s?.keepWorking && (
            <>
              剩余自动续跑 {p.remaining ?? 3} 轮
              <button onClick={() => p.patch({ keepWorking: false })}>停止续跑</button>
            </>
          )}
          {original && (
            <>
              {original.mode === "local-heuristic" ? "本地规则整理" : "模型优化"}
              <button
                data-action="restore-original-prompt"
                onClick={() => {
                  p.update(original.text);
                  setOriginal(undefined);
                }}
              >
                恢复原文
              </button>
            </>
          )}
          {scheduled && <button onClick={() => setScheduled("")}>{scheduled} ×</button>}
        </div>
      )}
      <button
        data-action="toggle-composer-expand"
        title={expanded ? "还原" : "展开输入框"}
        aria-expanded={expanded}
        onMouseDown={(e) => e.preventDefault()}
        onClick={expand}
      >
        <Icon name={expanded ? "shrink" : "expand"} />
      </button>
      <input
        hidden
        type="file"
        ref={imageInput}
        data-action="attach-image-input"
        accept="image/png,image/jpeg,image/webp,image/gif"
        multiple
        onChange={(e) => {
          const files = Array.from(e.currentTarget.files ?? []);
          e.currentTarget.value = "";
          void attachImages(files);
        }}
      />
      {hasFiles && (
        <div className="composer-attachments">
          {p.attachments.map(image => (
            <div key={image.id} title={image.name}>
              <img src={image.dataUrl} alt={image.name} />
              <button data-action="remove-attachment" aria-label={"移除 " + image.name}
                onClick={() => p.removeAttachment(image.id)}>×</button>
            </div>
          ))}
        </div>
      )}
      <textarea
        onPaste={(e) => {
          const files = Array.from(e.clipboardData.files ?? []).filter((f) => f.type.startsWith("image/"));
          if (!files.length) {
            for (const item of Array.from(e.clipboardData.items ?? [])) {
              if (item.kind !== "file" || !item.type.startsWith("image/")) continue;
              const file = item.getAsFile();
              if (file) files.push(file);
            }
          }
          if (!files.length) return;
          e.preventDefault();
          void attachImages(files);
        }}
        ref={composerRef}
        value={prompt}

        disabled={p.disabled}
        onChange={p.onChange}
        onFocus={() => setMenu(undefined)}
        onCompositionStart={() => {
          window.clearTimeout(compositionEnd.current);
          composingRef.current = true;
        }}
        onCompositionEnd={() => {
          compositionEnd.current = window.setTimeout(() => {
            composingRef.current = false;
          }, 0);
        }}
        onKeyDown={(e) => {
          if (isImeEvent(e, composingRef)) return;
          if (p.complete(e)) return;
          if (p.running && e.key === "Enter" && e.shiftKey && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            p.send(true);
            return;
          }
          if (e.key === "Enter" && !e.shiftKey && !e.altKey && (p.sendShortcut !== "mod+enter" || e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            p.send(steer);
          }
        }}
        placeholder={p.running ? shortcut+" "+primary : "输入消息，使用 @ 引用文件或 / 选择模板 · "+shortcut+" 发送"}
        rows={2}
      />
      <div className="composer-actions">
        <button
          data-composer-action="attach-file"
          data-action="attach-image"
          title="添加图片，输入 @ 引用文件"
          disabled={p.attachmentDisabled}
          onClick={() => imageInput.current?.click()}
        >
          <Icon name="attach" />
        </button>
        <button
          data-composer-action="more-options"
          title="更多选项"
          disabled={p.disabled}
          onClick={() => toggle("options")}
        >
          <Icon name="more" />
        </button>
        <button
          className="composer-pill"
          data-composer-action="select-cwd"
          title={s?.remoteCwd ?? s?.cwd}
          disabled={cwdLocked || !s}
          onClick={() => {
            setCwdDraft(s!.remoteCwd ?? s!.cwd);
            toggle("cwd");
          }}
        >
          {s?.remoteHostId && <i className="remote-host-dot" data-status={p.remoteHostStatus ?? "unknown"} />}
          <Icon name="files" />
          <span>{pathBasename(s?.remoteCwd ?? s?.cwd ?? "") || "目录"}</span>
        </button>
        <button
          className="composer-pill"
          data-composer-action="reasoning-effort"
          disabled={p.locked || !s}
          title="推理强度"
          onClick={() => toggle("effort")}
        >
          <Icon name="effort" />
          <span>{effortSupported ? "推理 · " + efforts[s?.reasoningEffort ?? "default"] : "不支持"}</span>
        </button>
        <button
          className="composer-pill"
          data-composer-action="select-model"
          disabled={!s}
          title={p.model}
          popoverTarget="model-picker"
          onClick={() => setMenu(undefined)}
        >
          <Icon name="artifacts" />
          <span>{p.model}</span>
          <Icon name="down" />
        </button>
        <button
          data-composer-action="optimize-prompt"
          title={s?.backendId === "local:harness" ? "优化提示词 · 本地规则整理" : "优化提示词"}
          disabled={p.disabled || optimizing || !prompt.trim()}
          onClick={() => {
            setMenu(undefined);
            void optimize();
          }}
        >
          <Icon name="magic" />
        </button>
        <div data-composer-action="send">
          {p.running && (
            <>
              <button className="btn btn-danger btn-curtain-danger" disabled={p.cancelling} onClick={p.stop}>
                中止
              </button>
              <button
                className="btn btn-steer btn-curtain"
                data-action={steer?"enqueue":"steer"}
                title={steer?"加入队列":"立即插队 (⌘⇧Enter)"}
                disabled={noSend}
                onClick={() => p.send(!steer)}
              >
                {steer?"加入队列":"立即插队"}
              </button>
            </>
          )}
          <button
            className="btn btn-primary btn-curtain"
            data-action={steer?"steer":undefined}
            title={primary}
            disabled={noSend}
            onClick={() => p.send(steer)}
          >
            {p.running ? primary : <Icon name="send" />}
          </button>
        </div>
      </div>
      <div id="model-picker" className="floating-menu" popover="auto">
        {p.modelPicker}
      </div>
    </div>
  );
}
