/**
 * Curated Build Mode Room Layout Presets: computes a safe, atomic diff of floor tiles and `decor`
 * objects ONLY against the live `CampusSnapshot`. Never moves, removes, or touches desks, stations,
 * whiteboards, quest bells, Project Carpets, Guild Tables, or seated/standing agents. Matches and
 * retains unchanged existing decor first (0 churn on round-trip), runs a single occupied-cell pass
 * for new additions using the active `FurnitureManifest`, and never silently truncates oversized batches.
 * The Coin Mint is decor that is never removed: it is protected like a station.
 */
import type { AxialRotation, CampusSnapshot, FurnitureOwnership, GridCoord, ProjectId, TownObject } from "@acr/shared-types";
import { COIN_MINT_ASSET_ID, furniturePrice } from "@acr/shared-types";

import { getFurnitureManifest } from "../../campus/assetPacks";
import { placementCells, resolveItemSpec, rugBounds, seatPlacementFor } from "../../campus/furnitureGeometry";
import { cellKey, cellsOfBounds, footprintCells } from "../../campus/IsoMath";
import { computePodLayouts, computeSeatHome, indexScene } from "../../campus/sceneModel";
import type { FurnitureManifest, GridPoint } from "../../campus/types";
import type { TranslationKey } from "../../i18n";
import { translateCurrent } from "../../i18n";
import type { BuildEditRequest } from "../../services";
import { randomId } from "../../services";
import type { AllowedDecorAssetId, AllowedFloorTileKind } from "./buildCatalog";
import { catalogItemFor, catalogLabelKey } from "./buildCatalog";

export type RoomPresetId = "cozy_studio" | "focus_atelier" | "arcade_cafe";

export interface RoomPresetMeta {
  id: RoomPresetId;
  titleKey: TranslationKey;
  subtitleKey: TranslationKey;
}

export interface PlannedDecorPlacement {
  assetId: AllowedDecorAssetId;
  gx: number;
  gz: number;
  rot: AxialRotation;
}

interface PlannedFloorTile extends GridCoord {
  tileKind: AllowedFloorTileKind;
}

export interface LayoutDiffPlan {
  label: string;
  edits: BuildEditRequest[];
  appliedTileCount: number;
  appliedDecorCount: number;
  skippedDecorCount: number;
  /** True when applying the full layout diff would exceed `MAX_LAYOUT_BATCH_EDITS` (edits is empty). */
  exceedsBatchLimit: boolean;
  /** Total edit operations required before enforcing `MAX_LAYOUT_BATCH_EDITS`. */
  requiredEditCount: number;
}

import { MAX_LAYOUT_BATCH_EDITS } from "./layoutLimits";
export { MAX_LAYOUT_BATCH_EDITS };

export const ROOM_PRESETS: readonly RoomPresetMeta[] = [
  {
    id: "cozy_studio",
    titleKey: "build.preset.cozy_studio.title",
    subtitleKey: "build.preset.cozy_studio.subtitle",
  },
  {
    id: "focus_atelier",
    titleKey: "build.preset.focus_atelier.title",
    subtitleKey: "build.preset.focus_atelier.subtitle",
  },
  {
    id: "arcade_cafe",
    titleKey: "build.preset.arcade_cafe.title",
    subtitleKey: "build.preset.arcade_cafe.subtitle",
  },
];

const DEFAULT_FURNITURE = getFurnitureManifest("fantasy");

/** Exact rotated footprint cells for a decor catalog item (handles 2x1 pieces like sofa, coffee bar, divider). */
export function decorFootprintCells(
  assetId: string,
  gx: number,
  gz: number,
  rot: AxialRotation,
  furniture?: FurnitureManifest | null,
): GridCoord[] {
  if (furniture?.items[assetId]) {
    return placementCells(furniture, { kind: "decor", assetId, gx, gz, rot, metadata: {} });
  }
  const fp = catalogItemFor(assetId)?.footprint ?? { w: 1, h: 1 };
  return footprintCells({ gx, gz }, fp.w, fp.h, rot);
}

/** Exact rotated footprint cells for any placed `TownObject` (stations, decor, or carpets). */
export function objectFootprintCells(
  obj: Pick<TownObject, "kind" | "assetId" | "gx" | "gz" | "rot" | "metadata">,
  furniture?: FurnitureManifest | null,
): GridCoord[] {
  const activeFurniture = furniture ?? DEFAULT_FURNITURE;
  if (obj.kind === "decor") {
    return decorFootprintCells(obj.assetId, obj.gx, obj.gz, obj.rot, activeFurniture);
  }
  return placementCells(activeFurniture, obj);
}

function decorDisplayMetadata(assetId: AllowedDecorAssetId, packId: string): Record<string, unknown> {
  const item = catalogItemFor(assetId);
  return item ? { label: translateCurrent(catalogLabelKey(item, packId)) } : {};
}

/**
 * Every grid cell protected from preset/imported decor placement (single scene pass):
 * 1. Rotated footprints of non-decor stations and their seat anchors.
 * 2. Project Carpet rectangles (explicit carpets and station-derived pod rugs) and Guild Tables.
 * 3. Seat home cells and live manual floor landings.
 */
export function collectProtectedStationCells(
  snapshot: CampusSnapshot,
  extraSeatPoints: readonly GridPoint[] = [],
  furniture?: FurnitureManifest | null,
): Set<string> {
  const activeFurniture = furniture ?? DEFAULT_FURNITURE;
  const blocked = new Set<string>();

  for (const obj of snapshot.objects) {
    if (obj.kind === "decor" && obj.assetId !== COIN_MINT_ASSET_ID) continue;
    if (obj.kind === "rug_pod") {
      for (const cell of cellsOfBounds(rugBounds(obj))) blocked.add(cellKey(cell.gx, cell.gz));
      continue;
    }
    for (const cell of objectFootprintCells(obj, activeFurniture)) blocked.add(cellKey(cell.gx, cell.gz));
    const spec = resolveItemSpec(activeFurniture, obj.kind, obj.assetId);
    const seat = spec ? seatPlacementFor(spec, obj) : null;
    if (seat) blocked.add(cellKey(Math.floor(seat.point.gx), Math.floor(seat.point.gz)));
  }

  const index = indexScene(snapshot, activeFurniture);
  const layouts = computePodLayouts(index, activeFurniture);
  for (const layout of layouts) {
    for (const cell of cellsOfBounds(layout.rug)) blocked.add(cellKey(cell.gx, cell.gz));
  }
  const podById = new Map(layouts.map((layout) => [layout.projectId, layout] as const));
  const loungeSlots = new Map<ProjectId, number>();
  for (const seat of index.seats) {
    const slot = loungeSlots.get(seat.projectId) ?? 0;
    const home = computeSeatHome(seat, index, activeFurniture, podById, slot);
    if (!home.placement) loungeSlots.set(seat.projectId, slot + 1);
    blocked.add(cellKey(Math.floor(home.point.gx), Math.floor(home.point.gz)));
  }

  for (const point of extraSeatPoints) {
    if (Number.isFinite(point.gx) && Number.isFinite(point.gz)) {
      blocked.add(cellKey(Math.floor(point.gx), Math.floor(point.gz)));
    }
  }

  return blocked;
}

function decorSignature(assetId: string, gx: number, gz: number, rot: AxialRotation): string {
  return `${assetId}@${gx},${gz}:${rot}`;
}

/**
 * Build an ordered `BuildEditRequest[]` diff replacing changed floor tiles and `decor`
 * objects while leaving all non-decor stations, Project Carpets, Guild Tables, projects, and seats
 * untouched:
 * 1. Retain exact unchanged existing decor `(assetId, gx, gz, rot)` first (0 churn on round-trip).
 * 2. Filter new additions in a single occupied-cell pass against walkable floor, protected cells,
 *    retained decor, and already-accepted additions.
 */
export function buildSafeLayoutDiff(
  snapshot: CampusSnapshot,
  label: string,
  desiredTiles: ReadonlyMap<string, PlannedFloorTile>,
  desiredDecor: readonly PlannedDecorPlacement[],
  makeId: () => string = () => randomId("obj"),
  extraSeatPoints: readonly GridPoint[] = [],
  furniture?: FurnitureManifest | null,
  importOptions?: { replaceFootprint: boolean; tileLimit: number },
): LayoutDiffPlan {
  const activeFurniture = furniture ?? DEFAULT_FURNITURE;
  const replaceFootprint = importOptions?.replaceFootprint === true;
  const currentTiles = new Map(snapshot.tiles.map((tile) => [cellKey(tile.gx, tile.gz), tile]));
  const walkable = replaceFootprint ? desiredTiles : currentTiles;
  const tileEdits: BuildEditRequest[] = [];
  const removeTileEdits: BuildEditRequest[] = [];
  let removalsForCapacity = 0;

  for (const [key, tile] of currentTiles) {
    const wanted = desiredTiles.get(key)?.tileKind;
    if (replaceFootprint && !wanted) {
      removeTileEdits.push({ kind: "remove_tile", gx: tile.gx, gz: tile.gz });
    } else if (wanted && (tile.tileKind !== wanted || tile.variant !== null)) {
      tileEdits.push({ kind: "set_tile", tile: { gx: tile.gx, gz: tile.gz, tileKind: wanted, variant: null } });
    }
  }
  if (importOptions?.replaceFootprint) {
    let tileCount = currentTiles.size;
    for (const [key, planned] of desiredTiles) {
      if (currentTiles.has(key)) continue;
      // Make room just before each addition so a full room stays within the limit throughout.
      while (tileCount >= importOptions.tileLimit) {
        tileEdits.push(removeTileEdits[removalsForCapacity++]!);
        tileCount -= 1;
      }
      tileEdits.push({ kind: "set_tile", tile: { ...planned, variant: null } });
      tileCount += 1;
    }
  }

  // Match and retain unchanged existing decor first so identical round-trips emit 0 edits.
  const existingDecorBySig = new Map<string, TownObject[]>();
  const allExistingDecor: TownObject[] = [];
  for (const obj of snapshot.objects) {
    if (obj.kind !== "decor" || obj.assetId === COIN_MINT_ASSET_ID) continue;
    allExistingDecor.push(obj);
    const sig = decorSignature(obj.assetId, obj.gx, obj.gz, obj.rot);
    const bucket = existingDecorBySig.get(sig);
    if (bucket) bucket.push(obj);
    else existingDecorBySig.set(sig, [obj]);
  }

  const keptExistingIds = new Set<string>();
  const occupied = collectProtectedStationCells(snapshot, extraSeatPoints, activeFurniture);
  const newCandidates: PlannedDecorPlacement[] = [];

  for (const item of desiredDecor) {
    const sig = decorSignature(item.assetId, item.gx, item.gz, item.rot);
    const reusable = existingDecorBySig.get(sig)?.shift();
    if (reusable) {
      keptExistingIds.add(reusable.id);
      for (const cell of decorFootprintCells(item.assetId, item.gx, item.gz, item.rot, activeFurniture)) {
        occupied.add(cellKey(cell.gx, cell.gz));
      }
    } else {
      newCandidates.push(item);
    }
  }

  // Single occupied-cell pass for genuinely new decor additions.
  const placeDecorEdits: BuildEditRequest[] = [];
  let skippedDecorCount = 0;
  for (const item of newCandidates) {
    const cells = decorFootprintCells(item.assetId, item.gx, item.gz, item.rot, activeFurniture);
    const fits = cells.every((cell) => {
      const key = cellKey(cell.gx, cell.gz);
      return walkable.has(key) && !occupied.has(key);
    });
    if (!fits) {
      skippedDecorCount += 1;
      continue;
    }
    for (const cell of cells) occupied.add(cellKey(cell.gx, cell.gz));
    placeDecorEdits.push({
      kind: "place_object",
      object: {
        id: makeId(),
        kind: "decor",
        assetId: item.assetId,
        gx: item.gx,
        gz: item.gz,
        rot: item.rot,
        projectId: null,
        metadata: decorDisplayMetadata(item.assetId, activeFurniture.packId),
      },
    });
  }

  const removeDecorEdits: BuildEditRequest[] = allExistingDecor
    .filter((obj) => !keptExistingIds.has(obj.id))
    .map((obj) => ({ kind: "remove_object", objectId: obj.id }));

  const allEdits = [...removeDecorEdits, ...tileEdits, ...removeTileEdits.slice(removalsForCapacity), ...placeDecorEdits];

  if (!importOptions && allEdits.length > MAX_LAYOUT_BATCH_EDITS) {
    return {
      label,
      edits: [],
      appliedTileCount: 0,
      appliedDecorCount: 0,
      skippedDecorCount,
      exceedsBatchLimit: true,
      requiredEditCount: allEdits.length,
    };
  }

  return {
    label,
    edits: allEdits,
    appliedTileCount: tileEdits.length + removeTileEdits.length - removalsForCapacity,
    appliedDecorCount: keptExistingIds.size + placeDecorEdits.length,
    skippedDecorCount,
    exceedsBatchLimit: false,
    requiredEditCount: allEdits.length,
  };
}

interface RoomBounds {
  minGx: number;
  minGz: number;
  maxGx: number;
  maxGz: number;
}

function tileBoundsOf(snapshot: CampusSnapshot): RoomBounds | null {
  if (snapshot.tiles.length === 0) return null;
  let minGx = Infinity;
  let minGz = Infinity;
  let maxGx = -Infinity;
  let maxGz = -Infinity;
  for (const tile of snapshot.tiles) {
    if (tile.gx < minGx) minGx = tile.gx;
    if (tile.gz < minGz) minGz = tile.gz;
    if (tile.gx + 1 > maxGx) maxGx = tile.gx + 1;
    if (tile.gz + 1 > maxGz) maxGz = tile.gz + 1;
  }
  return { minGx, minGz, maxGx, maxGz };
}

function presetFloorKind(presetId: RoomPresetId, gx: number, gz: number, b: RoomBounds): AllowedFloorTileKind {
  switch (presetId) {
    case "cozy_studio": {
      if (gz >= b.maxGz - 2) return "tile_stone";
      if (gz === b.maxGz - 3 && gx >= b.minGx + 1 && gx <= b.maxGx - 2) return "tile_accent";
      return "tile_wood";
    }
    case "focus_atelier": {
      const onBorder = gx === b.minGx || gx === b.maxGx - 1 || gz === b.minGz || gz === b.maxGz - 1;
      return onBorder ? "tile_accent" : "tile_wood";
    }
    case "arcade_cafe": {
      if (gz >= b.maxGz - 3) {
        return (gx + gz) % 2 === 0 ? "tile_accent" : "tile_stone";
      }
      return "tile_wood";
    }
  }
}

function presetDecorItems(presetId: RoomPresetId, b: RoomBounds): PlannedDecorPlacement[] {
  const { minGx, minGz, maxGx, maxGz } = b;
  const midGx = Math.floor((minGx + maxGx) / 2);
  switch (presetId) {
    case "cozy_studio":
      return [
        { assetId: "prop_sofa", gx: minGx + 2, gz: maxGz - 2, rot: 0 },
        { assetId: "prop_aquarium", gx: minGx + 1, gz: maxGz - 2, rot: 0 },
        { assetId: "prop_coffee_bar", gx: maxGx - 3, gz: maxGz - 2, rot: 1 },
        { assetId: "prop_vinyl_deck", gx: maxGx - 1, gz: maxGz - 2, rot: 0 },
        { assetId: "prop_cat_tree", gx: maxGx - 1, gz: minGz + 5, rot: 0 },
        { assetId: "prop_cafe", gx: minGx + 5, gz: maxGz - 2, rot: 0 },
        { assetId: "prop_bulletin_kiosk", gx: minGx + 7, gz: maxGz - 2, rot: 0 },
        { assetId: "prop_plant", gx: minGx, gz: minGz, rot: 0 },
        { assetId: "prop_plant", gx: minGx + 7, gz: minGz, rot: 0 },
        { assetId: "prop_plant", gx: maxGx - 1, gz: maxGz - 1, rot: 0 },
        { assetId: "prop_lantern", gx: minGx, gz: maxGz - 1, rot: 0 },
        { assetId: "prop_lantern", gx: maxGx - 1, gz: minGz, rot: 0 },
      ];
    case "focus_atelier":
      return [
        { assetId: "prop_divider", gx: midGx, gz: minGz + 2, rot: 0 },
        { assetId: "prop_divider", gx: midGx, gz: maxGz - 4, rot: 0 },
        { assetId: "prop_trophy_case", gx: midGx + 1, gz: minGz, rot: 0 },
        { assetId: "prop_bulletin_kiosk", gx: minGx, gz: maxGz - 3, rot: 0 },
        { assetId: "prop_aquarium", gx: maxGx - 1, gz: minGz + 3, rot: 0 },
        { assetId: "prop_coffee_bar", gx: minGx + 2, gz: maxGz - 2, rot: 0 },
        { assetId: "prop_sofa", gx: maxGx - 4, gz: maxGz - 2, rot: 0 },
        { assetId: "prop_plant", gx: minGx, gz: minGz, rot: 0 },
        { assetId: "prop_plant", gx: maxGx - 1, gz: minGz, rot: 0 },
        { assetId: "prop_lantern", gx: minGx, gz: maxGz - 1, rot: 0 },
        { assetId: "prop_lantern", gx: maxGx - 1, gz: maxGz - 1, rot: 0 },
      ];
    case "arcade_cafe":
      return [
        { assetId: "prop_arcade", gx: maxGx - 2, gz: maxGz - 2, rot: 0 },
        { assetId: "prop_arcade", gx: maxGx - 1, gz: maxGz - 2, rot: 0 },
        { assetId: "prop_coffee_bar", gx: minGx + 1, gz: maxGz - 2, rot: 0 },
        { assetId: "prop_snack_bar", gx: minGx + 3, gz: maxGz - 2, rot: 0 },
        { assetId: "prop_sofa", gx: minGx + 4, gz: maxGz - 2, rot: 0 },
        { assetId: "prop_vinyl_deck", gx: minGx + 6, gz: maxGz - 2, rot: 0 },
        { assetId: "prop_cafe", gx: minGx + 7, gz: maxGz - 2, rot: 0 },
        { assetId: "prop_bulletin_kiosk", gx: maxGx - 4, gz: maxGz - 2, rot: 0 },
        { assetId: "prop_trophy_case", gx: midGx + 1, gz: minGz, rot: 0 },
        { assetId: "prop_cat_tree", gx: maxGx - 1, gz: minGz + 5, rot: 0 },
        { assetId: "prop_lantern", gx: minGx, gz: minGz, rot: 0 },
        { assetId: "prop_lantern", gx: maxGx - 1, gz: minGz, rot: 0 },
      ];
  }
}

/** Plan ONE atomic `batch` build edit for a curated room preset against the live snapshot. */
export function planRoomPreset(
  presetId: RoomPresetId,
  snapshot: CampusSnapshot,
  label: string,
  makeId?: () => string,
  extraSeatPoints?: readonly GridPoint[],
  furniture?: FurnitureManifest | null,
): LayoutDiffPlan {
  const bounds = tileBoundsOf(snapshot);
  if (!bounds) {
    return {
      label,
      edits: [],
      appliedTileCount: 0,
      appliedDecorCount: 0,
      skippedDecorCount: 0,
      exceedsBatchLimit: false,
      requiredEditCount: 0,
    };
  }
  const desiredTiles = new Map<string, PlannedFloorTile>();
  for (const { gx, gz } of snapshot.tiles) {
    desiredTiles.set(cellKey(gx, gz), { gx, gz, tileKind: presetFloorKind(presetId, gx, gz, bounds) });
  }
  const desiredDecor = presetDecorItems(presetId, bounds);
  return buildSafeLayoutDiff(snapshot, label, desiredTiles, desiredDecor, makeId, extraSeatPoints, furniture);
}

/**
 * Coins a planned layout batch costs, as the daemon charges it: removed copies become spares,
 * spares are used first, net added priced floor tiles and wall segments use spares first then pay
 * per copy, and the rest is one total. Creative Mode places everything free, and a Creative copy the
 * batch moves stays free.
 */
export function layoutPlanCost(
  edits: readonly BuildEditRequest[],
  room: Pick<CampusSnapshot, "objects" | "tiles" | "walls">,
  furniture: readonly FurnitureOwnership[],
  creative: boolean,
): number {
  if (creative) return 0;
  const spares = new Map(furniture.map((entry) => [entry.assetId, entry.spares]));
  const byId = new Map(room.objects.map((object) => [object.id, object]));
  const tiles = new Map(room.tiles.map((tile) => [`${tile.gx},${tile.gz}`, tile.tileKind]));
  const walls = new Map((room.walls ?? []).map((wall) => [`${wall.side}:${wall.slot}`, wall.style]));
  const surfaceCounts = (): Map<string, number> => {
    const counts = new Map<string, number>();
    for (const kind of tiles.values()) {
      if (furniturePrice(kind) > 0) counts.set(kind, (counts.get(kind) ?? 0) + 1);
    }
    for (const style of walls.values()) {
      if (furniturePrice(style) > 0) counts.set(style, (counts.get(style) ?? 0) + 1);
    }
    return counts;
  };
  const surfacesBefore = surfaceCounts();
  let total = 0;
  const visit = (edit: BuildEditRequest): void => {
    if (edit.kind === "batch") {
      edit.edits.forEach(visit);
      return;
    }
    if (edit.kind === "set_tile") {
      tiles.set(`${edit.tile.gx},${edit.tile.gz}`, edit.tile.tileKind);
      return;
    }
    if (edit.kind === "remove_tile") {
      tiles.delete(`${edit.gx},${edit.gz}`);
      return;
    }
    if (edit.kind === "set_wall") {
      walls.set(`${edit.wall.side}:${edit.wall.slot}`, edit.wall.style);
      return;
    }
    if (edit.kind === "remove_wall") {
      walls.delete(`${edit.side}:${edit.slot}`);
      return;
    }
    if (edit.kind === "remove_object") {
      const removed = byId.get(edit.objectId);
      if (removed && furniturePrice(removed.assetId) > 0 && removed.metadata.creative !== true) {
        spares.set(removed.assetId, (spares.get(removed.assetId) ?? 0) + 1);
      }
      return;
    }
    if (edit.kind !== "place_object") return;
    const price = furniturePrice(edit.object.assetId);
    if (price <= 0) return;
    // A Creative copy put back under its own ID stays Creative, so it is free after Creative Mode is off too.
    const was = byId.get(edit.object.id);
    if (was?.assetId === edit.object.assetId && was.metadata.creative === true) return;
    const left = spares.get(edit.object.assetId) ?? 0;
    if (left > 0) spares.set(edit.object.assetId, left - 1);
    else total += price;
  };
  edits.forEach(visit);
  for (const [styleId, afterCount] of surfaceCounts()) {
    const added = afterCount - (surfacesBefore.get(styleId) ?? 0);
    if (added <= 0) continue;
    const copies = added - (spares.get(styleId) ?? 0);
    if (copies > 0) total += copies * furniturePrice(styleId);
  }
  return total;
}
