import { rmSync } from "node:fs";
import { expect, test, spyOn } from "bun:test";
import { createVidecyApp } from "../src/server/app";

import { DEFAULT_NETWORK_SETTINGS } from "../src/core/settings-schema";
import { fixture } from "./phase2-fixture";
import { createGuardedFetch } from "../src/core/network";
import type { SecretsService } from "../src/core/types";

test("manual checks, skip version, reject untrusted release and self-proxy", async () => {
  let n = 0,
    releaseUrl = "https://github.com/Hentilix/Videcy/releases/tag/v2.0.1";
  const spy = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async () => {
        n++;
        return Response.json({ tag_name: "v2.0.1", html_url: releaseUrl, body: "changes" });
      },
      { preconnect: fetch.preconnect },
    ),
  );
  const pluginsDir = "/tmp/p5-test-" + crypto.randomUUID();
  const app = await createVidecyApp({
    cwd: process.cwd(),
    dbPath: ":memory:",
    pluginsDir,
    watchPlugins: false,
    updateCheckUrl: "http://localhost:8888/releases/latest",
  });
  const call = async (path: string, body: object = {}, method = "POST") =>
    app.fetch(new Request("http://localhost:3840/api/" + path, { method, body: JSON.stringify(body) }));
  try {
    expect(n).toBe(0);
    expect(await (await call("system/check-update")).json()).toMatchObject({
      hasUpdate: true,
      skipped: false,
      releaseUrl,
    });
    await call("settings/updates", { skippedVersion: "2.0.1" }, "PUT");
    expect(await (await call("system/check-update")).json()).toMatchObject({ skipped: true });
    releaseUrl = "https://other.invalid";
    expect(await (await call("system/check-update")).json()).toHaveProperty("error");
    expect((await call("settings/test-proxy", { targetUrl: "http://127.0.0.1:3840" })).status).toBe(400);
  } finally {
    spy.mockRestore();
    await app.close();
    rmSync(pluginsDir, { recursive: true, force: true });
  }
});

test("P0-1 damaged vault pauses scheduled updates before transport and timestamp persistence", async () => {
  await using f = await fixture();
  const ua = crypto.randomUUID();
  await f.call("settings/network", "PUT", { customUserAgent: ua, requestLog: true });
  await f.call("settings/secrets/UA", "PUT", { value: ua });
  await f.call("settings/updates", "PUT", { checkFrequency: "daily" });
  const rows = f.app.store.getSetting<Record<string, { value: string }>>("settings:secrets")!;
  rows.UA.value = "enc:v1:invalid";
  f.app.store.setSetting("settings:secrets", rows);
  await f.app.close();
  let sent = 0;
  const spy = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async () => {
        sent++;
        return Response.json({
          tag_name: "v2.0.1",
          html_url: "https://github.com/Hentilix/Videcy/releases/tag/v2.0.1",
        });
      },
      { preconnect: fetch.preconnect },
    ),
  );
  try {
    const app = await createVidecyApp(f.options);
    try {
      const snapshot = await (await app.fetch(new Request("http://localhost/api/settings"))).json();
      expect(snapshot.secretStorage.ready).toBe(false);
      await Bun.sleep(20);
      const updates = app.store.getSetting<{ lastCheckedAt: number | null }>("settings:updates")!;
      expect({ sent, lastCheckedAt: updates.lastCheckedAt }).toEqual({ sent: 0, lastCheckedAt: null });
      expect(await Bun.file(f.options.cwd + "/logs/network-requests.log").exists()).toBe(false);
    } finally {
      await app.close();
    }
  } finally {
    spy.mockRestore();
  }
});

test("P0-1 locking during fetch prevents logging, retries and further requests", async () => {
  await using f = await fixture();
  await f.call("settings/secrets/KEY", "PUT", { value: f.secret });
  const secrets = f.app.kernel.getService<SecretsService>("secrets")!;
  let sent = 0;
  const send = createGuardedFetch({
    secrets,
    dataDir: f.options.cwd,
    settings: () => ({ ...DEFAULT_NETWORK_SETTINGS, requestLog: true, retryAttempts: 1 }),
    fetchFn: async () => {
      sent++;
      f.app.store.setSetting("settings:secrets", { KEY: { value: "enc:v1:invalid", updatedAt: 1 } });
      return new Response(null, { status: 503 });
    },
  });
  await expect(send("https://example.invalid/")).rejects.toThrow(/解锁|修复|密钥/);
  await expect(send("https://example.invalid/")).rejects.toThrow(/解锁|修复|密钥/);
  expect(sent).toBe(1);
  expect(await Bun.file(f.options.cwd + "/logs/network-requests.log").exists()).toBe(false);
});

test("P0-1 update response arriving after vault damage cannot advance lastCheckedAt", async () => {
  await using f = await fixture();
  await f.call("settings/secrets/KEY", "PUT", { value: f.secret });
  const before = f.app.store.getSetting("settings:updates");
  const spy = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async () => {
        f.app.store.setSetting("settings:secrets", { KEY: { value: "enc:v1:invalid", updatedAt: 1 } });
        return Response.json({
          tag_name: "v2.0.1",
          html_url: "https://github.com/Hentilix/Videcy/releases/tag/v2.0.1",
        });
      },
      { preconnect: fetch.preconnect },
    ),
  );
  try {
    const result = await f.app.fetch(new Request("http://localhost/api/system/check-update", { method: "POST" }));
    expect(f.app.store.getSetting("settings:updates")).toEqual(before);
    expect(result.ok).toBe(false);
  } finally {
    spy.mockRestore();
  }
});
