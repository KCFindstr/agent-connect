/**
 * Pure drop-landing policy for a released campus character (no renderer).
 *
 * A held character hangs above the floor; its contact shadow marks the release point. By default
 * (`walkOnDrop === false`, always enforced in production), releasing a character lands them directly
 * where dropped with zero walk animation:
 * - compatible station -> lands directly at that station's seat (optimistic until snapshot confirms);
 * - walkable floor -> lands directly at the release point and stays there;
 * - anything else (incompatible station, off the slab, cancelled) -> back where they stood before the drag.
 *
 * When the dev-only `walkOnDrop` switch is enabled, the character keeps their pre-drag position and
 * walks across the 3D room to the drop target so developers can inspect walking and 3D layering.
 */
import type { ObjectId, ProjectId, SeatId } from "@acr/shared-types";

import type { SeatPlacement } from "./furnitureGeometry";
import type { SeatHome } from "./sceneModel";
import type { CampusDropTarget, CharacterDragSource, GridBounds, GridPoint } from "./types";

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
  /** Where the character stood when picked up; cancelled and invalid drops put them back there. */
  originPoint?: GridPoint | null;
}

export interface DropTargetQuery {
  /** True when a 3D character is lifted above its floor shadow (`dragPoint` exists). */
  held: boolean;
  /** Floor coordinates beneath the character's feet (or pointer ground point when not held). */
  landing: GridPoint;
  /** Station sprite hit by the pointer ray (only used when `!held`, where pointer == ground point). */
  pointedObjectId: ObjectId | null;
  /** Station whose footprint contains `floor(landing)`. */
  belowObjectId: ObjectId | null;
  /** Nearest compatible station seat anchor within the normal snap radius. */
  nearestCompatibleSeatId: ObjectId | null;
  /** Nearest occupied/incompatible station seat anchor within a tight direct-hit radius. */
  nearestIncompatibleSeatId: ObjectId | null;
  /** Compatibility map for seatable stations (`true` = seatable by this character, `false` = occupied/foreign). */
  compat: ReadonlyMap<ObjectId, boolean> | null;
  /** True when `floor(landing)` is walkable floor and not occupied by blocking furniture. */
  floorOpen: boolean;
  /** Project pod rug containing `landing`, if any. */
  projectId: string | null;
}

/**
 * Resolves the drop target for a dragged character.
 *
 * When a 3D character is lifted (`held === true`), its feet shadow (`landing`) sits well below the
 * mouse pointer on screen; targeting strictly by `landing` prevents tall/dimmed furniture sprites
 * behind the character's head from hijacking an open-floor drop and falsely reporting that another
 * desk is occupied. Compatible nearby seats also take precedence over incompatible neighbors.
 */
export function resolveDropTarget(query: DropTargetQuery): CampusDropTarget {
  const { compat, landing } = query;
  if (!query.held && query.pointedObjectId !== null && compat?.has(query.pointedObjectId)) {
    return {
      kind: "station",
      objectId: query.pointedObjectId,
      compatible: compat.get(query.pointedObjectId) ?? false,
    };
  }
  if (query.belowObjectId !== null && compat?.has(query.belowObjectId)) {
    return {
      kind: "station",
      objectId: query.belowObjectId,
      compatible: compat.get(query.belowObjectId) ?? false,
    };
  }
  if (query.nearestCompatibleSeatId !== null && compat?.get(query.nearestCompatibleSeatId) === true) {
    return { kind: "station", objectId: query.nearestCompatibleSeatId, compatible: true };
  }
  if (query.nearestIncompatibleSeatId !== null && compat?.has(query.nearestIncompatibleSeatId)) {
    return {
      kind: "station",
      objectId: query.nearestIncompatibleSeatId,
      compatible: compat.get(query.nearestIncompatibleSeatId) ?? false,
    };
  }
  if (!query.floorOpen) return { kind: "none" };
  return {
    kind: "floor",
    gx: Math.floor(landing.gx),
    gz: Math.floor(landing.gz),
    projectId: query.projectId,
  };
}

/** The seat a drag carries (campus pick-up or dock card); preview and release must agree on it. */
export function characterDragSeatId(source: CharacterDragSource | null): SeatId | null {
  if (!source) return null;
  return source.kind === "campus" ? source.seatId : source.payload.seatId ?? null;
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
  const fallbackPoint = mode === "direct" && ctx.originPoint ? { ...ctx.originPoint } : ctx.freeFloor(release);
  return { point: fallbackPoint, home: null, mode };
}

/**
 * The drop target to report once occupancy may have shifted a floor landing to a neighbouring tile:
 * the tile and project carpet she actually landed on (`projectAt` is the floor-targeting rug test).
 * Station, cancelled and unshifted drops come back unchanged.
 */
export function landedDropTarget(
  target: CampusDropTarget,
  landing: DragLanding | null,
  projectAt: (point: GridPoint) => ProjectId | null,
): CampusDropTarget {
  if (target.kind !== "floor" || landing?.home?.kind !== "floor") return target;
  const gx = Math.floor(landing.point.gx);
  const gz = Math.floor(landing.point.gz);
  if (gx === target.gx && gz === target.gz) return target;
  return { kind: "floor", gx, gz, projectId: projectAt(landing.point) };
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
