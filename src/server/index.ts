import { resolve } from "node:path";
import { createVidecyApp } from "./app";

const cwd = process.env.VIDECY_CWD ? resolve(process.env.VIDECY_CWD) : process.cwd();
const port = Number(process.env.PORT || process.env.VIDECY_PORT || 3840);
const pluginsDir = process.env.VIDECY_PLUGINS_DIR
  ? resolve(process.env.VIDECY_PLUGINS_DIR)
  : resolve(cwd, "plugins");
const dbPath = process.env.VIDECY_DB_PATH
  ? resolve(process.env.VIDECY_DB_PATH)
  : resolve(cwd, ".videcy/videcy.db");
const staticDir = resolve(cwd, "dist/web");

const app = await createVidecyApp({
  cwd,
  pluginsDir,
  dbPath,
  staticDir,
  watchPlugins: true,
});

const server = Bun.serve({
  port,
  hostname: "127.0.0.1",
  idleTimeout: 120,
  fetch: app.fetch,
});

console.log(`Videcy daemon listening on http://127.0.0.1:${server.port}`);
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
  process.stdin.resume();
  process.stdin.once("end", shutdown);
  process.stdin.once("close", shutdown);
}
