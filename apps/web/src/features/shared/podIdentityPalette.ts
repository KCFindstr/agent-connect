/** Project Pod identity choices shared by Project Setup and the Project Showcase. */
import type { CollaborationMode } from "@acr/shared-types";

import type { ShapeKind } from "../../ui";

/** PCR jewel accents (hex values the daemon validates as `#RRGGBB`). */
export const POD_ACCENTS = [
  { id: "lavender", hex: "#8B74F5" },
  { id: "mint", hex: "#45C48A" },
  { id: "sky", hex: "#4DA8F0" },
  { id: "rose", hex: "#F06E9C" },
  { id: "amber", hex: "#F5A623" },
  { id: "coral", hex: "#F08A4B" },
  { id: "gold", hex: "#C99342" },
] as const;

/** Accessible pod glyphs: colour is never the only identity signal. */
export const POD_SHAPES: readonly ShapeKind[] = ["diamond", "star", "hexagon", "shield", "circle", "triangle"];

/** Display-name limit for founding / renaming a pod (well inside the daemon's 120-character bound). */
export const POD_NAME_MAX_LENGTH = 60;

export const COLLABORATION_MODES: readonly CollaborationMode[] = ["guild_swarm", "native_team", "hybrid_isolated"];

export function sameAccent(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}
