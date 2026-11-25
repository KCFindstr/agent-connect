/**
 * Pure snapshot → scene model derivation (no Pixi): indexing, default room synthesis, rig family
 * resolution, Project Pod layouts (rug region, Guild Table, cable chain) and seat homes.
 */
import type {
  CampusSnapshot,
  DerivedAnimationState,
  GridCoord,
  ObjectId,
  ProjectId,
  ProjectPod,
  SeatId,
  SeatInstance,
  SeatRuntimeSnapshot,
  TownObject,
  TownTile,
} from "@agc/shared-types";

import { resolvePortraitFamily } from "../ui";
import { DEFAULT_ROOM_TILES, SEATABLE_STATION_KINDS } from "./constants";
import {
  buildOccupancy,
  itemCells,
  resolveItemSpec,
  seatPlacementFor,
  type Occupancy,
  type SeatPlacement,
} from "./furnitureGeometry";
import { boundsOfCells, cellKey } from "./IsoMath";
import { parseHexColor } from "./palette";
import type { FurnitureManifest, GridBounds, GridPoint, RigManifest } from "./types";

export interface SceneIndex {
  snapshot: CampusSnapshot | null;
  tiles: readonly TownTile[];
  walkable: ReadonlySet<string>;
  bounds: GridBounds;
  objects: readonly TownObject[];
  objectsById: ReadonlyMap<ObjectId, TownObject>;
  seats: readonly SeatInstance[];
  seatsById: ReadonlyMap<SeatId, SeatInstance>;
  runtimesBySeat: ReadonlyMap<SeatId, SeatRuntimeSnapshot>;
  podsById: ReadonlyMap<ProjectId, ProjectPod>;
  seatByObjectId: ReadonlyMap<ObjectId, SeatId>;
}

/** A cozy default Guildhouse: honey-oak hall with a cream-stone terrace along the front. */
export function createDefaultRoomTiles(): TownTile[] {
  const tiles: TownTile[] = [];
  for (let gx = 0; gx < DEFAULT_ROOM_TILES.width; gx += 1) {
    for (let gz = 0; gz < DEFAULT_ROOM_TILES.depth; gz += 1) {
      const terrace = gx >= DEFAULT_ROOM_TILES.width - 2 || gz >= DEFAULT_ROOM_TILES.depth - 2;
      tiles.push({ gx, gz, tileKind: terrace ? "stone" : "wood", variant: null });
    }
  }
  return tiles;
}

export function computeTileBounds(tiles: readonly TownTile[]): GridBounds {
  return boundsOfCells(tiles) ?? { minGx: 0, minGz: 0, maxGx: DEFAULT_ROOM_TILES.width, maxGz: DEFAULT_ROOM_TILES.depth };
}

export function indexScene(snapshot: CampusSnapshot | null): SceneIndex {
  const tiles = snapshot && snapshot.tiles.length > 0 ? snapshot.tiles : createDefaultRoomTiles();
  const objects = snapshot?.objects ?? [];
  const seats = (snapshot?.seats ?? []).filter((seat) => seat.lifecycleState !== "retired");
  const seatByObjectId = new Map<ObjectId, SeatId>();
  for (const seat of seats) {
    if (seat.seatObjectId) seatByObjectId.set(seat.seatObjectId, seat.seatId);
  }
  return {
    snapshot,
    tiles,
    walkable: new Set(tiles.map((t) => cellKey(t.gx, t.gz))),
    bounds: computeTileBounds(tiles),
    objects,
    objectsById: new Map(objects.map((o) => [o.id, o])),
    seats,
    seatsById: new Map(seats.map((s) => [s.seatId, s])),
    runtimesBySeat: new Map((snapshot?.runtimes ?? []).map((r) => [r.seatId, r])),
    podsById: new Map((snapshot?.projects ?? []).map((p) => [p.id, p])),
    seatByObjectId,
  };
}

function hashString(value: string): number {
  let h = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Map a `canonicalModelFamily` onto a rig in `rigs.json` (deterministic for unknown families). */
export function resolveRigFamily(modelFamily: string, rigs: RigManifest): string {
  const keys = Object.keys(rigs.characters);
  const portrait = resolvePortraitFamily(modelFamily);
  if (portrait && rigs.characters[portrait]) return portrait;
  return keys[hashString(modelFamily) % Math.max(1, keys.length)] ?? "gemini";
}

export function seatAnimationState(index: SceneIndex, seatId: SeatId): DerivedAnimationState {
  const seat = index.seatsById.get(seatId);
  if (seat?.userPaused) return "idle_sleeping";
  return index.runtimesBySeat.get(seatId)?.derivedAnimation ?? "idle_sleeping";
}

// ── Project Pods ────────────────────────────────────────────────────────────

export const POD_RUG_MARGIN = 0.35;

export interface PodLayout {
  projectId: ProjectId;
  accentColor: number;
  shapeGlyph: string;
  /** Continuous rug rectangle on the floor plane. */
  rug: GridBounds;
  center: GridPoint;
  /** Free tile hosting the Pod Guild Table (Project-Talk), if one fits. */
  tableTile: GridCoord | null;
  /** Desks wired together by the glowing cable bridge, in chain order. */
  deskChain: readonly ObjectId[];
}

function nearestNeighbourChain(objects: readonly TownObject[]): ObjectId[] {
  const remaining = [...objects].sort((a, b) => a.gx + a.gz - (b.gx + b.gz) || a.gz - b.gz);
  const chain: TownObject[] = [];
  let current = remaining.shift();
  while (current) {
    chain.push(current);
    let bestIndex = -1;
    let bestDist = Infinity;
    remaining.forEach((candidate, index) => {
      const d = Math.hypot(candidate.gx - (current?.gx ?? 0), candidate.gz - (current?.gz ?? 0));
      if (d < bestDist) {
        bestDist = d;
        bestIndex = index;
      }
    });
    current = bestIndex >= 0 ? remaining.splice(bestIndex, 1)[0] : undefined;
  }
  return chain.map((o) => o.id);
}

function findTableTile(rug: GridBounds, occupancy: Occupancy, walkable: ReadonlySet<string>, reserved: Set<string>): GridCoord | null {
  const cx = (rug.minGx + rug.maxGx) / 2;
  const cz = (rug.minGz + rug.maxGz) / 2;
  let best: GridCoord | null = null;
  let bestDist = Infinity;
  for (let gx = Math.floor(rug.minGx) - 1; gx <= Math.ceil(rug.maxGx); gx += 1) {
    for (let gz = Math.floor(rug.minGz) - 1; gz <= Math.ceil(rug.maxGz); gz += 1) {
      const key = cellKey(gx, gz);
      if (!walkable.has(key) || occupancy.has(key) || reserved.has(key)) continue;
      const d = Math.hypot(gx + 0.5 - cx, gz + 0.5 - cz);
      if (d < bestDist) {
        bestDist = d;
        best = { gx, gz };
      }
    }
  }
  return best;
}

export function computePodLayouts(index: SceneIndex, furniture: FurnitureManifest): PodLayout[] {
  const occupancy = buildOccupancy(index.objects, furniture);
  const reserved = new Set<string>();
  const layouts: PodLayout[] = [];
  const pods = [...index.podsById.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  for (const pod of pods) {
    const podObjects = index.objects.filter((o) => o.projectId === pod.id);
    const cells = podObjects.flatMap((o) => {
      const item = resolveItemSpec(furniture, o.kind, o.assetId);
      return item ? itemCells(item, o.gx, o.gz, o.rot) : [{ gx: o.gx, gz: o.gz }];
    });
    const cellBounds = boundsOfCells(cells);
    if (!cellBounds) continue;
    const rug: GridBounds = {
      minGx: Math.max(index.bounds.minGx, cellBounds.minGx - POD_RUG_MARGIN),
      minGz: Math.max(index.bounds.minGz, cellBounds.minGz - POD_RUG_MARGIN),
      maxGx: Math.min(index.bounds.maxGx, cellBounds.maxGx + POD_RUG_MARGIN),
      maxGz: Math.min(index.bounds.maxGz, cellBounds.maxGz + POD_RUG_MARGIN),
    };
    const tableTile = findTableTile(rug, occupancy, index.walkable, reserved);
    if (tableTile) reserved.add(cellKey(tableTile.gx, tableTile.gz));
    layouts.push({
      projectId: pod.id,
      accentColor: parseHexColor(pod.accentColor) ?? 0xc99342,
      shapeGlyph: pod.shapeGlyph,
      rug,
      center: { gx: (rug.minGx + rug.maxGx) / 2, gz: (rug.minGz + rug.maxGz) / 2 },
      tableTile,
      deskChain: nearestNeighbourChain(podObjects.filter((o) => o.kind === "coding_desk" || o.kind === "browser_bay")),
    });
  }
  return layouts;
}

// ── Seat homes & compatibility ─────────────────────────────────────────────

export interface SeatHome {
  point: GridPoint;
  placement: SeatPlacement | null;
  objectId: ObjectId | null;
}

const LOUNGE_RING_SLOTS = 6;

export function computeSeatHome(
  seat: SeatInstance,
  index: SceneIndex,
  furniture: FurnitureManifest,
  podLayouts: ReadonlyMap<ProjectId, PodLayout>,
  loungeSlot: number,
): SeatHome {
  const obj = seat.seatObjectId ? index.objectsById.get(seat.seatObjectId) : undefined;
  if (obj) {
    const item = resolveItemSpec(furniture, obj.kind, obj.assetId);
    const placement = item ? seatPlacementFor(item, obj) : null;
    if (placement) return { point: placement.point, placement, objectId: obj.id };
  }
  const layout = podLayouts.get(seat.projectId);
  if (layout?.tableTile) {
    const angle = (loungeSlot % LOUNGE_RING_SLOTS) * ((Math.PI * 2) / LOUNGE_RING_SLOTS) + Math.PI / 6;
    return {
      point: { gx: layout.tableTile.gx + 0.5 + Math.cos(angle) * 0.95, gz: layout.tableTile.gz + 0.5 + Math.sin(angle) * 0.95 },
      placement: null,
      objectId: null,
    };
  }
  const tiles = index.tiles;
  const tile = tiles[hashString(seat.seatId) % Math.max(1, tiles.length)];
  return { point: { gx: (tile?.gx ?? 2) + 0.5, gz: (tile?.gz ?? 2) + 0.5 }, placement: null, objectId: null };
}

/** Can `seat` (or a fresh dock character when `seat` is null) be seated at `objectId`? */
export function isStationCompatible(
  index: SceneIndex,
  furniture: FurnitureManifest,
  objectId: ObjectId,
  seat: SeatInstance | null,
): boolean {
  const obj = index.objectsById.get(objectId);
  if (!obj || !SEATABLE_STATION_KINDS.has(obj.kind)) return false;
  const item = resolveItemSpec(furniture, obj.kind, obj.assetId);
  if (!item?.layers.seat) return false;
  const occupant = index.seatByObjectId.get(objectId);
  if (occupant && occupant !== seat?.seatId) return false;
  if (seat && obj.projectId && obj.projectId !== seat.projectId) return false;
  return true;
}
