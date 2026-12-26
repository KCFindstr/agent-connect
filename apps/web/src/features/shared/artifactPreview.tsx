/**
 * Preview and fullscreen viewer for pinned artifacts, shared across the Seat Inspector and Whiteboard.
 * Bytes come from the transport (the daemon's verified blob, or the demo's seeded files), and the
 * MIME type / extension picks the view. HTML artifacts render inside a strictly sandboxed iframe
 * without `allow-same-origin`, with a Rendered / Source toggle for safe inspection.
 */
import type { WhiteboardArtifact } from "@acr/shared-types";
import { Globe, Maximize2, ShieldAlert } from "lucide-react";
import type { ReactElement } from "react";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import { useI18n } from "../../i18n";
import { toDaemonClientError } from "../../services";
import { buildTauriArtifactFrameUrl } from "../../services/tauriBridge";
import { detectExternalHtmlUrls, isRecord } from "../../services/wireGuards";
import { findPod, useGuildStore } from "../../stores";
import { getClient } from "../../stores/guild/support";
import { GuildButton, GuildModal, cx, pushToast } from "../../ui";
import { toArtifactDraftRef } from "../inspector/composer/composerModel";
import { ImageRegionAnnotator } from "../review/ImageRegionAnnotator";
import { artifactReviewKey } from "../review/reviewDraftStore";
import { ViewerReviewBar } from "../review/ViewerReviewBar";
import artifactHeightReporter from "./artifactHeightReporter.js?raw";
import type { PreviewMode } from "./documentPreview";
import { classifyDocumentPreview, isHtmlDocumentMeta, normalizeMime } from "./documentPreview";
import { MarkdownLite } from "./MarkdownLite";
import { OakConsole } from "./OakConsole";
import { PreviewModeTabs } from "./PreviewModeTabs";
import { useFrameRecovery } from "./useFrameRecovery";
import { useSessionStableLoad } from "./useSessionStableLoad";
import { ZoomableImageStage } from "./ZoomableImageStage";

export type ArtifactContent =
  | { kind: "loading" }
  | { kind: "html"; html: string }
  | { kind: "markdown" | "text"; text: string }
  /** `source` is set for an SVG, which reads as text too. */
  | { kind: "image" | "video" | "audio"; url: string; source?: string }
  | { kind: "unavailable" };

export type HtmlViewMode = PreviewMode;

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

/** True when an artifact's MIME type or path identifies an HTML/XHTML document. */
export function isHtmlArtifactMeta(rawMime: string, relPath: string): boolean {
  return isHtmlDocumentMeta(rawMime, relPath);
}

/** True when an artifact can meaningfully open in the fullscreen viewer (audio has nothing to enlarge). */
export function canOpenArtifactFullscreen(
  artifact: Pick<WhiteboardArtifact, "mimeType" | "sourceRelPath">,
  content?: ArtifactContent,
): boolean {
  if (content) {
    if (content.kind === "audio" || content.kind === "unavailable") return false;
    if (content.kind !== "loading") return true;
  }
  const mime = normalizeMime(artifact.mimeType);
  return !mime.startsWith("audio/");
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

/**
 * How to show these bytes (the shared `classifyDocumentPreview`): media by MIME type (an SVG served as
 * `image/svg+xml` shows as an image), UTF-8 HTML as sandboxed HTML, Markdown or plain text otherwise.
 */
export function classifyArtifact(
  rawMime: string,
  relPath: string,
  bytes: Uint8Array,
): ArtifactContent | { kind: "media"; media: "image" | "video" | "audio" } {
  const kind = classifyDocumentPreview(rawMime, relPath);
  if (kind === "image" || kind === "video" || kind === "audio") return { kind: "media", media: kind };
  if (kind === "svg" && normalizeMime(rawMime) === "image/svg+xml") return { kind: "media", media: "image" };
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (text.includes("\u0000")) return { kind: "unavailable" };
    if (kind === "html") return { kind: "html", html: text };
    return { kind: kind === "markdown" ? "markdown" : "text", text };
  } catch {
    return { kind: "unavailable" };
  }
}

export interface LoadedPreview {
  content: ArtifactContent;
  mime: string;
  byteSize: number;
}

/** Turns bytes from the transport into something a viewer can show; media get an object URL. */
export function toLoadedPreview(mime: string, path: string, bytes: Uint8Array): LoadedPreview {
  const shown = classifyArtifact(mime, path, bytes);
  const base = { mime, byteSize: bytes.byteLength };
  if (shown.kind !== "media") return { ...base, content: shown };
  const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: mime }));
  const source = normalizeMime(mime) === "image/svg+xml" ? { source: new TextDecoder().decode(bytes) } : {};
  return { ...base, content: { kind: shown.media, url, ...source } };
}

/** The text behind content that also renders, with its highlight language: what the Source view shows. */
export function artifactContentSource(content: ArtifactContent): { text: string; lang: string } | null {
  if (content.kind === "html") return { text: content.html, lang: "html" };
  if (content.kind === "markdown") return { text: content.text, lang: "markdown" };
  if (content.kind === "image" && content.source !== undefined) return { text: content.source, lang: "xml" };
  return null;
}

export function disposeLoadedPreview({ content }: LoadedPreview): void {
  if ("url" in content) URL.revokeObjectURL(content.url);
}

const LOADING_CONTENT: ArtifactContent = Object.freeze({ kind: "loading" });
const UNAVAILABLE_CONTENT: ArtifactContent = Object.freeze({ kind: "unavailable" });

/** Lazily loads and decodes an artifact once `enabled` turns true, keeping it warm until the artifact changes, the daemon restarts or the viewer unmounts. */
export function useArtifactContent(artifact: WhiteboardArtifact, enabled = true): ArtifactContent {
  const key = `artifact\0${artifact.projectId}\0${artifact.artifactId}\0${artifact.sourceRelPath}`;
  const [openedKey, setOpenedKey] = useState<string | null>(null);
  useEffect(() => {
    if (enabled) setOpenedKey(key);
  }, [enabled, key]);
  const load = useSessionStableLoad(
    enabled || openedKey === key ? key : null,
    async (client) => {
      const { mime, bytes } = await client.readWhiteboardArtifact(artifact.projectId, artifact.artifactId);
      return toLoadedPreview(mime, artifact.sourceRelPath, bytes);
    },
    { dispose: disposeLoadedPreview },
  );
  return load.state === "ready" ? load.value.content : load.state === "failed" ? UNAVAILABLE_CONTENT : LOADING_CONTENT;
}

/**
 * Reactive per-session consent store for pinned HTML artifacts allowed to load external HTTPS assets.
 * Shared across inline, fullscreen, and split-pane views so consent granted in one immediately hides
 * the opt-in bar and reloads whichever iframe is currently mounted.
 */
interface ExternalAssetConsentEntry {
  consented: boolean;
  pending: boolean;
  generation: number;
}

const DEFAULT_CONSENT_ENTRY: ExternalAssetConsentEntry = Object.freeze({ consented: false, pending: false, generation: 0 });
const externalAssetConsentEntries = new Map<string, ExternalAssetConsentEntry>();
const externalAssetConsentListeners = new Set<() => void>();
const externalAssetConsentInFlight = new Map<string, Promise<void>>();

function notifyExternalAssetConsents(): void {
  for (const listener of externalAssetConsentListeners) listener();
}

function subscribeExternalAssetConsent(listener: () => void): () => void {
  externalAssetConsentListeners.add(listener);
  return () => externalAssetConsentListeners.delete(listener);
}

function readExternalAssetConsent(key: string | null): ExternalAssetConsentEntry {
  return key === null ? DEFAULT_CONSENT_ENTRY : (externalAssetConsentEntries.get(key) ?? DEFAULT_CONSENT_ENTRY);
}

function updateExternalAssetConsent(key: string, next: ExternalAssetConsentEntry): void {
  externalAssetConsentEntries.set(key, next);
  notifyExternalAssetConsents();
}

function consentKeyOf(contentGen: number, artifact: Pick<WhiteboardArtifact, "projectId" | "artifactId">): string {
  return `${contentGen}\0${artifact.projectId}\0${artifact.artifactId}`;
}

/** Subtle inline bar offering the 1-click external HTTPS opt-in for untrusted HTML previews. */
export function ExternalAssetsBar({ busy, onAllow }: { busy: boolean; onAllow: () => void }): ReactElement {
  const { t } = useI18n();
  return (
    <div
      role="note"
      className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-amber/45 bg-amber/10 px-2 py-0.5 text-[11.5px] leading-snug text-ink-soft"
    >
      <ShieldAlert size={13} aria-hidden="true" className="flex-none text-amber-deep" />
      <span className="min-w-0 flex-1">{t("richOutput.html.externalBlockedHint")}</span>
      <GuildButton size="xs" variant="ghost" leadingIcon={<Globe />} loading={busy} disabled={busy} onClick={onAllow}>
        {t("richOutput.html.loadExternalHttps")}
      </GuildButton>
    </div>
  );
}

/**
 * External HTTPS opt-in state for a pinned HTML artifact rendered through the desktop protocol:
 * offered only for untrusted projects whose HTML references external URLs, and `frameKey` changes
 * across all mounted views after consent so the active iframe reloads cleanly under the relaxed policy.
 */
export function useArtifactExternalAssets(
  artifact: Pick<WhiteboardArtifact, "projectId" | "artifactId"> | undefined,
  html: string | null,
  servedByProtocol: boolean,
): { offer: boolean; busy: boolean; allow: () => void; frameKey: number } {
  const { t } = useI18n();
  const projectId = artifact?.projectId ?? null;
  const trusted = useGuildStore((state) => findPod(state.snapshot, projectId)?.trusted === true);
  const contentGen = useGuildStore((state) => state.contentGen);
  const hasExternal = useMemo(() => html !== null && detectExternalHtmlUrls(html), [html]);
  const key = artifact ? consentKeyOf(contentGen, artifact) : null;
  const entry = useSyncExternalStore(
    subscribeExternalAssetConsent,
    () => readExternalAssetConsent(key),
    () => readExternalAssetConsent(key),
  );
  const offer = servedByProtocol && artifact !== undefined && !trusted && hasExternal && !entry.consented;

  const allow = (): void => {
    if (!artifact || key === null || entry.consented || externalAssetConsentInFlight.has(key)) return;
    const prev = readExternalAssetConsent(key);
    updateExternalAssetConsent(key, { ...prev, pending: true });
    let pending: Promise<void>;
    try {
      pending = getClient().allowArtifactExternalAssets(artifact.projectId, artifact.artifactId);
    } catch (error) {
      pending = Promise.reject(error);
    }
    const tracked = pending
      .then(
        () => {
          const latest = readExternalAssetConsent(key);
          updateExternalAssetConsent(key, { consented: true, pending: false, generation: latest.generation + 1 });
        },
        (error: unknown) => {
          const latest = readExternalAssetConsent(key);
          updateExternalAssetConsent(key, { ...latest, pending: false });
          pushToast({ tone: "danger", title: t("richOutput.html.loadExternalHttps"), message: toDaemonClientError(error).message });
        },
      )
      .finally(() => {
        if (externalAssetConsentInFlight.get(key) === tracked) externalAssetConsentInFlight.delete(key);
      });
    externalAssetConsentInFlight.set(key, tracked);
  };

  return { offer, busy: entry.pending, allow, frameKey: entry.generation };
}

/** The address that serves an HTML artifact as a page of its own; null where a frame needs the content instead (`srcDoc`). */
export function useArtifactFrameUrl(artifact: Pick<WhiteboardArtifact, "projectId" | "artifactId"> | undefined, escapeToken?: string): string | null {
  const remote = useGuildStore((state) => state.transportMode === "companion" && state.capabilities.inlineHtmlProtocol);
  if (!artifact) return null;
  const appUrl = buildTauriArtifactFrameUrl(artifact.projectId, artifact.artifactId, escapeToken);
  if (appUrl !== null || !remote) return appUrl;
  const base = `/api/v1/artifact-frame/${encodeURIComponent(artifact.projectId)}/${encodeURIComponent(artifact.artifactId)}`;
  return escapeToken ? `${base}?escapeToken=${encodeURIComponent(escapeToken)}` : base;
}

export function isHtmlArtifact(artifact: Pick<WhiteboardArtifact, "mimeType" | "sourceRelPath">): boolean {
  return classifyDocumentPreview(artifact.mimeType, artifact.sourceRelPath) === "html";
}

/** True when the artifact carries everything an image review needs (title, MIME type, source path). */
function isWhiteboardArtifact(artifact: Partial<WhiteboardArtifact> | undefined): artifact is WhiteboardArtifact {
  return (
    artifact !== undefined &&
    typeof artifact.artifactId === "string" &&
    typeof artifact.projectId === "string" &&
    typeof artifact.title === "string" &&
    typeof artifact.mimeType === "string" &&
    typeof artifact.sourceRelPath === "string"
  );
}

export function ArtifactView({
  content,
  title,
  large,
  htmlMode = "rendered",
  artifact,
  onIframeEscape,
  onFrameLoad,
}: {
  /** While this still loads, an HTML artifact the daemon serves as a page of its own already shows. */
  content: ArtifactContent;
  title: string;
  large: boolean;
  htmlMode?: HtmlViewMode;
  /** The full artifact in the large view enables image region review; a bare id pair only locates HTML frames. */
  artifact?: Pick<WhiteboardArtifact, "projectId" | "artifactId"> & Partial<WhiteboardArtifact>;
  onIframeEscape?: () => void;
  /** The HTML frame finished loading, or failed to. */
  onFrameLoad?: () => void;
}): ReactElement {
  const { t } = useI18n();
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  // The token is part of the frame's address, so it follows whether there is a handler, never its identity:
  // callers pass inline functions, and a new token on each render would reload the page.
  const hasEscape = onIframeEscape !== undefined;
  const escapeToken = useMemo(() => (hasEscape ? createArtifactFrameToken() : undefined), [hasEscape]);
  const onIframeEscapeRef = useRef(onIframeEscape);
  onIframeEscapeRef.current = onIframeEscape;
  const showsHtml = content.kind === "html" || (content.kind === "loading" && isWhiteboardArtifact(artifact) && isHtmlArtifact(artifact));
  const servedUrl = useArtifactFrameUrl(artifact, escapeToken);
  const tauriFrameUrl = showsHtml && htmlMode === "rendered" ? servedUrl : null;

  const sandboxedSrcDoc = useMemo(
    () => (content.kind === "html" && tauriFrameUrl === null ? buildSandboxedHtmlSrcDoc(content.html, escapeToken) : ""),
    [content, escapeToken, tauriFrameUrl],
  );
  const external = useArtifactExternalAssets(
    artifact,
    content.kind === "html" && htmlMode === "rendered" ? content.html : null,
    tauriFrameUrl !== null,
  );

  const frame = useFrameRecovery(tauriFrameUrl, iframeRef, createArtifactFrameToken);
  // Hidden until its page starts, so a slow link shows "Loading" and a refusal never shows as a raw page.
  const frameWaits = content.kind === "loading" && !frame.started;

  useEffect(() => {
    if (!escapeToken || !showsHtml || htmlMode !== "rendered") return undefined;
    const handleMessage = (event: MessageEvent): void => {
      const frameWindow = iframeRef.current?.contentWindow;
      if (!frameWindow || event.source !== frameWindow) return;
      if (isArtifactEscapeMessage(event.data, escapeToken)) {
        onIframeEscapeRef.current?.();
      }
    };
    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, [escapeToken, htmlMode, showsHtml]);

  switch (content.kind) {
    case "loading":
    case "html":
      if (content.kind === "loading" && frame.src === null) {
        return <p className="px-3 py-2 text-[12px] text-ink-muted">{t("common.loading")}</p>;
      }
      if (content.kind === "html" && htmlMode === "source") {
        return (
          <OakConsole wrap className={large ? "h-full" : undefined} maxHeightClassName={large ? "h-full" : "max-h-72"}>
            {content.html}
          </OakConsole>
        );
      }
      return (
        <div className={cx("flex w-full flex-col gap-1.5", large && "h-full")}>
          {external.offer ? <ExternalAssetsBar busy={external.busy} onAllow={external.allow} /> : null}
          {frameWaits ? <p className="px-3 py-2 text-[12px] text-ink-muted">{t("common.loading")}</p> : null}
          <div
            className={cx(
              "overflow-hidden rounded-xl border border-gold/50 bg-white",
              large ? "min-h-0 w-full flex-1" : "h-72 w-full",
              frameWaits && "invisible",
            )}
          >
            <iframe
              key={`${external.frameKey}:${frame.attempt}`}
              ref={iframeRef}
              title={title}
              sandbox={HTML_ARTIFACT_SANDBOX}
              referrerPolicy="no-referrer"
              {...(frame.src !== null ? { src: frame.src } : { srcDoc: sandboxedSrcDoc })}
              onLoad={() => {
                frame.onLoad();
                onFrameLoad?.();
              }}
              className="h-full w-full border-0 bg-white"
            />
          </div>
        </div>
      );
    case "markdown":
      return (
        <div
          className={cx(
            "pcr-scroll overflow-auto rounded-xl border border-gold/50 bg-vellum/55",
            large ? "mx-auto h-full w-full max-w-[80ch] px-6 py-4" : "max-h-72 px-3 py-2",
          )}
        >
          <MarkdownLite
            text={content.text}
            className={cx("leading-relaxed text-ink", large ? "text-[15px]" : "text-[12.5px]")}
            {...(artifact ? { richContext: { projectId: artifact.projectId } } : {})}
          />
        </div>
      );
    case "text":
      return (
        <OakConsole wrap className={large ? "h-full" : undefined} maxHeightClassName={large ? "h-full" : "max-h-72"}>
          {content.text}
        </OakConsole>
      );
    case "image":
      if (large && isWhiteboardArtifact(artifact)) {
        return <ImageRegionAnnotator artifact={artifact} imageUrl={content.url} reviewKey={artifactReviewKey(artifact.artifactId)} className="h-full" />;
      }
      if (large) {
        return <ZoomableImageStage src={content.url} alt={title} resetKey={content.url} className="h-full" imgClassName="rounded-lg" />;
      }
      return (
        <div className="flex items-center justify-center rounded-xl border border-gold/50 bg-vellum/55 p-3">
          <img src={content.url} alt={title} className="max-h-40 w-auto rounded-lg object-contain" />
        </div>
      );
    case "video":
      return (
        <div className={cx("flex items-center justify-center rounded-xl bg-oak-deep", large ? "h-full" : "")}>
          <video src={content.url} controls className={cx("w-full rounded-xl", large ? "max-h-full" : "max-h-48")} />
        </div>
      );
    case "audio":
      return <audio src={content.url} controls className="w-full" />;
    case "unavailable":
      return (
        <p className="rounded-xl border border-dashed border-gold/50 bg-vellum/45 px-2.5 py-2 text-[12px] leading-snug text-ink-muted">
          {t("whiteboard.artifacts.previewUnavailable")}
        </p>
      );
  }
}

export interface ArtifactFullscreenModalProps {
  artifact: WhiteboardArtifact;
  content: ArtifactContent;
  open: boolean;
  onClose: () => void;
  subtitle?: string;
  htmlMode: HtmlViewMode;
  onHtmlModeChange: (mode: HtmlViewMode) => void;
}

export function ArtifactFullscreenModal({
  artifact,
  content,
  open,
  onClose,
  subtitle,
  htmlMode,
  onHtmlModeChange,
}: ArtifactFullscreenModalProps): ReactElement {
  return (
    <GuildModal
      open={open}
      onClose={onClose}
      size="full"
      fixedHeight
      title={artifact.title}
      subtitle={subtitle ?? artifact.sourceRelPath}
      actions={content.kind === "html" ? <PreviewModeTabs mode={htmlMode} onChange={onHtmlModeChange} /> : null}
    >
      <div className="flex h-[calc(100dvh_-_9rem)] min-h-0 flex-col gap-2">
        <div className="min-h-0 flex-1">
          {!open && (content.kind === "html" || content.kind === "video") ? null : (
            <ArtifactView
              content={content}
              title={artifact.title}
              large
              htmlMode={htmlMode}
              artifact={artifact}
              onIframeEscape={onClose}
            />
          )}
        </div>
        {content.kind === "image" ? (
          <ViewerReviewBar
            reviewKey={artifactReviewKey(artifact.artifactId)}
            sourceProjectId={artifact.projectId}
            artifactRef={toArtifactDraftRef(artifact)}
            onDelivered={onClose}
            className="rounded-lg"
          />
        ) : null}
      </div>
    </GuildModal>
  );
}

/** One artifact in the fullscreen viewer, loaded on open: the preview where no workbench can host a tab. */
export function ArtifactPreviewModal({ artifact, onClose }: { artifact: WhiteboardArtifact; onClose: () => void }): ReactElement {
  const content = useArtifactContent(artifact, true);
  const [htmlMode, setHtmlMode] = useState<HtmlViewMode>("rendered");
  return <ArtifactFullscreenModal artifact={artifact} content={content} open onClose={onClose} htmlMode={htmlMode} onHtmlModeChange={setHtmlMode} />;
}

export interface ArtifactPreviewBoxProps {
  artifact: WhiteboardArtifact;
  /** Optional pre-loaded content shared with a parent card to avoid duplicate reads. */
  content?: ArtifactContent;
  htmlMode?: HtmlViewMode;
  onHtmlModeChange?: (mode: HtmlViewMode) => void;
  /** When true, suppresses inline video playback while the fullscreen modal holds the active player. */
  fullscreenActive?: boolean;
  /** Optional callback for the inline expand button; omit to let `ArtifactPreviewBox` own its own fullscreen modal. */
  onRequestFullscreen?: () => void;
  /** Hide the inline expand button when the parent card already displays a direct fullscreen button. */
  showExpandButton?: boolean;
}

export function ArtifactPreviewBox({
  artifact,
  content: externalContent,
  htmlMode: externalHtmlMode,
  onHtmlModeChange: externalOnHtmlModeChange,
  fullscreenActive,
  onRequestFullscreen,
  showExpandButton = true,
}: ArtifactPreviewBoxProps): ReactElement {
  const { t } = useI18n();
  const internalContent = useArtifactContent(artifact, externalContent === undefined);
  const content = externalContent ?? internalContent;
  const [internalFullscreen, setInternalFullscreen] = useState(false);
  const [internalModalMounted, setInternalModalMounted] = useState(false);
  const [internalHtmlMode, setInternalHtmlMode] = useState<HtmlViewMode>("rendered");
  const htmlMode = externalHtmlMode ?? internalHtmlMode;
  const setHtmlMode = externalOnHtmlModeChange ?? setInternalHtmlMode;
  const ownsModal = onRequestFullscreen === undefined;
  const isFullscreen = fullscreenActive ?? internalFullscreen;
  const openFullscreen =
    onRequestFullscreen ??
    (() => {
      setInternalModalMounted(true);
      setInternalFullscreen(true);
    });

  // Audio has nothing to enlarge; a video plays in one place at a time, so the inline player steps aside.
  const canExpand = showExpandButton && content.kind !== "loading" && content.kind !== "unavailable" && content.kind !== "audio";
  const expandButton = canExpand ? (
    <GuildButton
      size="xs"
      variant="ghost"
      iconOnly
      aria-label={t("whiteboard.artifacts.openFullscreen")}
      title={t("whiteboard.artifacts.openFullscreen")}
      onClick={openFullscreen}
    >
      <Maximize2 />
    </GuildButton>
  ) : null;

  return (
    <div className="relative flex flex-col gap-1.5">
      {content.kind === "html" ? (
        <div className="flex items-center justify-between gap-2">
          <PreviewModeTabs mode={htmlMode} onChange={setHtmlMode} />
          {expandButton}
        </div>
      ) : null}
      {isFullscreen && (content.kind === "video" || content.kind === "html") ? null : (
        <ArtifactView content={content} title={artifact.title} large={false} htmlMode={htmlMode} artifact={artifact} />
      )}
      {content.kind !== "html" && expandButton ? <div className="absolute end-1.5 top-1.5">{expandButton}</div> : null}
      {ownsModal && internalModalMounted ? (
        <ArtifactFullscreenModal
          artifact={artifact}
          content={content}
          open={internalFullscreen}
          onClose={() => setInternalFullscreen(false)}
          htmlMode={htmlMode}
          onHtmlModeChange={setHtmlMode}
        />
      ) : null}
    </div>
  );
}
