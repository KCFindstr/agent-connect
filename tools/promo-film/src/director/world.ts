// Shared sandbox state for the feature tour: the story's names on the demo's seats, a free Hakimi
// (her seeded turn finished so she takes a new prompt), and every theme pack warmed up.
import type { ProjectId, SeatId } from "@acr/shared-types";
import type { App } from "./app";

export const G = "seat-gemini" as SeatId;
export const C = "seat-claude" as SeatId;
export const D = "seat-gpt-dragon" as SeatId;
export const A = "seat-archivist" as SeatId;
export const POD = "pod-acr-core" as ProjectId;
export const NAMES: Record<string, string> = { [G]: "哈基米", [C]: "小克", [D]: "白龙" };

const wait = (ms: number): Promise<void> => new Promise((ok) => setTimeout(ok, ms));

/** The story's names on the three leads; the demo's fourth seat (it wears Claude's look) leaves. */
export function renameSeats(app: App): void {
  const { world } = app.sandbox;
  world.snapshot = {
    ...world.snapshot,
    seats: world.snapshot.seats.filter((s) => s.seatId in NAMES).map((s) => ({ ...s, displayName: NAMES[s.seatId]! })),
    runtimes: world.snapshot.runtimes.filter((r) => r.seatId in NAMES),
  };
  app.sandbox.scheduler.emitSnapshot();
}

/** End a seat's seeded running turn so the composer sends instead of queueing. */
export function finishTurn(app: App, seatId: SeatId): void {
  app.sandbox.scheduler.setAnimation(seatId, "ready_hot");
  app.sandbox.scheduler.setHint(seatId, null);
}

/** Load every theme's scene pack once so live theme switches show no half-loaded frames. */
export async function prewarmThemes(app: App): Promise<void> {
  const ui = app.ui.getState();
  for (const [theme, mood] of [["cyberpunk", "lantern-evening"], ["modern", "morning"], ["fantasy", "lantern-evening"], ["fantasy", "afternoon"]] as const) {
    ui.setGuildTheme(theme);
    ui.setLightingMood(mood);
    await wait(2500);
  }
}
