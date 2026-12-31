import { useState } from "react";

let authEpoch = 0;

export function requirePairing() {
  window.dispatchEvent(new window.Event("videcy:auth-required"));
}

export async function authFetch(path: string, init?: RequestInit) {
  const epoch = authEpoch;
  const response = await fetch(path, init);
  if (response.status === 401 && epoch === authEpoch) requirePairing();
  return response;
}

export function PairingGate({ initialCode, onPaired }: { initialCode: string; onPaired: () => void }) {
  const [code, setCode] = useState(initialCode);
  const [deviceName, setDeviceName] = useState("");
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);

  async function pair() {
    setPending(true);
    setError("");
    try {
      const response = await fetch("/api/auth/pair", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code, deviceName }),
      });
      if (!response.ok) {
        const { error } = await response.json();
        const retry = response.headers.get("Retry-After");
        setError(response.status === 429 && retry ? `尝试过于频繁，请在 ${retry} 秒后重试。` : error);
        return;
      }
      authEpoch++;
      onPaired();
    } catch (err) {
      setError("连接失败，请检查网络。" + String(err));
    } finally {
      setPending(false);
    }
  }

  return (
    <main className="pairing-gate">
      <form onSubmit={event => { event.preventDefault(); void pair(); }}>
        <img src="/icon.svg" width="40" height="40" alt="Videcy" />
        <h1>配对此设备</h1>
        <p>在主机上打开 Videcy 的「设置 → 网络」，生成一次性配对码。配对后，此设备可访问整个工作区。</p>
        <label>配对码
          <input required autoComplete="one-time-code" spellCheck={false} value={code}
            onChange={e => setCode(e.target.value)} />
        </label>
        <label>设备名称（可选）
          <input maxLength={64} placeholder="例如，书房的 iPad" value={deviceName}
            onChange={e => setDeviceName(e.target.value)} />
        </label>
        {error && <div role="alert">{error}</div>}
        <button className="btn btn-primary" disabled={pending || !code.trim()}>{pending ? "正在配对…" : "配对并打开"}</button>
      </form>
    </main>
  );
}
