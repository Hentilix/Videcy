import { contextHistory } from "../core/context";
import { isWindows, terminateProcessTree } from "../core/process";
import type { AgentBackend, MessageRecord, RunRequest, UnifiedEvent } from "../core/types";

export function formatHandoffPrompt(
  systemPrompt: string,
  history: MessageRecord[],
  prompt: string,
): string {
  const sections: string[] = [];
  if (systemPrompt.trim()) {
    sections.push(`[System Instructions]\n${systemPrompt.trim()}`);
  }
  const recent = contextHistory("cli:codex", history);
  if (recent.length > 0) {
    const transcript = recent
      .map((m) => `${m.role.toUpperCase()}${m.backendId ? `(${m.backendId})` : ""}: ${m.content}`)
      .join("\n\n");
    sections.push(`[Previous Thread Context]\n${transcript}`);
  }
  sections.push(`[Current User Request]\n${prompt}`);
  return sections.join("\n\n---\n\n");
}

function extractTextFromJsonLine(obj: Record<string, unknown>): string | null {
  if (typeof obj.delta === "string") return obj.delta;
  if (typeof obj.text === "string") return obj.text;
  const item = obj.item as Record<string, unknown> | undefined;
  if (item && typeof item.text === "string") return item.text;
  if (item && Array.isArray(item.content)) {
    const parts = item.content
      .map((c) => (typeof c === "object" && c && "text" in c ? String((c as { text: unknown }).text) : ""))
      .filter(Boolean);
    if (parts.length > 0) return parts.join("");
  }
  return null;
}

export function createCodexBackend(): AgentBackend {
  return {
    id: "cli:codex",
    name: "Codex CLI",
    kind: "cli",
    description: "Official OpenAI Codex CLI (`codex exec --json`) using your local Codex subscription.",
    available() {
      return Bun.which("codex") !== null;
    },
    async run(req: RunRequest, emit: (event: UnifiedEvent) => void): Promise<void> {
      if (req.signal.aborted) return emit({ type: "done", finishReason: "aborted" });
      const bin = Bun.which("codex");
      if (!bin) {
        throw new Error("`codex` binary not found on PATH.");
      }

      const fullPrompt = formatHandoffPrompt(req.systemPrompt, req.history, req.prompt);
      const args = [bin, "exec", "--json", "--skip-git-repo-check", "-C", req.cwd];
      if (req.model) {
        args.push("-m", req.model);
      }
      args.push(fullPrompt);

      emit({ type: "status", message: "Spawning official Codex CLI..." });
      if (req.signal.aborted) return emit({ type: "done", finishReason: "aborted" });
      const proc = Bun.spawn(args, {
        cwd: req.cwd,
        stdout: "pipe",
        stderr: "pipe",
      });

      const onAbort = () => (isWindows ? terminateProcessTree(proc.pid, true) : proc.kill());
      req.signal.addEventListener("abort", onAbort, { once: true });
      if (req.signal.aborted) onAbort();

      try {
        const reader = proc.stdout.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let emittedAny = false;

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let nl = buffer.indexOf("\n");
          while (nl !== -1) {
            const line = buffer.slice(0, nl).trim();
            buffer = buffer.slice(nl + 1);
            nl = buffer.indexOf("\n");
            if (!line) continue;

            try {
              const parsed = JSON.parse(line) as Record<string, unknown>;
              const text = extractTextFromJsonLine(parsed);
              if (text) {
                emittedAny = true;
                emit({ type: "text_delta", text });
              } else if (typeof parsed.type === "string") {
                emit({ type: "status", message: `codex: ${parsed.type}` });
              }
            } catch {
              emittedAny = true;
              emit({ type: "text_delta", text: `${line}\n` });
            }
          }
        }

        const stderrText = await new Response(proc.stderr).text();
        const exitCode = await proc.exited;
        if (exitCode !== 0 && !req.signal.aborted) {
          throw new Error(stderrText.trim() || `codex exited with code ${exitCode}`);
        }
        if (!emittedAny && stderrText.trim()) {
          emit({ type: "text_delta", text: stderrText.trim() });
        }
        emit({ type: "done", finishReason: req.signal.aborted ? "aborted" : "stop" });
      } finally {
        req.signal.removeEventListener("abort", onAbort);
      }
    },
  };
}
