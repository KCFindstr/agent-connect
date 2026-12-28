import { isRecord } from "../../services/wireGuards";
import artifactHeightReporter from "./artifactHeightReporter.js?raw";

/** Strict iframe sandbox policy for HTML artifacts: scripts run in an opaque origin with no access to Tauri IPC, parent DOM, cookies, storage, popups, forms, or top-level navigation. */
export const HTML_ARTIFACT_SANDBOX = "allow-scripts";

/** Defense-in-depth CSP injected into sandboxed HTML srcDoc to block network fetches, external resources, forms, plugins, and nested frames. */
export const HTML_ARTIFACT_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'";

const CSP_META_TAG = `<meta http-equiv="Content-Security-Policy" content="${HTML_ARTIFACT_CSP}">`;
const ARTIFACT_ESCAPE_MESSAGE_TYPE = "acr:artifact-escape";
const ARTIFACT_ESCAPE_TOKEN_RE = /^[A-Za-z0-9_-]{8,64}$/;
const ARTIFACT_HEIGHT_TOKEN_RE = /^[A-Za-z0-9_-]{8,64}$/;

/** Random token binding a message from a sandboxed frame to its host. */
export function createArtifactFrameToken(): string {
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    const bytes = new Uint8Array(12);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  return `frame_${Math.random().toString(36).slice(2, 14)}_${Date.now().toString(36)}`;
}

export interface InlineHtmlTheme {
  color: string;
  colorScheme: "light" | "dark";
  fontFamily: string;
  fontSize: string;
  fontWeight: string;
  lineHeight: string;
}

export type InlineHtmlThemeInput = Pick<CSSStyleDeclaration, "color" | "fontFamily" | "fontSize" | "fontWeight" | "lineHeight"> & {
  colorScheme?: string;
};

function safeCssValue(value: string, maxLength: number, disallowed: RegExp, fallback: string): string {
  return value.length > 0 && value.length <= maxLength && !disallowed.test(value) ? value : fallback;
}

export function sanitizeInlineHtmlTheme(theme: InlineHtmlThemeInput): InlineHtmlTheme {
  const colorScheme = typeof theme.colorScheme === "string" && /\bdark\b/i.test(theme.colorScheme) ? "dark" : "light";
  return {
    color: safeCssValue(theme.color, 128, /[^a-zA-Z0-9 #.,%()+/-]/, "CanvasText"),
    colorScheme,
    fontFamily: safeCssValue(theme.fontFamily, 256, /[^a-zA-Z0-9 ,"'-]/, "system-ui"),
    fontSize: safeCssValue(theme.fontSize, 24, /[^0-9.px]/, "13px"),
    fontWeight: safeCssValue(theme.fontWeight, 12, /[^0-9.]/, "400"),
    lineHeight: safeCssValue(theme.lineHeight, 24, /[^0-9.px]/, "1.45"),
  };
}

export interface InlineHtmlFrameOptions {
  heightToken: string;
  theme: InlineHtmlTheme;
}

export interface InlineHtmlSrcDocOptions {
  heightToken: string;
  theme: InlineHtmlThemeInput;
}

function buildHeadInjection(escapeToken?: string, inline?: InlineHtmlSrcDocOptions): string {
  let injected = CSP_META_TAG;
  if (inline && ARTIFACT_HEIGHT_TOKEN_RE.test(inline.heightToken)) {
    const { color, colorScheme, fontFamily, fontSize, fontWeight, lineHeight } = sanitizeInlineHtmlTheme(inline.theme);
    injected += `<meta name="color-scheme" content="${colorScheme}">`;
    injected += `<style>:where(html,body){margin:0;padding:0;height:auto;color-scheme:${colorScheme};background:transparent;color:${color};font-family:${fontFamily};font-size:${fontSize};font-weight:${fontWeight};line-height:${lineHeight};-webkit-font-smoothing:antialiased;overflow-wrap:anywhere;}:where(html){overflow-y:auto;}:where(body){display:flow-root;}:where(p){margin:0;}</style>`;
    injected += `<script data-height-token="${inline.heightToken}">${artifactHeightReporter}</script>`;
  }
  if (escapeToken && ARTIFACT_ESCAPE_TOKEN_RE.test(escapeToken)) {
    injected += `<script>(function(){window.addEventListener("keydown",function(e){if(e.key==="Escape"&&!e.defaultPrevented&&!e.isComposing){e.preventDefault();window.parent.postMessage({type:"${ARTIFACT_ESCAPE_MESSAGE_TYPE}",token:"${escapeToken}"},"*");}},true);})();</script>`;
  }
  return injected;
}

export function isArtifactHeightMessage(data: unknown, expectedToken: string): data is { height: number } {
  return (
    ARTIFACT_HEIGHT_TOKEN_RE.test(expectedToken) &&
    isRecord(data) &&
    data.type === "acr:artifact-height" &&
    data.token === expectedToken &&
    typeof data.height === "number" &&
    Number.isSafeInteger(data.height) &&
    data.height >= 0
  );
}

export function isArtifactEscapeMessage(data: unknown, expectedToken: string): boolean {
  return (
    isRecord(data) &&
    data.type === ARTIFACT_ESCAPE_MESSAGE_TYPE &&
    typeof data.token === "string" &&
    data.token === expectedToken
  );
}

/** Strict HTML ASCII whitespace only (non-ASCII whitespace like U+00A0 opens <body> in browsers). */
function isHtmlAsciiWs(ch: string | undefined): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\f" || ch === "\r";
}

function skipWsAndComments(html: string, start: number): number {
  let pos = start;
  while (pos < html.length) {
    while (pos < html.length && isHtmlAsciiWs(html[pos])) pos += 1;
    if (html.startsWith("<!--", pos)) {
      // Do not skip short bogus comments (`<!-->`, `<!--->`): fall back to the safe document wrapper.
      if (html.startsWith("<!-->", pos) || html.startsWith("<!--->", pos)) break;
      const end = html.indexOf("-->", pos + 4);
      if (end === -1) return html.length;
      pos = end + 3;
      continue;
    }
    break;
  }
  return pos;
}

function matchOpeningTagEnd(html: string, start: number, tagName: string): number {
  const prefixLen = 1 + tagName.length;
  if (html.length < start + prefixLen || html[start] !== "<") return -1;
  if (html.slice(start + 1, start + prefixLen).toLowerCase() !== tagName) return -1;
  const afterName = html[start + prefixLen];
  if (afterName !== ">" && afterName !== "/" && !isHtmlAsciiWs(afterName)) return -1;
  let quote: '"' | "'" | null = null;
  for (let i = start + prefixLen; i < html.length; i += 1) {
    const ch = html[i];
    if (quote !== null) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i + 1;
    }
  }
  return -1;
}

/**
 * Injects our strict defense-in-depth CSP `<meta>` tag (and optional Escape-forwarding bridge for
 * fullscreen modals) into an HTML document or fragment while preserving `<!doctype html>` standards
 * mode and ignoring spoofed tags inside leading comments.
 */
export function buildSandboxedHtmlSrcDoc(rawHtml: string, escapeToken?: string, inline?: InlineHtmlSrcDocOptions): string {
  const clean = rawHtml.startsWith("\uFEFF") ? rawHtml.slice(1) : rawHtml;
  const headInjection = buildHeadInjection(escapeToken, inline);
  let pos = skipWsAndComments(clean, 0);
  let afterDoctype = -1;
  if (clean.slice(pos, pos + 9).toLowerCase() === "<!doctype") {
    const close = clean.indexOf(">", pos + 9);
    if (close !== -1) {
      afterDoctype = close + 1;
      pos = skipWsAndComments(clean, afterDoctype);
    }
  }

  const afterHtml = matchOpeningTagEnd(clean, pos, "html");
  if (afterHtml !== -1) {
    const headPos = skipWsAndComments(clean, afterHtml);
    const afterHead = matchOpeningTagEnd(clean, headPos, "head");
    if (afterHead !== -1) {
      return `${clean.slice(0, afterHead)}${headInjection}${clean.slice(afterHead)}`;
    }
    return `${clean.slice(0, afterHtml)}<head>${headInjection}</head>${clean.slice(afterHtml)}`;
  }

  const afterHead = matchOpeningTagEnd(clean, pos, "head");
  if (afterHead !== -1) {
    return `${clean.slice(0, afterHead)}${headInjection}${clean.slice(afterHead)}`;
  }

  if (afterDoctype !== -1) {
    return `${clean.slice(0, afterDoctype)}<head>${headInjection}</head>${clean.slice(afterDoctype)}`;
  }

  return `<!doctype html><html><head><meta charset="utf-8">${headInjection}</head><body>${clean}</body></html>`;
}
