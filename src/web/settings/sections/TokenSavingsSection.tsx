import type { CommandSavingsStats } from "../../../core/types";
import { useResource, resource, SettingToggle, SettingGroup, type SectionProps } from "../controls";
export function TokenSavingsSection({ ask, submit }: SectionProps) {
  const path = "ext/command-compactor/stats";
  const { data, error, reload } = useResource<CommandSavingsStats>(path);
  const totals = data?.totals;
  return (
    <SettingGroup title="命令输出">
      <SettingToggle id="tools.compressCommandOutput" hint="折叠重复构建、测试和 Git 进度。每 4 个字符估算 1 Token。" />
      {error && <p role="alert">{error}</p>}
      {totals && (
        <div style={{ fontVariantNumeric: "tabular-nums" }}>
          <p>
            {totals.runs} 次命令 · 节省 {totals.savedTokens} Token / {totals.savedChars} 字符 · 平均{" "}
            {(totals.avgSavingsRatio * 100).toFixed(1)}%
          </p>
          <div className="settings-toolbar" style={{ marginBottom: 12 }}>
            <button className="btn" onClick={reload}>
              刷新
            </button>
            <button
              className="btn"
              disabled={!totals.runs}
              onClick={() =>
                ask(
                  "清空全部命令节省记录？",
                  () =>
                    void submit(async () => {
                      await resource(path + "/clear", { method: "POST", body: "{}" });
                      reload();
                    }),
                )
              }
            >
              清空
            </button>
          </div>
          {!data.recent.length ? (
            <p className="settings-empty">暂无命令压缩记录</p>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>最近命令</th>
                  <th>字符</th>
                  <th>节省 Token</th>
                </tr>
              </thead>
              <tbody>
                {data.recent.map((r) => (
                  <tr key={r.id}>
                    <td>
                      <code>{r.commandPrefix}</code>
                    </td>
                    <td>
                      {r.rawChars} → {r.compactChars}
                    </td>
                    <td>{r.savedTokens}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
    </SettingGroup>
  );
}
