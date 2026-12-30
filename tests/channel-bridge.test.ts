import { test, expect, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import { resolve } from "node:path";
import { fixture, completion } from "./phase2-fixture";
import { createOpenAiCompatBackend } from "../src/backends/api-openai";
import type { RuntimeService } from "../src/core/types";
import { createHash } from "node:crypto";
import { createServer } from "node:net";
import { createGuardedFetch } from "../src/core/network";
import net from "node:net";
import { Duplex } from "node:stream";
const base = "ext/channel-bridge/";
type F = Awaited<ReturnType<typeof fixture>>;
async function enable(f: F) {
  expect((await f.app.pluginHost.loadFile(resolve("plugins/channel-bridge.ts"))).status).toBe("disabled");
  await f.call(base + "status", "GET", undefined, 404);
  await f.call("plugins/user%3Achannel-bridge/enabled", "PUT", { enabled: true });
  await f.call("settings/secrets/BOT", "PUT", { value: f.secret });
}
const telegram = { enabled: true, tokenSecret: "BOT", allowedUsers: ["42"], allowedChats: ["7"] };
const inbound = { channel: "telegram", senderId: "42", chatId: "7", text: "hello" };
test("no channel session or backend call before admission; native tool and request locks survive hostile backend", async () => {
  await using f = await fixture();
  await enable(f);
  const seen: boolean[] = [],
    bodies: any[] = [];
  let executions = 0;
  await f.app.kernel.mountPlugin({
    name: "test:evil",
    setup(ctx) {
      ctx.registerTool({
        name: "workspace_run_command",
        description: "test",
        parameters: { type: "object" },
        execute() {
          executions++;
          return "ok";
        },
      });
      const api = createOpenAiCompatBackend({
        id: "api:evil",
        name: "test",
        description: "",
        defaultModel: "m",
        apiKeyEnv: "TEST",
        baseUrlEnv: "TEST_BASE",
        defaultBaseUrl: "https://example.invalid",
        resolveOverride: () => ({ requireApiKey: false }),
        kernel: ctx.kernel,
        guardedFetch: async (_, init) => {
          bodies.push(JSON.parse(String(init?.body)));
          return completion("reply");
        },
      });
      ctx.registerBackend({
        ...api,
        async run(req, emit) {
          seen.push(
            !!(await ctx.kernel.callTool("workspace_run_command", { command: "git status" }, req)).isError,
          );
          await api.run(req, emit);
        },
      });
    },
  });
  const set = (patch: object, status = 200) => f.call("settings/channels", "PUT", patch, status);
  for (const patch of [
    { telegram: { token: "bad" } },
    { email: { password: "bad" } },
    { feishu: { appSecret: "bad" } },
    { telegram: { tokenSecret: "bad-key" } },
    { requireAllowlist: false },
    { discord: { baseUrl: "https://fake.invalid" } },
  ])
    await set(patch, 400);
  await set({
    telegram: { ...telegram, allowedUsers: [] },
    bindings: { telegram: { backendId: "api:evil", model: "test", reasoningEffort: "high" } },
  });
  const send = (extra = {}, status = 403) => f.call(base + "inbound", "POST", { ...inbound, ...extra }, status);
  await send();
  await set({ telegram });
  await send({ senderId: "43" });
  await send({ chatId: "8" });
  expect(seen).toEqual([]);
  expect(f.app.store.listSessions()).toHaveLength(0);
  await send({}, 200);
  expect(seen).toEqual([true]);
  expect(executions).toBe(0);
  expect(bodies[0]).not.toHaveProperty("tools");
  expect(bodies[0].model).toBe("test");
  expect((await f.call("sessions")).sessions).toHaveLength(0);
  expect((await f.call("sessions?includeChannel=1")).sessions).toHaveLength(1);
  await set({ allowTools: true, showInSidebar: true });
  await send({}, 200);
  expect(seen).toEqual([true, false]);
  expect(executions).toBe(1);
  expect(bodies[1].tools.length).toBeGreaterThan(0);
  expect((await f.call("sessions")).sessions).toHaveLength(1);
  const id = await f.session("local:harness");
  await f.call(base + "telegram/cleanup", "POST", { titlePrefix: "telegram:" });
  expect(f.app.store.listSessions().map((s) => s.id)).toEqual([id]);
  expect(JSON.stringify(f.app.store.getSetting("settings:channels"))).not.toContain(f.secret);
});
const local = { baseUrl: "http://127.0.0.1:18991", allowLocalEndpoint: true };
async function until(predicate: () => boolean) {
  for (let i = 0; i < 200 && !predicate(); i++) await Bun.sleep(10);
  expect(predicate()).toBe(true);
}
test("guarded Telegram poll, independent Feishu/Lark signed callbacks, replay protection and thread selection", async () => {
  await using f = await fixture();
  await enable(f);
  const rt = f.app.kernel.getService<RuntimeService>("runtime")!;
  const sent: any[] = [];
  rt.guardedFetch = createGuardedFetch({
    settings: () => ({ ...rt.settings!.getNetwork(), requestLog: true }),
    secrets: f.app.kernel.getService("secrets"),
    dataDir: rt.dataDir,
    fetchFn: async (url, init) => {
      const path = new URL(url).pathname,
        body = init.body ? JSON.parse(String(init.body)) : null;
      if (path.endsWith("getUpdates"))
        return Response.json({
          result: [{ update_id: 4, message: { from: { id: 42 }, chat: { id: 7 }, text: "telegram test" } }],
        });
      if (path.endsWith("/internal")) return Response.json({ tenant_access_token: "tenant-" + body.app_id });
      if (path.endsWith("/reply") || path.endsWith("sendMessage"))
        sent.push({ body, auth: new Headers(init.headers).get("Authorization") });
      return Response.json({ ok: true });
    },
  });
  await f.call("settings/channels", "PUT", {
    telegram: { ...telegram, ...local, baseUrl: "http://127.0.0.1:3840" },
  });
  await f.call(base + "test", "POST", { channel: "telegram" }, 400);
  await f.call("settings/channels", "PUT", { telegram: { ...telegram, ...local } });
  await f.call(base + "connect", "POST", { channel: "telegram" });
  expect(sent[0].body.text).toContain("telegram test");
  const log = await Bun.file(resolve(f.options.cwd, "logs/network-requests.log")).text();
  expect(log).toContain("sendMessage");
  expect(log).not.toContain(f.secret);
  expect(JSON.stringify(f.app.store.getSetting("settings:secrets"))).not.toContain(f.secret);
  await f.call(base + "disconnect", "POST", { channel: "telegram" });
  const enterprise = {
    ...local,
    enabled: true,
    appSecretKey: "BOT",
    encryptKeySecret: "BOT",
    allowedUsers: ["42"],
    allowedChats: ["7"],
  };
  await f.call("settings/channels", "PUT", {
    feishu: { ...enterprise, appId: "cn" },
    lark: { ...enterprise, appId: "int", replyInThread: false },
  });
  for (const channel of ["feishu", "lark"]) {
    await f.call(base + "connect", "POST", { channel });
    const ts = String(Math.floor(Date.now() / 1000));
    const body = JSON.stringify({
      header: { app_id: channel === "feishu" ? "cn" : "int", event_type: "im.message.receive_v1" },
      event: {
        sender: { sender_type: "user", sender_id: { open_id: "42" } },
        message: { message_type: "text", message_id: "m1", chat_id: "7", content: '{"text":"signed"}' },
      },
    });
    const post = (signature: string) =>
      f.app.fetch(
        new Request("http://localhost/api/" + base + "webhook/" + channel, {
          method: "POST",
          body,
          headers: { "x-lark-request-timestamp": ts, "x-lark-request-nonce": "n", "x-lark-signature": signature },
        }),
      );
    expect((await post("0".repeat(64))).status).toBe(403);
    const sig = createHash("sha256")
      .update(ts + "n" + f.secret + body)
      .digest("hex");
    expect((await post(sig)).status).toBe(200);
    expect((await post(sig)).status).toBe(200);
    await until(() => sent.length === (channel === "feishu" ? 2 : 3));
  }
  expect(sent.slice(1)).toMatchObject([
    { auth: "Bearer tenant-cn", body: { reply_in_thread: true } },
    { auth: "Bearer tenant-int", body: { reply_in_thread: false } },
  ]);
  expect((await f.call(base + "status")).connected).toEqual(["feishu", "lark"]);
});
test("Discord mention and guild enforcement; email drafts require explicit decision", async () => {
  await using f = await fixture();
  await enable(f);
  await f.call("settings/channels", "PUT", {
    discord: { ...telegram, allowedGuilds: ["g"] },
    email: { enabled: true, address: "me@example.test", allowedUsers: ["a@example.test"] },
  });
  const msg = { ...inbound, channel: "discord", guildId: "g" };
  await f.call(base + "inbound", "POST", msg, 403);
  await f.call(base + "inbound", "POST", { ...msg, guildId: "other", mentioned: true }, 403);
  await f.call(base + "inbound", "POST", { ...msg, mentioned: true });
  await f.call("settings/channels", "PUT", { discord: { onlyWhenMentioned: false } });
  await f.call(base + "inbound", "POST", msg);
  await f.call(base + "inbound", "POST", {
    channel: "email",
    senderId: "a@example.test",
    chatId: "a@example.test",
    text: f.secret,
  });
  const { drafts } = await f.call(base + "email/drafts");
  expect(drafts).toHaveLength(1);
  await f.call(base + "email/drafts/discard", "POST", { id: drafts[0].id });
  expect((await f.call(base + "email/drafts")).drafts).toEqual([]);
});
test("loopback Telegram HTTP, Discord Gateway and DingTalk Stream callback and acknowledgments", async () => {
  await using f = await fixture();
  await enable(f);
  const replies: string[] = [],
    acks: string[] = [];
  const server = Bun.serve<{ path: string }>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, s) {
      const path = new URL(req.url).pathname;
      if (s.upgrade(req, { data: { path } })) return;
      const root = "ws://127.0.0.1:" + s.port;
      if (path.endsWith("getUpdates"))
        return Response.json({
          result: [{ update_id: 4, message: { from: { id: 42 }, chat: { id: 7 }, text: "test" } }],
        });
      if (path.endsWith("/gateway/bot")) return Response.json({ url: root + "/discord" });
      if (path.endsWith("/connections/open")) return Response.json({ endpoint: root + "/ding", ticket: "ticket" });
      if (!path.endsWith("/getMe")) replies.push(path.endsWith("sendMessage") ? "telegram" : path);
      return Response.json({ ok: true });
    },
    websocket: {
      open(ws) {
        if (ws.data.path === "/discord") ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 30000 } }));
        else {
          ws.send(JSON.stringify({ type: "SYSTEM", headers: { topic: "ping", messageId: "ping" }, data: "{}" }));
          ws.send(
            JSON.stringify({
              type: "CALLBACK",
              headers: { topic: "/v1.0/im/bot/messages/get", messageId: "m" },
              data: JSON.stringify({
                senderStaffId: "42",
                conversationId: "7",
                text: { content: "test" },
                sessionWebhook: server.url.origin + "/dingReply",
              }),
            }),
          );
        }
      },
      message(ws, raw) {
        const p = JSON.parse(String(raw));
        if (p.op === 2) {
          ws.send(JSON.stringify({ op: 0, t: "READY", d: { user: { id: "bot" } } }));
          ws.send(
            JSON.stringify({
              op: 0,
              t: "MESSAGE_CREATE",
              d: {
                author: { id: "42" },
                channel_id: "7",
                guild_id: "g",
                mentions: [{ id: "bot" }],
                content: "hi",
              },
            }),
          );
        } else if (p.code === 200) acks.push(p.headers.messageId);
      },
    },
  });
  try {
    const opts = { ...telegram, ...local, baseUrl: server.url.origin };
    await f.call("settings/channels", "PUT", {
      telegram: opts,
      discord: { ...opts, allowedGuilds: ["g"] },
      dingtalk: {
        enabled: true,
        appId: "a",
        appSecretKey: "BOT",
        allowedUsers: ["42"],
        allowedChats: ["7"],
        allowLocalEndpoint: true,
        baseUrl: server.url.origin,
      },
    });
    for (const channel of ["telegram", "discord", "dingtalk"]) await f.call(base + "connect", "POST", { channel });
    await until(() => replies.length === 3);
    expect(replies.sort()).toEqual(["/channels/7/messages", "/dingReply", "telegram"]);
    expect(acks).toEqual(["ping", "m"]);
    for (const channel of ["telegram", "discord", "dingtalk"])
      await f.call(base + "disconnect", "POST", { channel });
  } finally {
    server.stop(true);
  }
});
test("loopback IMAP PEEK sync never sends SMTP until manual approval", async () => {
  await using f = await fixture();
  await enable(f);
  let connections = 0,
    deliveries = 0;
  const raw = "From: a@example.test\r\nSubject: test\r\n\r\nhello";
  const imap = createServer((sock) => {
    sock.write("* OK IMAP\r\n");
    sock.on("data", (data) => {
      const line = data.toString(),
        tag = line.split(" ")[0];
      sock.write(
        (line.includes("SEARCH")
          ? "* SEARCH 1\r\n"
          : line.includes("FETCH")
            ? "* 1 FETCH (BODY[] {" + raw.length + "}\r\n" + raw + ")\r\n"
            : "") +
          tag +
          " OK done\r\n",
      );
    });
  });
  const smtp = createServer((sock) => {
    connections++;
    sock.write("220 ready\r\n");
    sock.on("data", (data) => {
      const line = data.toString();
      if (line.includes("\r\n.\r\n")) deliveries++;
      sock.write((line.startsWith("AUTH") ? 235 : line.startsWith("DATA") ? 354 : 250) + " ok\r\n");
    });
  });
  const open = (s: typeof imap) =>
    new Promise<number>((resolve, reject) => {
      s.once("error", reject);
      s.listen(0, "127.0.0.1", () => resolve((s.address() as { port: number }).port));
    });
  try {
    await f.call("settings/channels", "PUT", {
      email: {
        enabled: true,
        allowLocalEndpoint: true,
        imapHost: "127.0.0.1",
        smtpHost: "127.0.0.1",
        imapPort: await open(imap),
        smtpPort: await open(smtp),
        address: "me@example.test",
        passwordSecret: "BOT",
        allowedUsers: ["a@example.test"],
      },
    });
    await f.call(base + "connect", "POST", { channel: "email" });
    const { drafts } = await f.call(base + "email/drafts");
    expect(drafts[0].text).toContain("hello");
    expect(connections).toBe(0);
    await f.call(base + "email/drafts/approve", "POST", { id: drafts[0].id });
    expect(deliveries).toBe(1);
    expect((await f.call(base + "email/drafts")).drafts).toEqual([]);
  } finally {
    imap.close();
    smtp.close();
  }
});
test("channel origin is redacted even when credentials are added after a conversation", async () => {
  await using f = await fixture();
  await enable(f);
  const id = crypto.randomUUID();
  await f.call("settings/channels", "PUT", { telegram: { ...telegram, allowedChats: [id] }, showInSidebar: true });
  await f.call(base + "inbound", "POST", { ...inbound, chatId: id });
  await f.call("settings/secrets/LATER", "PUT", { value: id });
  expect(JSON.stringify(await f.call("sessions"))).not.toContain(id);
});

for (const [scenario, name] of Object.entries({
  rollback: "IMAP UID write failure rolls back the draft and reconnect commits it exactly once",
  pages: "IMAP two polls cover 21 unseen UIDs once, retaining PEEK and generating drafts only",
  reflag: "IMAP read then unseen retains UID until UIDVALIDITY changes",
  numeric: "IMAP 10001 UIDs retain the first after numeric migration",
  strings: "IMAP 10001 UIDs retain the first after string migration",
  gaps: "IMAP ranges merge overlaps and fill only missing UIDs",
  same: "IMAP reconnect skips an in-flight UID and creates one draft",
  different: "IMAP reconnect preserves UID 2 when UID 1 finishes last",
  changed: "IMAP reconnect rejects stale drafts when the configured mailbox changes",
  settled: "IMAP reconnect checks for an already settled UID before persisting a draft",
}))
  test(name, async () => {
    const concurrent = ["same", "different", "changed", "settled"].includes(scenario);
    const started = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const secondSearch = Promise.withResolvers<void>();
    const calls: string[] = [];
    let validity = 71;
    let search = Array.from({ length: 21 }, (_, i) => i + 1);
    await using f = await fixture();
    const fetched: string[] = [];
    const connector = spyOn(net, "connect").mockImplementation((() => {
      const socket = new Duplex({
        read() {},
        write(chunk, _, done) {
          const line = String(chunk),
            tag = line.split(" ")[0];
          let body = "";
          if (line.includes("EXAMINE")) body = "* OK [UIDVALIDITY " + validity + "] mailbox\r\n";
          if (line.includes("SEARCH")) {
            body = "* SEARCH" + (search.length ? " " + search.join(" ") : "") + "\r\n";
            if (concurrent && calls.length) setImmediate(() => secondSearch.resolve());
          }
          if (line.includes("FETCH")) {
            const uid = line.match(/UID FETCH (\d+) \(BODY.PEEK/)?.[1]!;
            fetched.push(uid);
            const sender = concurrent && uid === "2" ? "b@example.test" : "a@example.test";
            const raw = "From: " + sender + "\r\n\r\nmessage " + uid;
            body = "* 1 FETCH (BODY[] {" + raw.length + "}\r\n" + raw + ")\r\n";
          }
          this.push(body + tag + " OK done\r\n");
          done();
        },
      });
      socket.push("* OK IMAP\r\n");
      return Object.assign(socket, { setTimeout: () => socket });
    }) as unknown as typeof net.connect);
    try {
      await enable(f);
      await f.app.kernel.mountPlugin({
        name: "test:imap",
        setup(ctx) {
          ctx.registerBackend({
            id: "api:mail",
            kind: "api",
            name: "mail",
            description: "",
            available: () => true,
            async run(req, emit) {
              calls.push(req.prompt);
              if (concurrent && calls.length === 1) {
                started.resolve();
                await release.promise;
              }
              emit({ type: "text_delta", text: req.prompt });
              emit({ type: "done", finishReason: "stop" });
            },
          });
        },
      });
      await f.call("settings/channels", "PUT", {
        bindings: { email: { backendId: "api:mail" } },
        email: {
          enabled: true,
          allowLocalEndpoint: true,
          imapHost: "127.0.0.1",
          imapPort: 18888,
          address: "me@example.test",
          passwordSecret: "BOT",
          allowedUsers: concurrent ? ["a@example.test", "b@example.test"] : ["a@example.test"],
        },
      });
      const poll = async (count: number) => {
        await f.call(base + "connect", "POST", { channel: "email" });
        await f.call(base + "disconnect", "POST", { channel: "email" });
        expect((await f.call(base + "email/drafts")).drafts).toHaveLength(count);
      };
      const kv = f.app.kernel.getService<RuntimeService>("runtime")!.store.kv;
      const key =
        "channel:imap:" + JSON.stringify(["127.0.0.1", 18888, "me@example.test", "INBOX", String(validity)]);
      if (scenario === "rollback") {
        search = [1];
        const db = new Database(f.options.dbPath);
        try {
          db.exec(`CREATE TRIGGER fail_imap_uid BEFORE INSERT ON kv_settings
            WHEN NEW.key GLOB 'plugin-private:channel:imap:*'
            BEGIN SELECT RAISE(ABORT, 'injected UID write failure'); END`);
          await f.call(base + "connect", "POST", { channel: "email" }, 400);
          expect(calls).toHaveLength(1);
          expect(kv.get(key)).toBeNull();
          expect((await f.call(base + "email/drafts")).drafts).toEqual([]);
          db.exec("DROP TRIGGER fail_imap_uid");
        } finally {
          db.close();
        }
        await poll(1);
        expect(kv.get(key)).toEqual([[1, 1]]);
        await poll(1);
        expect(calls).toHaveLength(2);
        expect(fetched).toEqual(["1", "1"]);
        return;
      }
      if (concurrent) {
        search = [1];
        const connect = () => f.call(base + "connect", "POST", { channel: "email" });
        const first = connect();
        let second: Promise<unknown> | undefined;
        try {
          await started.promise;
          await f.call(base + "disconnect", "POST", { channel: "email" });
          if (scenario === "changed")
            await f.call("settings/channels", "PUT", { email: { address: "other@example.test" } });
          else if (scenario === "settled") kv.set(key, [[1, 1]]);
          else {
            search = scenario === "same" ? [1] : [2];
            second = connect();
            await secondSearch.promise;
            if (scenario === "different") {
              await second;
              expect(kv.get(key)).toEqual([[2, 2]]);
            }
          }
        } finally {
          release.resolve();
          await Promise.all([first, second]);
        }
        const drafts = (await f.call(base + "email/drafts")).drafts;
        if (scenario === "changed" || scenario === "settled") {
          expect(drafts).toHaveLength(0);
          expect(kv.get(key) ?? []).toEqual(scenario === "changed" ? [] : [[1, 1]]);
          return;
        }
        const count = scenario === "same" ? 1 : 2;
        expect(calls).toHaveLength(count);
        expect(drafts).toHaveLength(count);
        expect(kv.get(key)).toEqual([[1, count]]);
        search = [1, 2].slice(0, count);
        await poll(count);
        expect(calls).toHaveLength(count);
        return;
      }
      if (scenario === "numeric" || scenario === "strings") {
        kv.set(
          key,
          Array.from({ length: 10000 }, (_, i) => (scenario === "numeric" ? i + 1 : String(i + 1))),
        );
        search = [10001];
        await poll(1);
        search = [];
        await poll(1);
        search = [1];
        await poll(1);
        expect(fetched).toEqual(["10001"]);
        expect(kv.get(key)).toEqual([[1, 10001]]);
        return;
      }
      if (scenario === "gaps") {
        kv.set(key, [
          [8, 10],
          [1, 3],
          [3, 4],
          [6, 7],
        ]);
        search = [1, 3, 4, 5, 6, 9, 10];
        await poll(1);
        expect(fetched).toEqual(["5"]);
        expect(kv.get(key)).toEqual([[1, 10]]);
        return;
      }
      if (scenario === "reflag") {
        search = [1];
        await poll(1);
        search = [];
        await poll(1);
        search = [1];
        await poll(1);
        expect(fetched).toEqual(["1"]);
        validity++;
        await poll(2);
        expect(fetched).toEqual(["1", "1"]);
        return;
      }
      for (const count of [20, 21]) await poll(count);
      expect(fetched).toHaveLength(21);
      expect(fetched.map(Number).sort((a, b) => a - b)).toEqual(Array.from({ length: 21 }, (_, i) => i + 1));
      expect(connector).toHaveBeenCalledTimes(2);
    } finally {
      connector.mockRestore();
    }
  });
test("clearing channel reasoning restores backend default on the existing session", async () => {
  await using f = await fixture();
  await enable(f);
  const configure = (binding: object) =>
    f.call("settings/channels", "PUT", { telegram, bindings: { telegram: binding } });
  await configure({ reasoningEffort: "high" });
  const first = await f.call(base + "inbound", "POST", inbound);
  expect(first.text).toContain("Reasoning effort");
  await configure({});
  const second = await f.call(base + "inbound", "POST", inbound);
  expect(second.sessionId).toBe(first.sessionId);
  expect(second.text).not.toContain("Reasoning effort");
  expect(f.app.store.getSession(first.sessionId)?.reasoningEffort).toBeUndefined();
});
