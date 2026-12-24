/**
 * Coin Mint art anchors and pure state helpers (docs/design/guild-coin-economy.md, "Coin Mint").
 * The store owns the numbers (`stores/coinStore.ts`); this maps them onto the sprite.
 */
import type { MintState } from "@acr/shared-types";
import { COIN_ECONOMY } from "@acr/shared-types";

import { MINT_EXTRAPOLATION_LIMIT_S, mintPendingAt, mintShowsBubble, mintTrayStage } from "../../stores/coinStore";

/** Tray counts where the sprite or its bubble change: the first coin, the bubble (300), the sparkling heap. */
const MINT_VISUAL_STEPS: readonly number[] = [1, COIN_ECONOMY.bubbleThreshold, 3600];

/** Where things sit on the Mint's front art, as fractions of the drawn art (`u` across, `v` down). */
export interface MintArtAnchors {
  /** Centre of the round coin window and its radius (fraction of the art width). */
  window: { u: number; v: number; radius: number };
  /** Front-bottom-centre of the coin tray (the heap's bottom edge) and its width (fraction of the art width). */
  tray: { u: number; v: number; width: number };
}

/**
 * Tune these against the art: one entry per view file, keyed by `<packId>/<file>` for a pack-specific
 * override, then `<file>`, then `default`. `null` means the view shows the Mint's back (the NW view):
 * no window and no tray, so nothing is drawn on it.
 */
export const MINT_ART_ANCHORS: Readonly<Record<string, MintArtAnchors | null>> = {
  default: { window: { u: 0.64, v: 0.58, radius: 0.12 }, tray: { u: 0.665, v: 0.865, width: 0.2 } },
  "furniture/coin_mint_se.webp": { window: { u: 0.64, v: 0.58, radius: 0.12 }, tray: { u: 0.665, v: 0.865, width: 0.2 } },
  "pack-modern/furniture/coin_mint_se.webp": { window: { u: 0.635, v: 0.585, radius: 0.12 }, tray: { u: 0.66, v: 0.87, width: 0.2 } },
  "pack-fantasy/furniture/coin_mint_se.webp": { window: { u: 0.64, v: 0.58, radius: 0.115 }, tray: { u: 0.665, v: 0.85, width: 0.2 } },
  "pack-cyberpunk/furniture/coin_mint_se.webp": { window: { u: 0.665, v: 0.595, radius: 0.12 }, tray: { u: 0.685, v: 0.86, width: 0.19 } },
  "furniture/coin_mint_nw.webp": null,
};

export function mintAnchorsFor(packId: string, file: string): MintArtAnchors | null {
  const packed = MINT_ART_ANCHORS[`${packId}/${file}`];
  if (packed !== undefined) return packed;
  const byFile = MINT_ART_ANCHORS[file];
  if (byFile !== undefined) return byFile;
  return MINT_ART_ANCHORS.default ?? null;
}

/** Most coins drawn dropping per second, however many agents mint. */
export const MINT_MAX_DROPS_PER_S = 5;

/** Coins drawn dropping per second for a minting rate: 0 when idle, faster with more agents, capped. */
export function mintDropsPerSecond(ratePerSec: number): number {
  if (!(ratePerSec > 0)) return 0;
  return Math.min(MINT_MAX_DROPS_PER_S, 0.9 + 0.55 * ratePerSec);
}

/** How fast one coin falls (a multiplier on its fall time), capped like the drop rate. */
export function mintFallSpeed(ratePerSec: number): number {
  return Math.min(1.6, 1 + 0.08 * Math.max(0, ratePerSec - 1));
}

/** What the Mint sprite, its bubble and its tip show at local time `nowMs`. */
export interface MintVisual {
  minting: boolean;
  ratePerSec: number;
  pending: number;
  stage: 0 | 1 | 2 | 3;
  bubble: boolean;
}

export function mintVisualAt(mint: MintState | null, nowMs: number, clockSkewMs: number): MintVisual {
  if (!mint) return { minting: false, ratePerSec: 0, pending: 0, stage: 0, bubble: false };
  const pending = mintPendingAt(mint, nowMs, clockSkewMs);
  return {
    minting: mint.ratePerSec > 0,
    ratePerSec: mint.ratePerSec,
    pending,
    stage: mintTrayStage(pending),
    bubble: mintShowsBubble(pending),
  };
}

/**
 * Milliseconds from local `nowMs` until the extrapolated tray next crosses a visual step (the bubble's 300
 * included), or null when it never will before the next snapshot. A still room (Reduce Motion) wakes once
 * then instead of rendering every second.
 */
export function msUntilMintStep(mint: MintState | null, nowMs: number, clockSkewMs: number): number | null {
  if (!mint || !(mint.ratePerSec > 0)) return null;
  const pending = mintPendingAt(mint, nowMs, clockSkewMs);
  const next = MINT_VISUAL_STEPS.find((step) => step > pending);
  if (next === undefined) return null;
  const elapsedS = (next - mint.pending) / mint.ratePerSec;
  if (elapsedS > MINT_EXTRAPOLATION_LIMIT_S) return null;
  return Math.max(0, mint.asOfMs + elapsedS * 1000 - (nowMs + clockSkewMs));
}

/** Short bubble amount: 300, 4.2k, 12k, 1.3M. */
export function formatBubbleCoins(coins: number): string {
  if (coins < 1000) return String(Math.max(0, Math.floor(coins)));
  if (coins < 10_000) return `${(Math.floor(coins / 100) / 10).toFixed(1).replace(/\.0$/, "")}k`;
  if (coins < 1_000_000) return `${Math.floor(coins / 1000)}k`;
  return `${(Math.floor(coins / 100_000) / 10).toFixed(1).replace(/\.0$/, "")}M`;
}
