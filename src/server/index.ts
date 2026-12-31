import { resolve } from "node:path";
import { createVidecyApp } from "./app";

const cwd = process.env.VIDECY_CWD ? resolve(process.env.VIDECY_CWD) : process.cwd();
const port = Number(process.env.PORT || process.env.VIDECY_PORT || 3840);
const pluginsDir = process.env.VIDECY_PLUGINS_DIR
  ? resolve(process.env.VIDECY_PLUGINS_DIR)
  : resolve(cwd, "plugins");
const rawDb = process.env.VIDECY_DB_PATH?.trim();
const dbPath = rawDb === ":memory:" ? ":memory:" : rawDb ? resolve(rawDb) : resolve(cwd, ".videcy/videcy.db");
const staticDir = resolve(cwd, "dist/web");

let secretKeyMaterial: Buffer | undefined;
if (process.env.VIDECY_KEY_BOOTSTRAP === "stdin") {
  let line = "";
  while (!line.includes("\n")) {
    const chunk = process.stdin.read();
    if (chunk) line += chunk.toString();
    else {
      if (process.stdin.readableEnded) throw new Error("缺少桌面主密钥");
      await new Promise<void>((resolve) => {
        const ready = () => {
          process.stdin.off("end", ready);
          process.stdin.off("readable", ready);
          resolve();
        };
        process.stdin.once("readable", ready).once("end", ready);
      });
    }
    if (line.length > 256) throw new Error("无效的主密钥引导数据");
  }
  const match = /^\{"key":"([A-Za-z0-9+/]{43}=)"\}\r?\n$/.exec(line);
  if (!match) throw new Error("无效的主密钥引导数据");
  secretKeyMaterial = Buffer.from(match[1], "base64");
  delete process.env.VIDECY_KEY_BOOTSTRAP;
}
const bindHost = process.env.VIDECY_HOST?.trim() || undefined;
const app = await createVidecyApp({
  bindHost,
  ownPort: port,
  secretKeyMaterial,
  cwd,
  pluginsDir,
  dbPath,
  staticDir,
  watchPlugins: true,
});

secretKeyMaterial?.fill(0);
const server = Bun.serve({
  port,
  hostname: app.bindHost,
  idleTimeout: 120,
  fetch: app.fetch,
});

const host = app.bindHost.includes(":") ? "[" + app.bindHost + "]" : app.bindHost;
console.log(`Videcy daemon listening on http://${host}:${server.port}`);
if (app.remoteAccessActive) console.log("已启用远程访问，请在本机设置的网络页生成配对码。");
console.log(`Workspace: ${cwd}`);
console.log(`Plugins:   ${pluginsDir}`);

let shuttingDown = false;
const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  server.stop();
  try {
    await app.close();
  } catch (error) {
    console.error("Videcy shutdown failed:", error);
  } finally {
    process.exit(0);
  }
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

if (process.env.VIDECY_EXIT_ON_STDIN_EOF === "1") {
  if (process.stdin.readableEnded) void shutdown();
  process.stdin.resume();
  process.stdin.once("end", shutdown);
  process.stdin.once("close", shutdown);
}
