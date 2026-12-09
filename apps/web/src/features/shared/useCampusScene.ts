/** Campus scene input (snapshot + selection + activity hints) shared by the desktop and Pocket canvases. */
import type { SeatId } from "@acr/shared-types";
import { useEffect, useMemo, useRef } from "react";

import type { CampusSceneState, SeatActivityHint } from "../../campus";
import { useI18n } from "../../i18n";
import { usePersonaVoice } from "../../persona";
import { useAgentPresence, useGuildStore } from "../../stores";
import { withLiveStatusHints } from "./workSummary";

type Hints = Readonly<Record<SeatId, SeatActivityHint>>;

/** Keeps the previous object while every bubble reads the same, so streaming text does not redraw the scene. */
function useStableHints(next: Hints): Hints {
  const previous = useRef<Hints>(next);
  if (previous.current !== next && !sameHints(previous.current, next)) previous.current = next;
  return previous.current;
}

function sameHints(a: Hints, b: Hints): boolean {
  const keys = Object.keys(a) as SeatId[];
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((key) => {
    const left = a[key];
    const right = Object.hasOwn(b, key) ? b[key] : undefined;
    return left === right || (!!left && !!right && left.text === right.text && left.toolLabel === right.toolLabel
      && left.thinking === right.thinking && left.speech === right.speech && left.previewLines === right.previewLines);
  });
}

export function useCampusSceneState(seatId: SeatId | null, childId: string | null): CampusSceneState {
  const snapshot = useGuildStore((state) => state.snapshot);
  const ledgers = useGuildStore((state) => state.ledgers);
  const storeHints = useGuildStore((state) => state.activityHints);
  const threads = useGuildStore((state) => state.chatByThread);
  const { t } = useI18n();
  // Running seats show what they are thinking about or doing (Claude's own summary when it sends one).
  const liveHints = useStableHints(useMemo(() => withLiveStatusHints(storeHints, snapshot, threads, t), [storeHints, snapshot, threads, t]));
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
