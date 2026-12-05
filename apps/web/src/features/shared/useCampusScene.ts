/** Campus scene input (snapshot + selection + activity hints) shared by the desktop and Pocket canvases. */
import type { SeatId } from "@acr/shared-types";
import { useEffect, useMemo } from "react";

import type { CampusSceneState } from "../../campus";
import { usePersonaVoice } from "../../persona";
import { useAgentPresence, useGuildStore } from "../../stores";

export function useCampusSceneState(seatId: SeatId | null, childId: string | null): CampusSceneState {
  const snapshot = useGuildStore((state) => state.snapshot);
  const ledgers = useGuildStore((state) => state.ledgers);
  const liveHints = useGuildStore((state) => state.activityHints);
  const demo = useGuildStore((state) => state.transportMode === "demo");
  const sessionGen = useGuildStore((state) => state.sessionGen);
  // Nothing an agent said in one session may show up in the next.
  useEffect(() => useAgentPresence.getState().reset(), [sessionGen]);
  const activityHints = usePersonaVoice(snapshot, liveHints, demo);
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
