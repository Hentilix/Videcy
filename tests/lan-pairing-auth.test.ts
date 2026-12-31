import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { createVidecyApp, type VidecyAppOptions } from "../src/server/app";

const local = "127.0.0.1", remote = "100.64.0.9";
const paths = ["health", "settings", "sessions", "events"];
const origin = "http://100.64.0.2:3840";

async function fixture(bindHost = "0.0.0.0", lanAuth?: VidecyAppOptions["lanAuth"]) {
  const cwd = mkdtempSync("/tmp/videcy-lan-");
  const options = { cwd, dbPath: cwd + "/db", pluginsDir: cwd + "/plugins", staticDir: resolve("public"), lanAuth };
  let app = await createVidecyApp({ ...options, bindHost });
  const call = (path: string, ip?: Parameters<typeof app.fetch>[1], init?: RequestInit, base = origin) =>
    app.fetch(new Request(base + "/api/" + path, init), ip);
  const post = (path: string, ip: string, body = {}, headers = {}, base = origin) =>
    call(path, ip, { method: "POST", body: JSON.stringify(body), headers }, base);
  async function issue() {
    const res = await post("auth/pairing-code", local);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const data = await res.json();
    expect(data.code).toMatch(/^[A-F0-9]{8}(-[A-F0-9]{8}){3}$/);
    return data.code as string;
  }
  async function pair(code: string, headers = {}, base = origin) {
    const res = await post("auth/pair", remote, { code, deviceName: "iPad" }, headers, base);
    expect(res.status).toBe(200);
    const set = res.headers.get("set-cookie")!;
    const data = await res.json();
    expect(data.device.name).toBe("iPad");
    expect(data.device).not.toHaveProperty("tokenHash");
    return { set, cookie: set.split(";")[0], id: data.device.id as string };
  }
  async function events(cookie: string, ip = remote, signal?: AbortSignal) {
    const res = await call("events", ip, { headers: { cookie }, signal });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('"event":"connected"');
    return reader;
  }
  return {
    call, post, issue, pair, events, options,
    get app() { return app; },
    async restart() {
      await app.close();
      app = await createVidecyApp(options);
    },
    async [Symbol.asyncDispose]() {
      await app.close();
      rmSync(cwd, { recursive: true });
    },
  };
}

test("default loopback, strict bind settings, restart and explicit host precedence", async () => {
  await using f = await fixture("");
  expect(f.app.bindHost).toBe(local);
  expect(f.app.remoteAccessActive).toBe(false);
  for (const path of paths) {
    const res = await f.call(path);
    expect(res.status).toBe(200);
    await res.body?.cancel();
  }
  expect((await f.post("auth/pairing-code", local)).status).toBe(409);
  expect((await f.post("auth/pair", remote)).status).toBe(400);
  const set = (bindHost: string) => f.call("settings/network", local, {
    method: "PUT", body: JSON.stringify({ bindHost, remoteAccessEnabled: true }),
  });
  for (const ip of ["host", "1.2.3.4:80", "https://host", "::1%eth0", "[::1]", "127.1", "001.2.3.4", "0.0.0.0\n", "256.0.0.1"])
    expect((await set(ip)).status).toBe(400);
  for (const ip of ["", "fd00::66", "100.64.0.2"]) expect((await set(ip)).status).toBe(200);
  expect(await (await f.call("auth/status", local)).json()).toMatchObject({
    bindHost: local, configuredBindHost: "100.64.0.2", restartRequired: true,
  });
  await f.restart();
  expect(f.app.bindHost).toBe("100.64.0.2");
  expect(f.app.remoteAccessActive).toBe(true);
  for (const path of [...paths, "ext/test"]) {
    expect((await f.call(path, remote)).status).toBe(401);
    expect((await f.call(path)).status).toBe(401);
  }
  const override = await createVidecyApp({ ...f.options, bindHost: "::1" });
  try {
    expect(override.bindHost).toBe("::1");
    expect(override.remoteAccessActive).toBe(false);
  } finally { await override.close(); }
  await expect(createVidecyApp({ ...f.options, bindHost: "localhost" })).rejects.toThrow("VIDECY_HOST");
});

test("only peer address grants loopback privilege, auth status is minimal and static assets stay public", async () => {
  await using f = await fixture();
  expect(f.app.remoteAccessActive).toBe(true);
  await f.issue();
  for (const ip of [undefined, remote, "127.fake", "::ffff:6440:9", { requestIP: () => null }]) {
    for (const path of [...paths, "ext/example"]) {
      const r = await f.call(path, ip, { headers: { host: local, "x-forwarded-for": local } });
      expect(r.status).toBe(401);
      expect((await r.json()).code).toBe("AUTH_REQUIRED");
    }
    const status = await f.call("auth/status", ip);
    expect(status.headers.get("cache-control")).toBe("no-store");
    expect(await status.json()).toEqual({ authenticated: false, remoteAccessActive: true, isLoopbackClient: false });
  }
  for (const ip of [local, "127.0.2.3", "::1", "::ffff:127.0.0.1", "[::ffff:7f00:1]", { requestIP: () => ({ address: "::1" }) }]) {
    for (const path of paths) {
      const res = await f.call(path, ip);
      expect(res.status).toBe(200);
      await res.body?.cancel();
    }
  }
  for (const path of ["auth/pairing-code", "auth/devices/revoke-all"]) expect((await f.post(path, remote)).status).toBe(401);
  expect((await f.call("auth/devices/1", remote, { method: "DELETE" })).status).toBe(401);
  const manifest = await f.app.fetch(new Request(origin + "/manifest.webmanifest"), remote);
  expect(manifest.status).toBe(200);
  expect(manifest.headers.get("content-type")).toBe("application/manifest+json; charset=utf-8");
  expect(await manifest.json()).toMatchObject({ name: "Videcy", short_name: "Videcy", display: "standalone", start_url: "/", icons: [{ src: "/icon.svg" }] });
  expect((await f.app.fetch(new Request(origin + "/icon.svg"), remote)).status).toBe(200);
});

test("rotated and consumed codes fail, Cookie is scoped, only hashed tokens persist and no credentials escape", async () => {
  await using f = await fixture();
  const old = await f.issue(), code = await f.issue();
  expect((await f.post("auth/pair", remote, { code: old })).status).toBe(401);
  const { cookie, set, id } = await f.pair(code.toLowerCase().replaceAll("-", " "));
  expect(set).toMatch(/^videcy_session=[\w-]{43}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=2592000$/);
  expect((await f.post("auth/pair", remote, { code })).status).toBe(401);
  const headers = { cookie };
  const previous = process.env.VIDECY_INSTANCE_TOKEN;
  const instance = crypto.randomUUID();
  process.env.VIDECY_INSTANCE_TOKEN = instance;
  try {
    expect((await (await f.call("health", local)).json()).instanceToken === instance).toBe(true);
    for (const path of ["health", "settings", "sessions"]) {
      const r = await f.call(path, remote, { headers });
      expect(r.status).toBe(200);
      expect(await r.json()).not.toHaveProperty("instanceToken");
    }
  } finally {
    if (previous === undefined) delete process.env.VIDECY_INSTANCE_TOKEN;
    else process.env.VIDECY_INSTANCE_TOKEN = previous;
  }
  const abort = new AbortController();
  const reader = await f.events(cookie, remote, abort.signal);
  abort.abort();
  expect((await reader.read()).done).toBe(true);
  const db = new Database(f.options.dbPath, { readonly: true });
  const token = cookie.split("=")[1], hash = createHash("sha256").update(token).digest("hex");
  try {
    const row = db.query("SELECT * FROM paired_devices").get();
    expect(row).toMatchObject({ id, token_hash: hash });
    expect(JSON.stringify(row).includes(token)).toBe(false);
  } finally { db.close(); }
  const live = await f.issue();
  for (const response of [await f.call("auth/status", remote, { headers }), await f.post("data/export", remote, {}, headers), await f.post("data/diagnostics", remote, {}, headers)]) {
    expect(response.status).toBe(200);
    const text = await response.text();
    for (const value of [code, live, token, hash, "tokenHash", "token_hash", "videcy_session", "paired_devices"])
      expect(text.includes(value)).toBe(false);
  }
  expect((await f.pair(live, {}, "https://100.64.0.2")).set.endsWith("; Secure")).toBe(true);
  expect((await f.pair(await f.issue(), { "x-forwarded-proto": "https, http", origin: "https://100.64.0.2:3840" })).set.endsWith("; Secure")).toBe(true);
});

test("concurrent consumption succeeds once and only the device session survives a restart", async () => {
  await using f = await fixture();
  expect((await f.call("settings/network", local, {
    method: "PUT", body: JSON.stringify({ remoteAccessEnabled: true }),
  })).status).toBe(200);
  const code = await f.issue();
  const responses = await Promise.all([f.post("auth/pair", remote, { code }), f.post("auth/pair", remote, { code })]);
  expect(responses.map(r => r.status).sort()).toEqual([200, 401]);
  const cookie = responses.find(r => r.ok)!.headers.get("set-cookie")!.split(";")[0];
  const unconsumed = await f.issue();
  await f.restart();
  expect(f.app.bindHost).toBe("0.0.0.0");
  expect((await f.post("auth/pair", remote, { code: unconsumed })).status).toBe(401);
  expect((await f.call("sessions", remote, { headers: { cookie } })).status).toBe(200);
  for (const invalid of [cookie + "x", cookie.slice(1), "videcy_session=" + "a".repeat(43)])
    expect((await f.call("sessions", remote, { headers: { cookie: invalid } })).status).toBe(401);
});

test("targeted revocation, logout and revoke-all disconnect live SSE and invalidate cookies", async () => {
  await using f = await fixture();
  const a = await f.pair(await f.issue()), b = await f.pair(await f.issue());
  const ra = await f.events(a.cookie), rb = await f.events(b.cookie), localStream = await f.events("", local);
  const revoke = await f.call("auth/devices/" + a.id, local, { method: "DELETE" });
  expect(await revoke.json()).toEqual({ ok: true, revokedCount: 1 });
  expect((await ra.read()).done).toBe(true);
  expect((await f.call("events", remote, { headers: { cookie: a.cookie } })).status).toBe(401);
  const status = await (await f.call("auth/status", remote, { headers: { cookie: b.cookie } })).json();
  expect(status).toMatchObject({ currentDeviceId: b.id, pairedDevices: [{ id: b.id }] });
  const c = await f.pair(await f.issue());
  const rc = await f.events(c.cookie);
  const logout = await f.post("auth/logout", remote, {}, { cookie: c.cookie });
  expect(logout.headers.get("set-cookie")).toContain("Max-Age=0");
  expect((await rc.read()).done).toBe(true);
  expect((await f.call("sessions", remote, { headers: { cookie: c.cookie } })).status).toBe(401);
  const next = rb.read();
  const all = await f.post("auth/devices/revoke-all", local);
  expect(await all.json()).toEqual({ ok: true, revokedCount: 1 });
  expect((await next).done).toBe(true);
  for (const path of paths) expect((await f.call(path, remote, { headers: { cookie: b.cookie } })).status).toBe(401);
  f.app.kernel.emitEvent("settings:updated", { namespaces: ["network"], updatedAt: Date.now() });
  expect((await localStream.read()).done).toBe(false);
  await localStream.cancel();
  const d = await f.pair(await f.issue());
  expect((await f.post("auth/devices/revoke-all", remote, {}, { cookie: d.cookie })).headers.get("set-cookie")).toContain("Max-Age=0");
});

test("pairing and session expiry, throttled lastSeen, per-IP and global sliding limits", async () => {
  let now = 0;
  await using f = await fixture("0.0.0.0", { now: () => now, sessionTtlMs: 120000 });
  const expired = await f.issue();
  now = 300000;
  expect((await f.post("auth/pair", remote, { code: expired })).status).toBe(401);
  const code = await f.issue();
  for (let i = 1; i < 5; i++) expect((await f.post("auth/pair", "::ffff:" + remote)).status).toBe(401);
  const limited = await f.post("auth/pair", remote, { code });
  expect(limited.status).toBe(429);
  expect(limited.headers.get("retry-after")).toBe("900");
  for (let i = 1; i <= 15; i++) expect((await f.post("auth/pair", "10.0.0." + i)).status).toBe(401);
  const global = await f.post("auth/pair", "192.168.1.3", { code });
  expect(global.status).toBe(429);
  expect(global.headers.get("retry-after")).toBe("900");
  now += 900000;
  const { cookie } = await f.pair(await f.issue());
  const status = async () => (await f.call("auth/status", remote, { headers: { cookie } })).json();
  now += 59999;
  expect((await status()).pairedDevices[0].lastSeenAt).toBe(now - 59999);
  now++;
  expect((await status()).pairedDevices[0].lastSeenAt).toBe(now);
  now += 60000;
  expect((await status()).authenticated).toBe(false);
  expect((await (await f.call("auth/status", local)).json()).pairedDevices).toEqual([]);
});

test("CSRF origin, fetch metadata and referrer precedence apply before all mutations", async () => {
  await using f = await fixture();
  const path = "auth/devices/" + (await f.pair(await f.issue())).id;
  const crossSite: HeadersInit[] = [
    { origin: "null" }, { origin: "https://other.invalid", "sec-fetch-site": "same-origin" },
    { "sec-fetch-site": "cross-site", referer: origin }, { referer: "https://other.invalid/path" },
  ];
  for (const method of ["POST", "PUT", "DELETE"]) {
    for (const headers of crossSite) {
      const r = await f.call(path, local, { method, headers });
      expect(r.status).toBe(403);
    }
  }
  expect((await f.post("auth/pair", remote, {}, { origin: "null" })).status).toBe(403);
  for (const headers of [{ origin }, { "sec-fetch-site": "same-origin" }, { "sec-fetch-site": "none" }, { referer: origin + "/x" }])
    expect((await f.post("auth/pairing-code", local, {}, headers)).status).toBe(200);
  expect((await f.call(path, local, { method: "DELETE", headers: { origin } })).status).toBe(200);
});

test("mobile metadata and responsive drawer styles", async () => {
  const html = await Bun.file("index.html").text();
  for (const meta of ["viewport-fit=cover", "apple-mobile-web-app-capable", "theme-color", "manifest.webmanifest"])
    expect(html).toContain(meta);
  const css = await Bun.file("src/web/styles.css").text();
  for (const rule of ["100dvh", "safe-area-inset-bottom", "@media (max-width: 1024px)", "@media (max-width: 768px)",
    "@media (pointer: coarse)", "@media (hover: none)", ".drawer-backdrop"]) expect(css).toContain(rule);
});
