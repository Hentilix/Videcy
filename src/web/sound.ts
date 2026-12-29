import type { SoundPreset } from "../core/types";
const tones = {
  classic: [640, "sine"],
  digital: [970, "square"],
  retro: [330, "triangle"],
  ethereal: [1240, "sine"],
} as const;
export function createSound(factory = () => new AudioContext()) {
  let audio: AudioContext | undefined,
    last = -Infinity;
  return (enabled: boolean, preset: SoundPreset, volume: number) => {
    if (!enabled || preset === "off" || !volume) return;
    audio ??= factory();
    if (audio.state === "suspended") void audio.resume();
    const now = audio.currentTime;
    if (now - last < 0.08) return;
    last = now;
    const osc = audio.createOscillator(),
      gain = audio.createGain();
    osc.frequency.value = tones[preset][0];
    osc.type = tones[preset][1];
    gain.gain.setValueAtTime(volume * 0.065, now);
    gain.gain.exponentialRampToValueAtTime(0.00001, now + 0.055);
    osc.connect(gain);
    gain.connect(audio.destination);
    osc.start(now);
    osc.stop(now + 0.06);
  };
}
export const playSound = createSound();
