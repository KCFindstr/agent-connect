/**
 * Campus → app wiring: selection opens the Inspector / Project Talk / Whiteboard / project actions, a Project Carpet (or
 * its floating tag) opens the Project Showcase, character drops go through the Two-Layer Drag Guard,
 * functional decor opens the panel it stands for, the wall brush restyles back-wall segments,
 * and laying a new Project Carpet (or coding desk) outside every pod opens Project Setup. Rotation
 * strictly cycles the axial facing `0=SE → 1=SW → 2=NW → 3=NE`.
 */
import { useMemo } from "react";

import type { BuildPlacementPreview, CampusActionCallbacks } from "../campus";
import { rotateBuildDraft } from "../campus/furnitureGeometry";
import { normalizeRot } from "../campus/IsoMath";
import { ringQuestBell, runFurnitureActionFor } from "../features/actions";
import { handleCharacterDrop } from "../features/drag-guard";
import { isProjectAnchorKind } from "../services";
import { seatApprovals, useAgentPresence, useGuildStore, useUiStore } from "../stores";

function placeFromBuildMode(preview: BuildPlacementPreview): void {
  const ui = useUiStore.getState();
  if (!preview.valid) return;
  const foundsPod = isProjectAnchorKind(preview.stationKind) && preview.movingObjectId === null && preview.snappedProjectId === null;
  if (foundsPod) {
    ui.openProjectSetup(preview);
    return;
  }
  void useGuildStore
    .getState()
    .placeOrMoveObject(preview)
    .then((ok) => {
      if (ok) useUiStore.getState().setBuildDraft(null);
    });
}

export function useCampusCallbacks(): CampusActionCallbacks {
  return useMemo<CampusActionCallbacks>(() => {
    const ui = useUiStore.getState;
    const guild = useGuildStore.getState;
    return {
      onSelectSeat: (seatId) => {
        if (seatId) ui().openInspector(seatId, { childId: null });
      },
      onSeatContextMenu: (seatId, x, y) => ui().openSeatContextMenu(seatId, x, y),
      onSelectSubagent: (parentSeatId, childId) => ui().openInspector(parentSeatId, { childId, tab: "chat" }),
      onOpenApprovals: (seatId) => {
        // Approvals live inline in the chat: open the thread that owns the oldest one and focus it.
        const first = seatApprovals(guild().snapshot, seatId, null)[0];
        ui().openInspector(seatId, { childId: first?.childId ?? null, tab: "chat", approvalId: first?.approvalId ?? null });
      },
      onOpenProjectTalk: (projectId) => ui().openProjectTalk(projectId),
      onProjectContextMenu: (projectId, x, y) => ui().openProjectContextMenu(projectId, x, y),
      onOpenProjectShowcase: (projectId) => ui().openProjectShowcase(projectId),
      onInspectStation: (objectId) => {
        const snapshot = guild().snapshot;
        const object = snapshot?.objects.find((candidate) => candidate.id === objectId);
        const seat = snapshot?.seats.find((candidate) => candidate.seatObjectId === objectId);
        if (object?.kind === "guild_whiteboard" && object.projectId) ui().openWhiteboard(object.projectId);
        else if (object?.kind === "quest_bell") ringQuestBell(object.id);
        else if (object?.kind === "decor") runFurnitureActionFor(object.assetId);
        else if (seat) ui().openInspector(seat.seatId, { childId: null });
      },
      onCharacterDrop: handleCharacterDrop,
      onSeatErrandArrived: (seatId) => useAgentPresence.getState().flushDeferredSpeech(seatId),
      onBuildPlace: placeFromBuildMode,
      onBuildWall: (side, slot, style) => void guild().paintWall(side, slot, style),
      onBuildPickUp: (objectId, grabOffset) => {
        const object = guild().snapshot?.objects.find((candidate) => candidate.id === objectId);
        if (object) {
          ui().setBuildDraft({
            assetId: object.assetId,
            stationKind: object.kind,
            rot: normalizeRot(object.rot),
            movingObjectId: object.id,
            ...(grabOffset ? { grabOffset } : {}),
          });
        }
      },
      onBuildRemove: (objectId) => void guild().orphanDesk(objectId),
      onBuildRotate: () => {
        const draft = ui().buildDraft;
        if (draft) ui().setBuildDraft(rotateBuildDraft(draft));
      },
      onBuildCancel: () => ui().setBuildDraft(null),
    };
  }, []);
}
