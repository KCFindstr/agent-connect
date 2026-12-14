// Demo-sandbox controls for scripted shots: silence the ambient activity hints the demo cycles
// through on idle seats, while the film's own hints still go out through the real event stream.
import type { SeatId } from "@acr/shared-types";
import type { SeatActivityHint } from "../../../../apps/web/src/campus/types";
import { app } from "./app";

let muted = false;
let passing = false;

export function muteAmbientHints(): void {
  if (muted) return;
  muted = true;
  const emitter = app.sandbox.emitter as unknown as { emit(event: { kind: string }): void };
  const original = emitter.emit.bind(emitter);
  emitter.emit = (event) => {
    if (event.kind === "activity" && !passing) return;
    original(event);
  };
}

/** Show (or clear) a seat's activity hint: the capsule over her head. */
export function hint(seatId: SeatId, value: SeatActivityHint | null): void {
  passing = true;
  try {
    app.sandbox.scheduler.setHint(seatId, value);
  } finally {
    passing = false;
  }
}
