/** Turns seat state changes into short-lived persona bubble lines. Pure: the caller supplies the clock. */
import type { SeatId } from "@acr/shared-types";

import type { PersonaLineKind } from "./types";

export type VoiceState = "sleeping" | "ready" | "running" | "approval" | "fault";

export interface VoiceInput {
  seatId: SeatId;
  state: VoiceState;
}

export interface SpokenLine {
  kind: PersonaLineKind;
  expiresAt: number;
}

export const LINE_MS = 5000;
export const APPROVAL_LINE_MS = 9000;
export const IDLE_EVERY_MS = 75_000;

interface SeatVoice {
  state: VoiceState;
  since: number;
  lastIdle: number;
  line: SpokenLine | null;
}

/** What she says when a seat moves between two states. */
function lineForChange(from: VoiceState, to: VoiceState): PersonaLineKind | null {
  if (to === "fault") return "error";
  if (to === "approval") return "approval";
  if (to === "running") return from === "approval" ? null : "start";
  if (to === "sleeping") return "sleep";
  return from === "running" || from === "approval" ? "done" : "greet";
}

export class VoiceTracker {
  private readonly seats = new Map<SeatId, SeatVoice>();

  /** Feed every live seat; returns the lines being spoken now. */
  update(inputs: readonly VoiceInput[], now: number): ReadonlyMap<SeatId, SpokenLine> {
    const live = new Set(inputs.map((i) => i.seatId));
    for (const id of [...this.seats.keys()]) if (!live.has(id)) this.seats.delete(id);
    const spoken = new Map<SeatId, SpokenLine>();
    for (const { seatId, state } of inputs) {
      let seat = this.seats.get(seatId);
      if (!seat) {
        // First sight: a ready character says hello; anything else is already under way.
        seat = { state, since: now, lastIdle: now, line: state === "ready" ? { kind: "greet", expiresAt: now + LINE_MS } : null };
        this.seats.set(seatId, seat);
      } else if (seat.state !== state) {
        const kind = lineForChange(seat.state, state);
        seat.state = state;
        seat.since = now;
        seat.lastIdle = now;
        seat.line = kind ? { kind, expiresAt: now + (kind === "approval" ? APPROVAL_LINE_MS : LINE_MS) } : null;
      } else if (state === "ready" && now - seat.lastIdle >= IDLE_EVERY_MS) {
        seat.lastIdle = now;
        seat.line = { kind: "idle", expiresAt: now + LINE_MS };
      }
      if (seat.line && seat.line.expiresAt <= now) seat.line = null;
      if (seat.line) spoken.set(seatId, seat.line);
    }
    return spoken;
  }

  /** Next moment anything changes by itself (a line ends or an idle line is due). */
  nextWakeAt(): number | null {
    let next: number | null = null;
    for (const seat of this.seats.values()) {
      const at = seat.line ? seat.line.expiresAt : seat.state === "ready" ? seat.lastIdle + IDLE_EVERY_MS : null;
      if (at !== null && (next === null || at < next)) next = at;
    }
    return next;
  }
}
