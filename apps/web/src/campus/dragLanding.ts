/**
 * Pure drop-landing policy for a released campus character (no renderer).
 *
 * A held character hangs above the floor; its contact shadow marks the release point. By default
 * (`walkOnDrop === false`, always enforced in production), releasing a character lands them directly
 * where dropped with zero walk animation:
 * - compatible station -> lands directly at that station's seat (optimistic until snapshot confirms);
 * - walkable floor -> lands directly at the release point and stays there;
 * - anything else (incompatible station, off the slab, cancelled) -> restores their current home.
 *
 * When the dev-only `walkOnDrop` switch is enabled, the character keeps their pre-drag position and
 * walks across the 3D room to the drop target so developers can inspect walking and 3D layering.
 */
import type { ObjectId } from "@acr/shared-types";

import type { SeatPlacement } from "./furnitureGeometry";
import type { SeatHome } from "./sceneModel";
import type { CampusDropTarget, GridBounds, GridPoint } from "./types";

/** Where a released character touches down and whether it lands directly or walks there. */
export interface DragLanding {
  /** Floor point the character lands on (or walks toward when `mode === "walk"`). */
  point: GridPoint;
  /** Home to adopt after release, or `null` to restore the snapshot home. */
  home: { home: SeatHome; kind: "station" | "floor" } | null;
  /** `"direct"` lands immediately with zero walk animation; `"walk"` walks from pre-drag position. */
  mode: "direct" | "walk";
}

export interface LandingContext {
  /** Seat anchor of a placed station (`null` when it has none). */
  seatOf(objectId: ObjectId): SeatPlacement | null;
  /** `point` itself when it is free walkable floor, else the nearest free floor point. */
  freeFloor(point: GridPoint): GridPoint;
  /** Dev-only toggle: play a walk animation from the pre-drag spot to the drop destination. */
  walkOnDrop: boolean;
  /** Seat's existing snapshot home point, used to cleanly restore cancelled/invalid drops. */
  currentHomePoint?: GridPoint | null;
}

export function planDragLanding(target: CampusDropTarget, release: GridPoint, ctx: LandingContext): DragLanding {
  const mode: DragLanding["mode"] = ctx.walkOnDrop ? "walk" : "direct";
  if (target.kind === "station" && target.compatible) {
    const placement = ctx.seatOf(target.objectId);
    if (placement) {
      return {
        point: placement.point,
        home: { home: { point: placement.point, placement, objectId: target.objectId }, kind: "station" },
        mode,
      };
    }
  }
  if (target.kind === "floor") {
    const point = ctx.freeFloor(release);
    return {
      point,
      home: { home: { point, placement: null, objectId: null }, kind: "floor" },
      mode,
    };
  }
  const fallbackPoint = mode === "direct" && ctx.currentHomePoint ? { ...ctx.currentHomePoint } : ctx.freeFloor(release);
  return { point: fallbackPoint, home: null, mode };
}

/**
 * `point` when its tile is free, else the centre of the nearest free tile among `tiles`; with no free
 * tile at all, `point` clamped half a tile inside `bounds`.
 */
export function nearestFreeFloorPoint(
  point: GridPoint,
  tiles: Iterable<{ gx: number; gz: number }>,
  isFree: (gx: number, gz: number) => boolean,
  bounds: GridBounds,
): GridPoint {
  if (isFree(Math.floor(point.gx), Math.floor(point.gz))) return { ...point };
  let best: GridPoint | null = null;
  let bestDist = Infinity;
  for (const tile of tiles) {
    if (!isFree(tile.gx, tile.gz)) continue;
    const d = Math.hypot(tile.gx + 0.5 - point.gx, tile.gz + 0.5 - point.gz);
    if (d < bestDist) {
      bestDist = d;
      best = { gx: tile.gx + 0.5, gz: tile.gz + 0.5 };
    }
  }
  if (best) return best;
  const clampAxis = (v: number, lo: number, hi: number): number => Math.min(Math.max(v, lo + 0.5), Math.max(lo + 0.5, hi - 0.5));
  return { gx: clampAxis(point.gx, bounds.minGx, bounds.maxGx), gz: clampAxis(point.gz, bounds.minGz, bounds.maxGz) };
}
