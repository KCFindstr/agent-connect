/**
 * Pure geometry, hit-testing, and project-station containment guards for Build Mode Project Carpet
 * drag-to-resize.
 */
import type { GridCoord, StationKind, TownObject } from "@acr/shared-types";

import { placementCells, RUG_MAX_SPAN } from "./furnitureGeometry";
import { boundsContainTile } from "./IsoMath";
import type { FurnitureManifest, GridBounds, GridPoint } from "./types";

export interface RugResizeEdge {
  readonly minX?: true;
  readonly maxX?: true;
  readonly minZ?: true;
  readonly maxZ?: true;
}

export type RugResizeHandleId =
  | "minX"
  | "maxX"
  | "minZ"
  | "maxZ"
  | "minX_minZ"
  | "maxX_minZ"
  | "maxX_maxZ"
  | "minX_maxZ";

export interface RugResizeHandlePoint {
  readonly id: RugResizeHandleId;
  readonly edge: RugResizeEdge;
  readonly gx: number;
  readonly gz: number;
  readonly corner: boolean;
}

/** Outward grab tolerance (grid tiles) past a carpet edge so handles are forgiving to grab. */
export const RUG_HANDLE_MARGIN_OUT = 0.32;
/** Max inward grab tolerance (grid tiles) from a carpet edge; clamped on small carpets to leave a clickable center. */
const RUG_HANDLE_MARGIN_IN = 0.36;
/** Grab radius (grid tiles) around each corner grip. */
const RUG_CORNER_RADIUS = 0.42;
/** A finger's grab zones: wider, but the middle of an outer tile still moves the carpet. */
const RUG_TOUCH_MARGIN = 0.45;
const RUG_TOUCH_CORNER_RADIUS = 0.6;

/** Four corner grips and four edge-midpoint grips around a Project Carpet footprint. */
export function rugResizeHandles(bounds: GridBounds): RugResizeHandlePoint[] {
  const midX = (bounds.minGx + bounds.maxGx) / 2;
  const midZ = (bounds.minGz + bounds.maxGz) / 2;
  return [
    { id: "minX_minZ", edge: { minX: true, minZ: true }, gx: bounds.minGx, gz: bounds.minGz, corner: true },
    { id: "maxX_minZ", edge: { maxX: true, minZ: true }, gx: bounds.maxGx, gz: bounds.minGz, corner: true },
    { id: "maxX_maxZ", edge: { maxX: true, maxZ: true }, gx: bounds.maxGx, gz: bounds.maxGz, corner: true },
    { id: "minX_maxZ", edge: { minX: true, maxZ: true }, gx: bounds.minGx, gz: bounds.maxGz, corner: true },
    { id: "minX", edge: { minX: true }, gx: bounds.minGx, gz: midZ, corner: false },
    { id: "maxX", edge: { maxX: true }, gx: bounds.maxGx, gz: midZ, corner: false },
    { id: "minZ", edge: { minZ: true }, gx: midX, gz: bounds.minGz, corner: false },
    { id: "maxZ", edge: { maxZ: true }, gx: midX, gz: bounds.maxGz, corner: false },
  ];
}

/**
 * Tests whether a floor point falls on a carpet's corner or edge resize zone.
 * Corners win over edges when both are in range. On 1x1 or 2x2 carpets, the inward zone shrinks
 * proportionally so the center remains clickable for pick-up/move.
 */
export function hitTestRugResizeHandle(bounds: GridBounds, point: GridPoint, touch = false): RugResizeHandlePoint | null {
  const spanX = bounds.maxGx - bounds.minGx;
  const spanZ = bounds.maxGz - bounds.minGz;
  if (spanX <= 0 || spanZ <= 0) return null;

  const out = touch ? RUG_TOUCH_MARGIN : RUG_HANDLE_MARGIN_OUT;
  const inward = touch ? RUG_TOUCH_MARGIN : RUG_HANDLE_MARGIN_IN;
  if (
    point.gx < bounds.minGx - out ||
    point.gx > bounds.maxGx + out ||
    point.gz < bounds.minGz - out ||
    point.gz > bounds.maxGz + out
  ) {
    return null;
  }

  const handles = rugResizeHandles(bounds);
  const cornerRadius = Math.min(touch ? RUG_TOUCH_CORNER_RADIUS : RUG_CORNER_RADIUS, Math.min(spanX, spanZ) * 0.38 + 0.08);
  let bestCorner: RugResizeHandlePoint | null = null;
  let bestCornerDist = cornerRadius;
  for (const h of handles) {
    if (!h.corner) continue;
    const d = Math.hypot(point.gx - h.gx, point.gz - h.gz);
    if (d <= bestCornerDist) {
      bestCornerDist = d;
      bestCorner = h;
    }
  }
  if (bestCorner) return bestCorner;

  const inX = Math.min(inward, spanX * 0.28);
  const inZ = Math.min(inward, spanZ * 0.28);
  const nearMinX = point.gx >= bounds.minGx - out && point.gx <= bounds.minGx + inX;
  const nearMaxX = point.gx >= bounds.maxGx - inX && point.gx <= bounds.maxGx + out;
  const nearMinZ = point.gz >= bounds.minGz - out && point.gz <= bounds.minGz + inZ;
  const nearMaxZ = point.gz >= bounds.maxGz - inZ && point.gz <= bounds.maxGz + out;

  const dMinX = nearMinX ? Math.abs(point.gx - bounds.minGx) : Infinity;
  const dMaxX = nearMaxX ? Math.abs(point.gx - bounds.maxGx) : Infinity;
  const dMinZ = nearMinZ ? Math.abs(point.gz - bounds.minGz) : Infinity;
  const dMaxZ = nearMaxZ ? Math.abs(point.gz - bounds.maxGz) : Infinity;
  const best = Math.min(dMinX, dMaxX, dMinZ, dMaxZ);
  if (!Number.isFinite(best)) return null;

  const id: RugResizeHandleId =
    best === dMinX ? "minX" : best === dMaxX ? "maxX" : best === dMinZ ? "minZ" : "maxZ";
  return handles.find((h) => h.id === id) ?? null;
}

export interface RugResizeCandidate<T = unknown> {
  readonly bounds: GridBounds;
  readonly data: T;
}

export interface RugResizeHit<T = unknown> {
  readonly data: T;
  readonly handle: RugResizeHandlePoint;
}

function clampAxis(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function distanceToHandle(bounds: GridBounds, handle: RugResizeHandlePoint, point: GridPoint): number {
  if (handle.corner) {
    return Math.hypot(point.gx - handle.gx, point.gz - handle.gz);
  }
  if (handle.edge.minX) {
    const cz = clampAxis(point.gz, bounds.minGz, bounds.maxGz);
    return Math.hypot(point.gx - bounds.minGx, point.gz - cz);
  }
  if (handle.edge.maxX) {
    const cz = clampAxis(point.gz, bounds.minGz, bounds.maxGz);
    return Math.hypot(point.gx - bounds.maxGx, point.gz - cz);
  }
  if (handle.edge.minZ) {
    const cx = clampAxis(point.gx, bounds.minGx, bounds.maxGx);
    return Math.hypot(point.gx - cx, point.gz - bounds.minGz);
  }
  const cx = clampAxis(point.gx, bounds.minGx, bounds.maxGx);
  return Math.hypot(point.gx - cx, point.gz - bounds.maxGz);
}

function distanceToBounds(bounds: GridBounds, point: GridPoint): number {
  const cx = clampAxis(point.gx, bounds.minGx, bounds.maxGx);
  const cz = clampAxis(point.gz, bounds.minGz, bounds.maxGz);
  return Math.hypot(point.gx - cx, point.gz - cz);
}

/**
 * Resolves overlapping resize handle zones across multiple carpets (e.g. two adjacent carpets whose
 * outward grab margins overlap). Prefers the carpet containing `point`, then the closest handle or
 * edge distance, then the closest carpet interior, and finally later draw order.
 */
export function pickBestRugResizeHit<T>(
  candidates: readonly RugResizeCandidate<T>[],
  point: GridPoint,
  touch = false,
): RugResizeHit<T> | null {
  const EPS = 1e-6;
  let best: {
    data: T;
    handle: RugResizeHandlePoint;
    inside: boolean;
    handleDist: number;
    boundsDist: number;
    index: number;
  } | null = null;

  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    if (!candidate) continue;
    const handle = hitTestRugResizeHandle(candidate.bounds, point, touch);
    if (!handle) continue;
    const inside = boundsContainTile(candidate.bounds, point.gx, point.gz);
    const handleDist = distanceToHandle(candidate.bounds, handle, point);
    const boundsDist = distanceToBounds(candidate.bounds, point);

    const wins =
      !best ||
      (inside !== best.inside
        ? inside
        : Math.abs(handleDist - best.handleDist) > EPS
          ? handleDist < best.handleDist
          : Math.abs(boundsDist - best.boundsDist) > EPS
            ? boundsDist < best.boundsDist
            : handle.corner !== best.handle.corner
              ? handle.corner
              : index > best.index);

    if (wins) {
      best = { data: candidate.data, handle, inside, handleDist, boundsDist, index };
    }
  }
  return best ? { data: best.data, handle: best.handle } : null;
}

/** CSS resize cursor aligned with our fixed isometric projection (+gx down-right, +gz down-left). */
export function cursorForRugResize(edge: RugResizeEdge): string {
  const hasX = Boolean(edge.minX || edge.maxX);
  const hasZ = Boolean(edge.minZ || edge.maxZ);
  if (hasX && hasZ) {
    // Top (minX, minZ) and bottom (maxX, maxZ) vertices resize vertically; left/right corners resize horizontally.
    return (edge.minX && edge.minZ) || (edge.maxX && edge.maxZ) ? "ns-resize" : "ew-resize";
  }
  return hasX ? "nwse-resize" : "nesw-resize";
}

function clampInt(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(value)));
}

/** Computes the snapped integer carpet bounds while dragging one edge or corner. */
export function computeResizedRugBounds(
  start: GridBounds,
  edge: RugResizeEdge,
  pointer: GridPoint,
  maxSpan: number = RUG_MAX_SPAN,
): GridBounds {
  const minGx = edge.minX ? clampInt(pointer.gx, start.maxGx - maxSpan, start.maxGx - 1) : start.minGx;
  const maxGx = edge.maxX ? clampInt(pointer.gx, start.minGx + 1, start.minGx + maxSpan) : start.maxGx;
  const minGz = edge.minZ ? clampInt(pointer.gz, start.maxGz - maxSpan, start.maxGz - 1) : start.minGz;
  const maxGz = edge.maxZ ? clampInt(pointer.gz, start.minGz + 1, start.minGz + maxSpan) : start.maxGz;
  return { minGx, minGz, maxGx, maxGz };
}

export function rugBoundsEqual(a: GridBounds, b: GridBounds): boolean {
  return a.minGx === b.minGx && a.minGz === b.minGz && a.maxGx === b.maxGx && a.maxGz === b.maxGz;
}

/**
 * Workstations, whiteboards, and quest bells are project-functional furniture that must not drop
 * off their carpet during a resize; purely decorative props (`decor`) may freely sit off-carpet.
 */
export function isImportantProjectFurniture(kind: StationKind): boolean {
  return kind !== "decor" && kind !== "rug_pod";
}

/**
 * Collects every footprint cell of important project-related furniture currently resting inside
 * `currentBounds` of `carpet` (stations owned by this carpet's project, or unbound stations such as
 * a Quest Bell sitting on it). Resizing the carpet must keep all of these cells inside the new bounds.
 */
export function protectedCarpetStationCells(
  carpet: Pick<TownObject, "id" | "projectId">,
  currentBounds: GridBounds,
  objects: readonly TownObject[],
  furniture: FurnitureManifest,
): GridCoord[] {
  const cells: GridCoord[] = [];
  for (const obj of objects) {
    if (obj.id === carpet.id || !isImportantProjectFurniture(obj.kind)) continue;
    const belongsToCarpet =
      carpet.projectId !== null
        ? obj.projectId === carpet.projectId || obj.projectId === null
        : obj.projectId === null;
    if (!belongsToCarpet) continue;
    for (const cell of placementCells(furniture, obj)) {
      if (boundsContainTile(currentBounds, cell.gx + 0.5, cell.gz + 0.5)) {
        cells.push(cell);
      }
    }
  }
  return cells;
}

/** True when every currently-covered important project station cell remains inside `nextBounds`. */
export function rugResizeKeepsProtectedStations(
  nextBounds: GridBounds,
  protectedCells: readonly GridCoord[],
): boolean {
  return protectedCells.every((cell) => boundsContainTile(nextBounds, cell.gx + 0.5, cell.gz + 0.5));
}

/**
 * Consistent carpet station-protection rule shared by edge-handle resize, click-to-move, and
 * drag-to-redraw: pure translation (identical width and height) is always allowed, while any resize
 * must keep all currently-covered important project stations inside `nextBounds`.
 */
export function rugChangeDropsProtectedStations(
  prevBounds: GridBounds,
  nextBounds: GridBounds,
  protectedCells: readonly GridCoord[],
): boolean {
  if (protectedCells.length === 0) return false;
  const prevW = prevBounds.maxGx - prevBounds.minGx;
  const prevH = prevBounds.maxGz - prevBounds.minGz;
  const nextW = nextBounds.maxGx - nextBounds.minGx;
  const nextH = nextBounds.maxGz - nextBounds.minGz;
  if (prevW === nextW && prevH === nextH) return false;
  return !rugResizeKeepsProtectedStations(nextBounds, protectedCells);
}
