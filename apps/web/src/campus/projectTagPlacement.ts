export interface HudObstacle {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** Find a viewport slot for the measured card when the rug's usual anchors are blocked. */
export function fitProjectTagBetweenHud(
  preferred: { x: number; y: number },
  horizontal: { minCenterX: number; maxCenterX: number; halfWidth: number },
  vertical: { top: number; bottom: number; height: number },
  obstacles: readonly HudObstacle[],
): { x: number; y: number } | null {
  const { minCenterX, maxCenterX, halfWidth } = horizontal;
  const { top, bottom, height } = vertical;
  const clearance = 1;
  const sorted = [...obstacles].sort((a, b) => a.y0 - b.y0);
  const atX = (x: number): { x: number; y: number } | null => {
    let cursor = top;
    let freeTop = top;
    let freeBottom = top;
    const consider = (end: number): void => {
      if (end - cursor > freeBottom - freeTop) {
        freeTop = cursor;
        freeBottom = end;
      }
    };
    for (const { x0, x1, y0, y1 } of sorted) {
      if (x + halfWidth < x0 || x - halfWidth > x1 || y1 < top || y0 > bottom) continue;
      consider(Math.min(bottom, y0 - clearance));
      cursor = Math.max(cursor, y1 + clearance);
    }
    consider(bottom);
    if (freeBottom - freeTop < height) return null;
    return { x, y: Math.min(freeBottom - height, Math.max(freeTop, preferred.y)) };
  };

  const centered = atX(preferred.x);
  if (centered) return centered;
  // The vertical slot changes only at HUD edges expanded by half the card width.
  const centers = [minCenterX, maxCenterX, ...sorted.flatMap(({ x0, x1 }) => [
    x0 - halfWidth - clearance, x1 + halfWidth + clearance,
  ])].filter((x) => x >= minCenterX && x <= maxCenterX);
  centers.sort((a, b) => Math.abs(a - preferred.x) - Math.abs(b - preferred.x));
  for (const x of centers) {
    const slot = atX(x);
    if (slot) return slot;
  }
  return null;
}
