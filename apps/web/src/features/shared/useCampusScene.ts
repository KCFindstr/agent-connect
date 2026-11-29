/** Campus scene input (snapshot + selection + activity hints) shared by the desktop and Pocket canvases. */
import type { SeatId } from "@acr/shared-types";
import { useMemo } from "react";

import type { CampusSceneState } from "../../campus";
import { useGuildStore } from "../../stores";

export function useCampusSceneState(seatId: SeatId | null, childId: string | null): CampusSceneState {
  const snapshot = useGuildStore((state) => state.snapshot);
  const ledgers = useGuildStore((state) => state.ledgers);
  const activityHints = useGuildStore((state) => state.activityHints);
  const selection = useMemo(
    () => ({ seatId, objectId: null, subagent: seatId && childId ? { parentSeatId: seatId, childId } : null }),
    [seatId, childId],
  );
  return useMemo<CampusSceneState>(
    () => ({
      snapshot,
      ledgers,
      selection,
      activityHints,
    }),
    [snapshot, ledgers, selection, activityHints],
  );
}
