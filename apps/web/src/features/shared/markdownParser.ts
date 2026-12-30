/**
 * Strict linear O(n) single-pass Markdown AST parser for Phase 2 rich chat & whiteboard output.
 *
 * Guarantees:
 * - Zero catastrophic regex backtracking (character-by-character inline scanner with O(1) bailout).
 * - Bounded input (`MAX_MARKDOWN_CHARS = 64_000`), bounded block count, bounded quote/inline depth.
 * - Strict link & image URL allowlisting (`acr://agent`, `acr://file`, `acr://artifact`,
 *   `https:`, `http:`, `mailto:` for links; `acr://artifact`, safe workspace paths, `https:`/`http:`
 *   for images). Local file references become internal file targets. Other schemes safely
 *   downgrade to plain text.
 * - Tracks HTML artifact auto-expansion cap (`MAX_AUTO_EXPANDED_HTML_EMBEDS = 2` per message).
 */
import { MAX_AUTO_EXPANDED_HTML_EMBEDS, MAX_MARKDOWN_CHARS } from "@acr/shared-types";

import { isAllowedExternalUrl } from "../../services/externalLinks";
import { MENTION_SEPARATOR, mentionStarts, mentionText, mentionToken, namesFileAt, webAddressAt } from "../../services/mentions";

export { MAX_AUTO_EXPANDED_HTML_EMBEDS, MAX_MARKDOWN_CHARS };

/** Maximum block nodes emitted per document. */
export const MAX_MARKDOWN_AST_BLOCKS = 800;
/** Maximum GFM pipe-table columns per table (DoS / OOM bound). */
export const MAX_TABLE_COLUMNS = 64;
/** Maximum total GFM pipe-table cells (header + body) per table (DoS / OOM bound). */
export const MAX_TABLE_CELLS = 4096;
const MAX_BLOCKQUOTE_DEPTH = 4;
const MAX_INLINE_DEPTH = 4;

export interface FilePathCandidate {
  relPath: string;
  startLine?: number;
  endLine?: number;
}

export type RichLinkTarget =
  | { kind: "agent"; seatId: string }
  /** `inferred`: written as a plain relative link, so it only counts once the workspace confirms the file. */
  | { kind: "file"; relPath: string; startLine?: number; endLine?: number; inferred?: true }
  | { kind: "artifact"; artifactId: string }
  | { kind: "external"; url: string };

export type MarkdownImageSource =
  | { kind: "artifact"; artifactId: string }
  | { kind: "workspace"; relPath: string }
  | { kind: "external"; url: string };

export type MarkdownInlineNode =
  | { kind: "text"; text: string }
  | { kind: "strong"; children: MarkdownInlineNode[] }
  | { kind: "em"; children: MarkdownInlineNode[] }
  | { kind: "del"; children: MarkdownInlineNode[] }
  | { kind: "code_span"; text: string; fileCandidate?: FilePathCandidate }
  | { kind: "link"; target: RichLinkTarget; children: MarkdownInlineNode[] }
  | { kind: "image"; alt: string; source: MarkdownImageSource }
  | { kind: "agent_mention"; seatId?: string; handle: string; raw: string }
  | { kind: "artifact_ref"; artifactId: string; raw: string }
  | { kind: "directive"; name: string; attrs: Readonly<Record<string, string>>; raw: string };

export type TableAlignment = "left" | "center" | "right" | null;

export interface MarkdownListItem {
  checked: boolean | null;
  /** The number a person typed. Markdown itself counts on from the first item. */
  number?: number;
  children: MarkdownInlineNode[];
  blocks?: MarkdownAstBlock[];
}

export type MarkdownAstBlock =
  | { kind: "heading"; level: 1 | 2 | 3 | 4 | 5 | 6; children: MarkdownInlineNode[] }
  | { kind: "paragraph"; children: MarkdownInlineNode[] }
  | { kind: "code"; lang: string; code: string; isHtmlArtifact: boolean; autoExpandHtml: boolean; unclosed?: boolean }
  | { kind: "blockquote"; children: MarkdownAstBlock[] }
  | { kind: "list"; ordered: boolean; start?: number; items: MarkdownListItem[] }
  | { kind: "table"; headers: MarkdownInlineNode[][]; alignments: TableAlignment[]; rows: MarkdownInlineNode[][][] }
  | { kind: "hr" }
  /** Lines of nothing but artifact links, shown as file cards or media. */
  | { kind: "standalone_artifacts"; refs: StandaloneArtifactRef[] };

export interface ParsedMarkdownDocument {
  blocks: MarkdownAstBlock[];
  /** True when the input exceeded `MAX_MARKDOWN_CHARS` or `MAX_MARKDOWN_AST_BLOCKS`. */
  truncated: boolean;
  /** Unparsed plain-text tail when `source.length > MAX_MARKDOWN_CHARS`. */
  remainderText?: string;
}

// ── Path, target & URL classifiers ──────────────────────────────────────────

const SINGLE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const SCHEME_PREFIX_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const LINE_SUFFIX_RE = /^(.*?):([1-9]\d{0,6})(?:-([1-9]\d{0,6})|:([1-9]\d{0,6}))?$/;
const DRIVE_PATH_RE = /^[A-Za-z]:[/\\]/;
const ABSOLUTE_PATH_TOKEN_RE = /(?:[A-Za-z]:[/\\]|\/)[^\s<>"'()[\]\x60]{1,4096}/y;
const KNOWN_BASENAME_EXT_RE = /\.[A-Za-z0-9]{1,12}$/;
const KNOWN_EXTENSIONLESS_FILES = new Set([
  "Dockerfile",
  "Makefile",
  "LICENSE",
  "README",
  "CHANGELOG",
  "Jenkinsfile",
  "Procfile",
]);

function hasControlOrWhitespace(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** Directory portion of a verified workspace-relative file path (`docs/guide.md` -> `docs`, `README.md` -> `""`), or `null` for absolute/invalid paths. */
export function workspaceDocumentDirectory(sourceRelPath: string | undefined): string | null {
  if (!sourceRelPath) return null;
  if (normalizeAbsoluteLocalPath(sourceRelPath) !== null) return null;
  const normalized = normalizeSafeRelativePath(sourceRelPath, { allowSpaces: true });
  if (!normalized) return null;
  const slash = normalized.lastIndexOf("/");
  return slash >= 0 ? normalized.slice(0, slash) : "";
}

/**
 * Resolves a relative asset path against an optional workspace-relative document directory
 * (e.g. `docs` + `images/chart.png` -> `docs/images/chart.png`, `docs` + `../sibling.png` -> `sibling.png`).
 * Rejects absolute paths, URI schemes, NUL/control characters, and any `..` traversal escaping workspace root.
 */
export function resolveWorkspaceRelativePath(
  raw: string,
  baseDir?: string,
  options?: { allowSpaces?: boolean },
): string | null {
  if (!raw || raw.length > 512) return null;
  if (options?.allowSpaces) {
    if (hasControlChars(raw) || raw !== raw.trim()) return null;
  } else if (hasControlOrWhitespace(raw)) {
    return null;
  }
  if (raw.startsWith("/") || raw.startsWith("\\") || raw.startsWith("//")) return null;
  if (raw.includes(":") || raw.includes("\0")) return null;

  const segments: string[] = [];
  if (baseDir) {
    const normalizedBase = normalizeSafeRelativePath(baseDir, { allowSpaces: true });
    if (normalizedBase === null) return null;
    for (const seg of normalizedBase.split("/")) {
      if (seg) segments.push(seg);
    }
  }

  const slashNormalized = raw.replace(/\\/g, "/");
  for (const seg of slashNormalized.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (segments.length === 0) return null;
      segments.pop();
      continue;
    }
    if (options?.allowSpaces && seg.trim() === "") return null;
    segments.push(seg);
  }
  return segments.length > 0 ? segments.join("/") : null;
}

/** Normalizes a safe relative workspace path, returning `null` for absolute, scheme, or traversal paths. */
export function normalizeSafeRelativePath(
  raw: string,
  options?: { allowSpaces?: boolean },
): string | null {
  return resolveWorkspaceRelativePath(raw, undefined, options);
}

export function normalizeAbsoluteLocalPath(raw: string): string | null {
  if (raw.length > 4096 || raw !== raw.trim() || hasControlChars(raw)) return null;
  const windows = DRIVE_PATH_RE.test(raw);
  const path = windows ? raw.replace(/\\/g, "/") : raw;
  const body = windows ? path.slice(3) : path.slice(1);
  if ((!windows && !path.startsWith("/")) || !body || body.startsWith("/") || body.endsWith("/")) return null;
  if (windows && body.includes(":")) return null;
  return path;
}

/** The path below the project folder `root`, or `null` for a file somewhere else. Drive paths ignore case, like Windows. */
export function projectRelativePath(path: string, root: string | null | undefined): string | null {
  const base = root ? normalizeAbsoluteLocalPath(root.replace(/[\\/]+$/, "")) : null;
  if (base === null || path[base.length] !== "/") return null;
  const head = path.slice(0, base.length);
  const inside = DRIVE_PATH_RE.test(base) ? head.toLowerCase() === base.toLowerCase() : head === base;
  return inside ? normalizeSafeRelativePath(path.slice(base.length + 1), { allowSpaces: true }) : null;
}

function parsePositiveLine(raw: string | null | undefined): number | undefined {
  if (!raw || !/^[1-9]\d{0,6}$/.test(raw)) return undefined;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/** Parses a workspace file candidate such as `README.md:42`, `src/app.ts:42`, or `crates/acr-core/src/lib.rs:10-25`. */
export function parseFileCandidate(raw: string): FilePathCandidate | undefined {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 4104 || hasControlChars(trimmed)) return undefined;
  if (trimmed.includes("://")) return undefined;

  let pathPart = trimmed;
  let startLine: number | undefined;
  let endLine: number | undefined;

  const lineMatch = LINE_SUFFIX_RE.exec(trimmed);
  if (lineMatch) {
    pathPart = lineMatch[1] ?? "";
    startLine = parsePositiveLine(lineMatch[2]);
    const rawEnd = lineMatch[3];
    if (rawEnd) {
      const parsedEnd = parsePositiveLine(rawEnd);
      if (parsedEnd !== undefined && startLine !== undefined && parsedEnd >= startLine) {
        endLine = parsedEnd;
      } else {
        return undefined;
      }
    }
  }

  const absolute = normalizeAbsoluteLocalPath(pathPart);
  if (absolute) return { relPath: absolute, startLine, endLine };
  if (SCHEME_PREFIX_RE.test(pathPart)) return undefined;

  const relPath = normalizeSafeRelativePath(pathPart);
  if (!relPath) return undefined;

  const hasSlash = relPath.includes("/");
  const baseName = hasSlash ? (relPath.slice(relPath.lastIndexOf("/") + 1)) : relPath;
  if (!baseName) return undefined;
  if (!hasSlash && !KNOWN_BASENAME_EXT_RE.test(baseName) && !KNOWN_EXTENSIONLESS_FILES.has(baseName)) {
    return undefined;
  }
  // Avoid matching numeric ratios or domain-like bare tokens without valid path chars.
  if (!/^[A-Za-z0-9._@-]/.test(relPath)) return undefined;

  return {
    relPath,
    ...(startLine !== undefined ? { startLine } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
  };
}

function safeDecodeSegment(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

/** `#L10` or `#L10-L20` on a file link. */
function linesFromFragment(fragment: string | undefined): { startLine?: number; endLine?: number } {
  const lines = fragment?.match(/^L([1-9]\d{0,6})(?:-L?([1-9]\d{0,6}))?$/i);
  const startLine = parsePositiveLine(lines?.[1]);
  const endLine = parsePositiveLine(lines?.[2]);
  return {
    ...(startLine !== undefined ? { startLine } : {}),
    ...(startLine !== undefined && endLine !== undefined && endLine >= startLine ? { endLine } : {}),
  };
}

/** Path part of a relative reference, without its query and fragment and with `%20` style escapes decoded. */
function relativeReferencePath(href: string): string {
  const path = href.split(/[?#]/, 1)[0] ?? "";
  return safeDecodeSegment(path) ?? path;
}

/** `[report](reports/build.html)`: a relative link names a workspace file, resolved like a relative image. */
function relativeFileLink(href: string, baseDir: string | undefined): Extract<RichLinkTarget, { kind: "file" }> | null {
  const path = relativeReferencePath(href);
  const suffix = LINE_SUFFIX_RE.exec(path);
  const relPath = resolveWorkspaceRelativePath(suffix?.[1] ?? path, baseDir, { allowSpaces: true });
  if (!relPath) return null;
  const lines = suffix ? linesFromFragment(`L${suffix[2]}${suffix[3] ? `-L${suffix[3]}` : ""}`) : linesFromFragment(href.split("#", 2)[1]);
  return { kind: "file", relPath, ...lines, inferred: true };
}

function localFileLink(href: string): FilePathCandidate | undefined {
  const uri = href.slice(0, 8).toLowerCase() === "file:///";
  if (hasControlChars(href) || (!uri && !href.startsWith("/") && !DRIVE_PATH_RE.test(href))) return undefined;
  const [encodedPath = "", fragment] = href.split("#", 2);
  const decoded = safeDecodeSegment(uri ? encodedPath.slice(7) : encodedPath);
  if (!decoded) return undefined;
  const path = /^\/[A-Za-z]:[/\\]/.test(decoded) ? decoded.slice(1) : decoded;
  const candidate = parseFileCandidate(path);
  if (!candidate || !normalizeAbsoluteLocalPath(candidate.relPath)) return undefined;
  const lines = linesFromFragment(fragment);
  return lines.startLine === undefined ? candidate : { relPath: candidate.relPath, ...lines };
}

/** Classifies a markdown link `href` into an allowlisted `RichLinkTarget`, or `null` if unsafe. */
export function classifyLinkTarget(rawHref: string, options?: MarkdownParseOptions): RichLinkTarget | null {
  let href = rawHref.trim();
  if (href.startsWith("<") && href.endsWith(">") && href.length >= 2) {
    href = href.slice(1, -1).trim();
  }
  const local = localFileLink(href);
  if (local) return { kind: "file", ...local };
  if (!href || hasControlOrWhitespace(href)) return null;

  const lower = href.toLowerCase();
  if (lower.startsWith("acr://agent/")) {
    const rawId = href.slice("acr://agent/".length).split(/[?#]/, 1)[0] ?? "";
    const decoded = safeDecodeSegment(rawId);
    if (!decoded || !SINGLE_ID_RE.test(decoded)) return null;
    return { kind: "agent", seatId: decoded };
  }

  if (lower.startsWith("acr://artifact/")) {
    const rawId = href.slice("acr://artifact/".length).split(/[?#]/, 1)[0] ?? "";
    const decoded = safeDecodeSegment(rawId);
    if (!decoded || !SINGLE_ID_RE.test(decoded)) return null;
    return { kind: "artifact", artifactId: decoded };
  }

  if (lower.startsWith("acr://file/")) {
    const rest = href.slice("acr://file/".length);
    const hashIdx = rest.indexOf("#");
    const withoutHash = hashIdx >= 0 ? rest.slice(0, hashIdx) : rest;
    const hashPart = hashIdx >= 0 ? rest.slice(hashIdx + 1) : "";
    const queryIdx = withoutHash.indexOf("?");
    const rawPath = queryIdx >= 0 ? withoutHash.slice(0, queryIdx) : withoutHash;
    const queryPart = queryIdx >= 0 ? withoutHash.slice(queryIdx + 1) : "";

    const decodedSegments: string[] = [];
    for (const seg of rawPath.split("/")) {
      const decoded = safeDecodeSegment(seg);
      if (decoded === null) return null;
      decodedSegments.push(decoded);
    }
    const joinedPath = decodedSegments.join("/");
    let relPathCandidate = joinedPath;
    let startLine: number | undefined;
    let endLine: number | undefined;

    const inlineSuffix = LINE_SUFFIX_RE.exec(joinedPath);
    if (inlineSuffix) {
      relPathCandidate = inlineSuffix[1] ?? "";
      startLine = parsePositiveLine(inlineSuffix[2]);
      const parsedEnd = parsePositiveLine(inlineSuffix[3]);
      if (parsedEnd !== undefined && startLine !== undefined && parsedEnd >= startLine) {
        endLine = parsedEnd;
      }
    }

    const relPath = normalizeAbsoluteLocalPath(relPathCandidate) ?? normalizeSafeRelativePath(relPathCandidate, { allowSpaces: true });
    if (!relPath) return null;

    if (queryPart) {
      const params = new URLSearchParams(queryPart);
      const qStart = parsePositiveLine(params.get("start") ?? params.get("startLine") ?? params.get("line"));
      const qEnd = parsePositiveLine(params.get("end") ?? params.get("endLine"));
      if (qStart !== undefined) startLine = qStart;
      if (qEnd !== undefined && startLine !== undefined && qEnd >= startLine) endLine = qEnd;
    }

    if (startLine === undefined && hashPart) {
      const hashMatch = /^L([1-9]\d{0,6})(?:-L?([1-9]\d{0,6}))?$/i.exec(hashPart);
      if (hashMatch) {
        startLine = parsePositiveLine(hashMatch[1]);
        const hEnd = parsePositiveLine(hashMatch[2]);
        if (hEnd !== undefined && startLine !== undefined && hEnd >= startLine) endLine = hEnd;
      }
    }

    return {
      kind: "file",
      relPath,
      ...(startLine !== undefined ? { startLine } : {}),
      ...(endLine !== undefined ? { endLine } : {}),
    };
  }

  if (isAllowedExternalUrl(href)) {
    return { kind: "external", url: href };
  }

  return relativeFileLink(href, options?.baseDir);
}

export interface MarkdownParseOptions {
  /** Workspace-relative directory of the source document (e.g. `docs` for `docs/guide.md`). */
  baseDir?: string;
  /** What a person typed, shown line by line and numbered as written. Its `@path` mentions of these files are links. */
  typed?: { files?: readonly string[] };
  /** The text of a link, where an address is no link of its own. */
  linkText?: boolean;
}

/** Classifies a markdown image `src` into an allowlisted `MarkdownImageSource`, or `null` if unsafe. */
export function classifyImageSource(
  rawSrc: string,
  options?: MarkdownParseOptions,
): MarkdownImageSource | null {
  let src = rawSrc.trim();
  if (src.startsWith("<") && src.endsWith(">") && src.length >= 2) {
    src = src.slice(1, -1).trim();
  }
  const local = localFileLink(src);
  if (local) return { kind: "workspace", relPath: local.relPath };
  if (!src || hasControlOrWhitespace(src)) return null;

  const lower = src.toLowerCase();
  if (lower.startsWith("acr://artifact/")) {
    const rawId = src.slice("acr://artifact/".length).split(/[?#]/, 1)[0] ?? "";
    const decoded = safeDecodeSegment(rawId);
    if (!decoded || !SINGLE_ID_RE.test(decoded)) return null;
    return { kind: "artifact", artifactId: decoded };
  }
  if (lower.startsWith("acr://file/")) {
    const linked = classifyLinkTarget(src);
    return linked?.kind === "file" ? { kind: "workspace", relPath: linked.relPath } : null;
  }

  if (lower.startsWith("https://") || lower.startsWith("http://")) {
    return isAllowedExternalUrl(src) ? { kind: "external", url: src } : null;
  }

  // Reject any other scheme (javascript:, data:, vbscript:, mailto:, blob:, etc.).
  if (SCHEME_PREFIX_RE.test(src)) return null;

  const relPath = resolveWorkspaceRelativePath(relativeReferencePath(src), options?.baseDir, { allowSpaces: true });
  if (!relPath) return null;
  return { kind: "workspace", relPath };
}

// ── O(n) Inline Scanner ─────────────────────────────────────────────────────

function isEscapableAscii(ch: string): boolean {
  return (
    ch === "\\" || ch === "`" || ch === "*" || ch === "_" || ch === "~" ||
    ch === "[" || ch === "]" || ch === "(" || ch === ")" || ch === "!" || ch === "|"
  );
}

function isWordCharCode(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    code === 0x5f
  );
}

function isRefBoundaryBefore(text: string, index: number): boolean {
  if (index <= 0) return true;
  const ch = text[index - 1] ?? "";
  return (
    ch === " " || ch === "\t" || ch === "\n" || ch === "(" || ch === "[" || ch === "{" ||
    ch === "," || ch === ";" || ch === ":" || ch === "\u300c" || ch === "\uff08" ||
    ch === "\u3001" || ch === "\uff0c"
  );
}

function isIdBody(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    code === 0x5f || code === 0x2d || code === 0x2e
  );
}

function trimTrailingPunctuation(token: string): string {
  let end = token.length;
  while (end > 0) {
    const ch = token[end - 1];
    if (ch === "." || ch === "," || ch === ";" || ch === ":" || ch === "!" || ch === "?" || ch === ")" || ch === "]") {
      end -= 1;
    } else {
      break;
    }
  }
  return token.slice(0, end);
}

function pushText(nodes: MarkdownInlineNode[], chunk: string): void {
  if (!chunk) return;
  const last = nodes[nodes.length - 1];
  if (last && last.kind === "text") {
    last.text += chunk;
  } else {
    nodes.push({ kind: "text", text: chunk });
  }
}

interface InlineScanLimits {
  lastBacktickByLen: Map<number, number>;
  lastDoubleStar: number;
  lastDoubleUnderscore: number;
  lastDoubleTilde: number;
  lastSingleStar: number;
  lastSingleUnderscore: number;
  matchingCloseBracket: Map<number, number>;
  matchingCloseParen: Map<number, number>;
}

/** Single O(n) pre-pass indexing closing delimiters and balanced `[...]` / `(...)` pairs so scanning stays strict O(n). */
function computeInlineLimits(input: string): InlineScanLimits {
  const lastBacktickByLen = new Map<number, number>();
  const matchingCloseBracket = new Map<number, number>();
  const matchingCloseParen = new Map<number, number>();
  const bracketStack: number[] = [];
  const parenStack: number[] = [];
  let lastDoubleStar = -1;
  let lastDoubleUnderscore = -1;
  let lastDoubleTilde = -1;
  let lastSingleStar = -1;
  let lastSingleUnderscore = -1;

  const len = input.length;
  let i = 0;
  while (i < len) {
    const ch = input[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "`") {
      const start = i;
      while (i < len && input[i] === "`") i += 1;
      lastBacktickByLen.set(i - start, start);
      continue;
    }
    if (ch === "*") {
      if (input[i + 1] === "*") {
        lastDoubleStar = i;
      }
      lastSingleStar = i;
    } else if (ch === "_") {
      if (input[i + 1] === "_") {
        lastDoubleUnderscore = i;
      }
      lastSingleUnderscore = i;
    } else if (ch === "~" && input[i + 1] === "~") {
      lastDoubleTilde = i;
    } else if (ch === "[") {
      bracketStack.push(i);
    } else if (ch === "]") {
      const open = bracketStack.pop();
      if (open !== undefined) matchingCloseBracket.set(open, i);
    } else if (ch === "(") {
      parenStack.push(i);
    } else if (ch === ")") {
      const open = parenStack.pop();
      if (open !== undefined) matchingCloseParen.set(open, i);
    } else if (ch === "\n") {
      parenStack.length = 0;
    }
    i += 1;
  }

  return {
    lastBacktickByLen,
    lastDoubleStar,
    lastDoubleUnderscore,
    lastDoubleTilde,
    lastSingleStar,
    lastSingleUnderscore,
    matchingCloseBracket,
    matchingCloseParen,
  };
}

/** Resolves balanced `[label](dest)` at `openBracket` in O(1) using pre-indexed stacks. */
function scanLinkOrImage(
  input: string,
  openBracket: number,
  limits: InlineScanLimits,
): { label: string; dest: string; nextIndex: number } | null {
  const closeBracket = limits.matchingCloseBracket.get(openBracket);
  if (closeBracket === undefined || input[closeBracket + 1] !== "(") return null;
  const closeParen = limits.matchingCloseParen.get(closeBracket + 1);
  if (closeParen === undefined) return null;
  const dest = input.slice(closeBracket + 2, closeParen);
  if (dest.includes("\n")) return null;
  return {
    label: input.slice(openBracket + 1, closeBracket),
    dest,
    nextIndex: closeParen + 1,
  };
}

function findDelimitedClose(
  input: string,
  from: number,
  delim: string,
  maxPos: number,
  wordBoundary: boolean,
  limits: InlineScanLimits,
): number {
  if (from > maxPos) return -1;
  const dLen = delim.length;
  const limit = Math.min(maxPos, input.length - dLen);
  let i = from;
  while (i <= limit) {
    const ch = input[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "`") {
      const runStart = i;
      while (i < input.length && input[i] === "`") i += 1;
      const runLen = i - runStart;
      const lastPos = limits.lastBacktickByLen.get(runLen) ?? -1;
      if (lastPos >= i) {
        let j = i;
        while (j < input.length) {
          if (input[j] === "`") {
            const cStart = j;
            while (j < input.length && input[j] === "`") j += 1;
            if (j - cStart === runLen) {
              i = j;
              break;
            }
          } else {
            j += 1;
          }
        }
      }
      continue;
    }
    if (input.startsWith(delim, i)) {
      // For `**` / `__` inside a `***` / `___` closing run (e.g. `**bold and *italic***`),
      // keep the leading char inside so nested `*italic*` closes cleanly before `**`.
      if (dLen === 2 && input[i + 2] === delim[0]) {
        i += 1;
        continue;
      }
      const prev = i > from ? input[i - 1] : "";
      if (prev && prev !== " " && prev !== "\t" && prev !== "\n") {
        if (!wordBoundary || i + dLen >= input.length || !isWordCharCode(input.charCodeAt(i + dLen))) {
          return i;
        }
      }
    }
    i += 1;
  }
  return -1;
}

// ── Leaf directives (`::browser-complete{title="..."}`) ─────────────────────

/** Longest directive source parsed; longer ones stay plain text. */
const MAX_DIRECTIVE_CHARS = 2048;
const MAX_DIRECTIVE_ATTRS = 16;
const DIRECTIVE_NAME_RE = /[a-z][a-z0-9-]{0,63}/y;
const DIRECTIVE_ATTR_NAME_RE = /[A-Za-z_][A-Za-z0-9_-]{0,63}/y;
const DIRECTIVE_BARE_VALUE_RE = /[^\s"'=<>`{}]{1,512}/y;
const DIRECTIVE_LINE_START_RE = /^ {0,3}::[a-z]/;

type DirectiveNode = Extract<MarkdownInlineNode, { kind: "directive" }>;

function skipDirectiveSpaces(input: string, at: number): number {
  let i = at;
  while (input[i] === " " || input[i] === "\t") i += 1;
  return i;
}

/** Reads a quoted attribute value starting at the opening quote; `\"` and `\\` unescape. */
function readQuotedDirectiveValue(input: string, at: number, limit: number): { value: string; end: number } | null {
  const quote = input[at];
  let value = "";
  let i = at + 1;
  while (i < limit) {
    const ch = input[i] ?? "";
    if (ch === "\n") return null;
    if (ch === "\\" && (input[i + 1] === quote || input[i + 1] === "\\")) {
      value += input[i + 1] ?? "";
      i += 2;
      continue;
    }
    if (ch === quote) return { value, end: i + 1 };
    value += ch;
    i += 1;
  }
  return null;
}

/**
 * Parses one leaf directive (`::name{key="value" flag}`) starting at `at`, on a single line. Returns
 * null for anything malformed (unterminated quotes, stray characters, duplicate keys, oversize), so
 * the caller keeps the source as plain text. Attributes land in a prototype-free record.
 */
export function parseDirectiveAt(input: string, at: number): { node: DirectiveNode; end: number } | null {
  if (!input.startsWith("::", at)) return null;
  DIRECTIVE_NAME_RE.lastIndex = at + 2;
  const name = DIRECTIVE_NAME_RE.exec(input)?.[0];
  if (!name) return null;
  let i = at + 2 + name.length;
  if (input[i] !== "{") return null;
  const limit = Math.min(input.length, at + MAX_DIRECTIVE_CHARS);
  const attrs = Object.create(null) as Record<string, string>;
  let count = 0;
  i += 1;
  for (;;) {
    i = skipDirectiveSpaces(input, i);
    if (i >= limit) return null;
    if (input[i] === "}") {
      i += 1;
      break;
    }
    DIRECTIVE_ATTR_NAME_RE.lastIndex = i;
    const key = DIRECTIVE_ATTR_NAME_RE.exec(input)?.[0];
    if (!key || key in attrs || count >= MAX_DIRECTIVE_ATTRS) return null;
    i += key.length;
    let value = "";
    if (input[i] === "=") {
      i += 1;
      if (input[i] === '"' || input[i] === "'") {
        const quoted = readQuotedDirectiveValue(input, i, limit);
        if (!quoted) return null;
        value = quoted.value;
        i = quoted.end;
      } else {
        DIRECTIVE_BARE_VALUE_RE.lastIndex = i;
        const bare = DIRECTIVE_BARE_VALUE_RE.exec(input)?.[0];
        if (!bare) return null;
        value = bare;
        i += bare.length;
      }
    }
    attrs[key] = value;
    count += 1;
    // Attributes are separated by spaces; anything else glued on is malformed.
    if (input[i] !== " " && input[i] !== "\t" && input[i] !== "}") return null;
  }
  return { node: { kind: "directive", name, attrs, raw: input.slice(at, i) }, end: i };
}

/** A line holding nothing but one well-formed leaf directive (it then stands as its own block). */
export function isLeafDirectiveLine(line: string): boolean {
  if (!DIRECTIVE_LINE_START_RE.test(line)) return false;
  const start = line.indexOf("::");
  const parsed = parseDirectiveAt(line, start);
  return parsed !== null && line.slice(parsed.end).trim() === "";
}

export type DirectiveFamily = "browser" | "computer";
export type DirectiveStatus = "done" | "failed" | "info";

/**
 * How a known Codex browser / computer use directive is shown, or null for any other name (which
 * then renders as its plain source text).
 */
export function directiveDisplay(name: string): { family: DirectiveFamily; status: DirectiveStatus } | null {
  const family: DirectiveFamily | null = /^(?:browser|chrome)(?:-|$)/.test(name)
    ? "browser"
    : /^(?:computer-use|computer|cua)(?:-|$)/.test(name)
      ? "computer"
      : null;
  if (family === null) return null;
  const status: DirectiveStatus = /-(?:complete|completed|done|success|succeeded|finished)$/.test(name)
    ? "done"
    : /-(?:error|errored|fail|failed|failure)$/.test(name)
      ? "failed"
      : "info";
  return { family, status };
}

/** Parses inline Markdown into a flat/nested AST in strict O(n) time. */
export function parseMarkdownInline(
  input: string,
  depth = 0,
  options?: MarkdownParseOptions,
): MarkdownInlineNode[] {
  if (!input) return [];
  if (depth >= MAX_INLINE_DEPTH) return [{ kind: "text", text: input }];

  const limits = computeInlineLimits(input);
  const mentions = new Set(mentionStarts(input));
  const nodes: MarkdownInlineNode[] = [];
  const len = input.length;
  let i = 0;
  let deadDoubleStar = false;
  let deadDoubleUnderscore = false;
  let deadDoubleTilde = false;
  let deadSingleStar = false;
  let deadSingleUnderscore = false;

  while (i < len) {
    const ch = input[i] ?? "";

    // 1. Backslash escape
    if (ch === "\\" && i + 1 < len && isEscapableAscii(input[i + 1] ?? "")) {
      pushText(nodes, input[i + 1] ?? "");
      i += 2;
      continue;
    }

    // 2. Inline code span (`...`)
    if (ch === "`") {
      const runStart = i;
      let runEnd = i;
      while (runEnd < len && input[runEnd] === "`") runEnd += 1;
      const runLen = runEnd - runStart;
      const lastPos = limits.lastBacktickByLen.get(runLen) ?? -1;
      if (lastPos >= runEnd) {
        let j = runEnd;
        let closeStart = -1;
        while (j < len) {
          if (input[j] === "`") {
            const cStart = j;
            while (j < len && input[j] === "`") j += 1;
            if (j - cStart === runLen) {
              closeStart = cStart;
              break;
            }
          } else {
            j += 1;
          }
        }
        if (closeStart >= 0) {
          let codeText = input.slice(runEnd, closeStart);
          if (codeText.length >= 2 && codeText.startsWith(" ") && codeText.endsWith(" ") && /[^ ]/.test(codeText)) {
            codeText = codeText.slice(1, -1);
          }
          const fileCandidate = parseFileCandidate(codeText);
          nodes.push(
            fileCandidate ? { kind: "code_span", text: codeText, fileCandidate } : { kind: "code_span", text: codeText },
          );
          i = closeStart + runLen;
          continue;
        }
      }
      pushText(nodes, input.slice(runStart, runEnd));
      i = runEnd;
      continue;
    }

    // 3. Image `![alt](src)`
    if (ch === "!" && input[i + 1] === "[") {
      const match = scanLinkOrImage(input, i + 1, limits);
      if (match) {
        const source = classifyImageSource(match.dest, options);
        if (source) {
          nodes.push({ kind: "image", alt: match.label, source });
        } else {
          pushText(nodes, match.label || input.slice(i, match.nextIndex));
        }
        i = match.nextIndex;
        continue;
      }
    }

    // 4. Link `[label](href)`
    if (ch === "[") {
      const match = scanLinkOrImage(input, i, limits);
      if (match) {
        const target = classifyLinkTarget(match.dest, options);
        if (target) {
          const children = parseMarkdownInline(match.label, depth + 1, { ...options, linkText: true });
          nodes.push({ kind: "link", target, children });
        } else {
          // Downgrade disallowed schemes safely to plain text.
          pushText(nodes, match.label || input.slice(i, match.nextIndex));
        }
        i = match.nextIndex;
        continue;
      }
    }

    // 5. Strong `**...**` or `__...__`
    if ((ch === "*" && input[i + 1] === "*" && !deadDoubleStar) || (ch === "_" && input[i + 1] === "_" && !deadDoubleUnderscore)) {
      const delim = ch === "*" ? "**" : "__";
      const maxPos = ch === "*" ? limits.lastDoubleStar : limits.lastDoubleUnderscore;
      const wordBoundary = ch === "_";
      const validOpen =
        i + 2 < len &&
        input[i + 2] !== " " &&
        input[i + 2] !== "\t" &&
        input[i + 2] !== "\n" &&
        (!wordBoundary || i === 0 || !isWordCharCode(input.charCodeAt(i - 1)));
      if (validOpen && maxPos > i + 2) {
        const close = findDelimitedClose(input, i + 2, delim, maxPos, wordBoundary, limits);
        if (close > i + 2) {
          nodes.push({ kind: "strong", children: parseMarkdownInline(input.slice(i + 2, close), depth + 1, options) });
          i = close + 2;
          continue;
        }
        if (ch === "*") deadDoubleStar = true;
        else deadDoubleUnderscore = true;
      }
    }

    // 6. Strikethrough `~~...~~`
    if (ch === "~" && input[i + 1] === "~" && !deadDoubleTilde) {
      const validOpen = i + 2 < len && input[i + 2] !== " " && input[i + 2] !== "\t" && input[i + 2] !== "\n";
      if (validOpen && limits.lastDoubleTilde > i + 2) {
        const close = findDelimitedClose(input, i + 2, "~~", limits.lastDoubleTilde, false, limits);
        if (close > i + 2) {
          nodes.push({ kind: "del", children: parseMarkdownInline(input.slice(i + 2, close), depth + 1, options) });
          i = close + 2;
          continue;
        }
        deadDoubleTilde = true;
      }
    }

    // 7. Emphasis `*...*` or `_..._`
    if ((ch === "*" && !deadSingleStar) || (ch === "_" && !deadSingleUnderscore)) {
      const maxPos = ch === "*" ? limits.lastSingleStar : limits.lastSingleUnderscore;
      const wordBoundary = ch === "_";
      const validOpen =
        i + 1 < len &&
        input[i + 1] !== ch &&
        input[i + 1] !== " " &&
        input[i + 1] !== "\t" &&
        input[i + 1] !== "\n" &&
        (!wordBoundary || i === 0 || !isWordCharCode(input.charCodeAt(i - 1)));
      if (validOpen && maxPos > i + 1) {
        const close = findDelimitedClose(input, i + 1, ch, maxPos, wordBoundary, limits);
        if (close > i + 1) {
          nodes.push({ kind: "em", children: parseMarkdownInline(input.slice(i + 1, close), depth + 1, options) });
          i = close + 1;
          continue;
        }
        if (ch === "*") deadSingleStar = true;
        else deadSingleUnderscore = true;
      }
    }

    // 8. Files a person mentioned (`@src/app.ts`), then agents: `@seat:<seatId>` or bare `@Handle`
    if (ch === "@") {
      const relPath = options?.typed?.files?.find((path) => namesFileAt(input, i, path));
      if (relPath !== undefined) {
        const raw = mentionText(relPath);
        nodes.push({ kind: "link", target: { kind: "file", relPath }, children: [{ kind: "text", text: raw }] });
        i += raw.length;
        continue;
      }
    }
    if (ch === "@" && mentions.has(i)) {
      if (input.startsWith("@seat:", i)) {
        let j = i + "@seat:".length;
        while (j < len && isIdBody(input.charCodeAt(j))) j += 1;
        const cleanId = trimTrailingPunctuation(input.slice(i + "@seat:".length, j));
        if (cleanId.length > 0 && SINGLE_ID_RE.test(cleanId)) {
          const raw = `@seat:${cleanId}`;
          nodes.push({ kind: "agent_mention", seatId: cleanId, handle: cleanId, raw });
          i += raw.length;
          continue;
        }
      } else {
        // The project name after the separator stays in the next text node (`mentionContinuation`).
        const handle = mentionToken(input, i).split(MENTION_SEPARATOR)[0] ?? "";
        if (handle.length > 0) {
          const raw = `@${handle}`;
          nodes.push({ kind: "agent_mention", handle, raw });
          i += raw.length;
          continue;
        }
      }
    }

    // 9. Bare artifact ref: `artifact:<id>`
    if (ch === "a" && input.startsWith("artifact:", i) && isRefBoundaryBefore(input, i)) {
      let j = i + "artifact:".length;
      while (j < len && isIdBody(input.charCodeAt(j))) j += 1;
      const cleanId = trimTrailingPunctuation(input.slice(i + "artifact:".length, j));
      if (cleanId.length > 0 && SINGLE_ID_RE.test(cleanId)) {
        const raw = `artifact:${cleanId}`;
        nodes.push({ kind: "artifact_ref", artifactId: cleanId, raw });
        i += raw.length;
        continue;
      }
    }

    // 10. Leaf directive: `::browser-complete{title="..."}` after a boundary.
    if (ch === ":" && input[i + 1] === ":" && (i === 0 || /[\s("'[]/.test(input[i - 1] ?? ""))) {
      const directive = parseDirectiveAt(input, i);
      if (directive) {
        nodes.push(directive.node);
        i = directive.end;
        continue;
      }
    }

    // 11. Bare web address, also as `<https://...>`
    if (!options?.linkText && (ch === "h" || ch === "H" || ch === "<")) {
      const bracket = ch === "<" ? 1 : 0;
      const address = webAddressAt(input, i + bracket);
      if (address && (bracket === 0 || input[address.end] === ">")) {
        const { url } = address;
        const end = address.end + bracket;
        if (url === null) pushText(nodes, input.slice(i, end));
        else nodes.push({ kind: "link", target: { kind: "external", url }, children: [{ kind: "text", text: url }] });
        i = end;
        continue;
      }
    }

    // Bare absolute paths are also file references. Spaces in paths use a code span or link.
    if (i === 0 || /[\s("'[]/.test(input[i - 1] ?? "")) {
      ABSOLUTE_PATH_TOKEN_RE.lastIndex = i;
      const match = ABSOLUTE_PATH_TOKEN_RE.exec(input);
      if (match && match[0].length <= 4096) {
        const raw = trimTrailingPunctuation(match[0]);
        const file = parseFileCandidate(raw);
        const filename = file?.relPath.split("/").at(-1) ?? "";
        if (file && normalizeAbsoluteLocalPath(file.relPath) &&
          (KNOWN_BASENAME_EXT_RE.test(filename) || KNOWN_EXTENSIONLESS_FILES.has(filename))) {
          nodes.push({ kind: "link", target: { kind: "file", ...file }, children: [{ kind: "text", text: raw }] });
          i += raw.length;
          continue;
        }
      }
    }

    // Default: consume plain text up to the next potential syntax trigger.
    const textStart = i;
    i += 1;
    while (i < len) {
      const next = input[i];
      if (
        next === "\\" || next === "`" || next === "!" || next === "[" ||
        next === "*" || next === "_" || next === "~" || next === "@" || next === "a" ||
        next === "h" || next === "H" || next === "<" ||
        /[\s("'[]/.test(input[i - 1] ?? "")
      ) {
        break;
      }
      i += 1;
    }
    pushText(nodes, input.slice(textStart, i));
  }

  return nodes;
}

// ── Block Scanner ───────────────────────────────────────────────────────────

interface FenceOpening {
  markerChar: "`" | "~";
  markerLen: number;
  lang: string;
  isHtmlArtifact: boolean;
}

function parseFenceOpening(line: string): FenceOpening | null {
  let i = 0;
  while (i < line.length && i < 3 && line[i] === " ") i += 1;
  const ch = line[i];
  if (ch !== "`" && ch !== "~") return null;
  const start = i;
  while (i < line.length && line[i] === ch) i += 1;
  const markerLen = i - start;
  if (markerLen < 3) return null;

  const info = line.slice(i).trim();
  // CommonMark: backtick info string cannot contain backticks.
  if (ch === "`" && info.includes("`")) return null;

  const tokens = info ? info.split(/\s+/) : [];
  const first = (tokens[0] ?? "").toLowerCase();
  const rest = tokens.slice(1).map((t) => t.toLowerCase());
  const isHtmlArtifact = first === "html-artifact" || (first === "html" && rest.includes("preview"));
  return {
    markerChar: ch,
    markerLen,
    lang: first,
    isHtmlArtifact,
  };
}

function isFenceClosing(line: string, opening: FenceOpening): boolean {
  let i = 0;
  while (i < line.length && i < 3 && line[i] === " ") i += 1;
  const start = i;
  while (i < line.length && line[i] === opening.markerChar) i += 1;
  if (i - start < opening.markerLen) return false;
  while (i < line.length) {
    if (line[i] !== " " && line[i] !== "\t") return false;
    i += 1;
  }
  return true;
}

function isHorizontalRule(line: string): boolean {
  let i = 0;
  while (i < line.length && i < 3 && line[i] === " ") i += 1;
  const ch = line[i];
  if (ch !== "-" && ch !== "*" && ch !== "_") return false;
  let count = 0;
  while (i < line.length) {
    const cur = line[i];
    if (cur === ch) {
      count += 1;
    } else if (cur !== " " && cur !== "\t") {
      return false;
    }
    i += 1;
  }
  return count >= 3;
}

const HEADING_LEVELS = [1, 2, 3, 4, 5, 6] as const;

function stripTrailingHeadingHashes(raw: string): string {
  const trimmed = raw.trim();
  let end = trimmed.length;
  while (end > 0 && (trimmed[end - 1] === " " || trimmed[end - 1] === "\t")) end -= 1;
  let hashStart = end;
  while (hashStart > 0 && trimmed[hashStart - 1] === "#") hashStart -= 1;
  if (hashStart < end && (hashStart === 0 || trimmed[hashStart - 1] === " " || trimmed[hashStart - 1] === "\t")) {
    let textEnd = hashStart;
    while (textEnd > 0 && (trimmed[textEnd - 1] === " " || trimmed[textEnd - 1] === "\t")) textEnd -= 1;
    return trimmed.slice(0, textEnd);
  }
  return trimmed.slice(0, end);
}

function parseHeading(line: string): { level: 1 | 2 | 3 | 4 | 5 | 6; text: string } | null {
  let i = 0;
  while (i < line.length && i < 3 && line[i] === " ") i += 1;
  const start = i;
  while (i < line.length && line[i] === "#") i += 1;
  const count = i - start;
  const level = HEADING_LEVELS[count - 1];
  if (level === undefined) return null;
  if (i < line.length && line[i] !== " " && line[i] !== "\t") return null;
  return { level, text: stripTrailingHeadingHashes(line.slice(i)) };
}

function isBlockquoteLine(line: string): boolean {
  let i = 0;
  while (i < line.length && i < 3 && line[i] === " ") i += 1;
  return line[i] === ">";
}

function stripBlockquotePrefix(line: string): string {
  let i = 0;
  while (i < line.length && i < 3 && line[i] === " ") i += 1;
  if (line[i] === ">") {
    i += 1;
    if (line[i] === " ") i += 1;
  }
  return line.slice(i);
}

const MAX_LIST_DEPTH = 6;

interface ListMarkerMatch {
  ordered: boolean;
  indent: number;
  contentIndent: number;
  start?: number;
  content: string;
}

function leadingIndentWidth(line: string): number {
  let width = 0;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === " ") width += 1;
    else if (ch === "\t") width += 4 - (width % 4);
    else break;
  }
  return width;
}

function stripIndentWidth(line: string, target: number): string {
  if (target <= 0) return line;
  let width = 0;
  let i = 0;
  while (i < line.length && width < target) {
    const ch = line[i];
    if (ch === " ") {
      width += 1;
      i += 1;
    } else if (ch === "\t") {
      const step = 4 - (width % 4);
      if (width + step > target) {
        return " ".repeat(width + step - target) + line.slice(i + 1);
      }
      width += step;
      i += 1;
    } else {
      break;
    }
  }
  return line.slice(i);
}

function parseListLine(line: string): ListMarkerMatch | null {
  let i = 0;
  let indent = 0;
  while (i < line.length) {
    const ch = line[i];
    if (ch === " ") {
      indent += 1;
      i += 1;
    } else if (ch === "\t") {
      indent += 4 - (indent % 4);
      i += 1;
    } else {
      break;
    }
  }
  const ch = line[i];
  if (ch === "-" || ch === "*" || ch === "+" || ch === "\u2022") {
    if (line[i + 1] === " " || line[i + 1] === "\t") {
      const contentStart = i + 2;
      return {
        ordered: false,
        indent,
        contentIndent: indent + 2,
        content: line.slice(contentStart),
      };
    }
    return null;
  }
  const digitStart = i;
  while (i < line.length && i - digitStart < 9 && line[i]! >= "0" && line[i]! <= "9") i += 1;
  if (i > digitStart && (line[i] === "." || line[i] === ")") && (line[i + 1] === " " || line[i + 1] === "\t")) {
    const markerLen = i - digitStart + 1;
    const startNum = Number(line.slice(digitStart, i));
    return {
      ordered: true,
      indent,
      contentIndent: indent + markerLen + 1,
      start: Number.isSafeInteger(startNum) ? startNum : 1,
      content: line.slice(i + 2),
    };
  }
  return null;
}

/** Splits a GFM pipe-table row respecting escaped `\|` and inline backtick code spans. */
function splitTableRow(line: string): string[] {
  const trimmed = line.trim();
  const start = trimmed.startsWith("|") ? 1 : 0;
  const end = trimmed.endsWith("|") && !trimmed.endsWith("\\|") ? trimmed.length - 1 : trimmed.length;
  const cells: string[] = [];
  let current = "";
  let i = start;
  let inCode = false;
  let codeFenceLen = 0;

  while (i < end) {
    const ch = trimmed[i] ?? "";
    if (!inCode && ch === "\\" && i + 1 < end && trimmed[i + 1] === "|") {
      current += "|";
      i += 2;
      continue;
    }
    if (ch === "`") {
      const runStart = i;
      while (i < end && trimmed[i] === "`") i += 1;
      const runLen = i - runStart;
      if (!inCode) {
        inCode = true;
        codeFenceLen = runLen;
      } else if (runLen === codeFenceLen) {
        inCode = false;
        codeFenceLen = 0;
      }
      current += trimmed.slice(runStart, i);
      continue;
    }
    if (!inCode && ch === "|") {
      cells.push(current.trim());
      current = "";
      i += 1;
      continue;
    }
    current += ch;
    i += 1;
  }
  cells.push(current.trim());
  return cells;
}

function parseTableDelimiter(line: string, expectedCols: number): TableAlignment[] | null {
  if (!line.includes("|") && expectedCols < 2) return null;
  const cells = splitTableRow(line);
  if (cells.length !== expectedCols || cells.length === 0) return null;
  const alignments: TableAlignment[] = [];
  for (const cell of cells) {
    if (!/^:?-{1,}:?$/.test(cell)) return null;
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    if (left && right) alignments.push("center");
    else if (left) alignments.push("left");
    else if (right) alignments.push("right");
    else alignments.push(null);
  }
  return alignments;
}

function canStartTable(headerLine: string, delimiterLine: string | undefined): { headerCells: string[]; alignments: TableAlignment[] } | null {
  if (!delimiterLine || !headerLine.includes("|")) return null;
  const headerCells = splitTableRow(headerLine);
  if (headerCells.length === 0 || headerCells.length > MAX_TABLE_COLUMNS) return null;
  const alignments = parseTableDelimiter(delimiterLine, headerCells.length);
  if (!alignments) return null;
  return { headerCells, alignments };
}

function parseCheckboxItem(raw: string): { checked: boolean | null; text: string } {
  if (raw.length >= 4 && raw[0] === "[" && (raw[1] === " " || raw[1] === "x" || raw[1] === "X") && raw[2] === "]" && (raw[3] === " " || raw[3] === "\t")) {
    return { checked: raw[1] !== " ", text: raw.slice(4) };
  }
  return { checked: null, text: raw };
}

export interface StandaloneArtifactRef {
  artifactId: string;
  /** The link's own text, or `""` when the reference has none. */
  label: string;
}

/** The artifacts a line consists of (nothing but artifact links and space between them), or `null`. */
export function standaloneArtifactRefs(nodes: readonly MarkdownInlineNode[]): StandaloneArtifactRef[] | null {
  const refs: StandaloneArtifactRef[] = [];
  for (const node of nodes) {
    if (node.kind === "text" && node.text.trim() === "") continue;
    if (node.kind === "link" && node.target.kind === "artifact") {
      refs.push({ artifactId: node.target.artifactId, label: collectPlainText(node.children).trim() });
    } else if (node.kind === "artifact_ref") {
      refs.push({ artifactId: node.artifactId, label: "" });
    } else {
      return null;
    }
  }
  return refs.length > 0 ? refs : null;
}

/**
 * A paragraph's blocks: lines of nothing but artifacts stand on their own, the text around them stays
 * paragraphs. Works on parsed nodes, so a line break inside emphasis or code never splits it.
 */
function paragraphBlocks(children: MarkdownInlineNode[]): MarkdownAstBlock[] {
  const lines: MarkdownInlineNode[][] = [[]];
  for (const node of children) {
    if (node.kind !== "text") {
      lines[lines.length - 1]!.push(node);
      continue;
    }
    node.text.split("\n").forEach((text, index) => {
      if (index > 0) lines.push([]);
      if (text !== "") lines[lines.length - 1]!.push({ kind: "text", text });
    });
  }
  const refsByLine = lines.map(standaloneArtifactRefs);
  if (refsByLine.every((refs) => refs === null)) return [{ kind: "paragraph", children }];

  const blocks: MarkdownAstBlock[] = [];
  lines.forEach((line, index) => {
    const refs = refsByLine[index];
    const previous = blocks[blocks.length - 1];
    if (refs) {
      if (previous?.kind === "standalone_artifacts") previous.refs.push(...refs);
      else blocks.push({ kind: "standalone_artifacts", refs });
    } else if (previous?.kind === "paragraph") {
      previous.children.push({ kind: "text", text: "\n" }, ...line);
    } else if (line.some((node) => node.kind !== "text" || node.text.trim() !== "")) {
      blocks.push({ kind: "paragraph", children: line });
    }
  });
  return blocks;
}

function collectPlainText(nodes: readonly MarkdownInlineNode[]): string {
  let out = "";
  for (const node of nodes) {
    switch (node.kind) {
      case "text":
      case "code_span":
        out += node.text;
        break;
      case "strong":
      case "em":
      case "del":
      case "link":
        out += collectPlainText(node.children);
        break;
      case "image":
        out += node.alt;
        break;
      case "agent_mention":
      case "artifact_ref":
      case "directive":
        out += node.raw;
        break;
    }
  }
  return out;
}

interface ParseContext {
  htmlEmbedCount: number;
  totalBlocks: number;
  truncated: boolean;
  inlineOptions?: MarkdownParseOptions;
}

function parseLinesToBlocks(lines: readonly string[], ctx: ParseContext, depth: number): MarkdownAstBlock[] {
  const blocks: MarkdownAstBlock[] = [];
  let index = 0;

  const isBlockBoundary = (idx: number): boolean => {
    const line = lines[idx];
    if (line === undefined || line.trim() === "") return true;
    if (parseFenceOpening(line) !== null) return true;
    if (isHorizontalRule(line)) return true;
    if (parseHeading(line) !== null) return true;
    if (isBlockquoteLine(line)) return true;
    if (parseListLine(line) !== null) return true;
    if (canStartTable(line, lines[idx + 1]) !== null) return true;
    if (isLeafDirectiveLine(line)) return true;
    return false;
  };

  while (index < lines.length) {
    if (ctx.totalBlocks >= MAX_MARKDOWN_AST_BLOCKS) {
      ctx.truncated = true;
      break;
    }

    const start = index;
    const line = lines[index] ?? "";

    // Blank line
    if (line.trim() === "") {
      index += 1;
      continue;
    }

    // 1. Fenced code block
    const fence = parseFenceOpening(line);
    if (fence) {
      index += 1;
      const codeLines: string[] = [];
      while (index < lines.length && !isFenceClosing(lines[index] ?? "", fence)) {
        codeLines.push(lines[index] ?? "");
        index += 1;
      }
      const closed = index < lines.length;
      if (closed) index += 1; // closing fence
      let autoExpandHtml = false;
      if (fence.isHtmlArtifact && closed) {
        ctx.htmlEmbedCount += 1;
        autoExpandHtml = ctx.htmlEmbedCount <= MAX_AUTO_EXPANDED_HTML_EMBEDS;
      }
      blocks.push({
        kind: "code",
        lang: fence.lang,
        code: codeLines.join("\n"),
        isHtmlArtifact: fence.isHtmlArtifact,
        autoExpandHtml,
        ...(closed ? {} : { unclosed: true }),
      });
      ctx.totalBlocks += 1;
      continue;
    }

    // 2. Horizontal rule (checked before list so `* * *` / `- - -` becomes `hr`)
    if (isHorizontalRule(line)) {
      blocks.push({ kind: "hr" });
      ctx.totalBlocks += 1;
      index += 1;
      continue;
    }

    // 3. ATX Heading `#`..`######`
    const heading = parseHeading(line);
    if (heading) {
      blocks.push({
        kind: "heading",
        level: heading.level,
        children: parseMarkdownInline(heading.text, 0, ctx.inlineOptions),
      });
      ctx.totalBlocks += 1;
      index += 1;
      continue;
    }

    // 4. Blockquote
    if (isBlockquoteLine(line)) {
      const quotedLines: string[] = [];
      while (index < lines.length && isBlockquoteLine(lines[index] ?? "")) {
        quotedLines.push(stripBlockquotePrefix(lines[index] ?? ""));
        index += 1;
      }
      const children: MarkdownAstBlock[] =
        depth + 1 < MAX_BLOCKQUOTE_DEPTH
          ? parseLinesToBlocks(quotedLines, ctx, depth + 1)
          : [{ kind: "paragraph", children: parseMarkdownInline(quotedLines.join("\n"), 0, ctx.inlineOptions) }];
      blocks.push({ kind: "blockquote", children });
      ctx.totalBlocks += 1;
      continue;
    }

    // 5. GFM Pipe Table
    const tableStart = canStartTable(line, lines[index + 1]);
    if (tableStart) {
      const colCount = tableStart.headerCells.length;
      const headers = tableStart.headerCells.map((cell) => parseMarkdownInline(cell, 0, ctx.inlineOptions));
      const rows: MarkdownInlineNode[][][] = [];
      let tableCapped = false;
      index += 2; // consume header + delimiter
      while (index < lines.length) {
        const rowLine = lines[index] ?? "";
        if (rowLine.trim() === "" || !rowLine.includes("|")) break;
        if (parseFenceOpening(rowLine) !== null || parseHeading(rowLine) !== null || isBlockquoteLine(rowLine)) break;
        if ((rows.length + 2) * colCount > MAX_TABLE_CELLS) {
          ctx.truncated = true;
          tableCapped = true;
        }
        if (!tableCapped) {
          const rawCells = splitTableRow(rowLine);
          const normalizedCells: MarkdownInlineNode[][] = [];
          for (let c = 0; c < colCount; c += 1) {
            normalizedCells.push(parseMarkdownInline(rawCells[c] ?? "", 0, ctx.inlineOptions));
          }
          rows.push(normalizedCells);
        }
        index += 1;
      }
      blocks.push({ kind: "table", headers, alignments: tableStart.alignments, rows });
      ctx.totalBlocks += 1;
      continue;
    }

    // 6. Ordered or unordered list (supports loose lists, custom start numbers, and nested/indented blocks)
    const listFirst = parseListLine(line);
    if (listFirst) {
      const ordered = listFirst.ordered;
      const baseIndent = listFirst.indent;
      const startNumber = ordered && listFirst.start !== undefined && listFirst.start !== 1 ? listFirst.start : undefined;
      const items: MarkdownListItem[] = [];

      while (index < lines.length) {
        const current = parseListLine(lines[index] ?? "");
        if (!current || current.ordered !== ordered || current.indent < baseIndent - 1 || current.indent > baseIndent + 1) {
          break;
        }
        const { checked, text: firstText } = parseCheckboxItem(current.content);
        const itemTextLines: string[] = [firstText];
        const nestedLines: string[] = [];
        const minChildIndent = Math.min(current.contentIndent, baseIndent + 2);
        index += 1;

        let sawBlankInItem = false;
        let continueList = true;
        let activeFence: ReturnType<typeof parseFenceOpening> = null;

        while (index < lines.length) {
          const nextLine = lines[index] ?? "";
          if (activeFence !== null) {
            nestedLines.push(nextLine);
            const dedented = stripIndentWidth(nextLine, minChildIndent);
            if (isFenceClosing(dedented, activeFence)) {
              activeFence = null;
            }
            index += 1;
            continue;
          }

          if (nextLine.trim() === "") {
            let lookahead = index + 1;
            while (lookahead < lines.length && (lines[lookahead] ?? "").trim() === "") {
              lookahead += 1;
            }
            if (lookahead >= lines.length) {
              index = lookahead;
              continueList = false;
              break;
            }
            const afterBlank = lines[lookahead] ?? "";
            const afterList = parseListLine(afterBlank);
            if (
              afterList &&
              afterList.ordered === ordered &&
              afterList.indent >= baseIndent - 1 &&
              afterList.indent <= baseIndent + 1
            ) {
              // Loose list: skip blank lines and advance to the next sibling item.
              index = lookahead;
              break;
            }
            if (leadingIndentWidth(afterBlank) >= minChildIndent) {
              // Indented continuation block inside this list item.
              sawBlankInItem = true;
              for (let k = index; k < lookahead; k += 1) {
                nestedLines.push("");
              }
              index = lookahead;
              continue;
            }
            // Non-indented non-sibling content ends the list; leave blank line for outer loop.
            continueList = false;
            break;
          }

          const nextIndent = leadingIndentWidth(nextLine);
          const nextList = parseListLine(nextLine);
          if (nextList) {
            if (nextList.indent >= baseIndent + 2) {
              nestedLines.push(nextLine);
              index += 1;
              continue;
            }
            // Same-level list item: either next sibling of this list or a different list type that splits.
            if (nextList.ordered !== ordered || nextList.indent < baseIndent - 1) {
              continueList = false;
            }
            break;
          }

          if (nextIndent >= minChildIndent) {
            const dedented = stripIndentWidth(nextLine, minChildIndent);
            const openedFence = parseFenceOpening(dedented);
            if (openedFence) {
              activeFence = openedFence;
              nestedLines.push(nextLine);
              index += 1;
              continue;
            }
            const isNestedBlockStart =
              sawBlankInItem ||
              nestedLines.length > 0 ||
              isHorizontalRule(dedented) ||
              parseHeading(dedented) !== null ||
              isBlockquoteLine(dedented) ||
              canStartTable(dedented, lines[index + 1] ? stripIndentWidth(lines[index + 1]!, minChildIndent) : undefined) !== null;
            if (isNestedBlockStart) {
              nestedLines.push(nextLine);
            } else {
              itemTextLines.push(nextLine.trim());
            }
            index += 1;
            continue;
          }

          // Unindented non-list line: stop on block boundaries or after nested blocks/blank lines. A person
          // who writes on below the list means a new paragraph.
          if (ctx.inlineOptions?.typed || sawBlankInItem || nestedLines.length > 0 || isBlockBoundary(index)) {
            continueList = false;
            break;
          }
          // Tight lazy continuation line.
          itemTextLines.push(nextLine.trim());
          index += 1;
        }

        let itemBlocks: MarkdownAstBlock[] | undefined;
        if (nestedLines.length > 0) {
          let stripWidth = current.contentIndent;
          for (const rawNested of nestedLines) {
            if (rawNested.trim() !== "") {
              stripWidth = Math.min(stripWidth, leadingIndentWidth(rawNested));
            }
          }
          const dedentedNested = nestedLines.map((rawNested) =>
            rawNested.trim() === "" ? "" : stripIndentWidth(rawNested, stripWidth),
          );
          if (depth + 1 < MAX_LIST_DEPTH) {
            itemBlocks = parseLinesToBlocks(dedentedNested, ctx, depth + 1);
          } else {
            itemBlocks = [{ kind: "paragraph", children: parseMarkdownInline(dedentedNested.join("\n"), 0, ctx.inlineOptions) }];
          }
        }

        items.push({
          checked,
          ...(ctx.inlineOptions?.typed && current.start !== undefined ? { number: current.start } : {}),
          children: parseMarkdownInline(itemTextLines.join("\n"), 0, ctx.inlineOptions),
          ...(itemBlocks && itemBlocks.length > 0 ? { blocks: itemBlocks } : {}),
        });
        if (!continueList) break;
      }

      blocks.push({
        kind: "list",
        ordered,
        ...(startNumber !== undefined ? { start: startNumber } : {}),
        items,
      });
      ctx.totalBlocks += 1;
      continue;
    }

    // 7. Paragraph (or standalone_artifacts for lines of solely artifact links/refs). A leaf
    // directive line stands alone, so the text around it never merges into its status pill.
    const paraLines: string[] = [line];
    const standaloneDirective = isLeafDirectiveLine(line);
    index += 1;
    while (index < lines.length && !standaloneDirective && !isBlockBoundary(index)) {
      paraLines.push(lines[index] ?? "");
      index += 1;
    }
    const children = parseMarkdownInline(paraLines.join("\n"), 0, ctx.inlineOptions);
    const parts = paragraphBlocks(children);
    const room = MAX_MARKDOWN_AST_BLOCKS - ctx.totalBlocks;
    if (parts.length > room) ctx.truncated = true;
    blocks.push(...parts.slice(0, room));
    ctx.totalBlocks += Math.min(parts.length, room);

    // Guaranteed forward progress guard
    if (index <= start) {
      index = start + 1;
    }
  }

  return blocks;
}

/** Parses Markdown text into a structured AST in strict O(n) time, capped at `MAX_MARKDOWN_CHARS`. */
export function parseMarkdown(
  source: string,
  options?: MarkdownParseOptions,
): ParsedMarkdownDocument {
  const overCap = source.length > MAX_MARKDOWN_CHARS;
  const slice = overCap ? source.slice(0, MAX_MARKDOWN_CHARS) : source;
  const remainderText = overCap ? source.slice(MAX_MARKDOWN_CHARS) : undefined;
  const lines = slice.replace(/\r\n?/g, "\n").split("\n");
  const ctx: ParseContext = {
    htmlEmbedCount: 0,
    totalBlocks: 0,
    truncated: overCap,
    ...(options ? { inlineOptions: options } : {}),
  };
  const blocks = parseLinesToBlocks(lines, ctx, 0);
  return {
    blocks,
    truncated: ctx.truncated,
    ...(remainderText !== undefined ? { remainderText } : {}),
  };
}

// ── File Candidate Extraction ───────────────────────────────────────────────

function collectInlineFileCandidates(nodes: readonly MarkdownInlineNode[], seen: Set<string>, out: string[]): void {
  for (const node of nodes) {
    switch (node.kind) {
      case "code_span":
        if (node.fileCandidate && !seen.has(node.fileCandidate.relPath)) {
          seen.add(node.fileCandidate.relPath);
          out.push(node.fileCandidate.relPath);
        }
        break;
      case "link":
        if (node.target.kind === "file" && !seen.has(node.target.relPath)) {
          seen.add(node.target.relPath);
          out.push(node.target.relPath);
        }
        collectInlineFileCandidates(node.children, seen, out);
        break;
      case "image":
        if (node.source.kind === "workspace" && !seen.has(node.source.relPath)) {
          seen.add(node.source.relPath);
          out.push(node.source.relPath);
        }
        break;
      case "strong":
      case "em":
      case "del":
        collectInlineFileCandidates(node.children, seen, out);
        break;
      case "text":
      case "agent_mention":
      case "artifact_ref":
      case "directive":
        break;
    }
  }
}

function collectBlockFileCandidates(blocks: readonly MarkdownAstBlock[], seen: Set<string>, out: string[]): void {
  for (const block of blocks) {
    switch (block.kind) {
      case "heading":
      case "paragraph":
        collectInlineFileCandidates(block.children, seen, out);
        break;
      case "blockquote":
        collectBlockFileCandidates(block.children, seen, out);
        break;
      case "list":
        for (const item of block.items) {
          collectInlineFileCandidates(item.children, seen, out);
          if (item.blocks) collectBlockFileCandidates(item.blocks, seen, out);
        }
        break;
      case "table":
        for (const header of block.headers) {
          collectInlineFileCandidates(header, seen, out);
        }
        for (const row of block.rows) {
          for (const cell of row) {
            collectInlineFileCandidates(cell, seen, out);
          }
        }
        break;
      case "code":
      case "hr":
      case "standalone_artifacts":
        break;
    }
  }
}

/** Extracts unique relative workspace file path candidates across an entire Markdown AST. */
export function extractFileCandidates(blocks: readonly MarkdownAstBlock[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  collectBlockFileCandidates(blocks, seen, out);
  return out;
}
