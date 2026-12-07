/**
 * Zero-dependency O(n) single-pass syntax highlighter for Phase 2 code blocks and file viewer.
 *
 * Guarantees:
 * - Character-by-character scanner (zero regex backtracking, strict forward progress).
 * - Capped at `MAX_HIGHLIGHT_BYTES = 16 * 1024`; larger snippets return a single `plain` token.
 * - Lossless: concatenating every emitted `token.text` always reproduces the exact input `code`.
 */
import { MAX_HIGHLIGHT_BYTES } from "@acr/shared-types";

export { MAX_HIGHLIGHT_BYTES };

export type HighlightTokenKind =
  | "plain"
  | "keyword"
  | "type"
  | "string"
  | "number"
  | "comment"
  | "operator"
  | "punctuation"
  | "property"
  | "tag"
  | "attr"
  | "function"
  | "variable";

export interface HighlightToken {
  kind: HighlightTokenKind;
  text: string;
}

export type HighlightLanguage =
  | "ts"
  | "rust"
  | "python"
  | "json"
  | "html"
  | "css"
  | "sql"
  | "shell"
  | "powershell"
  | "yaml"
  | "toml"
  | "markdown"
  | "plain";

const UTF8_ENCODER = new TextEncoder();

export function normalizeHighlightLang(lang?: string): HighlightLanguage {
  const key = (lang ?? "").trim().toLowerCase();
  switch (key) {
    case "ts":
    case "tsx":
    case "typescript":
    case "js":
    case "jsx":
    case "javascript":
    case "mjs":
    case "cjs":
      return "ts";
    case "rust":
    case "rs":
      return "rust";
    case "python":
    case "py":
      return "python";
    case "json":
    case "jsonc":
      return "json";
    case "html":
    case "html-artifact":
    case "xml":
    case "svg":
      return "html";
    case "css":
    case "scss":
      return "css";
    case "sql":
      return "sql";
    case "bash":
    case "sh":
    case "zsh":
    case "shell":
      return "shell";
    case "powershell":
    case "ps1":
    case "pwsh":
      return "powershell";
    case "yaml":
    case "yml":
      return "yaml";
    case "toml":
      return "toml";
    case "md":
    case "markdown":
      return "markdown";
    default:
      return "plain";
  }
}

function pushToken(out: HighlightToken[], kind: HighlightTokenKind, text: string): void {
  if (!text) return;
  const last = out[out.length - 1];
  if (last && last.kind === kind) {
    last.text += text;
  } else {
    out.push({ kind, text });
  }
}

function isDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function isHexDigit(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x46) ||
    (code >= 0x61 && code <= 0x66)
  );
}

function isAlpha(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isIdentStart(code: number): boolean {
  return isAlpha(code) || code === 0x5f || code === 0x24;
}

function isIdentPart(code: number): boolean {
  return isIdentStart(code) || isDigit(code);
}

function isUpperStart(word: string): boolean {
  const c = word.charCodeAt(0);
  return c >= 0x41 && c <= 0x5a && word.length > 1;
}

function isOperatorChar(ch: string): boolean {
  return (
    ch === "=" || ch === "+" || ch === "-" || ch === "*" || ch === "/" || ch === "%" ||
    ch === "!" || ch === "<" || ch === ">" || ch === "&" || ch === "|" || ch === "^" ||
    ch === "~" || ch === "?" || ch === ":"
  );
}

function isPunctuationChar(ch: string): boolean {
  return (
    ch === "{" || ch === "}" || ch === "(" || ch === ")" || ch === "[" || ch === "]" ||
    ch === "," || ch === ";" || ch === "."
  );
}

function scanQuoted(code: string, start: number, quote: string, multiline: boolean): number {
  const len = code.length;
  let i = start + 1;
  while (i < len) {
    const ch = code[i];
    if (ch === "\\" && i + 1 < len) {
      i += 2;
      continue;
    }
    if (!multiline && (ch === "\n" || ch === "\r")) {
      return i;
    }
    if (ch === quote) {
      return i + 1;
    }
    i += 1;
  }
  return len;
}

function scanTripleQuoted(code: string, start: number, quote: string): number {
  const len = code.length;
  let i = start + 3;
  while (i < len) {
    if (code[i] === "\\" && i + 1 < len) {
      i += 2;
      continue;
    }
    if (code[i] === quote && code[i + 1] === quote && code[i + 2] === quote) {
      return i + 3;
    }
    i += 1;
  }
  return len;
}

function scanLineComment(code: string, start: number): number {
  const nl = code.indexOf("\n", start);
  return nl < 0 ? code.length : nl;
}

function scanBlockComment(code: string, start: number, closeSeq: string): number {
  const end = code.indexOf(closeSeq, start + 2);
  return end < 0 ? code.length : end + closeSeq.length;
}

function scanNumber(code: string, start: number): number {
  const len = code.length;
  let i = start;
  if (code[i] === "0" && i + 1 < len) {
    const next = code[i + 1];
    if (next === "x" || next === "X") {
      i += 2;
      while (i < len && (isHexDigit(code.charCodeAt(i)) || code[i] === "_")) i += 1;
      return i;
    }
    if (next === "b" || next === "B" || next === "o" || next === "O") {
      i += 2;
      while (i < len && (isDigit(code.charCodeAt(i)) || code[i] === "_")) i += 1;
      return i;
    }
  }
  while (i < len && (isDigit(code.charCodeAt(i)) || code[i] === "_")) i += 1;
  if (i < len && code[i] === "." && i + 1 < len && isDigit(code.charCodeAt(i + 1))) {
    i += 1;
    while (i < len && (isDigit(code.charCodeAt(i)) || code[i] === "_")) i += 1;
  }
  if (i < len && (code[i] === "e" || code[i] === "E")) {
    let j = i + 1;
    if (j < len && (code[j] === "+" || code[j] === "-")) j += 1;
    if (j < len && isDigit(code.charCodeAt(j))) {
      i = j;
      while (i < len && (isDigit(code.charCodeAt(i)) || code[i] === "_")) i += 1;
    }
  }
  // Optional Rust/JS numeric suffix (`u64`, `f32`, `n`)
  if (i < len && isAlpha(code.charCodeAt(i))) {
    while (i < len && (isAlpha(code.charCodeAt(i)) || isDigit(code.charCodeAt(i)))) i += 1;
  }
  return i;
}

// ── Keyword tables ──────────────────────────────────────────────────────────

const TS_KEYWORDS = new Set([
  "as", "async", "await", "break", "case", "catch", "class", "const", "continue", "debugger",
  "declare", "default", "delete", "do", "else", "enum", "export", "extends", "false", "finally",
  "for", "from", "function", "if", "implements", "import", "in", "instanceof", "interface",
  "keyof", "let", "new", "null", "of", "private", "protected", "public", "readonly", "return",
  "satisfies", "static", "super", "switch", "this", "throw", "true", "try", "type", "typeof",
  "undefined", "var", "void", "while", "yield",
]);

const TS_TYPES = new Set([
  "string", "number", "boolean", "unknown", "never", "any", "object", "symbol", "bigint",
  "Promise", "Record", "Readonly", "Partial", "Pick", "Omit", "Map", "Set", "Array", "Uint8Array",
]);

const RUST_KEYWORDS = new Set([
  "as", "async", "await", "break", "const", "continue", "crate", "dyn", "else", "enum",
  "extern", "false", "fn", "for", "if", "impl", "in", "let", "loop", "match", "mod", "move",
  "mut", "pub", "ref", "return", "self", "Self", "static", "struct", "super", "trait", "true",
  "type", "unsafe", "use", "where", "while",
]);

const RUST_TYPES = new Set([
  "bool", "char", "str", "i8", "i16", "i32", "i64", "i128", "isize",
  "u8", "u16", "u32", "u64", "u128", "usize", "f32", "f64",
  "String", "Vec", "Option", "Result", "Box", "Arc", "Mutex", "HashMap", "HashSet", "PathBuf",
]);

const PY_KEYWORDS = new Set([
  "False", "None", "True", "and", "as", "assert", "async", "await", "break", "class",
  "continue", "def", "del", "elif", "else", "except", "finally", "for", "from", "global",
  "if", "import", "in", "is", "lambda", "nonlocal", "not", "or", "pass", "raise", "return",
  "try", "while", "with", "yield", "match", "case",
]);

const PY_TYPES = new Set(["int", "float", "str", "bool", "bytes", "list", "dict", "set", "tuple", "object"]);

const SQL_KEYWORDS = new Set([
  "SELECT", "FROM", "WHERE", "INSERT", "INTO", "VALUES", "UPDATE", "SET", "DELETE", "CREATE",
  "TABLE", "INDEX", "DROP", "ALTER", "ADD", "COLUMN", "JOIN", "INNER", "LEFT", "RIGHT", "OUTER",
  "ON", "GROUP", "BY", "ORDER", "ASC", "DESC", "LIMIT", "OFFSET", "HAVING", "AS", "AND", "OR",
  "NOT", "NULL", "IS", "IN", "EXISTS", "PRIMARY", "KEY", "FOREIGN", "REFERENCES", "UNIQUE",
  "DEFAULT", "CHECK", "CONSTRAINT", "BEGIN", "COMMIT", "ROLLBACK", "TRANSACTION", "PRAGMA",
  "DISTINCT", "UNION", "ALL", "CASE", "WHEN", "THEN", "ELSE", "END", "TRUE", "FALSE",
]);

const SHELL_KEYWORDS = new Set([
  "if", "then", "else", "elif", "fi", "for", "in", "do", "done", "while", "until", "case",
  "esac", "function", "return", "export", "local", "readonly", "set", "unset", "exit", "break",
  "continue", "true", "false",
]);

const PS_KEYWORDS = new Set([
  "if", "else", "elseif", "switch", "for", "foreach", "while", "do", "until", "function",
  "param", "return", "try", "catch", "finally", "throw", "break", "continue", "in", "begin",
  "process", "end", "class", "enum", "using", "true", "false", "null",
]);

// ── Language lexers ─────────────────────────────────────────────────────────

function lexCLike(
  code: string,
  keywords: ReadonlySet<string>,
  types: ReadonlySet<string>,
  options: { rustMode?: boolean; templateStrings?: boolean },
): HighlightToken[] {
  const out: HighlightToken[] = [];
  const len = code.length;
  let i = 0;

  while (i < len) {
    const ch = code[i] ?? "";
    const cc = code.charCodeAt(i);

    // Line comment `//`
    if (ch === "/" && code[i + 1] === "/") {
      const end = scanLineComment(code, i);
      pushToken(out, "comment", code.slice(i, end));
      i = end;
      continue;
    }

    // Block comment `/* ... */`
    if (ch === "/" && code[i + 1] === "*") {
      const end = scanBlockComment(code, i, "*/");
      pushToken(out, "comment", code.slice(i, end));
      i = end;
      continue;
    }

    // Strings
    if (ch === "\"" || (ch === "`" && options.templateStrings)) {
      const end = scanQuoted(code, i, ch, ch === "`");
      pushToken(out, "string", code.slice(i, end));
      i = end;
      continue;
    }
    if (ch === "'") {
      if (options.rustMode) {
        // Distinguish Rust lifetimes `'a` / `'static` from char literals `'x'` / `'\n'`
        const next = code[i + 1];
        if (next && next !== "'" && next !== "\\" && code[i + 2] !== "'") {
          let j = i + 1;
          while (j < len && isIdentPart(code.charCodeAt(j))) j += 1;
          if (j > i + 1) {
            pushToken(out, "type", code.slice(i, j));
            i = j;
            continue;
          }
        }
      }
      const end = scanQuoted(code, i, "'", false);
      pushToken(out, "string", code.slice(i, end));
      i = end;
      continue;
    }

    // Rust attributes `#[...]` (bounded to current line for strict O(n))
    if (options.rustMode && ch === "#" && (code[i + 1] === "[" || (code[i + 1] === "!" && code[i + 2] === "["))) {
      const lineEnd = scanLineComment(code, i);
      let end = lineEnd;
      for (let k = i + 2; k < lineEnd; k += 1) {
        if (code[k] === "]") {
          end = k + 1;
          break;
        }
      }
      pushToken(out, "attr", code.slice(i, end));
      i = end;
      continue;
    }

    // Numbers
    if (isDigit(cc)) {
      const end = scanNumber(code, i);
      pushToken(out, "number", code.slice(i, end));
      i = end;
      continue;
    }

    // Identifiers, keywords, types, functions
    if (isIdentStart(cc)) {
      let j = i + 1;
      while (j < len && isIdentPart(code.charCodeAt(j))) j += 1;
      const word = code.slice(i, j);
      if (keywords.has(word)) {
        pushToken(out, "keyword", word);
      } else if (types.has(word) || isUpperStart(word)) {
        pushToken(out, "type", word);
      } else if (code[j] === "(" || (options.rustMode && code[j] === "!")) {
        pushToken(out, "function", word);
      } else {
        pushToken(out, "plain", word);
      }
      i = j;
      continue;
    }

    if (isOperatorChar(ch)) {
      pushToken(out, "operator", ch);
      i += 1;
      continue;
    }

    if (isPunctuationChar(ch)) {
      pushToken(out, "punctuation", ch);
      i += 1;
      continue;
    }

    pushToken(out, "plain", ch);
    i += 1;
  }

  return out;
}

function lexPython(code: string): HighlightToken[] {
  const out: HighlightToken[] = [];
  const len = code.length;
  let i = 0;

  while (i < len) {
    const ch = code[i] ?? "";
    const cc = code.charCodeAt(i);

    if (ch === "#") {
      const end = scanLineComment(code, i);
      pushToken(out, "comment", code.slice(i, end));
      i = end;
      continue;
    }

    if (ch === "@" && (i === 0 || code[i - 1] === "\n" || code[i - 1] === " " || code[i - 1] === "\t")) {
      let j = i + 1;
      while (j < len && (isIdentPart(code.charCodeAt(j)) || code[j] === ".")) j += 1;
      pushToken(out, "attr", code.slice(i, j));
      i = j;
      continue;
    }

    if (ch === "\"" || ch === "'") {
      const end =
        code[i + 1] === ch && code[i + 2] === ch ? scanTripleQuoted(code, i, ch) : scanQuoted(code, i, ch, false);
      pushToken(out, "string", code.slice(i, end));
      i = end;
      continue;
    }

    if (isDigit(cc)) {
      const end = scanNumber(code, i);
      pushToken(out, "number", code.slice(i, end));
      i = end;
      continue;
    }

    if (isIdentStart(cc)) {
      let j = i + 1;
      while (j < len && isIdentPart(code.charCodeAt(j))) j += 1;
      const word = code.slice(i, j);
      if (PY_KEYWORDS.has(word)) {
        pushToken(out, "keyword", word);
      } else if (PY_TYPES.has(word) || isUpperStart(word)) {
        pushToken(out, "type", word);
      } else if (code[j] === "(") {
        pushToken(out, "function", word);
      } else {
        pushToken(out, "plain", word);
      }
      i = j;
      continue;
    }

    if (isOperatorChar(ch)) {
      pushToken(out, "operator", ch);
      i += 1;
      continue;
    }

    if (isPunctuationChar(ch)) {
      pushToken(out, "punctuation", ch);
      i += 1;
      continue;
    }

    pushToken(out, "plain", ch);
    i += 1;
  }

  return out;
}

function lexJson(code: string): HighlightToken[] {
  const out: HighlightToken[] = [];
  const len = code.length;
  let i = 0;

  while (i < len) {
    const ch = code[i] ?? "";
    const cc = code.charCodeAt(i);

    if (ch === "/" && code[i + 1] === "/") {
      const end = scanLineComment(code, i);
      pushToken(out, "comment", code.slice(i, end));
      i = end;
      continue;
    }

    if (ch === "\"") {
      const end = scanQuoted(code, i, "\"", false);
      let k = end;
      while (k < len && (code[k] === " " || code[k] === "\t")) k += 1;
      const kind: HighlightTokenKind = code[k] === ":" ? "property" : "string";
      pushToken(out, kind, code.slice(i, end));
      i = end;
      continue;
    }

    if (isDigit(cc) || (ch === "-" && i + 1 < len && isDigit(code.charCodeAt(i + 1)))) {
      const end = scanNumber(code, ch === "-" ? i + 1 : i);
      pushToken(out, "number", code.slice(i, end));
      i = end;
      continue;
    }

    if (isAlpha(cc)) {
      let j = i + 1;
      while (j < len && isAlpha(code.charCodeAt(j))) j += 1;
      const word = code.slice(i, j);
      pushToken(out, word === "true" || word === "false" || word === "null" ? "keyword" : "plain", word);
      i = j;
      continue;
    }

    if (ch === ":" || ch === "," || ch === "{" || ch === "}" || ch === "[" || ch === "]") {
      pushToken(out, "punctuation", ch);
      i += 1;
      continue;
    }

    pushToken(out, "plain", ch);
    i += 1;
  }

  return out;
}

function lexHtml(code: string): HighlightToken[] {
  const out: HighlightToken[] = [];
  const len = code.length;
  let i = 0;

  while (i < len) {
    if (code.startsWith("<!--", i)) {
      const end = code.indexOf("-->", i + 4);
      const stop = end < 0 ? len : end + 3;
      pushToken(out, "comment", code.slice(i, stop));
      i = stop;
      continue;
    }

    if (code[i] === "<") {
      let j = i + 1;
      if (j < len && (code[j] === "/" || code[j] === "!")) j += 1;
      const nameStart = j;
      while (j < len && (isIdentPart(code.charCodeAt(j)) || code[j] === "-" || code[j] === ":")) j += 1;
      if (j > nameStart) {
        pushToken(out, "punctuation", code.slice(i, nameStart));
        pushToken(out, "tag", code.slice(nameStart, j));
        i = j;
        // Scan attributes until `>`
        while (i < len && code[i] !== ">") {
          const ch = code[i] ?? "";
          if (ch === "/" && code[i + 1] === ">") {
            pushToken(out, "punctuation", "/>");
            i += 2;
            break;
          }
          if (ch === "\"" || ch === "'") {
            const end = scanQuoted(code, i, ch, true);
            pushToken(out, "string", code.slice(i, end));
            i = end;
            continue;
          }
          if (ch === "=") {
            pushToken(out, "operator", "=");
            i += 1;
            continue;
          }
          if (isIdentStart(code.charCodeAt(i)) || ch === "-" || ch === ":") {
            let aEnd = i + 1;
            while (aEnd < len && (isIdentPart(code.charCodeAt(aEnd)) || code[aEnd] === "-" || code[aEnd] === ":")) {
              aEnd += 1;
            }
            pushToken(out, "attr", code.slice(i, aEnd));
            i = aEnd;
            continue;
          }
          pushToken(out, "plain", ch);
          i += 1;
        }
        if (i < len && code[i] === ">") {
          pushToken(out, "punctuation", ">");
          i += 1;
        }
        continue;
      }
    }

    // Consume plain text until next `<`
    const start = i;
    i += 1;
    while (i < len && code[i] !== "<") i += 1;
    pushToken(out, "plain", code.slice(start, i));
  }

  return out;
}

function lexCss(code: string): HighlightToken[] {
  const out: HighlightToken[] = [];
  const len = code.length;
  let i = 0;
  let inBlock = false;

  while (i < len) {
    const ch = code[i] ?? "";
    const cc = code.charCodeAt(i);

    if (ch === "/" && code[i + 1] === "*") {
      const end = scanBlockComment(code, i, "*/");
      pushToken(out, "comment", code.slice(i, end));
      i = end;
      continue;
    }

    if (ch === "\"" || ch === "'") {
      const end = scanQuoted(code, i, ch, false);
      pushToken(out, "string", code.slice(i, end));
      i = end;
      continue;
    }

    if (ch === "{") {
      inBlock = true;
      pushToken(out, "punctuation", ch);
      i += 1;
      continue;
    }

    if (ch === "}") {
      inBlock = false;
      pushToken(out, "punctuation", ch);
      i += 1;
      continue;
    }

    if (ch === "@") {
      let j = i + 1;
      while (j < len && (isAlpha(code.charCodeAt(j)) || code[j] === "-")) j += 1;
      pushToken(out, "keyword", code.slice(i, j));
      i = j;
      continue;
    }

    if (ch === "#" && i + 1 < len && isHexDigit(code.charCodeAt(i + 1))) {
      let j = i + 1;
      while (j < len && isHexDigit(code.charCodeAt(j))) j += 1;
      pushToken(out, inBlock ? "number" : "tag", code.slice(i, j));
      i = j;
      continue;
    }

    if (isDigit(cc)) {
      let end = scanNumber(code, i);
      if (end < len && code[end] === "%") end += 1;
      pushToken(out, "number", code.slice(i, end));
      i = end;
      continue;
    }

    if (isAlpha(cc) || ch === "-") {
      let j = i + 1;
      while (j < len && (isIdentPart(code.charCodeAt(j)) || code[j] === "-")) j += 1;
      const word = code.slice(i, j);
      if (inBlock) {
        let k = j;
        while (k < len && (code[k] === " " || code[k] === "\t")) k += 1;
        if (code[k] === ":") {
          pushToken(out, "property", word);
        } else if (code[j] === "(") {
          pushToken(out, "function", word);
        } else {
          pushToken(out, "plain", word);
        }
      } else {
        pushToken(out, "tag", word);
      }
      i = j;
      continue;
    }

    if (isPunctuationChar(ch) || ch === ":") {
      pushToken(out, "punctuation", ch);
      i += 1;
      continue;
    }

    pushToken(out, "plain", ch);
    i += 1;
  }

  return out;
}

function lexSql(code: string): HighlightToken[] {
  const out: HighlightToken[] = [];
  const len = code.length;
  let i = 0;

  while (i < len) {
    const ch = code[i] ?? "";
    const cc = code.charCodeAt(i);

    if (ch === "-" && code[i + 1] === "-") {
      const end = scanLineComment(code, i);
      pushToken(out, "comment", code.slice(i, end));
      i = end;
      continue;
    }

    if (ch === "/" && code[i + 1] === "*") {
      const end = scanBlockComment(code, i, "*/");
      pushToken(out, "comment", code.slice(i, end));
      i = end;
      continue;
    }

    if (ch === "'" || ch === "\"") {
      const end = scanQuoted(code, i, ch, false);
      pushToken(out, "string", code.slice(i, end));
      i = end;
      continue;
    }

    if (isDigit(cc)) {
      const end = scanNumber(code, i);
      pushToken(out, "number", code.slice(i, end));
      i = end;
      continue;
    }

    if (isIdentStart(cc)) {
      let j = i + 1;
      while (j < len && isIdentPart(code.charCodeAt(j))) j += 1;
      const word = code.slice(i, j);
      if (SQL_KEYWORDS.has(word.toUpperCase())) {
        pushToken(out, "keyword", word);
      } else if (code[j] === "(") {
        pushToken(out, "function", word);
      } else {
        pushToken(out, "plain", word);
      }
      i = j;
      continue;
    }

    if (isOperatorChar(ch)) {
      pushToken(out, "operator", ch);
      i += 1;
      continue;
    }

    if (isPunctuationChar(ch)) {
      pushToken(out, "punctuation", ch);
      i += 1;
      continue;
    }

    pushToken(out, "plain", ch);
    i += 1;
  }

  return out;
}

function lexShell(code: string, powershell: boolean): HighlightToken[] {
  const keywords = powershell ? PS_KEYWORDS : SHELL_KEYWORDS;
  const out: HighlightToken[] = [];
  const len = code.length;
  let i = 0;

  while (i < len) {
    const ch = code[i] ?? "";
    const cc = code.charCodeAt(i);

    if (ch === "#") {
      const end = scanLineComment(code, i);
      pushToken(out, "comment", code.slice(i, end));
      i = end;
      continue;
    }

    if (powershell && ch === "<" && code[i + 1] === "#") {
      const end = scanBlockComment(code, i, "#>");
      pushToken(out, "comment", code.slice(i, end));
      i = end;
      continue;
    }

    if (ch === "\"" || ch === "'") {
      const end = scanQuoted(code, i, ch, false);
      pushToken(out, "string", code.slice(i, end));
      i = end;
      continue;
    }

    if (ch === "$") {
      let j = i + 1;
      if (code[j] === "{") {
        const close = code.indexOf("}", j + 1);
        j = close < 0 ? len : close + 1;
      } else {
        while (j < len && (isIdentPart(code.charCodeAt(j)) || (powershell && code[j] === ":"))) j += 1;
      }
      pushToken(out, "variable", code.slice(i, j));
      i = j;
      continue;
    }

    if (isDigit(cc)) {
      const end = scanNumber(code, i);
      pushToken(out, "number", code.slice(i, end));
      i = end;
      continue;
    }

    if (isAlpha(cc) || ch === "_") {
      let j = i + 1;
      while (j < len && (isIdentPart(code.charCodeAt(j)) || code[j] === "-")) j += 1;
      const word = code.slice(i, j);
      if (keywords.has(word.toLowerCase())) {
        pushToken(out, "keyword", word);
      } else {
        pushToken(out, "plain", word);
      }
      i = j;
      continue;
    }

    if (isOperatorChar(ch)) {
      pushToken(out, "operator", ch);
      i += 1;
      continue;
    }

    if (isPunctuationChar(ch)) {
      pushToken(out, "punctuation", ch);
      i += 1;
      continue;
    }

    pushToken(out, "plain", ch);
    i += 1;
  }

  return out;
}

function lexConfigLine(code: string, toml: boolean): HighlightToken[] {
  const out: HighlightToken[] = [];
  const len = code.length;
  let i = 0;

  while (i < len) {
    const lineEnd = code.indexOf("\n", i);
    const end = lineEnd < 0 ? len : lineEnd;
    const line = code.slice(i, end);

    let p = 0;
    while (p < line.length && (line[p] === " " || line[p] === "\t")) p += 1;
    if (p > 0) pushToken(out, "plain", line.slice(0, p));

    if (p < line.length) {
      if (line[p] === "#") {
        pushToken(out, "comment", line.slice(p));
      } else if (toml && line[p] === "[") {
        pushToken(out, "tag", line.slice(p));
      } else {
        const sepChar = toml ? "=" : ":";
        let sep = -1;
        let inQuote: string | null = null;
        for (let k = p; k < line.length; k += 1) {
          const c = line[k];
          if (inQuote) {
            if (c === "\\" && k + 1 < line.length) {
              k += 1;
            } else if (c === inQuote) {
              inQuote = null;
            }
          } else if (c === "\"" || c === "'") {
            inQuote = c;
          } else if (c === "#") {
            break;
          } else if (c === sepChar && (toml || k + 1 === line.length || line[k + 1] === " " || line[k + 1] === "\t")) {
            sep = k;
            break;
          }
        }
        if (sep > p) {
          pushToken(out, "property", line.slice(p, sep));
          pushToken(out, "punctuation", sepChar);
          lexConfigValue(line.slice(sep + 1), out);
        } else {
          lexConfigValue(line.slice(p), out);
        }
      }
    }

    if (lineEnd >= 0) {
      pushToken(out, "plain", "\n");
      i = lineEnd + 1;
    } else {
      i = len;
    }
  }

  return out;
}

function lexConfigValue(segment: string, out: HighlightToken[]): void {
  const len = segment.length;
  let i = 0;
  while (i < len) {
    const ch = segment[i] ?? "";
    const cc = segment.charCodeAt(i);
    if (ch === "#") {
      pushToken(out, "comment", segment.slice(i));
      return;
    }
    if (ch === "\"" || ch === "'") {
      const end = scanQuoted(segment, i, ch, false);
      pushToken(out, "string", segment.slice(i, end));
      i = end;
      continue;
    }
    if (isDigit(cc)) {
      const end = scanNumber(segment, i);
      pushToken(out, "number", segment.slice(i, end));
      i = end;
      continue;
    }
    if (isAlpha(cc)) {
      let j = i + 1;
      while (j < len && isIdentPart(segment.charCodeAt(j))) j += 1;
      const word = segment.slice(i, j);
      const lower = word.toLowerCase();
      pushToken(out, lower === "true" || lower === "false" || lower === "null" ? "keyword" : "plain", word);
      i = j;
      continue;
    }
    pushToken(out, "plain", ch);
    i += 1;
  }
}

function lexMarkdownSource(code: string): HighlightToken[] {
  const out: HighlightToken[] = [];
  const len = code.length;
  let i = 0;

  while (i < len) {
    const lineEnd = code.indexOf("\n", i);
    const end = lineEnd < 0 ? len : lineEnd;
    const line = code.slice(i, end);
    const trimmed = line.trimStart();

    if (trimmed.startsWith("#")) {
      pushToken(out, "keyword", line);
    } else if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      pushToken(out, "tag", line);
    } else if (trimmed.startsWith(">")) {
      pushToken(out, "comment", line);
    } else {
      let k = 0;
      while (k < line.length) {
        if (line[k] === "`") {
          const close = line.indexOf("`", k + 1);
          if (close > k) {
            pushToken(out, "string", line.slice(k, close + 1));
            k = close + 1;
            continue;
          }
        }
        pushToken(out, "plain", line[k] ?? "");
        k += 1;
      }
    }

    if (lineEnd >= 0) {
      pushToken(out, "plain", "\n");
      i = lineEnd + 1;
    } else {
      i = len;
    }
  }

  return out;
}

/** Tokenizes `code` in a single O(n) pass; returns a single `plain` token when over `MAX_HIGHLIGHT_BYTES`. */
export function highlightCode(code: string, lang?: string): HighlightToken[] {
  if (!code) return [];
  if (code.length > MAX_HIGHLIGHT_BYTES || UTF8_ENCODER.encode(code).length > MAX_HIGHLIGHT_BYTES) {
    return [{ kind: "plain", text: code }];
  }

  const normalized = normalizeHighlightLang(lang);
  switch (normalized) {
    case "ts":
      return lexCLike(code, TS_KEYWORDS, TS_TYPES, { templateStrings: true });
    case "rust":
      return lexCLike(code, RUST_KEYWORDS, RUST_TYPES, { rustMode: true });
    case "python":
      return lexPython(code);
    case "json":
      return lexJson(code);
    case "html":
      return lexHtml(code);
    case "css":
      return lexCss(code);
    case "sql":
      return lexSql(code);
    case "shell":
      return lexShell(code, false);
    case "powershell":
      return lexShell(code, true);
    case "yaml":
      return lexConfigLine(code, false);
    case "toml":
      return lexConfigLine(code, true);
    case "markdown":
      return lexMarkdownSource(code);
    case "plain":
      return [{ kind: "plain", text: code }];
  }
}

/** Splits a flat token stream into per-line token arrays for line-numbered code viewers. */
export function splitHighlightLines(tokens: readonly HighlightToken[]): HighlightToken[][] {
  const lines: HighlightToken[][] = [[]];
  for (const token of tokens) {
    if (!token.text.includes("\n")) {
      lines[lines.length - 1]!.push(token);
      continue;
    }
    const parts = token.text.split("\n");
    for (let idx = 0; idx < parts.length; idx += 1) {
      const part = parts[idx] ?? "";
      if (part.length > 0) {
        lines[lines.length - 1]!.push({ kind: token.kind, text: part });
      }
      if (idx + 1 < parts.length) {
        lines.push([]);
      }
    }
  }
  return lines;
}
