import { useContext, useState, useEffect, useRef } from "react";
import {
  SettingGroup,
  SettingText,
  SettingToggle,
  SettingSelect,
  SettingNumber,
  PreferenceContext,
  resource,
} from "../controls";
import { getSpeechSynthesisApi } from "../../media";
export function VoiceSection() {
  const {
    settings: { voice: v, secrets },
  } = useContext(PreferenceContext)!;
  const [status, setStatus] = useState("");
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);
  const player = useRef<HTMLAudioElement | null>(null);
  const browser = getSpeechSynthesisApi();
  useEffect(() => {
    const synth = window.speechSynthesis;
    const sync = () => setVoices(synth?.getVoices?.() ?? []);
    sync();
    synth?.addEventListener?.("voiceschanged", sync);
    return () => {
      synth?.removeEventListener?.("voiceschanged", sync);
      player.current?.pause();
    };
  }, []);
  async function test() {
    setStatus("正在试听…");
    try {
      if (v.ttsProvider === "browser" && browser) {
        const u = new browser.Utterance("Videcy 语音测试");
        u.rate = v.ttsRate;
        u.voice = voices.find((x) => x.name === v.ttsVoice) ?? null;
        u.onend = () => setStatus("试听完成");
        u.onerror = (e) => setStatus("试听失败 · " + e.error);
        browser.synth.cancel();
        browser.synth.speak(u);
      } else {
        const r = await resource<{
          ok: boolean;
          error?: string;
          contentType: string;
          audioBase64: string;
          latencyMs: number;
        }>("voice/tts/test", { method: "POST", body: "{}" });
        if (!r.ok) throw Error(r.error);
        player.current?.pause();
        const audio = new Audio("data:" + r.contentType + ";base64," + r.audioBase64);
        player.current = audio;
        await audio.play();
        setStatus("成功 · " + r.latencyMs + " ms");
      }
    } catch (error) {
      setStatus(String(error));
    }
  }
  const providers = { browser: "浏览器", openai: "OpenAI 兼容" };
  const keys = (
    <>
      <option value="">不使用密钥</option>
      {secrets.map((s) => (
        <option key={s.key}>{s.key}</option>
      ))}
    </>
  );
  return (
    <>
      <SettingGroup title="输入">
        <SettingToggle id="voice.inputEnabled" />
        <SettingSelect id="voice.asrProvider" options={providers} />
        <SettingText id="voice.language" hint="auto 或 BCP-47 语言标签" />
        {v.asrProvider === "openai" && (
          <>
            <SettingText id="voice.asrBaseUrl" />
            <SettingText id="voice.asrModel" />
            <SettingSelect id="voice.asrApiKeySecret">{keys}</SettingSelect>
          </>
        )}
      </SettingGroup>
      <SettingGroup title="朗读">
        <SettingSelect id="voice.ttsProvider" options={providers} />
        {v.ttsProvider === "browser" ? (
          <SettingSelect id="voice.ttsVoice">
            <option value="">系统默认</option>
            {voices.map((x) => (
              <option key={x.voiceURI} value={x.name}>
                {x.name} · {x.lang}
              </option>
            ))}
          </SettingSelect>
        ) : (
          <>
            <SettingText id="voice.ttsBaseUrl" />
            <SettingText id="voice.ttsModel" />
            <SettingSelect id="voice.ttsApiKeySecret">{keys}</SettingSelect>
            <SettingText id="voice.ttsCloudVoice" />
            <SettingText id="voice.ttsStyle" />
          </>
        )}
        <SettingNumber id="voice.ttsRate" min={0.5} max={2} step={0.1} />
        <SettingToggle id="voice.autoReadReplies" />
        <SettingToggle id="voice.readNotifications" />
        <button className="btn" disabled={v.ttsProvider === "browser" && !browser} onClick={test}>
          试听
        </button>{" "}
        <small role="status">{status}</small>
      </SettingGroup>
      <SettingGroup title="兼容服务">
        <SettingToggle
          id="voice.allowLocalEndpoint"
          hint="仅允许本机回环服务。兼容听写会上传录音，兼容朗读会发送文本。"
        />
      </SettingGroup>
    </>
  );
}
