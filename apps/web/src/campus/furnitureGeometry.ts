/**
 * Pure furniture geometry derived from `furniture.json`: item resolution, rotated footprints,
 * per-direction art, seat anchors, vertical-strip depth, Project Carpet bounds and placement
 * validation.
 *
 * Orientation notes (verified against the WebP art):
 * - Footprint cell `(0,0)` is the anchor tile holding the station body; for 2-tile stations the
 *   second cell lies toward the seat (`rotOffset(1, 0, rot)`), exactly like the PoC chair offset.
 * - Rotatable stations ship grid-locked art per axial direction (`rotations`): SE / NW are drawn,
 *   SW / NE mirror them (`flipX`), and their strip `tileAnchor`s are already oriented.
 * - Legacy single-view props are authored for rot 1; rot 0/2 mirror them horizontally.
 */
import type { GridCoord, ObjectId, StationKind, TownObject } from "@acr/shared-types";

import { STATION_ITEM_BY_KIND } from "./constants";
import { cellKey, cellsOfBounds, footprintCells, normalizeRot, rotOffset } from "./IsoMath";
import type {
  BuildBlockedReason,
  ChairDrawOrder,
  FootprintSpec,
  FurnitureItemSpec,
  FurnitureLayerSpec,
  FurnitureManifest,
  FurnitureRotationSpec,
  GridBounds,
  GridPoint,
  RotationKey,
  TileAnchorOffset,
  TileSpec,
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
  rug_pod: "none",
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

/** Grid-locked art authored for one axial direction (`null` for non-rotatable props). */
export function rotationSpecFor(item: FurnitureItemSpec, rot: number): FurnitureRotationSpec | null {
  return item.rotations?.[rotationKey(rot)] ?? null;
}

/** Drawable art of an item at one rotation. */
export interface FurnitureArt {
  front: FurnitureLayerSpec | null;
  /** Chair layer, drawn at the seat anchor. */
  back: FurnitureLayerSpec | null;
  /** `-1` mirrors the art horizontally around its pivot. */
  mirror: 1 | -1;
  /** Strip `tileAnchor`s are authored for this rotation already and must not be rotated again. */
  preRotated: boolean;
  chairDrawOrder: ChairDrawOrder | null;
}

/**
 * Per-direction art wins whenever the pack authors it and mirrors strictly by `flipX` (`0=SE` and
 * `2=NW` draw as authored, `1=SW` and `3=NE` flip); legacy single-view items mirror on even rotations.
 */
export function resolveFurnitureArt(item: FurnitureItemSpec, rot: number): FurnitureArt {
  const spec = rotationSpecFor(item, rot);
  if (spec) {
    return {
      front: spec.frontLayer,
      back: spec.backLayer,
      mirror: spec.flipX ? -1 : 1,
      preRotated: true,
      chairDrawOrder: spec.chairDrawOrder,
    };
  }
  return {
    front: item.layers.front,
    back: item.layers.back,
    mirror: normalizeRot(rot) % 2 === 0 ? -1 : 1,
    preRotated: false,
    chairDrawOrder: null,
  };
}

/** Centre of the anchor tile: the ground pivot of an item's front layer. */
export function itemAnchorPoint(gx: number, gz: number): GridPoint {
  return { gx: gx + 0.5, gz: gz + 0.5 };
}

/** Tile whose depth a vertical strip inherits (legacy strip anchors rotate with the item). */
export function stripDepthTile(gx: number, gz: number, strip: VerticalStrip, rot: number, art: FurnitureArt): GridCoord {
  const { dx, dz } = strip.tileAnchor;
  const o = art.preRotated ? { x: dx, z: dz } : rotOffset(dx, dz, rot);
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
  /** Open floor on the camera side of the station where the Lead's mini-chibis gather. */
  crewOrigin: GridPoint;
  workStyle: WorkStyle;
  stationKind: StationKind;
}

interface SeatSpec {
  anchor: TileAnchorOffset;
  isBack: boolean;
  facing: 1 | -1;
  sitOffsetPx: { dx: number; dy: number };
  chaired: boolean;
}

const NO_SIT_OFFSET = Object.freeze({ dx: 0, dy: 0 });

/** A direction's own seat when the pack authors per-direction art (authoritative), else the legacy seat. */
function seatSpecFor(item: FurnitureItemSpec, rot: number): SeatSpec | null {
  const spec = rotationSpecFor(item, rot);
  if (spec) {
    const { seatAnchorGrid, sitFacing } = spec;
    if (!seatAnchorGrid || !sitFacing) return null;
    return {
      anchor: seatAnchorGrid,
      isBack: sitFacing.isBack,
      facing: sitFacing.facing,
      sitOffsetPx: spec.sitOffsetPx ?? NO_SIT_OFFSET,
      chaired: spec.backLayer !== null,
    };
  }
  const seat = item.layers.seat;
  if (!seat) return null;
  const anchor = seat.anchorByRotation[rotationKey(rot)];
  return { anchor, isBack: anchor.isBack, facing: anchor.facing, sitOffsetPx: seat.sitOffsetPx, chaired: item.layers.back !== null };
}

export function seatPlacementFor(
  item: FurnitureItemSpec,
  obj: Pick<TownObject, "gx" | "gz" | "rot" | "kind">,
): SeatPlacement | null {
  const seat = seatSpecFor(item, obj.rot);
  if (!seat) return null;
  const origin = itemAnchorPoint(obj.gx, obj.gz);
  const point = { gx: origin.gx + seat.anchor.dx, gz: origin.gz + seat.anchor.dz };
  return {
    point,
    isBack: seat.isBack,
    facing: seat.facing,
    sitOffsetPx: { x: seat.sitOffsetPx.dx, y: seat.sitOffsetPx.dy },
    seatedPose: seat.chaired,
    // A front-3/4 sitter works behind the station: mirror the seat through it onto the camera side.
    crewOrigin: seat.isBack ? point : { gx: 2 * origin.gx - point.gx, gz: 2 * origin.gz - point.gz },
    workStyle: workStyleFor(obj.kind),
    stationKind: obj.kind,
  };
}

/** Painter-sum margin (tiles) that keeps a station's front strictly on its side of the sitter. */
const SEAT_DEPTH_FENCE = 1 / 16;

/**
 * Depth bias of one front-layer strip keyed at `tile`, fenced against the station's sitter so the
 * authored stacking always holds: a back-3/4 sitter faces the station (its front sorts strictly
 * behind them), a front-3/4 sitter faces the camera from behind it (its front sorts strictly ahead).
 */
export function frontStripBias(tile: GridCoord, bias: number, seat: SeatPlacement | null): number {
  if (!seat) return bias;
  const headroom = seat.point.gx + seat.point.gz - (tile.gx + tile.gz + 1);
  return seat.isBack ? Math.min(bias, headroom - SEAT_DEPTH_FENCE) : Math.max(bias, headroom + SEAT_DEPTH_FENCE);
}

/** Foreground (+gx / +gz, camera side) offsets from a `crewOrigin`, one per visible mini-chibi. */
const CREW_SLOT_OFFSETS: ReadonlyArray<readonly [number, number]> = [
  [0.32, 0.92],
  [0.92, 0.36],
  [0.78, 0.95],
  [-0.12, 1.18],
  [1.15, 0.08],
  [0.28, 1.38],
];

export function crewSlotPoint(origin: GridPoint, slot: number): GridPoint {
  const [dx, dz] = CREW_SLOT_OFFSETS[slot % CREW_SLOT_OFFSETS.length] ?? [0, 0];
  return { gx: origin.gx + dx, gz: origin.gz + dz };
}

export function crewSlotPoints(origin: GridPoint): GridPoint[] {
  return CREW_SLOT_OFFSETS.map((_, slot) => crewSlotPoint(origin, slot));
}

// ── Project Carpets ─────────────────────────────────────────────────────────

/** Stored carpet fallback matching `acr_core::sqlite::world::extract_rug_bounds` & `projectWorkspaces`. */
const DEFAULT_STORED_RUG_FOOTPRINT: FootprintSpec = Object.freeze({ w: 4, h: 4 });
/** Fresh Build Mode draft fallback when the pack manifest omits a `rug_pod` footprint. */
const DEFAULT_DRAFT_RUG_FOOTPRINT: FootprintSpec = Object.freeze({ w: 2, h: 2 });
/** Same span limit as the daemon's `ProjectWorkspaceSummary.rugBounds`. */
const RUG_MAX_SPAN = 32;

/** The pack's Project Carpet art (`tiles.rug_pod`, else its first `rug` tile). */
export function rugTileSpec(furniture: FurnitureManifest): TileSpec | null {
  return furniture.tiles.rug_pod ?? Object.values(furniture.tiles).find((tile) => tile.kind === "rug") ?? null;
}

/** Footprint used when placing a brand-new Project Carpet in Build Mode (persisted explicitly on commit). */
export function draftRugFootprint(furniture: FurnitureManifest): FootprintSpec {
  return rugTileSpec(furniture)?.footprint ?? DEFAULT_DRAFT_RUG_FOOTPRINT;
}

function rugSpan(metadata: Readonly<Record<string, unknown>>, key: "w" | "h", alias: "width" | "height"): number | null {
  const raw = metadata[key] ?? metadata[alias];
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 1 && raw <= RUG_MAX_SPAN ? raw : null;
}

/**
 * Floor rectangle of a stored Project Carpet anchored at its `(gx, gz)` corner: `metadata.w × h`,
 * else the daemon's canonical `4 × 4` stored-carpet default. Quarter turns (`1=SW`, `3=NE`) swap axes.
 */
export function rugBounds(
  rug: Pick<TownObject, "gx" | "gz" | "rot" | "metadata">,
  _furniture: FurnitureManifest,
  fallback: FootprintSpec = DEFAULT_STORED_RUG_FOOTPRINT,
): GridBounds {
  const w = rugSpan(rug.metadata, "w", "width") ?? fallback.w;
  const h = rugSpan(rug.metadata, "h", "height") ?? fallback.h;
  const quarterTurn = normalizeRot(rug.rot) % 2 === 1;
  return { minGx: rug.gx, minGz: rug.gz, maxGx: rug.gx + (quarterTurn ? h : w), maxGz: rug.gz + (quarterTurn ? w : h) };
}

type PlacedShape = Pick<TownObject, "kind" | "assetId" | "gx" | "gz" | "rot" | "metadata">;

/** Cells an object (or a Build Mode draft) covers: a carpet spans its rug, furniture its rotated footprint. */
export function placementCells(furniture: FurnitureManifest, shape: PlacedShape): GridCoord[] {
  if (shape.kind === "rug_pod") return cellsOfBounds(rugBounds(shape, furniture));
  const item = resolveItemSpec(furniture, shape.kind, shape.assetId);
  return item ? itemCells(item, shape.gx, shape.gz, shape.rot) : [{ gx: shape.gx, gz: shape.gz }];
}

// ── Occupancy & placement validation ───────────────────────────────────────

export type Occupancy = ReadonlyMap<string, ObjectId>;

/** Cells claimed by solid furniture. Project Carpets lie underneath: they never block a placement. */
export function buildOccupancy(
  objects: Iterable<TownObject>,
  furniture: FurnitureManifest,
  excludeObjectId: ObjectId | null = null,
): Map<string, ObjectId> {
  const occupancy = new Map<string, ObjectId>();
  for (const obj of objects) {
    if (obj.id === excludeObjectId || obj.kind === "rug_pod") continue;
    for (const cell of placementCells(furniture, obj)) occupancy.set(cellKey(cell.gx, cell.gz), obj.id);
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
