import {
  createRemoteSshAgentBackend,
  type SshTask,
  posixQuote,
  remoteRootExpr as rootExpr,
  sanitizeSshText as sanitize,
  remoteRoot,
  createSshSanitizer,
} from "../src/backends/remote-ssh";
import { createStreamRedactor } from "../src/core/redaction";
import type { RunnerRunSummary, RunnerStreamEvent } from "./workspace-runner";
import { readFile } from "node:fs/promises";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { join, posix } from "node:path";
import { REMOTE_AGENT_KINDS, validateRemoteCwd } from "../src/core/context";
import { isWindows, terminateProcessTree } from "../src/core/process";
import type {
  Disposable,
  SecretsService,
  RemoteHostInput,
  RemoteHostRecord,
  RemoteHostProbeResult,
  SshConfigEntry,
  RuntimeService,
  VidecyPlugin,
} from "../src/core/types";
export { posixQuote, validateRemoteCwd };

const MAX_DIFF_BYTES = 200_000;
const aliasPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const fields = ["name", "host", "user", "port", "sshConfigAlias", "identityFile", "defaultCwd"] as const;
const inputOf = (host: RemoteHostInput) => Object.fromEntries(fields.map((key) => [key, host[key]]));
const integer = (n: unknown, max: number): n is number =>
  typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= max;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
function validHost(host: string) {
  if (/[\s%@/'"\\\x00-\x1f\x7f]/.test(host) || host.startsWith("-")) return false;
  return (
    !!isIP(host) ||
    (host.length <= 253 &&
      !/^[\d.]+$/.test(host) &&
      host
        .replace(/\.$/, "")
        .split(".")
        .every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)))
  );
}
export function validateRemoteHostPayload(v: unknown): v is RemoteHostInput {
  if (!object(v) || Object.keys(v).some((key) => !fields.some((f) => f === key))) return false;
  const { name, host, user, port, sshConfigAlias: alias, identityFile: key, defaultCwd = "~" } = v;
  return (
    typeof name === "string" &&
    !!name.trim() &&
    !/[\x00-\x1f\x7f]|-----BEGIN .*PRIVATE KEY-----/i.test(name) &&
    !!(alias || host) &&
    (alias === undefined || (typeof alias === "string" && aliasPattern.test(alias))) &&
    (host === undefined || (typeof host === "string" && validHost(host))) &&
    (user === undefined || (typeof user === "string" && /^(?!-)[A-Za-z0-9._-]{1,64}$/.test(user))) &&
    (port === undefined || integer(port, 65535)) &&
    validateRemoteCwd(defaultCwd) &&
    (key === undefined ||
      (typeof key === "string" &&
        /^(?:\/|~\/|[a-z]:[\\/])[\p{L}\p{N}._/\\-]+$/iu.test(key) &&
        !key.split(/[\\/]/).includes("..")))
  );
}
export function validateRemoteRelPath(path: string) {
  return (
    !!path && !/[\x00-\x1f\x7f\\]/.test(path) && !posix.isAbsolute(path) && !path.split("/").includes("..")
  );
}
export function buildSshArgs(
  host: RemoteHostInput,
  script: string,
  connectTimeoutSec = 8,
  options: { stdinPipe?: boolean } = {},
) {
  if (!validateRemoteHostPayload(inputOf(host)) || !integer(connectTimeoutSec, 120))
    throw Error("无效的 SSH 参数");
  const args = [
    "-T",
    ...(options.stdinPipe ? [] : ["-n"]),
    "-o",
    "BatchMode=yes",
    "-o",
    "NumberOfPasswordPrompts=0",
    "-o",
    "ConnectTimeout=" + connectTimeoutSec,
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=2",
    "-o",
    "LogLevel=ERROR",
  ];
  if (host.user) args.push("-l", host.user);
  if (host.port) args.push("-p", String(host.port));
  if (host.identityFile) args.push("-i", host.identityFile, "-o", "IdentitiesOnly=yes");
  return [...args, "--", host.sshConfigAlias ?? host.host!, script];
}

export function parseSshConfig(source: string): SshConfigEntry[] {
  const entries = new Map<string, SshConfigEntry>();
  let block: SshConfigEntry[] = [];
  for (const line of source.split(/\r?\n/)) {
    const match = /^\s*(\w+)(?:\s*=\s*|\s+)(.*?)\s*$/.exec(line.replace(/#.*$/, ""));
    if (!match) continue;
    const key = match[1].toLowerCase(),
      value = match[2].replace(/^"(.*)"$/, "$1");
    if (key === "match") block = [];
    else if (key === "host") {
      block = [];
      for (const alias of value.split(/\s+/)) {
        if (!aliasPattern.test(alias)) continue;
        const entry = entries.get(alias) ?? { alias, alreadyImported: false };
        entries.set(alias, entry);
        block.push(entry);
      }
    } else
      for (const entry of block) {
        if (key === "hostname") entry.host ??= value;
        if (key === "user") entry.user ??= value;
        if (key === "port") entry.port ??= /^\d+$/.test(value) ? Number(value) : NaN;
        if (key === "identityfile") entry.identityFile ??= value;
      }
  }
  return [...entries.values()].filter(({ alias, alreadyImported, ...data }) =>
    validateRemoteHostPayload({ name: alias, sshConfigAlias: alias, ...data }),
  );
}

class RequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
function invalid(message = "无效的远程主机参数"): never {
  throw new RequestError(400, message);
}
function denied(): never {
  throw new RequestError(403, "远程工作区路径或主机不匹配");
}

const ignored = [
  ".git",
  ".alma-snapshots",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".turbo",
  ".cache",
  "target",
  "__pycache__",
  ".venv",
  "venv",
];
interface TreeEntry {
  name: string;
  path: string;
  kind: "file" | "dir";
  size?: number;
  children?: TreeEntry[];
}
function parseTree(output: string, limit: number, truncated: boolean) {
  const entries: TreeEntry[] = [];
  const children = new Map([[".", entries]]);
  const rows = output.split("\0").slice(0, -1);
  let totalFiles = 0;
  for (const row of rows.slice(0, limit)) {
    if (!row) {
      truncated = true;
      break;
    }
    const path = row.slice(row.indexOf(" ") + 1);
    const parent = children.get(posix.dirname(path));
    if (!parent || !validateRemoteRelPath(path)) continue;
    const name = posix.basename(path);
    if (row[0] === "d") {
      const items: TreeEntry[] = [];
      children.set(path, items);
      parent.push({ name, path, kind: "dir", children: items });
    } else {
      totalFiles++;
      parent.push({ name, path, kind: "file", size: Number(row.slice(1, row.indexOf(" "))) });
    }
  }
  for (const items of children.values())
    items.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
  return { entries, totalFiles, truncated: truncated || rows.length > limit };
}

function checkTarget(path: string, required: boolean) {
  // Deleted Git paths may have missing parents. Check the nearest existing ancestor.
  return `target=${posixQuote("./" + path)}
if [ -e "$target" ] || [ -L "$target" ]; then
  if command -v realpath >/dev/null; then REAL_TARGET=$(realpath "$target") || exit 43
  elif command -v readlink >/dev/null; then REAL_TARGET=$(readlink -f "$target") || exit 43
  else
    [ ! -L "$target" ] || exit 43
    parent=$(cd -P -- "\${target%/*}" && pwd -P) || exit 43
    REAL_TARGET="$parent/\${target##*/}"
  fi
  [ "$target" -ef "$REAL_TARGET" ] || exit 43
  case "$REAL_TARGET" in "\${REAL_ROOT%/}"/*) ;; *) exit 43;; esac
else
  parent="\${target%/*}"
  while [ ! -e "$parent" ] && [ ! -L "$parent" ]; do parent="\${parent%/*}"; done
  parent=$(cd -P -- "$parent" && pwd -P) || exit 43
  case "$parent" in "$REAL_ROOT"|"\${REAL_ROOT%/}"/*) ;; *) exit 43;; esac
  ${required ? "exit 44" : ":"}
fi`;
}
const probeScript = (cwd: string) => `printf '%s\\0' "$(uname -s)" "$(uname -m)" "$(hostname)" "$HOME"
if cd -P -- ${rootExpr(cwd)} 2>/dev/null; then printf '%s\\0' "$(pwd -P)"; else printf '\\0'; fi
for tool in git codex claude agy; do
  if command -v "$tool" >/dev/null; then printf 1; else printf 0; fi
done`;

type Options = {
  sshBin?: string;
  sshConfigPath?: string;
  connectTimeoutSec?: number;
  commandTimeoutMs?: number;
  minTimeoutMs?: number;
  maxTimeoutMs?: number;
  terminalMaxConcurrent?: number;
  terminalMaxHistory?: number;
  terminalMaxOutputBytes?: number;
};
export function createRemoteHostsPlugin(opts: Options = {}): VidecyPlugin {
  return {
    name: "remote-hosts",
    description: "通过系统 SSH 浏览工作区、运行远端终端与 Coding Agent",
    configSchema: [
      { key: "connectTimeoutSec", type: "number", label: "连接超时（秒）", min: 1, max: 120, default: 8 },
      {
        key: "commandTimeoutMs",
        type: "number",
        label: "命令超时（毫秒）",
        min: 1,
        max: 120000,
        default: 15000,
      },
      {
        key: "terminalMaxConcurrent",
        type: "number",
        label: "远端终端并发上限",
        min: 1,
        max: 10,
        default: 3,
      },
      { key: "terminalMaxHistory", type: "number", label: "远端终端历史条数", min: 1, max: 100, default: 30 },
      {
        key: "terminalMaxOutputBytes",
        type: "number",
        label: "远端终端缓存字节数",
        min: 1,
        max: 4194304,
        default: 262144,
      },
    ],
    setup(ctx) {
      const runtime = ctx.getService<RuntimeService>("runtime")!;
      const hosts = runtime.store.remoteHosts;
      const sshBin = opts.sshBin ?? (process.env.VIDECY_SSH_BIN || "ssh");
      const configPath =
        opts.sshConfigPath ?? (process.env.VIDECY_SSH_CONFIG_PATH || join(homedir(), ".ssh", "config"));
      const config = ctx.getConfig();
      const connect = opts.connectTimeoutSec ?? config.connectTimeoutSec ?? 8;
      const timeout = opts.commandTimeoutMs ?? config.commandTimeoutMs ?? 15000;
      if (!integer(connect, 120) || !integer(timeout, 120000)) throw Error("SSH 超时设置无效");
      const maxConcurrent = opts.terminalMaxConcurrent ?? config.terminalMaxConcurrent ?? 3;
      const maxHistory = opts.terminalMaxHistory ?? config.terminalMaxHistory ?? 30;
      const maxOutput = opts.terminalMaxOutputBytes ?? config.terminalMaxOutputBytes ?? 262144;
      const minTimeout = opts.minTimeoutMs ?? 1000,
        maxTimeout = opts.maxTimeoutMs ?? 300000;
      if (
        !integer(maxConcurrent, 10) ||
        !integer(maxHistory, 100) ||
        !integer(maxOutput, 4194304) ||
        !integer(maxTimeout, 300000) ||
        !integer(minTimeout, maxTimeout)
      )
        throw Error("远端终端设置无效");

      const secrets = ctx.getService<SecretsService>("secrets");
      function sanitizedEnv() {
        const env = { ...process.env };
        const keys = new Set(secrets?.listKeys().map(({ key }) => key.toUpperCase()));
        for (const name of Object.keys(env))
          if (keys.has(name.toUpperCase()) || /(?:^|_)(?:API_KEY|TOKEN|PASSWORD|SECRET)$/i.test(name))
            delete env[name];
        return env;
      }
      const active = new Map<number, SshTask>();
      async function shutdown(hostId?: string) {
        const tasks = [...active.values()].filter((t) => !hostId || t.hostId === hostId);
        for (const task of tasks) task.stop(false);
        const done = Promise.allSettled(tasks.map((t) => t.done));
        const timer = setTimeout(() => {
          for (const task of active.values()) if (tasks.includes(task)) task.stop(true);
        }, 2000);
        try {
          await done;
        } finally {
          clearTimeout(timer);
        }
      }
      const normRemoteCwd = (cwd: string) => posix.normalize(cwd).replace(/\/$/, "");
      function resolveRemoteRunScope({ sessionId, hostId, cwd }: Record<string, unknown>) {
        if (typeof sessionId !== "string" || !sessionId.trim()) return invalid("缺少 sessionId");
        const session = runtime.getSession(sessionId);
        if (!session) throw new RequestError(404, "会话不存在");
        if (!session.remoteHostId) return invalid("当前会话未绑定远程主机");
        const host = lookup(session.remoteHostId);
        if (hostId !== undefined && hostId !== host.id) denied();
        const bound = session.remoteCwd ?? host.defaultCwd;
        if (
          (session.remoteCwd !== undefined && !validateRemoteCwd(session.remoteCwd)) ||
          !validateRemoteCwd(bound) ||
          runtime.redact(sanitize(bound)) !== bound
        )
          return invalid("远程目录无效");
        if (cwd !== undefined && (!validateRemoteCwd(cwd) || normRemoteCwd(cwd) !== normRemoteCwd(bound)))
          denied();
        return { sessionId, host, cwd: bound };
      }
      type Channel = "stdout" | "stderr";
      type Chunk = Extract<RunnerStreamEvent, { type: Channel }>;
      type Subscriber = (event: RunnerStreamEvent) => void;
      interface Terminal {
        summary: RunnerRunSummary & { hostId: string };
        chunks: Chunk[];
        subscribers: Set<Subscriber>;
        stop: (force: boolean, status?: "stopped" | "timed_out") => boolean;
        exit?: Extract<RunnerStreamEvent, { type: "exit" }>;
      }
      const runs = new Map<string, Terminal>();
      function prune() {
        // Map iteration follows start order, even when an older command finishes last.
        const completed = [...runs.values()].filter((run) => run.exit);
        for (const run of completed.slice(0, -Number(maxHistory))) runs.delete(run.summary.runId);
      }
      function startTerminal(scope: ReturnType<typeof resolveRemoteRunScope>, body: Record<string, unknown>) {
        if (disposed) throw new RequestError(503, "SSH 插件已卸载");
        if (
          Object.keys(body).some((k) => !["sessionId", "hostId", "cwd", "command", "timeoutMs"].includes(k))
        )
          return invalid();
        const command = typeof body.command === "string" ? body.command.trim() : "";
        if (!command || command.includes("\0") || command.length > 4096) return invalid("无效的命令");
        const timeoutMs = body.timeoutMs === undefined ? Math.min(60000, maxTimeout) : body.timeoutMs;
        if (!integer(timeoutMs, maxTimeout) || timeoutMs < minTimeout) return invalid("无效的超时设置");
        if ([...runs.values()].filter((r) => !r.exit).length >= Number(maxConcurrent))
          throw new RequestError(429, "远端终端已达并发上限");
        const { host, cwd, sessionId } = scope;
        const args = buildSshArgs(
          clean(inputOf(host)),
          remoteRoot(cwd) + "exec sh -c " + posixQuote(command),
          Number(connect),
        );
        const proc = spawnSsh(args);
        const runId = crypto.randomUUID(),
          startedAt = Date.now();
        const initial = {
          runId,
          sessionId,
          hostId: host.id,
          cwd,
          command: runtime.redact(sanitize(command)),
          status: "running" as const,
          startedAt,
          timeoutMs,
        };
        let pending: "stopped" | "timed_out" | undefined, killing: Promise<void> | undefined;
        function stop(force: boolean, status: "stopped" | "timed_out" = "stopped") {
          if (run.exit) return false;
          pending ??= status;
          const sent = terminateProcessTree(proc.pid, force);
          if (!force)
            killing ??= Bun.sleep(300).then(() => {
              terminateProcessTree(proc.pid, true);
            });
          return sent;
        }
        const run: Terminal = {
          summary: { ...initial, exitCode: null, previewUrls: [], truncated: false },
          chunks: [],
          subscribers: new Set(),
          stop,
        };
        runs.set(runId, run);
        const timer = setTimeout(() => stop(false, "timed_out"), timeoutMs);
        let bytes = 0;
        const values = secrets?.getRedactionValues() ?? [];
        // incoming 先拦截 stdout/stderr 按到达顺序拼出的密钥，channel(kind) 再拦截被另一通道噪声隔开的同流片段。
        // createSshSanitizer 可能改变片段边界和输出顺序，output 在 SSE 与历史共用的归并序列上最后检查一次。
        const output = createStreamRedactor(values, (type: Channel, text) => {
          if (!text) return;
          const chunk = { type, text, ts: Date.now() };
          for (const send of run.subscribers) send(chunk);
          run.chunks.push(chunk);
          bytes += Buffer.byteLength(text);
          while (bytes > Number(maxOutput)) {
            run.summary.truncated = true;
            const head = run.chunks[0],
              data = Buffer.from(head.text);
            let cut = Math.min(data.length, bytes - Number(maxOutput));
            while ((data[cut] & 192) === 128) cut++;
            bytes -= cut;
            if (cut === data.length) run.chunks.shift();
            else head.text = data.toString("utf8", cut);
          }
        });
        function channel(kind: Channel) {
          const filter = createSshSanitizer((text) => output.write(kind, text));
          const redactor = createStreamRedactor(values, (_: Channel, text) => filter.write(text));
          return {
            write: redactor.write,
            flush() {
              redactor.flush();
              filter.flush();
            },
          };
        }
        const channels = { stdout: channel("stdout"), stderr: channel("stderr") };
        const incoming = createStreamRedactor(values, (kind: Channel, text) =>
          channels[kind].write(kind, text),
        );
        async function pump(kind: Channel) {
          const decoder = new TextDecoder();
          for await (const data of proc[kind]) incoming.write(kind, decoder.decode(data, { stream: true }));
          incoming.write(kind, decoder.decode());
        }
        async function finish() {
          const results = await Promise.allSettled([proc.exited, pump("stdout"), pump("stderr")]);
          clearTimeout(timer);
          await killing;
          const failed = results.find((r) => r.status === "rejected");
          if (failed) incoming.write("stderr", runtime.redact(sanitize(String(failed.reason))));
          incoming.flush();
          channels.stdout.flush();
          channels.stderr.flush();
          output.flush();
          const finishedAt = Date.now(),
            durationMs = finishedAt - startedAt;
          const status = pending ?? (failed ? "error" : "exited");
          const exitCode = results[0].status === "fulfilled" ? results[0].value : null;
          Object.assign(run.summary, { status, exitCode, finishedAt, durationMs });
          run.exit = { type: "exit", runId, status, exitCode, durationMs, previewUrls: [] };
          for (const send of run.subscribers) send(run.exit);
          active.delete(proc.pid);
          prune();
        }
        active.set(proc.pid, { hostId: host.id, stop, done: finish() });
        return json(initial, 201);
      }
      function terminal(path: string, input: Record<string, unknown>, signal: AbortSignal) {
        const scope = resolveRemoteRunScope(input);
        const { sessionId, host, cwd } = scope;
        const matches = ({ summary: r }: Terminal) =>
          r.sessionId === sessionId && r.hostId === host.id && normRemoteCwd(r.cwd) === normRemoteCwd(cwd);
        if (path === "/run") return startTerminal(scope, input);
        if (path === "/runs")
          return json({
            hostId: host.id,
            cwd,
            runs: [...runs.values()]
              .filter(matches)
              .reverse()
              .map((r) => r.summary),
          });
        const { runId } = input;
        if (typeof runId !== "string" || !runId.trim()) return invalid("缺少 runId");
        const run = runs.get(runId);
        if (!run) throw new RequestError(404, "命令不存在");
        if (!matches(run)) denied();
        if (path === "/stop") {
          if (input.force !== undefined && typeof input.force !== "boolean") return invalid();
          return json({
            ok: true,
            runId,
            stopped: run.stop(input.force === true),
            status: run.summary.status,
          });
        }
        let cleanup: () => void;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const close = () => {
              cleanup();
              controller.close();
            };
            const send: Subscriber = (event) => {
              controller.enqueue(Buffer.from("data: " + JSON.stringify(event) + "\n\n"));
              if (event.type === "exit") close();
            };
            cleanup = () => {
              run.subscribers.delete(send);
              signal.removeEventListener("abort", close);
            };
            if (signal.aborted) return close();
            const { command, startedAt, cwd } = run.summary;
            send({ type: "start", runId, command, cwd, startedAt });
            for (const chunk of run.chunks) send(chunk);
            if (run.exit) return send(run.exit);
            run.subscribers.add(send);
            signal.addEventListener("abort", close, { once: true });
          },
          cancel() {
            cleanup();
          },
        });
        return new Response(stream, {
          headers: {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          },
        });
      }

      const latestProbe = new Map<string, symbol>();
      let disposed = false;
      ctx.effect(() => async () => {
        disposed = true;
        await shutdown();
        runs.clear();
      });
      const respond = (data: unknown, status = 200) =>
        Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
      const json = (data: unknown, status = 200) => respond(runtime.redactData(data), status);
      function lookup(id: unknown) {
        if (typeof id !== "string" || !id) return invalid();
        const host = hosts.get(id);
        if (!host) throw new RequestError(404, "远程主机不存在");
        return host;
      }
      function clean(input: unknown): RemoteHostInput {
        if (
          !validateRemoteHostPayload(input) ||
          Object.values(input).some((v) => typeof v === "string" && runtime.redact(sanitize(v)) !== v)
        )
          return invalid();
        return input;
      }
      const registered = new Map<string, { name: string; dispose: Disposable[] }>();
      const sshBinExists = Bun.which(sshBin) !== null;
      function syncBackends() {
        if (disposed) return;
        const current = new Map(hosts.list().map((h) => [h.id, h]));
        for (const [id, record] of registered) {
          if (current.get(id)?.name === record.name) continue;
          for (const dispose of record.dispose) dispose();
          registered.delete(id);
        }
        for (const host of current.values()) {
          if (registered.has(host.id)) continue;
          const dispose = REMOTE_AGENT_KINDS.map((agent) =>
            ctx.registerBackend(
              createRemoteSshAgentBackend(host, agent, {
                runtime,
                sshBin,
                sshBinExists,
                active,
                env: sanitizedEnv,
                disposed: () => disposed,
                args: (target, script) =>
                  buildSshArgs(clean(inputOf(target)), script, Number(connect), { stdinPipe: true }),
              }),
            ),
          );
          registered.set(host.id, { name: host.name, dispose });
        }
      }
      function spawnSsh(args: string[]) {
        try {
          return Bun.spawn([sshBin, ...args], {
            env: sanitizedEnv(),
            detached: !isWindows,
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
          });
        } catch (e) {
          if (["ENOENT", "EACCES"].includes((e as NodeJS.ErrnoException).code!))
            throw new RequestError(502, "系统 SSH 客户端不可用");
          throw e;
        }
      }
      async function execute(
        host: RemoteHostRecord,
        script: string,
        output: number | ((field: string) => boolean),
        { signal, timeoutMs = Number(timeout), allowTruncate = false }: {
          signal?: AbortSignal;
          timeoutMs?: number;
          allowTruncate?: boolean;
        } = {},
      ) {
        if (signal?.aborted) throw new RequestError(499, "SSH 请求已取消");
        if (disposed) throw new RequestError(503, "SSH 插件已卸载");
        const args = buildSshArgs(clean(inputOf(host)), script, Number(connect));
        const proc = spawnSsh(args);
        const pid = proc.pid;
        let killing: Promise<void> | undefined;
        function stop(force: boolean) {
          terminateProcessTree(pid, force);
          // The SSH parent can exit and close both pipes before its descendants.
          if (!force) killing ??= Bun.sleep(300).then(() => { terminateProcessTree(pid, true); });
        }
        const abort = () => stop(true);
        signal?.addEventListener("abort", abort, { once: true });
        let timedOut = false,
          overflow = false,
          truncated = false;
        const timer = setTimeout(() => {
          timedOut = true;
          terminateProcessTree(pid, true);
        }, timeoutMs);
        async function read(stream: ReadableStream<Uint8Array>, limit: number, stdout: boolean) {
          const chunks: Buffer[] = [];
          let bytes = 0;
          for await (const chunk of stream) {
            chunks.push(Buffer.from(chunk.subarray(0, limit - bytes)));
            bytes += chunk.length;
            if (bytes > limit) {
              if (stdout && allowTruncate) truncated = true;
              else overflow = true;
              terminateProcessTree(pid, true);
              break;
            }
          }
          return Buffer.concat(chunks);
        }
        // Search fields are NUL-delimited. Keep at most one field, including across UTF-8 splits.
        async function readFields(stream: ReadableStream<Uint8Array>, consume: (field: string) => boolean) {
          const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
          let pending = "";
          for await (const chunk of stream) {
            const parts = (pending + decoder.decode(chunk, { stream: true })).split("\0");
            pending = parts.pop()!;
            if (pending.length > 524288) {
              overflow = true;
              stop(true);
              break;
            }
            for (const field of parts) {
              if (!consume(field)) {
                truncated = true;
                stop(true);
                return Buffer.alloc(0);
              }
            }
          }
          if (pending || decoder.decode()) overflow = true;
          return Buffer.alloc(0);
        }
        const done = Promise.all([
          proc.exited,
          typeof output === "number" ? read(proc.stdout, output, true) : readFields(proc.stdout, output),
          read(proc.stderr, 8192, false),
        ]).finally(async () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", abort);
          await killing;
          active.delete(pid);
        });
        active.set(pid, { hostId: host.id, done, stop });
        const [code, out, err] = await done;
        if (signal?.aborted) throw new RequestError(499, "SSH 请求已取消");
        if (timedOut) throw new RequestError(504, "SSH 连接超时");
        if (disposed) throw new RequestError(503, "SSH 插件已卸载");
        if (overflow) throw new RequestError(502, "SSH 输出超限");
        if (!truncated && code !== 0) {
          if (code === 43) denied();
          if (code === 44) throw new RequestError(404, "远程文件不存在");
          if (code === 45) invalid("远程目录或文件类型无效");
          throw new RequestError(
            502,
            runtime.redact(sanitize(err.toString())).trim().slice(0, 500) || "SSH 命令执行失败",
          );
        }
        return { out, truncated };
      }

      async function probe(host: RemoteHostRecord, ms: number) {
        const token = Symbol();
        latestProbe.set(host.id, token);
        try {
          const result = await runProbe(host, ms);
          const current = lookup(host.id);
          if (fields.some((key) => current[key] !== host[key]))
            throw new RequestError(409, "主机设置已变更，请重新测试");
          const probe = runtime.redactData(result);
          if (disposed || latestProbe.get(host.id) !== token) return json({ host: current, probe });
          return json({ host: hosts.updateProbe(host.id, probe.ok ? "online" : "offline", probe), probe });
        } finally {
          if (latestProbe.get(host.id) === token) latestProbe.delete(host.id);
        }
      }

      async function runProbe(host: RemoteHostRecord, ms: number): Promise<RemoteHostProbeResult> {
        const start = Date.now();
        try {
          const { out } = await execute(host, probeScript(host.defaultCwd), 8192, { timeoutMs: ms });
          const [os, arch, hostname, home, resolvedCwd, tools] = sanitize(out.toString()).split("\0");
          if (!os || !arch || !hostname || !/^[01]{4}$/.test(tools))
            throw new RequestError(502, "SSH 探测输出无效");
          return {
            ok: true,
            latencyMs: Date.now() - start,
            checkedAt: Date.now(),
            os,
            arch,
            hostname,
            home,
            cwdExists: !!resolvedCwd,
            resolvedCwd,
            tools: {
              git: tools[0] === "1",
              codex: tools[1] === "1",
              claude: tools[2] === "1",
              agy: tools[3] === "1",
            },
          };
        } catch (e) {
          if (!(e instanceof RequestError)) throw e;
          return {
            ok: false,
            latencyMs: Date.now() - start,
            checkedAt: Date.now(),
            tools: { git: false, codex: false, claude: false, agy: false },
            error: e.message,
          };
        }
      }
      async function sshConfig() {
        let text: string;
        try {
          text = await readFile(configPath, "utf8");
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === "ENOENT")
            return { path: configPath, exists: false, entries: [] };
          throw new RequestError(500, "无法读取 SSH 配置");
        }
        const entries = parseSshConfig(text).filter((entry) =>
          Object.values(entry).every((v) => typeof v !== "string" || runtime.redact(v) === v),
        );
        for (const entry of entries) entry.alreadyImported = !!hosts.getByAlias(entry.alias);
        return { path: configPath, exists: true, entries };
      }
      async function manage(path: string, method: string, body: Record<string, unknown>) {
        if (path === "/ssh-config") return json(await sshConfig());
        if (path === "/import-ssh-config") {
          const { aliases } = body;
          if (
            aliases !== undefined &&
            (!Array.isArray(aliases) || !aliases.every((a) => typeof a === "string" && aliasPattern.test(a)))
          )
            return invalid();
          const { entries } = await sshConfig();
          const imported: RemoteHostRecord[] = [],
            skipped: { alias: string; reason: string }[] = [];
          for (const alias of aliases ?? entries.map((e) => e.alias)) {
            const entry = entries.find((e) => e.alias === alias);
            if (!entry || hosts.getByAlias(alias)) {
              skipped.push({ alias, reason: entry ? "已导入" : "未找到有效别名" });
              continue;
            }
            const { host, user, port, identityFile } = entry;
            imported.push(
              hosts.create(clean({ name: alias, sshConfigAlias: alias, host, user, port, identityFile })),
            );
          }
          return json({ imported, skipped });
        }
        if (path === "/probe") {
          const ms = body.timeoutMs === undefined ? timeout : body.timeoutMs;
          if (!integer(ms, 120000)) return invalid();
          return probe(lookup(body.id), ms);
        }
        if (method === "GET") return json({ hosts: hosts.list() });
        if (method === "DELETE") {
          const { id } = lookup(body.id);
          hosts.delete(id);
          syncBackends();
          await shutdown(id);
          return json({ ok: true, id });
        }
        const { id, ...patch } = body;
        if (method === "POST" && id !== undefined) return invalid();
        const previous = method === "PUT" ? lookup(id) : null;
        const data = { ...(previous ? inputOf(previous) : {}), ...patch };
        for (const key of ["host", "user", "sshConfigAlias", "identityFile", "port"])
          if (previous && data[key] === null) data[key] = undefined;
        const input = clean(data);
        const conflict = input.sshConfigAlias && hosts.getByAlias(input.sshConfigAlias);
        if (conflict && conflict.id !== id) throw new RequestError(409, "SSH 别名已存在");
        if (previous) latestProbe.delete(previous.id);
        return previous
          ? json({ host: hosts.update(previous.id, input) })
          : json({ host: hosts.create(input) }, 201);
      }
      function decodeWorkspaceText(bytes: Uint8Array, truncated: boolean) {
        const text = new TextDecoder("utf-8").decode(bytes, { stream: truncated });
        if (!truncated) return sanitize(text);
        // Do not flush potential secret prefixes at the SSH byte limit.
        let safe = "";
        const filter = createSshSanitizer((chunk) => { safe += chunk; });
        const redactor = createStreamRedactor(secrets?.getRedactionValues() ?? [], (_, chunk) => filter.write(chunk));
        redactor.write("stdout", text);
        return safe;
      }
      async function workspace(route: string, q: URLSearchParams, signal: AbortSignal) {
        const sid = q.get("sessionId"),
          hid = q.get("hostId");
        const session = sid === null ? null : runtime.getSession(sid);
        if (sid !== null && !session) throw new RequestError(404, "会话不存在");
        if (session && !session.remoteHostId) return invalid("当前会话未绑定远程主机");
        if (session && hid !== null && hid !== session.remoteHostId) denied();
        const host = lookup(session?.remoteHostId ?? hid);
        const bound = session?.remoteCwd ?? host.defaultCwd;
        const cwd = q.get("cwd") ?? bound;
        if (!validateRemoteCwd(cwd) || runtime.redact(sanitize(cwd)) !== cwd) return invalid("远程目录无效");
        if (session && normRemoteCwd(cwd) !== normRemoteCwd(bound)) denied();
        const root = remoteRoot(cwd);
        function limit(key: string, def: number, min: number, max: number) {
          const raw = q.get(key);
          if (raw === null) return def;
          const n = Number(raw);
          if (!integer(n, max) || n < min) return invalid("无效的 " + key);
          return n;
        }
        const skip = ignored.map((name) => "-name " + posixQuote(name)).join(" -o ");
        if (route === "/search") {
          const raw = q.get("q") ?? "";
          const query = raw.trim();
          if (!query || query.length > 500 || /[\x00\r\n]/.test(raw)) return invalid("无效搜索词");
          const max = limit("maxResults", 50, 1, 200);
          const batch = `q=$VIDECY_QUERY lim=$1
shift
grep -I -F -i -q -e "$q" -- "$@" || { [ "$?" = 1 ] && exit 0; exit 46; }
for f do
  size=$(wc -c < "$f") || exit 46
  if [ "$size" -gt 524288 ]; then
    # Never emit a partial line from the byte boundary.
    lines=$(head -c 524288 < "$f" | wc -l)
    printf '\\0'
  fi
  head -c 524288 < "$f" | grep -I -F -i -n -m "$lim" -e "$q" |
  while IFS= read -r row; do
    ln=\${row%%:*}
    text=\${row#*:}
    if [ "$size" -gt 524288 ] && [ "$ln" -gt "$lines" ]; then break; fi
    printf '%s\\0%s\\0%s\\0' "\${f#./}" "$ln" "$text"
  done
done`;
          const cmd = `case "$REAL_ROOT/" in */.git/*) exit 43;; esac
export VIDECY_QUERY=${posixQuote(query)}
find . -mindepth 1 -maxdepth 12 -type d \\( ${skip} \\) -prune -o -type f ! -name .git -exec sh -c ${posixQuote(batch)} _ ${max + 1} {} +`;
          const matches: { path: string; line: number; snippet: string }[] = [];
          const fields: string[] = [];
          let partialFile = false;
          const result = await execute(host, root + cmd, (field) => {
            if (!fields.length && !field) {
              partialFile = true;
              return true;
            }
            fields.push(field);
            if (fields.length < 3) return true;
            const [path, line, rawLine] = fields;
            fields.length = 0;
            if (!validateRemoteRelPath(path) || path.split("/").includes(".git")) return true;
            if (matches.length === max) return false;
            const text = runtime.redact(sanitize(rawLine));
            const i = Math.max(0, text.toLowerCase().indexOf(query.toLowerCase()));
            let start = Math.max(0, i - 80);
            let end = Math.min(text.length, i + 160);
            if (start > 0 && /[\uDC00-\uDFFF]/.test(text[start])) start++;
            if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
            matches.push({ path, line: Number(line), snippet: text.slice(start, end) });
            return true;
          }, { signal });
          return json({ matches, truncated: partialFile || result.truncated });
        }
        if (route === "/tree") {
          const depth = limit("maxDepth", 4, 1, 8),
            count = limit("maxEntries", 300, 1, 1000);
          const portable = `for f do
  if [ -d "$f" ]; then kind=d0
  elif [ -f "$f" ]; then
    size=$(wc -c < "$f") || exit 46
    kind=f$((size))
  else continue
  fi
  printf '%s %s\\0' "$kind" "\${f#./}"
done`;
          // Keep mindepth at one so pruning also applies to ancestors of this level.
          const cmd = `if find . -mindepth 0 -maxdepth 0 -printf '' >/dev/null 2>&1; then
  set -- -printf '%y%s %P\\0'
else
  set -- -exec sh -c ${posixQuote(portable)} _ {} +
fi
d=1 pattern='./*'
while [ "$d" -le ${depth + 1} ]; do
  # One empty record per batch signals hidden children without reading their sizes.
  if [ "$d" -gt ${depth} ]; then set -- -exec sh -c 'printf "\\0"' _ {} +; fi
  find . -mindepth 1 -maxdepth "$d" -type d \\( ${skip} \\) -prune -o -path "$pattern" \\( -type d -o -type f \\) "$@" || exit 46
  d=$((d+1))
  pattern="$pattern/*"
done`;
          const { out, truncated } = await execute(
            host,
            root + cmd,
            Math.min(2_000_000, (count + 1) * 4096),
            { signal, allowTruncate: true },
          );
          return json({ cwd, ...parseTree(out.toString(), count, truncated) });
        }
        const path = q.get("path");
        if (route === "/file" && !path) return invalid("缺少文件路径");
        if (path !== null && !validateRemoteRelPath(path)) denied();
        const check = path ? checkTarget(path, route === "/file") + "\n" : "";
        if (route === "/file") {
          const max = limit("maxBytes", 131072, 1024, 524288);
          const cmd = `[ -f "$REAL_TARGET" ] || exit 45
wc -c < "$REAL_TARGET" || exit 45
head -c ${max} < "$REAL_TARGET"`;
          const { out } = await execute(host, root + check + cmd, max + 32, { signal });
          const split = out.indexOf(10),
            size = Number(out.subarray(0, split).toString().trim());
          if (split < 1 || !Number.isSafeInteger(size) || size < 0)
            throw new RequestError(502, "远程文件长度无效");
          const bytes = out.subarray(split + 1, max + split + 1),
            isBinary = bytes.includes(0);
          return json({
            cwd,
            path,
            size,
            isBinary,
            truncated: size > max,
            content: isBinary ? "" : decodeWorkspaceText(bytes, size > max),
          });
        }
        const git =
          root +
          check +
          `export GIT_OPTIONAL_LOCKS=0 GIT_LITERAL_PATHSPECS=1
command -v git >/dev/null || exit 46
git rev-parse --is-inside-work-tree >/dev/null 2>&1 || exit 0
current=$(git branch --show-current) || exit 46
printf '%s\\0' "$current"
`;
        if (route === "/branches") {
          const { out } = await execute(
            host,
            git + "git for-each-ref --format='%(refname:lstrip=2)' refs/heads/",
            200000,
            { signal },
          );
          const [current, branches = ""] = out.toString().split("\0");
          return json({ isGitRepo: out.length > 0, current, branches: branches.split("\n").filter(Boolean) });
        }
        const status = await execute(
          host,
          git +
            `prefix=$(git rev-parse --show-prefix) || exit 46
printf '%s\\0' "$prefix"
git status --porcelain=v1 -z -uall -- .`,
          1_000_000,
          { signal, allowTruncate: true },
        );
        if (!status.out.length)
          return json({
            cwd,
            isGitRepo: false,
            branch: null,
            files: [],
            diff: "",
            truncated: false,
            filesTruncated: false,
          });
        // Even detached HEAD and a repository root occupy two NUL-terminated fields.
        const branchEnd = status.out.indexOf(0);
        const prefixEnd = status.out.indexOf(0, branchEnd + 1);
        if (branchEnd < 0 || prefixEnd < 0) throw new RequestError(502, "远程 Git 状态格式无效");
        const branch = status.out.toString("utf8", 0, branchEnd);
        const prefix = status.out.toString("utf8", branchEnd + 1, prefixEnd);
        const files = parsePorcelainStatus(status.out.toString("utf8", prefixEnd + 1), prefix);
        // A pathspec hides the old side of a move into the workspace, leaving an index addition.
        if (prefix && files.some(file => file.status[0] === "A")) {
          const renames = await execute(
            host,
            root + "git diff --cached --no-relative --no-textconv --no-ext-diff --find-renames --diff-filter=R --name-status -z",
            1_000_000,
            { signal },
          );
          const fields = renames.out.toString().split("\0");
          const additions = new Map(files.filter(file => file.status[0] === "A").map(file => [prefix + file.path, file]));
          for (let i = 0; i + 2 < fields.length; i += 3) {
            const file = additions.get(fields[i + 2]);
            if (!file) continue;
            file.status = "R" + file.status[1];
            file.previousPath = relativeGitPath(fields[i + 1], prefix);
          }
        }
        const diff = `git diff --relative --no-textconv --no-ext-diff --no-color`;
        const filter = " -- " + posixQuote(path ?? ".");
        const cmd = `if git rev-parse --verify HEAD >/dev/null 2>&1; then
  ${diff} HEAD${filter}
else
  ${diff} --cached${filter} && ${diff}${filter}
fi`;
        const result = await execute(
          host,
          root + check + "export GIT_OPTIONAL_LOCKS=0 GIT_LITERAL_PATHSPECS=1\n" + cmd,
          MAX_DIFF_BYTES,
          { signal, allowTruncate: true },
        );
        const changes = runtime.redactData({
          cwd,
          isGitRepo: true,
          branch: branch || null,
          files,
          diff: decodeWorkspaceText(result.out, result.truncated),
          truncated: result.truncated || status.truncated,
          filesTruncated: status.truncated,
        });
        // Replacement characters and redaction can expand even a bounded SSH response.
        if (Buffer.byteLength(changes.diff) > MAX_DIFF_BYTES) {
          const { read } = new TextEncoder().encodeInto(changes.diff, new Uint8Array(MAX_DIFF_BYTES));
          changes.diff = changes.diff.slice(0, read);
          changes.truncated = true;
        }
        return respond(changes);
      }
      for (const [method, path] of [
        ["POST", "/run"],
        ["GET", "/runs"],
        ["GET", "/stream"],
        ["POST", "/stop"],
        ["GET", "/hosts"],
        ["POST", "/hosts"],
        ["PUT", "/hosts"],
        ["DELETE", "/hosts"],
        ["GET", "/ssh-config"],
        ["POST", "/import-ssh-config"],
        ["POST", "/probe"],
        ["GET", "/search"],
        ["GET", "/tree"],
        ["GET", "/file"],
        ["GET", "/changes"],
        ["GET", "/branches"],
      ] as const)
        ctx.registerRoute({
          method,
          path,
          async handler({ req, url }) {
            try {
              if (["/tree", "/file", "/changes", "/branches", "/search"].includes(path))
                return await workspace(path, url.searchParams, req.signal);
              let body: unknown = {};
              if (req.body) {
                try {
                  body = await req.json();
                } catch (err) {
                  if (err instanceof SyntaxError) return invalid("JSON 格式无效");
                  throw err;
                }
              }
              if (
                !object(body) ||
                Object.keys(body).some((key) =>
                  /^(password|passphrase|privateKey|privateKeyContent)$/i.test(key),
                )
              )
                return invalid();
              if (method === "DELETE" && url.searchParams.has("id")) body.id = url.searchParams.get("id");
              if (["/run", "/runs", "/stream", "/stop"].includes(path))
                return terminal(
                  path,
                  method === "GET" ? Object.fromEntries(url.searchParams) : body,
                  req.signal,
                );
              const response = await manage(path, method, body);
              if ((path === "/hosts" && method !== "DELETE") || path === "/import-ssh-config") syncBackends();
              return response;
            } catch (e) {
              if (e instanceof RequestError) return json({ error: e.message }, e.status);
              throw e;
            }
          },
        });
      syncBackends();
    },
  };
}
export default createRemoteHostsPlugin();

interface GitFileChange {
  path: string;
  previousPath?: string;
  status: string;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
}
function relativeGitPath(path: string, prefix: string) {
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

export function parsePorcelainStatus(stdout: string, prefix = ""): GitFileChange[] {
  const files: GitFileChange[] = [];
  const fields = stdout.split("\0");
  for (let i = 0; i < fields.length - 1; i++) {
    const entry = fields[i];
    const status = entry.slice(0, 2);
    const paired = /[RC]/.test(status);
    if (paired && i + 1 >= fields.length - 1) break; // The source path was truncated.
    const source = paired ? fields[++i] : undefined;
    const untracked = status === "??";
    files.push({
      path: relativeGitPath(entry.slice(3), prefix),
      ...(status.includes("R") && source && { previousPath: relativeGitPath(source, prefix) }),
      status,
      staged: !untracked && status[0] !== " ",
      unstaged: !untracked && status[1] !== " ",
      untracked,
    });
  }
  return files;
}
