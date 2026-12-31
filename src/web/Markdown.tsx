import { Fragment, memo, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import {createLazy,LazyPanelBoundary} from "./LazyPanel";
import { renderHighlightedCode } from "./syntaxHighlight";
const Graphic = createLazy(()=>import("./InfographicBlock"));

export function sanitizeLinkUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch (error) {
    if (error instanceof TypeError) return null;
    throw error;
  }
}

export function parseInlineNodes(text: string,math=false): ReactNode[] {
  const nodes: ReactNode[] = [];
  const inline = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|\*([^*\n]+)\*|\[([^[\]\n]+)\]\(((?:[^()\n]|\([^()\n]*\))*)\)/g;
  const pattern=math?new RegExp(inline.source+String.raw`|(?<![\\$])\$(?!\s|\d+(?:\.\d+)?(?:\s|$))([^$\n]+?)(?<!\s)\$(?!\$)`,"g"):inline;
  let offset = 0;
  for (const match of text.matchAll(pattern)) {
    const [raw, code, strong, em, label, link,formula] = match;
    const key = match.index;
    if (key > offset) nodes.push(text.slice(offset, key));
    if(formula)nodes.push(<span key={key} className="md-math" data-math="inline">{formula.split(/([\^_](?:\{[^{}]+\}|\w))/).map((part,i)=>i%2?part[0]==="^"?<sup key={i}>{part.slice(1).replace(/[{}]/g,"")}</sup>:<sub key={i}>{part.slice(1).replace(/[{}]/g,"")}</sub>:part)}</span>);
    else if (code) nodes.push(<code key={key}>{code}</code>);
    else if (strong) nodes.push(<strong key={key}>{strong}</strong>);
    else if (em) nodes.push(<em key={key}>{em}</em>);
    else {
      const href = sanitizeLinkUrl(link);
      nodes.push(href ? <a key={key} href={href} target="_blank" rel="noopener noreferrer">{label}</a> : label);
    }
    offset = key + raw.length;
  }
  if (offset < text.length) nodes.push(text.slice(offset));
  return nodes;
}

export type TableAlign = "left" | "center" | "right" | null;

export type Block =
  | { type: "p" | "blockquote" | "h1" | "h2" | "h3"; text: string }
  | { type: "ul" | "ol"; items: string[] }
  | { type: "code"; language: string; text: string }
  | { type: "table"; headers: string[]; alignments: TableAlign[]; rows: string[][] };

const FENCE_RE = /^ {0,3}```\s*(\S*)/;
const HEADING_RE = /^(#{1,3})\s+(.+)/;
const LIST_RE = /^\s*([-*+]|\d+\.)\s+(.+)/;
const MAX_TABLE_CELLS = 10_000;

function isNonTableBlockStart(line: string): boolean {
  return FENCE_RE.test(line) || HEADING_RE.test(line) || LIST_RE.test(line) || line.startsWith(">");
}

function splitTableRow(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return null;
  const cells: string[] = [];
  let cell = "";
  let hasPipe = false, startedWithPipe = false, endedWithPipe = false;
  for (let i = 0; i < trimmed.length;) {
    const ch = trimmed[i]!;
    if (ch === "\\" && trimmed[i + 1] === "|") {
      cell += "|";
      i += 2;
      continue;
    }
    if (ch === "`") {
      const close = trimmed.indexOf("`", i + 1);
      if (close > i + 1) {
        cell += trimmed.slice(i, close + 1).replace(/\\\|/g, "|");
        i = close + 1;
        continue;
      }
    }
    if (ch === "|") {
      hasPipe = true;
      if (i === 0) startedWithPipe = true;
      if (i === trimmed.length - 1) endedWithPipe = true;
      cells.push(cell);
      cell = "";
    } else {
      cell += ch;
    }
    i++;
  }
  if (!hasPipe) return null;
  cells.push(cell);
  if (startedWithPipe) cells.shift();
  if (endedWithPipe) cells.pop();
  return cells.length ? cells.map(value => value.trim()) : null;
}

function parseTableDelimiter(line: string, expectedCols: number): TableAlign[] | null {
  const cells = splitTableRow(line);
  if (!cells || cells.length !== expectedCols) return null;
  const alignments: TableAlign[] = [];
  for (const cell of cells) {
    if (!/^:?-+:?$/.test(cell)) return null;
    const left = cell.startsWith(":"), right = cell.endsWith(":");
    alignments.push(left && right ? "center" : left ? "left" : right ? "right" : null);
  }
  return alignments;
}

function normalizeTableRow(cells: string[], colCount: number): string[] {
  if (cells.length > colCount) return cells.slice(0, colCount);
  while (cells.length < colCount) cells.push("");
  return cells;
}

export function parseMarkdownBlocks(text: string): Block[] {
  const blocks: Block[] = [];
  const lines = text.split(/\r?\n/);
  let previous: Block | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim()) {
      previous = undefined;
      continue;
    }
    const fence = FENCE_RE.exec(line);
    const heading = HEADING_RE.exec(line);
    const list = LIST_RE.exec(line);
    if (fence) {
      const start = ++i;
      while (i < lines.length && !/^ {0,3}```\s*$/.test(lines[i]!)) i++;
      blocks.push({ type: "code", language: fence[1]!.toLowerCase(), text: lines.slice(start, i).join("\n") });
    } else if (heading) {
      const type = (["h1","h2","h3"] as const)[heading[1]!.length - 1]!;
      blocks.push({ type, text: heading[2]! });
    } else if (list) {
      const type = list[1]!.endsWith(".") ? "ol" : "ul";
      if (previous?.type === type) previous.items.push(list[2]!);
      else blocks.push({ type, items: [list[2]!] });
    } else {
      const type = line.startsWith(">") ? "blockquote" : "p";
      const headers = type === "p" && i + 1 < lines.length ? splitTableRow(line) : null;
      const alignments = headers && parseTableDelimiter(lines[i + 1]!, headers.length);
      let content = line.replace(/^> ?/, "");
      if (headers && alignments) {
        const start = i;
        let rows: string[][] | null = headers.length > MAX_TABLE_CELLS ? null : [];
        i++;
        while (i + 1 < lines.length) {
          const next = lines[i + 1]!;
          if (!next.trim() || isNonTableBlockStart(next)) break;
          const cells = splitTableRow(next);
          if (!cells) break;
          // Keep scanning to the block boundary after overflow, without padding more rows.
          if (rows && (rows.length + 1) * headers.length > MAX_TABLE_CELLS) rows = null;
          if (rows) rows.push(normalizeTableRow(cells, headers.length));
          i++;
        }
        if (rows) {
          previous = {type: "table", headers, alignments, rows};
          blocks.push(previous);
          continue;
        }
        content = lines.slice(start, i + 1).join("\n");
      }
      if (previous?.type === type) previous.text += "\n" + content;
      else blocks.push({ type, text: content });
    }
    previous = blocks.at(-1);
  }
  return blocks;
}

function diffClass(line: string) {
  if (line.startsWith("+++")) return "diff-new";
  if (line.startsWith("---")) return "diff-old";
  if (line.startsWith("@@")) return "diff-hunk";
  if (line.startsWith("+")) return "diff-add";
  if (line.startsWith("-")) return "diff-del";
}

type CodeOptions={infographicEnabled?:boolean;showLineNumbers?:boolean;wordWrap?:boolean}
export function CodeBlock({language, text,showLineNumbers,wordWrap}: {language: string; text: string}&CodeOptions) {
  const [copyLabel, setCopyLabel] = useState("复制");
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyId = useRef(0);
  useLayoutEffect(() => {
    setCopyLabel("复制");
    return () => {
      copyId.current++;
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      timerRef.current = null;
    };
  }, [text]);
  async function copy() {
    const id = ++copyId.current;
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    let label = "已复制";
    try {
      await navigator.clipboard.writeText(text);
    } catch (error) {
      label = "复制失败";
      console.error("Clipboard write failed", error);
    }
    if (id !== copyId.current) return;
    setCopyLabel(label);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setCopyLabel("复制");
    }, 2000);
  }
  const diff = language === "diff" || language === "patch";
  return <div className="code-block" data-line-numbers={showLineNumbers===undefined?undefined:showLineNumbers?"on":"off"} data-word-wrap={wordWrap===undefined?undefined:wordWrap?"on":"off"}>
    <div className="code-bar">
      <span className="code-bar-meta">
        <span className="code-lang">{language || "text"}</span>
        <span className="code-lines">{text.split("\n").length} 行</span>
      </span>
      <button className="btn" aria-live="polite" onClick={copy}>{copyLabel}</button>
    </div>
    <pre><code>{diff||showLineNumbers ? text.split("\n").map((line, i) =>
      <Fragment key={i}>{i > 0 && "\n"}{showLineNumbers&&<span className="code-line-no" aria-hidden="true">{i+1}</span>}<span className={diff?diffClass(line):undefined}>{diff ? line : renderHighlightedCode(line, language)}</span></Fragment>
    ) : renderHighlightedCode(text, language)}</code></pre>
  </div>;
}

export const Markdown = memo(function Markdown({text,enabled=true,singleDollarMath,...options}: {text: string; enabled?:boolean;singleDollarMath?:boolean}&CodeOptions) {
  if (!enabled) return <div className="markdown-plain" data-markdown="off">{text}</div>;
  return <>{parseMarkdownBlocks(text).map((block, i) => {
    if (block.type === "code") {
      const code = <CodeBlock key={i} {...block} {...options} />;
      if (!options.infographicEnabled || !["svg","infographic"].includes(block.language)) return code;
      return <LazyPanelBoundary variant="pane" key={i} label="加载信息图" onRetry={Graphic.reset}>
        <Graphic.Component {...block}>{code}</Graphic.Component>
      </LazyPanelBoundary>;
    }
    if (block.type === "table") {
      const renderCells = (cells: string[], Cell: "th" | "td") => cells.map((cell, j) => {
        const align = block.alignments[j];
        return <Cell key={j} style={align ? {textAlign: align} : undefined}>{parseInlineNodes(cell,singleDollarMath)}</Cell>;
      });
      return <div key={i} className="md-table-wrap">
        <table className="md-table">
          <thead><tr>{renderCells(block.headers, "th")}</tr></thead>
          {block.rows.length > 0 && <tbody>{block.rows.map((row, j) =>
            <tr key={j}>{renderCells(row, "td")}</tr>
          )}</tbody>}
        </table>
      </div>;
    }
    if ("items" in block) {
      const List = block.type;
      return <List key={i}>{block.items.map((item, j) => <li key={j}>{parseInlineNodes(item,singleDollarMath)}</li>)}</List>;
    }
    const Tag = block.type;
    return <Tag key={i}>{parseInlineNodes(block.text,singleDollarMath)}</Tag>;
  })}</>;
});
