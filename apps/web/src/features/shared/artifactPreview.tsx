/**
 * Preview and fullscreen viewer for pinned artifacts, shared across the Seat Inspector and Whiteboard.
 * Bytes come from the transport (the daemon's verified blob, or the demo's seeded files), and the
 * MIME type / extension picks the view. HTML artifacts render inside a strictly sandboxed iframe
 * without `allow-same-origin`, with a Rendered / Source toggle for safe inspection.
 */
import type { ArtifactVersion, WhiteboardArtifact } from "@acr/shared-types";
import { Maximize2 } from "lucide-react";
import type { ReactElement } from "react";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import { useI18n } from "../../i18n";
import { toDaemonClientError } from "../../services";
import { previewLimitBytes } from "../../services/fileLimits";
import { buildTauriArtifactFrameUrl } from "../../services/tauriBridge";
import { detectExternalHtmlUrls } from "../../services/wireGuards";
import { findPod, useGuildStore } from "../../stores";
import { getClient } from "../../stores/guild/support";
import { GuildButton, GuildModal, cx, pushToast } from "../../ui";
import { toArtifactDraftRef } from "../inspector/composer/composerModel";
import { ImageRegionAnnotator } from "../review/ImageRegionAnnotator";
import { artifactReviewKey } from "../review/reviewDraftStore";
import { ViewerReviewBar } from "../review/ViewerReviewBar";
import { HTML_ARTIFACT_SANDBOX, buildSandboxedHtmlSrcDoc, createArtifactFrameToken, isArtifactEscapeMessage } from "./artifactSandbox";
import { ExternalAssetsBar } from "./ExternalAssetsBar";
import type { PreviewMode } from "./documentPreview";
import { classifyDocumentPreview, normalizeMime } from "./documentPreview";
import { MarkdownLite } from "./MarkdownLite";
import { OakConsole } from "./OakConsole";
import { PreviewModeTabs } from "./PreviewModeTabs";
import type { TooLargeFile } from "./TooLargeNote";
import { TooLargeNote } from "./TooLargeNote";
import { useFrameRecovery } from "./useFrameRecovery";
import { useSessionStableLoad } from "./useSessionStableLoad";
import { ZoomableImageStage } from "./ZoomableImageStage";

export * from "./artifactSandbox";
export { canOpenArtifactFullscreen, isHtmlArtifactMeta } from "./artifactMetadata";
export { ExternalAssetsBar } from "./ExternalAssetsBar";

export type ArtifactContent =
  | { kind: "loading" }
  | { kind: "html"; html: string }
  | { kind: "markdown" | "text"; text: string }
  /** `source` is set for an SVG, which reads as text too. */
  | { kind: "image" | "video" | "audio"; url: string; source?: string }
  | ({ kind: "tooLarge" } & TooLargeFile)
  | { kind: "unavailable" };

export type HtmlViewMode = PreviewMode;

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

/**
 * Lazily loads and decodes an artifact once `enabled` turns true, keeping it warm until the artifact changes, the
 * daemon restarts or the viewer unmounts. `past` reads an older version instead of the newest.
 */
export function useArtifactContent(
  artifact: WhiteboardArtifact,
  enabled = true,
  past: Pick<ArtifactVersion, "version" | "byteSize"> | null = null,
): ArtifactContent {
  const { projectId, artifactId, title } = artifact;
  const version = past?.version;
  const byteSize = past?.byteSize ?? artifact.byteSize;
  const limitBytes = useGuildStore((state) => previewLimitBytes(state.settings));
  const tooLarge = useMemo<ArtifactContent | null>(
    () =>
      byteSize > limitBytes
        ? { kind: "tooLarge", file: { kind: "artifact", projectId, artifactId, ...(version !== undefined ? { version } : {}) }, name: title, byteSize, limitBytes }
        : null,
    [byteSize, limitBytes, projectId, artifactId, version, title],
  );
  const key = `artifact\0${projectId}\0${artifactId}\0${artifact.sourceRelPath}\0${version ?? artifact.sha256}`;
  const [openedKey, setOpenedKey] = useState<string | null>(null);
  useEffect(() => {
    if (enabled) setOpenedKey(key);
  }, [enabled, key]);
  const load = useSessionStableLoad(
    tooLarge === null && (enabled || openedKey === key) ? key : null,
    async (client) => {
      const { mime, bytes } = await client.readWhiteboardArtifact(projectId, artifactId, version);
      return toLoadedPreview(mime, artifact.sourceRelPath, bytes);
    },
    { dispose: disposeLoadedPreview },
  );
  if (tooLarge !== null) return tooLarge;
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
              key={`${artifact?.sha256 ?? ""}:${external.frameKey}:${frame.attempt}`}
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
    case "tooLarge":
      return <TooLargeNote file={content.file} name={content.name} byteSize={content.byteSize} limitBytes={content.limitBytes} />;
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
  /** `content` is an older version: shown as is, since the served page and reviews are about the newest. */
  isPastVersion?: boolean;
}

export function ArtifactFullscreenModal({
  artifact,
  content,
  open,
  onClose,
  subtitle,
  htmlMode,
  onHtmlModeChange,
  isPastVersion = false,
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
              artifact={isPastVersion ? undefined : artifact}
              onIframeEscape={onClose}
            />
          )}
        </div>
        {content.kind === "image" && !isPastVersion ? (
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
  const canExpand =
    showExpandButton && content.kind !== "loading" && content.kind !== "unavailable" && content.kind !== "tooLarge" && content.kind !== "audio";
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
