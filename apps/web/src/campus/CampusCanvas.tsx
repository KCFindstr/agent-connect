/**
 * Thin React bridge for the campus: mounts `CampusEngine` into a div, forwards props as imperative
 * calls, exposes `CampusCanvasHandle`, hosts the DOM overlay and handles HTML5 dock drops.
 * No Pixi object ever enters React state.
 */
import type { SeatId } from "@acr/shared-types";
import {
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type ReactElement,
  type Ref,
} from "react";

import { useReducedMotion } from "../hooks";
import { useI18n } from "../i18n";
import { cx, useLatestRef } from "../ui";
import { CampusEngine } from "./CampusEngine";
import { DomOverlayBridge, type DomOverlayActions } from "./DomOverlayBridge";
import { CROSSPET_DRAG_MIME, parseExternalDragPayload } from "./dragPayload";
import { DEFAULT_HOVER_TIP_DELAY_MS } from "./hoverTiming";
import type {
  BuildModeState,
  CameraBookmark,
  CampusActionCallbacks,
  CampusEngineCommand,
  CampusSceneState,
  ExternalDragPayload,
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
  triggerCelebration: (seatId: SeatId) => void;
  saveBookmark: (id: string, label?: string | null) => CameraBookmark | null;
  goToBookmark: (id: string) => boolean;
  getMinimapState: () => MinimapState | null;
  /** Event-driven minimap updates (camera / scene / character moves); returns an unsubscribe. */
  subscribeMinimap: (listener: () => void) => () => void;
  /** Pointer-driven drag from the CrossPet dock (call from the dock item's `pointerdown`). */
  startExternalDrag: (payload: ExternalDragPayload, clientX: number, clientY: number) => void;
  dispatch: (command: CampusEngineCommand) => void;
}

export interface CampusCanvasProps {
  sceneState: CampusSceneState;
  lightingMood: LightingMood;
  /** Overrides the OS / `<html data-reduce-motion>` preference when provided. */
  reduceMotion?: boolean;
  buildMode?: BuildModeState;
  mentionTarget?: MentionSpotlightTarget | null;
  /** Width of the open Inspector drawer covering the canvas (auto-pan & arrow clamp). */
  rightInsetPx?: number;
  /** Mouse hover delay (ms) before opening Character & Project Carpet stats cards. */
  hoverTipDelayMs?: number;
  callbacks?: CampusActionCallbacks;
  className?: string;
  ref?: Ref<CampusCanvasHandle>;
}

const BUILD_OFF: BuildModeState = { enabled: false, draft: null };

export function CampusCanvas({
  sceneState,
  lightingMood,
  reduceMotion,
  buildMode = BUILD_OFF,
  mentionTarget = null,
  rightInsetPx = 0,
  hoverTipDelayMs = DEFAULT_HOVER_TIP_DELAY_MS,
  callbacks,
  className,
  ref,
}: CampusCanvasProps): ReactElement {
  const { t } = useI18n();
  const systemReduceMotion = useReducedMotion();
  const effectiveReduceMotion = reduceMotion ?? systemReduceMotion;
  const hostRef = useRef<HTMLDivElement>(null);
  const [engine, setEngine] = useState<CampusEngine | null>(null);
  const [status, setStatus] = useState<RendererStatus>("booting");
  const callbacksRef = useLatestRef(callbacks);
  const initialRef = useLatestRef({ lightingMood, reduceMotion: effectiveReduceMotion, hoverTipDelayMs });

  /** Stable proxy so the engine always reaches the latest parent callbacks. */
  const proxy = useMemo<CampusActionCallbacks>(
    () => ({
      onSelectSeat: (seatId) => callbacksRef.current?.onSelectSeat?.(seatId),
      onSelectObject: (objectId) => callbacksRef.current?.onSelectObject?.(objectId),
      onSelectSubagent: (parentSeatId, childId) => callbacksRef.current?.onSelectSubagent?.(parentSeatId, childId),
      onOpenApprovals: (seatId) => callbacksRef.current?.onOpenApprovals?.(seatId),
      onInspectStation: (objectId) => callbacksRef.current?.onInspectStation?.(objectId),
      onOpenProjectTalk: (projectId) => callbacksRef.current?.onOpenProjectTalk?.(projectId),
      onOpenProjectShowcase: (projectId) => callbacksRef.current?.onOpenProjectShowcase?.(projectId),
      onCharacterDrop: (drop) => callbacksRef.current?.onCharacterDrop?.(drop),
      onBuildPreviewChange: (preview) => callbacksRef.current?.onBuildPreviewChange?.(preview),
      onBuildPlace: (preview) => callbacksRef.current?.onBuildPlace?.(preview),
      onBuildPickUp: (objectId) => callbacksRef.current?.onBuildPickUp?.(objectId),
      onBuildRotate: () => callbacksRef.current?.onBuildRotate?.(),
      onBuildCancel: () => callbacksRef.current?.onBuildCancel?.(),
      onHoverChange: (hit) => callbacksRef.current?.onHoverChange?.(hit),
      onCameraChange: (view) => callbacksRef.current?.onCameraChange?.(view),
      onAssetsReady: (report) => callbacksRef.current?.onAssetsReady?.(report),
      onRendererStatusChange: (next) => {
        setStatus(next);
        callbacksRef.current?.onRendererStatusChange?.(next);
      },
    }),
    [callbacksRef],
  );

  // Mount / unmount (StrictMode-safe: the engine tolerates destroy() during async boot).
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return undefined;
    const instance = new CampusEngine({
      callbacks: proxy,
      lightingMood: initialRef.current.lightingMood,
      reduceMotion: initialRef.current.reduceMotion,
      hoverTipDelayMs: initialRef.current.hoverTipDelayMs,
    });
    setEngine(instance);
    instance.mount(host).catch((error: unknown) => {
      console.error("[campus] failed to start the Guildhouse canvas", error);
      setStatus("failed");
    });
    return () => {
      instance.destroy();
      setEngine((current) => (current === instance ? null : current));
    };
  }, [proxy, initialRef]);

  useEffect(() => engine?.setSceneState(sceneState), [engine, sceneState]);
  useEffect(() => engine?.setLightingMood(lightingMood), [engine, lightingMood]);
  useEffect(() => engine?.setReduceMotion(effectiveReduceMotion), [engine, effectiveReduceMotion]);
  useEffect(() => engine?.setBuildMode(buildMode), [engine, buildMode]);
  useEffect(() => engine?.setMentionTarget(mentionTarget), [engine, mentionTarget]);
  useEffect(() => engine?.setRightInset(rightInsetPx), [engine, rightInsetPx]);
  useEffect(() => engine?.setHoverTipDelayMs(hoverTipDelayMs), [engine, hoverTipDelayMs]);

  useImperativeHandle(
    ref,
    (): CampusCanvasHandle => ({
      focusSeat: (seatId, inset) => engine?.focusSeat(seatId, inset) ?? false,
      focusWorldPoint: (wx, wy, inset) => engine?.focusWorldPoint(wx, wy, inset),
      zoomBy: (steps) => engine?.zoomBy(steps),
      resetCamera: () => engine?.resetCamera(),
      launchPaperAirplane: (from, to) => engine?.launchPaperAirplane(from, to) ?? null,
      triggerCelebration: (seatId) => engine?.triggerCelebration(seatId),
      saveBookmark: (id, label) => engine?.saveBookmark(id, label ?? null) ?? null,
      goToBookmark: (id) => engine?.goToBookmark(id) ?? false,
      getMinimapState: () => engine?.getMinimapState() ?? null,
      subscribeMinimap: (listener) => engine?.subscribeMinimap(listener) ?? (() => undefined),
      startExternalDrag: (payload, x, y) => engine?.startExternalDrag(payload, x, y),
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
        callbacksRef.current?.onOpenProjectShowcase?.(projectId);
      },
      onHoverProjectTag: (projectId) => engine?.setProjectTagHover(projectId),
      onMeasureProjectTag: (projectId, width, height) => engine?.setProjectTagSize(projectId, width, height),
      onHoverNameplate: (seatId) => engine?.setNameplateHover(seatId),
      onFocusNameplate: (seatId) => engine?.setNameplateFocus(seatId),
      onPointerDownNameplate: () => engine?.clearHoverState(),
      onMeasureNameplate: (seatId, width, height) => engine?.setHoveredNameplateSize(seatId, width, height),
    }),
    [callbacksRef, engine],
  );

  const acceptsDrop = (event: DragEvent<HTMLDivElement>): boolean =>
    Array.from(event.dataTransfer.types).includes(CROSSPET_DRAG_MIME);

  return (
    <div className={cx("relative isolate overflow-hidden bg-[var(--pcr-backdrop-base)]", className)}>
      <div aria-hidden="true" className="pcr-sunlit pointer-events-none absolute inset-0" />
      <div
        ref={hostRef}
        role="application"
        aria-label={t("campus.canvasLabel")}
        tabIndex={0}
        className="absolute inset-0 outline-none focus-visible:ring-[3px] focus-visible:ring-inset focus-visible:ring-sky"
        onDragOver={(event) => {
          if (!acceptsDrop(event)) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = "move";
          engine?.previewExternalDrop(event.clientX, event.clientY);
        }}
        onDragLeave={() => engine?.clearExternalDropPreview()}
        onDrop={(event) => {
          if (!acceptsDrop(event)) return;
          const payload = parseExternalDragPayload(event.dataTransfer.getData(CROSSPET_DRAG_MIME));
          if (!payload) return;
          event.preventDefault();
          engine?.dropExternalPayload(payload, event.clientX, event.clientY);
        }}
      />
      {engine ? <DomOverlayBridge channel={engine.overlay} {...overlayActions} /> : null}
      {status !== "ready" ? <CampusStatusVeil status={status} /> : null}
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
    <div className="pointer-events-none absolute inset-0 z-[60] grid place-items-center">
      <div
        role="status"
        className="flex items-center gap-2.5 rounded-full border-2 border-gold bg-parchment-elevated px-4 py-2 font-display text-[13px] font-extrabold text-ink shadow-lg"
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
