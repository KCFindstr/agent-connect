/**
 * Desktop / tablet: the wide-open sunlit campus, the minimal edge HUD (Build dock in Build Mode), and the
 * Guild Workbench overlay (Inspector, Project Talk, Whiteboard, artifacts, and Activity as tabs) plus the
 * Activity drawer.
 */
import type { ProjectId, SeatId } from "@acr/shared-types";
import type { ReactElement, RefObject } from "react";
import { useCallback, useEffect, useMemo, useState } from "react";

import type { BuildModeState, CampusCanvasHandle, RendererStatus } from "../campus";
import { CampusCanvas } from "../campus/CampusCanvas";
import { ActivityDrawer } from "../features/activity";
import { setDesktopCampusStatus } from "../features/build-mode/campusReadiness";
import { GuildHudOverlay } from "../features/hud";
import { SeatContextMenu } from "../features/inspector/SeatContextMenu";
import { ProjectContextMenu } from "../features/project-talk/ProjectContextMenu";
import { useCampusSceneState } from "../features/shared/useCampusScene";
import { GuildWorkbench } from "../features/workbench/GuildWorkbench";
import { isWorkbenchOccluding, isWorkbenchVisible, workbenchRightInsetPx } from "../features/workbench/workbenchChrome";
import { activeWorkbenchSeatId } from "../features/workbench/workbenchSelectors";
import { getActiveFocusScope, isEditableElement, isImeComposing, useFocusScopeStore, useViewport } from "../hooks";
import { useCanvasRightInset, useGuildStore, useUiStore } from "../stores";
import { useActivityStore } from "../stores/activityStore";
import { pushToast } from "../ui";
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
    ui.rosterOpen ||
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
  const guildTheme = useUiStore((state) => state.guildTheme);
  const lightingMood = useUiStore((state) => state.lightingMood);
  const reduceMotionOverride = useUiStore((state) => state.reduceMotionOverride);
  const graphicsQuality = useUiStore((state) => state.graphicsQuality);
  const hoverTipDelayMs = useUiStore((state) => state.hoverTipDelayMs);
  const devWalkOnDrop = useUiStore((state) => state.devWalkOnDrop);
  const buildModeEnabled = useUiStore((state) => state.buildModeEnabled);
  const buildDraft = useUiStore((state) => state.buildDraft);
  const zenMode = useUiStore((state) => state.zenMode);
  const activityOpen = useActivityStore((state) => state.open);
  const activityUnread = useActivityStore((state) => state.unreadCount);
  const toggleActivity = useActivityStore((state) => state.toggleDrawer);
  const closeActivity = useActivityStore((state) => state.closeDrawer);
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

  const handleToggleActivity = useCallback(() => {
    toggleActivity();
  }, [toggleActivity]);

  const handleFocusActivitySeat = useCallback(
    (seatId: SeatId) => {
      const liveSnapshot = useGuildStore.getState().snapshot;
      if (!liveSnapshot?.seats.some((seat) => seat.seatId === seatId)) {
        pushToast({
          tone: "warning",
          title: "Guild Activity",
          message: "That companion is no longer active.",
        });
        return;
      }
      closeActivity();
      useUiStore.getState().openInspector(seatId);
      canvasRef.current?.focusSeat(seatId, workbenchRightInsetPx(useUiStore.getState(), window.innerWidth));
    },
    [canvasRef, closeActivity],
  );

  const handleFocusActivityProject = useCallback(
    (projectId: ProjectId) => {
      const liveSnapshot = useGuildStore.getState().snapshot;
      if (!liveSnapshot?.projects.some((pod) => pod.id === projectId)) {
        pushToast({
          tone: "warning",
          title: "Guild Activity",
          message: "That project pod is no longer active.",
        });
        return;
      }
      closeActivity();
      useUiStore.getState().openProjectTalk(projectId);
      const seat = liveSnapshot.seats.find((s) => s.projectId === projectId);
      if (seat) {
        canvasRef.current?.focusSeat(seat.seatId, workbenchRightInsetPx(useUiStore.getState(), window.innerWidth));
      }
    },
    [canvasRef, closeActivity],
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
    <main className="fixed inset-0 overflow-clip">
      {/* CampusCanvas owns `position: relative`; the wrapper supplies the full-bleed box. */}
      <div className="absolute inset-0">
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
      </div>
      <GuildHudOverlay
        canvasRef={canvasRef}
        campusReady={campusReady}
        activityOpen={activityOpen}
        activityUnread={activityUnread}
        onToggleActivity={handleToggleActivity}
      />
      {zenMode ? null : <GuildWorkbench onFocusSeat={handleFocusActivitySeat} onFocusProject={handleFocusActivityProject} />}
      {zenMode ? null : (
        <ActivityDrawer onFocusSeat={handleFocusActivitySeat} onFocusProject={handleFocusActivityProject} />
      )}
      <SeatContextMenu />
      <ProjectContextMenu />
    </main>
  );
}
