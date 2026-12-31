import { Fragment, useLayoutEffect, useRef, type ReactNode, type TextareaHTMLAttributes } from "react";

export type TokenKind = "plain" | "comment" | "string" | "number" | "keyword" | "type" | "fn" | "prop" | "punc";

export interface Token {
  kind: TokenKind;
  text: string;
}

const JS_KEYWORDS = new Set([
  "as", "async", "await", "break", "case", "catch", "class", "const", "continue",
  "debugger", "default", "delete", "do", "else", "enum", "export", "extends",
  "false", "finally", "for", "from", "function", "if", "implements", "import",
  "in", "instanceof", "interface", "let", "new", "null", "of", "private",
  "protected", "public", "readonly", "return", "static", "super", "switch",
  "this", "throw", "true", "try", "type", "typeof", "undefined", "var", "void",
  "while", "with", "yield",
]);

const PY_KEYWORDS = new Set([
  "and", "as", "assert", "async", "await", "break", "class", "continue", "def",
  "del", "elif", "else", "except", "False", "finally", "for", "from", "global",
  "if", "import", "in", "is", "lambda", "None", "nonlocal", "not", "or", "pass",
  "raise", "return", "True", "try", "while", "with", "yield",
]);

const GO_KEYWORDS = new Set([
  "break", "case", "chan", "const", "continue", "default", "defer", "else",
  "fallthrough", "false", "for", "func", "go", "goto", "if", "import",
  "interface", "map", "nil", "package", "range", "return", "select", "struct",
  "switch", "true", "type", "var",
]);

const SH_KEYWORDS = new Set([
  "case", "do", "done", "elif", "else", "esac", "export", "fi", "for",
  "function", "if", "in", "local", "return", "then", "until", "while",
]);

type LangGroup = "js" | "json" | "py" | "go" | "sh" | "css" | "plain";

export function normalizeLanguage(lang?: string): LangGroup {
  const l = (lang || "").trim().toLowerCase();
  if (!l || l === "text" || l === "txt" || l === "plain") return "plain";
  if (l === "json" || l === "jsonc") return "json";
  if (["ts", "tsx", "typescript", "js", "jsx", "javascript", "mjs", "cjs"].includes(l)) return "js";
  if (["py", "python"].includes(l)) return "py";
  if (["go", "golang"].includes(l)) return "go";
  if (["sh", "bash", "zsh", "shell", "ps1", "powershell"].includes(l)) return "sh";
  if (["css", "scss", "less"].includes(l)) return "css";
  return "plain";
}

export function inferLanguageFromFilename(filename: string): string {
  const ext = filename.split(".").pop()?.toLowerCase() ?? "";
  if (["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"].includes(ext)) return ext;
  if (ext === "json") return "json";
  if (ext === "py") return "python";
  if (ext === "go") return "go";
  if (ext === "sh" || ext === "bash" || ext === "ps1") return "sh";
  if (ext === "css") return "css";
  return "ts";
}

const TOKEN_RE =
  /(\/\/[^\n]*|\/\*[\s\S]*?\*\/|#[^\n]*)|(`(?:\\[\s\S]|[^`\\])*`|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|(\b0[xXbBoO][\da-fA-F_]+\b|\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)|(\b[A-Za-z_$][\w$]*\b)/g;

const JSON_RE =
  /("(?:\\.|[^"\\\n])*")(\s*:)?|(\b(?:true|false|null)\b)|(-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)/g;

export function tokenizeCode(code: string, language?: string): Token[] {
  const group = normalizeLanguage(language);
  if (group === "plain" || !code) return code ? [{ kind: "plain", text: code }] : [];

  const tokens: Token[] = [];
  let offset = 0;

  if (group === "json") {
    for (const m of code.matchAll(JSON_RE)) {
      const idx = m.index!;
      if (idx > offset) tokens.push({ kind: "plain", text: code.slice(offset, idx) });
      const [full, str, colon, kw, num] = m;
      if (str) {
        tokens.push({ kind: colon ? "prop" : "string", text: str });
        if (colon) tokens.push({ kind: "plain", text: colon });
      } else if (kw) {
        tokens.push({ kind: "keyword", text: kw });
      } else if (num) {
        tokens.push({ kind: "number", text: num });
      } else {
        tokens.push({ kind: "plain", text: full });
      }
      offset = idx + full.length;
    }
    if (offset < code.length) tokens.push({ kind: "plain", text: code.slice(offset) });
    return tokens;
  }

  const kwSet = group === "py" ? PY_KEYWORDS : group === "go" ? GO_KEYWORDS : group === "sh" ? SH_KEYWORDS : JS_KEYWORDS;
  const hashComment = group === "py" || group === "sh";

  for (const m of code.matchAll(TOKEN_RE)) {
    const idx = m.index!;
    if (idx > offset) tokens.push({ kind: "plain", text: code.slice(offset, idx) });
    const [full, comment, str, num, ident] = m;
    if (comment) {
      if (comment.startsWith("#") && !hashComment) {
        tokens.push({ kind: "plain", text: comment });
      } else {
        tokens.push({ kind: "comment", text: comment });
      }
    } else if (str) {
      tokens.push({ kind: "string", text: str });
    } else if (num) {
      tokens.push({ kind: "number", text: num });
    } else if (ident) {
      const after = code.slice(idx + ident.length);
      if (group === "css" && /^\s*:/.test(after)) {
        tokens.push({ kind: "prop", text: ident });
      } else if (kwSet.has(ident)) {
        tokens.push({ kind: "keyword", text: ident });
      } else if (/^\s*\(/.test(after)) {
        tokens.push({ kind: "fn", text: ident });
      } else if (/^[A-Z][\w$]*$/.test(ident)) {
        tokens.push({ kind: "type", text: ident });
      } else if (/^\s*:/.test(after) && (group === "js" || group === "go")) {
        tokens.push({ kind: "prop", text: ident });
      } else {
        tokens.push({ kind: "plain", text: ident });
      }
    } else {
      tokens.push({ kind: "plain", text: full });
    }
    offset = idx + full.length;
  }
  if (offset < code.length) tokens.push({ kind: "plain", text: code.slice(offset) });
  return tokens;
}

export function renderHighlightedCode(code: string, language?: string): ReactNode {
  const tokens = tokenizeCode(code, language);
  return tokens.map((tok, i) =>
    tok.kind === "plain" ? (
      <Fragment key={i}>{tok.text}</Fragment>
    ) : (
      <span key={i} className={`tok-${tok.kind}`}>
        {tok.text}
      </span>
    ),
  );
}

interface HighlightedEditorProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  language?: string;
  wrapClassName?: string;
}

export function HighlightedEditor({
  language,
  wrapClassName = "",
  className = "",
  value = "",
  onScroll,
  ...rest
}: HighlightedEditorProps) {
  const preRef = useRef<HTMLPreElement>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const text = typeof value === "string" ? value : String(value);

  const syncScroll = () => {
    const ta = taRef.current;
    const pre = preRef.current;
    if (ta && pre) {
      pre.scrollTop = ta.scrollTop;
      pre.scrollLeft = ta.scrollLeft;
    }
  };

  useLayoutEffect(syncScroll, [text]);

  return (
    <div className={`hl-editor-wrap ${wrapClassName}`.trim()}>
      <pre ref={preRef} className="hl-editor-layer" aria-hidden="true">
        <code>
          {renderHighlightedCode(text, language)}
          {text.endsWith("\n") ? "\n " : "\n"}
        </code>
      </pre>
      <textarea
        ref={taRef}
        className={`${className} hl-editor-input`.trim()}
        value={text}
        onScroll={(e) => {
          syncScroll();
          onScroll?.(e);
        }}
        {...rest}
      />
    </div>
  );
}
