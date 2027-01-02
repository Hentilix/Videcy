import { expect, spyOn, test } from "bun:test";
import fs, { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { assertPackagePath, checkContents, checkWindowsGUI, isAllowedReleaseFile, makeZip, writeRelease } from "../scripts/package-windows";
import { BUILTIN_PLUGIN_FILES } from "../src/core/plugin-host";

test("ZIP uses sorted UTF-8 names, fixed DOS date, raw DEFLATE and matching central records", () => {
  const files = new Map([["资料.txt", Buffer.from("hello")], ["a.txt", Buffer.from("123456789")]]);
  const zip = makeZip(files);
  expect(zip.equals(makeZip(new Map([...files].reverse())))).toBe(true);
  const end = zip.length - 22;
  expect(zip.readUInt32LE(end)).toBe(0x06054b50);
  expect(zip.readUInt16LE(end + 10)).toBe(2);
  const start = zip.readUInt32LE(end + 16);
  let central = start, local = 0;
  for (const [name, crc] of [["a.txt", 0xcbf43926], ["资料.txt", 0x3610a686]] as const) {
    expect(zip.readUInt32LE(local)).toBe(0x04034b50);
    expect(zip.readUInt16LE(local + 6)).toBe(0x0800);
    expect(zip.readUInt16LE(local + 8)).toBe(8);
    expect(zip.readUInt16LE(local + 10)).toBe(0);
    expect(zip.readUInt16LE(local + 12)).toBe(0x5c21);
    expect(zip.readUInt32LE(local + 14)).toBe(crc);
    const size = zip.readUInt32LE(local + 18);
    const length = zip.readUInt16LE(local + 26);
    const data = local + 30 + length;
    expect(zip.toString("utf8", local + 30, data)).toBe(name);
    expect(inflateRawSync(zip.subarray(data, data + size))).toEqual(files.get(name)!);
    expect(zip.readUInt32LE(central)).toBe(0x02014b50);
    expect(zip.readUInt32LE(central + 42)).toBe(local);
    expect(zip.toString("utf8", central + 46, central + 46 + length)).toBe(name);
    central += 46 + length;
    local = data + size;
  }
  expect(local).toBe(start);
  expect(central).toBe(end);
});

test("release files reject private data, dependencies and unsafe paths", () => {
  assertPackagePath("src/server/index.ts");
  assertPackagePath("src/backends/acp-registry-snapshot.json");
  expect(isAllowedReleaseFile("src/backends/acp-registry-snapshot.json")).toBe(true);
  expect(isAllowedReleaseFile("src/server/index.ts")).toBe(true);
  expect(isAllowedReleaseFile("dist/web/index.html")).toBe(true);
  expect(isAllowedReleaseFile("plugins/extra.json")).toBe(false);
  expect(isAllowedReleaseFile("src/backends/notes.txt")).toBe(false);
  for (const path of ["node_modules/a", "x/.videcy/a", ".git/config", "a.DB", "data/app.log",
    "master.key.dpapi", "x/master.key", "/absolute", "../a", "a\\b", "C:/a", "a/../b", "plugins/nested/extra.ts"]) {
    expect(() => assertPackagePath(path)).toThrow();
  }
});

test("only x64 PE32+ GUI executables are accepted", () => {
  const exe = Buffer.alloc(512);
  exe.write("MZ");
  exe.writeUInt32LE(128, 60);
  exe.write("PE\0\0", 128);
  exe.writeUInt16LE(0x8664, 132);
  exe.writeUInt16LE(240, 148);
  exe.writeUInt16LE(0x20b, 152);
  exe.writeUInt16LE(2, 220);
  checkWindowsGUI(exe);
  for (const offset of [0, 60, 128, 132, 148, 152, 220]) {
    const bad = Buffer.from(exe);
    bad.writeUInt16LE(3, offset);
    expect(() => checkWindowsGUI(bad)).toThrow();
  }
  expect(() => checkWindowsGUI(exe.subarray(0, 100))).toThrow();
});

test("checkContents enforces exact built-in plugin filename set", () => {
  const makeValidReleaseFiles = () => {
    const exe = Buffer.alloc(512);
    exe.write("MZ");
    exe.writeUInt32LE(128, 60);
    exe.write("PE\0\0", 128);
    exe.writeUInt16LE(0x8664, 132);
    exe.writeUInt16LE(240, 148);
    exe.writeUInt16LE(0x20b, 152);
    exe.writeUInt16LE(2, 220);
    const files = new Map<string, Buffer>([
      ["Videcy.exe", exe],
      ["src/server/index.ts", Buffer.from("export {};\n")],
      ["dist/web/index.html", Buffer.from("<!doctype html>")],
      ["dist/web/assets/index-abc.js", Buffer.from("console.log(1);")],
      ["dist/web/assets/vendor-react-abc.js", Buffer.from("console.log(2);")],
    ]);
    for (const name of BUILTIN_PLUGIN_FILES) {
      files.set(`plugins/${name}`, Buffer.from("export default {};\n"));
    }
    return files;
  };

  const valid = makeValidReleaseFiles();
  expect(checkContents(valid)).toEqual({ jsChunks: 2, entryBytes: 30 });

  const [target] = [...BUILTIN_PLUGIN_FILES].sort();

  const replaced = makeValidReleaseFiles();
  replaced.delete(`plugins/${target}`);
  replaced.set("plugins/replacement.ts", Buffer.from("export default {};\n"));
  expect(replaced.size).toBe(valid.size);
  expect(() => checkContents(replaced)).toThrow(
    `Built-in plugin set mismatch (missing: plugins/${target}; extra: plugins/replacement.ts)`,
  );

  const missing = makeValidReleaseFiles();
  missing.delete(`plugins/${target}`);
  expect(() => checkContents(missing)).toThrow(`Built-in plugin set mismatch (missing: plugins/${target})`);

  const extra = makeValidReleaseFiles();
  extra.set("plugins/extra-plugin.ts", Buffer.from("export default {};\n"));
  expect(() => checkContents(extra)).toThrow("Built-in plugin set mismatch (extra: plugins/extra-plugin.ts)");

  const nested = makeValidReleaseFiles();
  nested.set("plugins/nested/extra.ts", Buffer.from("export default {};\n"));
  expect(() => checkContents(nested)).toThrow("Built-in plugin set mismatch (extra: plugins/nested/extra.ts)");

  const nonTs = makeValidReleaseFiles();
  nonTs.set("plugins/extra.js", Buffer.from("export default {};\n"));
  expect(() => checkContents(nonTs)).toThrow("Built-in plugin set mismatch (extra: plugins/extra.js)");
});

test("repack replaces clean outputs but preserves user data and the last archive on refusal", () => {
  const dir = mkdtempSync(join(tmpdir(), "videcy-repack-"));
  const out = join(dir, "videcy-win-x64");
  const build = (content: string) => writeRelease(dir, new Map([["src/server/index.ts", Buffer.from(content)]]));
  try {
    build("v1");
    build("v2");
    const archive = readFileSync(out + ".zip");
    const manifest = readFileSync(join(out, "SHA256SUMS.txt"));
    const listing = readdirSync(dir).sort();
    const entry = join(out, "src/server/index.ts");
    expect(readFileSync(entry, "utf8")).toBe("v2");
    for (const path of [".videcy/videcy.db", "custom.db", "master.key.dpapi", "src/note.txt", "src/server/index.ts", "SHA256SUMS.txt"]) {
      const target = join(out, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, "user data");
      expect(() => build("v3")).toThrow(/备份/);
      expect(readFileSync(target, "utf8")).toBe("user data");
      expect(readFileSync(out + ".zip")).toEqual(archive);
      expect(readdirSync(dir).sort()).toEqual(listing);
      if (path.startsWith(".videcy/")) rmSync(dirname(target), { recursive: true });
      else if (target === entry) writeFileSync(entry, "v2");
      else if (path === "SHA256SUMS.txt") writeFileSync(target, manifest);
      else rmSync(target);
    }
    rmSync(join(out, "SHA256SUMS.txt"));
    expect(() => build("v3")).toThrow(/备份/);
    expect(readFileSync(entry, "utf8")).toBe("v2");
  } finally {
    rmSync(dir, { recursive: true });
  }
});

for (const suffix of [".zip", ".zip.sha256"]) {
  test(`failed ${suffix} installation restores the complete previous release`, () => {
    const dir = mkdtempSync(join(tmpdir(), "videcy-rollback-"));
    const out = join(dir, "videcy-win-x64");
    const build = (version: string) => writeRelease(dir, new Map([["entry.ts", Buffer.from(version)]]));
    const snapshot = () => [
      readFileSync(join(out, "entry.ts")),
      readFileSync(join(out, "SHA256SUMS.txt")),
      readFileSync(out + ".zip"),
      readFileSync(out + ".zip.sha256"),
    ];
    try {
      build("old");
      const before = snapshot();
      const listing = readdirSync(dir).sort();
      const rename = fs.renameSync;
      const busy = Object.assign(new Error("release file busy"), { code: "EBUSY" });
      let failed = false;
      const spy = spyOn(fs, "renameSync").mockImplementation((from, to) => {
        if (!failed && to === out + suffix) {
          failed = true;
          throw busy;
        }
        rename(from, to);
      });
      try {
        expect(() => build("new")).toThrow(busy);
      } finally {
        spy.mockRestore();
      }
      expect(failed).toBe(true);
      expect(snapshot()).toEqual(before);
      expect(readdirSync(dir).sort()).toEqual(listing);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
}
