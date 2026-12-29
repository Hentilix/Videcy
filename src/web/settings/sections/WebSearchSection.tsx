import { useContext } from "react";
import { SettingGroup, SettingText, SettingSelect, PreferenceContext } from "../controls";
export function WebSearchSection() {
  const { settings } = useContext(PreferenceContext)!;
  const engine = settings.webSearch.engine;
  return (
    <SettingGroup title="网络搜索">
      <SettingSelect
        id="webSearch.engine"
        options={{ duckduckgo: "DuckDuckGo", tavily: "Tavily", brave: "Brave", serper: "Serper", mcp: "MCP" }}
      />
      {engine === "mcp" ? (
        <>
          <SettingText id="webSearch.mcpServer" />
          <SettingText id="webSearch.mcpTool" />
        </>
      ) : (
        engine !== "duckduckgo" && (
          <SettingSelect id="webSearch.apiKeySecret">
            <option value="">选择已保存的密钥</option>
            {settings.secrets.map((s) => (
              <option key={s.key}>{s.key}</option>
            ))}
          </SettingSelect>
        )
      )}
    </SettingGroup>
  );
}
