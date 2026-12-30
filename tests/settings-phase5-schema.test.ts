import { expect, test } from "bun:test";
import { createVidecyApp } from "../src/server/app";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { fixture } from "./phase2-fixture";

test("network, shell, sync, desktop validation and resets", async () => {
  const cwd = mkdtempSync("/tmp/v5-"),
    app = await createVidecyApp({ cwd, pluginsDir: cwd + "/plugins", dbPath: cwd + "/db" });
  const call = async (path: string, body: unknown, method = "PUT") =>
    app.fetch(new Request("http://localhost/api/" + path, { method, body: JSON.stringify(body) }));
  try {
    for (const [ns, body] of Object.entries({
      network: { caCertPath: "/etc/hosts" },
      webSearch: { proxyUrl: "http://a:b@host" },
      system: { terminalShell: "sh;x" },
      data: { syncDir: cwd + "/missing" },
      updates: { checkFrequency: "always" },
      chat: { historyRetentionDays: -1 },
    }))
      expect((await call("settings/" + ns, body)).status).toBe(400);
    expect((await call("settings/system", { terminalShell: "/bin/sh" })).status).toBe(200);
    expect(
      await (await call("settings/desktop", { hideTrayIcon: true, startMinimized: true })).json(),
    ).toMatchObject({ desktop: { startMinimized: false, closeToTray: false } });
    expect(await (await call("settings/reset", { scope: "all" }, "POST")).json()).toMatchObject({
      settings: { desktop: { closeToTray: true }, system: { terminalShell: "" }, network: { timeoutMs: 30000 } },
    });
    expect(await (await call("system/open-log-folder", { dryRun: true }, "POST")).json()).toMatchObject({
      path: cwd + "/logs",
      spawned: false,
    });
    expect(existsSync(cwd + "/logs")).toBe(true);
  } finally {
    await app.close();
    rmSync(cwd, { recursive: true });
  }
});

test("network snapshot and probe do not leak rotated secrets", async () => {
  await using f = await fixture();
  const saved = await f.app.fetch(
    new Request("http://localhost/api/settings/network", {
      method: "PUT",
      body: JSON.stringify({ customUserAgent: f.secret }),
    }),
  );
  expect(saved.status).toBe(200);
  expect((await saved.json()).network.customUserAgent).toBe(f.secret);
  await f.call("settings/secrets/KEY", "PUT", { value: f.secret });
  expect((await f.call("settings")).network.customUserAgent).toBe("[REDACTED]");
  await f.call("settings/test-proxy", "POST", { proxy: { host: f.secret } }, 400);
});
