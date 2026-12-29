import { expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createVidecyApp } from "../src/server/app";

export async function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), "videcy-p2-"));
  const dbPath = join(cwd, "test.db");
  const options = { cwd, dbPath, pluginsDir: join(cwd, "plugins"), watchPlugins: false };
  const app = await createVidecyApp(options);
  const secret = crypto.randomUUID();
  async function call(path: string, method = "GET", body?: unknown, status = 200) {
    const res = await app.fetch(new Request("http://localhost/api/" + path, { method, body: JSON.stringify(body) }));
    const text = await res.text();
    expect(text.includes(secret)).toBe(false);
    expect(res.status).toBe(status);
    return text.startsWith("data:") ? text : JSON.parse(text);
  }
  return {
    app,
    call,
    secret,
    options,
    create: (id = "api:sample", patch = {}) =>
      call(
        "settings/providers",
        "POST",
        { id, baseUrl: "https://example.invalid/v1", defaultModel: "m", requireApiKey: false, ...patch },
        201,
      ),
    session: async (backendId = "api:sample") =>
      (await call("sessions", "POST", { backendId }, 201)).session.id as string,
    run: (id: string, prompt = "hello", extra = {}) => call("sessions/" + id + "/run", "POST", { prompt, ...extra }),
    async [Symbol.asyncDispose]() {
      await app.close();
      rmSync(cwd, { recursive: true, force: true });
    },
  };
}
export const completion = (content: string) => Response.json({ choices: [{ message: { content } }] });
