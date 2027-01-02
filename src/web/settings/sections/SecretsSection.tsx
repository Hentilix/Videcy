import { t } from "../../i18n";
import { PreferenceContext, SettingGroup } from "../controls";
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
    settings: {
      secretStorage: storage,
      general: { language: lang },
    },
  } = useContext(PreferenceContext)!;
  const [secretKey, setSecretKey] = useState("");
  const [note, setNote] = useState("");
  const secretValue = useRef<HTMLInputElement>(null);
  return (
    <>
      <SettingGroup title={t(lang, "storage")} data-secret-backend={storage.backend}>
        <div className="settings-stack">
          <p>
            <code>{storage.backend}</code> · AES-256-GCM · 已加密 {storage.encryptedCount} · 明文{" "}
            {storage.plaintextCount}
          </p>
          {storage.keyFilePath && (
            <small>
              <code>{storage.keyFilePath}</code>
            </small>
          )}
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
        </div>
      </SettingGroup>
      <SettingGroup title={t(lang, "editSecret")}>
        <div className="settings-grid">
          <label>
            环境变量名
            <input
              className="settings-mono"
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
      </SettingGroup>
      <SettingGroup title={t(lang, "savedSecrets")}>
        {!secrets.length && <p className="settings-empty">{t(lang, "emptySecrets")}</p>}
        {secrets.map((s) => (
          <div key={s.key} className="setting-row" data-secret={s.key}>
            <div>
              <code>{s.key}</code>
              <small>
                {s.note && <>{s.note} · </>}
                {new Date(s.updatedAt).toLocaleString()}
              </small>
            </div>
            <button
              className="btn btn-danger"
              disabled={!storage.ready}
              data-action="delete-secret"
              onClick={() => void submit(() => onSectionChange("secrets", "DELETE", s.key))}
            >
              删除
            </button>
          </div>
        ))}
      </SettingGroup>
    </>
  );
}
