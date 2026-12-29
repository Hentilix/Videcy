import { isWindows, terminateProcessTree } from "../core/process";
import type { AgentBackend, RunRequest, UnifiedEvent } from "../core/types";
import { formatHandoffPrompt } from "./cli-codex";

function extractAgyDelta(obj: Record<string, unknown>): { text?: string; status?: string } {
  if (typeof obj.text === "string") return { text: obj.text };
  if (typeof obj.delta === "string") return { text: obj.delta };
  if (typeof obj.result === "string") return { text: obj.result };
  const message = obj.message as Record<string, unknown> | undefined;
  if (message && Array.isArray(message.content)) {
    const text = message.content
      .map((part) => {
        if (typeof part === "object" && part && "text" in part) {
          return String((part as { text: unknown }).text);
        }
        return "";
      })
      .join("");
    if (text) return { text };
  }
  if (typeof obj.type === "string") {
    return { status: `agy: ${obj.type}` };
  }
  return {};
}

export function createAgyBackend(): AgentBackend {
  return {
    id: "cli:agy",
    name: "Antigravity CLI (agy)",
    kind: "cli",
    description: "Official Antigravity CLI (`agy -p --output-format stream-json`) using your local subscription.",
    available() {
      return Bun.which("agy") !== null;
    },
    async run(req: RunRequest, emit: (event: UnifiedEvent) => void): Promise<void> {
      if (req.signal.aborted) return emit({ type: "done", finishReason: "aborted" });
      const bin = Bun.which("agy");
      if (!bin) {
        throw new Error("`agy` binary not found on PATH.");
      }

      const fullPrompt = formatHandoffPrompt(req.systemPrompt, req.history, req.prompt);
      const args = [bin, "-p", fullPrompt, "--output-format", "stream-json"];
      if (req.model) {
        args.push("--model", req.model);
      }

      emit({ type: "status", message: "Spawning official Antigravity CLI..." });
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
        let lastSnapshot = "";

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
              const { text, status } = extractAgyDelta(parsed);
              if (text) {
                // Handle both incremental deltas and cumulative text snapshots
                if (lastSnapshot && text.startsWith(lastSnapshot)) {
                  const diff = text.slice(lastSnapshot.length);
                  if (diff) emit({ type: "text_delta", text: diff });
                  lastSnapshot = text;
                } else {
                  emit({ type: "text_delta", text });
                  lastSnapshot += text;
                }
              } else if (status) {
                emit({ type: "status", message: status });
              }
            } catch {
              emit({ type: "text_delta", text: `${line}\n` });
            }
          }
        }

        const stderrText = await new Response(proc.stderr).text();
        const exitCode = await proc.exited;
        if (exitCode !== 0 && !req.signal.aborted) {
          throw new Error(stderrText.trim() || `agy exited with code ${exitCode}`);
        }
        emit({ type: "done", finishReason: req.signal.aborted ? "aborted" : "stop" });
      } finally {
        req.signal.removeEventListener("abort", onAbort);
      }
    },
  };
}
