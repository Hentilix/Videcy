import type { CustomThemeColors } from "../core/types";
import { colorKeys, isSafeCssColor } from "../core/theme-registry";
export * from "../core/theme-registry";

export function applyColors(style: CSSStyleDeclaration, colors: CustomThemeColors) {
  for (const key of colorKeys) {
    const prop = "--" + key.replace(/[A-Z]/g, (x) => "-" + x.toLowerCase()),
      value = colors[key];
    if (value === undefined) style.removeProperty(prop);
    else if (isSafeCssColor(value)) style.setProperty(prop, value);
    else throw new Error("非法颜色");
  }
}
