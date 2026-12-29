import { useRef, useState } from "react";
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
  const [secretKey, setSecretKey] = useState("");
  const [note, setNote] = useState("");
  const secretValue = useRef<HTMLInputElement>(null);
  return (
    <>
      <p>密钥只写，保存在本机 SQLite 中，未加密。可显式注入：Hooks · MCP · 终端命令</p>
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
            disabled={!secretKey}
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
