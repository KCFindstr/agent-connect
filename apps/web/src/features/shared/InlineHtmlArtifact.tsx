/**
 * Inline HTML artifact embed for `html` code fences in chat. The sandboxed iframe (`allow-scripts`
 * only, never `allow-same-origin`) mounts only while the embed is expanded, in Preview mode, and near
 * the viewport; switching to Source or scrolling away destroys it at once. On desktop
 * the snippet is served through the `acr-artifact` inline protocol (registered per mount, so the
 * bounded LRU never strands a frame); other transports fall back to a strict-CSP `srcDoc`.
 *
 * The preview sits flush in the message flow, with tools revealed on hover or keyboard focus.
 */
import type { InlineHtmlPreviewHandle, ProjectId, RegisterInlineHtmlPreviewRequest, SeatId, WhiteboardArtifact } from "@acr/shared-types";
import { Check, Code2, Copy, Eye, Maximize2, PanelRightOpen, Pin } from "lucide-react";
import type { MouseEvent, ReactElement, Ref } from "react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { useI18n } from "../../i18n";
import { toDaemonClientError } from "../../services";
import { useGuildStore, useUiStore } from "../../stores";
import { getClient } from "../../stores/guild/support";
import { GuildButton, GuildModal, cx, pushToast } from "../../ui";
import { openRichTarget } from "../workbench/openRichTarget";
import type { HtmlViewMode, InlineHtmlFrameOptions, InlineHtmlTheme } from "./artifactPreview";
import {
  ExternalAssetsBar,
  HTML_ARTIFACT_SANDBOX,
  HtmlModeBar,
  buildSandboxedHtmlSrcDoc,
  createArtifactFrameToken,
  isArtifactEscapeMessage,
  isArtifactHeightMessage,
  sanitizeInlineHtmlTheme,
} from "./artifactPreview";
import { HighlightedPre, useCopyFeedback } from "./HighlightedCode";
import { contentKey, useInView } from "./richMedia";

/** Snippets pinned this session, verified by exact HTML content so a remounted embed never pins twice. */
const pinnedSnippets = new Map<string, { code: string; artifact: WhiteboardArtifact }>();
/** In-flight pin calls keyed by snippet key so rapid double-clicks or Pin + Open-to-Side share one IPC call. */
const pendingPins = new Map<string, Promise<WhiteboardArtifact | null>>();
const INITIAL_FRAME_HEIGHT = 40;

function getPinnedArtifact(pinKey: string | null, code: string): WhiteboardArtifact | null {
  if (!pinKey) return null;
  const entry = pinnedSnippets.get(pinKey);
  return entry && entry.code === code ? entry.artifact : null;
}

const HTML_ENTITIES: Readonly<Record<string, string>> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'" };

/** The document `<title>` from the first few KB of the snippet, if any. */
export function extractHtmlTitle(html: string): string | null {
  const head = html.slice(0, 8192);
  const lower = head.toLowerCase();
  const open = lower.indexOf("<title");
  if (open < 0) return null;
  const textStart = head.indexOf(">", open);
  const close = textStart < 0 ? -1 : lower.indexOf("</title>", textStart);
  if (close < 0) return null;
  const text = head
    .slice(textStart + 1, close)
    .replace(/&(?:amp|lt|gt|quot|#39);/g, (entity) => HTML_ENTITIES[entity] ?? entity)
    .replace(/\s+/g, " ")
    .trim();
  return text ? text.slice(0, 120) : null;
}

/** Safe single-segment `.html` filename for a pinned snippet. */
export function inlineHtmlFilename(title: string | null, html: string): string {
  const slug = (title ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return `${slug || "inline-preview"}-${contentKey(html).slice(0, 8)}.html`;
}

export interface HtmlFrameProps {
  title: string;
  html: string;
  handle: InlineHtmlPreviewHandle | null;
  escapeToken?: string;
  inline?: InlineHtmlFrameOptions;
  frameRef?: Ref<HTMLIFrameElement>;
}

/** The sandboxed frame: protocol URL when registered, strict-CSP `srcDoc` otherwise. */
export function HtmlFrame({ title, html, handle, escapeToken, inline, frameRef }: HtmlFrameProps): ReactElement {
  const url = handle?.url ?? "";
  const srcDoc = useMemo(() => (url ? "" : buildSandboxedHtmlSrcDoc(html, escapeToken, inline)), [url, html, escapeToken, inline]);
  const params = inline
    ? new URLSearchParams({ heightToken: inline.heightToken, ...inline.theme }).toString()
    : escapeToken ? `escapeToken=${encodeURIComponent(escapeToken)}` : "";
  const src = url && params ? `${url}${url.includes("?") ? "&" : "?"}${params}` : url;
  const frameKey = src
    ? `url:${handle?.previewId ?? src}:${handle?.externalAllowed ? "1" : "0"}`
    : `srcdoc:${inline?.heightToken ?? escapeToken ?? ""}`;
  return (
    <iframe
      key={frameKey}
      ref={frameRef}
      title={title}
      sandbox={HTML_ARTIFACT_SANDBOX}
      referrerPolicy="no-referrer"
      style={inline ? { colorScheme: inline.theme.colorScheme } : undefined}
      {...(src ? { src } : { srcDoc })}
      className={inline ? "block h-full w-full border-0 bg-transparent" : "h-full w-full border-0 bg-white"}
    />
  );
}

interface FullscreenProps {
  open: boolean;
  onClose: () => void;
  title: string;
  html: string;
  handle: InlineHtmlPreviewHandle | null;
  /** The protocol registration (when used) has resolved. */
  ready: boolean;
  mode: HtmlViewMode;
  onModeChange: (mode: HtmlViewMode) => void;
  externalBar: ReactElement | null;
}

function InlineHtmlFullscreen({ open, onClose, title, html, handle, ready, mode, onModeChange, externalBar }: FullscreenProps): ReactElement {
  const escapeToken = useMemo(() => createArtifactFrameToken(), []);
  const frameHostRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open || mode !== "rendered") return undefined;
    const handleMessage = (event: MessageEvent): void => {
      const frameWindow = frameHostRef.current?.querySelector("iframe")?.contentWindow;
      if (!frameWindow || event.source !== frameWindow) return;
      if (isArtifactEscapeMessage(event.data, escapeToken)) onCloseRef.current();
    };
    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, [open, mode, escapeToken]);

  return (
    <GuildModal open={open} onClose={onClose} size="full" fixedHeight title={title}>
      <div className="flex h-[calc(100dvh_-_9rem)] min-h-0 flex-col gap-2">
        <HtmlModeBar mode={mode} onChange={onModeChange} />
        {mode === "rendered" ? externalBar : null}
        <div ref={frameHostRef} className="min-h-0 flex-1 overflow-hidden rounded-xl border border-gold/50 bg-white">
          {open && ready && mode === "rendered" ? (
            <HtmlFrame title={title} html={html} handle={handle} escapeToken={escapeToken} />
          ) : null}
          {mode === "source" ? (
            <div className="rc-code h-full bg-oak-deep">
              <HighlightedPre code={html} lang="html" className="h-full" />
            </div>
          ) : null}
        </div>
      </div>
    </GuildModal>
  );
}

export interface InlineHtmlArtifactProps {
  code: string;
  lang: string;
  /** Starts expanded (the parser allows at most two auto-expanded embeds per message). */
  autoExpand: boolean;
  projectId?: ProjectId;
  seatId?: SeatId;
  /** Keep external HTTPS assets strictly disabled even on trusted projects (standalone file previews). */
  strictOffline?: boolean;
  /** Verified workspace-relative source document path for scoping `<base href>`. */
  sourceRelPath?: string;
  /** The workbench can host the pinned artifact tab (Pin / Open to Side). */
  interactive: boolean;
}

/** Builds the inline HTML preview registration request, enforcing `strictOffline` when requested. */
export function buildInlineHtmlPreviewRequest(input: {
  projectId: ProjectId;
  seatId?: SeatId;
  html: string;
  allowExternal: boolean;
  strictOffline?: boolean;
  sourceRelPath?: string;
}): RegisterInlineHtmlPreviewRequest {
  return {
    projectId: input.projectId,
    html: input.html,
    allowExternal: input.strictOffline ? false : input.allowExternal,
    ...(input.seatId ? { seatId: input.seatId } : {}),
    ...(input.strictOffline ? { strictOffline: true } : {}),
    ...(input.sourceRelPath ? { sourceRelPath: input.sourceRelPath } : {}),
  };
}

export function InlineHtmlArtifact({
  code,
  lang,
  autoExpand,
  projectId,
  seatId,
  strictOffline,
  sourceRelPath,
  interactive,
}: InlineHtmlArtifactProps): ReactElement {
  const { t } = useI18n();
  const protocol = useGuildStore((state) => state.capabilities.inlineHtmlProtocol);
  const sessionGen = useGuildStore((state) => state.sessionGen);
  const guildTheme = useUiStore((state) => state.guildTheme);
  const lightingMood = useUiStore((state) => state.lightingMood);
  const [disclosed, setDisclosed] = useState(false);
  const [hovered, setHovered] = useState(false);
  const expanded = autoExpand || disclosed;
  const [mode, setMode] = useState<HtmlViewMode>("rendered");
  const previewScope = `${sessionGen}\0${projectId ?? ""}\0${seatId ?? ""}\0${strictOffline ? "1" : "0"}\0${sourceRelPath ?? ""}\0${contentKey(code)}`;
  const [measured, setMeasured] = useState<{ scope: string; height: number } | null>(null);
  const height = measured?.scope === previewScope ? measured.height : INITIAL_FRAME_HEIGHT;
  const [theme, setTheme] = useState<InlineHtmlTheme | null>(null);
  const sectionRef = useRef<HTMLElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [allowExternalState, setAllowExternalState] = useState<{ scope: string; code: string } | null>(null);
  const allowExternal =
    !strictOffline &&
    allowExternalState !== null &&
    allowExternalState.scope === previewScope &&
    allowExternalState.code === code;
  const [regState, setRegState] = useState<{
    scope: string;
    code: string;
    allowExternal: boolean;
    handle: InlineHtmlPreviewHandle | null;
    failed: boolean;
    busy: boolean;
  } | null>(null);
  const [fullscreenOpen, setFullscreenOpen] = useState(false);
  const [fullscreenMounted, setFullscreenMounted] = useState(false);
  const pinKey = projectId ? previewScope : null;
  const [, setPinRevision] = useState(0);
  const [pinBusyKey, setPinBusyKey] = useState<string | null>(null);
  const pinned = getPinnedArtifact(pinKey, code);
  const pinBusy = pinKey !== null && pinBusyKey === pinKey;
  const mountedRef = useRef(true);
  const activeTargetRef = useRef<{ pinKey: string | null; code: string }>({ pinKey, code });
  activeTargetRef.current = { pinKey, code };
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const { copied, copy } = useCopyFeedback();
  const docTitle = useMemo(() => extractHtmlTitle(code), [code]);
  const title = docTitle ?? t("richOutput.html.title");

  const previewing = expanded && mode === "rendered";
  const [viewRef, inView] = useInView<HTMLDivElement>({ enabled: previewing && !fullscreenOpen });
  const inlineFrame = previewing && inView && !fullscreenOpen;
  const needsFrame = inlineFrame || (fullscreenOpen && mode === "rendered");
  const useProtocol = protocol && projectId !== undefined;

  const regMatches =
    regState !== null &&
    regState.scope === previewScope &&
    regState.code === code &&
    regState.allowExternal === allowExternal;
  const handle = regMatches ? regState.handle : null;
  const registerFailed = regMatches ? regState.failed : false;
  const registering = regMatches ? regState.busy : false;

  // Register once per frame mount; scoped to (sessionGen, projectId, seatId, code, allowExternal).
  useEffect(() => {
    if (!needsFrame || !useProtocol || projectId === undefined) {
      setRegState(null);
      return undefined;
    }
    let alive = true;
    setRegState({ scope: previewScope, code, allowExternal, handle: null, failed: false, busy: true });
    let pending: Promise<InlineHtmlPreviewHandle>;
    try {
      pending = getClient().registerInlineHtmlPreview(
        buildInlineHtmlPreviewRequest({
          projectId,
          seatId,
          html: code,
          allowExternal,
          strictOffline,
          sourceRelPath,
        }),
      );
    } catch (error) {
      pending = Promise.reject(error);
    }
    pending.then(
      (next) => {
        if (!alive) return;
        setRegState({ scope: previewScope, code, allowExternal, handle: next, failed: false, busy: false });
      },
      () => {
        if (!alive) return;
        setRegState({ scope: previewScope, code, allowExternal, handle: null, failed: true, busy: false });
      },
    );
    return () => {
      alive = false;
    };
  }, [needsFrame, useProtocol, sessionGen, projectId, seatId, strictOffline, sourceRelPath, code, allowExternal, previewScope]);

  // Desktop only: the srcDoc fallback and strict-offline standalone previews never offer the remote opt-in.
  const offerExternal =
    !strictOffline && handle !== null && handle.url !== "" && handle.hasExternalUrls && !handle.externalAllowed;
  const externalBar = offerExternal ? (
    <ExternalAssetsBar busy={registering} onAllow={() => setAllowExternalState({ scope: previewScope, code })} />
  ) : null;
  const frameReady = !useProtocol || handle !== null || registerFailed;
  const showInlineFrame = inlineFrame && frameReady;

  useLayoutEffect(() => {
    if (!showInlineFrame || !sectionRef.current) return;
    const computed = getComputedStyle(sectionRef.current);
    const next = sanitizeInlineHtmlTheme({
      color: computed.color,
      colorScheme: computed.colorScheme || (guildTheme === "cyberpunk" ? "dark" : "light"),
      fontFamily: computed.fontFamily,
      fontSize: computed.fontSize,
      fontWeight: computed.fontWeight,
      lineHeight: computed.lineHeight,
    });
    setTheme((current) => current?.color === next.color && current.colorScheme === next.colorScheme && current.fontFamily === next.fontFamily &&
      current.fontSize === next.fontSize && current.fontWeight === next.fontWeight && current.lineHeight === next.lineHeight ? current : next);
  }, [showInlineFrame, guildTheme, lightingMood]);

  const inlineOptions = useMemo(() => showInlineFrame && theme ? {
    theme,
    heightToken: createArtifactFrameToken(),
  } : null, [showInlineFrame, theme, code, handle]);

  useLayoutEffect(() => {
    if (!inlineOptions) return undefined;
    const onMessage = (event: MessageEvent<unknown>): void => {
      const frameWindow = iframeRef.current?.contentWindow;
      if (!frameWindow || event.source !== frameWindow || !isArtifactHeightMessage(event.data, inlineOptions.heightToken)) return;
      const next = Math.min(640, Math.max(20, event.data.height));
      setMeasured((current) => current?.scope === previewScope && current.height === next ? current : { scope: previewScope, height: next });
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [inlineOptions, previewScope]);

  const canPin = interactive && projectId !== undefined;
  const isSamePinTarget = (reqPinKey: string, reqCode: string): boolean =>
    mountedRef.current && activeTargetRef.current.pinKey === reqPinKey && activeTargetRef.current.code === reqCode;

  const pin = async (): Promise<WhiteboardArtifact | null> => {
    if (!projectId || !pinKey) return null;
    const reqPinKey = pinKey;
    const reqCode = code;
    const reqProjectId = projectId;
    const reqTitle = title;
    const reqDocTitle = docTitle;
    const cached = getPinnedArtifact(reqPinKey, reqCode);
    if (cached) return cached;

    const existing = pendingPins.get(reqPinKey);
    if (existing) {
      if (isSamePinTarget(reqPinKey, reqCode)) setPinBusyKey(reqPinKey);
      try {
        const artifact = await existing;
        if (isSamePinTarget(reqPinKey, reqCode)) setPinRevision((value) => value + 1);
        return artifact;
      } finally {
        if (mountedRef.current) setPinBusyKey((current) => (current === reqPinKey ? null : current));
      }
    }

    if (isSamePinTarget(reqPinKey, reqCode)) setPinBusyKey(reqPinKey);
    const task = (async (): Promise<WhiteboardArtifact | null> => {
      try {
        const artifact = await getClient().pinGeneratedArtifact({
          projectId: reqProjectId,
          ...(seatId !== undefined ? { seatId } : {}),
          title: reqTitle,
          content: reqCode,
          filename: inlineHtmlFilename(reqDocTitle, reqCode),
          mimeType: "text/html",
        });
        pinnedSnippets.set(reqPinKey, { code: reqCode, artifact });
        await useGuildStore.getState().refreshWhiteboard(reqProjectId);
        return artifact;
      } catch (error) {
        pushToast({ tone: "danger", title: t("richOutput.html.pinToArtifacts"), message: toDaemonClientError(error).message });
        return null;
      } finally {
        pendingPins.delete(reqPinKey);
      }
    })();
    pendingPins.set(reqPinKey, task);
    try {
      const artifact = await task;
      if (isSamePinTarget(reqPinKey, reqCode)) setPinRevision((value) => value + 1);
      return artifact;
    } finally {
      if (mountedRef.current) setPinBusyKey((current) => (current === reqPinKey ? null : current));
    }
  };
  const openArtifact = (artifact: WhiteboardArtifact, openBeside: boolean): void => {
    void openRichTarget({ kind: "artifact", artifactId: artifact.artifactId }, { openBeside, projectId: artifact.projectId, title: artifact.title });
  };
  const openToSide = async (): Promise<void> => {
    if (!pinKey) return;
    const reqPinKey = pinKey;
    const reqCode = code;
    const artifact = await pin();
    if (artifact && isSamePinTarget(reqPinKey, reqCode)) openArtifact(artifact, true);
  };
  const openFullscreen = (): void => {
    setFullscreenMounted(true);
    setFullscreenOpen(true);
  };

  const pinnedChip =
    canPin && pinned ? (
      <button
        type="button"
        title={`${t("richOutput.link.openArtifact", { title: pinned.title })}\n${t("richOutput.link.shiftClickBeside")}`}
        onClick={(event: MouseEvent<HTMLButtonElement>) => openArtifact(pinned, event.shiftKey)}
        className="rc-chip flex-none cursor-pointer border-mint/50 bg-mint/10 text-[11px] text-mint-deep hover:bg-mint/20"
      >
        <Check aria-hidden="true" />
        {t("richOutput.html.pinned")}
      </button>
    ) : null;
  const tools = (
    <>
      <div role="group" className="inline-flex flex-none items-center">
        <GuildButton
          size="xs"
          variant="ghost"
          iconOnly
          aria-pressed={mode === "rendered"}
          aria-label={t("richOutput.html.preview")}
          title={t("richOutput.html.preview")}
          className={mode === "rendered" ? "bg-vellum/90 text-gold-deep" : undefined}
          onClick={() => setMode("rendered")}
        >
          <Eye />
        </GuildButton>
        <GuildButton
          size="xs"
          variant="ghost"
          iconOnly
          aria-pressed={mode === "source"}
          aria-label={t("richOutput.html.source")}
          title={t("richOutput.html.source")}
          className={mode === "source" ? "bg-vellum/90 text-gold-deep" : undefined}
          onClick={() => setMode("source")}
        >
          <Code2 />
        </GuildButton>
      </div>
      {mode === "source" ? (
        <GuildButton
          size="xs"
          variant="ghost"
          iconOnly
          aria-label={copied ? t("richOutput.code.copied") : t("richOutput.code.copy")}
          title={copied ? t("richOutput.code.copied") : t("richOutput.code.copy")}
          onClick={() => copy(code)}
        >
          {copied ? <Check /> : <Copy />}
        </GuildButton>
      ) : null}
      {canPin && !pinned ? (
        <GuildButton
          size="xs"
          variant="ghost"
          iconOnly
          loading={pinBusy}
          aria-label={t("richOutput.html.pinToArtifacts")}
          title={t("richOutput.html.pinToArtifacts")}
          onClick={() => void pin()}
        >
          <Pin />
        </GuildButton>
      ) : null}
      {canPin ? (
        <GuildButton
          size="xs"
          variant="ghost"
          iconOnly
          disabled={pinBusy}
          aria-label={t("richOutput.html.openToSide")}
          title={t("richOutput.html.openToSide")}
          onClick={() => void openToSide()}
        >
          <PanelRightOpen />
        </GuildButton>
      ) : null}
      <GuildButton
        size="xs"
        variant="ghost"
        iconOnly
        aria-label={t("richOutput.html.fullscreen")}
        title={t("richOutput.html.fullscreen")}
        onClick={openFullscreen}
      >
        <Maximize2 />
      </GuildButton>
    </>
  );
  // Quiet until the embed is hovered or holds keyboard focus; always shown on touch-only coarse devices.
  const revealOnInteract =
    "pointer-events-none opacity-0 transition-opacity duration-150 group-hover/html:pointer-events-auto group-hover/html:opacity-100 group-focus-within/html:pointer-events-auto group-focus-within/html:opacity-100 [@media(hover:none)_and_(pointer:coarse)]:pointer-events-auto [@media(hover:none)_and_(pointer:coarse)]:opacity-100";

  return (
    <section
      ref={sectionRef}
      aria-label={title}
      onPointerEnter={(event) => {
        if (event.pointerType !== "touch") setHovered(true);
      }}
      onPointerLeave={() => setHovered(false)}
      className="group/html relative min-w-0 bg-transparent"
    >
      {expanded ? (
        <>
          {mode === "rendered" && !fullscreenOpen ? externalBar : null}
          <div className="mb-1 flex min-h-6 items-center justify-end gap-1">
            {pinnedChip}
            <div
              role="toolbar"
              aria-label={title}
              className={cx(
                "flex items-center gap-0.5 rounded-lg bg-parchment-elevated/95 p-0.5 shadow-xs backdrop-blur-xs",
                revealOnInteract,
                hovered && "pointer-events-auto opacity-100",
              )}
            >
              {tools}
            </div>
          </div>
          <div className="relative bg-transparent">
            {mode === "rendered" ? (
              <div ref={viewRef} className="bg-transparent" style={{ height }}>
                {inlineOptions ? <HtmlFrame title={title} html={code} handle={handle} inline={inlineOptions} frameRef={iframeRef} /> : null}
              </div>
            ) : (
              <div className="rc-code overflow-hidden rounded-md bg-oak-deep">
                <HighlightedPre code={code} lang={lang || "html"} className="max-h-80" />
              </div>
            )}
          </div>
        </>
      ) : (
        <button
          type="button"
          aria-expanded={false}
          onClick={() => setDisclosed(true)}
          className="text-start text-ink-soft underline decoration-ink-muted/40 underline-offset-2 hover:text-ink focus-visible:outline-2 focus-visible:outline-sky"
        >
          {t("richOutput.html.renderPreview", { title })}
        </button>
      )}
      {fullscreenMounted ? (
        <InlineHtmlFullscreen
          open={fullscreenOpen}
          onClose={() => setFullscreenOpen(false)}
          title={title}
          html={code}
          handle={handle}
          ready={frameReady}
          mode={mode}
          onModeChange={setMode}
          externalBar={externalBar}
        />
      ) : null}
    </section>
  );
}
