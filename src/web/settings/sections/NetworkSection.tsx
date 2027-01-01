import type { AuthStatusSnapshot } from "../../../core/types";
import { requirePairing } from "../../PairingGate";
import { useContext, useState, useEffect } from "react";
import {
  PreferenceContext,
  InlineConfirm,
  useResource,
  SettingGroup,
  SettingNumber,
  SettingToggle,
  SettingText,
  SettingRow,
  resource,
} from "../controls";

export function NetworkSection({ resetEpoch = 0 }: { resetEpoch?: number }) {
  const { settings, change } = useContext(PreferenceContext)!;
  const [status, setStatus] = useState("");
  const saved = settings.network.proxy;
  const [proxy, setProxy] = useState(saved);
  const revision = JSON.stringify(saved);
  useEffect(() => {
    setProxy(JSON.parse(revision));
    setStatus("");
  }, [revision, resetEpoch]);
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
    <div className="settings-stack">
      <SettingGroup title="出站代理">
        <SettingRow id="network.proxy" hint="使用本地代理工具的 HTTP 端口。回环地址始终直连。">
          <span className="settings-toolbar" data-setting="network.proxy.enabled">
            <input
              type="checkbox"
              name="enabled"
              id="setting-proxy"
              role="switch"
              checked={proxy.enabled}
              onChange={(e) => setProxy({ ...proxy, enabled: e.target.checked })}
            />
          </span>
        </SettingRow>
        <label className="setting-row" data-setting="network.proxy.type">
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
            <label className="setting-row" data-setting="network.proxy.host">
              代理主机
              <input
                className="settings-mono"
                name="host"
                value={proxy.host}
                onChange={(e) => setProxy({ ...proxy, host: e.target.value })}
              />
            </label>
            <label className="setting-row" data-setting="network.proxy.port">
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
            <label className="setting-row" data-setting="network.proxy.username">
              用户名
              <input
                className="settings-mono"
                name="username"
                value={proxy.username}
                onChange={(e) => setProxy({ ...proxy, username: e.target.value })}
              />
            </label>
            <label className="setting-row" data-setting="network.proxy.passwordSecret">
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
        <label className="setting-row" data-setting="network.proxy.noProxy">
          绕过代理
          <input
            className="settings-mono"
            name="noProxy"
            placeholder="域名、主机:端口、CIDR"
            value={proxy.noProxy}
            onChange={(e) => setProxy({ ...proxy, noProxy: e.target.value })}
          />
        </label>
        <div className="settings-toolbar" style={{ marginTop: 12 }}>
          <button className="btn" data-action="test-proxy" onClick={test}>
            测试连接
          </button>
          <button className="btn btn-primary" data-action="save-proxy" onClick={() => change("network", { proxy })}>
            保存代理
          </button>
          {status && <small role="status">{status}</small>}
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
        <SettingText id="network.customUserAgent" className="settings-mono" />
        <SettingToggle id="network.preferIpv4" />
        <SettingText id="network.caCertPath" className="settings-mono" placeholder="本机 PEM 证书路径" />
      </SettingGroup>
      <RemoteAccess />
    </div>
  );
}

function RemoteAccess() {
  const { settings: { network } } = useContext(PreferenceContext)!;
  const { data, reload, error } = useResource<AuthStatusSnapshot>("auth/status");
  const [issued, setIssued] = useState<{ code: string; expiresAt: number }>();
  const [confirm, setConfirm] = useState(false);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const status = data?.authenticated ? data : null;
  useEffect(() => {
    reload();
    const timer = setInterval(reload, 10000);
    return () => clearInterval(timer);
  }, [network.remoteAccessEnabled, network.bindHost, reload]);
  useEffect(() => {
    if (data?.authenticated === false) requirePairing();
    if (issued && status?.pairingExpiresAt !== issued.expiresAt) setIssued(undefined);
  }, [data]);
  useEffect(() => {
    if (!issued) return;
    const timer = setTimeout(() => { setIssued(undefined); reload(); }, issued.expiresAt - Date.now());
    return () => clearTimeout(timer);
  }, [issued, reload]);

  async function action(path: string, method = "POST") {
    setBusy(true);
    setNotice("");
    setConfirm(false);
    try {
      const result = await resource<{ code?: string; expiresAt: number }>("auth/" + path, { method });
      if (result.code) setIssued({ code: result.code, expiresAt: result.expiresAt });
      reload();
    } catch (err) {
      setNotice(String(err));
    } finally {
      setBusy(false);
    }
  }

  const link = issued && window.location.origin + "/#pair=" + issued.code;
  async function copy(text: string) {
    if (!navigator.clipboard) return setNotice("此连接不支持自动复制，请选中文字手动复制。");
    try {
      await navigator.clipboard.writeText(text);
      setNotice("已复制");
    } catch (err) {
      setNotice("复制失败，请手动复制。" + String(err));
    }
  }
  return (
    <SettingGroup title="局域网 / Tailscale 远程访问">
      <SettingToggle id="network.remoteAccessEnabled" hint="修改后重启生效。仅在可信网络上开启，HTTP 连接未加密。" />
      <SettingText
        id="network.bindHost"
        className="settings-mono"
        placeholder="0.0.0.0"
        hint="留空监听全部 IPv4 接口。首次配对请保留回环访问，配对后再指定局域网或 Tailscale IP。"
      />
      {network.remoteAccessEnabled && network.bindHost && network.bindHost !== "0.0.0.0" && (
        <small>桌面端需要连接 127.0.0.1，仅监听其他地址可能导致桌面端无法启动。</small>
      )}
      {status && (
        <>
          <div className="setting-row" role="status">
            <div>
              正在监听 <code className="settings-mono">{status.bindHost}</code>
              {status.source === "env" && <small>VIDECY_HOST 优先于已保存的监听地址。</small>}
              {status.restartRequired && (
                <small>
                  已保存 <code className="settings-mono">{status.configuredBindHost}</code>，
                  {status.source === "env" ? "取消环境变量覆盖并" : ""}重启后生效。
                </small>
              )}
            </div>
            <span className="settings-status" data-status={status.remoteAccessActive ? "ok" : undefined}>
              {status.remoteAccessActive ? "远程设备需配对" : "仅本机"}
            </span>
          </div>
          {status.remoteAccessActive && (
            <div className="settings-stack" style={{ marginTop: 12 }}>
              <div className="settings-toolbar">
                <button className="btn" disabled={busy} onClick={() => action("pairing-code")}>
                  {status.hasActivePairingCode ? "重新生成配对码" : "生成配对码"}
                </button>
                {status.pairingExpiresAt && (
                  <small>单次有效，{new Date(status.pairingExpiresAt).toLocaleTimeString()} 到期</small>
                )}
              </div>
              {issued && link && (
                <>
                  <div className="settings-toolbar">
                    <code className="settings-status settings-mono">{issued.code}</code>
                    <button className="btn" onClick={() => copy(issued.code)}>
                      复制配对码
                    </button>
                  </div>
                  <div className="settings-toolbar">
                    <input
                      className="settings-mono"
                      aria-label="配对链接"
                      readOnly
                      value={link}
                      onFocus={(e) => e.target.select()}
                    />
                    <button className="btn" onClick={() => copy(link)}>
                      复制链接
                    </button>
                  </div>
                  <small>仅分享给可信设备。若链接使用本机回环地址，请在目标设备打开主机的局域网地址并输入配对码。</small>
                </>
              )}
            </div>
          )}
          <div className="setting-row">
            <strong>已配对设备 · {status.pairedDevices.length}</strong>
            {!!status.pairedDevices.length && !confirm && (
              <button className="btn btn-danger" disabled={busy} onClick={() => setConfirm(true)}>
                撤销全部设备
              </button>
            )}
          </div>
          {confirm && (
            <InlineConfirm
              message="所有远程设备将立即断开，未使用的配对码也会失效。"
              label="全部撤销"
              onConfirm={() => action("devices/revoke-all")}
              onCancel={() => setConfirm(false)}
            />
          )}
          {!status.pairedDevices.length && <p className="settings-empty">暂无已配对设备</p>}
          {status.pairedDevices.map((device) => (
            <div className="setting-row" key={device.id}>
              <div>
                {device.name}
                {status.currentDeviceId === device.id && "（当前设备）"}
                <small>上次访问 {new Date(device.lastSeenAt).toLocaleString()}</small>
              </div>
              <button className="btn btn-danger" disabled={busy} onClick={() => action("devices/" + device.id, "DELETE")}>
                撤销
              </button>
            </div>
          ))}
        </>
      )}
      {(notice || error) && <p role="status">{error || notice}</p>}
    </SettingGroup>
  );
}
