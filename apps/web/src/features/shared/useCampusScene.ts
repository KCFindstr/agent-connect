/** Campus scene input (snapshot + selection + activity hints) shared by the desktop and Pocket canvases. */
import type { SeatId } from "@agc/shared-types";
import { useMemo } from "react";

import type { CampusSceneState } from "../../campus";
import { useGuildStore } from "../../stores";

export function useCampusSceneState(seatId: SeatId | null, childId: string | null): CampusSceneState {
  const snapshot = useGuildStore((state) => state.snapshot);
  const activityHints = useGuildStore((state) => state.activityHints);
  return useMemo<CampusSceneState>(
    () => ({
      snapshot,
      selection: { seatId, objectId: null, subagent: seatId && childId ? { parentSeatId: seatId, childId } : null },
      activityHints,
    }),
    [snapshot, seatId, childId, activityHints],
  );
}
