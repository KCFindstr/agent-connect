/**
 * Pure 2:1 isometric projection and clamping math for the corner CampusMinimap.
 * Zero DOM or renderer dependencies so geometry stays deterministically unit-testable.
 */
import type { GridBounds, GridPoint, MinimapRug, MinimapState } from "../../campus";

export const MINIMAP_WIDTH = 200;
export const MINIMAP_PADDING = 11;

export interface IsoFrame {
  scale: number;
  offsetX: number;
  offsetY: number;
  width: number;
  height: number;
}

export interface MinimapPoint {
  x: number;
  y: number;
}

function normalizeAxis(a: number, b: number): [number, number] {
  const aFinite = Number.isFinite(a);
  const bFinite = Number.isFinite(b);
  if (aFinite && bFinite) return [Math.min(a, b), Math.max(a, b)];
  if (aFinite) return [a, a];
  if (bFinite) return [b, b];
  return [0, 1];
}

function normalizeBounds(bounds: GridBounds): GridBounds {
  const [minGx, maxGx] = normalizeAxis(bounds.minGx, bounds.maxGx);
  const [minGz, maxGz] = normalizeAxis(bounds.minGz, bounds.maxGz);
  return { minGx, maxGx, minGz, maxGz };
}

/** Fit the iso-projected floor diamond into a minimap SVG box of `width` CSS pixels. */
export function frameFor(
  input: GridBounds | Pick<MinimapState, "gridBounds">,
  width: number = MINIMAP_WIDTH,
  padding: number = MINIMAP_PADDING,
): IsoFrame {
  const bounds = normalizeBounds("gridBounds" in input ? input.gridBounds : input);
  const { minGx, minGz, maxGx, maxGz } = bounds;
  const xMin = minGx - maxGz;
  const xMax = maxGx - minGz;
  const yMin = (minGx + minGz) / 2;
  const yMax = (maxGx + maxGz) / 2;
  const rawSpanX = xMax - xMin;
  const rawSpanY = yMax - yMin;
  const spanX = Number.isFinite(rawSpanX) && rawSpanX > 1 ? rawSpanX : 1;
  const spanY = Number.isFinite(rawSpanY) && rawSpanY > 1 ? rawSpanY : 1;
  const safePadding = Number.isFinite(padding) && padding >= 0 ? padding : MINIMAP_PADDING;
  const baseWidth = Number.isFinite(width) && width > 0 ? width : MINIMAP_WIDTH;
  const safeWidth = Math.max(safePadding * 2 + 1, baseWidth);
  const scale = (safeWidth - safePadding * 2) / spanX;
  const offsetX = safePadding - xMin * scale;
  const offsetY = safePadding - yMin * scale;
  const height = spanY * scale + safePadding * 2;
  if (!Number.isFinite(scale) || scale <= 0 || !Number.isFinite(offsetX) || !Number.isFinite(offsetY) || !Number.isFinite(height)) {
    return {
      scale: 1,
      offsetX: safePadding,
      offsetY: safePadding,
      width: safeWidth,
      height: safePadding * 2 + 1,
    };
  }
  return {
    scale,
    offsetX,
    offsetY,
    width: safeWidth,
    height,
  };
}

/** Project a continuous grid coordinate into minimap SVG pixel space (safe against non-finite inputs). */
export function project(frame: IsoFrame, point: GridPoint): MinimapPoint {
  if (
    !Number.isFinite(frame.scale) ||
    frame.scale <= 0 ||
    !Number.isFinite(frame.offsetX) ||
    !Number.isFinite(frame.offsetY) ||
    !Number.isFinite(point.gx) ||
    !Number.isFinite(point.gz)
  ) {
    const cx = Number.isFinite(frame.width) ? frame.width / 2 : 0;
    const cy = Number.isFinite(frame.height) ? frame.height / 2 : 0;
    return { x: cx, y: cy };
  }
  const x = (point.gx - point.gz) * frame.scale + frame.offsetX;
  const y = ((point.gx + point.gz) / 2) * frame.scale + frame.offsetY;
  return {
    x: Number.isFinite(x) ? x : 0,
    y: Number.isFinite(y) ? y : 0,
  };
}

/** Inverse of `project`: map a minimap SVG pixel coordinate back to continuous grid space (safe against non-finite inputs). */
export function unproject(frame: IsoFrame, x: number, y: number): GridPoint {
  if (
    !Number.isFinite(frame.scale) ||
    frame.scale <= 0 ||
    !Number.isFinite(frame.offsetX) ||
    !Number.isFinite(frame.offsetY) ||
    !Number.isFinite(x) ||
    !Number.isFinite(y)
  ) {
    return { gx: 0, gz: 0 };
  }
  const a = (x - frame.offsetX) / frame.scale; // gx - gz
  const b = ((y - frame.offsetY) / frame.scale) * 2; // gx + gz
  const gx = (a + b) / 2;
  const gz = (b - a) / 2;
  return {
    gx: Number.isFinite(gx) ? gx : 0,
    gz: Number.isFinite(gz) ? gz : 0,
  };
}

/** Format an ordered list of grid points into an SVG `<polygon points="...">` string. */
export function polygon(frame: IsoFrame, points: readonly GridPoint[]): string {
  return points
    .map((point) => {
      const { x, y } = project(frame, point);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
}

/** Clamp a continuous grid coordinate strictly inside the room bounds (safe against NaN/inverted bounds). */
export function clampGridPoint(point: GridPoint, bounds: GridBounds): GridPoint {
  const norm = normalizeBounds(bounds);
  const midGx = (norm.minGx + norm.maxGx) / 2;
  const midGz = (norm.minGz + norm.maxGz) / 2;
  const gx = Number.isFinite(point.gx) ? Math.min(norm.maxGx, Math.max(norm.minGx, point.gx)) : midGx;
  const gz = Number.isFinite(point.gz) ? Math.min(norm.maxGz, Math.max(norm.minGz, point.gz)) : midGz;
  return { gx, gz };
}

/** Four floor-plane corners of a Project Carpet rectangle in clockwise order. */
export function rugCorners(rug: Pick<MinimapRug, "gx" | "gz" | "w" | "h">): readonly [GridPoint, GridPoint, GridPoint, GridPoint] {
  const gx = Number.isFinite(rug.gx) ? rug.gx : 0;
  const gz = Number.isFinite(rug.gz) ? rug.gz : 0;
  const w = Number.isFinite(rug.w) ? Math.max(0, rug.w) : 0;
  const h = Number.isFinite(rug.h) ? Math.max(0, rug.h) : 0;
  return [
    { gx, gz },
    { gx: gx + w, gz },
    { gx: gx + w, gz: gz + h },
    { gx, gz: gz + h },
  ];
}

/** Default reticle corner tick length (CSS px) and the max fraction of an edge a tick may cover. */
export const RETICLE_TICK_PX = 7;
export const RETICLE_TICK_MAX_FRACTION = 0.3;

function towards(from: MinimapPoint, to: MinimapPoint, maxLength: number): MinimapPoint {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const length = Math.hypot(dx, dy);
  if (!Number.isFinite(length) || length === 0) return from;
  const t = Math.min(maxLength, length * RETICLE_TICK_MAX_FRACTION) / length;
  return { x: from.x + dx * t, y: from.y + dy * t };
}

/**
 * SVG path `d` for precise L-shaped corner ticks on a projected viewport polygon: each vertex gets two
 * short strokes running along its adjacent edges (capped at `tickPx` and 30% of the edge length).
 */
export function reticleCornerPath(points: readonly MinimapPoint[], tickPx: number = RETICLE_TICK_PX): string {
  const count = points.length;
  if (count < 3) return "";
  const segments: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const corner = points[index];
    const prev = points[(index - 1 + count) % count];
    const next = points[(index + 1) % count];
    if (!corner || !prev || !next) continue;
    const a = towards(corner, prev, tickPx);
    const b = towards(corner, next, tickPx);
    segments.push(
      `M${a.x.toFixed(1)},${a.y.toFixed(1)}L${corner.x.toFixed(1)},${corner.y.toFixed(1)}L${b.x.toFixed(1)},${b.y.toFixed(1)}`,
    );
  }
  return segments.join("");
}

/** Max interior grid lines per axis; larger rooms coarsen the step so the minimap never gets noisy. */
export const MINIMAP_GRID_MAX_LINES = 24;

/**
 * SVG path `d` for the interior floor grid (lines of constant gx and gz strictly inside the bounds),
 * projected into minimap space. Themes tint it (oak floorboards, slate blueprint, neon cyber grid).
 */
export function floorGridPath(frame: IsoFrame, bounds: GridBounds, maxLinesPerAxis: number = MINIMAP_GRID_MAX_LINES): string {
  const norm = normalizeBounds(bounds);
  const spanX = norm.maxGx - norm.minGx;
  const spanZ = norm.maxGz - norm.minGz;
  if (!Number.isFinite(spanX) || !Number.isFinite(spanZ) || spanX <= 0 || spanZ <= 0) return "";
  const step = Math.max(1, Math.ceil(Math.max(spanX, spanZ) / Math.max(1, maxLinesPerAxis)));
  const segments: string[] = [];
  const segment = (from: GridPoint, to: GridPoint): void => {
    const a = project(frame, from);
    const b = project(frame, to);
    segments.push(`M${a.x.toFixed(1)},${a.y.toFixed(1)}L${b.x.toFixed(1)},${b.y.toFixed(1)}`);
  };
  for (let gx = Math.floor(norm.minGx / step) * step + step; gx < norm.maxGx; gx += step) {
    segment({ gx, gz: norm.minGz }, { gx, gz: norm.maxGz });
  }
  for (let gz = Math.floor(norm.minGz / step) * step + step; gz < norm.maxGz; gz += step) {
    segment({ gx: norm.minGx, gz }, { gx: norm.maxGx, gz });
  }
  return segments.join("");
}
