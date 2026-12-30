import { expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import net from "node:net";
import tls from "node:tls";
import { duplexPair, type Duplex } from "node:stream";
import { createGuardedFetch } from "../src/core/network";
import { DEFAULT_NETWORK_SETTINGS as defaults } from "../src/core/settings-schema";
import { fixture } from "./phase2-fixture";
import { createWebToolsPlugin } from "../plugins/web-tools";

test("default HTTPS search tunnels to the validated IP with SNI, proxy-only auth and certificate checks", async () => {
  await using f = await fixture();
  const dir = f.options.cwd;
  const cert = dir + "/ca.pem", key = dir + "/key.pem";
  const result = Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
    "-nodes", "-days", "1", "-subj", "/CN=html.duckduckgo.com", "-addext",
    "subjectAltName=DNS:html.duckduckgo.com,DNS:proxy.invalid", "-keyout", key, "-out", cert]);
  expect(result.exitCode).toBe(0);
  const tlsOptions = { key: readFileSync(key), cert: readFileSync(cert) };
  const requests: string[] = [], connects: string[] = [], names: string[] = [];
  const origin = tls.createServer(tlsOptions, socket => {
    names.push(socket.servername || "");
    socket.once("data", data => {
      requests.push(data.toString());
      socket.end("HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nTransfer-Encoding: chunked\r\n\r\n4\r\ntest\r\n0\r\n\r\n");
    });
  });
  const accept = (socket: Duplex) => {
    socket.once("data", data => {
      connects.push(data.toString());
      socket.write("HTTP/1.1 200 Connection established\r\n\r\n");
      origin.emit("connection", socket);
    });
  };
  const proxy = tls.createServer(tlsOptions, accept);
  await f.call("settings/secrets/PROXY", "PUT", { value: f.secret });
  await f.call("settings/network", "PUT", {
    caCertPath: cert, retryAttempts: 0,
    proxy: { enabled: true, type: "http", host: "proxy.invalid", port: 7890, username: "alice", passwordSecret: "PROXY" },
  });
  await f.app.kernel.mountPlugin(createWebToolsPlugin({ resolveHost: async () => ["1.1.1.1"] }));
  const dial = spyOn(net, "connect").mockImplementation(((options: net.NetConnectOpts) => {
    const [client, server] = duplexPair();
    if ("port" in options && options.port === 7891) proxy.emit("connection", server);
    else accept(server);
    queueMicrotask(() => client.emit("connect"));
    return client as net.Socket;
  }) as typeof net.connect);
  try {
    const ctx = { sessionId: "test", cwd: dir, signal: AbortSignal.timeout(3000) };
    for (const proxyUrl of ["", "https://proxy.invalid:7891"]) {
      await f.call("settings/webSearch", "PUT", { proxyUrl });
      const search = await f.app.kernel.callTool("web_search", { query: "hello" }, ctx);
      expect(search.output).toContain('"results"');
    }
    expect(names).toEqual(["html.duckduckgo.com", "html.duckduckgo.com"]);
    expect(connects).toHaveLength(2);
    for (const request of connects) {
      expect(request).toStartWith("CONNECT 1.1.1.1:443 HTTP/1.1");
      expect(request).toMatch(/Host: html\.duckduckgo\.com:443/i);
    }
    expect(connects[0].includes("Basic " + Buffer.from("alice:" + f.secret).toString("base64"))).toBe(true);
    expect(connects[1]).not.toMatch(/proxy-authorization/i);
    for (const request of requests) {
      expect(request).toStartWith("GET /html/?q=hello HTTP/1.1");
      expect(request).toMatch(/Host: html\.duckduckgo\.com\r/i);
      expect(request).not.toMatch(/proxy-authorization/i);
    }
    const send = createGuardedFetch({ settings: () => ({ ...defaults, caCertPath: cert, retryAttempts: 0 }) });
    await expect(send("https://wrong.invalid/", {signal: ctx.signal}, {ip: "1.1.1.1", proxyUrl: "http://proxy.invalid:7890"})).rejects.toThrow("代理连接失败");
    expect(requests).toHaveLength(2);
    expect(connects).toHaveLength(3);
  } finally {
    dial.mockRestore();
  }
});

test("CONNECT rejects proxy 407 without body disclosure and aborts stalled handshakes", async () => {
  const send = createGuardedFetch({settings: () => ({...defaults, retryAttempts: 0})});
  const sockets: Duplex[] = [];
  const dial = spyOn(net, "connect").mockImplementation((() => {
    const [client, server] = duplexPair();
    sockets.push(client);
    if (sockets.length === 1) server.once("data", () => server.end("HTTP/1.1 407 Unauthorized\r\nContent-Length: 6\r\n\r\nsecret"));
    queueMicrotask(() => client.emit("connect"));
    return client as net.Socket;
  }) as typeof net.connect);
  const policy = { ip: "1.1.1.1", proxyUrl: "http://proxy.invalid:8080" };
  try {
    await expect(send("https://example.org", {signal: AbortSignal.timeout(900)}, policy)).rejects.toThrow(/^HTTP 407 代理认证失败$/);
    await expect(send("https://example.org", {signal: AbortSignal.timeout(50)}, policy)).rejects.toMatchObject({name:"TimeoutError"});
    expect(sockets.every(s => s.destroyed)).toBe(true);
  } finally {
    dial.mockRestore();
  }
});
