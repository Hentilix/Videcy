import { test, expect } from "bun:test";
import { fixture } from "./phase4-fixture";
const f = fixture(),
  { call } = f;
test("v1 namespace validation, theme references and reset isolation", async () => {
  const defaults = await call("/settings");
  expect(defaults.chat.selectionActions).toHaveLength(3);
  for (const [ns, patch] of Object.entries({
    ui: { fontFamily: "foo;url(x)" },
    chat: { maxTurnMinutes: -1 },
    themes: { darkPreset: "missing" },
    voice: { ttsApiKeySecret: "sk-invalid" },
    keybindings: { overrides: { missing: "Mod+H" } },
    tools: { unknown: false },
  }))
    await call("/settings/" + ns, "PUT", patch, 400);
  const path = "/settings/custom-themes",
    body = { name: "Paper", id: "paper", base: "light", colors: { accent: "#abc" } };
  await call(path, "POST", { ...body, colors: { accent: "#fff;url(x)" } }, 400);
  await call(path, "POST", body, 201);
  await call(path, "POST", body, 409);
  await call("/settings/themes", "PUT", { lightPreset: "paper" });
  await call(path + "/paper", "PUT", { name: "Paper II" });
  expect((await call("/settings/reset", "POST", { scope: "all" })).settings.customThemes[0].name).toBe("Paper II");
  await call("/settings/themes", "PUT", { lightPreset: "paper" });
  expect((await call(path + "/paper", "DELETE", {})).themes).toEqual(defaults.themes);
});
import artifacts from "../plugins/workspace-artifacts";
import { symlinkSync } from "node:fs";
import { Database } from "bun:sqlite";
test("project search skips binary, .git aliases and unrelated directories, checkout rejects options", async () => {
  await f.app.kernel.mountPlugin(artifacts);
  const base = "/ext/workspace-artifacts";
  await Bun.write(f.dir + "/plain.txt", "text\nneedle");
  await Bun.write(f.dir + "/binary", "\0needle");
  await Bun.write(f.dir + "/.git/hidden", "needle");
  symlinkSync(f.dir + "/.git/hidden", f.dir + "/alias");
  const result = await call(base + "/search?q=needle");
  expect(result.matches).toEqual([{ path: "plain.txt", line: 2, snippet: "needle" }]);
  await call(base + "/search?q=needle&cwd=/", "GET", undefined, 403);
  expect((await call(base + "/branches")).isGitRepo).toBe(false);
  await call(base + "/checkout", "POST", { branch: "--detach" }, 400);
});
test("groups and idle archive preserve sessions, pinned, favorite, running", async () => {
  const store = f.app.store;
  const ids = Array.from(
    { length: 4 },
    () => store.createSession({ backendId: "local:harness", cwd: f.dir, groupName: "tag" }).id,
  );
  store.updateSession(ids[1], { pinned: true });
  store.updateSession(ids[2], { favorite: true });
  const db = new Database(f.dir + "/test.db");
  db.run("UPDATE sessions SET updated_at=1");
  db.close();
  expect(store.archiveInactiveSessions(0, () => false)).toBe(0);
  expect(store.archiveInactiveSessions(7, (id) => id === ids[3])).toBe(1);
  expect(store.getSession(ids[0])?.archivedAt).toBeTruthy();
  expect((await call("/sessions/groups")).groups).toEqual([{ name: "tag", count: 3, archivedCount: 1 }]);
  expect((await call("/sessions/groups/tag", "PUT", { newName: "next" })).updated).toBe(4);
  expect((await call("/sessions/groups/next", "DELETE", {})).cleared).toBe(4);
  expect(store.listSessions({ archived: "all" })).toHaveLength(4);
  const path = "/sessions/" + ids[1] + "/suggestions";
  expect((await call(path, "POST", {})).suggestions).toEqual([]);
  await call("/settings/chat", "PUT", { quickReplySuggestions: true });
  expect((await call(path, "POST", {})).suggestions.length).toBeGreaterThanOrEqual(2);
});
