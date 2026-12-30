import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync, existsSync, chmodSync } from "node:fs";
import { SessionStore } from "../src/core/store";
import { SettingsManager } from "../src/core/settings";
import { SecretCryptoError } from "../src/core/secret-crypto";
import { BUILTIN_API_PROVIDERS } from "../src/backends/builtin-plugin";
import { fixture } from "./phase2-fixture";

test("atomic legacy migration, AAD, rotation, damaged ciphertext and locked desktop", () => {
  const dir = mkdtempSync("/tmp/v5-"),
    db = new SessionStore(dir + "/db");
  try {
    const value = crypto.randomUUID();
    db.setSettings({
      "settings:secrets": { A: { value, updatedAt: 1 } },
      "settings:providers": {
        "api:openai": {
          apiKey: value,
          modelApiKeys: { m: value },
          customHeaders: { Authorization: value },
          updatedAt: 1,
        },
      },
      "settings:acp_providers": { "acp:test": { custom: true, env: { ACCESS_TOKEN: value }, updatedAt: 1 } },
    });
    const settings = new SettingsManager(db, BUILTIN_API_PROVIDERS);
    expect(settings.getSecretStorageStatus().encryptedCount).toBe(5);
    for (const key of ["providers", "secrets", "acp_providers"])
      expect(JSON.stringify(db.getSetting("settings:" + key))).not.toContain(value);
    expect(settings.resolveProviderOverride("api:openai")?.apiKey).toBe(value);
    const load = () => db.getSetting<Record<string, { value: string }>>("settings:secrets")!;
    const old = load().A.value;
    settings.setSecret("A", value);
    expect(load().A.value).not.toBe(old);
    expect(settings.createSecretsService().resolveEnv(["A"])).toEqual({ A: value });
    expect(statSync(dir + "/master.key").mode & 511).toBe(384);
    chmodSync(dir + "/master.key", 420);
    expect(new SettingsManager(db, []).getSecretStorageStatus().keyFileModeWarning).toBeTruthy();
    const saved = load().A;
    db.setSetting("settings:secrets", { A: saved, B: saved });
    expect(settings.collectRedactionValues()).not.toContain("[LOCKED]");
    expect(settings.listSecrets()).toMatchObject([
      { key: "A", encrypted: true, decryptError: false },
      { key: "B", encrypted: true, decryptError: true },
    ]);
    expect(() => settings.createSecretsService().resolveEnv(["B"])).toThrow(SecretCryptoError);
    expect(() => settings.setSecret("C", value)).toThrow();
    expect(load().B.value).toStartWith("enc:v1:");
    db.setSetting("settings:secrets", { A: saved });
    writeFileSync(dir + "/master.key.dpapi", "locked");
    rmSync(dir + "/master.key");
    const locked = new SettingsManager(db, BUILTIN_API_PROVIDERS);
    expect(locked.getSecretStorageStatus().backend).toBe("dpapi-locked");
    expect(locked.collectRedactionValues()).not.toContain("[LOCKED]");
    expect(locked.listSecrets()).toMatchObject([{ key: "A", encrypted: true, decryptError: true }]);
    expect(locked.resolveProviderOverride("api:openai", true)).toMatchObject({ modelApiKeys: {}, customHeaders: {} });
    expect(locked.resolveProviderOverride("api:openai", true)?.apiKey).toBeUndefined();
    expect(() => locked.setSecret("D", value)).toThrow();
    expect(existsSync(dir + "/master.key")).toBe(false);
  } finally {
    db.close();
    rmSync(dir, { recursive: true });
  }
});

test("authentication failures lock writes and preserve the damaged document", async () => {
  await using f = await fixture();
  await f.call("settings/secrets/S", "PUT", { value: f.secret });
  const rows = f.app.store.getSetting<Record<string, { value: string }>>("settings:secrets")!;
  const chunks = rows.S.value.split(":");
  chunks[4] = Buffer.alloc(16).toString("base64");
  rows.S.value = chunks.join(":");
  f.app.store.setSetting("settings:secrets", rows);
  await f.call("settings/secrets/B", "PUT", { value: "other" }, 409);
  await f.call("settings/secrets/migrate", "POST", {}, 409);
  await f.call("settings/providers/api%3Aopenai", "PUT", { apiKey: "other" }, 409);
  expect((await f.call("settings")).secretStorage.decryptErrors).toEqual(["secret:S"]);
  expect((await f.call("settings/secrets")).secrets).toMatchObject([
    { key: "S", encrypted: true, decryptError: true },
  ]);
  expect(f.app.store.getSetting("settings:secrets")).toEqual(rows);
});

test("unreadable provider keys do not make a backend available", async () => {
  await using f = await fixture();
  await f.create("api:sample", { requireApiKey: true, apiKey: f.secret, modelApiKeys: { m: f.secret } });
  const available = async () =>
    (await f.app.kernel.listBackends()).find((b) => b.id === "api:sample")!.available;
  expect(await available()).toBe(true);
  const rows = f.app.store.getSetting<Record<string, { apiKey: string; modelApiKeys: { m: string } }>>("settings:providers")!;
  rows["api:sample"].apiKey = rows["api:sample"].modelApiKeys.m = "enc:v1:invalid";
  f.app.store.setSetting("settings:providers", rows);
  expect(await available()).toBe(false);
  expect((await f.call("settings")).providers).toEqual([]);
});
