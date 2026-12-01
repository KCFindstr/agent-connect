/** Desktop / tablet: the wide-open sunlit campus, the minimal edge HUD (Build dock in Build Mode), and side drawers. */
import type { ReactElement, RefObject } from "react";
import { useEffect, useMemo, useState } from "react";

import type { BuildModeState, CampusCanvasHandle, RendererStatus } from "../campus";
import { CampusCanvas } from "../campus";
import { setDesktopCampusStatus } from "../features/build-mode/campusReadiness";
import { GuildHudOverlay } from "../features/hud";
import { InspectorDrawer } from "../features/inspector";
import { ProjectTalkDrawer } from "../features/project-talk";
import { useCampusSceneState } from "../features/shared/useCampusScene";
import { useViewport } from "../hooks";
import { useCanvasRightInset, useGuildStore, useUiStore } from "../stores";
import { useCampusCallbacks } from "./useCampusCallbacks";

export function GuildPlayground({ canvasRef }: { canvasRef: RefObject<CampusCanvasHandle | null> }): ReactElement {
  const { isDesktop } = useViewport();
  const mentionTarget = useGuildStore((state) => state.mentionTarget);
  const inspectorOpen = useUiStore((state) => state.inspectorOpen);
  const selectedSeatId = useUiStore((state) => state.selectedSeatId);
  const selectedChildId = useUiStore((state) => state.selectedChildId);
  const guildTheme = useUiStore((state) => state.guildTheme);
  const lightingMood = useUiStore((state) => state.lightingMood);
  const reduceMotionOverride = useUiStore((state) => state.reduceMotionOverride);
  const hoverTipDelayMs = useUiStore((state) => state.hoverTipDelayMs);
  const devWalkOnDrop = useUiStore((state) => state.devWalkOnDrop);
  const buildModeEnabled = useUiStore((state) => state.buildModeEnabled);
  const buildDraft = useUiStore((state) => state.buildDraft);
  const rightInset = useCanvasRightInset(isDesktop);
  const [campusStatus, setCampusStatus] = useState<RendererStatus>("booting");
  const baseCallbacks = useCampusCallbacks();
  useEffect(() => {
    setDesktopCampusStatus(campusStatus);
  }, [campusStatus]);
  useEffect(() => () => setDesktopCampusStatus("booting"), []);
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
  const sceneState = useCampusSceneState(inspectorOpen ? selectedSeatId : null, inspectorOpen ? selectedChildId : null);
  const buildMode = useMemo<BuildModeState>(() => ({ enabled: buildModeEnabled, draft: buildDraft }), [buildModeEnabled, buildDraft]);

  return (
    <main className="fixed inset-0 overflow-hidden">
      {/* CampusCanvas owns `position: relative`; the wrapper supplies the full-bleed box. */}
      <div className="absolute inset-0">
        <CampusCanvas
          ref={canvasRef}
          className="size-full"
          sceneState={sceneState}
          guildTheme={guildTheme}
          lightingMood={lightingMood}
          reduceMotion={reduceMotionOverride ?? undefined}
          buildMode={buildMode}
          mentionTarget={mentionTarget}
          rightInsetPx={rightInset}
          hoverTipDelayMs={hoverTipDelayMs}
          walkOnDrop={import.meta.env.DEV && devWalkOnDrop}
          callbacks={callbacks}
        />
      </div>
      <GuildHudOverlay canvasRef={canvasRef} campusReady={campusReady} />
      <InspectorDrawer />
      <ProjectTalkDrawer />
    </main>
  );
}
