/**
 * Plays the daemon's outings on the campus characters (see `outingChoreography.ts`). Owned by
 * `CampusEngine`: `setOutings` on every store change, `onArrived` for errand arrivals, and `update`
 * from the frame loop for arcade body language, finale reactions and the sip back at the desk.
 */
import type { AgentOuting, SeatId, TreatKind } from "@acr/shared-types";

import type { ArcadeRuntime } from "../arcade/arcadeLoader";
import { ARCADE_FIN, emptyPlayCue, matchSeconds } from "../arcade/arcadeMatch";
import type { CharacterLayer } from "../CharacterLayer";
import {
  arcadeFinaleReaction,
  diffOutings,
  giftTreat,
  outingAssignments,
  outingSeats,
  spectatorChanges,
  type OutingAssignment,
} from "./outingChoreography";

export type OutingCharacters = Pick<
  CharacterLayer,
  "requestErrand" | "playEmote" | "triggerCelebration" | "setVisitOverride" | "setPlayCue" | "setOutingSeats" | "isSettledAtHome" | "isVisitingPeer"
>;

/** A sip back at the desk is dropped if the walk home takes longer than this. */
const DESK_SIP_TIMEOUT_MS = 45_000;

interface ActiveOuting {
  outing: AgentOuting;
  roles: OutingAssignment[];
  /** Errand arrivals so far per seat. */
  arrivals: Map<SeatId, number>;
  finaleCheered: boolean;
  resultReacted: boolean;
}

export class OutingDirector {
  private readonly active = new Map<string, ActiveOuting>();
  private readonly known = new Map<string, AgentOuting>();
  private readonly deskSips = new Map<SeatId, number>();
  private readonly cue = emptyPlayCue();

  /** Reconcile with the outings in progress. */
  setOutings(outings: readonly AgentOuting[], nowMs: number, clockSkewMs: number, characters: OutingCharacters | null, reduceMotion: boolean): void {
    const { started, ended } = diffOutings(this.known, outings);
    for (const outing of ended) {
      this.known.delete(outing.outingId);
      const entry = this.active.get(outing.outingId);
      this.active.delete(outing.outingId);
      if (!entry || !characters) continue;
      for (const role of entry.roles) {
        characters.setVisitOverride(role.seatId, null);
        characters.setPlayCue(role.seatId, null);
        // Work first: straight back to the desk (a coffee comes along and is finished there).
        characters.requestErrand(role.seatId, { kind: "home" });
        if (role.role === "snacker" && !reduceMotion) this.deskSips.set(role.seatId, nowMs + DESK_SIP_TIMEOUT_MS);
      }
    }
    for (const outing of started) {
      this.known.set(outing.outingId, outing);
      const roles = outingAssignments(outing, nowMs, clockSkewMs);
      this.active.set(outing.outingId, { outing, roles, arrivals: new Map(), finaleCheered: false, resultReacted: false });
      if (!characters) continue;
      for (const role of roles) {
        this.deskSips.delete(role.seatId);
        characters.setVisitOverride(role.seatId, role.visit);
        for (const errand of role.errands) characters.requestErrand(role.seatId, errand);
      }
    }
    // The same outing can change its watchers: one that started work leaves at once, a new one walks over.
    for (const outing of outings) {
      const entry = outing.phase === "started" ? this.active.get(outing.outingId) : undefined;
      if (!entry || entry.outing === outing) continue;
      const { removed, added } = spectatorChanges(entry.outing, outing);
      entry.outing = outing;
      this.known.set(outing.outingId, outing);
      if (removed.length === 0 && added.length === 0) continue;
      const roles = outingAssignments(outing, nowMs, clockSkewMs);
      entry.roles = [...entry.roles.filter((role) => !removed.includes(role.seatId)), ...roles.filter((role) => added.includes(role.seatId))];
      for (const seatId of removed) {
        entry.arrivals.delete(seatId);
        if (!characters) continue;
        characters.setVisitOverride(seatId, null);
        characters.setPlayCue(seatId, null);
        characters.requestErrand(seatId, { kind: "home" });
      }
      if (!characters) continue;
      for (const role of roles) {
        if (!added.includes(role.seatId)) continue;
        this.deskSips.delete(role.seatId);
        characters.setVisitOverride(role.seatId, role.visit);
        for (const errand of role.errands) characters.requestErrand(role.seatId, errand);
      }
    }
    characters?.setOutingSeats(outingSeats(outings));
  }

  /** A seat reached an errand stop. Returns the treat it hands to a teammate there, for the caller to play. */
  onArrived(seatId: SeatId, characters: OutingCharacters): { seatId: SeatId; treat: TreatKind } | null {
    for (const entry of this.active.values()) {
      const role = entry.roles.find((candidate) => candidate.seatId === seatId);
      if (!role) continue;
      entry.arrivals.set(seatId, (entry.arrivals.get(seatId) ?? 0) + 1);
      const target = entry.outing.targetSeatId;
      if (role.role !== "gifter" || !target || !characters.isVisitingPeer(seatId)) return null;
      // The handover: both light up, and the teammate tucks in or gets the treat.
      characters.playEmote(seatId, "happy");
      const treat = giftTreat(entry.outing);
      if (treat) return { seatId: target, treat };
      characters.playEmote(target, "happy");
      this.deskSips.set(target, Date.now() + DESK_SIP_TIMEOUT_MS);
      return null;
    }
    return null;
  }

  /** Per frame: arcade body language and reactions, and the sip once a coffee is back at the desk. */
  update(nowMs: number, clockSkewMs: number, characters: OutingCharacters, runtime: ArcadeRuntime | null, reduceMotion: boolean): void {
    if (this.deskSips.size > 0) {
      for (const [seatId, until] of [...this.deskSips]) {
        if (nowMs > until) this.deskSips.delete(seatId);
        else if (characters.isSettledAtHome(seatId)) {
          this.deskSips.delete(seatId);
          characters.playEmote(seatId, "coffee");
        }
      }
    }
    if (!runtime || reduceMotion) return;
    for (const entry of this.active.values()) {
      const script = entry.outing.match;
      if (entry.outing.kind !== "arcade" || !script) continue;
      const t = matchSeconds(script, nowMs, clockSkewMs);
      const player = entry.outing.seatId;
      if ((entry.arrivals.get(player) ?? 0) > 0) characters.setPlayCue(player, runtime.cueOf(script, t, this.cue));
      if (!entry.finaleCheered && t >= ARCADE_FIN && t < script.over) {
        entry.finaleCheered = true;
        for (const role of entry.roles) if (role.role === "spectator" && (entry.arrivals.get(role.seatId) ?? 0) > 0) characters.triggerCelebration(role.seatId);
      }
      const outcome = entry.resultReacted ? null : runtime.outcomeOf(script, t);
      if (!outcome) continue;
      entry.resultReacted = true;
      for (const role of entry.roles) {
        if (role.role !== "player" && role.role !== "spectator") continue;
        if ((entry.arrivals.get(role.seatId) ?? 0) === 0) continue;
        const reaction = arcadeFinaleReaction(role.role, outcome);
        if (reaction === "cheer") characters.triggerCelebration(role.seatId);
        else if (reaction === "nod") characters.playEmote(role.seatId, "nod");
        // A slump comes from the play cue (`slump`) while the player still stands at the machine.
      }
    }
  }

  /** True while an arcade match is being played (keeps body language updating). */
  get hasArcade(): boolean {
    for (const entry of this.active.values()) if (entry.outing.kind === "arcade") return true;
    return false;
  }

  clear(): void {
    this.active.clear();
    this.known.clear();
    this.deskSips.clear();
  }
}
