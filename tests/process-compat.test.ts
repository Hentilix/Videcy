import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { VidecyKernel } from "../src/core/kernel";
import { isPathInside, terminateProcessTree } from "../src/core/process";
import { createVidecyApp } from "../src/server/app";
import localSkillsPlugin from "../plugins/local-skills";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("isPathInside", () => {
  test("handles POSIX containment, sibling prefixes, and traversal", () => {
    expect(isPathInside("/srv/static", "/srv/static", "linux")).toBe(true);
    expect(isPathInside("/srv/static", "/srv/static/assets/app.js", "linux")).toBe(true);
    expect(isPathInside("/srv/static", "/srv/static/..hidden", "linux")).toBe(true);
    expect(isPathInside("/srv/static", "/srv/static-secret/key.txt", "linux")).toBe(false);
    expect(isPathInside("/srv/static", "/srv/static/../secret.txt", "linux")).toBe(false);
    expect(isPathInside("/srv/static", "/srv", "linux")).toBe(false);
  });

  test("handles Windows drive-letter casing, cross-drive, and sibling prefixes", () => {
    expect(isPathInside("C:\\Users\\Dev\\dist", "c:\\users\\dev\\dist\\index.html", "win32")).toBe(true);
    expect(isPathInside("C:\\Users\\Dev\\dist", "C:\\Users\\Dev\\dist\\assets\\app.js", "win32")).toBe(true);
    expect(isPathInside("C:\\Users\\Dev\\dist", "C:\\Users\\Dev\\dist2\\secret.txt", "win32")).toBe(false);
    expect(isPathInside("C:\\Users\\Dev\\dist", "C:\\Users\\Dev\\dist\\..\\secret.txt", "win32")).toBe(false);
    expect(isPathInside("C:\\Users\\Dev\\dist", "D:\\Users\\Dev\\dist\\index.html", "win32")).toBe(false);
  });
});

describe("terminateProcessTree", () => {
  test("rejects non-positive and non-integer PIDs safely", () => {
    expect(terminateProcessTree(0, true)).toBe(false);
    expect(terminateProcessTree(-1, true)).toBe(false);
    expect(terminateProcessTree(-999, false)).toBe(false);
    expect(terminateProcessTree(Number.NaN, true)).toBe(false);
    expect(terminateProcessTree(1.5, true)).toBe(false);
  });

  test("terminates a running child process and returns false once already exited", async () => {
    const proc = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 30000)"], {
      detached: true,
      stdout: "ignore",
      stderr: "ignore",
    });
    expect(terminateProcessTree(proc.pid, true)).toBe(true);
    await proc.exited;
    expect(terminateProcessTree(proc.pid, true)).toBe(false);
  });
});

describe("serveStatic path safety", () => {
  test("blocks sibling-prefix escape and falls back to index.html for directories", async () => {
    const root = makeTempDir("videcy-static-");
    const staticDir = join(root, "web");
    const siblingDir = join(root, "web-secret");
    const pluginsDir = join(root, "plugins");
    mkdirSync(join(staticDir, "subdir"), { recursive: true });
    mkdirSync(siblingDir, { recursive: true });
    mkdirSync(pluginsDir, { recursive: true });

    writeFileSync(join(staticDir, "index.html"), "<html>INDEX</html>");
    writeFileSync(join(staticDir, "app.js"), "console.log('ok');");
    writeFileSync(join(siblingDir, "leak.txt"), "TOP_SECRET");

    const app = await createVidecyApp({
      cwd: root,
      pluginsDir,
      dbPath: join(root, "videcy.db"),
      staticDir,
      watchPlugins: false,
    });

    try {
      const okFile = await app.fetch(new Request("http://127.0.0.1/app.js"));
      expect(okFile.status).toBe(200);
      expect(await okFile.text()).toBe("console.log('ok');");

      const dirFallback = await app.fetch(new Request("http://127.0.0.1/subdir"));
      expect(dirFallback.status).toBe(200);
      expect(await dirFallback.text()).toBe("<html>INDEX</html>");

      const siblingEscape = await app.fetch(new Request("http://127.0.0.1/%2e%2e/web-secret/leak.txt"));
      expect(siblingEscape.status).toBe(200);
      expect(await siblingEscape.text()).toBe("<html>INDEX</html>");

      const prevToken = process.env.VIDECY_INSTANCE_TOKEN;
      try {
        process.env.VIDECY_INSTANCE_TOKEN = "tok-regression-123";
        const healthWithToken = await (await app.fetch(new Request("http://127.0.0.1/api/health"))).json();
        expect(healthWithToken.ok).toBe(true);
        expect(healthWithToken.instanceToken).toBe("tok-regression-123");

        delete process.env.VIDECY_INSTANCE_TOKEN;
        const healthWithoutToken = await (await app.fetch(new Request("http://127.0.0.1/api/health"))).json();
        expect(healthWithoutToken.ok).toBe(true);
        expect("instanceToken" in healthWithoutToken).toBe(false);
      } finally {
        if (prevToken === undefined) delete process.env.VIDECY_INSTANCE_TOKEN;
        else process.env.VIDECY_INSTANCE_TOKEN = prevToken;
      }
    } finally {
      await app.close();
    }
  });
});

describe("local-skills Windows tilde expansion", () => {
  test("expands ~\\ prefix against homedir", async () => {
    const cwd = makeTempDir("videcy-skills-");
    const kernel = new VidecyKernel();
    await kernel.mountPlugin(localSkillsPlugin, undefined, {
      config: { dirs: ["~\\videcy-nonexistent-win-skills"] },
    });

    try {
      const cmd = kernel.listCommands().find((c) => c.name === "skills");
      expect(cmd).toBeDefined();
      const output = await cmd!.run("", { sessionId: "s1", cwd, kernel });
      expect(output).toContain(resolve(homedir(), "videcy-nonexistent-win-skills"));
    } finally {
      await kernel.disposeAll();
    }
  });
});
