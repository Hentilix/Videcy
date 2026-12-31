import { readFile } from "node:fs/promises";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { join, posix } from "node:path";
import { validateRemoteCwd } from "../src/core/context";
import { isWindows, terminateProcessTree } from "../src/core/process";
import type {
  RemoteHostInput,
  RemoteHostRecord,
  RemoteHostProbeResult,
  SshConfigEntry,
  RuntimeService,
  VidecyPlugin,
} from "../src/core/types";
export { validateRemoteCwd };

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
  return !!path && !/[\x00-\x1f\x7f\\]/.test(path) && !posix.isAbsolute(path) && !path.split("/").includes("..");
}
export function posixQuote(s: string) {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}
function rootExpr(path: string) {
  if (path === "~") return '"$HOME"';
  if (path.startsWith("~/")) return '"$HOME/"' + posixQuote(path.slice(2));
  return posixQuote(path.startsWith("/") ? path : "./" + path);
}
export function buildSshArgs(host: RemoteHostInput, script: string, connectTimeoutSec = 8) {
  if (!validateRemoteHostPayload(inputOf(host)) || !integer(connectTimeoutSec, 120))
    throw Error("无效的 SSH 参数");
  const args = [
    "-T",
    "-n",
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

const sanitize = (text: string) =>
  text
    .replace(/-----BEGIN [^\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^\n]*PRIVATE KEY-----|$)/gi, "[REDACTED]")
    .replace(/\b(password|passphrase|privateKey(?:Content)?)\s*[:=]\s*[^\n]*/gi, "$1=[REDACTED]");

type Options = { sshBin?: string; sshConfigPath?: string; connectTimeoutSec?: number; commandTimeoutMs?: number };
export function createRemoteHostsPlugin(opts: Options = {}): VidecyPlugin {
  return {
    name: "remote-hosts",
    description: "通过系统 SSH 探测远程主机并只读浏览文件与 Git 变更",
    configSchema: [
      { key: "connectTimeoutSec", type: "number", label: "连接超时（秒）", min: 1, max: 120, default: 8 },
      { key: "commandTimeoutMs", type: "number", label: "命令超时（毫秒）", min: 1, max: 120000, default: 15000 },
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
      const active = new Set<number>();
      const latestProbe = new Map<string, symbol>();
      let disposed = false;
      ctx.effect(() => () => {
        disposed = true;
        for (const pid of active) terminateProcessTree(pid, true);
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
      async function execute(
        host: RemoteHostRecord,
        script: string,
        maxBytes: number,
        timeoutMs = Number(timeout),
        allowTruncate = false,
      ) {
        if (disposed) throw new RequestError(503, "SSH 插件已卸载");
        const args = buildSshArgs(clean(inputOf(host)), script, Number(connect));
        let proc;
        try {
          proc = Bun.spawn([sshBin, ...args], {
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
        const pid = proc.pid;
        active.add(pid);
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
        try {
          const [code, out, err] = await Promise.all([
            proc.exited,
            read(proc.stdout, maxBytes, true),
            read(proc.stderr, 8192, false),
          ]);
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
        } finally {
          clearTimeout(timer);
          active.delete(pid);
        }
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
          const { out } = await execute(host, probeScript(host.defaultCwd), 8192, ms);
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
      async function workspace(route: string, q: URLSearchParams) {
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
        if (session && posix.normalize(cwd).replace(/\/$/, "") !== posix.normalize(bound).replace(/\/$/, ""))
          denied();
        const root = `unset CDPATH
REAL_ROOT=$(cd -P -- ${rootExpr(cwd)} && pwd -P) || exit 45
cd -P -- "$REAL_ROOT" || exit 45
`;
        function limit(key: string, def: number, min: number, max: number) {
          const raw = q.get(key);
          if (raw === null) return def;
          const n = Number(raw);
          if (!integer(n, max) || n < min) return invalid("无效的 " + key);
          return n;
        }
        if (route === "/tree") {
          const depth = limit("maxDepth", 4, 1, 8),
            count = limit("maxEntries", 300, 1, 1000);
          const skip = ignored.map((name) => "-name " + posixQuote(name)).join(" -o ");
          const cmd = `find . -mindepth 1 -maxdepth ${depth} -type d \\( ${skip} \\) -prune -o \\( -type d -o -type f \\) -printf '%y%s %P\\0'`;
          const { out, truncated } = await execute(
            host,
            root + cmd,
            Math.min(2_000_000, (count + 1) * 4096),
            undefined,
            true,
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
          const { out } = await execute(host, root + check + cmd, max + 32);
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
            content: isBinary ? "" : sanitize(bytes.toString()),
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
          undefined,
          true,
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
          undefined,
          true,
        );
        const changes = runtime.redactData({
          cwd,
          isGitRepo: true,
          branch: branch || null,
          files,
          diff: sanitize(new TextDecoder().decode(result.out, { stream: result.truncated })),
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
        ["GET", "/hosts"],
        ["POST", "/hosts"],
        ["PUT", "/hosts"],
        ["DELETE", "/hosts"],
        ["GET", "/ssh-config"],
        ["POST", "/import-ssh-config"],
        ["POST", "/probe"],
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
              if (["/tree", "/file", "/changes", "/branches"].includes(path))
                return await workspace(path, url.searchParams);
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
                Object.keys(body).some((key) => /^(password|passphrase|privateKey|privateKeyContent)$/i.test(key))
              )
                return invalid();
              if (method === "DELETE" && url.searchParams.has("id")) body.id = url.searchParams.get("id");
              return await manage(path, method, body);
            } catch (e) {
              if (e instanceof RequestError) return json({ error: e.message }, e.status);
              throw e;
            }
          },
        });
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
      path: entry.slice(3 + prefix.length),
      ...(status.includes("R") && { previousPath: source?.slice(prefix.length) }),
      status,
      staged: !untracked && status[0] !== " ",
      unstaged: !untracked && status[1] !== " ",
      untracked,
    });
  }
  return files;
}
