/**
 * Placing a floating campus card (the Mint card, the collect note) inside its bounds and off the HUD
 * bars (`[data-campus-hud-obstacle="true"]`). The card keeps its column and moves only up or down: when
 * its own spot hits a bar, the nearest in-bounds spot just above or below a bar that hits nothing wins.
 */

export interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** Gap kept between a card and the bounds or a HUD bar, in CSS px. */
export const HUD_GAP_PX = 8;

/** Top-left of a `width` x `height` card near `desired`, inside `bounds` and clear of `obstacles` where possible. */
export function clearSpot(
  desired: { left: number; top: number },
  size: { width: number; height: number },
  bounds: Box,
  obstacles: readonly Box[],
): { left: number; top: number } {
  const { width, height } = size;
  const left = Math.max(bounds.x0, Math.min(desired.left, bounds.x1 - width));
  const minTop = bounds.y0;
  const maxTop = bounds.y1 - height;
  const preferred = Math.max(minTop, Math.min(desired.top, maxTop));
  const column = obstacles.filter((o) => o.x1 > left && o.x0 < left + width);
  const hits = (top: number): boolean => column.some((o) => top < o.y1 && top + height > o.y0);
  if (!hits(preferred)) return { left, top: preferred };
  const spot = column
    .flatMap((o) => [o.y1, o.y0 - height])
    .filter((top) => top >= minTop && top <= maxTop)
    .sort((a, b) => Math.abs(a - preferred) - Math.abs(b - preferred))
    .find((top) => !hits(top));
  return { left, top: spot ?? preferred };
}

/** The HUD bars on screen, relative to `origin` (a client point) and padded by `HUD_GAP_PX`. */
export function readHudObstacles(origin: { left: number; top: number }): Box[] {
  if (typeof document === "undefined") return [];
  const boxes: Box[] = [];
  for (const node of document.querySelectorAll<HTMLElement>('[data-campus-hud-obstacle="true"]')) {
    const r = node.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) continue;
    boxes.push({
      x0: r.left - origin.left - HUD_GAP_PX,
      y0: r.top - origin.top - HUD_GAP_PX,
      x1: r.right - origin.left + HUD_GAP_PX,
      y1: r.bottom - origin.top + HUD_GAP_PX,
    });
  }
  return boxes;
}
