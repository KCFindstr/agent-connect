/**
 * Desktop / tablet: the wide-open sunlit campus, the minimal edge HUD (Build dock in Build Mode), and the
 * Guild Workbench overlay (Inspector, Project Talk, Whiteboard, artifacts, Activity, and Roster as tabs).
 */
import type { ProjectId, SeatId } from "@acr/shared-types";
import type { ReactElement, RefObject } from "react";
import { useCallback, useEffect, useMemo, useState } from "react";

import type { BuildModeState, CampusCanvasHandle, RendererStatus } from "../campus";
import { CampusCanvas } from "../campus/CampusCanvas";
import { setDesktopCampusStatus } from "../features/build-mode/campusReadiness";
import { GuildHudOverlay } from "../features/hud";
import { SeatContextMenu } from "../features/inspector/SeatContextMenu";
import { ProjectContextMenu } from "../features/project-talk/ProjectContextMenu";
import { useCampusSceneState } from "../features/shared/useCampusScene";
import { GuildWorkbench } from "../features/workbench/GuildWorkbench";
import { isWorkbenchOccluding, isWorkbenchVisible, workbenchRightInsetPx } from "../features/workbench/workbenchChrome";
import { activeWorkbenchSeatId } from "../features/workbench/workbenchSelectors";
import { getActiveFocusScope, isEditableElement, isImeComposing, useFocusScopeStore, useViewport } from "../hooks";
import { translateCurrent } from "../i18n";
import { useCampusPresenceHeartbeat, useCanvasRightInset, useGuildStore, useUiStore } from "../stores";
import { PanelErrorBoundary, pushToast } from "../ui";
import { useCampusCallbacks } from "./useCampusCallbacks";

function isTypingTarget(element: Element | null): boolean {
  if (!element) return false;
  if (isEditableElement(element)) return true;
  if (element.tagName === "INPUT" || element.tagName === "TEXTAREA" || element.tagName === "SELECT") return true;
  return (
    element.closest(
      "input, textarea, select, [contenteditable=''], [contenteditable='true'], [contenteditable='plaintext-only'], .xterm, .xterm-helper-textarea",
    ) !== null
  );
}

function hasOpenModalOrDialog(target?: Element | null, active?: Element | null): boolean {
  const ui = useUiStore.getState();
  if (
    ui.paletteOpen ||
    ui.searchOpen ||
    ui.actionsPodId !== null ||
    ui.statsOpen ||
    ui.settingsOpen ||
    ui.projectShowcaseOpen ||
    ui.whiteboardPodId !== null ||
    ui.projectSetupPreview !== null ||
    ui.seatMoveRequest !== null ||
    ui.projectStorageOpen
  ) {
    return true;
  }
  const stack = useFocusScopeStore.getState().stack;
  if (stack.some((entry) => entry.scope === "modal" || entry.scope === "composer" || entry.scope === "terminal")) {
    return true;
  }
  if (target?.closest("dialog[open]") || active?.closest("dialog[open]")) {
    return true;
  }
  if (typeof document !== "undefined") {
    if (document.querySelector('dialog[open], [role="dialog"][aria-modal="true"], .pcr-scrim[data-state="open"]') !== null) {
      return true;
    }
  }
  return false;
}

export function GuildPlayground({ canvasRef }: { canvasRef: RefObject<CampusCanvasHandle | null> }): ReactElement {
  const { isDesktop } = useViewport();
  const mentionTarget = useGuildStore((state) => state.mentionTarget);
  const inspectorOpen = useUiStore((state) => state.inspectorOpen);
  const selectedSeatId = useUiStore((state) => state.selectedSeatId);
  const selectedChildId = useUiStore((state) => state.selectedChildId);
  const workbenchSeatId = useUiStore((state) => (isWorkbenchVisible(state) ? activeWorkbenchSeatId(state.workbench) : null));
  const workbenchOccludesCampus = useUiStore((state) => isWorkbenchOccluding(state));
  // Outings only run while someone can see the room.
  useCampusPresenceHeartbeat(!workbenchOccludesCampus);
  const guildTheme = useUiStore((state) => state.guildTheme);
  const lightingMood = useUiStore((state) => state.lightingMood);
  const reduceMotionOverride = useUiStore((state) => state.reduceMotionOverride);
  const graphicsQuality = useUiStore((state) => state.graphicsQuality);
  const hoverTipDelayMs = useUiStore((state) => state.hoverTipDelayMs);
  const devWalkOnDrop = useUiStore((state) => state.devWalkOnDrop);
  const buildModeEnabled = useUiStore((state) => state.buildModeEnabled);
  const buildDraft = useUiStore((state) => state.buildDraft);
  const zenMode = useUiStore((state) => state.zenMode);
  const baseRightInset = useCanvasRightInset(isDesktop);
  const rightInset = zenMode ? 0 : baseRightInset;
  const [campusStatus, setCampusStatus] = useState<RendererStatus>("booting");
  const baseCallbacks = useCampusCallbacks();
  useEffect(() => {
    setDesktopCampusStatus(campusStatus);
  }, [campusStatus]);
  useEffect(() => () => setDesktopCampusStatus("booting"), []);

  // While the campus shell is mounted, seat / Project Talk / Whiteboard openers land in workbench tabs.
  useEffect(() => {
    useUiStore.getState().setWorkbenchHosted(true);
    return () => {
      const ui = useUiStore.getState();
      ui.closeSeatContextMenu();
      ui.closeProjectContextMenu();
      ui.setWorkbenchHosted(false);
    };
  }, []);

  const handleFocusCampusSeat = useCallback(
    (seatId: SeatId) => {
      const ui = useUiStore.getState();
      if (ui.workbench.mode === "fullscreen") {
        ui.setWorkbenchMode("docked");
      }
      canvasRef.current?.focusSeat(seatId, workbenchRightInsetPx(useUiStore.getState(), window.innerWidth));
    },
    [canvasRef],
  );

  const handleFocusActivitySeat = useCallback(
    (seatId: SeatId) => {
      const liveSnapshot = useGuildStore.getState().snapshot;
      if (!liveSnapshot?.seats.some((seat) => seat.seatId === seatId)) {
        pushToast({
          tone: "warning",
          title: translateCurrent("activity.title"),
          message: translateCurrent("activity.toast.seatInactive"),
        });
        return;
      }
      useUiStore.getState().openInspector(seatId);
      canvasRef.current?.focusSeat(seatId, workbenchRightInsetPx(useUiStore.getState(), window.innerWidth));
    },
    [canvasRef],
  );

  const handleFocusActivityProject = useCallback(
    (projectId: ProjectId) => {
      const liveSnapshot = useGuildStore.getState().snapshot;
      if (!liveSnapshot?.projects.some((pod) => pod.id === projectId)) {
        pushToast({
          tone: "warning",
          title: translateCurrent("activity.title"),
          message: translateCurrent("activity.toast.projectInactive"),
        });
        return;
      }
      useUiStore.getState().openProjectTalk(projectId);
      const seat = liveSnapshot.seats.find((s) => s.projectId === projectId);
      if (seat) {
        canvasRef.current?.focusSeat(seat.seatId, workbenchRightInsetPx(useUiStore.getState(), window.innerWidth));
      }
    },
    [canvasRef],
  );

  // Global Zen / Cinema HUD hotkeys: `H` toggles Zen Mode; `Escape` exits Zen Mode cleanly when active.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || isImeComposing(event)) return;
      if (event.repeat || event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target instanceof Element ? event.target : null;
      const active = typeof document !== "undefined" ? document.activeElement : null;

      if (event.key === "Escape") {
        if (event.shiftKey) return;
        if (!useUiStore.getState().zenMode) return;
        if (isTypingTarget(target) || isTypingTarget(active)) return;
        if (getActiveFocusScope() !== "canvas" || hasOpenModalOrDialog(target, active)) return;
        event.preventDefault();
        useUiStore.getState().setZenMode(false);
        return;
      }

      if (event.key !== "h" && event.key !== "H") return;
      if (isTypingTarget(target) || isTypingTarget(active)) return;
      if (hasOpenModalOrDialog(target, active)) return;

      event.preventDefault();
      useUiStore.getState().toggleZenMode();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const callbacks = useMemo(
    () => ({
      ...baseCallbacks,
      onRendererStatusChange: (next: RendererStatus) => {
        setDesktopCampusStatus(next);
        setCampusStatus(next);
        baseCallbacks.onRendererStatusChange?.(next);
      },
    }),
    [baseCallbacks],
  );
  const campusReady = campusStatus === "ready";
  // The focused workbench tab's seat is the selection; the legacy Inspector flag only matters outside the host.
  const sceneSeatId = workbenchSeatId ?? (inspectorOpen && !zenMode ? selectedSeatId : null);
  const sceneChildId = workbenchSeatId !== null ? (selectedSeatId === workbenchSeatId ? selectedChildId : null) : inspectorOpen && !zenMode ? selectedChildId : null;
  const sceneState = useCampusSceneState(sceneSeatId, sceneChildId);
  const buildMode = useMemo<BuildModeState>(() => ({ enabled: buildModeEnabled, draft: buildDraft }), [buildModeEnabled, buildDraft]);

  return (
    // Not `fixed`: Safari 26 colors the strip above the page from a full-screen fixed box and then keeps that
    // color, so the light sign-in screen stayed there over a darker campus. Without one it uses the body's color.
    <main className="absolute inset-0 isolate overflow-clip">
      {/* CampusCanvas owns `position: relative`; the wrapper supplies the full-bleed box. */}
      <div className="absolute inset-0">
        <PanelErrorBoundary name="campus_canvas">
          <CampusCanvas
            ref={canvasRef}
            className="size-full"
            sceneState={sceneState}
            guildTheme={guildTheme}
            lightingMood={lightingMood}
            reduceMotion={reduceMotionOverride ?? undefined}
            graphicsQuality={graphicsQuality}
            buildMode={buildMode}
            mentionTarget={mentionTarget}
            rightInsetPx={rightInset}
            occluded={workbenchOccludesCampus}
            hoverTipDelayMs={hoverTipDelayMs}
            walkOnDrop={import.meta.env.DEV && devWalkOnDrop}
            callbacks={callbacks}
          />
        </PanelErrorBoundary>
      </div>
      <GuildHudOverlay
        canvasRef={canvasRef}
        campusReady={campusReady}
      />
      {zenMode ? null : (
        <PanelErrorBoundary name="workbench">
          <GuildWorkbench
            onFocusSeat={handleFocusActivitySeat}
            onFocusCampusSeat={handleFocusCampusSeat}
            onFocusProject={handleFocusActivityProject}
          />
        </PanelErrorBoundary>
      )}
      <SeatContextMenu />
      <ProjectContextMenu />
    </main>
  );
}
