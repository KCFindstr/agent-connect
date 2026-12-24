/** Pocket campus peek: the live 2.5D campus canvas with touch-sized Zoom ± and Reset Camera orbs. */
import { LocateFixed, Minus, Plus } from "lucide-react";
import type { ReactElement } from "react";
import { useMemo, useRef } from "react";

import type { CampusActionCallbacks, CampusCanvasHandle } from "../../campus";
import { CampusCanvas } from "../../campus/CampusCanvas";
import { useI18n } from "../../i18n";
import { useCampusPresenceHeartbeat, useGuildStore, useUiStore } from "../../stores";
import { GuildButton } from "../../ui";
import { ringQuestBell } from "../actions";
import { useCampusSceneState } from "../shared/useCampusScene";
import { goToPocketTab } from "./pocketStore";

export function MobileCampusTab(): ReactElement {
  const { t } = useI18n();
  const canvasRef = useRef<CampusCanvasHandle>(null);
  const guildTheme = useUiStore((state) => state.guildTheme);
  const lightingMood = useUiStore((state) => state.lightingMood);
  const reduceMotion = useUiStore((state) => state.reduceMotionOverride);
  const graphicsQuality = useUiStore((state) => state.graphicsQuality);
  const hoverTipDelayMs = useUiStore((state) => state.hoverTipDelayMs);
  const devWalkOnDrop = useUiStore((state) => state.devWalkOnDrop);
  const mentionTarget = useGuildStore((state) => state.mentionTarget);
  const sceneState = useCampusSceneState(null, null);
  useCampusPresenceHeartbeat();
  const callbacks = useMemo<CampusActionCallbacks>(
    () => ({
      onSelectSeat: (seatId) => {
        if (seatId) goToPocketTab("chat", { kind: "seat", seatId });
      },
      onSelectSubagent: (seatId, childId) => goToPocketTab("chat", { kind: "child", seatId, childId }),
      onOpenApprovals: () => goToPocketTab("approvals"),
      onOpenProjectTalk: (projectId) => goToPocketTab("chat", { kind: "pod", projectId }),
      onOpenProjectShowcase: (projectId) => useUiStore.getState().openProjectShowcase(projectId),
      onInspectStation: (objectId) => {
        const object = useGuildStore.getState().snapshot?.objects.find((candidate) => candidate.id === objectId);
        if (object?.kind === "guild_whiteboard" && object.projectId) useUiStore.getState().openWhiteboard(object.projectId);
        else if (object?.kind === "quest_bell") ringQuestBell(object.id);
      },
    }),
    [],
  );

  return (
    <div className="relative min-h-0 flex-1">
      <div className="absolute inset-0">
        <CampusCanvas
          ref={canvasRef}
          className="size-full"
          sceneState={sceneState}
          guildTheme={guildTheme}
          lightingMood={lightingMood}
          reduceMotion={reduceMotion ?? undefined}
          graphicsQuality={graphicsQuality}
          hoverTipDelayMs={hoverTipDelayMs}
          walkOnDrop={import.meta.env.DEV && devWalkOnDrop}
          mentionTarget={mentionTarget}
          callbacks={callbacks}
        />
      </div>
      <div className="pointer-events-none absolute right-3 bottom-3 flex flex-col gap-2">
        <GuildButton size="lg" iconOnly variant="ghost" aria-label={t("campus.zoomIn")} onClick={() => canvasRef.current?.zoomBy(1)} className="pointer-events-auto shadow-lg">
          <Plus />
        </GuildButton>
        <GuildButton size="lg" iconOnly variant="ghost" aria-label={t("campus.zoomOut")} onClick={() => canvasRef.current?.zoomBy(-1)} className="pointer-events-auto shadow-lg">
          <Minus />
        </GuildButton>
        <GuildButton size="lg" iconOnly variant="sky" aria-label={t("campus.resetCamera")} onClick={() => canvasRef.current?.resetCamera()} className="pointer-events-auto shadow-lg">
          <LocateFixed />
        </GuildButton>
      </div>
    </div>
  );
}
