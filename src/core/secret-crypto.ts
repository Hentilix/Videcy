import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, linkSync, unlinkSync, statSync } from "node:fs";
import { join } from "node:path";
import { SettingsError } from "./settings-schema";
import type { SecretStorageStatus } from "./types";

const prefix = "enc:v1:aes-256-gcm:";
export class SecretCryptoError extends SettingsError {
  constructor(message = "密钥解密失败，请检查主密钥与数据库") {
    super(message, 409);
    this.name = "SecretCryptoError";
  }
}

export class SecretCrypto {
  private readonly key?: Buffer;
  readonly info: Pick<SecretStorageStatus, "backend" | "keyFilePath" | "keyFileModeWarning">;

  constructor(dir?: string, material?: Uint8Array) {
    if (material) {
      this.info = { backend: "dpapi" };
      this.key = Buffer.from(material);
    } else if (!dir) {
      this.info = { backend: "memory" };
      this.key = randomBytes(32);
    } else {
      const path = join(dir, "master.key");
      if (!existsSync(path)) {
        if (existsSync(path + ".dpapi")) {
          this.info = { backend: "dpapi-locked", keyFilePath: path + ".dpapi" };
          return;
        }
        const tmp = path + "." + crypto.randomUUID();
        writeFileSync(tmp, randomBytes(32), { flag: "wx", mode: 0o600 });
        try {
          linkSync(tmp, path);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        } finally {
          unlinkSync(tmp);
        }
      }
      this.info = { backend: "keyfile", keyFilePath: path };
      if (process.platform !== "win32" && (statSync(path).mode & 0o777) !== 0o600)
        this.info.keyFileModeWarning = "主密钥文件权限应为 0600";
      this.key = readFileSync(path);
    }
    if (this.key.length !== 32) throw new SecretCryptoError("主密钥长度无效");
  }

  encrypt(value: string, scope: string) {
    if (!this.key) throw new SecretCryptoError("请使用 Windows 桌面端解锁");
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(Buffer.from(scope));
    const ct = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    return prefix + [iv, cipher.getAuthTag(), ct].map((b) => b.toString("base64")).join(":");
  }

  decrypt(value: string, scope: string) {
    if (!value.startsWith("enc:v1:")) return value;
    if (!this.key || !value.startsWith(prefix)) throw new SecretCryptoError();
    const parts = value.slice(prefix.length).split(":");
    const [iv, tag, ct] = parts.map((p) => Buffer.from(p, "base64"));
    if (
      parts.length !== 3 ||
      iv.length !== 12 ||
      tag.length !== 16 ||
      [iv, tag, ct].some((b, i) => b.toString("base64") !== parts[i])
    )
      throw new SecretCryptoError();
    const decipher = createDecipheriv("aes-256-gcm", this.key, iv);
    decipher.setAAD(Buffer.from(scope));
    decipher.setAuthTag(tag);
    const data = decipher.update(ct);
    try {
      return Buffer.concat([data, decipher.final()]).toString("utf8");
    } catch {
      throw new SecretCryptoError();
    }
  }
}
