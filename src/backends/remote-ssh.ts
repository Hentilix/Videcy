import { formatHandoffPrompt } from "./cli-codex";
import { isWindows, terminateProcessTree, writeStdinFrame } from "../core/process";
import type { AgentBackend, RemoteHostRecord, RuntimeService, UnifiedEvent } from "../core/types";
import { validateRemoteCwd, type RemoteAgentKind } from "../core/context";

export function posixQuote(s: string) {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}
export function remoteRootExpr(path: string) {
  if (path === "~") return '"$HOME"';
  if (path.startsWith("~/")) return '"$HOME/"' + posixQuote(path.slice(2));
  return posixQuote(path.startsWith("/") ? path : "./" + path);
}
export const sanitizeSshText = (text: string) =>
  text
    .replace(/-----BEGIN [^\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^\n]*PRIVATE KEY-----|$)/gi, "[REDACTED]")
    .replace(/\b(password|passphrase|privateKey(?:Content)?)\s*[:=]\s*[^\n]*/gi, "$1=[REDACTED]");

// Retain possible marker prefixes, never buffer a whole key or an unbounded line.
export function createSshSanitizer(emit: (text: string) => void) {
  const markers = ["-----begin ", "password", "passphrase", "privatekey", "privatekeycontent"];
  let pending = "",
    hiding: "pem" | "line" | undefined;
  function write(text: string, final = false) {
    pending += text;
    while (pending) {
      if (hiding) {
        const end = (hiding === "pem" ? /-----END [^\n]*?PRIVATE KEY-----/i : /\n/).exec(pending);
        if (!end) {
          pending = hiding === "pem" ? pending.slice(-256) : "";
          return;
        }
        pending = pending.slice(end.index + end[0].length);
        if (hiding === "line") emit("\n");
        hiding = undefined;
        continue;
      }
      const start =
        /-----BEGIN [^\n]*?PRIVATE KEY-----|(?:password|passphrase|privateKey(?:Content)?)\s*[:=]/i.exec(
          pending,
        );
      if (start) {
        emit(pending.slice(0, start.index));
        hiding = start[0].startsWith("-") ? "pem" : "line";
        emit(hiding === "pem" ? "[REDACTED]" : sanitizeSshText(start[0]));
        pending = pending.slice(start.index + start[0].length);
        continue;
      }
      let cut = pending.length;
      if (!final) {
        const possible = /-----BEGIN [^\n]*$|(?:password|passphrase|privateKey(?:Content)?)\s*$/i.exec(
          pending,
        );
        if (possible) cut = possible.index;
        for (let n = 1; n <= Math.min(17, pending.length); n++) {
          const suffix = pending.slice(-n).toLowerCase();
          if (markers.some((m) => m.startsWith(suffix))) cut = Math.min(cut, pending.length - n);
        }
      }
      emit(pending.slice(0, cut));
      pending = pending.slice(cut);
      if (pending.length > 4096) {
        emit("[REDACTED]");
        hiding = pending.startsWith("-") ? "pem" : "line";
        pending = "";
      }
      break;
    }
  }
  return { write, flush: () => write("", true) };
}

export function remoteRoot(cwd: string) {
  if (!validateRemoteCwd(cwd)) throw Error("远程目录无效");
  return `unset CDPATH
REAL_ROOT=$(cd -P -- ${remoteRootExpr(cwd)} && pwd -P) || exit 45
cd -P -- "$REAL_ROOT" || exit 45
`;
}

export function buildRemoteAgentScript(agent: RemoteAgentKind, cwd: string, model?: string, effort?: string) {
  if (model !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,159}$/.test(model))
    throw Error("无效的远端模型");
  if (effort !== undefined && !["low", "medium", "high"].includes(effort)) throw Error("无效的推理强度");
  const commands = {
    codex: 'codex exec --json --skip-git-repo-check -C "$REAL_ROOT"',
    claude: "claude -p --output-format stream-json --verbose",
    agy: "agy -p --output-format stream-json",
  };
  let command = commands[agent];
  if (model) command += (agent === "codex" ? " -m " : " --model ") + posixQuote(model);
  if (effort && agent === "codex") command += " -c " + posixQuote(`model_reasoning_effort="${effort}"`);
  if (effort && agent === "agy") command += " --effort " + posixQuote(effort);
  if (agent === "codex") command += " -";
  return (
    remoteRoot(cwd) +
    `command -v ${agent} >/dev/null 2>&1 || exit 47
exec ${command}`
  );
}

type AgentText = { text: string; thinking: string };
type Snapshot = AgentText & {
  claude?: {
    id?: string;
    seen: AgentText;
    pending: AgentText;
    stopped: boolean;
  };
};
export function parseRemoteAgentLine(agent: RemoteAgentKind, line: string, previous: Snapshot) {
  const events: UnifiedEvent[] = [];
  const next = { ...previous };
  function delta(key: "text" | "thinking", value: unknown, snapshot = false) {
    if (typeof value !== "string") return;
    const text = snapshot && value.startsWith(next[key]) ? value.slice(next[key].length) : value;
    if (!text) return;
    next[key] += text;
    events.push({ type: key === "text" ? "text_delta" : "thinking_delta", text });
  }
  let obj;
  try {
    obj = JSON.parse(line);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    delta("text", line);
    return { events, next };
  }
  const type = obj?.type;
  if (type === "error" || type === "turn.failed" || obj?.is_error) {
    const message = obj.error?.message ?? obj.error ?? obj.message ?? obj.result ?? type;
    events.push({ type: "error", message: typeof message === "string" ? message : JSON.stringify(message) });
    return { events, next };
  }
  const parts = obj?.message?.content;
  const d = obj?.event?.delta;
  if (agent === "codex") {
    const item = type === "item.completed" ? obj.item : undefined;
    const value =
      item?.text ??
      (Array.isArray(item?.content)
        ? item.content.map((p: { text?: string }) => p.text).join("")
        : undefined);
    const thinking = item?.type === "reasoning" || /^(reasoning|thinking)(_delta)?$/.test(type);
    if (thinking || type === undefined || type === "item.completed" || /^(delta|text|text_delta)$/.test(type))
      delta(
        thinking ? "thinking" : "text",
        value ?? obj?.delta ?? obj?.text ?? obj?.thinking ?? obj?.reasoning,
      );
  } else if (
    agent === "claude" &&
    (type === "assistant" ||
      (type === "stream_event" &&
        (d || obj.event?.type === "message_start" || obj.event?.type === "message_stop")))
  ) {
    // A snapshot can arrive between blocks. A final snapshot may also follow message_stop.
    const id = obj.event?.message?.id ?? obj.event?.message_id ?? obj.message?.id ?? obj.message_id;
    const prior = previous.claude;
    const start = obj.event?.type === "message_start" || (d && prior?.stopped);
    const changed = id !== undefined && prior?.id !== undefined && id !== prior.id;
    const keys = ["thinking", "text"] as const;
    const seen = prior && !start && !changed ? { ...prior.seen } : { text: "", thinking: "" };
    // Anonymous deltas can precede the first ID of a new message. Emit them immediately,
    // but assign their prefixes at the next snapshot, explicit ID or message_stop.
    const pending = prior && !start ? { ...prior.pending } : { text: "", thinking: "" };
    if (type === "assistant" || id !== undefined || obj.event?.type === "message_stop") {
      for (const key of keys) {
        seen[key] += pending[key];
        pending[key] = "";
      }
    }
    next.claude = {
      id: id ?? (start ? undefined : prior?.id),
      seen,
      pending,
      stopped: obj.event?.type === "message_stop" || (!start && !changed && prior?.stopped === true),
    };
    if (d && (d.type === "text_delta" || d.type === "thinking_delta")) {
      const key = d.type === "thinking_delta" ? "thinking" : "text";
      const value = d[key];
      if (typeof value === "string") {
        const target = id === undefined ? pending : seen;
        target[key] += value;
        delta(key, value);
      }
    } else if (type === "assistant" && Array.isArray(parts)) {
      // Block indices can disappear mid-message. Compare the two emitted streams independently.
      const snapshot = { text: "", thinking: "" };
      for (const part of parts) {
        const key: string = part.type;
        if (key !== "thinking" && key !== "text") continue;
        const value = part[key] ?? part.text;
        if (typeof value === "string") snapshot[key] += value;
      }
      for (const key of keys) {
        const value = snapshot[key];
        if (!value) continue;
        delta(key, value.startsWith(seen[key]) ? value.slice(seen[key].length) : value);
        seen[key] = value;
      }
    }
  } else if (
    agent === "agy" &&
    typeof type === "string" &&
    !/^(?:assistant|message|stream_event|delta|result|(?:text|thinking|reasoning)(?:_delta)?)$/.test(type)
  ) {
    events.push({ type: "status", message: "agy: " + type });
  } else if (type === "stream_event" && d) {
    delta(d.type === "thinking_delta" ? "thinking" : "text", d.thinking ?? d.text);
  } else if (agent === "agy") {
    const incremental = /(?:^|_)delta$/.test(type) || typeof obj?.delta === "string";
    if (Array.isArray(parts)) {
      for (const key of ["thinking", "text"] as const)
        delta(
          key,
          parts
            .filter((p) => p.type === key || (!p.type && key === "text"))
            .map((p) => p[key] ?? p.text)
            .join(""),
          !incremental,
        );
    } else {
      const thinking = /^(reasoning|thinking)(_delta)?$/.test(type);
      delta("thinking", obj?.thinking ?? obj?.reasoning, !incremental);
      delta(thinking ? "thinking" : "text", obj?.text ?? obj?.delta ?? obj?.result, !incremental);
    }
  } else if (type === "result" && !next.text) delta("text", obj.result);
  const usage = obj?.usage;
  if (usage || typeof obj?.total_cost_usd === "number") {
    const event: Extract<UnifiedEvent, { type: "usage" }> = { type: "usage" };
    const fields = {
      inputTokens: usage?.input_tokens ?? usage?.inputTokens,
      outputTokens: usage?.output_tokens ?? usage?.outputTokens,
      cachedInputTokens: usage?.cached_input_tokens ?? usage?.cache_read_input_tokens,
      costUsd: obj.total_cost_usd ?? usage?.costUsd,
    };
    for (const [k, v] of Object.entries(fields))
      if (typeof v === "number" && Number.isFinite(v)) event[k as keyof typeof fields] = v;
    events.push(event);
  }
  if (!events.length && typeof type === "string")
    events.push({ type: "status", message: agent + ": " + type });
  return { events, next };
}

export type SshTask = { hostId: string; stop: (force: boolean) => void; done: Promise<unknown> };
export function createRemoteSshAgentBackend(
  host: RemoteHostRecord,
  agent: RemoteAgentKind,
  options: {
    runtime: RuntimeService;
    sshBin: string;
    sshBinExists: boolean;
    disposed: () => boolean;
    args: (host: RemoteHostRecord, script: string) => string[];
    env: () => NodeJS.ProcessEnv;
    active: Map<number, SshTask>;
  },
): AgentBackend {
  const { runtime, sshBin, active } = options;
  const hostId = host.id;
  const label = { codex: "Codex", claude: "Claude", agy: "Antigravity" }[agent];
  const safe = (s: string) => runtime.redact(sanitizeSshText(s));
  return {
    id: `ssh:${hostId}:${agent}`,
    name: `${host.name} · ${label} (SSH)`,
    description: `通过 SSH 在远程主机 ${host.name} 上运行 ${agent} CLI`,
    kind: "cli",
    available() {
      if (options.disposed() || !options.sshBinExists) return false;
      const current = runtime.store.remoteHosts.get(hostId);
      return !!current && current.status !== "offline" && (!current.probe?.ok || current.probe.tools[agent]);
    },
    async run(req, emit) {
      const aborted = () => emit({ type: "done", finishReason: "aborted" });
      if (req.signal.aborted) return aborted();
      if (options.disposed()) throw Error("SSH 插件已卸载");
      const current = runtime.store.remoteHosts.get(hostId);
      if (!current) throw Error("远程主机不存在");
      const session = runtime.getSession(req.sessionId);
      if (session?.remoteHostId !== hostId)
        throw Error("远端 Coding Agent 后端仅适用于绑定对应远程主机的会话");
      const cwd = session.remoteCwd ?? current.defaultCwd;
      if (!validateRemoteCwd(cwd) || safe(cwd) !== cwd) throw Error("远程目录无效");
      if (req.model !== undefined && safe(req.model) !== req.model) throw Error("远端模型包含密钥");
      const script = buildRemoteAgentScript(agent, cwd, req.model, req.reasoningEffort);
      const prompt = formatHandoffPrompt(req.systemPrompt, req.history, req.prompt, req.attachments);
      const proc = Bun.spawn([sshBin, ...options.args(current, script)], {
        detached: !isWindows,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        env: options.env(),
      });
      const stdout = proc.stdout.getReader(),
        stderr = proc.stderr.getReader();
      let stopping: Promise<void> | undefined;
      function stop(force = false) {
        if (force) terminateProcessTree(proc.pid, true);
        if (stopping) return;
        terminateProcessTree(proc.pid);
        stopping = Bun.sleep(250).then(async () => {
          terminateProcessTree(proc.pid, true);
          await Promise.all([stdout.cancel(), stderr.cancel(), proc.exited]);
        });
      }
      const cancel = () => stop();
      req.signal.addEventListener("abort", cancel, { once: true });
      let state: Snapshot = { text: "", thinking: "" },
        errorMessage: string | undefined;
      function parse(line: string) {
        if (stopping || !line.trim()) return;
        const { events, next } = parseRemoteAgentLine(agent, line, state);
        state = next;
        for (const event of events) {
          if (event.type === "error") errorMessage = safe(event.message).slice(0, 2000);
          else if (event.type === "status") emit({ ...event, message: safe(event.message) });
          else emit(event);
        }
      }
      async function output() {
        let buffer = "";
        const decoder = new TextDecoder();
        while (true) {
          const { done, value } = await stdout.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let nl;
          while ((nl = buffer.indexOf("\n")) >= 0) {
            parse(buffer.slice(0, nl + 1));
            buffer = buffer.slice(nl + 1);
          }
        }
        parse(buffer + decoder.decode());
      }
      async function errors() {
        const data = Buffer.alloc(65536);
        let size = 0;
        while (true) {
          const { done, value } = await stderr.read();
          if (done) return data.toString("utf8", 0, size);
          const part = value.subarray(0, data.length - size);
          data.set(part, size);
          size += part.length;
        }
      }
      async function write() {
        try {
          try {
            await writeStdinFrame(
              proc.stdin,
              Buffer.from(prompt, "utf8"),
              () => !!stopping || req.signal.aborted,
            );
          } finally {
            await proc.stdin.end();
          }
        } catch (error) {
          // Bun can close the pipe fd on early exit before the next writeSync.
          const code = (error as NodeJS.ErrnoException).code;
          if (
            code !== "EPIPE" &&
            code !== "BrokenPipe" &&
            !(code === "EBADF" && (proc.exitCode !== null || proc.signalCode))
          )
            throw error;
          return error;
        }
      }
      async function complete() {
        try {
          const [code, err, , broken] = await Promise.all([proc.exited, errors(), output(), write()]);
          if (stopping) {
            await stopping;
            return aborted();
          }
          if (code === 45) throw Error("远程工作目录不存在或无法访问");
          if (code === 47) throw Error(`远程主机未安装 ${agent} CLI`);
          if (code !== 0)
            throw Error(safe(err).trim().slice(0, 2000) || `远程 ${agent} 执行失败 (exit ${code})`);
          if (errorMessage !== undefined) throw Error(errorMessage);
          if (broken) throw broken;
          emit({ type: "done", finishReason: "stop" });
        } catch (error) {
          if (stopping) {
            await stopping;
            return aborted();
          }
          if (proc.exitCode === null && !proc.signalCode) stop();
          throw error;
        } finally {
          req.signal.removeEventListener("abort", cancel);
          await stopping;
          active.delete(proc.pid);
        }
      }
      const done = complete();
      active.set(proc.pid, { hostId, stop, done });
      await done;
    },
  };
}
