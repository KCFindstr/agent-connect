/**
 * What each treat looks like on the campus (docs/design/guild-coin-economy.md, "Treats"):
 * - headpat: hearts and a happy face,
 * - Honey Scone: a snack break at the desk,
 * - Mana Parfait: sparkles, and nearby agents look over,
 * - MVP Trophy: the room cheers.
 */
import type { TreatKind } from "@acr/shared-types";

import type { RigEmote } from "../RigChoreography";

export interface TreatPerformance {
  /** Emote the treated agent plays (`cheer` is the celebration). */
  emote: RigEmote;
  particles: "hearts" | "sparkles" | null;
  /** Agents within this many tiles look over (0 = nobody). */
  lookOverRadius: number;
  /** Every agent in view cheers. */
  roomCheers: boolean;
}

/** A treat older than this when it reaches the campus (a replay after a reconnect) is not played. */
export const TREAT_MOMENT_MAX_AGE_MS = 15_000;

export function treatPerformance(treat: TreatKind): TreatPerformance {
  switch (treat) {
    case "headpat":
      return { emote: "happy", particles: "hearts", lookOverRadius: 0, roomCheers: false };
    case "honey_scone":
      return { emote: "coffee", particles: null, lookOverRadius: 0, roomCheers: false };
    case "mana_parfait":
      return { emote: "sparkle", particles: "sparkles", lookOverRadius: 4, roomCheers: false };
    case "mvp_trophy":
      return { emote: "cheer", particles: "sparkles", lookOverRadius: 0, roomCheers: true };
  }
}
