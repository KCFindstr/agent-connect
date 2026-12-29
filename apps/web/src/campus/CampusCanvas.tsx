/**
 * Thin React bridge for the 3D campus: mounts `CampusEngine` (Three.js) into a div, forwards props as
 * imperative calls, exposes `CampusCanvasHandle`, and hosts the DOM overlay.
 * No Three.js object ever enters React state.
 */
import type { ObjectId, SeatId } from "@acr/shared-types";
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type Ref,
} from "react";

import { registerDesktopCampusLayoutProvider } from "../features/build-mode/campusReadiness";
import { useReducedMotion } from "../hooks";
import { useI18n } from "../i18n";
import { useChatUnreadStore } from "../stores/chatUnreadStore";
import { useCoinStore } from "../stores/coinStore";
import { useUiStore } from "../stores/uiStore";
import { DEFAULT_GRAPHICS_QUALITY, DEFAULT_GUILD_THEME, cx, pushToast, seatVisualFamily, useLatestRef, type GraphicsQuality } from "../ui";
import { ArcadeViewModal } from "./arcade/ArcadeViewModal";
import type { CampusEngine } from "./CampusEngine";
import { CoinCollectFx, type CoinCollectMoment } from "./coins/CoinCollectFx";
import type { MintCardSeat } from "./coins/mintCard";
import { TREAT_MOMENT_MAX_AGE_MS } from "./coins/treatChoreography";
import { DomOverlayBridge, type DomOverlayActions } from "./DomOverlayBridge";
import { DEFAULT_HOVER_TIP_DELAY_MS } from "./hoverTiming";
import type {
  BuildModeState,
  CameraBookmark,
  CampusActionCallbacks,
  CampusEngineCommand,
  CampusSceneState,
  ExternalDragPayload,
  GuildTheme,
  LightingMood,
  MentionSpotlightTarget,
  MinimapState,
  PaperAirplaneFlight,
  RendererStatus,
} from "./types";

export interface CampusCanvasHandle {
  focusSeat: (seatId: SeatId, rightInsetPx?: number) => boolean;
  focusWorldPoint: (wx: number, wy: number, rightInsetPx?: number) => void;
  zoomBy: (steps: number) => void;
  resetCamera: () => void;
  launchPaperAirplane: (fromSeatId: SeatId, toSeatId: SeatId) => PaperAirplaneFlight | null;
  restoreSeatHome: (seatId: SeatId) => void;
  saveBookmark: (id: string, label?: string | null) => CameraBookmark | null;
  goToBookmark: (id: string) => boolean;
  getMinimapState: () => MinimapState | null;
  /** Event-driven minimap updates (camera / scene / character moves); returns an unsubscribe. */
  subscribeMinimap: (listener: () => void) => () => void;
  /** Pointer-driven drag from the CrossPet dock (call from the dock item's `pointerdown`). */
  startExternalDrag: (
    payload: ExternalDragPayload,
    clientX: number,
    clientY: number,
    pointerId?: number,
    onEnd?: () => void,
  ) => void;
  dispatch: (command: CampusEngineCommand) => void;
}

export interface CampusCanvasProps {
  sceneState: CampusSceneState;
  guildTheme?: GuildTheme;
  lightingMood: LightingMood;
  /** Overrides the OS / `<html data-reduce-motion>` preference when provided. */
  reduceMotion?: boolean;
  graphicsQuality?: GraphicsQuality;
  buildMode?: BuildModeState;
  mentionTarget?: MentionSpotlightTarget | null;
  /** Width of the open Inspector drawer covering the canvas (auto-pan & arrow clamp). */
  rightInsetPx?: number;
  /** True while an opaque full-screen surface (the Full-Screen Workbench) covers the canvas: rendering sleeps at 0 FPS. */
  occluded?: boolean;
  /** Mouse hover delay (ms) before opening Character & Project Carpet stats cards. */
  hoverTipDelayMs?: number;
  /** Dev builds only: play a walk animation from the prior position to the drop target (always false in production). */
  walkOnDrop?: boolean;
  callbacks?: CampusActionCallbacks;
  className?: string;
  ref?: Ref<CampusCanvasHandle>;
}

const BUILD_OFF: BuildModeState = { enabled: false, draft: null };

export function CampusCanvas({
  sceneState,
  guildTheme = DEFAULT_GUILD_THEME,
  lightingMood,
  reduceMotion,
  graphicsQuality = DEFAULT_GRAPHICS_QUALITY,
  buildMode = BUILD_OFF,
  mentionTarget = null,
  rightInsetPx = 0,
  occluded = false,
  hoverTipDelayMs = DEFAULT_HOVER_TIP_DELAY_MS,
  walkOnDrop = false,
  callbacks,
  className,
  ref,
}: CampusCanvasProps): ReactElement {
  const { t } = useI18n();
  const idleWanderingEnabled = useUiStore((state) => state.idleWanderingEnabled);
  const showSpeechBubbles = useUiStore((state) => state.showSpeechBubbles);
  const showNameplates = useUiStore((state) => state.showNameplates);
  const unreadBySeat = useChatUnreadStore((state) => state.unreadBySeat);
  const systemReduceMotion = useReducedMotion();
  const effectiveReduceMotion = reduceMotion ?? systemReduceMotion;
  const hostRef = useRef<HTMLDivElement>(null);
  const [engine, setEngine] = useState<CampusEngine | null>(null);
  const [status, setStatus] = useState<RendererStatus>("booting");
  const characterDropEnabled = Boolean(callbacks?.onCharacterDrop);
  const callbacksRef = useLatestRef(callbacks);
  const [arcadeViewId, setArcadeViewId] = useState<ObjectId | null>(null);
  const [collectMoment, setCollectMoment] = useState<CoinCollectMoment | null>(null);
  const engineRef = useLatestRef(engine);
  const buildModeRef = useLatestRef(buildMode.enabled);
  const seats = sceneState.snapshot?.seats;
  const seatsRef = useLatestRef(seats);
  const nameOf = useCallback(
    (seatId: string): string | null => seatsRef.current?.find((seat) => seat.seatId === seatId)?.displayName ?? null,
    [seatsRef],
  );
  /** Name and portrait family for the collect note; `null` for a seat the room no longer has. */
  const seatOf = useCallback((seatId: string): MintCardSeat | null => {
    const seat = seatsRef.current?.find((candidate) => candidate.seatId === seatId);
    return seat ? { seatId: seat.seatId, displayName: seat.displayName, family: seatVisualFamily(seat) } : null;
  }, [seatsRef]);
  /** Collect the Mint tray; the flight and note follow the store's `lastCollect`. */
  const collectMint = useCallback(() => {
    if (buildModeRef.current) return;
    engineRef.current?.setMintBubbleHover(false);
    useCoinStore
      .getState()
      .collect()
      .catch((error: unknown) => {
        console.warn("[campus] collecting the Coin Mint failed", error);
        pushToast({ tone: "danger", title: t("campus.coins.collectFailed"), replaceKey: "coin-collect", durationMs: 3200 });
      });
  }, [buildModeRef, engineRef, t]);
  const collectRef = useLatestRef(collectMint);
  const initialRef = useLatestRef({
    guildTheme,
    lightingMood,
    reduceMotion: effectiveReduceMotion,
    graphicsQuality,
    idleWanderingEnabled,
    showSpeechBubbles,
    showNameplates,
    hoverTipDelayMs,
    walkOnDrop,
    characterDropEnabled,
  });

  /** Stable proxy so the engine always reaches the latest parent callbacks. */
  const proxy = useMemo<CampusActionCallbacks>(
    () => ({
      onSelectSeat: (seatId) => callbacksRef.current?.onSelectSeat?.(seatId),
      onSeatContextMenu: (seatId, x, y) => callbacksRef.current?.onSeatContextMenu?.(seatId, x, y),
      onSelectObject: (objectId) => callbacksRef.current?.onSelectObject?.(objectId),
      onSelectSubagent: (parentSeatId, childId) => callbacksRef.current?.onSelectSubagent?.(parentSeatId, childId),
      onOpenApprovals: (seatId) => callbacksRef.current?.onOpenApprovals?.(seatId),
      onInspectStation: (objectId) => callbacksRef.current?.onInspectStation?.(objectId),
      onOpenProjectTalk: (projectId) => callbacksRef.current?.onOpenProjectTalk?.(projectId),
      onProjectContextMenu: (projectId, x, y) => callbacksRef.current?.onProjectContextMenu?.(projectId, x, y),
      onOpenProjectShowcase: (projectId) => callbacksRef.current?.onOpenProjectShowcase?.(projectId),
      onCharacterDrop: (drop) => callbacksRef.current?.onCharacterDrop?.(drop),
      onBuildPreviewChange: (preview) => callbacksRef.current?.onBuildPreviewChange?.(preview),
      onBuildPlace: (preview) => callbacksRef.current?.onBuildPlace?.(preview),
      onBuildWall: (side, slot, style) => callbacksRef.current?.onBuildWall?.(side, slot, style),
      onBuildPickUp: (objectId, grabOffset) => callbacksRef.current?.onBuildPickUp?.(objectId, grabOffset),
      onBuildRotate: () => callbacksRef.current?.onBuildRotate?.(),
      onBuildCancel: () => callbacksRef.current?.onBuildCancel?.(),
      onHoverChange: (hit) => callbacksRef.current?.onHoverChange?.(hit),
      onCameraChange: (view) => callbacksRef.current?.onCameraChange?.(view),
      onCollectMint: () => collectRef.current(),
      onOpenArcade: (objectId) => setArcadeViewId(objectId),
    }),
    [callbacksRef, collectRef],
  );

  // Mount / unmount (StrictMode-safe: per-mount `disposed` guards all async status writes & mount rejections).
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return undefined;
    let disposed = false;
    const reportStatus = (next: RendererStatus): void => {
      if (disposed) return;
      setStatus(next);
      callbacksRef.current?.onRendererStatusChange?.(next);
    };
    let instance: CampusEngine | null = null;
    let unregisterLayoutProvider: (() => void) | null = null;
    reportStatus("booting");
    void import("./CampusEngine").then(({ CampusEngine }) => {
      if (disposed) return;
      const mounted = new CampusEngine({
        callbacks: { ...proxy, onRendererStatusChange: reportStatus },
        guildTheme: initialRef.current.guildTheme,
        lightingMood: initialRef.current.lightingMood,
        reduceMotion: initialRef.current.reduceMotion,
        graphicsQuality: initialRef.current.graphicsQuality,
        idleWanderingEnabled: initialRef.current.idleWanderingEnabled,
        showSpeechBubbles: initialRef.current.showSpeechBubbles,
        showNameplates: initialRef.current.showNameplates,
        hoverTipDelayMs: initialRef.current.hoverTipDelayMs,
        walkOnDrop: initialRef.current.walkOnDrop,
        characterDropEnabled: initialRef.current.characterDropEnabled,
      });
      instance = mounted;
      setEngine(mounted);
      if (callbacksRef.current?.onBuildPlace) {
        unregisterLayoutProvider = registerDesktopCampusLayoutProvider(() => mounted.getLayoutContext());
      }
      return mounted.mount(host);
    }).catch((error: unknown) => {
      if (disposed) return;
      console.error("[campus] failed to start the Guildhouse canvas", error);
      reportStatus("failed");
    });
    return () => {
      disposed = true;
      unregisterLayoutProvider?.();
      instance?.destroy();
      setEngine((current) => (current === instance ? null : current));
    };
  }, [proxy, initialRef, callbacksRef]);

  useEffect(() => engine?.setSceneState(sceneState), [engine, sceneState]);
  useEffect(() => engine?.setGuildTheme(guildTheme), [engine, guildTheme]);
  useEffect(() => engine?.setLightingMood(lightingMood), [engine, lightingMood]);
  useEffect(() => engine?.setReduceMotion(effectiveReduceMotion), [engine, effectiveReduceMotion]);
  useEffect(() => engine?.setGraphicsQuality(graphicsQuality), [engine, graphicsQuality]);
  useEffect(() => {
    engine?.setCampusPreferences(idleWanderingEnabled, showSpeechBubbles, showNameplates);
  }, [engine, idleWanderingEnabled, showSpeechBubbles, showNameplates]);
  useEffect(() => engine?.setUnreadBySeat(unreadBySeat), [engine, unreadBySeat]);
  useEffect(() => engine?.setBuildMode(buildMode), [engine, buildMode]);
  useEffect(() => engine?.setMentionTarget(mentionTarget), [engine, mentionTarget]);
  useEffect(() => engine?.setRightInset(rightInsetPx), [engine, rightInsetPx]);
  useEffect(() => engine?.setOccluded(occluded), [engine, occluded]);
  useEffect(() => engine?.setHoverTipDelayMs(hoverTipDelayMs), [engine, hoverTipDelayMs]);
  useEffect(() => engine?.setWalkOnDrop(walkOnDrop), [engine, walkOnDrop]);
  useEffect(() => engine?.setCharacterDropEnabled(characterDropEnabled), [engine, characterDropEnabled]);

  // Guild coin economy: the Mint, outings and treats (store → engine, no React render per frame).
  useEffect(() => {
    if (!engine) return undefined;
    let lastTreatAt = useCoinStore.getState().lastTreat?.at ?? 0;
    let lastCollectAt = useCoinStore.getState().lastCollect?.at ?? 0;
    let momentId = 0;
    const push = (): void => {
      const store = useCoinStore.getState();
      engine.setCoinState(store.state?.mint ?? null, store.state?.outings ?? [], store.clockSkewMs, store.cancelledOutingIds);
    };
    push();
    const unsubscribe = useCoinStore.subscribe((store, previous) => {
      if (store.state !== previous.state || store.clockSkewMs !== previous.clockSkewMs) push();
      const treat = store.lastTreat;
      if (treat && treat.at !== lastTreatAt) {
        lastTreatAt = treat.at;
        if (Date.now() - treat.at < TREAT_MOMENT_MAX_AGE_MS) engine.playTreat(treat.treat);
      }
      const collect = store.lastCollect;
      if (collect && collect.at !== lastCollectAt) {
        lastCollectAt = collect.at;
        const from = engine.mintClientPoint();
        if (from) {
          momentId += 1;
          setCollectMoment({ id: momentId, from, collected: collect.collected, shares: collect.shares });
        }
      }
    });
    return unsubscribe;
  }, [engine]);

  useImperativeHandle(
    ref,
    (): CampusCanvasHandle => ({
      focusSeat: (seatId, inset) => engine?.focusSeat(seatId, inset) ?? false,
      focusWorldPoint: (wx, wy, inset) => engine?.focusWorldPoint(wx, wy, inset),
      zoomBy: (steps) => engine?.zoomBy(steps),
      resetCamera: () => engine?.resetCamera(),
      launchPaperAirplane: (from, to) => engine?.launchPaperAirplane(from, to) ?? null,
      restoreSeatHome: (seatId) => engine?.restoreSeatHome(seatId),
      saveBookmark: (id, label) => engine?.saveBookmark(id, label ?? null) ?? null,
      goToBookmark: (id) => engine?.goToBookmark(id) ?? false,
      getMinimapState: () => engine?.getMinimapState() ?? null,
      subscribeMinimap: (listener) => engine?.subscribeMinimap(listener) ?? (() => undefined),
      startExternalDrag: (payload, x, y, pointerId, onEnd) => {
        if (engine) engine.startExternalDrag(payload, x, y, pointerId, onEnd);
        else onEnd?.();
      },
      dispatch: (command) => engine?.dispatch(command),
    }),
    [engine],
  );

  const overlayActions = useMemo<DomOverlayActions>(
    () => ({
      onSelectSeat: (seatId) => {
        engine?.clearHoverState();
        callbacksRef.current?.onSelectSeat?.(seatId);
      },
      onSeatContextMenu: (seatId, x, y) => {
        engine?.clearHoverState();
        callbacksRef.current?.onSeatContextMenu?.(seatId, x, y);
      },
      onOpenApprovals: (seatId) => {
        engine?.clearHoverState();
        callbacksRef.current?.onOpenApprovals?.(seatId);
      },
      onSelectSubagent: (parentSeatId, childId) => {
        engine?.clearHoverState();
        callbacksRef.current?.onSelectSubagent?.(parentSeatId, childId);
      },
      onFocusSeat: (seatId) => {
        engine?.focusSeat(seatId);
      },
      onOpenProjectShowcase: (projectId, clientX, clientY) => {
        if (engine) {
          engine.activateProjectTag(projectId, clientX, clientY);
          return;
        }
        callbacksRef.current?.onOpenProjectTalk?.(projectId);
      },
      onOpenProjectSettings: (projectId) => {
        engine?.clearHoverState();
        callbacksRef.current?.onOpenProjectShowcase?.(projectId);
      },
      onProjectContextMenu: (projectId, x, y) => {
        engine?.clearHoverState();
        callbacksRef.current?.onProjectContextMenu?.(projectId, x, y);
      },
      onHoverProjectTag: (projectId) => engine?.setProjectTagHover(projectId),
      onMeasureProjectTag: (projectId, width, height) => engine?.setProjectTagSize(projectId, width, height),
      onHoverNameplate: (seatId) => engine?.setNameplateHover(seatId),
      onFocusNameplate: (seatId) => engine?.setNameplateFocus(seatId),
      onPointerDownNameplate: () => engine?.clearHoverState(),
      onMeasureNameplate: (seatId, width, height) => engine?.setHoveredNameplateSize(seatId, width, height),
      onBuildTurn: (objectId, quarterTurns) => engine?.turnFromBuildActions(objectId, quarterTurns) ?? false,
      onBuildMove: (objectId, clientX, clientY) => {
        const grabOffset = engine?.pickUpGrabOffset(objectId, clientX, clientY);
        engine?.dismissBuildActions();
        callbacksRef.current?.onBuildPickUp?.(objectId, grabOffset);
      },
      onBuildRemove: (objectId) => {
        engine?.dismissBuildActions();
        callbacksRef.current?.onBuildRemove?.(objectId);
      },
      onHoverBuildActions: (hovered) => engine?.setBuildActionsHover(hovered),
      onCollectMint: () => collectMint(),
      onHoverMintBubble: (hovered) => engine?.setMintBubbleHover(hovered),
      onOpenArcade: (objectId) => {
        engine?.clearHoverState();
        setArcadeViewId(objectId);
      },
      onArcadeScreenRef: (objectId, handle) => engine?.registerArcadeScreen(objectId, handle),
    }),
    [callbacksRef, engine, collectMint],
  );

  return (
    <div data-touch-hover="" data-touch-menu={callbacks?.onSeatContextMenu ? "" : undefined} className={cx("relative isolate overflow-hidden bg-[var(--pcr-backdrop-base)]", className)}>
      <div aria-hidden="true" className="pcr-sunlit pointer-events-none absolute inset-0" />
      <div
        ref={hostRef}
        role="application"
        aria-label={t("campus.canvasLabel")}
        tabIndex={status === "ready" ? 0 : -1}
        className="absolute inset-0 outline-none focus-visible:ring-[3px] focus-visible:ring-inset focus-visible:ring-sky"
      />
      {engine ? <DomOverlayBridge channel={engine.overlay} disabled={status !== "ready"} buildMode={buildMode.enabled} rightInsetPx={rightInsetPx} {...overlayActions} /> : null}
      {status !== "ready" ? <CampusStatusVeil status={status} /> : null}
      {collectMoment ? (
        <CoinCollectFx
          key={collectMoment.id}
          moment={collectMoment}
          reduceMotion={effectiveReduceMotion}
          seatOf={seatOf}
          campusRef={hostRef}
          rightInsetPx={rightInsetPx}
        />
      ) : null}
      <ArcadeViewModal
        objectId={arcadeViewId}
        onClose={() => setArcadeViewId(null)}
        guildTheme={guildTheme}
        graphicsQuality={graphicsQuality}
        reduceMotion={effectiveReduceMotion}
        nameOf={nameOf}
      />
    </div>
  );
}

function CampusStatusVeil({ status }: { status: RendererStatus }): ReactElement {
  const { t } = useI18n();
  const message =
    status === "failed"
      ? t("campus.renderer.failed")
      : status === "context_lost" || status === "restoring"
        ? t("campus.renderer.contextLost")
        : t("campus.loading");
  return (
    <div className="pointer-events-auto absolute inset-0 z-[60] grid place-items-center">
      <div
        role="status"
        className="flex items-center gap-2.5 rounded-pill border-2 border-gold bg-parchment-elevated px-4 py-2 font-display text-[13px] font-extrabold text-ink shadow-lg"
      >
        {status === "failed" ? null : (
          <span
            aria-hidden="true"
            className="pcr-spin pcr-motion-essential size-4 rounded-full border-2 border-gold-hi border-t-gold-deep"
          />
        )}
        {message}
      </div>
    </div>
  );
}
