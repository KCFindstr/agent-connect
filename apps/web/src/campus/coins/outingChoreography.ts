/**
 * Outing choreography (docs/design/guild-coin-economy.md, "Agents > Outings"), as pure helpers.
 *
 * The daemon picks an outing and the campus walks it through the errand planner (`idleLife.ts`):
 * - coffee / snack: walk to the café table, coffee bar or snack bar, sip there until it ends, then sip
 *   once more back at the desk;
 * - gift: fetch a coffee or snack first, carry it to the teammate's desk, both react, then home;
 * - arcade: play at the machine until the match ends (body language from the replayed beats), with up
 *   to two spectators watching beside it and cheering at the finale.
 * A finished or cancelled outing sends everyone home at once (work first).
 */
import type { AgentOuting, SeatId, TreatKind } from "@acr/shared-types";
import { TREAT_KINDS } from "@acr/shared-types";

import type { ErrandTarget } from "../idleLife";
import type { RigVisitKind } from "../RigChoreography";

export type OutingRole = "snacker" | "gifter" | "player" | "spectator";

export interface OutingAssignment {
  seatId: SeatId;
  role: OutingRole;
  /** Errands in order (the planner chains them and walks home after the last). */
  errands: ErrandTarget[];
  /** Pose on arrival (overrides the object's own visit kind). */
  visit: RigVisitKind | null;
}

export const OUTING_MIN_DWELL_S = 4;
export const OUTING_MAX_DWELL_S = 90;
/** Seconds the gifter stops at the snack bar before carrying it over. */
export const GIFT_PICKUP_DWELL_S = 3;
/** Seconds the gifter stays at the teammate's desk. */
export const GIFT_HANDOVER_DWELL_S = 6;
/** Seconds the arcade crowd lingers after the match ends (the result screen). */
const ARCADE_LINGER_S = 2;

/** Seconds to stay at the outing's object: until it is expected to end, within sane bounds. */
export function outingDwellS(endsAtMs: number, nowMs: number, clockSkewMs: number, extraS = 0): number {
  const left = (endsAtMs - (nowMs + clockSkewMs)) / 1000 + extraS;
  return Math.min(OUTING_MAX_DWELL_S, Math.max(OUTING_MIN_DWELL_S, left));
}

/** The treat a gift outing carries over, or `null` for a coffee or snack. */
export function giftTreat(outing: AgentOuting): TreatKind | null {
  return TREAT_KINDS.find((treat) => treat === outing.gift) ?? null;
}

/** Who walks where for one outing that just started. */
export function outingAssignments(outing: AgentOuting, nowMs: number, clockSkewMs: number): OutingAssignment[] {
  const objectIds = [outing.objectId];
  switch (outing.kind) {
    case "coffee":
    case "snack":
      return [
        {
          seatId: outing.seatId,
          role: "snacker",
          errands: [{ kind: "objects", objectIds, dwellS: outingDwellS(outing.endsAtMs, nowMs, clockSkewMs) }],
          visit: "sip",
        },
      ];
    case "gift": {
      const fetched = giftTreat(outing) === null;
      const errands: ErrandTarget[] = fetched ? [{ kind: "objects", objectIds, dwellS: GIFT_PICKUP_DWELL_S }] : [];
      if (outing.targetSeatId && outing.targetSeatId !== outing.seatId) {
        errands.push({ kind: "seat", targetSeatId: outing.targetSeatId, dwellS: GIFT_HANDOVER_DWELL_S });
      }
      return [{ seatId: outing.seatId, role: "gifter", errands, visit: fetched ? "sip" : null }];
    }
    case "arcade": {
      const dwellS = outingDwellS(outing.endsAtMs, nowMs, clockSkewMs, ARCADE_LINGER_S);
      const crowd: OutingAssignment[] = [
        { seatId: outing.seatId, role: "player", errands: [{ kind: "objects", objectIds, dwellS }], visit: "play" },
      ];
      for (const seatId of outing.spectators.slice(0, 2)) {
        if (seatId === outing.seatId) continue;
        crowd.push({ seatId, role: "spectator", errands: [{ kind: "objects", objectIds, dwellS }], visit: "admire" });
      }
      return crowd;
    }
  }
}

/** Every seat an outing in progress owns (its idle strolls hold meanwhile). */
export function outingSeats(outings: readonly AgentOuting[]): Set<SeatId> {
  const seats = new Set<SeatId>();
  for (const outing of outings) {
    if (outing.phase !== "started") continue;
    seats.add(outing.seatId);
    if (outing.kind === "arcade") for (const seatId of outing.spectators.slice(0, 2)) seats.add(seatId);
  }
  return seats;
}

/** Watchers of an arcade outing (at most 2, never the player). */
function watchers(outing: AgentOuting): SeatId[] {
  return outing.kind === "arcade" ? outing.spectators.slice(0, 2).filter((seatId) => seatId !== outing.seatId) : [];
}

/**
 * Spectators that left or joined between two updates of the same outing. A removed spectator (work
 * started) goes back to its desk at once; the outing itself carries on.
 */
export function spectatorChanges(prev: AgentOuting, next: AgentOuting): { removed: SeatId[]; added: SeatId[] } {
  const before = watchers(prev);
  const after = watchers(next);
  return {
    removed: before.filter((seatId) => !after.includes(seatId)),
    added: after.filter((seatId) => !before.includes(seatId)),
  };
}

/** Outings that started or ended since `known` (by outing id). */
export function diffOutings(
  known: ReadonlyMap<string, AgentOuting>,
  next: readonly AgentOuting[],
): { started: AgentOuting[]; ended: AgentOuting[] } {
  const started: AgentOuting[] = [];
  const ended: AgentOuting[] = [];
  const live = new Set<string>();
  for (const outing of next) {
    if (outing.phase !== "started") continue;
    live.add(outing.outingId);
    if (!known.has(outing.outingId)) started.push(outing);
  }
  for (const [outingId, outing] of known) if (!live.has(outingId)) ended.push(outing);
  return { started, ended };
}

/** Reaction of an arcade role when the match result shows. */
export function arcadeFinaleReaction(role: "player" | "spectator", outcome: "new_best" | "cleared" | "lost"): "cheer" | "slump" | "nod" {
  if (outcome === "lost") return role === "player" ? "slump" : "nod";
  return "cheer";
}
