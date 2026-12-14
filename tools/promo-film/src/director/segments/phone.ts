// Stills of the Pocket Companion (the phone layout of the same app), for the remote-companion shot.
// Render with: node render.mjs phone --viewport 390x844 --dsf 3 --still 2.5,4.5,6.5,8.5,10.5
import { goToPocketTab } from "../../../../../apps/web/src/features/companion/pocketStore";
import type { App } from "../app";
import { Film } from "../core";
import { G, renameSeats } from "../world";
import type { Segment } from "./index";

async function setup(app: App): Promise<void> {
  renameSeats(app);
}

function build(film: Film): void {
  film.duration = 11;
  film.at(1, () => goToPocketTab("squad"));
  film.at(3, () => goToPocketTab("approvals"));
  film.at(5, () => goToPocketTab("chat", { kind: "seat", seatId: G }));
  film.at(7, () => goToPocketTab("campus"));
  film.at(9, () => goToPocketTab("stats"));
}

export const phone: Segment = { setup, build };
