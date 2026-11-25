/**
 * Pure furniture geometry derived from `furniture.json`: item resolution, rotated footprints,
 * seat anchors, vertical-strip depth tiles, art mirroring and placement validation.
 *
 * Orientation notes (verified against the WebP art):
 * - Footprint cell `(0,0)` is the anchor tile holding the station body; for 2-tile stations the
 *   second cell lies toward the seat (`rotOffset(1, 0, rot)`), exactly like the PoC chair offset.
 * - The art is authored for rot 1 (desk kneehole + chair facing +gz); rot 0/2 mirror it
 *   horizontally so the silhouette follows the rotated long axis.
 */
import type { GridCoord, ObjectId, StationKind, TownObject } from "@agc/shared-types";

import { STATION_ITEM_BY_KIND } from "./constants";
import { cellKey, footprintCells, normalizeRot, rotOffset } from "./IsoMath";
import type {
  BuildBlockedReason,
  FootprintSpec,
  FurnitureItemSpec,
  FurnitureManifest,
  GridPoint,
  RotationKey,
  Vec2,
  VerticalStrip,
} from "./types";

export type WorkStyle = "typing" | "sketching" | "reading" | "writing" | "none";

const WORK_STYLE_BY_KIND: Readonly<Record<StationKind, WorkStyle>> = {
  coding_desk: "typing",
  browser_bay: "typing",
  drawing_corner: "sketching",
  research_nook: "reading",
  guild_whiteboard: "writing",
  quest_bell: "none",
  decor: "none",
};

export function workStyleFor(kind: StationKind): WorkStyle {
  return WORK_STYLE_BY_KIND[kind];
}

export function rotationKey(rot: number): RotationKey {
  const r = normalizeRot(rot);
  return r === 1 ? "1" : r === 2 ? "2" : r === 3 ? "3" : "0";
}

/** `assetId` first, then the default item for the station kind. */
export function resolveItemSpec(
  furniture: FurnitureManifest,
  kind: StationKind,
  assetId: string,
): FurnitureItemSpec | null {
  return furniture.items[assetId] ?? furniture.items[STATION_ITEM_BY_KIND[kind]] ?? null;
}

export function baseFootprint(item: FurnitureItemSpec): FootprintSpec {
  return item.footprintsByRotation["0"] ?? item.footprint;
}

export function itemCells(item: FurnitureItemSpec, gx: number, gz: number, rot: number): GridCoord[] {
  const base = baseFootprint(item);
  return footprintCells({ gx, gz }, base.w, base.h, rot);
}

export function isArtMirrored(rot: number): boolean {
  return normalizeRot(rot) % 2 === 0;
}

/** Centre of the anchor tile — the ground pivot of an item's front layer. */
export function itemAnchorPoint(gx: number, gz: number): GridPoint {
  return { gx: gx + 0.5, gz: gz + 0.5 };
}

/** Tile whose depth a vertical strip inherits (strip `tileAnchor` rotated with the item). */
export function stripDepthTile(gx: number, gz: number, strip: VerticalStrip, rot: number): GridCoord {
  const o = rotOffset(strip.tileAnchor.dx, strip.tileAnchor.dz, rot);
  return { gx: gx + Math.round(o.x), gz: gz + Math.round(o.z) };
}

export interface SeatPlacement {
  /** Seat anchor on the floor plane (character feet). */
  point: GridPoint;
  isBack: boolean;
  facing: 1 | -1;
  /** Screen-space sit lift (world px). */
  sitOffsetPx: Vec2;
  /** Station has a chair layer → legs fold into a seated pose. */
  seatedPose: boolean;
  workStyle: WorkStyle;
  stationKind: StationKind;
}

export function seatPlacementFor(
  item: FurnitureItemSpec,
  obj: Pick<TownObject, "gx" | "gz" | "rot" | "kind">,
): SeatPlacement | null {
  const seat = item.layers.seat;
  if (!seat) return null;
  const anchor = seat.anchorByRotation[rotationKey(obj.rot)];
  const origin = itemAnchorPoint(obj.gx, obj.gz);
  return {
    point: { gx: origin.gx + anchor.dx, gz: origin.gz + anchor.dz },
    isBack: anchor.isBack,
    facing: anchor.facing,
    sitOffsetPx: { x: seat.sitOffsetPx.dx, y: seat.sitOffsetPx.dy },
    seatedPose: item.layers.back !== null,
    workStyle: workStyleFor(obj.kind),
    stationKind: obj.kind,
  };
}

// ── Occupancy & placement validation ───────────────────────────────────────

export type Occupancy = ReadonlyMap<string, ObjectId>;

export function buildOccupancy(
  objects: Iterable<TownObject>,
  furniture: FurnitureManifest,
  excludeObjectId: ObjectId | null = null,
): Map<string, ObjectId> {
  const occupancy = new Map<string, ObjectId>();
  for (const obj of objects) {
    if (obj.id === excludeObjectId) continue;
    const item = resolveItemSpec(furniture, obj.kind, obj.assetId);
    if (!item) continue;
    for (const cell of itemCells(item, obj.gx, obj.gz, obj.rot)) occupancy.set(cellKey(cell.gx, cell.gz), obj.id);
  }
  return occupancy;
}

export function validatePlacement(
  cells: readonly GridCoord[],
  occupancy: Occupancy,
  walkable: ReadonlySet<string>,
): { valid: boolean; blockedReason: BuildBlockedReason | null } {
  for (const cell of cells) {
    const key = cellKey(cell.gx, cell.gz);
    if (!walkable.has(key)) return { valid: false, blockedReason: "out_of_bounds" };
    if (occupancy.has(key)) return { valid: false, blockedReason: "occupied" };
  }
  return { valid: true, blockedReason: null };
}
