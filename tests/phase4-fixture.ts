import { afterEach, beforeEach, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createVidecyApp, type VidecyApp } from "../src/server/app";

export function fixture() {
  let app: VidecyApp;
  let dir: string;
  const options = () => ({
    cwd: dir,
    pluginsDir: join(dir, "plugins"),
    dbPath: join(dir, "test.db"),
    watchPlugins: false,
  });
  const secret = crypto.randomUUID();
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "videcy-settings-"));
    app = await createVidecyApp(options());
  });
  afterEach(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function call(path: string, method = "GET", body?: unknown, status = 200) {
    const res = await app.fetch(new Request("http://localhost/api" + path, { method, body: JSON.stringify(body) }));
    const text = await res.text();
    expect(text).not.toContain(secret);
    expect(res.status).toBe(status);
    return text.startsWith("data:") ? text : JSON.parse(text);
  }
  return {
    call,
    secret,
    get app() {
      return app;
    },
    get dir() {
      return dir;
    },
  };
}
