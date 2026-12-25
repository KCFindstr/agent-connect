/**
 * Syntax highlighting for chat code blocks, the file viewer and diffs, built on `refractor` (Prism
 * grammars that return a plain node tree: no HTML strings, no globals, no DOM, no `eval`).
 *
 * Guarantees:
 * - Lossless: concatenating every emitted `token.text` always reproduces the exact input `code`.
 * - Bounded: inputs over `HIGHLIGHT_MAX_BYTES` (UTF-8) come back as a single `plain` token, and any
 *   single line over `HIGHLIGHT_MAX_LINE_CHARS` (minified bundles, data blobs) stays plain while the
 *   lines around it are still highlighted, so one huge line can never stall the main thread.
 * - Safe: callers render tokens as React text nodes, never as markup.
 */
import { refractor } from "refractor/core";
import bash from "refractor/bash";
import c from "refractor/c";
import cpp from "refractor/cpp";
import csharp from "refractor/csharp";
import css from "refractor/css";
import diff from "refractor/diff";
import docker from "refractor/docker";
import go from "refractor/go";
import graphql from "refractor/graphql";
import ini from "refractor/ini";
import java from "refractor/java";
import javascript from "refractor/javascript";
import json from "refractor/json";
import jsx from "refractor/jsx";
import kotlin from "refractor/kotlin";
import makefile from "refractor/makefile";
import markdown from "refractor/markdown";
import markup from "refractor/markup";
import php from "refractor/php";
import powershell from "refractor/powershell";
import python from "refractor/python";
import ruby from "refractor/ruby";
import rust from "refractor/rust";
import scss from "refractor/scss";
import sql from "refractor/sql";
import swift from "refractor/swift";
import toml from "refractor/toml";
import tsx from "refractor/tsx";
import typescript from "refractor/typescript";
import yaml from "refractor/yaml";

for (const syntax of [
  bash, c, cpp, csharp, css, diff, docker, go, graphql, ini, java, javascript, json, jsx, kotlin, makefile, markdown, markup, php,
  powershell, python, ruby, rust, scss, sql, swift, toml, tsx, typescript, yaml,
]) {
  refractor.register(syntax);
}

/** Largest snippet (UTF-8 bytes) that is highlighted at all; bigger inputs render as plain text. */
export const HIGHLIGHT_MAX_BYTES = 256 * 1024;

/** The same limit where the interface is not waiting (the file viewer's worker). */
export const HIGHLIGHT_BACKGROUND_MAX_BYTES = 1024 * 1024;

/** Longest single line (UTF-16 units) that is highlighted; longer lines stay plain. */
export const HIGHLIGHT_MAX_LINE_CHARS = 4000;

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
  | "variable"
  | "inserted"
  | "deleted";

export interface HighlightToken {
  kind: HighlightTokenKind;
  text: string;
}

/** Canonical language ids; `plain` means no highlighting. */
export type HighlightLanguage =
  | "typescript"
  | "tsx"
  | "javascript"
  | "jsx"
  | "rust"
  | "python"
  | "go"
  | "c"
  | "cpp"
  | "csharp"
  | "java"
  | "kotlin"
  | "swift"
  | "ruby"
  | "php"
  | "json"
  | "yaml"
  | "toml"
  | "html"
  | "xml"
  | "css"
  | "scss"
  | "sql"
  | "shell"
  | "powershell"
  | "markdown"
  | "graphql"
  | "dockerfile"
  | "diff"
  | "ini"
  | "makefile"
  | "plain";

type Grammar = Exclude<HighlightLanguage, "html" | "xml" | "shell" | "dockerfile" | "plain"> | "markup" | "bash" | "docker";

const GRAMMAR: Readonly<Record<Exclude<HighlightLanguage, "plain">, Grammar>> = {
  typescript: "typescript",
  tsx: "tsx",
  javascript: "javascript",
  jsx: "jsx",
  rust: "rust",
  python: "python",
  go: "go",
  c: "c",
  cpp: "cpp",
  csharp: "csharp",
  java: "java",
  kotlin: "kotlin",
  swift: "swift",
  ruby: "ruby",
  php: "php",
  json: "json",
  yaml: "yaml",
  toml: "toml",
  html: "markup",
  xml: "markup",
  css: "css",
  scss: "scss",
  sql: "sql",
  shell: "bash",
  powershell: "powershell",
  markdown: "markdown",
  graphql: "graphql",
  dockerfile: "docker",
  diff: "diff",
  ini: "ini",
  makefile: "makefile",
};

const LANGUAGE_LABELS: Readonly<Record<HighlightLanguage, string>> = {
  typescript: "TypeScript",
  tsx: "TSX",
  javascript: "JavaScript",
  jsx: "JSX",
  rust: "Rust",
  python: "Python",
  go: "Go",
  c: "C",
  cpp: "C++",
  csharp: "C#",
  java: "Java",
  kotlin: "Kotlin",
  swift: "Swift",
  ruby: "Ruby",
  php: "PHP",
  json: "JSON",
  yaml: "YAML",
  toml: "TOML",
  html: "HTML",
  xml: "XML",
  css: "CSS",
  scss: "SCSS",
  sql: "SQL",
  shell: "Shell",
  powershell: "PowerShell",
  markdown: "Markdown",
  graphql: "GraphQL",
  dockerfile: "Dockerfile",
  diff: "Diff",
  ini: "INI",
  makefile: "Makefile",
  plain: "Text",
};

const ALIASES: Readonly<Record<string, HighlightLanguage>> = {
  ts: "typescript", typescript: "typescript", mts: "typescript", cts: "typescript",
  tsx: "tsx",
  js: "javascript", javascript: "javascript", mjs: "javascript", cjs: "javascript", node: "javascript",
  jsx: "jsx",
  rs: "rust", rust: "rust",
  py: "python", python: "python", python3: "python", pyi: "python", pyw: "python",
  go: "go", golang: "go",
  c: "c", h: "c",
  cpp: "cpp", "c++": "cpp", cc: "cpp", cxx: "cpp", hpp: "cpp", hh: "cpp", hxx: "cpp", "h++": "cpp", ino: "cpp",
  cs: "csharp", csharp: "csharp", "c#": "csharp", csx: "csharp",
  java: "java",
  kt: "kotlin", kts: "kotlin", kotlin: "kotlin",
  swift: "swift",
  rb: "ruby", ruby: "ruby", gemspec: "ruby", rake: "ruby",
  php: "php",
  json: "json", jsonc: "json", json5: "json", webmanifest: "json",
  yaml: "yaml", yml: "yaml",
  toml: "toml",
  html: "html", htm: "html", xhtml: "html", "html-artifact": "html", markup: "html",
  xml: "xml", svg: "xml", xsd: "xml", xsl: "xml", plist: "xml", csproj: "xml", props: "xml", targets: "xml",
  css: "css", less: "css",
  scss: "scss",
  sql: "sql", psql: "sql", sqlite: "sql", mysql: "sql", pgsql: "sql",
  sh: "shell", bash: "shell", zsh: "shell", shell: "shell", ksh: "shell", shellscript: "shell", console: "shell",
  ps1: "powershell", psm1: "powershell", psd1: "powershell", powershell: "powershell", pwsh: "powershell", ps: "powershell",
  md: "markdown", markdown: "markdown", mdx: "markdown",
  graphql: "graphql", gql: "graphql",
  docker: "dockerfile", dockerfile: "dockerfile", containerfile: "dockerfile",
  diff: "diff", patch: "diff",
  ini: "ini", cfg: "ini", editorconfig: "ini", gitconfig: "ini", npmrc: "ini",
  makefile: "makefile", make: "makefile", mk: "makefile", mak: "makefile",
};

export function normalizeHighlightLang(lang?: string): HighlightLanguage {
  const key = (lang ?? "").trim().toLowerCase();
  return Object.hasOwn(ALIASES, key) ? (ALIASES[key] ?? "plain") : "plain";
}

/** Human label for a language badge (`TypeScript`, `C++`, `Text`). */
export function highlightLanguageLabel(lang: HighlightLanguage): string {
  return LANGUAGE_LABELS[lang];
}

const FILE_NAME_LANGUAGES: Readonly<Record<string, HighlightLanguage>> = {
  dockerfile: "dockerfile",
  containerfile: "dockerfile",
  gemfile: "ruby",
  rakefile: "ruby",
  podfile: "ruby",
  ".bashrc": "shell",
  ".bash_profile": "shell",
  ".zshrc": "shell",
  ".profile": "shell",
  "cargo.lock": "toml",
  "pipfile": "toml",
  ".gitconfig": "ini",
  ".editorconfig": "ini",
  ".npmrc": "ini",
  "tsconfig.json": "json",
  makefile: "makefile",
  gnumakefile: "makefile",
};

/** Language for a repo-relative or absolute file path, by file name first and then extension. */
export function languageForPath(path: string): HighlightLanguage {
  const cut = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  const name = path.slice(cut + 1).toLowerCase();
  if (!name) return "plain";
  if (Object.prototype.hasOwnProperty.call(FILE_NAME_LANGUAGES, name)) {
    return FILE_NAME_LANGUAGES[name]!;
  }
  if (name.startsWith("dockerfile.") || name.endsWith(".dockerfile")) return "dockerfile";
  const dot = name.lastIndexOf(".");
  if (dot < 0) return "plain";
  return normalizeHighlightLang(name.slice(dot + 1));
}

/** Prism token type or alias to display kind; `null` inherits the enclosing token's kind. */
const KIND_BY_CLASS: Readonly<Record<string, HighlightTokenKind | null>> = {
  comment: "comment", prolog: "comment", doctype: "comment", cdata: "comment", shebang: "comment", blockquote: "comment",
  keyword: "keyword", boolean: "keyword", important: "keyword", atrule: "keyword", rule: "keyword", nil: "keyword",
  null: "keyword", directive: "keyword", "directive-hash": "keyword", title: "keyword",
  preprocessor: "keyword", "keyword-control": "keyword",
  "class-name": "type", builtin: "type", namespace: "type", "type-annotation": "type", "lifetime-annotation": "type",
  generic: "type", "type-definition": "type", scalar: "type", object: "type", "class": "type",
  string: "string", char: "string", regex: "string", "template-string": "string", "string-literal": "string",
  "triple-quoted-string": "string", url: "string", "attr-value": "string", code: "string", "code-snippet": "string",
  description: "string", heredoc: "string",
  number: "number", hexcode: "number", color: "number", unit: "number", datetime: "number", "file-descriptor": "number",
  operator: "operator",
  punctuation: "punctuation",
  property: "property", key: "property",
  tag: "tag", selector: "tag", table: "tag", section: "tag", coord: "tag", "section-header": "tag",
  "attr-name": "attr", attribute: "attr", annotation: "attr", decorator: "attr",
  function: "function", "function-definition": "function", method: "function", macro: "function",
  "function-name": "function", "generic-function": "function", "definition-query": "function",
  "definition-mutation": "function", fragment: "function",
  variable: "variable", constant: "variable", symbol: "variable", entity: "variable", "assign-left": "variable",
  environment: "variable", parameter: "variable", label: "variable", anchor: "variable", alias: "variable",
  inserted: "inserted", deleted: "deleted",
  interpolation: "plain", "template-punctuation": "string",
};

type HastRoot = ReturnType<typeof refractor.highlight>;
type HastNode = HastRoot["children"][number];

function kindOf(classes: readonly unknown[], inherited: HighlightTokenKind): HighlightTokenKind {
  // `classes` is `["token", type, ...aliases]`: the type wins, then aliases in order.
  for (let i = 1; i < classes.length; i += 1) {
    const name = classes[i];
    if (typeof name !== "string" || !Object.hasOwn(KIND_BY_CLASS, name)) continue;
    const kind = KIND_BY_CLASS[name];
    if (kind) return kind;
  }
  return inherited;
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

function collect(nodes: readonly HastNode[], kind: HighlightTokenKind, out: HighlightToken[]): void {
  for (const node of nodes) {
    if (node.type === "text") {
      pushToken(out, kind, node.value);
    } else if (node.type === "element") {
      const className = node.properties.className;
      const classes = Array.isArray(className) ? className : [];
      collect(node.children, kindOf(classes, kind), out);
    }
  }
}

function utf8Length(code: string, stopAfter: number): number {
  let bytes = 0;
  for (let i = 0; i < code.length && bytes <= stopAfter; i += 1) {
    const unit = code.charCodeAt(i);
    if (unit < 0x80) bytes += 1;
    else if (unit < 0x800) bytes += 2;
    else if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < code.length) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

/** Whether `code` is small enough to highlight at all. */
export function withinHighlightBudget(code: string, maxBytes = HIGHLIGHT_MAX_BYTES): boolean {
  if (code.length > maxBytes) return false;
  if (code.length * 3 <= maxBytes) return true;
  return utf8Length(code, maxBytes) <= maxBytes;
}

function highlightChunk(code: string, grammar: Grammar, out: HighlightToken[]): void {
  if (!code) return;
  const tokens: HighlightToken[] = [];
  try {
    collect(refractor.highlight(code, grammar).children, "plain", tokens);
  } catch {
    pushToken(out, "plain", code);
    return;
  }
  let produced = "";
  for (const token of tokens) produced += token.text;
  if (produced !== code) {
    pushToken(out, "plain", code);
    return;
  }
  for (const token of tokens) pushToken(out, token.kind, token.text);
}

const CACHE_LIMIT = 48;
const CACHE_MAX_CHARS = 64 * 1024;
const cache = new Map<string, readonly HighlightToken[]>();

function cloneTokens(tokens: readonly HighlightToken[]): HighlightToken[] {
  return tokens.map((token) => ({ kind: token.kind, text: token.text }));
}

/** Tokenizes `code` as `lang` (an alias such as `ts`, `rs`, `py`); unknown languages come back as one `plain` token. */
export function highlightCode(code: string, lang?: string): HighlightToken[] {
  return highlightAs(code, normalizeHighlightLang(lang));
}

/** Same as `highlightCode` for an already-normalized language. */
export function highlightAs(code: string, language: HighlightLanguage, maxBytes = HIGHLIGHT_MAX_BYTES): HighlightToken[] {
  if (!code) return [];
  if (language === "plain" || !withinHighlightBudget(code, maxBytes)) return [{ kind: "plain", text: code }];

  const cacheKey = code.length <= CACHE_MAX_CHARS ? `${language}\0${code}` : null;
  const hit = cacheKey === null ? undefined : cache.get(cacheKey);
  if (hit) {
    cache.delete(cacheKey!);
    cache.set(cacheKey!, hit);
    return cloneTokens(hit);
  }

  const grammar = GRAMMAR[language];
  const out: HighlightToken[] = [];
  let chunkStart = 0;
  let lineStart = 0;
  while (lineStart <= code.length) {
    const newline = code.indexOf("\n", lineStart);
    const lineEnd = newline < 0 ? code.length : newline;
    if (lineEnd - lineStart > HIGHLIGHT_MAX_LINE_CHARS) {
      highlightChunk(code.slice(chunkStart, lineStart), grammar, out);
      pushToken(out, "plain", code.slice(lineStart, lineEnd));
      chunkStart = lineEnd;
    }
    if (newline < 0) break;
    lineStart = newline + 1;
  }
  highlightChunk(code.slice(chunkStart), grammar, out);

  if (cacheKey !== null) {
    cache.set(cacheKey, cloneTokens(out));
    if (cache.size > CACHE_LIMIT) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
  }
  return out;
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
