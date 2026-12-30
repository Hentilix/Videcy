import { PreferenceContext } from "../controls";
import { useContext, useRef, useState } from "react";
import type { SecretMetadata } from "../../../core/types";
import type { SettingsModalProps } from "../../SettingsModal";
import type { Submit } from "../SettingsShell";

export function SecretsSection({
  secrets,
  submit,
  onSectionChange,
}: Pick<SettingsModalProps, "onSectionChange"> & {
  secrets: SecretMetadata[];
  submit: Submit;
}) {
  const {
    settings: { secretStorage: storage },
  } = useContext(PreferenceContext)!;
  const [secretKey, setSecretKey] = useState("");
  const [note, setNote] = useState("");
  const secretValue = useRef<HTMLInputElement>(null);
  return (
    <>
      <section className="settings-card" data-secret-backend={storage.backend}>
        <h3>本机密钥 · {storage.backend}</h3>
        <p>
          AES-256-GCM · 已加密 {storage.encryptedCount} · 明文 {storage.plaintextCount}
        </p>
        {storage.keyFilePath && <small>{storage.keyFilePath}</small>}
        {storage.keyFileModeWarning && <p role="alert">{storage.keyFileModeWarning}</p>}
        {storage.error && (
          <p role="alert">
            {storage.error} {storage.decryptErrors.join("、")}
          </p>
        )}
        <button
          className="btn"
          data-action="migrate-secrets"
          disabled={!storage.ready || !storage.plaintextCount}
          onClick={() => void submit(() => onSectionChange("secrets", "POST", "migrate", {}))}
        >
          加密迁移
        </button>
      </section>
      <section className="settings-card">
        <label>
          环境变量名
          <input
            name="key"
            placeholder="MY_DEPLOY_TOKEN"
            value={secretKey}
            maxLength={64}
            onChange={(e) => setSecretKey(e.target.value)}
          />
        </label>
        <label>
          密钥值
          <input name="value" ref={secretValue} type="password" autoComplete="off" />
        </label>
        <label>
          备注（可选）
          <input name="note" value={note} maxLength={160} onChange={(e) => setNote(e.target.value)} />
        </label>
        <div className="settings-row">
          <button
            className="btn btn-primary"
            disabled={!secretKey || !storage.ready}
            data-action="save-secret"
            onClick={() => {
              const value = secretValue.current!.value;
              secretValue.current!.value = "";
              setNote("");
              void submit(async () => {
                await onSectionChange("secrets", "PUT", secretKey, { value, note });
                setSecretKey("");
              });
            }}
          >
            新增或更新
          </button>
        </div>
      </section>
      {secrets.map((s) => (
        <div key={s.key} className="settings-card" data-secret={s.key}>
          <div className="settings-row">
            <strong>{s.key}</strong>
            {s.note && <span>{s.note}</span>}
            <small>{new Date(s.updatedAt).toLocaleString()}</small>
            <button
              className="btn btn-danger"
              disabled={!storage.ready}
              data-action="delete-secret"
              onClick={() => void submit(() => onSectionChange("secrets", "DELETE", s.key))}
            >
              删除
            </button>
          </div>
        </div>
      ))}
    </>
  );
}
