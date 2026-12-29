import { expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { VidecyKernel } from "../src/core/kernel";
import { createVidecyApp } from "../src/server/app";
import {
  createWebToolsPlugin,
  extractTextFromHtml,
  isBlockedIpAddress,
  parseDuckDuckGoHtml,
  validateWebUrl,
  type WebFetchFn,
  type WebToolsConfig,
} from "../plugins/web-tools";

const publicIp = "93.184.216.34";
const url = "https://example.org/";
const secret = "hidden-value";
const resolveHost = async (host: string) =>
  host === "evil.example" ? [publicIp, "10.0.0.5"] : host === "empty.example" ? [] : [publicIp];

async function tools(fetchFn: WebFetchFn, config: WebToolsConfig = {}) {
  const kernel = new VidecyKernel();
  await kernel.mountPlugin(
    createWebToolsPlugin({ fetchFn, resolveHost, getRedactionValues: () => [secret] }),
    undefined,
    { config: { ...config } },
  );
  return (args: Record<string, unknown>, name = "web_fetch") =>
    kernel.callTool(name, args, { sessionId: "test", cwd: ".", signal: new AbortController().signal });
}

test("rejects private, reserved, mapped and mixed DNS targets before fetch", async () => {
  let calls = 0;
  const call = await tools(async () => {
    calls++;
    return new Response("bad");
  });
  const ips = [
    "0.0.0.0",
    "10.0.0.1",
    "100.127.255.255",
    "127.0.0.1",
    "127.0.0.2",
    "169.254.169.254",
    "172.16.0.1",
    "172.31.255.254",
    "192.0.0.1",
    "192.0.2.3",
    "192.168.0.1",
    "198.19.0.1",
    "198.51.100.1",
    "203.0.113.4",
    "224.1.2.3",
    "255.255.255.255",
    "::",
    "::1",
    "::1234",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:169.254.169.254",
    "::ffff:8.8.8.8",
    "fc00::1",
    "fd12::1",
    "fe80::1",
    "fec0::1",
    "ff02::1",
    "64:ff9b::808:808",
    "2002::1",
    "2001::1",
    "2001:db8::1",
    "100::1",
  ];
  for (const ip of ips) expect(isBlockedIpAddress(ip)).toBe(true);
  const hosts = [
    ...ips.map((ip) => (ip.includes(":") ? "[" + ip + "]" : ip)),
    "localhost",
    "foo.localhost.",
    "a.local",
    "a.internal",
    "a.localdomain",
    "ip6-localhost",
    "ip6-loopback",
    "evil.example",
    "empty.example",
    "[fe80::1%25en0]",
    "0x7f000001",
    "127.1",
  ];
  for (const target of [
    ...hosts.map((host) => "http://" + host),
    "file:///etc/passwd",
    "ftp://example.com",
    "javascript:alert(1)",
    "https://user:pass@example.com",
    url + "\n",
    url + secret,
    url + "%68idden-value",
  ]) {
    expect((await call({ url: target })).isError).toBe(true);
  }
  expect((await call({ query: secret }, "web_search")).isError).toBe(true);
  expect(calls).toBe(0);
  for (const host of [publicIp, "[2606:2800:220:1:248:1893:25c8:1946]", "example.org"])
    expect((await validateWebUrl("https://" + host, { resolveHost })).ok).toBe(true);
});

test("checks every manual redirect and releases bodies, allows at most three hops", async () => {
  for (const destination of [
    "http://127.0.0.1/admin",
    "http://169.254.169.254/latest/meta-data",
    "//evil.example",
    "/" + secret,
    1,
    2,
    3,
    4,
  ]) {
    let calls = 0,
      cancelled = 0;
    const call = await tools(async (target, init) => {
      expect(init.redirect).toBe("manual");
      expect(target).toBe(calls ? url + calls : url);
      if (calls++ === destination) return new Response("ok", { headers: { "content-type": "text/plain" } });
      return new Response(
        new ReadableStream({
          cancel() {
            cancelled++;
          },
        }),
        {
          status: 302,
          headers: { location: typeof destination === "string" ? destination : "/" + calls },
        },
      );
    });
    const result = await call({ url });
    if (typeof destination === "string") {
      expect(result.isError).toBe(true);
      expect(calls).toBe(1);
    } else if (destination === 4) {
      expect(result.output).toMatch(/redirect/i);
      expect(calls).toBe(4);
    } else expect(JSON.parse(result.output)).toMatchObject({ finalUrl: url + destination, content: "ok" });
    expect(cancelled).toBe(typeof destination === "string" ? 1 : destination);
  }
});

test("caps streamed bytes, rejects binary and aborts stalled requests", async () => {
  let cancelled = false;
  const call = await tools(
    async () =>
      new Response(
        new ReadableStream({
          pull(c) {
            c.enqueue(new Uint8Array(3000).fill(97));
          },
          cancel() {
            cancelled = true;
          },
        }),
        { headers: { "content-type": "text/plain" } },
      ),
    { maxBytes: 4096 },
  );
  expect(JSON.parse((await call({ url })).output)).toMatchObject({ content: "a".repeat(4096), truncated: true });
  expect(cancelled).toBe(true);
  const binary = await tools(async () => new Response(new Uint8Array(5), { headers: { "content-type": "image/png" } }));
  expect((await binary({ url })).isError).toBe(true);
  let signal: AbortSignal | undefined;
  const timeout = await tools(async (_, init) => {
    signal = init.signal!;
    return new Promise<Response>((_, reject) => signal!.addEventListener("abort", () => reject(signal!.reason)));
  });
  expect((await timeout({ url, timeoutMs: 1000 })).output).toMatch(/time/i);
  expect(signal?.aborted).toBe(true);
});

test("extracts plain text and DDG links, redacts response fields and errors", async () => {
  const html = "<title>A &amp; B</title><style>bad</style><script>bad</script><p>&#x41; &lt;x&gt;</p>";
  const extracted = extractTextFromHtml(html);
  expect(extracted.title).toBe("A & B");
  expect(extracted.text).toContain("A <x>");
  expect(extracted.text).not.toContain("bad");
  const results =
    '<a class="result__a" href="javascript:alert(1)">bad</a>' +
    '<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2F&amp;rut=a"><b>Good</b></a>' +
    '<a class="result__snippet">A &amp; ' +
    secret +
    "</a>";
  expect(parseDuckDuckGoHtml(results, 5)).toEqual([{ title: "Good", url, snippet: "A & " + secret }]);
  const call = await tools(
    async (target) =>
      new Response(target === url ? html + secret : results, { headers: { "content-type": "text/html" } }),
  );
  expect(JSON.parse((await call({ url })).output).content).toContain("[REDACTED]");
  expect(JSON.parse((await call({ query: "hello" }, "web_search")).output).results[0].snippet).toBe("A & [REDACTED]");
  const fail = await tools(async () => {
    throw new Error("failed " + secret);
  });
  expect((await fail({ url })).output).toBe("failed [REDACTED]");
});

test("web tools belong only to the reloadable local plugin", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "videcy-web-"));
  const pluginsDir = join(cwd, "plugins");
  const app = await createVidecyApp({ cwd, pluginsDir, dbPath: ":memory:", watchPlugins: false });
  try {
    expect(app.kernel.listTools()).toEqual([]);
    symlinkSync(resolve("src"), join(cwd, "src"));
    copyFileSync(resolve("plugins/web-tools.ts"), join(pluginsDir, "web-tools.ts"));
    await app.pluginHost.init(false);
    expect(
      app.kernel
        .listTools()
        .map((t) => t.name)
        .sort(),
    ).toEqual(["web_fetch", "web_search"]);
    await app.pluginHost.setPluginEnabled("web-tools", false);
    expect(app.kernel.listTools()).toEqual([]);
  } finally {
    await app.close();
    rmSync(cwd, { recursive: true });
  }
});

test("configured endpoint is gated and upstream-masked queries are never sent", async () => {
  let sent = 0;
  const transport = async () => {
    sent++;
    return new Response("ok", { headers: { "content-type": "text/html" } });
  };
  const call = await tools(transport);
  for (const query of ["", "x".repeat(401), "find [REDACTED]"])
    expect((await call({ query }, "web_search")).isError).toBe(true);
  const unsafe = await tools(transport, { searchEndpoint: "https://evil.example/" });
  expect((await unsafe({ query: "safe" }, "web_search")).isError).toBe(true);
  expect(sent).toBe(0);
});

test("real settings block Secrets, Provider keys, protected env and headers before DNS", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "videcy-web-settings-"));
  const app = await createVidecyApp({ cwd, pluginsDir: join(cwd, "plugins"), dbPath: ":memory:", watchPlugins: false });
  const old = process.env.GEMINI_API_KEY;
  const calls: string[] = [];
  const plugin = createWebToolsPlugin({
    resolveHost: async (host) => {
      calls.push("dns");
      return resolveHost(host);
    },
    fetchFn: async () => {
      calls.push("http");
      return new Response("ok", { headers: { "content-type": "text/plain" } });
    },
  });
  const invoke = (name: string, args: object) =>
    app.kernel.callTool(name, args, { sessionId: "s", cwd, signal: new AbortController().signal });
  try {
    await app.kernel.mountPlugin(plugin);
    const put = async (path: string, body: object) =>
      app.fetch(new Request("http://localhost/api/settings/" + path, { method: "PUT", body: JSON.stringify(body) }));
    expect((await put("secrets/WEB_TEST", { value: "local-fixture" })).status).toBe(200);
    expect((await put("providers/api%3Aopenai", { apiKey: "provider-fixture" })).status).toBe(200);
    process.env.GEMINI_API_KEY = "protected-fixture";
    for (const value of ["local-fixture", "provider-fixture", "protected-fixture"]) {
      expect((await invoke("web_search", { query: "find " + value })).isError).toBe(true);
      expect((await invoke("web_fetch", { url: url + "?q=" + value })).isError).toBe(true);
    }
    await app.kernel.mountPlugin(plugin, undefined, { config: { userAgent: "Browser local-fixture" } });
    expect((await invoke("web_fetch", { url })).isError).toBe(true);
    expect(calls).toEqual([]);
  } finally {
    if (old === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = old;
    await app.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("canonical hostname is checked before DNS, including a redirect", async () => {
  const hosts: string[] = [];
  const kernel = new VidecyKernel();
  await kernel.mountPlugin(
    createWebToolsPlugin({
      getRedactionValues: () => [secret],
      resolveHost: async (host) => {
        hosts.push(host);
        return [publicIp];
      },
      fetchFn: async () => new Response(null, { status: 302, headers: { Location: "https://HIDDEN-VALUE.example/" } }),
    }),
  );
  for (const target of ["https://HIDDEN-VALUE.example/", url]) {
    const result = await kernel.callTool(
      "web_fetch",
      { url: target },
      { sessionId: "s", cwd: ".", signal: new AbortController().signal },
    );
    expect(result.isError).toBe(true);
  }
  expect(hosts).toEqual(["example.org"]);
});

test("stream hides cross-chunk secrets and only suppresses a pending suffix when bytes are cut", async () => {
  const prefix = "hidden-va";
  const start = "x".repeat(4096 - secret.length - prefix.length);
  for (const suffix of ["lue", ""]) {
    const call = await tools(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              for (const text of [start + "hid", "den-value", prefix, suffix])
                controller.enqueue(new TextEncoder().encode(text));
              controller.close();
            },
          }),
          { headers: { "content-type": "text/plain" } },
        ),
      { maxBytes: 4096 },
    );
    const page = JSON.parse((await call({ url })).output);
    expect(page.truncated).toBe(!!suffix);
    expect(page.content.slice(start.length)).toBe("[REDACTED]" + (suffix ? "[REDACTED]" : prefix));
  }
});

test("late bodies are cancelled even if fetch ignores timeout and cleanup rejects", async () => {
  const pending = Promise.withResolvers<Response>();
  const call = await tools(async () => pending.promise);
  const result = await call({ url, timeoutMs: 1000 });
  expect(result.isError).toBe(true);
  expect(result.output).toMatch(/time/i);
  let cancelled = 0;
  pending.resolve(
    new Response(
      new ReadableStream({
        cancel() {
          cancelled++;
          throw new Error("cleanup");
        },
      }),
      { headers: { "content-type": "text/plain" } },
    ),
  );
  await Bun.sleep(15);
  expect(cancelled).toBe(1);
});

test("a rejected stream cancel does not replace a successful bounded response", async () => {
  const call = await tools(
    async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(4097).fill(65));
          },
          cancel() {
            return Promise.reject(new Error("cleanup"));
          },
        }),
        { headers: { "content-type": "text/plain" } },
      ),
    { maxBytes: 4096 },
  );
  const result = await call({ url });
  expect(result.isError).toBe(false);
  expect(JSON.parse(result.output)).toMatchObject({ content: "A".repeat(4096), truncated: true });
});
