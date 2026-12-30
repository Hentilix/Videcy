import { useContext, useState, useEffect } from "react";
import {
  PreferenceContext,
  SettingGroup,
  SettingNumber,
  SettingToggle,
  SettingText,
  SettingRow,
  resource,
} from "../controls";

export function NetworkSection() {
  const { settings, change } = useContext(PreferenceContext)!;
  const [status, setStatus] = useState("");
  const saved = settings.network.proxy;
  const [proxy, setProxy] = useState(saved);
  const revision = JSON.stringify(saved);
  useEffect(() => {
    setProxy(JSON.parse(revision));
    setStatus("");
  }, [revision]);
  async function test() {
    setStatus("正在连接…");
    try {
      const r = await resource<{
        ok: boolean;
        status?: number;
        latencyMs: number;
        proxyUsed: boolean;
        error?: string;
      }>("settings/test-proxy", { method: "POST", body: JSON.stringify({ proxy }) });
      setStatus(
        [r.proxyUsed ? "代理" : "直连", r.ok ? "连接成功" : r.error || "连接失败", r.status, r.latencyMs + " ms"]
          .filter(Boolean)
          .join(" · "),
      );
    } catch (e) {
      setStatus(String(e));
    }
  }
  const custom = proxy.type === "http" || proxy.type === "https";
  return (
    <>
      <SettingGroup title="出站代理">
        <SettingRow id="network.proxy" hint="使用本地代理工具的 HTTP 端口。回环地址始终直连。">
          <input
            type="checkbox"
            name="enabled"
            id="setting-proxy"
            role="switch"
            checked={proxy.enabled}
            onChange={(e) => setProxy({ ...proxy, enabled: e.target.checked })}
          />
        </SettingRow>
        <label className="setting-row">
          代理类型
          <select
            name="type"
            value={proxy.type}
            onChange={(e) => setProxy({ ...proxy, type: e.target.value as typeof proxy.type })}
          >
            <option value="direct">直连</option>
            <option value="system">系统环境变量</option>
            <option value="http">HTTP</option>
            <option value="https">HTTPS</option>
          </select>
        </label>
        {custom && (
          <>
            <label className="setting-row">
              代理主机
              <input
                name="host"
                value={proxy.host}
                onChange={(e) => setProxy({ ...proxy, host: e.target.value })}
              />
            </label>
            <label className="setting-row">
              端口
              <input
                name="port"
                type="number"
                min={1}
                max={65535}
                value={proxy.port ?? ""}
                onChange={(e) => setProxy({ ...proxy, port: e.target.value ? Number(e.target.value) : null })}
              />
            </label>
            <label className="setting-row">
              用户名
              <input
                name="username"
                value={proxy.username}
                onChange={(e) => setProxy({ ...proxy, username: e.target.value })}
              />
            </label>
            <label className="setting-row">
              密码密钥
              <select
                name="passwordSecret"
                value={proxy.passwordSecret}
                onChange={(e) => setProxy({ ...proxy, passwordSecret: e.target.value })}
              >
                <option value="">无</option>
                {settings.secrets.map((s) => (
                  <option key={s.key}>{s.key}</option>
                ))}
              </select>
            </label>
          </>
        )}
        <label className="setting-row">
          绕过代理
          <input
            name="noProxy"
            placeholder="域名、主机:端口、CIDR"
            value={proxy.noProxy}
            onChange={(e) => setProxy({ ...proxy, noProxy: e.target.value })}
          />
        </label>
        <div className="settings-row">
          <button className="btn" data-action="test-proxy" onClick={test}>
            测试连接
          </button>
          <button className="btn btn-primary" data-action="save-proxy" onClick={() => change("network", { proxy })}>
            保存代理
          </button>
          <small role="status">{status}</small>
        </div>
      </SettingGroup>
      <SettingGroup title="请求超时（毫秒）与重试">
        <SettingNumber id="network.timeoutMs" min={5000} max={120000} step={1} />
        <SettingNumber id="network.retryAttempts" min={0} max={5} step={1} />
      </SettingGroup>
      <SettingGroup title="AI 超时（毫秒）">
        <SettingNumber id="network.llmTimeoutMs" min={10000} max={1800000} step={1} />
        <SettingNumber id="network.streamIdleTimeoutMs" min={0} max={600000} step={1} />
        <small>流空闲超时设为 0 时不限制等待时长。</small>
        <SettingNumber id="network.toolModelTimeoutMs" min={5000} max={120000} step={1} />
      </SettingGroup>
      <SettingGroup title="高级">
        <SettingToggle id="network.requestLog" hint="记录请求路径、状态和耗时，不记录查询参数或正文" />
        <SettingText id="network.customUserAgent" />
        <SettingToggle id="network.preferIpv4" />
        <SettingText id="network.caCertPath" placeholder="本机 PEM 证书路径" />
      </SettingGroup>
    </>
  );
}
