/**
 * Campus → app wiring: selection opens the Inspector / Project Talk / Whiteboard, character drops go
 * through the Two-Layer Drag Guard, and placing a desk on an unassigned tile opens Project Setup.
 */
import { useMemo } from "react";

import type { BuildPlacementPreview, CampusActionCallbacks } from "../campus";
import { handleCharacterDrop } from "../features/drag-guard";
import { useGuildStore, useUiStore } from "../stores";

function placeFromBuildMode(preview: BuildPlacementPreview): void {
  const ui = useUiStore.getState();
  if (!preview.valid) return;
  const foundsPod = preview.stationKind === "coding_desk" && preview.movingObjectId === null && preview.snappedProjectId === null;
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
      onSelectSubagent: (parentSeatId, childId) => ui().openInspector(parentSeatId, { childId }),
      onOpenApprovals: (seatId) => ui().openInspector(seatId, { tab: "approvals" }),
      onOpenProjectTalk: (projectId) => ui().openProjectTalk(projectId),
      onInspectStation: (objectId) => {
        const snapshot = guild().snapshot;
        const object = snapshot?.objects.find((candidate) => candidate.id === objectId);
        const seat = snapshot?.seats.find((candidate) => candidate.seatObjectId === objectId);
        if (object?.kind === "guild_whiteboard" && object.projectId) ui().openWhiteboard(object.projectId);
        else if (seat) ui().openInspector(seat.seatId, { childId: null });
      },
      onCharacterDrop: handleCharacterDrop,
      onBuildPlace: placeFromBuildMode,
      onBuildPickUp: (objectId) => {
        const object = guild().snapshot?.objects.find((candidate) => candidate.id === objectId);
        if (object) ui().setBuildDraft({ assetId: object.assetId, stationKind: object.kind, rot: object.rot, movingObjectId: object.id });
      },
      onBuildRotate: () => {
        const draft = ui().buildDraft;
        if (draft) ui().setBuildDraft({ ...draft, rot: (draft.rot + 1) % 4 });
      },
      onBuildCancel: () => ui().setBuildDraft(null),
    };
  }, []);
}
