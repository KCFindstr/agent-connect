/** Desktop / tablet: the wide-open sunlit campus, the minimal edge HUD (Build dock in Build Mode), and side drawers. */
import type { ReactElement, RefObject } from "react";
import { useMemo } from "react";

import type { BuildModeState, CampusCanvasHandle } from "../campus";
import { CampusCanvas } from "../campus";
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
  const lightingMood = useUiStore((state) => state.lightingMood);
  const reduceMotionOverride = useUiStore((state) => state.reduceMotionOverride);
  const hoverTipDelayMs = useUiStore((state) => state.hoverTipDelayMs);
  const buildModeEnabled = useUiStore((state) => state.buildModeEnabled);
  const buildDraft = useUiStore((state) => state.buildDraft);
  const rightInset = useCanvasRightInset(isDesktop);
  const callbacks = useCampusCallbacks();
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
          lightingMood={lightingMood}
          reduceMotion={reduceMotionOverride ?? undefined}
          buildMode={buildMode}
          mentionTarget={mentionTarget}
          rightInsetPx={rightInset}
          hoverTipDelayMs={hoverTipDelayMs}
          callbacks={callbacks}
        />
      </div>
      <GuildHudOverlay canvasRef={canvasRef} />
      <InspectorDrawer />
      <ProjectTalkDrawer />
    </main>
  );
}
