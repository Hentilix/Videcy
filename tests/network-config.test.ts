import { expect, test, spyOn } from "bun:test";
import { createGuardedFetch, matchesNoProxy, resolveProxyConfig } from "../src/core/network";
import { DEFAULT_NETWORK_SETTINGS as defaults } from "../src/core/settings-schema";
import { validateWebUrl } from "../src/core/web-guard";
import { writeFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { SessionStore } from "../src/core/store";
import { SettingsManager } from "../src/core/settings";
import { fixture } from "./phase2-fixture";
import { createWebToolsPlugin } from "../plugins/web-tools";

test("loopback, CIDR, suffix, wildcard, port and IPv4 preference", async () => {
  for (const host of ["localhost", "127.0.0.1", "[::1]", "::1"]) expect(matchesNoProxy(host, "")).toBe(true);
  expect(matchesNoProxy("http://a.b.com:82", "*.b.com:82")).toBe(true);
  expect(matchesNoProxy("http://a.b.com:82", "*.b.com:83")).toBe(false);
  expect(matchesNoProxy("10.5.1.1", "10.0.0.0/8")).toBe(true);
  expect(matchesNoProxy("badexample.org", "example.org")).toBe(false);
  for (const ips of [["2606:4700::1111", "1.1.1.1"], ["2606:4700::1111"]]) {
    const r = await validateWebUrl("https://test.invalid", {
      preferIpv4: true,
      resolveHost: async () => ips.slice(),
    });
    expect(r.ok && r.resolvedIps[0]).toBe(ips.at(-1)!);
  }
});
test("guarded transport isolates proxy secrets, redacts logs, retries and times out", async () => {
  const dir = mkdtempSync("/tmp/net5-"),
    store = new SessionStore(":memory:");
  try {
    const s = new SettingsManager(store, []),
      value = crypto.randomUUID();
    s.setSecret("PROXY_PASSWORD", value);
    const settings = {
      ...defaults,
      requestLog: true,
      customUserAgent: "test-agent",
      proxy: {
        ...defaults.proxy,
        enabled: true,
        type: "http" as const,
        host: "127.0.0.1",
        port: 8080,
        username: "user",
        passwordSecret: "PROXY_PASSWORD",
      },
    };
    let n = 0;
    const send = createGuardedFetch({
      settings: () => settings,
      dataDir: dir,
      secrets: s.createSecretsService(),
      fetchFn: async (url, init) => {
        expect(new Headers(init.headers).get("user-agent")).toBe("test-agent");
        expect(new Headers(init.headers).has("Proxy-Authorization")).toBe(false);
        expect(JSON.stringify(init.proxy)).toContain(Buffer.from("user:" + value).toString("base64"));
        if (url.endsWith("/slow"))
          return new Promise((_, reject) =>
            init.signal!.addEventListener("abort", () => reject(init.signal!.reason)),
          );
        return new Response(null, { status: ++n < 3 ? 503 : 200 });
      },
    });
    const target = "http://proxy-probe.invalid/" + value + "?hidden";
    expect((await send(target)).status).toBe(200);
    n = 0;
    settings.retryAttempts = 0;
    expect((await send(target)).status).toBe(503);
    settings.timeoutMs = 30;
    await expect(send("http://proxy-probe.invalid/slow")).rejects.toThrow();
    const log = readFileSync(dir + "/logs/network-requests.log", "utf8");
    expect(log).not.toContain("hidden");
    expect(log).not.toContain(value);
    expect(resolveProxyConfig(new URL("http://localhost"), settings.proxy)).toBe(false);
  } finally {
    store.close();
    rmSync(dir, { recursive: true });
  }
});
test("proxy probe rejects only loopback on the Videcy port", async () => {
  await using f = await fixture();
  const proxy = { enabled: true, type: "http", host: "127.0.0.1", port: 7890 };
  const transport = spyOn(globalThis, "fetch").mockResolvedValue(new Response(null));
  try {
    const targetUrl = "http://proxy-probe.invalid/test";
    expect(await f.call("settings/test-proxy", "POST", { targetUrl, proxy })).toMatchObject({
      ok: true, proxyUsed: true,
    });
    const probe = (targetUrl: string) => f.app.fetch(new Request("http://localhost:49321/api/settings/test-proxy", {
      method: "POST", body: JSON.stringify({ targetUrl, proxy }),
    }));
    expect((await probe("http://127.0.0.1:49321")).status).toBe(400);
    expect((await probe("http://proxy-probe.invalid:49321/test")).status).toBe(200);
    expect(transport.mock.calls.map(([url]) => String(url))).toEqual([targetUrl, "http://proxy-probe.invalid:49321/test"]);
  } finally {
    transport.mockRestore();
  }
});

test("guarded fetch pins HTTP proxy traffic and direct TLS", async () => {
  const transport = spyOn(globalThis, "fetch").mockResolvedValue(new Response(null));
  try {
    const send = createGuardedFetch();
    const ip = "1.1.1.1", proxyUrl = "http://127.0.0.1:7890";
    await send("http://proxy-probe.invalid:8081/test", {}, { ip, proxyUrl });
    const [target, init] = transport.mock.calls[0];
    expect(String(target)).toBe("http://1.1.1.1:8081/test");
    expect(new Headers(init?.headers).get("Host")).toBe("proxy-probe.invalid:8081");
    expect(init).toMatchObject({ proxy: { url: proxyUrl } });
    const url = "https://proxy-probe.invalid/test";
    await send(url, {}, { ip });
    expect(transport).toHaveBeenCalledTimes(2);
    expect(String(transport.mock.calls[1][0])).toBe("https://1.1.1.1/test");
    expect(transport.mock.calls[1][1]).toMatchObject({ tls: { serverName: "proxy-probe.invalid" } });
  } finally {
    transport.mockRestore();
  }
});

test("Bun sends proxy-only authentication to a local proxy", async () => {
  const store = new SessionStore(":memory:"),
    s = new SettingsManager(store, []),
    value = crypto.randomUUID();
  s.setSecret("PROXY_PASSWORD", value);
  const proxy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      return new Response(null, {
        status:
          req.headers.get("Proxy-Authorization") === "Basic " + Buffer.from("u:" + value).toString("base64")
            ? 200
            : 407,
      });
    },
  });
  try {
    const send = createGuardedFetch({
      settings: () => ({
        ...defaults,
        proxy: {
          ...defaults.proxy,
          enabled: true,
          type: "http",
          host: "127.0.0.1",
          port: proxy.port!,
          username: "u",
          passwordSecret: "PROXY_PASSWORD",
        },
      }),
      secrets: s.createSecretsService(),
    });
    expect((await send("http://proxy-probe.invalid/test")).status).toBe(200);
  } finally {
    proxy.stop(true);
    store.close();
  }
});

test("end to end SSE idle timeout is independent of initial wait", async () => {
  await using f = await fixture();
  await f.create();
  const id = await f.session();
  const transport = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async () => {
        let timer: ReturnType<typeof setTimeout>;
        return new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(Buffer.from('data: {"choices":[{"delta":{"content":"begin"}}]}\n\n'));
              timer = setTimeout(() => {
                c.enqueue(Buffer.from('data: {"choices":[{"delta":{"content":"end"}}]}\n\ndata: [DONE]\n\n'));
                c.close();
              }, 440);
            },
            cancel() {
              clearTimeout(timer);
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      },
      { preconnect: fetch.preconnect },
    ),
  );
  try {
    expect(await f.run(id)).toContain("beginend");
    await f.call("settings/network", "PUT", { streamIdleTimeoutMs: 200 });
    expect(await f.run(id)).toContain("流空闲超时");
  } finally {
    transport.mockRestore();
  }
});
test("model TTFB, PEM, web proxy override and metadata protection", async () => {
  await using f = await fixture();
  const file = f.options.cwd + "/ca.pem",
    pem = "-----BEGIN CERTIFICATE-----\nfixture\n-----END CERTIFICATE-----";
  writeFileSync(file, pem);
  await f.call("settings/network", "PUT", {
    caCertPath: file,
    proxy: { enabled: true, type: "http", host: "127.0.0.1", port: 7890 },
  });
  const config = (await f.call("settings")).network;
  config.llmTimeoutMs = 50;
  const send = createGuardedFetch({
    settings: () => config,
    fetchFn: async (_, init) => {
      expect(init.tls?.ca).toBe(pem);
      return new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)));
    },
  });
  await expect(send("https://example.invalid", {}, { llm: true })).rejects.toThrow("超时");
  const proxies: unknown[] = [];
  await f.app.kernel.mountPlugin(
    createWebToolsPlugin({
      resolveHost: async () => ["1.1.1.1"],
      fetchFn: async (target, init) => {
        expect(new URL(target).origin).toBe("https://1.1.1.1");
        expect(new Headers(init.headers).get("host")).toBe("html.duckduckgo.com");
        proxies.push((init as BunFetchRequestInit).proxy);
        return new Response("<html></html>", { headers: { "Content-Type": "text/html" } });
      },
    }),
  );
  const ctx = { sessionId: "test", cwd: f.options.cwd, signal: new AbortController().signal };
  for (const proxyUrl of ["http://127.0.0.1:7891", ""]) {
    await f.call("settings/webSearch", "PUT", { proxyUrl });
    expect((await f.app.kernel.callTool("web_search", { query: "query" }, ctx)).isError).toBeFalsy();
    expect((await f.app.kernel.callTool("web_fetch", { url: "http://169.254.169.254/" }, ctx)).isError).toBe(true);
  }
  expect(proxies).toMatchObject([{ url: "http://127.0.0.1:7891" }, { url: "http://127.0.0.1:7890" }]);
});

test("tool model times out separately from chat model", async () => {
  await using f = await fixture();
  await f.create();
  await f.call("settings/network", "PUT", { toolModelTimeoutMs: 5000, llmTimeoutMs: 30000 });
  const transport = spyOn(globalThis, "fetch").mockImplementation(
    (async (_, init) =>
      new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      })) as typeof fetch,
  );
  try {
    const result = await f.call("settings/tool-model/test", "POST", { toolModel: "api:sample::m" });
    expect(result.ok).toBe(false);
    expect(result.latencyMs).toBeGreaterThanOrEqual(4900);
    expect(result.latencyMs).toBeLessThan(8500);
  } finally {
    transport.mockRestore();
  }
}, 10000);

test("proxy authentication failures and echoed credentials never enter model SSE", async () => {
  await using f = await fixture();
  await f.create();
  const password = crypto.randomUUID() + "/?%";
  await f.call("settings/secrets/PROXY", "PUT", { value: password });
  await f.call("settings/network", "PUT", {
    proxy: { enabled: true, type: "http", host: "127.0.0.1", port: 7890, username: "test", passwordSecret: "PROXY" },
  });
  const basic = Buffer.from("test:" + password).toString("base64");
  const echoed = ["Basic " + basic, basic, encodeURIComponent(basic), encodeURIComponent(password), encodeURIComponent("test:" + password)];
  const body = "proxy-body " + echoed.join(" ");
  const transport = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(new Response(body, { status: 407 }))
    .mockResolvedValueOnce(new Response(body, { status: 403 }));
  try {
    for (const code of [407, 403]) {
      const stream = await f.run(await f.session());
      expect(stream).toContain(String(code));
      if (code === 407) expect(stream).not.toContain("proxy-body");
      for (const value of echoed) expect(stream.includes(value)).toBe(false);
    }
    expect(transport).toHaveBeenCalledTimes(2);
  } finally {
    transport.mockRestore();
  }
});

test("newly registered secrets cannot leave in the final user-agent or custom headers", async () => {
  await using f = await fixture();
  const ua = crypto.randomUUID();
  await f.call("settings/network", "PUT", { customUserAgent: ua });
  await f.call("settings/secrets/UA", "PUT", { value: ua });
  const sent: Headers[] = [];
  const fetchFn = async (_: string, init: RequestInit) => {
    sent.push(new Headers(init.headers));
    return new Response("<html></html>", { headers: { "Content-Type": "text/html" } });
  };
  await f.app.kernel.mountPlugin(createWebToolsPlugin({ resolveHost: async () => ["1.1.1.1"], fetchFn }));
  const ctx = { sessionId: "test", cwd: f.options.cwd, signal: new AbortController().signal };
  await f.app.kernel.callTool("web_search", { query: "query" }, ctx);
  const send = createGuardedFetch({ fetchFn, secrets: f.app.kernel.getService("secrets") });
  await send("http://probe.invalid", { headers: { "X-Trace": ua, "X-Plain": "safe" } });
  expect(sent).toHaveLength(2);
  expect(sent[0].get("user-agent")).not.toBe(ua);
  expect(sent[1].has("x-trace")).toBe(false);
  expect(sent[1].get("x-plain")).toBe("safe");
});

test("network logs mask old and new secrets across an in-flight rotation", async () => {
  await using f = await fixture();
  const next = crypto.randomUUID();
  await f.call("settings/secrets/ROTATE", "PUT", { value: f.secret });
  const send = createGuardedFetch({
    settings: () => ({ ...defaults, requestLog: true }),
    dataDir: f.options.cwd,
    secrets: f.app.kernel.getService("secrets"),
    fetchFn: async () => {
      await f.call("settings/secrets/ROTATE", "PUT", { value: next });
      return new Response(null);
    },
  });
  await send("http://probe.invalid/" + f.secret + "/" + next);
  const row = JSON.parse(readFileSync(f.options.cwd + "/logs/network-requests.log", "utf8"));
  expect(row.originAndPath).toBe("http://probe.invalid/[REDACTED]/[REDACTED]");
});

test("proxy credentials never appear in 200 model catalogs, release fields or cached about", async () => {
  await using f = await fixture();
  await f.create();
  const password = crypto.randomUUID() + "/?%";
  await f.call("settings/secrets/PROXY", "PUT", { value: password });
  await f.call("settings/network", "PUT", {
    proxy: { enabled: true, type: "http", host: "127.0.0.1", port: 7890, username: "test", passwordSecret: "PROXY" },
  });
  const basic = Buffer.from("test:" + password).toString("base64");
  const echoed = ["Basic " + basic, basic, encodeURIComponent(basic), encodeURIComponent(password), encodeURIComponent("test:" + password)];
  const transport = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json({ data: [...echoed, "normal"].map(id => ({id})) }))
    .mockResolvedValueOnce(Response.json({
      tag_name:"v1.0.0", html_url:"https://github.com/Hentilix/Videcy/releases/tag/v1.0.0",
      body: "safe " + echoed.join("|"), published_at: echoed[0],
    }));
  try {
    const catalog = await f.call("settings/providers/api:sample/models/fetch", "POST", {});
    const update = await f.call("system/check-update", "POST", {});
    const about = await f.call("system/about");
    expect(catalog.models).toContain("normal");
    expect(update.notes).toStartWith("safe ");
    expect(about.latestRelease).toEqual(update);
    for (const result of [catalog, update, about])
      for (const value of echoed) expect(JSON.stringify(result).includes(value)).toBe(false);
  } finally {
    transport.mockRestore();
  }
});

test("provider-authorized custom headers survive filtering but a sensitive UA does not", async () => {
  await using f = await fixture();
  const trace = crypto.randomUUID();
  await f.call("settings/network", "PUT", { customUserAgent: trace });
  await f.create(undefined, { customHeaders: { "X-Vendor-Token": f.secret, "X-Trace": trace } });
  await f.call("settings/secrets/TRACE", "PUT", { value: trace });
  const transport = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json({data: [{id:"demo"}]}))
    .mockResolvedValueOnce(new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n'));
  try {
    await f.call("settings/providers/api:sample/models/fetch", "POST", {});
    await f.run(await f.session());
    expect(transport).toHaveBeenCalledTimes(2);
    for (const [,init] of transport.mock.calls) {
      const headers = new Headers(init?.headers);
      expect(headers.get("X-Vendor-Token") === f.secret).toBe(true);
      expect(headers.get("X-Trace") === trace).toBe(true);
      expect(headers.has("User-Agent")).toBe(false);
    }
  } finally { transport.mockRestore(); }
});

test("log directory IO failures never replace a POST response or the upstream error", async () => {
  await using f = await fixture();
  writeFileSync(f.options.cwd + "/logs", "occupied");
  let calls = 0;
  const failure = new Error("upstream failure");
  const send = createGuardedFetch({
    dataDir: f.options.cwd, settings: () => ({ ...defaults, requestLog: true }),
    fetchFn: async () => {
      if (++calls === 1) return new Response("done");
      throw failure;
    },
  });
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const res = await send("https://example.invalid", {method:"POST"});
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("done");
    await expect(send("https://example.invalid", {method:"POST"})).rejects.toBe(failure);
    expect(calls).toBe(2);
    expect(warn).toHaveBeenCalledTimes(2);
  } finally { warn.mockRestore(); }
});
