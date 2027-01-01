import { useContext, useState } from "react";
import type { ChannelConfig, ChannelName, ChannelBinding } from "../../../core/types";
import { channelNames } from "../../../core/settings-schema";
import {
  PreferenceContext,
  SettingGroup,
  SettingRow,
  SettingToggle,
  resource,
  useResource,
  type SectionProps,
} from "../controls";
const base = "ext/channel-bridge/";
const labels: Record<ChannelName, string> = {
  telegram: "Telegram",
  discord: "Discord",
  feishu: "飞书",
  lark: "Lark",
  dingtalk: "钉钉",
  email: "邮箱",
};
const fields: Record<keyof ChannelConfig, string> = {
  enabled: "启用",
  allowedUsers: "发送者白名单",
  allowedChats: "频道 / 群组白名单",
  allowedGuilds: "服务器白名单",
  tokenSecret: "Bot Token 密钥",
  appId: "App ID",
  appSecretKey: "App Secret 密钥",
  encryptKeySecret: "Encrypt Key 密钥",
  onlyWhenMentioned: "仅在 @ 时响应",
  replyInThread: "话题内回复",
  address: "邮箱地址",
  passwordSecret: "邮箱密码密钥",
  smtpHost: "SMTP 主机",
  imapHost: "IMAP 主机",
  smtpPort: "SMTP 端口",
  imapPort: "IMAP 端口",
  allowLocalEndpoint: "允许本机回环测试",
  baseUrl: "本机测试根地址",
};
export default function ChannelsSection({ ask, submit }: SectionProps) {
  const {
    settings: { channels: s, secrets },
    change,
  } = useContext(PreferenceContext)!;
  const { data, error, reload } = useResource<{
    connected: string[];
    errors: string[];
    projects: { name: string; id: string }[];
  }>(base + "status");
  const drafts = useResource<{ drafts: { id: string; to: string; text: string }[] }>(base + "email/drafts");
  const [k, select] = useState<ChannelName>();
  const [prefix, setPrefix] = useState(""),
    [days, setDays] = useState("");
  const [notice, show] = useState("");
  const post = (path: string, body: object) =>
    submit(async () => {
      show("");
      const result = await resource<{ deleted?: number; protocol?: string; users?: number; chats?: number }>(
        base + path,
        { method: "POST", body: JSON.stringify(body) },
      );
      show(
        result.protocol
          ? result.protocol + " · 白名单用户 " + result.users + " · 会话 " + result.chats
          : result.deleted === undefined
            ? "操作成功"
            : "已清理 " + result.deleted + " 个会话",
      );
      reload();
      drafts.reload();
    });
  if (k) {
    const c = s[k],
      b = s.bindings[k] ?? {};
    return (
      <>
        <button
          className="btn"
          onClick={() => {
            select(undefined);
            show("");
          }}
        >
          返回渠道
        </button>
        <SettingGroup title={labels[k]}>
          <p>
            只接受白名单中同时匹配的发送者和会话。多个 ID 用逗号分隔。保存后请重新连接。
            {k === "email" ? "仅同步未读纯文本，使用隐式 TLS，草稿须逐条批准。" : ""}
          </p>
          {(k === "feishu" || k === "lark") && <code>/api/ext/channel-bridge/webhook/{k}</code>}
          <form
            key={k}
            onSubmit={(e) => {
              e.preventDefault();
              const form = new FormData(e.currentTarget);
              const config = Object.fromEntries(
                Object.entries(c).map(([key, v]) => {
                  const val = String(form.get(key) ?? "").trim();
                  return [
                    key,
                    typeof v === "boolean"
                      ? form.has(key)
                      : typeof v === "number"
                        ? Number(val)
                        : Array.isArray(v)
                          ? val
                              .split(/[,，]/)
                              .map((x) => x.trim())
                              .filter(Boolean)
                          : val,
                  ];
                }),
              );
              const binding = Object.fromEntries(
                ["backendId", "model", "projectId", "reasoningEffort"]
                  .filter((key) => form.get(key))
                  .map((key) => [key, form.get(key)]),
              );
              change("channels", { [k]: config, bindings: { ...s.bindings, [k]: binding } });
              show("请重新连接");
              reload();
            }}
          >
            {(Object.keys(c) as (keyof ChannelConfig)[])
              .filter((key) => k !== "email" || key !== "allowedChats")
              .map((key) => {
                const v = c[key];
                return (
                  <label className="setting-row" key={key}>
                    {fields[key]}
                    {typeof v === "boolean" ? (
                      <input name={key} type="checkbox" defaultChecked={v} />
                    ) : /Secret$|SecretKey$/.test(key) ? (
                      <select name={key} defaultValue={String(v)}>
                        <option value="">选择密钥</option>
                        {secrets.map((x) => (
                          <option key={x.key}>{x.key}</option>
                        ))}
                      </select>
                    ) : (
                      <input
                        name={key}
                        type={typeof v === "number" ? "number" : "text"}
                        defaultValue={String(v)}
                      />
                    )}
                  </label>
                );
              })}
            {(["backendId", "model"] as (keyof ChannelBinding)[]).map((key) => (
              <label key={key} className="setting-row">
                {key === "model" ? "模型" : "后端 ID"}
                <input name={key} defaultValue={b[key]} placeholder="留空使用默认" />
              </label>
            ))}
            <label className="setting-row">
              项目
              <select name="projectId" defaultValue={b.projectId}>
                <option value="">默认工作区</option>
                {data?.projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="setting-row">
              推理强度
              <select name="reasoningEffort" defaultValue={b.reasoningEffort}>
                <option value="">默认</option>
                {["low", "medium", "high"].map((x) => (
                  <option key={x}>{x}</option>
                ))}
              </select>
            </label>
            <button className="btn">保存渠道配置</button>
          </form>
          <div className="settings-toolbar" style={{ marginTop: 12 }}>
            {["test", "detect", "connect", "disconnect"].map((path, i) => (
              <button key={path} className="btn" disabled={!c.enabled} onClick={() => post(path, { channel: k })}>
                {["测试", "探测", "连接", "断开"][i]}
              </button>
            ))}
          </div>
          {(notice || error) && <p role="status">{notice || error}</p>}
        </SettingGroup>
        {k === "telegram" && (
          <SettingGroup title="清理 Telegram 会话">
            <label className="setting-row">
              标题前缀
              <input value={prefix} onChange={(e) => setPrefix(e.target.value)} />
            </label>
            <label className="setting-row">
              闲置天数
              <input type="number" min={1} value={days} onChange={(e) => setDays(e.target.value)} />
            </label>
            <button
              className="btn"
              disabled={!prefix.trim() && !(Number(days) > 0)}
              onClick={() =>
                ask("永久删除符合上述条件的 Telegram 会话？", () =>
                  post("telegram/cleanup", { titlePrefix: prefix.trim(), idleDays: Number(days) }),
                )
              }
            >
              批量清理
            </button>
          </SettingGroup>
        )}
        {k === "email" && (
          <SettingGroup
            title="邮件草稿"
            actions={
              <button className="btn" onClick={drafts.reload}>
                刷新草稿
              </button>
            }
          >
            {drafts.error && <p role="alert">{drafts.error}</p>}
            {drafts.data && !drafts.data.drafts.length && <p className="settings-empty">暂无邮件草稿</p>}
            {drafts.data?.drafts.map((d) => (
              <div className="setting-row settings-entry" key={d.id}>
                <div className="settings-row">
                  <strong className="settings-mono">{d.to}</strong>
                  <button
                    className="btn"
                    onClick={() => ask("发送至 " + d.to + "？", () => post("email/drafts/approve", { id: d.id }))}
                  >
                    批准发送
                  </button>
                  <button className="btn" onClick={() => post("email/drafts/discard", { id: d.id })}>
                    丢弃
                  </button>
                </div>
                <pre>{d.text}</pre>
              </div>
            ))}
          </SettingGroup>
        )}
      </>
    );
  }
  return (
    <SettingGroup title="渠道桥">
      {error}
      <SettingToggle id="channels.showInSidebar" />
      <SettingRow id="channels.allowTools" hint="允许渠道消息触发本地工具，仍受权限策略约束。">
        <input
          id="setting-allowTools"
          name="allowTools"
          type="checkbox"
          checked={s.allowTools}
          onChange={() =>
            s.allowTools
              ? change("channels", { allowTools: false })
              : ask("确认允许白名单用户调用工具？", () => change("channels", { allowTools: true }))
          }
        />
      </SettingRow>
      <SettingRow id="channels.bindings">
        <button className="btn" onClick={reload}>
          刷新状态
        </button>
      </SettingRow>
      {channelNames.map((name) => (
        <div className="setting-row" key={name}>
          <button className="btn" onClick={() => select(name)}>
            {labels[name]}
          </button>
          {data?.errors.includes(name)
            ? "连接异常"
            : data?.connected.includes(name)
              ? "已连接"
              : s[name].enabled
                ? "未连接"
                : "停用"}
        </div>
      ))}
    </SettingGroup>
  );
}
