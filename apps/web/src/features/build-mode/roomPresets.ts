/**
 * Curated Build Mode Room Layout Presets: computes a safe, atomic diff of floor tiles and `decor`
 * objects ONLY against the live `CampusSnapshot`. Never moves, removes, or touches desks, stations,
 * whiteboards, quest bells, Project Carpets, Guild Tables, or seated/standing agents. Matches and
 * retains unchanged existing decor FIRST (0 churn on round-trip), uses the active renderer's
 * `FurnitureManifest` when supplied, validates all new additions against BOTH current AND projected
 * post-edit Guild Tables / seat homes / manual floor landings via a fixpoint loop, and never
 * silently truncates an oversized batch.
 */
import type { AxialRotation, CampusSnapshot, GridCoord, ProjectId, TownObject } from "@acr/shared-types";

import { cellKey, cellsOfBounds, footprintCells } from "../../campus/IsoMath";
import { createFallbackFurnitureManifest } from "../../campus/fallbackManifests";
import { placementCells, resolveItemSpec, rugBounds, seatPlacementFor } from "../../campus/furnitureGeometry";
import { computePodLayouts, computeSeatHome, indexScene } from "../../campus/sceneModel";
import type { FurnitureManifest, GridPoint } from "../../campus/types";
import type { TranslationKey } from "../../i18n";
import { translateCurrent } from "../../i18n";
import type { BuildEditRequest } from "../../services";
import { randomId } from "../../services";
import type { AllowedDecorAssetId, AllowedFloorTileKind } from "./buildCatalog";
import { catalogItemFor, isAllowedFloorTileKind } from "./buildCatalog";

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
  /** True when mutating decor would shift a Guild Table or companion home onto retained decor (edits is empty). */
  blockedBySeatCollision: boolean;
  /** Total edit operations required before enforcing `MAX_LAYOUT_BATCH_EDITS`. */
  requiredEditCount: number;
}

export const MAX_LAYOUT_BATCH_EDITS = 256;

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

const FALLBACK_FURNITURE = createFallbackFurnitureManifest();

/** Exact rotated footprint cells for a decor catalog item (handles 2x1 pieces like sofa, coffee bar, divider). */
export function decorFootprintCells(
  assetId: string,
  gx: number,
  gz: number,
  rot: AxialRotation,
  furniture?: FurnitureManifest | null,
): GridCoord[] {
  const manifestItem = furniture?.items[assetId];
  if (manifestItem) {
    return placementCells(furniture, { kind: "decor", assetId, gx, gz, rot, metadata: {} });
  }
  const item = catalogItemFor(assetId);
  const fp = item?.footprint ?? { w: 1, h: 1 };
  return footprintCells({ gx, gz }, fp.w, fp.h, rot);
}

/** Exact rotated footprint cells for any placed `TownObject` (stations, decor, or carpets). */
export function objectFootprintCells(
  obj: Pick<TownObject, "kind" | "assetId" | "gx" | "gz" | "rot" | "metadata">,
  furniture?: FurnitureManifest | null,
): GridCoord[] {
  const activeFurniture = furniture ?? FALLBACK_FURNITURE;
  if (obj.kind === "decor") {
    return decorFootprintCells(obj.assetId, obj.gx, obj.gz, obj.rot, activeFurniture);
  }
  return placementCells(activeFurniture, obj);
}

function decorDisplayMetadata(assetId: AllowedDecorAssetId): Record<string, unknown> {
  const item = catalogItemFor(assetId);
  if (!item) return {};
  return { label: translateCurrent(item.labelKey) };
}

/**
 * Normalize a persisted tile's `tileKind` to its canonical exportable floor kind (`tile_wood` | `tile_stone` | `tile_accent`).
 * Shared between layout export and round-trip diffing so legacy starter-room `"rug_pod"` floor tiles round-trip with 0 edits.
 */
export function normalizeFloorKindForExport(tileKind: string): AllowedFloorTileKind {
  if (isAllowedFloorTileKind(tileKind)) return tileKind;
  if (/stone|terrace|court/i.test(tileKind)) return "tile_stone";
  if (/accent|border|trim/i.test(tileKind)) return "tile_accent";
  return "tile_wood";
}

function tileMatchesDesiredFloor(tile: { tileKind: string; variant: string | null }, wanted: AllowedFloorTileKind): boolean {
  if (tile.variant !== null) return false;
  if (tile.tileKind === wanted) return true;
  // Legacy non-catalog floor kinds (such as starter-room `"rug_pod"` tiles) normalize on export and should not churn on round-trip.
  return !isAllowedFloorTileKind(tile.tileKind) && normalizeFloorKindForExport(tile.tileKind) === wanted;
}

function collectDynamicAnchorCells(
  snapshot: CampusSnapshot,
  furniture: FurnitureManifest,
  extraSeatPoints: readonly GridPoint[] = [],
): Map<string, string> {
  const anchors = new Map<string, string>();
  const index = indexScene(snapshot, furniture);
  const layouts = computePodLayouts(index, furniture);
  for (const layout of layouts) {
    if (layout.tableTile) {
      anchors.set(`pod:${layout.projectId}`, cellKey(layout.tableTile.gx, layout.tableTile.gz));
    }
  }
  const podById = new Map(layouts.map((layout) => [layout.projectId, layout] as const));
  const loungeSlots = new Map<ProjectId, number>();
  for (const seat of index.seats) {
    const slot = loungeSlots.get(seat.projectId) ?? 0;
    const home = computeSeatHome(seat, index, furniture, podById, slot);
    if (!home.placement) loungeSlots.set(seat.projectId, slot + 1);
    anchors.set(`seat:${seat.seatId}`, cellKey(Math.floor(home.point.gx), Math.floor(home.point.gz)));
  }
  for (let i = 0; i < extraSeatPoints.length; i += 1) {
    const point = extraSeatPoints[i]!;
    if (Number.isFinite(point.gx) && Number.isFinite(point.gz)) {
      anchors.set(`manual:${i}`, cellKey(Math.floor(point.gx), Math.floor(point.gz)));
    }
  }
  return anchors;
}

function addSceneProtectedCells(
  blocked: Set<string>,
  snapshot: CampusSnapshot,
  furniture: FurnitureManifest,
): void {
  const index = indexScene(snapshot, furniture);
  const layouts = computePodLayouts(index, furniture);
  for (const layout of layouts) {
    for (const cell of cellsOfBounds(layout.rug)) {
      blocked.add(cellKey(cell.gx, cell.gz));
    }
    if (layout.tableTile) {
      blocked.add(cellKey(layout.tableTile.gx, layout.tableTile.gz));
    }
  }
  const podById = new Map(layouts.map((layout) => [layout.projectId, layout] as const));
  const loungeSlots = new Map<ProjectId, number>();
  for (const seat of index.seats) {
    const slot = loungeSlots.get(seat.projectId) ?? 0;
    const home = computeSeatHome(seat, index, furniture, podById, slot);
    if (!home.placement) loungeSlots.set(seat.projectId, slot + 1);
    blocked.add(cellKey(Math.floor(home.point.gx), Math.floor(home.point.gz)));
  }
}

/**
 * Every grid cell protected from preset/imported decor placement:
 * 1. Rotated footprints of ALL non-decor stations using the active `FurnitureManifest`.
 * 2. ALL `rug_pod` Project Carpet rectangles (explicit carpets and station-derived pod rugs).
 * 3. ALL computed Guild Table cells (live and decor-free, using the active `FurnitureManifest`).
 * 4. ALL seat tiles (station seat anchors, computed seat homes, and live manual floor landings).
 */
export function collectProtectedStationCells(
  snapshot: CampusSnapshot,
  extraSeatPoints: readonly GridPoint[] = [],
  furniture?: FurnitureManifest | null,
): Set<string> {
  const activeFurniture = furniture ?? FALLBACK_FURNITURE;
  const blocked = new Set<string>();

  for (const obj of snapshot.objects) {
    if (obj.kind === "decor") continue;
    if (obj.kind === "rug_pod") {
      for (const cell of cellsOfBounds(rugBounds(obj, activeFurniture))) {
        blocked.add(cellKey(cell.gx, cell.gz));
      }
      continue;
    }
    for (const cell of objectFootprintCells(obj, activeFurniture)) {
      blocked.add(cellKey(cell.gx, cell.gz));
    }
    const spec = resolveItemSpec(activeFurniture, obj.kind, obj.assetId);
    const seat = spec ? seatPlacementFor(spec, obj) : null;
    if (seat) {
      blocked.add(cellKey(Math.floor(seat.point.gx), Math.floor(seat.point.gz)));
    }
  }

  addSceneProtectedCells(blocked, snapshot, activeFurniture);
  const decorFreeSnapshot: CampusSnapshot = {
    ...snapshot,
    objects: snapshot.objects.filter((obj) => obj.kind !== "decor"),
  };
  addSceneProtectedCells(blocked, decorFreeSnapshot, activeFurniture);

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
 * completely untouched:
 * - Step 1: Match & retain exact unchanged existing decor `(assetId, gx, gz, rot)` FIRST so
 *   exporting & re-importing a room (even one with pre-existing decor on a carpet) emits 0 edits.
 * - Step 2: Filter genuinely NEW additions against walkable tiles, retained decor, stations,
 *   carpets, Guild Tables, seat homes, and live manual floor landings (using active pack geometry).
 * - Step 3: Run a bounded fixpoint check against the projected post-edit scene (both without new
 *   additions and with new additions) so removing old decor never shifts a Guild Table or unseated
 *   companion home underneath a newly added decor piece.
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
  const activeFurniture = furniture ?? FALLBACK_FURNITURE;
  const replaceFootprint = importOptions?.replaceFootprint === true;
  const currentTiles = new Map(snapshot.tiles.map((tile) => [cellKey(tile.gx, tile.gz), tile]));
  const walkable = replaceFootprint ? desiredTiles : currentTiles;
  const tileEdits: BuildEditRequest[] = [];
  const removeTileEdits: BuildEditRequest[] = [];
  const projectedTiles: CampusSnapshot["tiles"] = [];
  let removalsForCapacity = 0;
  for (const [key, tile] of currentTiles) {
    const wanted = desiredTiles.get(key)?.tileKind;
    if (replaceFootprint && !wanted) {
      removeTileEdits.push({ kind: "remove_tile", gx: tile.gx, gz: tile.gz });
    } else if (wanted && !tileMatchesDesiredFloor(tile, wanted)) {
      const next = { gx: tile.gx, gz: tile.gz, tileKind: wanted, variant: null };
      projectedTiles.push(next);
      tileEdits.push({ kind: "set_tile", tile: next });
    } else {
      projectedTiles.push(tile);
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
      const tile = { ...planned, variant: null };
      projectedTiles.push(tile);
      tileEdits.push({ kind: "set_tile", tile });
      tileCount += 1;
    }
  }

  // Step 1: Match & retain unchanged existing decor BEFORE running protected-cell filters.
  const existingDecorBySig = new Map<string, TownObject[]>();
  const allExistingDecor: TownObject[] = [];
  for (const obj of snapshot.objects) {
    if (obj.kind !== "decor") continue;
    allExistingDecor.push(obj);
    const sig = decorSignature(obj.assetId, obj.gx, obj.gz, obj.rot);
    const bucket = existingDecorBySig.get(sig);
    if (bucket) bucket.push(obj);
    else existingDecorBySig.set(sig, [obj]);
  }

  const keptExistingIds = new Set<string>();
  const retainedDecorObjects: TownObject[] = [];
  const retainedDecorCells = new Set<string>();
  const newCandidates: PlannedDecorPlacement[] = [];

  for (const item of desiredDecor) {
    const sig = decorSignature(item.assetId, item.gx, item.gz, item.rot);
    const bucket = existingDecorBySig.get(sig);
    const reusable = bucket?.shift();
    if (reusable) {
      keptExistingIds.add(reusable.id);
      retainedDecorObjects.push(reusable);
      for (const cell of decorFootprintCells(item.assetId, item.gx, item.gz, item.rot, activeFurniture)) {
        retainedDecorCells.add(cellKey(cell.gx, cell.gz));
      }
      continue;
    }
    newCandidates.push(item);
  }

  // Step 2: Filter genuinely NEW additions against base protected cells + post-removal scene.
  const nonDecorObjects = snapshot.objects.filter((obj) => obj.kind !== "decor");
  const baseProtected = collectProtectedStationCells(snapshot, extraSeatPoints, activeFurniture);
  const postRemovalSnapshot: CampusSnapshot = {
    ...snapshot,
    tiles: projectedTiles,
    objects: [...nonDecorObjects, ...retainedDecorObjects],
  };
  addSceneProtectedCells(baseProtected, postRemovalSnapshot, activeFurniture);

  interface AcceptedAddition {
    item: PlannedDecorPlacement;
    cells: GridCoord[];
    object: TownObject;
  }

  let acceptedAdditions: AcceptedAddition[] = [];
  const plannedAdditionCells = new Set<string>();
  let skippedDecorCount = 0;

  for (const item of newCandidates) {
    const cells = decorFootprintCells(item.assetId, item.gx, item.gz, item.rot, activeFurniture);
    const fits = cells.every((cell) => {
      const key = cellKey(cell.gx, cell.gz);
      return (
        walkable.has(key) &&
        !baseProtected.has(key) &&
        !retainedDecorCells.has(key) &&
        !plannedAdditionCells.has(key)
      );
    });
    if (!fits) {
      skippedDecorCount += 1;
      continue;
    }
    for (const cell of cells) {
      plannedAdditionCells.add(cellKey(cell.gx, cell.gz));
    }
    acceptedAdditions.push({
      item,
      cells,
      object: {
        id: makeId(),
        kind: "decor",
        assetId: item.assetId,
        gx: item.gx,
        gz: item.gz,
        rot: item.rot,
        projectId: null,
        metadata: decorDisplayMetadata(item.assetId),
      },
    });
  }

  // Step 3: Bounded fixpoint validation against the projected post-edit scene (with updated tiles!)
  // so no newly added decor ever covers a shifted Guild Table or unseated companion home.
  const maxIterations = acceptedAdditions.length + 1;
  for (let iter = 0; iter < maxIterations && acceptedAdditions.length > 0; iter += 1) {
    const projectedSnapshot: CampusSnapshot = {
      ...snapshot,
      tiles: projectedTiles,
      objects: [...nonDecorObjects, ...retainedDecorObjects, ...acceptedAdditions.map((entry) => entry.object)],
    };
    const projectedProtected = new Set<string>(baseProtected);
    addSceneProtectedCells(projectedProtected, projectedSnapshot, activeFurniture);

    const remaining: AcceptedAddition[] = [];
    let droppedAny = false;
    for (const entry of acceptedAdditions) {
      const collides = entry.cells.some((cell) => projectedProtected.has(cellKey(cell.gx, cell.gz)));
      if (collides) {
        skippedDecorCount += 1;
        droppedAny = true;
      } else {
        remaining.push(entry);
      }
    }
    acceptedAdditions = remaining;
    if (!droppedAny) break;
  }

  const removeDecorEdits: BuildEditRequest[] = [];
  for (const obj of allExistingDecor) {
    if (!keptExistingIds.has(obj.id)) {
      removeDecorEdits.push({ kind: "remove_object", objectId: obj.id });
    }
  }

  const placeDecorEdits: BuildEditRequest[] = acceptedAdditions.map((entry) => ({
    kind: "place_object",
    object: entry.object,
  }));

  const allEdits = [...removeDecorEdits, ...tileEdits, ...removeTileEdits.slice(removalsForCapacity), ...placeDecorEdits];

  // Step 4: Validate the FINAL projected scene against ALL decor (retained + added) per anchor identity!
  // Preserve unchanged 0-edit round-trips intact; reject any mutation that shifts ANY companion home
  // or Guild Table onto retained or added decor (even if another anchor previously occupied that cell).
  if (allEdits.length > 0) {
    const beforeAnchors = collectDynamicAnchorCells(snapshot, activeFurniture, extraSeatPoints);
    const finalProjectedSnapshot: CampusSnapshot = {
      ...snapshot,
      tiles: projectedTiles,
      objects: [...nonDecorObjects, ...retainedDecorObjects, ...acceptedAdditions.map((entry) => entry.object)],
    };
    const afterAnchors = collectDynamicAnchorCells(finalProjectedSnapshot, activeFurniture, extraSeatPoints);

    const finalDecorCellKind = new Map<string, "retained" | "added">();
    for (const obj of retainedDecorObjects) {
      for (const cell of decorFootprintCells(obj.assetId, obj.gx, obj.gz, obj.rot, activeFurniture)) {
        finalDecorCellKind.set(cellKey(cell.gx, cell.gz), "retained");
      }
    }
    for (const entry of acceptedAdditions) {
      for (const cell of entry.cells) {
        finalDecorCellKind.set(cellKey(cell.gx, cell.gz), "added");
      }
    }

    let introducedCollision = false;
    for (const [anchorId, afterKey] of afterAnchors) {
      const decorKind = finalDecorCellKind.get(afterKey);
      if (!decorKind) continue;
      if (decorKind === "added" || beforeAnchors.get(anchorId) !== afterKey) {
        introducedCollision = true;
        break;
      }
    }

    if (introducedCollision) {
      return {
        label,
        edits: [],
        appliedTileCount: 0,
        appliedDecorCount: 0,
        skippedDecorCount,
        exceedsBatchLimit: false,
        blockedBySeatCollision: true,
        requiredEditCount: allEdits.length,
      };
    }
  }

  if (!importOptions && allEdits.length > MAX_LAYOUT_BATCH_EDITS) {
    return {
      label,
      edits: [],
      appliedTileCount: 0,
      appliedDecorCount: 0,
      skippedDecorCount,
      exceedsBatchLimit: true,
      blockedBySeatCollision: false,
      requiredEditCount: allEdits.length,
    };
  }

  return {
    label,
    edits: allEdits,
    appliedTileCount: tileEdits.length + removeTileEdits.length - removalsForCapacity,
    appliedDecorCount: retainedDecorObjects.length + acceptedAdditions.length,
    skippedDecorCount,
    exceedsBatchLimit: false,
    blockedBySeatCollision: false,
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
      blockedBySeatCollision: false,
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
