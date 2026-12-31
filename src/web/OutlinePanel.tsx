import type { MessageRecord } from "../core/types";
import { Icon } from "./icons";
export function OutlinePanel({ messages, close }: { messages: MessageRecord[]; close: () => void }) {
  const entries = messages.flatMap((m) => {
    const labels =
      m.role === "user"
        ? [m.content || "图片"]
        : m.role === "assistant"
          ? [...m.content.replace(/^```[^]*?^```/gm, "").matchAll(/^#{1,6}\s+(.+)$/gm)].map((match) => match[1])
          : [];
    return labels.map((label) => ({ id: m.id, label, role: m.role }));
  });
  return (
    <aside className="outline-panel">
      <header>
        <strong>对话目录</strong>
        <button onClick={close} title="关闭目录">
          <Icon name="close" />
        </button>
      </header>
      {!entries.length && <p>还没有提问或标题</p>}
      {entries.map(({ label, id, role }, i) => (
        <button
          key={id + i}
          className={role}
          title={label}
          onClick={() =>
            document
              .getElementById("msg-" + id)
              ?.scrollIntoView({
                behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
                block: "start",
              })
          }
        >
          {label}
        </button>
      ))}
    </aside>
  );
}
