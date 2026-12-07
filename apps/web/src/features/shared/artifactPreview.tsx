/**
 * Preview and fullscreen viewer for pinned artifacts, shared across the Seat Inspector and Whiteboard.
 * Bytes come from the transport (the daemon's verified blob, or the demo's seeded files), and the
 * MIME type / extension picks the view. HTML artifacts render inside a strictly sandboxed iframe
 * without `allow-same-origin`, with a Rendered / Source toggle for safe inspection.
 */
import type { WhiteboardArtifact } from "@acr/shared-types";
import { Code2, Globe, Maximize2, ShieldCheck } from "lucide-react";
import type { ReactElement } from "react";
import { useEffect, useMemo, useRef, useState } from "react";

import { useI18n } from "../../i18n";
import { buildTauriArtifactFrameUrl } from "../../services/tauriBridge";
import { isRecord } from "../../services/wireGuards";
import { getClient } from "../../stores/guild/support";
import { GuildBadge, GuildButton, GuildModal, cx } from "../../ui";
import { MarkdownLite } from "./MarkdownLite";
import { OakConsole } from "./OakConsole";

export type ArtifactContent =
  | { kind: "loading" }
  | { kind: "html"; html: string }
  | { kind: "markdown" | "text"; text: string }
  | { kind: "image" | "video" | "audio"; url: string }
  | { kind: "unavailable" };

export type HtmlViewMode = "rendered" | "source";

/** Strict iframe sandbox policy for HTML artifacts: scripts run in an opaque origin with no access to Tauri IPC, parent DOM, cookies, storage, popups, forms, or top-level navigation. */
export const HTML_ARTIFACT_SANDBOX = "allow-scripts";

/** Defense-in-depth CSP injected into sandboxed HTML srcDoc to block network fetches, external resources, forms, plugins, and nested frames. */
export const HTML_ARTIFACT_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'";

const CSP_META_TAG = `<meta http-equiv="Content-Security-Policy" content="${HTML_ARTIFACT_CSP}">`;
const ARTIFACT_ESCAPE_MESSAGE_TYPE = "acr:artifact-escape";
const ARTIFACT_ESCAPE_TOKEN_RE = /^[A-Za-z0-9_-]{8,64}$/;

function createEscapeToken(): string {
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    const bytes = new Uint8Array(12);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  return `esc_${Math.random().toString(36).slice(2, 14)}_${Date.now().toString(36)}`;
}

function buildHeadInjection(escapeToken?: string): string {
  if (!escapeToken || !ARTIFACT_ESCAPE_TOKEN_RE.test(escapeToken)) {
    return CSP_META_TAG;
  }
  return `${CSP_META_TAG}<script>(function(){window.addEventListener("keydown",function(e){if(e.key==="Escape"&&!e.defaultPrevented&&!e.isComposing){e.preventDefault();window.parent.postMessage({type:"${ARTIFACT_ESCAPE_MESSAGE_TYPE}",token:"${escapeToken}"},"*");}},true);})();</script>`;
}

export function isArtifactEscapeMessage(data: unknown, expectedToken: string): boolean {
  return (
    isRecord(data) &&
    data.type === ARTIFACT_ESCAPE_MESSAGE_TYPE &&
    typeof data.token === "string" &&
    data.token === expectedToken
  );
}

const MARKDOWN_PATH = /\.(md|markdown|mdx)$/i;
const HTML_PATH = /\.(html?|xhtml)$/i;

function normalizeMime(rawMime: string): string {
  return rawMime.split(";")[0]?.trim().toLowerCase() ?? "";
}

/** True when an artifact's MIME type or path identifies an HTML/XHTML document. */
export function isHtmlArtifactMeta(rawMime: string, relPath: string): boolean {
  const mime = normalizeMime(rawMime);
  return mime === "text/html" || mime === "application/xhtml+xml" || HTML_PATH.test(relPath);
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

function skipWsAndComments(html: string, start: number): number {
  let pos = start;
  while (pos < html.length) {
    while (pos < html.length && /\s/.test(html[pos] ?? "")) pos += 1;
    if (html.startsWith("<!--", pos)) {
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
  if (afterName !== ">" && afterName !== "/" && !/\s/.test(afterName ?? "")) return -1;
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
export function buildSandboxedHtmlSrcDoc(rawHtml: string, escapeToken?: string): string {
  const clean = rawHtml.startsWith("\uFEFF") ? rawHtml.slice(1) : rawHtml;
  const headInjection = buildHeadInjection(escapeToken);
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

/** How to show these bytes: media by MIME type, UTF-8 HTML as sandboxed HTML, markdown or plain text otherwise. */
export function classifyArtifact(
  rawMime: string,
  relPath: string,
  bytes: Uint8Array,
): ArtifactContent | { kind: "media"; media: "image" | "video" | "audio" } {
  const mime = normalizeMime(rawMime);
  const family = mime.split("/")[0];
  if (family === "image" || family === "video" || family === "audio") return { kind: "media", media: family };
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (text.includes("\u0000")) return { kind: "unavailable" };
    if (isHtmlArtifactMeta(mime, relPath)) return { kind: "html", html: text };
    return { kind: mime === "text/markdown" || MARKDOWN_PATH.test(relPath) ? "markdown" : "text", text };
  } catch {
    return { kind: "unavailable" };
  }
}

/** Lazily loads and decodes an artifact once `enabled` turns true, keeping content warm until the artifact changes or unmounts. */
export function useArtifactContent(artifact: WhiteboardArtifact, enabled = true): ArtifactContent {
  const [content, setContent] = useState<ArtifactContent>({ kind: "loading" });
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const artifactKey = `${artifact.projectId}\0${artifact.artifactId}\0${artifact.sourceRelPath}`;
  const shouldLoad = enabled || loadedKey === artifactKey;

  useEffect(() => {
    if (!shouldLoad) {
      setContent({ kind: "loading" });
      return undefined;
    }
    let alive = true;
    let url: string | null = null;
    setContent({ kind: "loading" });
    setLoadedKey(artifactKey);
    getClient()
      .readWhiteboardArtifact(artifact.projectId, artifact.artifactId)
      .then(({ mime, bytes }) => {
        if (!alive) return;
        const shown = classifyArtifact(mime, artifact.sourceRelPath, bytes);
        if (shown.kind !== "media") {
          setContent(shown);
          return;
        }
        url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: mime }));
        setContent({ kind: shown.media, url });
      })
      .catch(() => {
        if (alive) setContent({ kind: "unavailable" });
      });
    return () => {
      alive = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [artifact.projectId, artifact.artifactId, artifact.sourceRelPath, artifactKey, shouldLoad]);

  return content;
}

export function HtmlModeBar({
  mode,
  onChange,
  trailing,
}: {
  mode: HtmlViewMode;
  onChange: (mode: HtmlViewMode) => void;
  trailing?: ReactElement | null;
}): ReactElement {
  const { t } = useI18n();
  return (
    <div className="flex flex-wrap items-center gap-1.5 rounded-xl border border-gold/45 bg-vellum/70 px-2 py-1">
      <div role="group" aria-label={t("whiteboard.artifacts.htmlViewMode")} className="inline-flex items-center gap-1">
        <GuildButton
          size="xs"
          variant={mode === "rendered" ? "sky" : "ghost"}
          leadingIcon={<Globe />}
          aria-pressed={mode === "rendered"}
          onClick={() => onChange("rendered")}
        >
          {t("whiteboard.artifacts.htmlRendered")}
        </GuildButton>
        <GuildButton
          size="xs"
          variant={mode === "source" ? "sky" : "ghost"}
          leadingIcon={<Code2 />}
          aria-pressed={mode === "source"}
          onClick={() => onChange("source")}
        >
          {t("whiteboard.artifacts.htmlSource")}
        </GuildButton>
      </div>
      <GuildBadge
        size="sm"
        tone="mint"
        variant="outline"
        icon={<ShieldCheck size={12} strokeWidth={2.4} />}
        title={t("whiteboard.artifacts.sandboxedHint")}
        className="ms-auto"
      >
        {t("whiteboard.artifacts.sandboxed")}
      </GuildBadge>
      {trailing ?? null}
    </div>
  );
}

export function ArtifactView({
  content,
  title,
  large,
  htmlMode = "rendered",
  artifact,
  onIframeEscape,
}: {
  content: ArtifactContent;
  title: string;
  large: boolean;
  htmlMode?: HtmlViewMode;
  artifact?: Pick<WhiteboardArtifact, "projectId" | "artifactId">;
  onIframeEscape?: () => void;
}): ReactElement {
  const { t } = useI18n();
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const escapeToken = useMemo(
    () => (onIframeEscape ? createEscapeToken() : undefined),
    [onIframeEscape],
  );
  const onIframeEscapeRef = useRef(onIframeEscape);
  onIframeEscapeRef.current = onIframeEscape;

  const tauriFrameUrl = useMemo(() => {
    if (content.kind !== "html" || htmlMode !== "rendered" || !artifact) return null;
    return buildTauriArtifactFrameUrl(artifact.projectId, artifact.artifactId, escapeToken);
  }, [artifact, content.kind, escapeToken, htmlMode]);

  const sandboxedSrcDoc = useMemo(
    () => (content.kind === "html" && tauriFrameUrl === null ? buildSandboxedHtmlSrcDoc(content.html, escapeToken) : ""),
    [content, escapeToken, tauriFrameUrl],
  );

  useEffect(() => {
    if (!escapeToken || content.kind !== "html" || htmlMode !== "rendered") return undefined;
    const handleMessage = (event: MessageEvent): void => {
      const frameWindow = iframeRef.current?.contentWindow;
      if (!frameWindow || event.source !== frameWindow) return;
      if (isArtifactEscapeMessage(event.data, escapeToken)) {
        onIframeEscapeRef.current?.();
      }
    };
    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, [content.kind, escapeToken, htmlMode]);

  switch (content.kind) {
    case "loading":
      return <p className="px-3 py-2 text-[12px] text-ink-muted">{t("common.loading")}</p>;
    case "html":
      if (htmlMode === "source") {
        return (
          <OakConsole wrap className={large ? "h-full" : undefined} maxHeightClassName={large ? "h-full" : "max-h-72"}>
            {content.html}
          </OakConsole>
        );
      }
      return (
        <div
          className={cx(
            "overflow-hidden rounded-xl border border-gold/50 bg-white",
            large ? "h-full w-full" : "h-72 w-full",
          )}
        >
          <iframe
            ref={iframeRef}
            title={title}
            sandbox={HTML_ARTIFACT_SANDBOX}
            referrerPolicy="no-referrer"
            {...(tauriFrameUrl !== null ? { src: tauriFrameUrl } : { srcDoc: sandboxedSrcDoc })}
            className="h-full w-full border-0 bg-white"
          />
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
          <MarkdownLite text={content.text} className={cx("leading-relaxed text-ink", large ? "text-[15px]" : "text-[12.5px]")} />
        </div>
      );
    case "text":
      return (
        <OakConsole wrap className={large ? "h-full" : undefined} maxHeightClassName={large ? "h-full" : "max-h-72"}>
          {content.text}
        </OakConsole>
      );
    case "image":
      return (
        <div className={cx("flex items-center justify-center rounded-xl border border-gold/50 bg-vellum/55", large ? "h-full p-4" : "p-3")}>
          <img src={content.url} alt={title} className={cx("rounded-lg object-contain", large ? "h-full w-full" : "max-h-40 w-auto")} />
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
    >
      <div className="flex h-[calc(100dvh_-_9rem)] min-h-0 flex-col gap-2">
        {content.kind === "html" ? <HtmlModeBar mode={htmlMode} onChange={onHtmlModeChange} /> : null}
        <div className="min-h-0 flex-1">
          <ArtifactView
            content={content}
            title={artifact.title}
            large
            htmlMode={htmlMode}
            artifact={artifact}
            onIframeEscape={onClose}
          />
        </div>
      </div>
    </GuildModal>
  );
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
      {content.kind === "html" ? <HtmlModeBar mode={htmlMode} onChange={setHtmlMode} trailing={expandButton} /> : null}
      {isFullscreen && content.kind === "video" ? null : (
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
