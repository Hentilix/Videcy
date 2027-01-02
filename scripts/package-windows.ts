import { $ } from "bun";
import { createHash } from "node:crypto";
import fs, { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { crc32, deflateRawSync } from "node:zlib";
import { BUILTIN_PLUGIN_FILES } from "../src/core/plugin-host";

function isPackagePath(path: string) {
  return !(/^plugins\/[^/]+\//.test(path) || /[\\:\x00-\x1f]/.test(path) || path.split("/").some(part =>
    !part || /^(?:\.{1,2}|node_modules|\.videcy|\.git)$|^master\.key|\.(?:db|log)$/i.test(part)));
}

export function assertPackagePath(path: string) {
  if (!isPackagePath(path)) throw new Error(`Forbidden release path: ${path}`);
}

export function checkWindowsGUI(exe: Buffer) {
  if (exe.length < 64 || exe.toString("latin1", 0, 2) !== "MZ") throw new Error("Missing MZ header");
  const pe = exe.readUInt32LE(0x3c);
  const optional = pe + 24;
  if (pe < 64 || optional > exe.length || exe.readUInt32LE(pe) !== 0x4550 ||
      exe.readUInt16LE(pe + 4) !== 0x8664 || exe.readUInt16LE(pe + 20) < 70 ||
      optional + exe.readUInt16LE(pe + 20) > exe.length ||
      exe.readUInt16LE(optional) !== 0x20b || exe.readUInt16LE(optional + 68) !== 2) {
    throw new Error("Expected an x86-64 PE32+ Windows GUI executable");
  }
}

// Classic ZIP, no extras or data descriptors. Both headers share the same metadata.
export function makeZip(files: Map<string, Buffer>): Buffer {
  const local: Buffer[] = [], directory: Buffer[] = [];
  let offset = 0;
  for (const path of [...files.keys()].sort()) {
    assertPackagePath(path);
    const name = Buffer.from(path);
    const raw = files.get(path)!;
    const compressed = deflateRawSync(raw);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x0800, 6); // UTF-8
    header.writeUInt16LE(8, 8); // DEFLATE
    header.writeUInt16LE(((2026 - 1980) << 9) | (1 << 5) | 1, 12);
    header.writeUInt32LE(crc32(raw), 14);
    header.writeUInt32LE(compressed.length, 18);
    header.writeUInt32LE(raw.length, 22);
    header.writeUInt16LE(name.length, 26);
    local.push(header, name, compressed);

    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50);
    record.writeUInt16LE(20, 4);
    header.copy(record, 6, 4);
    record.writeUInt32LE(offset, 42);
    directory.push(record, name);
    offset += header.length + name.length + compressed.length;
  }
  const central = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(files.size, 8);
  end.writeUInt16LE(files.size, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, central, end]);
}

export function isAllowedReleaseFile(path: string) {
  return path.startsWith("dist/web/") || path.endsWith(".ts") || (path.startsWith("src/") && path.endsWith(".json"));
}

function collect(files: Map<string, Buffer>, path: string) {
  assertPackagePath(path);
  const stat = lstatSync(path);
  if (stat.isDirectory()) {
    for (const child of readdirSync(path)) collect(files, path + "/" + child);
  } else if (stat.isFile() && isAllowedReleaseFile(path)) {
    files.set(path, readFileSync(path));
  } else {
    throw new Error(`Unexpected release input: ${path}`);
  }
}

export function checkContents(files: Map<string, Buffer>) {
  checkWindowsGUI(files.get("Videcy.exe") ?? Buffer.alloc(0));
  for (const path of ["src/server/index.ts", "dist/web/index.html"]) {
    if (!files.get(path)?.length) throw new Error(`Missing ${path}`);
  }
  const names = [...files.keys()];
  const expectedPlugins = new Set([...BUILTIN_PLUGIN_FILES].map(name => `plugins/${name}`));
  const actualPlugins = new Set(names.filter(path => path.startsWith("plugins/")));
  const missingPlugins = [...expectedPlugins].filter(path => !actualPlugins.has(path)).sort();
  const extraPlugins = [...actualPlugins].filter(path => !expectedPlugins.has(path)).sort();
  if (missingPlugins.length || extraPlugins.length) {
    const details = [
      missingPlugins.length ? `missing: ${missingPlugins.join(", ")}` : "",
      extraPlugins.length ? `extra: ${extraPlugins.join(", ")}` : "",
    ].filter(Boolean);
    throw new Error(`Built-in plugin set mismatch (${details.join("; ")})`);
  }
  const scripts = names.filter(path => path.startsWith("dist/web/") && path.endsWith(".js"));
  for (const path of scripts) {
    if (files.get(path)!.length >= 500_000) throw new Error(`JS chunk exceeds budget: ${path}`);
  }
  let entryBytes = 0;
  for (const prefix of ["index", "vendor-react"]) {
    const entries = scripts.filter(path => path.startsWith(`dist/web/assets/${prefix}-`));
    if (!entries.length) throw new Error(`Missing ${prefix} bundle`);
    for (const path of entries) entryBytes += files.get(path)!.length;
  }
  if (entryBytes >= 500_000) throw new Error(`Entry exceeds budget: ${entryBytes}`);
  return { jsChunks: scripts.length, entryBytes };
}

function checksum(path: string, data: Buffer) {
  return createHash("sha256").update(data).digest("hex") + "  " + path + "\n";
}

function verifyRelease(dir: string) {
  const refuse = (path: string): never => {
    throw new Error(`无法确认发布目录中的文件归属，请先迁移或备份后再打包：${join(dir, path)}`);
  };
  const manifest = join(dir, "SHA256SUMS.txt");
  if (!lstatSync(dir).isDirectory() || !lstatSync(manifest, { throwIfNoEntry: false })?.isFile()) {
    refuse("SHA256SUMS.txt");
  }
  const sums = readFileSync(manifest, "utf8");
  const files: string[] = [];
  const dirs: string[] = [];
  function visit(parent: string) {
    const entries = readdirSync(join(dir, parent), { withFileTypes: true });
    if (!entries.length) refuse(parent);
    for (const entry of entries) {
      const path = parent + entry.name;
      if (path === "SHA256SUMS.txt") continue;
      if (!isPackagePath(path)) refuse(path);
      if (entry.isDirectory()) {
        visit(path + "/");
      } else if (entry.isFile() && sums.includes("  " + path + "\n")) {
        files.push(path);
      } else {
        refuse(path);
      }
    }
    dirs.push(parent);
  }
  visit("");
  const actual = files.sort().map(path => checksum(path, readFileSync(join(dir, path)))).join("");
  if (!actual || actual !== sums) refuse("SHA256SUMS.txt");
  return { files, dirs };
}

export function writeRelease(dir: string, files: Map<string, Buffer>) {
  const name = "videcy-win-x64";
  const out = join(dir, name);
  mkdirSync(dir, { recursive: true });
  const temp = mkdtempSync(join(dir, ".staging-"));
  const stage = join(temp, name);
  try {
    const sums = [...files.keys()].sort().map(path => checksum(path, files.get(path)!)).join("");
    const archive = new Map<string, Buffer>();
    for (const [path, data] of [...files, ["SHA256SUMS.txt", Buffer.from(sums)] as const]) {
      assertPackagePath(path);
      const target = join(stage, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, data);
      archive.set(name + "/" + path, data);
    }
    verifyRelease(stage);
    const zip = makeZip(archive);
    writeFileSync(stage + ".zip", zip);
    writeFileSync(stage + ".zip.sha256", checksum(name + ".zip", zip));

    // Never recursively delete a directory that may have been run in place.
    const previous = temp + ".previous";
    const old = lstatSync(out, { throwIfNoEntry: false }) && verifyRelease(out);
    const suffixes = [".zip", ".zip.sha256"];
    const backups: string[] = [];
    const undo: [string, string][] = [];
    const move = (from: string, to: string) => {
      fs.renameSync(from, to);
      undo.push([to, from]);
    };
    try {
      if (old) move(out, previous);
      for (const suffix of suffixes) {
        const target = out + suffix;
        const stat = lstatSync(target, { throwIfNoEntry: false });
        if (!stat) continue;
        if (!stat.isFile()) throw new Error(`Expected a regular release file: ${target}`);
        move(target, previous + suffix);
        backups.push(previous + suffix);
      }
      move(stage, out);
      for (const suffix of suffixes) move(stage + suffix, out + suffix);
    } catch (err) {
      const failures = [err];
      for (const [from, to] of undo.reverse()) {
        try {
          fs.renameSync(from, to);
        } catch (rollbackError) {
          failures.push(rollbackError);
        }
      }
      if (failures.length > 1) {
        throw new AggregateError(failures, `Release rollback incomplete. Check backups at ${previous}`);
      }
      throw err;
    }
    for (const backup of backups) unlinkSync(backup);
    if (old) {
      for (const path of [...old.files, "SHA256SUMS.txt"]) unlinkSync(join(previous, path));
      for (const path of old.dirs) rmdirSync(join(previous, path));
    }
  } finally {
    rmSync(temp, { recursive: true });
  }
}

if (import.meta.main) {
  process.chdir(join(import.meta.dir, ".."));
  await $`bun run build:exe`;
  const files = new Map<string, Buffer>();
  for (const dir of ["dist/web", "src/server", "src/core", "src/backends", "plugins"]) collect(files, dir);
  for (const path of ["package.json", "scripts/start-windows.ps1", "LICENSE", "README.md"]) {
    files.set(path, readFileSync(path));
  }
  files.set("Videcy.exe", readFileSync("dist/Videcy.exe"));
  console.log(checkContents(files));
  writeRelease("dist/release", files);
  console.log("Created dist/release/videcy-win-x64.zip");
}
