/**
 * Where collected coins fly: a gold coin icon of a HUD coin total that is actually on screen
 * (`[data-coin-total-anchor]`'s `[data-coin-total-icon]`), else such a pill's centre, else the
 * top-left corner (Zen mode hides the HUD).
 */

export interface RectLike {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** A rect and whether CSS draws it (`display`, `visibility`, `opacity`). */
export interface ShownRect {
  rect: RectLike;
  visible: boolean;
}

export interface CoinTargetCandidate {
  pill: ShownRect;
  icon: ShownRect | null;
}

export const COIN_TARGET_FALLBACK = { x: 28, y: 28 } as const;

const centreOf = (rect: RectLike): { x: number; y: number } => ({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });

/** Drawn, with an area, and centred inside the viewport. */
function onScreen(shown: ShownRect | null, viewport: { width: number; height: number }): shown is ShownRect {
  if (!shown || !shown.visible || shown.rect.width <= 0 || shown.rect.height <= 0) return false;
  const { x, y } = centreOf(shown.rect);
  return x >= 0 && y >= 0 && x <= viewport.width && y <= viewport.height;
}

/**
 * The landing spot: the first on-screen icon of an on-screen pill, else the first on-screen pill's
 * centre; `part` says which element to pop. `null` when no coin total is on screen.
 */
export function pickCoinTarget(
  candidates: readonly CoinTargetCandidate[],
  viewport: { width: number; height: number },
): { index: number; part: "icon" | "pill"; x: number; y: number } | null {
  for (const [index, candidate] of candidates.entries()) {
    if (onScreen(candidate.pill, viewport) && onScreen(candidate.icon, viewport)) return { index, part: "icon", ...centreOf(candidate.icon.rect) };
  }
  for (const [index, candidate] of candidates.entries()) {
    if (onScreen(candidate.pill, viewport)) return { index, part: "pill", ...centreOf(candidate.pill.rect) };
  }
  return null;
}
