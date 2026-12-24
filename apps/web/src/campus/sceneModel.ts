/**
 * Pure snapshot -> scene model derivation (no renderer): indexing, default room synthesis, rig family
 * resolution, Project Pod layouts (rug region, cable chain) and seat homes.
 */
import type {
  CampusSnapshot,
  DerivedAnimationState,
  ObjectId,
  ProjectId,
  ProjectPod,
  SeatId,
  SeatInstance,
  SeatRuntimeSnapshot,
  TownObject,
  TownTile,
} from "@acr/shared-types";

import { compareUtf8Bytes } from "../services/projectWorkspaces";
import { resolvePortraitFamily } from "../ui";
import { DEFAULT_ROOM_TILES, SEATABLE_STATION_KINDS } from "./constants";
import {
  placementCells,
  resolveItemSpec,
  rugBounds,
  seatPlacementFor,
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
      tiles.push({ gx, gz, tileKind: terrace ? "tile_stone" : "tile_wood", variant: null });
    }
  }
  return tiles;
}

/** Bounds covering all floor tiles AND every object's full rotated footprint/rug so nothing is clipped (P2 #3). */
export function computeTileBounds(
  tiles: readonly TownTile[],
  objects: readonly TownObject[] = [],
  furniture?: FurnitureManifest,
): GridBounds {
  const base = boundsOfCells(tiles);
  let minGx = base?.minGx ?? Infinity;
  let minGz = base?.minGz ?? Infinity;
  let maxGx = base?.maxGx ?? -Infinity;
  let maxGz = base?.maxGz ?? -Infinity;
  for (const obj of objects) {
    if (obj.kind === "rug_pod") {
      const rb = rugBounds(obj);
      minGx = Math.min(minGx, rb.minGx);
      minGz = Math.min(minGz, rb.minGz);
      maxGx = Math.max(maxGx, rb.maxGx);
      maxGz = Math.max(maxGz, rb.maxGz);
    } else if (furniture) {
      for (const cell of placementCells(furniture, obj)) {
        minGx = Math.min(minGx, cell.gx);
        minGz = Math.min(minGz, cell.gz);
        maxGx = Math.max(maxGx, cell.gx + 1);
        maxGz = Math.max(maxGz, cell.gz + 1);
      }
    } else {
      minGx = Math.min(minGx, obj.gx);
      minGz = Math.min(minGz, obj.gz);
      maxGx = Math.max(maxGx, obj.gx + 1);
      maxGz = Math.max(maxGz, obj.gz + 1);
    }
  }
  if (!Number.isFinite(minGx)) {
    return { minGx: 0, minGz: 0, maxGx: DEFAULT_ROOM_TILES.width, maxGz: DEFAULT_ROOM_TILES.depth };
  }
  return { minGx, minGz, maxGx, maxGz };
}

export function indexScene(snapshot: CampusSnapshot | null, furniture?: FurnitureManifest): SceneIndex {
  const rawTiles = snapshot && snapshot.tiles.length > 0 ? snapshot.tiles : createDefaultRoomTiles();
  // Canonical coordinate sort makes fallback seat-home hashing 100% independent of tile insertion order.
  const tiles = [...rawTiles].sort((a, b) => a.gz - b.gz || a.gx - b.gx);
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
    bounds: computeTileBounds(tiles, objects, furniture),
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

/** Looks a seat wears only when asked (override or matching model); never handed out by hash. */
const OPT_IN_RIGS: ReadonlySet<string> = new Set(["deepseek"]);

/** Map a `canonicalModelFamily` onto a rig in `rigs.json` (deterministic for unknown families). */
export function resolveRigFamily(modelFamily: string, rigs: RigManifest): string {
  // Opt-in looks stay out of the hash pool, so adding one never reshuffles existing unknown-family seats.
  const keys = Object.keys(rigs.characters).filter((key) => !OPT_IN_RIGS.has(key));
  const portrait = resolvePortraitFamily(modelFamily);
  if (portrait && rigs.characters[portrait]) return portrait;
  return keys[hashString(modelFamily) % Math.max(1, keys.length)] ?? "gemini";
}

export function seatAnimationState(index: SceneIndex, seatId: SeatId): DerivedAnimationState {
  const seat = index.seatsById.get(seatId);
  const state = index.runtimesBySeat.get(seatId)?.derivedAnimation ?? "idle_sleeping";
  // Sleep never hides a running turn or a waiting approval.
  return seat?.userAsleep && state === "ready_hot" ? "idle_sleeping" : state;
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

/**
 * A pod's carpet: when the pod has explicit Project Carpet (`rug_pod`) object(s), select the single
 * primary rug (preferring the authoritative `ProjectWorkspaceSummary.rugObjectId`, else first by
 * SQLite binary ID order `a < b`) without clipping against a capped floor tile budget.
 */
function podRug(
  podObjects: readonly TownObject[],
  room: GridBounds,
  furniture: FurnitureManifest,
  authoritativeRugId: ObjectId | null,
): GridBounds | null {
  const carpets = podObjects.filter((o) => o.kind === "rug_pod");
  const primaryCarpet =
    (authoritativeRugId ? carpets.find((o) => o.id === authoritativeRugId) : undefined) ??
    carpets.sort((a, b) => compareUtf8Bytes(a.id, b.id))[0];
  if (primaryCarpet) {
    // Explicit rugs keep their exact stored bounds (never clipped by a capped floor-sprite budget, P2 #1).
    return rugBounds(primaryCarpet);
  }
  const stations = boundsOfCells(podObjects.flatMap((o) => placementCells(furniture, o)));
  const rug = stations && {
    minGx: stations.minGx - POD_RUG_MARGIN,
    minGz: stations.minGz - POD_RUG_MARGIN,
    maxGx: stations.maxGx + POD_RUG_MARGIN,
    maxGz: stations.maxGz + POD_RUG_MARGIN,
  };
  return (
    rug && {
      minGx: Math.max(room.minGx, rug.minGx),
      minGz: Math.max(room.minGz, rug.minGz),
      maxGx: Math.min(room.maxGx, rug.maxGx),
      maxGz: Math.min(room.maxGz, rug.maxGz),
    }
  );
}

export function computePodLayouts(index: SceneIndex, furniture: FurnitureManifest): PodLayout[] {
  const layouts: PodLayout[] = [];
  const rugIdByProject = new Map(
    (index.snapshot?.projectWorkspaces ?? []).map((ws) => [ws.projectId, ws.rugObjectId ?? null] as const),
  );
  const pods = [...index.podsById.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || compareUtf8Bytes(a.id, b.id));
  for (const pod of pods) {
    const podObjects = index.objects.filter((o) => o.projectId === pod.id);
    const rug = podRug(podObjects, index.bounds, furniture, rugIdByProject.get(pod.id) ?? null);
    if (!rug) continue;
    layouts.push({
      projectId: pod.id,
      accentColor: parseHexColor(pod.accentColor) ?? 0xc99342,
      shapeGlyph: pod.shapeGlyph,
      rug,
      center: { gx: (rug.minGx + rug.maxGx) / 2, gz: (rug.minGz + rug.maxGz) / 2 },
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
  if (layout) {
    const angle = (loungeSlot % LOUNGE_RING_SLOTS) * ((Math.PI * 2) / LOUNGE_RING_SLOTS) + Math.PI / 6;
    return {
      point: { gx: layout.center.gx + Math.cos(angle) * 0.95, gz: layout.center.gz + Math.sin(angle) * 0.95 },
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
  if (!item || !seatPlacementFor(item, obj)) return false;
  const occupant = index.seatByObjectId.get(objectId);
  if (occupant && occupant !== seat?.seatId) return false;
  if (seat && obj.projectId && obj.projectId !== seat.projectId) return false;
  return true;
}
