/**
 * Pure, deterministic 2:1 isometric math.
 *
 * Axis convention (matches `rigging-poc-v3.html` and the pack's seat anchors):
 *   +gx → screen down-right (SE), +gz → screen down-left (SW), elevation lifts on −y.
 * Grid points are continuous; tile `(i, j)` covers `[i, i+1) × [j, j+1)`.
 */
import type { AxialRotation, GridCoord } from "@acr/shared-types";

import { DEFAULT_TILE_HEIGHT_PX, DEFAULT_TILE_WIDTH_PX } from "./constants";
import type { GridBounds, GridPoint, Vec2, ViewportSize } from "./types";

export interface IsoProjection {
  readonly tileWidthPx: number;
  readonly tileHeightPx: number;
}

export const DEFAULT_ISO: IsoProjection = Object.freeze({
  tileWidthPx: DEFAULT_TILE_WIDTH_PX,
  tileHeightPx: DEFAULT_TILE_HEIGHT_PX,
});

export function createIsoProjection(tileWidthPx: number, tileHeightPx: number): IsoProjection {
  const valid = tileWidthPx > 0 && tileHeightPx > 0;
  return Object.freeze({
    tileWidthPx: valid ? tileWidthPx : DEFAULT_TILE_WIDTH_PX,
    tileHeightPx: valid ? tileHeightPx : DEFAULT_TILE_HEIGHT_PX,
  });
}

/** Grid point → world pixels (`elevY` lifts the point upward on screen). */
export function gridToWorld(gx: number, gz: number, elevY = 0, proj: IsoProjection = DEFAULT_ISO): Vec2 {
  return {
    x: (gx - gz) * (proj.tileWidthPx / 2),
    y: (gx + gz) * (proj.tileHeightPx / 2) - elevY,
  };
}

/** World pixels → continuous grid point on the floor plane. */
export function worldToGrid(wx: number, wy: number, proj: IsoProjection = DEFAULT_ISO): GridPoint {
  const u = wx / (proj.tileWidthPx / 2);
  const v = wy / (proj.tileHeightPx / 2);
  return { gx: (u + v) / 2, gz: (v - u) / 2 };
}

/** Integer tile under a world point. */
export function worldToTile(wx: number, wy: number, proj: IsoProjection = DEFAULT_ISO): GridCoord {
  const g = worldToGrid(wx, wy, proj);
  return { gx: Math.floor(g.gx), gz: Math.floor(g.gz) };
}

export function tileCenter(tile: GridCoord): GridPoint {
  return { gx: tile.gx + 0.5, gz: tile.gz + 0.5 };
}

/** Screen-space direction of a grid-space delta (used for 4-dir facing). */
export function gridDeltaToScreen(dgx: number, dgz: number, proj: IsoProjection = DEFAULT_ISO): Vec2 {
  return { x: (dgx - dgz) * (proj.tileWidthPx / 2), y: (dgx + dgz) * (proj.tileHeightPx / 2) };
}

export function gridDistance(a: GridPoint, b: GridPoint): number {
  return Math.hypot(a.gx - b.gx, a.gz - b.gz);
}

/** Strict 4-direction axial rotation (`0=SE, 1=SW, 2=NW, 3=NE`). */
export type Rotation = AxialRotation;

export function normalizeRot(rot: number): Rotation {
  const r = ((Math.round(rot) % 4) + 4) % 4;
  return r === 1 ? 1 : r === 2 ? 2 : r === 3 ? 3 : 0;
}

/** One clockwise quarter turn: SE → SW → NW → NE → SE. */
export function nextRot(rot: number): Rotation {
  return normalizeRot(normalizeRot(rot) + 1);
}

/**
 * Rotate a local `(lx, lz)` offset by `rot × 90°` clockwise in grid space (PoC `rotOffset`).
 * rot 0 faces SE (+gx) · 1 faces SW (+gz) · 2 faces NW (−gx) · 3 faces NE (−gz).
 */
export function rotOffset(lx: number, lz: number, rot: number): { x: number; z: number } {
  switch (normalizeRot(rot)) {
    case 0:
      return { x: lx, z: lz };
    case 1:
      return { x: -lz + 0, z: lx };
    case 2:
      return { x: -lx + 0, z: -lz + 0 };
    case 3:
      return { x: lz, z: -lx + 0 };
  }
}

/** Integer cells covered by a `baseW × baseH` (rot-0) footprint anchored at `anchor`. */
export function footprintCells(anchor: GridCoord, baseW: number, baseH: number, rot: number): GridCoord[] {
  const cells: GridCoord[] = [];
  const w = Math.max(1, Math.round(baseW));
  const h = Math.max(1, Math.round(baseH));
  for (let i = 0; i < w; i += 1) {
    for (let j = 0; j < h; j += 1) {
      const o = rotOffset(i, j, rot);
      cells.push({ gx: anchor.gx + Math.round(o.x), gz: anchor.gz + Math.round(o.z) });
    }
  }
  return cells;
}

/**
 * The anchor that turns a `baseW × baseH` footprint from `fromRot` to `toRot` with its top corner kept:
 * footprints turn around the anchor tile, so without this a half turn lands one footprint over.
 */
export function anchorTurnedInPlace(anchor: GridCoord, baseW: number, baseH: number, fromRot: number, toRot: number): GridCoord {
  const before = boundsOfCells(footprintCells(anchor, baseW, baseH, fromRot));
  const after = boundsOfCells(footprintCells(anchor, baseW, baseH, toRot));
  if (!before || !after) return anchor;
  return { gx: anchor.gx + before.minGx - after.minGx, gz: anchor.gz + before.minGz - after.minGz };
}

export function cellKey(gx: number, gz: number): string {
  return `${gx},${gz}`;
}

export function boundsOfCells(cells: readonly GridCoord[]): GridBounds | null {
  const first = cells[0];
  if (!first) return null;
  let minGx = first.gx;
  let minGz = first.gz;
  let maxGx = first.gx + 1;
  let maxGz = first.gz + 1;
  for (const c of cells) {
    minGx = Math.min(minGx, c.gx);
    minGz = Math.min(minGz, c.gz);
    maxGx = Math.max(maxGx, c.gx + 1);
    maxGz = Math.max(maxGz, c.gz + 1);
  }
  return { minGx, minGz, maxGx, maxGz };
}

/** Integer tiles covered by inclusive-exclusive `bounds` (fractional edges round outward). */
export function cellsOfBounds(bounds: GridBounds): GridCoord[] {
  const cells: GridCoord[] = [];
  for (let gx = Math.floor(bounds.minGx); gx < Math.ceil(bounds.maxGx); gx += 1) {
    for (let gz = Math.floor(bounds.minGz); gz < Math.ceil(bounds.maxGz); gz += 1) cells.push({ gx, gz });
  }
  return cells;
}

export function boundsContainTile(bounds: GridBounds, gx: number, gz: number): boolean {
  return gx >= bounds.minGx && gx < bounds.maxGx && gz >= bounds.minGz && gz < bounds.maxGz;
}

// ── Depth sorting ───────────────────────────────────────────────────────────

const DEPTH_GRID_OFFSET = 512;
const DEPTH_QUANT = 64;
const SECONDARY_SPAN = 2 ** 21;

/**
 * Strict deterministic painter key `(gx + gz [+ depthBias], gz, layerOrder)` packed into one
 * safe integer (a stable 2:1 sort key; the 3D campus itself sorts by the GPU depth buffer). Supports
 * grid coords in `[-512, 512)` with 1/64-tile precision and 16 layer orders.
 */
export function depthKey(gx: number, gz: number, layerOrder: number, depthBias = 0): number {
  const clampGrid = (v: number): number => Math.min(DEPTH_GRID_OFFSET - 1, Math.max(-DEPTH_GRID_OFFSET, v));
  const primary = Math.round((clampGrid(gx) + clampGrid(gz) + depthBias + 2 * DEPTH_GRID_OFFSET) * DEPTH_QUANT);
  const secondary = Math.round((clampGrid(gz) + DEPTH_GRID_OFFSET) * DEPTH_QUANT);
  const layer = Math.min(15, Math.max(0, Math.round(layerOrder)));
  return Math.max(0, primary) * SECONDARY_SPAN + secondary * 16 + layer;
}

// ── Camera space ────────────────────────────────────────────────────────────

export interface CameraTransform {
  centerX: number;
  centerY: number;
  zoom: number;
  viewportWidth: number;
  viewportHeight: number;
}

/** Integer-snapped screen position of world origin (avoids fractional-DPR blur). */
export function cameraOrigin(cam: CameraTransform): Vec2 {
  return {
    x: Math.round(cam.viewportWidth / 2 - cam.centerX * cam.zoom),
    y: Math.round(cam.viewportHeight / 2 - cam.centerY * cam.zoom),
  };
}

export function worldToScreen(wx: number, wy: number, cam: CameraTransform): Vec2 {
  const o = cameraOrigin(cam);
  return { x: Math.round(o.x + wx * cam.zoom), y: Math.round(o.y + wy * cam.zoom) };
}

export function screenToWorld(sx: number, sy: number, cam: CameraTransform): Vec2 {
  const o = cameraOrigin(cam);
  return { x: (sx - o.x) / cam.zoom, y: (sy - o.y) / cam.zoom };
}

export function isPointInViewport(point: Vec2, viewport: ViewportSize, margin = 0): boolean {
  return (
    point.x >= -margin &&
    point.y >= -margin &&
    point.x <= viewport.width + margin &&
    point.y <= viewport.height + margin
  );
}

export interface EdgeArrowPlacement {
  x: number;
  y: number;
  angleRad: number;
}

export interface EdgeArrowOptions {
  /** Distance kept from the visible edges (CSS px). */
  margin?: number;
  /** Right-side inset hidden behind an open drawer (CSS px). */
  insetRight?: number;
}

/**
 * Clamp an off-screen target onto the visible viewport edge for an `@mention` arrow.
 * Returns `null` when the target is already visible.
 */
export function computeOffscreenEdgeArrow(
  target: Vec2,
  viewport: ViewportSize,
  options: EdgeArrowOptions = {},
): EdgeArrowPlacement | null {
  const margin = options.margin ?? 36;
  const visibleWidth = Math.max(2 * margin + 1, viewport.width - (options.insetRight ?? 0));
  const inside =
    target.x >= margin &&
    target.x <= visibleWidth - margin &&
    target.y >= margin &&
    target.y <= viewport.height - margin;
  if (inside) return null;

  const cx = visibleWidth / 2;
  const cy = viewport.height / 2;
  const dx = target.x - cx;
  const dy = target.y - cy;
  const halfW = Math.max(1, cx - margin);
  const halfH = Math.max(1, cy - margin);
  const t = Math.min(dx === 0 ? Infinity : halfW / Math.abs(dx), dy === 0 ? Infinity : halfH / Math.abs(dy));
  const scale = Number.isFinite(t) ? t : 0;
  return {
    x: Math.round(cx + dx * scale),
    y: Math.round(cy + dy * scale),
    angleRad: Math.atan2(dy, dx),
  };
}
