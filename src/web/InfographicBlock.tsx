import { createElement, type ReactNode } from "react";

const tags = new Set("svg g rect line path circle ellipse polyline polygon text tspan title desc".split(" "));
const attributes = new Set(
  "xmlns viewBox width height x y cx cy rx ry r x1 x2 y1 y2 d points fill stroke stroke-width opacity fill-opacity stroke-opacity font-size text-anchor transform".split(
    " ",
  ),
);
// Parse a restricted grammar and rebuild React elements. Never insert raw markup.
function svg(source: string) {
  if (/javascript:|url\s*\(|[&\\]/i.test(source)) return null;
  type Node = { tag: string; props: Record<string, unknown>; children: ReactNode[] };
  const stack: Node[] = [{ tag: "", props: {}, children: [] }];
  let index = 0,
    count = 0;
  const token = /<(\/)?([a-zA-Z]+)((?:\s+[\w-]+\s*=\s*(?:"[^"<>]*"|'[^'<>]*'))*)\s*(\/?)>|([^<>]+)/y;
  while (index < source.length) {
    token.lastIndex = index;
    const match = token.exec(source);
    if (!match || ++count > 2000 || stack.length > 32) return null;
    index = token.lastIndex;
    const [, end, tag, attrs, self, text] = match;
    const parent = stack.at(-1)!;
    if (text) {
      if (text.trim()) parent.children.push(text);
      continue;
    }
    if (!tags.has(tag)) return null;
    if (end) {
      if (parent.tag !== tag || attrs || self) return null;
      stack.pop();
      stack.at(-1)!.children.push(createElement(tag, parent.props, ...parent.children));
      continue;
    }
    if ((stack.length === 1) !== (tag === "svg")) return null;
    const props: Record<string, unknown> = {
      key: count,
      ...(tag === "svg" && { style: { fontFamily: "var(--font-ui)", fontVariantNumeric: "tabular-nums" } }),
    };
    for (const [, name, , value] of attrs.matchAll(/([\w-]+)\s*=\s*(["'])(.*?)\2/gs)) {
      if (!attributes.has(name) || !/^[\w\s.,:+%#()/-]+$/.test(value)) return null;
      if (name === "xmlns" && value !== "http://www.w3.org/2000/svg") return null;
      if (["fill", "stroke"].includes(name) && !/^([a-z]+|#[a-f\d]{3,8})$/i.test(value)) return null;
      props[name.replace(/-(\w)/g, (_, c) => c.toUpperCase())] = value;
    }
    if (self) parent.children.push(createElement(tag, props));
    else stack.push({ tag, props, children: [] });
  }
  const [root] = stack[0].children;
  return stack.length === 1 && stack[0].children.length === 1 && typeof root !== "string" ? root : null;
}
function graphic(source: string) {
  let data;
  try {
    data = JSON.parse(source);
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  const { type, items } = data ?? {};
  if (
    !["bar", "flow", "kpi"].includes(type) ||
    !Array.isArray(items) ||
    !items.length ||
    items.length > 50 ||
    items.some((i) => typeof i?.label !== "string" || (type !== "flow" && !Number.isFinite(i.value)))
  )
    return null;
  const max = Math.max(1, ...items.map((i) => Math.abs(i.value ?? 0)));
  return (
    <svg
      viewBox={"0 0 500 " + items.length * 44}
      role="img"
      fill="currentColor"
      style={{ fontFamily: "var(--font-ui)", fontVariantNumeric: "tabular-nums" }}
    >
      {items.map((item, i) => (
        <g key={i} transform={"translate(0 " + i * 44 + ")"}>
          <text x="4" y="22" fontSize={14}>
            {item.label.slice(0, 20)}
          </text>
          {type === "bar" && (
            <rect
              x="190"
              y="6"
              height="22"
              width={(215 * Math.abs(item.value)) / max}
              fill="currentColor"
              opacity=".45"
            />
          )}
          {type === "flow" ? (
            i + 1 < items.length && (
              <text x="14" y="42" fontSize={14}>
                ↓
              </text>
            )
          ) : (
            <text
              x="492"
              y="24"
              textAnchor="end"
              fontSize={type === "kpi" ? 22 : 14}
              style={{ fontFamily: "var(--font-code)", fontVariantNumeric: "tabular-nums" }}
            >
              {item.value}
            </text>
          )}
        </g>
      ))}
    </svg>
  );
}
export default function InfographicBlock({
  text,
  language,
  children,
}: {
  text: string;
  language: string;
  children: ReactNode;
}) {
  return (text.length <= 64000 && (language === "svg" ? svg(text.trim()) : graphic(text))) || children;
}
