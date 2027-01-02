import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { deflateRawSync, gzipSync } from "node:zlib";
import {
  AcpIdlePool,
  createAcpBackend,
  detectImageMimeFromBase64,
  type AcpMcpServerInput,
  type AcpPermissionDecision,
  type AcpPermissionRequest,
} from "../src/backends/acp-backend";
import {
  extractTarGzSafe,
  extractZipSafe,
  getAcpBinaryPlatform,
  getManagedBinaryStatus,
  installManagedBinary,
  resolveInstalledManagedBinary,
  uninstallManagedBinary,
} from "../src/backends/acp-binary-manager";
import {
  clearAcpCache,
  getAcpCacheDir,
  resolveAcpLaunch,
  resolveHandshakeTimeoutMs,
  unwrapWindowsExeShim,
} from "../src/backends/acp-launcher";
import { applyQuirkEnv, detectDeprecatedPackage, identifyAcpQuirkKind, isAuthError } from "../src/backends/acp-quirks";
import {
  buildRegistryCatalog,
  loadAcpRegistry,
  parseAcpRegistryDocument,
  toAcpProviderPatchFromRegistry,
} from "../src/backends/acp-registry";
import { SessionStore } from "../src/core/store";
import type { ImageAttachment, RunRequest, UnifiedEvent } from "../src/core/types";
import { createVidecyApp } from "../src/server/app";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "videcy-acp-upgrade-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function baseReq(overrides: Partial<RunRequest> = {}): RunRequest {
  return {
    sessionId: "sess-1",
    backendId: "acp:test",
    cwd: dir,
    prompt: "hello",
    systemPrompt: "",
    history: [],
    signal: new AbortController().signal,
    ...overrides,
  };
}

function buildTarGz(entries: Array<{ name: string; content?: string | Uint8Array; typeFlag?: string; mode?: number }>): Uint8Array {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const data = entry.content === undefined ? Buffer.alloc(0) : Buffer.from(entry.content);
    const header = Buffer.alloc(512, 0);
    header.write(entry.name, 0, Math.min(100, Buffer.byteLength(entry.name)), "utf8");
    header.write((entry.mode ?? 0o755).toString(8).padStart(7, "0") + "\0", 100, 8, "ascii");
    header.write("0000000\0", 108, 8, "ascii");
    header.write("0000000\0", 116, 8, "ascii");
    header.write(data.length.toString(8).padStart(11, "0") + "\0", 124, 12, "ascii");
    header.write("00000000000\0", 136, 12, "ascii");
    header.fill(0x20, 148, 156);
    header.write(entry.typeFlag ?? "0", 156, 1, "ascii");
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += header[i]!;
    header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
    blocks.push(header);
    if (data.length) {
      blocks.push(data);
      const pad = (512 - (data.length % 512)) % 512;
      if (pad) blocks.push(Buffer.alloc(pad, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(blocks));
}

function buildZip(entries: Array<{ name: string; content: string | Uint8Array; symlink?: boolean; compressed?: boolean }>): Uint8Array {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const raw = Buffer.from(entry.content);
    const useDeflate = entry.compressed !== false;
    const payload = useDeflate ? deflateRawSync(raw) : raw;
    const method = useDeflate ? 8 : 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x031e, 4); // Unix
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    const unixAttr = entry.symlink ? (0o120777 << 16) >>> 0 : (0o100755 << 16) >>> 0;
    central.writeUInt32LE(unixAttr, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + payload.length;
  }

  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

// ============================================================================
// P0: Zero-preinstall launcher, deprecated codex-acp skip, cache isolation, env cleanup
// ============================================================================

test("P0: launcher prefers local PATH, skips deprecated @zed-industries/codex-acp, falls back to npx then bunx with isolated cache", () => {
  const dataDir = join(dir, "data");
  const env = { PATH: "/usr/local/bin:/usr/bin", HOME: dir };

  // 1. Local hit wins when non-deprecated
  const localFiles = new Set(["/usr/local/bin/codex-acp", "/usr/bin/npx"]);
  const localRes = resolveAcpLaunch(
    {
      id: "acp:codex",
      command: "codex-acp",
      defaultCommand: "codex-acp",
      npxPackage: "@agentclientprotocol/codex-acp@latest",
      deprecatedPackages: ["@zed-industries/codex-acp"],
    },
    {
      platform: "linux",
      env,
      dataDir,
      isExecutable: (p) => localFiles.has(p),
      realpath: (p) => p,
      readFile: () => "#!/usr/bin/env node\n// @agentclientprotocol/codex-acp\n",
    },
  );
  expect(localRes).toMatchObject({
    launcher: "local",
    command: "/usr/local/bin/codex-acp",
    source: "/usr/local/bin/codex-acp",
    isColdFallback: false,
  });
  expect(resolveHandshakeTimeoutMs(localRes)).toBe(25_000);

  // 2. Deprecated @zed-industries/codex-acp is skipped with diagnostic and falls back to npx
  const deprecatedRes = resolveAcpLaunch(
    {
      id: "acp:codex",
      command: "codex-acp",
      defaultCommand: "codex-acp",
      npxPackage: "@agentclientprotocol/codex-acp@latest",
      deprecatedPackages: ["@zed-industries/codex-acp"],
    },
    {
      platform: "linux",
      env,
      dataDir,
      isExecutable: (p) => localFiles.has(p),
      realpath: () => "/usr/local/lib/node_modules/@zed-industries/codex-acp/bin/codex-acp.js",
      readFile: () => "",
    },
  );
  expect(deprecatedRes).toMatchObject({
    launcher: "npx",
    command: "/usr/bin/npx",
    args: ["-y", "@agentclientprotocol/codex-acp@latest"],
    source: "@agentclientprotocol/codex-acp@latest",
    isColdFallback: true,
  });
  expect(deprecatedRes!.diagnostics[0]).toContain("@zed-industries/codex-acp");
  expect(deprecatedRes!.env.npm_config_cache).toBe(getAcpCacheDir(dataDir));
  expect(deprecatedRes!.env.NPM_CONFIG_CACHE).toBe(getAcpCacheDir(dataDir));
  expect(resolveHandshakeTimeoutMs(deprecatedRes)).toBe(90_000);

  // 3. When npx is missing, falls back to bunx with isolated cache
  const bunxOnly = new Set(["/usr/bin/bunx"]);
  const bunxRes = resolveAcpLaunch(
    {
      id: "acp:gemini",
      command: "gemini",
      defaultCommand: "gemini",
      args: ["--experimental-acp"],
      npxPackage: "@google/gemini-cli",
      npxArgs: ["--experimental-acp"],
    },
    {
      platform: "linux",
      env,
      dataDir,
      isExecutable: (p) => bunxOnly.has(p),
    },
  );
  expect(bunxRes).toMatchObject({
    launcher: "bunx",
    command: "/usr/bin/bunx",
    args: ["@google/gemini-cli", "--experimental-acp"],
    isColdFallback: true,
  });
  expect(bunxRes!.env.BUN_INSTALL_CACHE_DIR).toBe(getAcpCacheDir(dataDir));

  // 4. Explicit missing custom override does NOT silently fall back to npx
  const missingOverride = resolveAcpLaunch(
    {
      id: "acp:codex",
      command: "/custom/missing/codex-acp",
      defaultCommand: "codex-acp",
      npxPackage: "@agentclientprotocol/codex-acp@latest",
    },
    {
      platform: "linux",
      env,
      dataDir,
      isExecutable: (p) => localFiles.has(p),
    },
  );
  expect(missingOverride).toBeNull();

  // 5. Cache clear removes old files and recreates isolated cache dir
  const cacheDir = getAcpCacheDir(dataDir);
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(join(cacheDir, "stale.tmp"), "bad");
  const cleared = clearAcpCache(dataDir);
  expect(cleared.cleared).toBe(true);
  expect(existsSync(cacheDir)).toBe(true);
  expect(existsSync(join(cacheDir, "stale.tmp"))).toBe(false);
});

test("P0: Windows .cmd shim unwraps native .exe, and quirks clean nested Claude env vars", () => {
  const winFiles = new Set([
    "C:\\Users\\dev\\AppData\\Roaming\\npm\\codex-acp.cmd",
    "C:\\Users\\dev\\AppData\\Roaming\\npm\\node_modules\\@agentclientprotocol\\codex-acp\\bin\\codex-acp.exe",
  ]);
  const unwrapped = unwrapWindowsExeShim("C:\\Users\\dev\\AppData\\Roaming\\npm\\codex-acp.cmd", {
    platform: "win32",
    isFile: (p) => winFiles.has(p),
    readFile: () => '@ECHO off\r\n"%dp0%\\node_modules\\@agentclientprotocol\\codex-acp\\bin\\codex-acp.exe" %*\r\n',
  });
  expect(unwrapped).toBe(
    "C:\\Users\\dev\\AppData\\Roaming\\npm\\node_modules\\@agentclientprotocol\\codex-acp\\bin\\codex-acp.exe",
  );

  expect(
    detectDeprecatedPackage("C:\\Users\\dev\\AppData\\Roaming\\npm\\codex-acp.cmd", ["@zed-industries/codex-acp"], {
      readFile: () => '"%dp0%\\node_modules\\@zed-industries\\codex-acp\\bin\\codex-acp.js"',
      realpath: (p) => p,
      exists: () => false,
    })?.packageName,
  ).toBe("@zed-industries/codex-acp");

  const claudeEnv = applyQuirkEnv(
    identifyAcpQuirkKind({ id: "acp:claude", command: "claude-code-acp" }),
    {
      PATH: "/usr/bin",
      CLAUDECODE: "1",
      CLAUDE_CODE_ENTRYPOINT: "cli",
      CLAUDE_CODE_SSE_PORT: "9999",
      KEEP_ME: "yes",
    },
  );
  expect(claudeEnv.CLAUDECODE).toBeUndefined();
  expect(claudeEnv.CLAUDE_CODE_ENTRYPOINT).toBeUndefined();
  expect(claudeEnv.CLAUDE_CODE_SSE_PORT).toBeUndefined();
  expect(claudeEnv.KEEP_ME).toBe("yes");

  const agyEnv = applyQuirkEnv(identifyAcpQuirkKind({ id: "acp:agy", command: "agy" }), { PATH: "/usr/bin" });
  expect(agyEnv.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true");
});

// ============================================================================
// P1: Interactive permissions, session resume/load & warm reuse, images, MCP, config fallback
// ============================================================================

test("P1: interactive permission policy matrix (ask allow_once/allow_always/reject/cancel, allow_all, deny_all, untrusted fail-closed)", async () => {
  const permAgent = join(dir, "perm-agent.ts");
  const logFile = join(dir, "perm.log");
  writeFileSync(
    permAgent,
    String.raw`
    import { appendFileSync, writeFileSync } from "node:fs";
    import { createInterface } from "node:readline";
    const LOG = process.env.LOG!;
    writeFileSync(LOG, "");
    const send = frame => console.log(JSON.stringify({ jsonrpc: "2.0", ...frame }));
    let pendingCount = 0;
    for await (const line of createInterface({ input: process.stdin })) {
      const msg = JSON.parse(line);
      appendFileSync(LOG, line + "\n");
      if (msg.method === "initialize") send({ id: msg.id, result: { protocolVersion: 1 } });
      else if (msg.method === "session/new") send({ id: msg.id, result: { sessionId: "s-perm" } });
      else if (msg.method === "session/prompt") {
        const count = Number(process.env.REQ_COUNT || "1");
        pendingCount = count;
        const options = [
          { optionId: "opt-once", name: "Allow once", kind: "allow_once" },
          { optionId: "opt-always", name: "Always allow", kind: "allow_always" },
          { optionId: "opt-reject", name: "Reject", kind: "reject_once" },
        ];
        for (let i = 1; i <= count; i++) {
          send({
            id: 100 + i,
            method: "session/request_permission",
            params: { toolCall: { name: "shell", title: "Run command", rawInput: { cmd: "echo " + i } }, options },
          });
        }
      } else if (typeof msg.id === "number" && msg.id >= 100) {
        pendingCount--;
        if (pendingCount === 0) send({ id: 3, result: { stopReason: "end_turn" } });
      }
    }
    `,
  );

  const readOutcomes = () =>
    readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l))
      .filter((m) => typeof m.id === "number" && m.id >= 100)
      .map((m) => m.result?.outcome);

  // 1. ask + allow_always caches for subsequent identical tool requests in same session
  let askCalls = 0;
  const askBackend = createAcpBackend({
    id: "acp:perm",
    name: "Perm",
    description: "",
    command: process.execPath,
    args: [permAgent],
    env: { LOG: logFile, REQ_COUNT: "2" },
    permissionPolicy: "ask",
    requestPermission: async (req: AcpPermissionRequest): Promise<AcpPermissionDecision> => {
      askCalls++;
      expect(req.title).toBe("Run command");
      return { outcome: "selected", optionId: "opt-always", kind: "allow_always" };
    },
  });
  await askBackend.run(baseReq(), () => {});
  expect(askCalls).toBe(1);
  expect(readOutcomes()).toEqual([
    { outcome: "selected", optionId: "opt-always" },
    { outcome: "selected", optionId: "opt-always" },
  ]);

  // 2. allow_all auto-approves without prompting
  let allowAllPrompts = 0;
  const allowAllBackend = createAcpBackend({
    id: "acp:perm",
    name: "Perm",
    description: "",
    command: process.execPath,
    args: [permAgent],
    env: { LOG: logFile, REQ_COUNT: "1" },
    permissionPolicy: "allow_all",
    requestPermission: async () => {
      allowAllPrompts++;
      return { outcome: "cancelled" };
    },
  });
  await allowAllBackend.run(baseReq(), () => {});
  expect(allowAllPrompts).toBe(0);
  expect(readOutcomes()).toEqual([{ outcome: "selected", optionId: "opt-once" }]);

  // 3. deny_all rejects without prompting
  const denyAllBackend = createAcpBackend({
    id: "acp:perm",
    name: "Perm",
    description: "",
    command: process.execPath,
    args: [permAgent],
    env: { LOG: logFile, REQ_COUNT: "1" },
    permissionPolicy: "deny_all",
    requestPermission: async () => ({ outcome: "selected", optionId: "opt-once", kind: "allow_once" }),
  });
  await denyAllBackend.run(baseReq(), () => {});
  expect(readOutcomes()).toEqual([{ outcome: "selected", optionId: "opt-reject" }]);

  // 4. Untrusted workspace forces fail-closed even when policy is allow_all
  const untrustedBackend = createAcpBackend({
    id: "acp:perm",
    name: "Perm",
    description: "",
    command: process.execPath,
    args: [permAgent],
    env: { LOG: logFile, REQ_COUNT: "1" },
    permissionPolicy: "allow_all",
    isWorkspaceUntrusted: () => true,
  });
  await untrustedBackend.run(baseReq(), () => {});
  expect(readOutcomes()).toEqual([{ outcome: "selected", optionId: "opt-reject" }]);

  // 5. Cancelled/aborted permission returns cancelled without leaking
  let settledOnAbort = false;
  const cancelBackend = createAcpBackend({
    id: "acp:perm",
    name: "Perm",
    description: "",
    command: process.execPath,
    args: [permAgent],
    env: { LOG: logFile, REQ_COUNT: "1" },
    permissionPolicy: "ask",
    requestPermission: (req) =>
      new Promise<AcpPermissionDecision>((resolveDecision) => {
        req.signal.addEventListener(
          "abort",
          () => {
            settledOnAbort = true;
            resolveDecision({ outcome: "cancelled" });
          },
          { once: true },
        );
      }),
  });
  const ac = new AbortController();
  const runPromise = cancelBackend.run(baseReq({ signal: ac.signal }), () => {});
  await Bun.sleep(150);
  ac.abort();
  await runPromise;
  expect(settledOnAbort).toBe(true);
});

test("P1: session/resume, session/load, fallback to session/new on error, and warm AcpIdlePool reuse without recreating session", async () => {
  const resumeAgent = join(dir, "resume-agent.ts");
  const logFile = join(dir, "resume.log");
  writeFileSync(
    resumeAgent,
    String.raw`
    import { appendFileSync } from "node:fs";
    import { createInterface } from "node:readline";
    const LOG = process.env.LOG!;
    const CAP = process.env.CAP || "resume";
    const FAIL_RESUME = process.env.FAIL_RESUME === "1";
    const send = frame => console.log(JSON.stringify({ jsonrpc: "2.0", ...frame }));
    let counter = 0;
    for await (const line of createInterface({ input: process.stdin })) {
      const msg = JSON.parse(line);
      appendFileSync(LOG, JSON.stringify({ pid: process.pid, method: msg.method, params: msg.params }) + "\n");
      if (msg.method === "initialize") {
        const agentCapabilities = CAP === "resume"
          ? { sessionCapabilities: { resume: {} } }
          : CAP === "load"
            ? { loadSession: true }
            : {};
        send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities } });
      } else if (msg.method === "session/new") {
        counter++;
        send({ id: msg.id, result: { sessionId: "remote-" + process.pid + "-" + counter } });
      } else if (msg.method === "session/resume" || msg.method === "session/load") {
        if (FAIL_RESUME) {
          send({ id: msg.id, error: { code: -32002, message: "Session not found" } });
        } else {
          if (msg.method === "session/load") {
            // Historical replay update during session/load must NOT leak into new turn text
            send({ method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OLD_REPLAY" } } } });
          }
          send({ id: msg.id, result: { sessionId: msg.params.sessionId } });
        }
      } else if (msg.method === "session/prompt") {
        send({ method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "NEW_REPLY" } } } });
        send({ id: msg.id, result: { stopReason: "end_turn" } });
      }
    }
    `,
  );

  const store = new SessionStore(join(dir, "sessions.db"));
  const sessionState = {
    get: (sid: string, bid: string, cwd: string) => store.getAcpSessionId(sid, bid, cwd),
    set: (sid: string, bid: string, cwd: string, aid: string) => store.setAcpSessionId(sid, bid, cwd, aid),
    clear: (sid: string, bid: string, cwd: string) => {
      store.deleteAcpSessionId(sid, bid, cwd);
    },
  };
  const readLog = () =>
    readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));

  try {
    const history = [
      { id: "m1", sessionId: "s-chat", role: "user" as const, content: "old-question", createdAt: 1 },
      { id: "m2", sessionId: "s-chat", role: "assistant" as const, content: "old-answer", createdAt: 2 },
    ];

    // 1. Cold turn 1 creates session/new and persists agentSessionId
    const b1 = createAcpBackend({
      id: "acp:resume",
      name: "Resume",
      description: "",
      command: process.execPath,
      args: [resumeAgent],
      env: { LOG: logFile, CAP: "resume" },
      sessionState,
    });
    await b1.run(baseReq({ sessionId: "s-chat", backendId: "acp:resume", prompt: "turn1" }), () => {});
    const savedId = store.getAcpSessionId("s-chat", "acp:resume", resolve(dir));
    expect(savedId).toBeTruthy();

    // 2. Cold turn 2 calls session/resume and sends ONLY current user prompt (no history replay)
    writeFileSync(logFile, "");
    await b1.run(baseReq({ sessionId: "s-chat", backendId: "acp:resume", prompt: "turn2", history }), () => {});
    const resumeCalls = readLog();
    expect(resumeCalls.map((c) => c.method)).toEqual(["initialize", "session/resume", "session/prompt"]);
    expect(resumeCalls[1].params.sessionId).toBe(savedId);
    expect(resumeCalls[2].params.prompt[0].text).toBe("turn2");
    expect(resumeCalls[2].params.prompt[0].text).not.toContain("old-question");

    // 3. Cold turn with loadSession capability uses session/load and ignores historical replay updates
    writeFileSync(logFile, "");
    const bLoad = createAcpBackend({
      id: "acp:resume",
      name: "Load",
      description: "",
      command: process.execPath,
      args: [resumeAgent],
      env: { LOG: logFile, CAP: "load" },
      sessionState,
    });
    let receivedText = "";
    await bLoad.run(baseReq({ sessionId: "s-chat", backendId: "acp:resume", prompt: "turn3", history }), (ev) => {
      if (ev.type === "text_delta") receivedText += ev.text;
    });
    expect(readLog().map((c) => c.method)).toEqual(["initialize", "session/load", "session/prompt"]);
    expect(receivedText).toBe("NEW_REPLY");

    // 4. Resume failure falls back to session/new + full history replay and updates mapping
    writeFileSync(logFile, "");
    const bFallback = createAcpBackend({
      id: "acp:resume",
      name: "Fallback",
      description: "",
      command: process.execPath,
      args: [resumeAgent],
      env: { LOG: logFile, CAP: "resume", FAIL_RESUME: "1" },
      sessionState,
    });
    await bFallback.run(baseReq({ sessionId: "s-chat", backendId: "acp:resume", prompt: "turn4", history }), () => {});
    const fbCalls = readLog();
    expect(fbCalls.map((c) => c.method)).toEqual(["initialize", "session/resume", "session/new", "session/prompt"]);
    expect(fbCalls[3].params.prompt[0].text).toContain("old-question");
    expect(fbCalls[3].params.prompt[0].text).toContain("turn4");
    const updatedId = store.getAcpSessionId("s-chat", "acp:resume", resolve(dir));
    expect(updatedId).toBeTruthy();
    expect(updatedId).not.toBe(savedId);

    // 5. Warm AcpIdlePool reuse skips session/new AND session/resume, going directly to session/prompt
    writeFileSync(logFile, "");
    const pool = new AcpIdlePool();
    const bWarm = createAcpBackend({
      id: "acp:warm",
      name: "Warm",
      description: "",
      command: process.execPath,
      args: [resumeAgent],
      env: { LOG: logFile, CAP: "resume" },
      pool,
      sessionState,
      resolvePoolPolicy: () => ({
        acpIdleSleepEnabled: false,
        acpIdleTimeoutMinutes: 5,
        acpMaxIdleSessions: 2,
        codexEphemeralChats: false,
      }),
    });
    try {
      await bWarm.run(baseReq({ sessionId: "s-warm", backendId: "acp:warm", prompt: "w1" }), () => {});
      await bWarm.run(baseReq({ sessionId: "s-warm", backendId: "acp:warm", prompt: "w2", history }), () => {});
      const warmCalls = readLog();
      expect(warmCalls.map((c) => c.method)).toEqual(["initialize", "session/new", "session/prompt", "session/prompt"]);
      expect(warmCalls[0].pid).toBe(warmCalls[3].pid);
      expect(warmCalls[3].params.prompt[0].text).toBe("w2");
    } finally {
      await pool.close();
    }
  } finally {
    store.close();
  }
});

test("P1: multimodal image MIME self-healing, unsupported image downgrade, MCP capability filtering, authenticate, and non-auth config fallback", async () => {
  const capAgent = join(dir, "cap-agent.ts");
  const logFile = join(dir, "cap.log");
  writeFileSync(
    capAgent,
    String.raw`
    import { appendFileSync, writeFileSync } from "node:fs";
    import { createInterface } from "node:readline";
    const LOG = process.env.LOG!;
    writeFileSync(LOG, "");
    const send = frame => console.log(JSON.stringify({ jsonrpc: "2.0", ...frame }));
    for await (const line of createInterface({ input: process.stdin })) {
      const msg = JSON.parse(line);
      appendFileSync(LOG, line + "\n");
      if (msg.method === "initialize") {
        send({
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentCapabilities: {
              promptCapabilities: { image: process.env.IMG === "1" },
              mcpCapabilities: { http: process.env.MCP_HTTP === "1", sse: process.env.MCP_SSE === "1" },
            },
            authMethods: process.env.AUTH_METHOD ? [{ id: "openai-api-key", name: "OpenAI API Key" }] : [],
          },
        });
      } else if (msg.method === "authenticate") {
        send({ id: msg.id, result: {} });
      } else if (msg.method === "session/new") {
        send({
          id: msg.id,
          result: {
            sessionId: "s-cap",
            configOptions: [{ id: "model", category: "model", type: "select", options: [{ value: "m-ok" }] }],
          },
        });
      } else if (msg.method === "session/set_config_option") {
        if (process.env.CONFIG_ERR === "invalid") {
          send({ id: msg.id, error: { code: -32602, message: "Unknown model value" } });
        } else if (process.env.CONFIG_ERR === "auth") {
          send({ id: msg.id, error: { code: -32000, message: "Authentication required" } });
        } else {
          send({ id: msg.id, result: {} });
        }
      } else if (msg.method === "session/prompt") {
        send({ id: msg.id, result: { stopReason: "end_turn" } });
      }
    }
    `,
  );

  // Magic bytes verification: JPEG bytes mislabeled as image/png -> healed to image/jpeg
  const jpegBase64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]).toString("base64");
  const pngBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64");
  expect(detectImageMimeFromBase64(jpegBase64, "image/png")).toBe("image/jpeg");
  expect(detectImageMimeFromBase64(pngBase64, "image/jpeg")).toBe("image/png");

  const attachment: ImageAttachment = {
    id: "img1",
    name: "photo.png",
    mimeType: "image/png",
    size: 8,
    dataUrl: `data:image/png;base64,${jpegBase64}`,
  };

  const mcpServers: AcpMcpServerInput[] = [
    { name: "local-stdio", transport: "stdio", command: "node", args: ["srv.js"], env: { K: "V" } },
    { name: "remote-http", transport: "http", url: "https://mcp.example.com/http", headers: { X: "1" } },
    { name: "remote-sse", transport: "sse", url: "https://mcp.example.com/sse", headers: { Y: "2" } },
  ];

  // 1. Image supported + HTTP MCP supported (SSE NOT supported) + authenticate + non-auth model config fallback
  const events: UnifiedEvent[] = [];
  const backend1 = createAcpBackend({
    id: "acp:cap",
    name: "Cap",
    description: "",
    command: process.execPath,
    args: [capAgent],
    linkedProviderId: "api:openai",
    env: { LOG: logFile, IMG: "1", MCP_HTTP: "1", MCP_SSE: "0", AUTH_METHOD: "1", CONFIG_ERR: "invalid", OPENAI_API_KEY: "sk-test" },
    resolveMcpServers: () => mcpServers,
  });
  await backend1.run(baseReq({ prompt: "look", attachments: [attachment], model: "stale-model" }), (e) => events.push(e));

  const frames1 = readFileSync(logFile, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  expect(frames1.some((f) => f.method === "authenticate" && f.params.methodId === "openai-api-key")).toBe(true);
  const newFrame1 = frames1.find((f) => f.method === "session/new");
  expect(newFrame1.params.mcpServers).toEqual([
    { name: "local-stdio", command: "node", args: ["srv.js"], env: [{ name: "K", value: "V" }] },
    { type: "http", name: "remote-http", url: "https://mcp.example.com/http", headers: [{ name: "X", value: "1" }] },
  ]);
  const promptFrame1 = frames1.find((f) => f.method === "session/prompt");
  expect(promptFrame1.params.prompt).toEqual([
    { type: "text", text: "look" },
    { type: "image", data: jpegBase64, mimeType: "image/jpeg" },
  ]);
  expect(events.some((e) => e.type === "status" && e.message.includes("stale-model"))).toBe(true);

  // 2. Agent does NOT support image -> falls back to text summary
  const backend2 = createAcpBackend({
    id: "acp:cap",
    name: "Cap",
    description: "",
    command: process.execPath,
    args: [capAgent],
    env: { LOG: logFile, IMG: "0", MCP_HTTP: "0", MCP_SSE: "0" },
    resolveMcpServers: () => mcpServers,
  });
  await backend2.run(baseReq({ prompt: "look", attachments: [attachment] }), () => {});
  const frames2 = readFileSync(logFile, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  const promptFrame2 = frames2.find((f) => f.method === "session/prompt");
  expect(promptFrame2.params.prompt).toHaveLength(1);
  expect(promptFrame2.params.prompt[0].type).toBe("text");
  expect(promptFrame2.params.prompt[0].text).toContain("photo.png");

  // 3. Auth error during set_config_option must NOT be swallowed
  const backendAuthErr = createAcpBackend({
    id: "acp:cap",
    name: "Cap",
    description: "",
    command: process.execPath,
    args: [capAgent],
    env: { LOG: logFile, CONFIG_ERR: "auth" },
  });
  await expect(backendAuthErr.run(baseReq({ model: "m-ok" }), () => {})).rejects.toThrow(/Authentication required/);
  expect(isAuthError(Object.assign(new Error("fail"), { acpCode: -32000 }))).toBe(true);
});

// ============================================================================
// P2: Official ACP Registry, Managed Binary Downloader (security + dedup + atomic marker), Server Routes
// ============================================================================

test("P2: Registry schema parsing, conflict filtering, and offline snapshot fallback", async () => {
  expect(() => parseAcpRegistryDocument({ bad: true })).toThrow(/agents/);

  const parsed = parseAcpRegistryDocument({
    version: "1.2.3",
    agents: [
      {
        id: "codex-acp",
        name: "Codex Builtin Conflict",
        version: "1.0.0",
        description: "conflicts with builtin",
        distribution: { npx: { package: "@agentclientprotocol/codex-acp@latest" } },
      },
      {
        id: "valid-agent",
        name: "Valid Agent",
        version: "2.0.0",
        description: "Community ACP agent",
        distribution: {
          npx: { package: "valid-acp@latest", args: ["--acp"] },
          local: { cmd: "valid-acp", args: ["--acp"] },
        },
      },
      {
        id: "bad-http-only",
        name: "Insecure",
        version: "1.0.0",
        description: "non-https binary rejected",
        distribution: {
          binary: {
            "linux-x64": { archive: "http://insecure.example.com/a.tar.gz", cmd: "./a" },
          },
        },
      },
    ],
  });
  expect(parsed.agents.map((a) => a.id)).toEqual(["codex-acp", "valid-agent"]);

  const catalog = buildRegistryCatalog(parsed, { platform: "linux-x64", resolveExec: () => null });
  expect(catalog.map((c) => c.id)).toEqual(["valid-agent"]);

  const patch = toAcpProviderPatchFromRegistry(catalog[0]!.agent, { platform: "linux-x64" });
  expect(patch.providerId).toBe("acp:valid-agent");
  expect(patch.patch.npxPackage).toBe("valid-acp@latest");

  // Network failure falls back seamlessly to bundled offline snapshot
  const offline = await loadAcpRegistry({
    dataDir: join(dir, "reg-data"),
    refresh: true,
    allowNetwork: true,
    registryUrl: "https://registry.invalid.test/registry.json",
    allowUnvalidatedFetchForTest: true,
    guardedFetch: (async () => {
      throw new Error("network down");
    }) as any,
  });
  expect(offline.source).toBe("snapshot");
  expect(offline.warning).toContain("回退离线数据");
  expect(offline.agents.length).toBeGreaterThan(0);
  expect(offline.agents.some((a) => a.id === "codex-acp")).toBe(false);
});

test("P2: Managed binary manager enforces HTTPS, blocks Zip-Slip/symlink traversal, deduplicates concurrent downloads, and writes atomic .videcy-complete", async () => {
  const binBaseDir = join(dir, "acp-bin");
  const platform = getAcpBinaryPlatform() ?? "linux-x64";

  // 1. Traversal & symlink rejections in tar.gz and zip
  const evilTar = buildTarGz([{ name: "../../etc/evil", content: "bad" }]);
  expect(() => extractTarGzSafe(evilTar, join(dir, "ex1"))).toThrow(/路径穿越/);
  const symlinkTar = buildTarGz([{ name: "link", typeFlag: "2" }]);
  expect(() => extractTarGzSafe(symlinkTar, join(dir, "ex2"))).toThrow(/链接/);
  const evilZip = buildZip([{ name: "../escape.sh", content: "bad" }]);
  expect(() => extractZipSafe(evilZip, join(dir, "ex3"))).toThrow(/路径穿越/);
  const symlinkZip = buildZip([{ name: "sym", content: "/etc/passwd", symlink: true }]);
  expect(() => extractZipSafe(symlinkZip, join(dir, "ex4"))).toThrow(/符号链接/);

  // 2. Reject non-HTTPS download URL
  await expect(
    installManagedBinary({
      agentId: "insecure",
      version: "1.0.0",
      platform,
      baseDir: binBaseDir,
      binaryDistribution: { [platform]: { archive: "http://example.com/bin.tar.gz", cmd: "./tool" } },
      allowUnvalidatedFetchForTest: true,
    }),
  ).rejects.toThrow(/HTTPS/);

  // 3. Concurrent install deduplication + atomic completion marker + launcher integration
  const goodTar = buildTarGz([{ name: "pkg/my-agent", content: "#!/bin/sh\necho ok\n", mode: 0o755 }]);
  let fetchCount = 0;
  const mockFetch = (async () => {
    fetchCount++;
    await Bun.sleep(40);
    return new Response(Buffer.from(goodTar), { status: 200 });
  }) as any;

  const dist = {
    [platform]: {
      archive: "https://releases.example.com/my-agent-1.0.0.tar.gz",
      cmd: "./my-agent",
      args: ["acp"],
    },
  };
  expect(getManagedBinaryStatus({ agentId: "my-agent", version: "1.0.0", binaryDistribution: dist, baseDir: binBaseDir, platform })).toBe("not_installed");

  const [r1, r2] = await Promise.all([
    installManagedBinary({
      agentId: "my-agent",
      version: "1.0.0",
      platform,
      baseDir: binBaseDir,
      binaryDistribution: dist,
      guardedFetch: mockFetch,
      allowUnvalidatedFetchForTest: true,
    }),
    installManagedBinary({
      agentId: "my-agent",
      version: "1.0.0",
      platform,
      baseDir: binBaseDir,
      binaryDistribution: dist,
      guardedFetch: mockFetch,
      allowUnvalidatedFetchForTest: true,
    }),
  ]);
  expect(fetchCount).toBe(1);
  expect(r1.binaryPath).toBe(r2.binaryPath);
  expect(existsSync(join(r1.installDir, ".videcy-complete"))).toBe(true);
  if (process.platform !== "win32") {
    expect(statSync(r1.binaryPath).mode & 0o111).toBeGreaterThan(0);
  }
  expect(getManagedBinaryStatus({ agentId: "my-agent", version: "1.0.0", binaryDistribution: dist, baseDir: binBaseDir, platform })).toBe("installed");

  const resolvedBin = resolveInstalledManagedBinary({
    agentId: "my-agent",
    version: "1.0.0",
    binaryDistribution: dist,
    baseDir: binBaseDir,
    platform,
  });
  expect(resolvedBin?.binaryPath).toBe(r1.binaryPath);

  const launch = resolveAcpLaunch(
    {
      id: "acp:my-agent",
      command: "",
      registryId: "my-agent",
      registryVersion: "1.0.0",
      binaryDistribution: dist,
    },
    { binBaseDir },
  );
  expect(launch).toMatchObject({
    launcher: "managed-binary",
    command: r1.binaryPath,
    args: ["acp"],
    isColdFallback: false,
  });

  // 4. Zip extraction also works end-to-end
  const goodZip = buildZip([{ name: "zip-agent", content: "binary-bytes", compressed: true }]);
  const zipDist = {
    [platform]: { archive: "https://releases.example.com/zip-agent.zip", cmd: "./zip-agent" },
  };
  const rZip = await installManagedBinary({
    agentId: "zip-agent",
    version: "2.0.0",
    platform,
    baseDir: binBaseDir,
    binaryDistribution: zipDist,
    guardedFetch: (async () => new Response(Buffer.from(goodZip), { status: 200 })) as any,
    allowUnvalidatedFetchForTest: true,
  });
  expect(readFileSync(rZip.binaryPath, "utf8")).toBe("binary-bytes");

  expect(uninstallManagedBinary("my-agent", binBaseDir)).toBe(true);
  expect(getManagedBinaryStatus({ agentId: "my-agent", version: "1.0.0", binaryDistribution: dist, baseDir: binBaseDir, platform })).toBe("not_installed");
});

test("P2 + P1 E2E: /api/acp/registry, /api/acp/registry/:id/install, /api/acp/cache/clear, and SSE interactive ACP permission approval", async () => {
  const app = await createVidecyApp({
    cwd: dir,
    pluginsDir: join(dir, "plugins"),
    dbPath: join(dir, "app.db"),
    watchPlugins: false,
  });
  try {
    // 1. GET /api/acp/registry returns bundled snapshot catalog
    const regRes = await app.fetch(new Request("http://localhost/api/acp/registry"));
    expect(regRes.status).toBe(200);
    const regBody = await regRes.json();
    expect(regBody.source).toBe("snapshot");
    expect(regBody.agents.some((a: { id: string }) => a.id === "opencode")).toBe(true);

    // 2. POST /api/acp/registry/opencode/install creates provider and syncs backends
    const instRes = await app.fetch(
      new Request("http://localhost/api/acp/registry/opencode/install", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
    );
    expect(instRes.status).toBe(201);
    const instBody = await instRes.json();
    expect(instBody.ok).toBe(true);
    expect(instBody.provider.id).toBe("acp:opencode");
    expect(instBody.provider.npxPackage).toBe("opencode-ai@latest");

    const backendsRes = await (await app.fetch(new Request("http://localhost/api/backends"))).json();
    expect(backendsRes.backends.some((b: { id: string }) => b.id === "acp:opencode")).toBe(true);

    // 3. POST /api/acp/cache/clear succeeds
    const clearRes = await app.fetch(
      new Request("http://localhost/api/acp/cache/clear", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
    );
    expect(clearRes.status).toBe(200);
    expect((await clearRes.json()).ok).toBe(true);

    // 4. Interactive ACP permission via SSE + POST /api/approvals/:id
    const permScript = join(dir, "e2e-perm.ts");
    const permResultFile = join(dir, "e2e-perm-result.json");
    writeFileSync(
      permScript,
      String.raw`
      import { writeFileSync } from "node:fs";
      import { createInterface } from "node:readline";
      const send = f => console.log(JSON.stringify({ jsonrpc: "2.0", ...f }));
      for await (const line of createInterface({ input: process.stdin })) {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") send({ id: msg.id, result: { protocolVersion: 1 } });
        else if (msg.method === "session/new") send({ id: msg.id, result: { sessionId: "s-e2e" } });
        else if (msg.method === "session/prompt") {
          send({
            id: 501,
            method: "session/request_permission",
            params: {
              toolCall: { name: "write_file", title: "Write README.md", rawInput: { path: "README.md" } },
              options: [
                { optionId: "yes-once", name: "允许一次", kind: "allow_once" },
                { optionId: "no-once", name: "拒绝", kind: "reject_once" },
              ],
            },
          });
        } else if (msg.id === 501) {
          writeFileSync(process.env.OUT!, JSON.stringify(msg.result));
          send({ method: "session/update", params: { sessionId: "s-e2e", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } } } });
          send({ id: 3, result: { stopReason: "end_turn" } });
        }
      }
      `,
    );

    const createProv = await app.fetch(
      new Request("http://localhost/api/settings/providers", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "acp:e2e-perm",
          kind: "acp",
          command: process.execPath,
          args: [permScript],
          env: { OUT: permResultFile },
          permissionPolicy: "ask",
        }),
      }),
    );
    expect(createProv.status).toBe(201);

    // Probe also reports launchMode and launchSource
    const probeRes = await (
      await app.fetch(
        new Request("http://localhost/api/settings/providers/acp:e2e-perm/test", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        }),
      )
    ).json();
    expect(probeRes).toMatchObject({ ok: true, launchMode: "local", launchSource: process.execPath });

    // Open SSE event stream so server considers frontend active
    const sseAbort = new AbortController();
    const sseRes = await app.fetch(new Request("http://localhost/api/events", { signal: sseAbort.signal }));
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();

    const session = app.store.createSession({ backendId: "acp:e2e-perm", cwd: dir });
    const turnPromise = app.kernel.runTurn(
      {
        sessionId: session.id,
        backendId: "acp:e2e-perm",
        cwd: dir,
        prompt: "edit",
        systemPrompt: "",
        history: [],
        signal: new AbortController().signal,
      },
      () => {},
    );

    // Wait for tool:approval_requested SSE frame and approve it with optionId
    let approvalId = "";
    let buf = "";
    while (!approvalId) {
      const { done, value } = await reader.read();
      if (done) throw new Error("SSE stream closed before approval event");
      buf += decoder.decode(value, { stream: true });
      for (const chunk of buf.split("\n\n")) {
        if (!chunk.includes("tool:approval_requested")) continue;
        const dataLine = chunk.split("\n").find((l) => l.startsWith("data:"));
        if (!dataLine) continue;
        const parsed = JSON.parse(dataLine.slice(5).trim());
        if (parsed.event === "tool:approval_requested" && parsed.payload?.kind === "acp") {
          approvalId = parsed.payload.id;
          expect(parsed.payload.options).toHaveLength(2);
        }
      }
    }

    const approveRes = await app.fetch(
      new Request(`http://localhost/api/approvals/${approvalId}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ approved: true, optionId: "yes-once", decision: "allow_once" }),
      }),
    );
    expect(approveRes.status).toBe(200);

    const turnResult = await turnPromise;
    expect(turnResult.assistantText).toBe("done");
    expect(JSON.parse(readFileSync(permResultFile, "utf8"))).toEqual({
      outcome: { outcome: "selected", optionId: "yes-once" },
    });

    sseAbort.abort();
    await reader.cancel();
  } finally {
    await app.close();
  }
});
