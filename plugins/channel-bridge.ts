import { createHash, createDecipheriv, timingSafeEqual } from "node:crypto";
import net from "node:net";
import { connect as tls } from "node:tls";
import type {
  ChannelRouterService,
  ChannelConfig,
  ChannelName,
  RuntimeService,
  SecretsService,
  VidecyPlugin,
} from "../src/core/types";

interface Inbound {
  channel: ChannelName;
  senderId: string;
  chatId: string;
  text: string;
  guildId?: string;
  mentioned?: boolean;
}
type Draft = { id: string; address: string; to: string; text: string };
const origins = {
  telegram: "https://api.telegram.org",
  discord: "https://discord.com/api/v10",
  feishu: "https://open.feishu.cn",
  lark: "https://open.larksuite.com",
  dingtalk: "https://api.dingtalk.com",
  email: "",
};
const topic = "/v1.0/im/bot/messages/get";
const mailbox = /^[\w.+-]+@[\w.-]+$/;
const hash = (s: string) => createHash("sha256").update(s).digest();
function admitted(c: ChannelConfig, m: Inbound) {
  if (
    typeof m.senderId !== "string" ||
    typeof m.chatId !== "string" ||
    !c.enabled ||
    !m.senderId ||
    !c.allowedUsers.includes(m.senderId) ||
    !m.chatId
  )
    return false;
  if (m.channel === "email") return mailbox.test(m.senderId) && m.chatId === m.senderId;
  if (!c.allowedChats.includes(m.chatId)) return false;
  if (
    m.channel === "discord" &&
    (!m.guildId || !c.allowedGuilds?.includes(m.guildId) || (c.onlyWhenMentioned && m.mentioned !== true))
  )
    return false;
  return true;
}

type UidRange = [number, number];
type SavedUid = UidRange | number | string;

// Sorted inclusive intervals. Never expand a large mailbox range into individual UIDs.
class SeenUids {
  readonly ranges: UidRange[] = [];

  constructor(saved: SavedUid[]) {
    for (const item of saved) {
      if (Array.isArray(item)) this.add(item[0], item[1]);
      else this.add(Number(item));
    }
  }

  private firstEndingAtOrAfter(uid: number) {
    let lo = 0,
      hi = this.ranges.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (this.ranges[mid][1] < uid) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  has(uid: number) {
    const range = this.ranges[this.firstEndingAtOrAfter(uid)];
    return range !== undefined && range[0] <= uid;
  }

  add(start: number, end = start) {
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start || end > 0xffffffff)
      throw Error("IMAP UID 区间无效");
    const first = this.firstEndingAtOrAfter(start - 1);
    let next = first;
    while (next < this.ranges.length && this.ranges[next][0] <= end + 1) {
      const range = this.ranges[next++];
      start = Math.min(start, range[0]);
      end = Math.max(end, range[1]);
    }
    this.ranges.splice(first, next - first, [start, end]);
  }
}

// Implicit TLS for real mail servers. Plain TCP is restricted to explicitly enabled loopback fixtures.
async function mail(rt: RuntimeService, c: ChannelConfig, password: string, signal: AbortSignal, draft?: Draft) {
  const host = draft ? c.smtpHost : c.imapHost,
    port = draft ? c.smtpPort : c.imapPort;
  if (!host || !port || !c.address || !mailbox.test(c.address) || /[\r\n\0]/.test(password))
    throw Error("邮箱配置无效");
  const target = await rt.validateOutboundEndpointUrl("http://" + host + ":" + port, {
    ownPort: rt.ownPort,
    allowLocalEndpoint: c.allowLocalEndpoint,
  });
  if (!target.ok) throw Error("邮箱地址被拒绝");
  const options = { host: target.resolvedIps[0], port };
  signal.throwIfAborted();
  const socket = options.host === "127.0.0.1" ? net.connect(options) : tls({ ...options, servername: host });
  const stop = () => socket.destroy(Error("邮件连接已取消"));
  signal.addEventListener("abort", stop, { once: true });
  socket.setTimeout(15000, stop);
  const stream = socket[Symbol.asyncIterator]();
  let pending = "";
  async function read(until: RegExp) {
    for (;;) {
      const match = until.exec(pending);
      if (match) {
        const end = match.index + match[0].length;
        const result = pending.slice(0, end);
        pending = pending.slice(end);
        return result;
      }
      const part = await stream.next();
      if (part.done || pending.length > 2_000_000) throw Error("邮件响应无效");
      pending += part.value.toString("latin1");
    }
  }
  try {
    if (draft) {
      const smtp = async (code: number, command?: string) => {
        if (command) socket.write(command + "\r\n");
        const reply = await read(/^\d{3} [^\r\n]*\r\n/m);
        if (
          !reply
            .trim()
            .split("\r\n")
            .at(-1)
            ?.startsWith(code + " ")
        )
          throw Error("SMTP 拒绝请求");
      };
      await smtp(220);
      await smtp(250, "EHLO localhost");
      await smtp(235, "AUTH PLAIN " + Buffer.from("\0" + c.address + "\0" + password).toString("base64"));
      await smtp(250, "MAIL FROM:<" + c.address + ">");
      await smtp(250, "RCPT TO:<" + draft.to + ">");
      await smtp(354, "DATA");
      const encoded = Buffer.from(draft.text)
        .toString("base64")
        .match(/.{1,76}/g)
        ?.join("\r\n");
      await smtp(
        250,
        [
          "From: " + c.address,
          "To: " + draft.to,
          "Subject: Re: Videcy",
          "MIME-Version: 1.0",
          "Content-Type: text/plain; charset=utf-8",
          "Content-Transfer-Encoding: base64",
          "",
          encoded,
          ".",
        ].join("\r\n"),
      );
      return;
    }
    if (!(await read(/\r\n/)).startsWith("* OK")) throw Error("IMAP 握手失败");
    let seq = 0;
    const imap = async (cmd: string) => {
      const tag = "A" + ++seq;
      socket.write(tag + " " + cmd + "\r\n");
      const reply = await read(new RegExp("^" + tag + " [^\\r\\n]*\\r\\n", "m"));
      if (
        !reply
          .trim()
          .split("\r\n")
          .at(-1)
          ?.startsWith(tag + " OK")
      )
        throw Error("IMAP 拒绝请求");
      return reply;
    };
    await imap("LOGIN " + JSON.stringify(c.address) + " " + JSON.stringify(password));
    const examined = await imap("EXAMINE INBOX");
    const validity = examined.match(/\[UIDVALIDITY\s+(\d+)\]/i)?.[1] ?? "unknown";
    // UNSEEN is mutable. A UID names a message for the lifetime of this mailbox generation.
    const key = "channel:imap:" + JSON.stringify([host.toLowerCase(), port, c.address, "INBOX", validity]);
    const seen = new SeenUids(rt.store.kv.get<SavedUid[]>(key) ?? []);
    const ids =
      (await imap("UID SEARCH UNSEEN"))
        .match(/^\* SEARCH ([\d ]+)/m)?.[1]
        .trim()
        .split(/ +/)
        .map(Number) ?? [];
    const messages = [];
    const skipped: number[] = [];
    for (const uid of ids.filter((id) => !seen.has(id)).slice(0, 20)) {
      if (!Number.isInteger(uid) || uid < 1 || uid > 0xffffffff) throw Error("IMAP UID 无效");
      const response = await imap("UID FETCH " + uid + " (BODY.PEEK[]<0.65536>)");
      const literal = response.match(/\{(\d+)\}\r\n([\s\S]+)/);
      if (!literal) {
        skipped.push(uid);
        continue;
      }
      const raw = Buffer.from(literal[2].slice(0, Number(literal[1])), "latin1").toString();
      const [headers, ...body] = raw.split("\r\n\r\n");
      const from = headers.match(/^From:\s*([^\r\n]+)/im)?.[1]?.trim() ?? "";
      const sender = from.match(/<([^<>]+)>$/)?.[1] ?? from;
      if (!mailbox.test(sender) || /^Content-Type:\s*(?!\s*text\/plain)\S/im.test(headers)) {
        skipped.push(uid);
        continue;
      }
      const content = body.join("\r\n\r\n");
      messages.push({
        uid,
        sender,
        text: /^Content-Transfer-Encoding:\s*base64/im.test(headers)
          ? Buffer.from(content, "base64").toString()
          : content,
      });
    }
    return { key, skipped, messages };
  } finally {
    signal.removeEventListener("abort", stop);
    socket.destroy();
  }
}

export default {
  name: "user:channel-bridge",
  defaultDisabled: true,
  description: "官方渠道桥与邮件草稿审批",
  setup(ctx) {
    const rt = ctx.getService<RuntimeService>("runtime")!,
      secrets = ctx.getService<SecretsService>("secrets")!;
    const settings = () => rt.settings!.getChannels();
    const ready = () => secrets.isReady?.() !== false;
    const kv = rt.store.kv;
    const replies = new Map<string, Promise<string>>();
    const drafts = () => kv.get<Draft[]>("channel:drafts") ?? [];
    const sending = new Set<string>();
    const inFlightEmailUids = new Set<string>();
    const readUids = (key: string) => new SeenUids(kv.get<SavedUid[]>(key) ?? []);
    const active = new Map<ChannelName, AbortController>();
    const failures = new Set<ChannelName>();
    const lifetime = new AbortController();
    function secret(key?: string) {
      if (!ready() || !key || !secrets.has(key)) throw Error("缺少渠道密钥");
      const value = secrets.resolveEnv([key])[key];
      if (!value) throw Error("缺少渠道密钥");
      return value;
    }
    function stop(k: ChannelName) {
      active.get(k)?.abort();
      active.delete(k);
      failures.delete(k);
    }
    ctx.effect(() => () => {
      lifetime.abort();
      for (const k of active.keys()) stop(k);
    });
    let previous = settings();
    ctx.on("settings:updated", ({ namespaces }) => {
      if (namespaces.includes("secrets")) for (const k of active.keys()) stop(k);
      if (!namespaces.includes("channels") && !namespaces.includes("all")) return;
      const next = settings();
      const router = ctx.kernel.getService<ChannelRouterService>("personal-agent-router");
      for (const k of Object.keys(origins) as ChannelName[]) {
        if (
          previous.allowTools === next.allowTools &&
          JSON.stringify(previous[k]) === JSON.stringify(next[k]) &&
          JSON.stringify(previous.bindings[k]) === JSON.stringify(next.bindings[k])
        )
          continue;
        stop(k);
        router?.revokeRoutes(k);
      }
      previous = next;
    });
    function api(k: ChannelName, c: ChannelConfig, signal: AbortSignal) {
      const origin = c.baseUrl || origins[k];
      return async (path: string, body?: unknown, auth?: string) => {
        const url = path.startsWith("/") ? origin + path : path;
        const target = await rt.validateOutboundEndpointUrl(url, {
          ownPort: rt.ownPort,
          allowLocalEndpoint: c.allowLocalEndpoint,
        });
        if (!target.ok || !ready()) throw Error("拒绝渠道出站");
        if (
          !path.startsWith("/") &&
          (c.baseUrl
            ? target.url.origin !== origin
            : target.url.protocol !== "https:" || target.url.host !== "oapi.dingtalk.com")
        )
          throw Error("无效回调地址");
        const headers: Record<string, string> = { "Content-Type": "application/json" };
        if (auth) headers.Authorization = auth;
        const response = await rt.guardedFetch(
          target.url,
          { method: body === undefined ? "GET" : "POST", headers, body: JSON.stringify(body), signal },
          { ip: target.resolvedIps[0], providerHeaders: headers },
        );
        if (!response.ok) throw Error("渠道 HTTP " + response.status);
        const data = (await response.json()) as any;
        if (data.ok === false || data.errcode || (data.code && data.code !== 0)) throw Error("渠道请求失败");
        return data;
      };
    }
    ctx.provideService("channel-bridge", { routeTest: (m: Inbound) => inbound(m, true) });
    async function inbound(m: Inbound, routeOnly = false) {
      const s = settings(),
        k = m.channel,
        c = s[k];
      if (
        !ready() ||
        !Object.hasOwn(origins, k) ||
        !admitted(c, m) ||
        typeof m.text !== "string" ||
        !m.text.trim() ||
        m.text.length > 64000
      )
        return null;
      const router = ctx.kernel.getService<ChannelRouterService>("personal-agent-router");
      const route = router?.matches(k, m.chatId);
      if (routeOnly && !route) return null;
      const b = s.bindings[k],
        backendId = b?.backendId || rt.settings!.getGeneral().defaultBackendId;
      const cwd = b?.projectId ? rt.store.listProjects().find((p) => p.id === b.projectId)?.path : rt.cwd;
      if (!cwd || !ctx.kernel.getBackend(backendId)) throw Error("无效项目或后端");
      const source = k + ":" + [m.chatId, m.senderId].map(encodeURIComponent).join(":");
      const person =
        ctx.kernel.listPlugins().some((p) => p.name === "user:people-notes" && p.status === "loaded") &&
        rt.store.people.resolveIdentity(k, m.senderId);
      const session =
        rt.store
          .listChannelSessions(source)
          .find((row) => row.channelSource === source && !row.archivedAt && row.cwd === cwd) ??
        rt.createSession!({
          backendId,
          model: b?.model || undefined,
          cwd,
          channelSource: source,
          isolated: true,
          title: rt.redact(k + ":" + (person ? person.name : m.chatId)),
          reasoningEffort: b?.reasoningEffort,
        });
      const input = {
        sessionId: session.id,
        backendId,
        model: b?.model || undefined,
        reasoningEffort: b?.reasoningEffort,
        allowTools: s.allowTools,
        prompt: "[" + k + "] " + rt.redact(m.text),
      };
      if (route && router) {
        router.routeInbound(k, m.chatId, input);
        return { sessionId: session.id, text: "", routed: true };
      }
      // Gateway events can overlap. Queue replies only within their originating conversation.
      const prior = replies.get(source);
      const submit = () => {
        if (lifetime.signal.aborted || !ready() || !admitted(settings()[k], m)) throw Error("渠道授权已撤销");
        return rt.runReply(input);
      };
      const pending = prior ? prior.then(submit, submit) : submit();
      replies.set(source, pending);
      let text: string;
      try {
        text = rt.redact(await pending);
      } finally {
        if (replies.get(source) === pending) replies.delete(source);
      }
      if (lifetime.signal.aborted || !ready() || !admitted(settings()[k], m)) return null;
      return { sessionId: session.id, text };
    }
    async function receiveEmail(m: Inbound, imap?: { key: string; uid: number }) {
      const c = settings().email;
      const result = await inbound(m);
      // A reconnect can finish another UID while the model is running. Re-read before
      // committing the draft and its UID together without another await.
      if (lifetime.signal.aborted || !ready() || JSON.stringify(settings().email) !== JSON.stringify(c))
        return null;
      const seen = imap && readUids(imap.key);
      if (imap && seen?.has(imap.uid)) return null;
      const entries: Record<string, unknown> = {};
      if (result?.text)
        entries["channel:drafts"] = [
          ...drafts(),
          { id: crypto.randomUUID(), address: c.address, to: m.senderId, text: result.text },
        ];
      if (imap && seen) {
        seen.add(imap.uid);
        entries[imap.key] = seen.ranges;
      }
      if (result?.text || imap) kv.setMany(entries);
      return result;
    }
    async function enterprise(k: "lark" | "feishu", c: ChannelConfig, signal: AbortSignal) {
      const call = api(k, c, signal);
      const data = await call("/open-apis/auth/v3/tenant_access_token/internal", {
        app_id: c.appId,
        app_secret: secret(c.appSecretKey),
      });
      if (!data.tenant_access_token) throw Error("授权失败");
      return "Bearer " + data.tenant_access_token;
    }
    async function webhook(k: "lark" | "feishu", req: Request) {
      const c = settings()[k],
        signal = active.get(k)?.signal;
      const denied = () => Response.json({ error: "拒绝回调" }, { status: 403 });
      if (!c.enabled || !signal || !ready()) return denied();
      const raw = await req.text(),
        ts = req.headers.get("x-lark-request-timestamp"),
        nonce = req.headers.get("x-lark-request-nonce"),
        sig = req.headers.get("x-lark-signature");
      const key = secret(c.encryptKeySecret);
      if (
        !ts ||
        !/^\d+$/.test(ts) ||
        Math.abs(Date.now() / 1000 - Number(ts)) > 300 ||
        !nonce ||
        !sig ||
        !/^\w{64}$/.test(sig) ||
        !timingSafeEqual(Buffer.from(hash(ts + nonce + key + raw).toString("hex")), Buffer.from(sig))
      )
        return denied();
      let body = JSON.parse(raw);
      if (body.encrypt) {
        const bytes = Buffer.from(body.encrypt, "base64");
        const decipher = createDecipheriv("aes-256-cbc", hash(key), bytes.subarray(0, 16));
        body = JSON.parse(Buffer.concat([decipher.update(bytes.subarray(16)), decipher.final()]).toString());
      }
      if (body.type === "url_verification") return Response.json({ challenge: body.challenge });
      if (body.header?.app_id !== c.appId || body.header?.event_type !== "im.message.receive_v1") return denied();
      const msg = body.event.message;
      if (msg.message_type !== "text" || body.event.sender.sender_type !== "user") return denied();
      const m: Inbound = {
        channel: k,
        chatId: msg.chat_id,
        senderId: body.event.sender.sender_id.open_id,
        text: JSON.parse(msg.content).text,
      };
      if (!admitted(c, m)) return denied();
      const seenKey = "channel:" + k + ":events",
        seen = kv.get<string[]>(seenKey) ?? [];
      if (!seen.includes(msg.message_id)) {
        kv.set(seenKey, [...seen.slice(-499), msg.message_id]);
        void inbound(m)
          .then(async (r) => {
            if (!r?.text || signal.aborted) return;
            const auth = await enterprise(k, c, signal);
            await api(k, c, signal)(
              "/open-apis/im/v1/messages/" + encodeURIComponent(msg.message_id) + "/reply",
              { msg_type: "text", content: JSON.stringify({ text: r.text }), reply_in_thread: c.replyInThread },
              auth,
            );
          })
          .catch(() => {
            if (!signal.aborted) failures.add(k);
          });
      }
      return Response.json({ ok: true });
    }
    async function sync(k: "telegram" | "email", c: ChannelConfig, signal: AbortSignal) {
      if (!ready()) return;
      if (k === "email") {
        const batch = await mail(rt, c, secret(c.passwordSecret), signal);
        signal.throwIfAborted();
        if (!batch) throw Error("IMAP 未返回邮件批次");
        const { key, skipped, messages } = batch;
        if (skipped.length) {
          const seen = readUids(key);
          for (const uid of skipped) if (!inFlightEmailUids.has(key + ":" + uid)) seen.add(uid);
          kv.set(key, seen.ranges);
        }
        for (const { uid, sender, text } of messages) {
          signal.throwIfAborted();
          const id = key + ":" + uid;
          if (inFlightEmailUids.has(id) || readUids(key).has(uid)) continue;
          inFlightEmailUids.add(id);
          try {
            await receiveEmail({ channel: k, chatId: sender, senderId: sender, text }, { key, uid });
          } finally {
            inFlightEmailUids.delete(id);
          }
        }
      } else {
        const key = "channel:" + k + ":" + (c.address || c.tokenSecret);
        const apiPath = "/bot" + secret(c.tokenSecret) + "/",
          call = api(k, c, signal);
        const data = await call(apiPath + "getUpdates", {
          offset: kv.get<number>(key) ?? 0,
          timeout: 0,
          allowed_updates: ["message"],
        });
        for (const row of data.result) {
          signal.throwIfAborted();
          const m = row.message;
          if (m?.text && m.from && !m.from.is_bot) {
            const r = await inbound({
              channel: k,
              senderId: String(m.from.id),
              chatId: String(m.chat.id),
              text: m.text,
            });
            if (r?.text) await call(apiPath + "sendMessage", { chat_id: m.chat.id, text: r.text.slice(0, 4096) });
          }
          kv.set(key, row.update_id + 1);
        }
      }
    }
    async function gateway(k: "discord" | "dingtalk", c: ChannelConfig, signal: AbortSignal, listen: boolean) {
      const call = api(k, c, signal),
        discord = k === "discord",
        token = discord ? secret(c.tokenSecret) : "";
      const data = discord
        ? await call("/gateway/bot", undefined, "Bot " + token)
        : await call("/v1.0/gateway/connections/open", {
            clientId: c.appId,
            clientSecret: secret(c.appSecretKey),
            subscriptions: [{ type: "CALLBACK", topic }],
            ua: "Videcy/1.0",
            localIp: "127.0.0.1",
          });
      const url = new URL(discord ? data.url : data.endpoint);
      const local = !!c.baseUrl && c.allowLocalEndpoint;
      if (
        local
          ? url.protocol !== "ws:" || url.host !== new URL(c.baseUrl!).host
          : url.protocol !== "wss:" ||
            (discord ? url.host !== "gateway.discord.gg" : !url.host.endsWith(".dingtalk.com"))
      )
        throw Error("非官方网关");
      const checked = await rt.validateOutboundEndpointUrl(url.href.replace(/^ws/, "http"), {
        ownPort: rt.ownPort,
        allowLocalEndpoint: local,
      });
      if (!checked.ok) throw Error("网关被拒绝");
      if (!listen) return;
      if (discord) {
        url.searchParams.set("v", "10");
        url.searchParams.set("encoding", "json");
      } else url.searchParams.set("ticket", data.ticket);
      signal.throwIfAborted();
      if (!ready()) throw Error("密钥已锁定");
      const socket = new WebSocket(url.href);
      const send = (v: unknown) => socket.send(JSON.stringify(v));
      let seq: number | null = null,
        bot = "",
        heartbeat: ReturnType<typeof setInterval> | undefined;
      const close = () => {
        clearInterval(heartbeat);
        socket.close();
      };
      signal.addEventListener("abort", close, { once: true });
      socket.onclose = () => {
        clearInterval(heartbeat);
        if (!signal.aborted) {
          stop(k);
          failures.add(k);
        }
      };
      socket.onerror = () => {
        if (!signal.aborted) failures.add(k);
      };
      async function receive(e: MessageEvent) {
        if (!ready() || signal.aborted) {
          close();
          return;
        }
        const p = JSON.parse(String(e.data));
        if (discord) {
          seq = p.s ?? seq;
          if (p.op === 10) {
            clearInterval(heartbeat);
            heartbeat = setInterval(
              () => (ready() ? send({ op: 1, d: seq }) : close()),
              Math.max(1000, p.d.heartbeat_interval),
            );
            send({
              op: 2,
              d: {
                token,
                intents: 513 | (c.onlyWhenMentioned ? 0 : 32768),
                properties: { os: process.platform, browser: "videcy", device: "videcy" },
              },
            });
          } else if (p.op === 1) send({ op: 1, d: seq });
          else if (p.op === 7 || p.op === 9) close();
          else if (p.t === "READY") bot = p.d.user.id;
          else if (p.t === "MESSAGE_CREATE" && !p.d.author.bot) {
            const d = p.d;
            const r = await inbound({
              channel: k,
              senderId: d.author.id,
              chatId: d.channel_id,
              guildId: d.guild_id,
              text: d.content,
              mentioned: !!bot && d.mentions?.some((u: { id: string }) => u.id === bot),
            });
            if (r?.text)
              await call(
                "/channels/" + encodeURIComponent(d.channel_id) + "/messages",
                { content: r.text.slice(0, 2000), allowed_mentions: { parse: [] } },
                "Bot " + token,
              );
          }
        } else {
          if (p.type === "SYSTEM" && p.headers.topic === "disconnect") {
            close();
            return;
          }
          send({
            code: 200,
            headers: { messageId: p.headers.messageId, contentType: "application/json" },
            message: "OK",
            data: p.type === "SYSTEM" ? p.data : "{}",
          });
          if (p.type !== "CALLBACK" || p.headers.topic !== topic) return;
          const d = JSON.parse(p.data);
          const r = await inbound({
            channel: k,
            senderId: d.senderStaffId || d.senderId,
            chatId: d.conversationId,
            text: d.text?.content,
          });
          if (r?.text && typeof d.sessionWebhook === "string" && /^https?:\/\//.test(d.sessionWebhook))
            await call(d.sessionWebhook, { msgtype: "text", text: { content: r.text } });
        }
      }
      socket.onmessage = (e) => {
        void receive(e).catch(() => {
          if (!signal.aborted) failures.add(k);
        });
      };
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          close();
          reject(Error("连接超时"));
        }, 10000);
        socket.onopen = () => {
          clearTimeout(timer);
          resolve();
        };
        socket.addEventListener(
          "close",
          () => {
            clearTimeout(timer);
            reject(Error("连接已关闭"));
          },
          { once: true },
        );
      });
    }
    async function start(k: ChannelName, listen: boolean) {
      const c = settings()[k];
      if (!c.enabled || !ready()) throw Error("渠道未启用");
      if (listen) stop(k);
      const controller = new AbortController(),
        signal = AbortSignal.any([controller.signal, lifetime.signal]);
      if (listen) active.set(k, controller);
      try {
        if (k === "discord" || k === "dingtalk") await gateway(k, c, signal, listen);
        else if (k === "feishu" || k === "lark") await enterprise(k, c, signal);
        else {
          if (k === "telegram") await api(k, c, signal)("/bot" + secret(c.tokenSecret) + "/getMe");
          if (!listen && k === "email") await mail(rt, c, secret(c.passwordSecret), signal);
          if (listen) {
            await sync(k, c, signal);
            const poll = async () => {
              if (signal.aborted) return;
              try {
                await sync(k, c, signal);
                failures.delete(k);
              } catch {
                if (!signal.aborted) failures.add(k);
              }
              if (!signal.aborted) schedule();
            };
            let timer: ReturnType<typeof setTimeout>;
            signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
            function schedule() {
              timer = setTimeout(poll, k === "email" ? 60000 : 5000);
            }
            if (!signal.aborted) schedule();
          }
        }
      } catch (error) {
        if (active.get(k) === controller) stop(k);
        throw error;
      }
    }
    ctx.registerRoute({
      method: "GET",
      path: "/status",
      handler: () =>
        Response.json(
          rt.redactData({
            connected: [...active.keys()],
            errors: [...failures],
            projects: rt.store.listProjects().map(({ id, name }) => ({ id, name })),
          }),
        ),
    });
    ctx.registerRoute({
      method: "GET",
      path: "/email/drafts",
      handler: () => Response.json(rt.redactData({ drafts: drafts() })),
    });
    for (const path of [
      "/test",
      "/detect",
      "/connect",
      "/disconnect",
      "/inbound",
      "/webhook/feishu",
      "/webhook/lark",
      "/telegram/cleanup",
      "/email/drafts/approve",
      "/email/drafts/discard",
    ])
      ctx.registerRoute({
        method: "POST",
        path,
        async handler({ req }) {
          try {
            if (path.startsWith("/webhook/")) return await webhook(path.endsWith("lark") ? "lark" : "feishu", req);
            const body = (await req.json()) as any;
            if (path === "/telegram/cleanup") {
              const { idleDays, titlePrefix } = body;
              if (
                (idleDays !== undefined && (!Number.isInteger(idleDays) || idleDays < 0)) ||
                (titlePrefix !== undefined && typeof titlePrefix !== "string") ||
                (!idleDays && !titlePrefix?.trim())
              )
                throw Error("缺少条件");
              const deleted = rt.store
                .listChannelSessions("telegram:")
                .filter(
                  (s) =>
                    (!idleDays || s.updatedAt < Date.now() - idleDays * 86400000) &&
                    (!titlePrefix || s.title.startsWith(titlePrefix)) &&
                    rt.store.deleteSession(s.id),
                );
              return Response.json({ deleted: deleted.length });
            }
            if (path.startsWith("/email/drafts/")) {
              const d = drafts().find((x) => x.id === body.id);
              if (!d || sending.has(d.id)) throw Error("无可用草稿");
              const c = settings().email;
              if (path.endsWith("approve")) {
                if (!c.enabled || d.address !== c.address || !mailbox.test(d.to) || !c.allowedUsers.includes(d.to))
                  throw Error("邮件配置已更改");
                sending.add(d.id);
                try {
                  await mail(rt, c, secret(c.passwordSecret), lifetime.signal, d);
                } finally {
                  sending.delete(d.id);
                }
              }
              kv.set(
                "channel:drafts",
                drafts().filter((x) => x.id !== d.id),
              );
            } else {
              const k = body.channel as ChannelName;
              if (!Object.hasOwn(origins, k)) throw Error("无效渠道");
              if (path === "/inbound") {
                const result = k === "email" ? await receiveEmail(body) : await inbound(body);
                return result
                  ? Response.json(result)
                  : Response.json({ error: "未通过渠道白名单" }, { status: 403 });
              }
              if (path === "/detect") {
                await start(k, false);
                const c = settings()[k];
                return Response.json({
                  ok: true,
                  protocol: {
                    telegram: "Bot API",
                    discord: "Gateway",
                    feishu: "Feishu Events",
                    lark: "Lark Events",
                    dingtalk: "Stream",
                    email: "IMAP",
                  }[k],
                  users: c.allowedUsers.length,
                  chats: c.allowedChats.length,
                });
              }
              if (path === "/disconnect") stop(k);
              else await start(k, path === "/connect");
            }
            return Response.json({ ok: true });
          } catch {
            return Response.json({ error: "渠道操作失败，请检查密钥、白名单及连接配置" }, { status: 400 });
          }
        },
      });
  },
} satisfies VidecyPlugin;
