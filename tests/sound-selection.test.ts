import { test, expect } from "bun:test";
import { createSound } from "../src/web/sound";
import { selectionPrompt } from "../src/web/i18n";
test("streaming sound gain, preset, debounce, selection interpolation", () => {
  const tones: { frequency: { value: number }; type: string }[] = [],
    values: number[] = [];
  const context = {
    currentTime: 0,
    createGain: () => ({
      gain: { setValueAtTime: (v: number) => values.push(v), exponentialRampToValueAtTime() {} },
      connect() {},
    }),
    createOscillator() {
      const osc = { frequency: { value: 0 }, type: "", connect() {}, start() {}, stop() {} };
      tones.push(osc);
      return osc;
    },
  };
  const play = createSound(() => context as unknown as AudioContext);
  play(false, "classic", 0.2);
  play(true, "off", 0.2);
  expect(tones.length).toBe(0);
  play(true, "classic", 0.2);
  play(true, "classic", 0.2);
  context.currentTime = 1;
  play(true, "digital", 0.8);
  expect(tones.length).toBe(2);
  expect(tones[0].frequency.value).not.toBe(tones[1].frequency.value);
  expect(values[1] / values[0]).toBe(4);
  for (const lang of ["ja", "en-US"] as const)
    expect(selectionPrompt("{{selection}} → {{targetLanguage}}", "$&", lang, "zh-CN")).toBe("$& → " + lang);
});
