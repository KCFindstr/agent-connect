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
import { Check, Copy, PanelRightOpen, Pin } from "lucide-react";
import type { MouseEvent, ReactElement, RefObject } from "react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { useI18n } from "../../i18n";
import { toDaemonClientError } from "../../services";
import { useGuildStore, useUiStore } from "../../stores";
import { getClient } from "../../stores/guild/support";
import type { GuildMenuEntry } from "../../ui";
import { GuildModal, GuildOverflowMenu, cx, pushToast } from "../../ui";
import { openRichTarget } from "../workbench/openRichTarget";
import type { PreviewMode as HtmlViewMode } from "./documentPreview";
import type { InlineHtmlFrameOptions, InlineHtmlTheme } from "./artifactSandbox";
import { ExternalAssetsBar } from "./ExternalAssetsBar";
import {
  HTML_ARTIFACT_SANDBOX,
  buildSandboxedHtmlSrcDoc,
  createArtifactFrameToken,
  isArtifactEscapeMessage,
  isArtifactHeightMessage,
  sanitizeInlineHtmlTheme,
} from "./artifactSandbox";
import { copyToClipboard } from "./clipboard";
import { HighlightedPre } from "./HighlightedCode";
import { PreviewModeTabs } from "./PreviewModeTabs";
import { fullscreenMenuItem } from "./RichContextMenu";
import { contentKey, useInView } from "./richMedia";
import { useFrameRecovery } from "./useFrameRecovery";
import { useViewResource } from "../../ui/lib/RetainedView";
import { isRefusal, useSessionStableLoad } from "./useSessionStableLoad";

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
  frameRef?: RefObject<HTMLIFrameElement | null>;
  /** Registers the document again when a dropped connection kept the frame from starting. */
  onRenew: () => void;
}

/** The sandboxed frame: protocol URL when registered, strict-CSP `srcDoc` otherwise. */
export function HtmlFrame({ title, html, handle, escapeToken, inline, frameRef, onRenew }: HtmlFrameProps): ReactElement {
  const url = handle?.url ?? "";
  const srcDoc = useMemo(() => (url ? "" : buildSandboxedHtmlSrcDoc(html, escapeToken, inline)), [url, html, escapeToken, inline]);
  const params = inline
    ? new URLSearchParams({ heightToken: inline.heightToken, ...inline.theme }).toString()
    : escapeToken ? `escapeToken=${encodeURIComponent(escapeToken)}` : "";
  const ownRef = useRef<HTMLIFrameElement | null>(null);
  const iframeRef = frameRef ?? ownRef;
  const { src, onLoad } = useFrameRecovery(url && params ? `${url}${url.includes("?") ? "&" : "?"}${params}` : url || null, iframeRef, createArtifactFrameToken, onRenew);
  const frameKey = src
    ? `url:${handle?.previewId ?? src}:${handle?.externalAllowed ? "1" : "0"}`
    : `srcdoc:${inline?.heightToken ?? escapeToken ?? ""}`;
  return (
    <iframe
      key={frameKey}
      ref={iframeRef}
      title={title}
      sandbox={HTML_ARTIFACT_SANDBOX}
      referrerPolicy="no-referrer"
      style={inline ? { colorScheme: inline.theme.colorScheme } : undefined}
      {...(src ? { src } : { srcDoc })}
      onLoad={onLoad}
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
  onRenew: () => void;
  mode: HtmlViewMode;
  onModeChange: (mode: HtmlViewMode) => void;
  externalBar: ReactElement | null;
}

function InlineHtmlFullscreen({ open, onClose, title, html, handle, ready, onRenew, mode, onModeChange, externalBar }: FullscreenProps): ReactElement {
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
    <GuildModal open={open} onClose={onClose} size="full" fixedHeight title={title} actions={<PreviewModeTabs mode={mode} onChange={onModeChange} />}>
      <div className="flex h-[calc(100dvh_-_9rem)] min-h-0 flex-col gap-2">
        {mode === "rendered" ? externalBar : null}
        <div ref={frameHostRef} className="min-h-0 flex-1 overflow-hidden rounded-xl border border-gold/50 bg-white">
          {open && ready && mode === "rendered" ? (
            <HtmlFrame title={title} html={html} handle={handle} escapeToken={escapeToken} onRenew={onRenew} />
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
  const contentGen = useGuildStore((state) => state.contentGen);
  const guildTheme = useUiStore((state) => state.guildTheme);
  const lightingMood = useUiStore((state) => state.lightingMood);
  const [disclosed, setDisclosed] = useState(false);
  const [hovered, setHovered] = useState(false);
  const expanded = autoExpand || disclosed;
  const [mode, setMode] = useState<HtmlViewMode>("rendered");
  const previewScope = `${contentGen}\0${projectId ?? ""}\0${seatId ?? ""}\0${strictOffline ? "1" : "0"}\0${sourceRelPath ?? ""}\0${contentKey(code)}`;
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
  useViewResource(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const docTitle = useMemo(() => extractHtmlTitle(code), [code]);
  const title = docTitle ?? t("richOutput.html.title");

  const previewing = expanded && mode === "rendered";
  const [viewRef, inView] = useInView<HTMLDivElement>({ enabled: previewing && !fullscreenOpen });
  const inlineFrame = previewing && inView && !fullscreenOpen;
  const needsFrame = inlineFrame || (fullscreenOpen && mode === "rendered");
  const useProtocol = protocol && projectId !== undefined;

  // Registered once per frame mount: the daemon drops old registrations, so full screen gets its own. A
  // brief reconnect keeps the frame that is already running.
  const [renewals, setRenewals] = useState(0);
  const renew = useCallback(() => setRenewals((value) => value + 1), []);
  const registration = useSessionStableLoad<InlineHtmlPreviewHandle>(
    needsFrame && useProtocol ? `inline-html\0${previewScope}\0${allowExternal ? "1" : "0"}\0${fullscreenOpen ? "full" : "inline"}\0${renewals}` : null,
    (client) =>
      projectId === undefined
        ? Promise.reject(new Error("missing project"))
        : client.registerInlineHtmlPreview(
            buildInlineHtmlPreviewRequest({ projectId, seatId, html: code, allowExternal, strictOffline, sourceRelPath }),
          ),
    { input: code, keepFailure: isRefusal },
  );
  const handle = registration.state === "ready" ? registration.value : null;

  // Desktop only: the srcDoc fallback and strict-offline standalone previews never offer the remote opt-in.
  const offerExternal =
    !strictOffline && handle !== null && handle.url !== "" && handle.hasExternalUrls && !handle.externalAllowed;
  const externalBar = offerExternal ? (
    <ExternalAssetsBar busy={false} onAllow={() => setAllowExternalState({ scope: previewScope, code })} />
  ) : null;
  const frameReady = !useProtocol || registration.state !== "loading";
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
  const menu: GuildMenuEntry[] = [fullscreenMenuItem(t, openFullscreen)];
  if (canPin) {
    menu.push({ id: "openToSide", label: t("richOutput.html.openToSide"), icon: <PanelRightOpen size={13} className="text-oak" />, disabled: pinBusy, onSelect: () => void openToSide() });
    if (!pinned) {
      menu.push({ id: "pin", label: t("richOutput.html.pinToArtifacts"), icon: <Pin size={13} className="text-oak" />, disabled: pinBusy, onSelect: () => void pin() });
    }
  }
  menu.push(
    { kind: "separator", id: "sep-copy" },
    { id: "copyContents", label: t("richMenu.copyContents"), icon: <Copy size={13} className="text-oak" />, onSelect: () => copyToClipboard(code) },
  );
  // Quiet until the embed is hovered, holds keyboard focus or has its menu open; always shown on touch-only coarse devices.
  const revealOnInteract =
    "pointer-events-none opacity-0 has-[[aria-expanded=true]]:pointer-events-auto has-[[aria-expanded=true]]:opacity-100 transition-opacity duration-150 group-hover/html:pointer-events-auto group-hover/html:opacity-100 group-focus-within/html:pointer-events-auto group-focus-within/html:opacity-100 [@media(hover:none)_and_(pointer:coarse)]:pointer-events-auto [@media(hover:none)_and_(pointer:coarse)]:opacity-100";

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
              <PreviewModeTabs mode={mode} onChange={setMode} />
              <GuildOverflowMenu label={t("richMenu.more")} items={menu} />
            </div>
          </div>
          <div className="relative bg-transparent">
            {mode === "rendered" ? (
              <div ref={viewRef} className="bg-transparent" style={{ height }}>
                {inlineOptions ? <HtmlFrame title={title} html={code} handle={handle} inline={inlineOptions} frameRef={iframeRef} onRenew={renew} /> : null}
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
          onRenew={renew}
          mode={mode}
          onModeChange={setMode}
          externalBar={externalBar}
        />
      ) : null}
    </section>
  );
}
