/**
 * Pure batch room expansion planner for Build Mode.
 * Computes missing floor tiles for any directional (+E/+S/-W/-N) or perimeter ("all") expansion,
 * inherits adjacent edge floor styles so wood/stone zones extend naturally, and splits large
 * expansions into atomic `<= 256`-edit chunks compatible with both Rust and Demo Sandbox limits.
 */
import type { BuildEditRequest, TownObject, TownTile } from "@acr/shared-types";

import { cellKey } from "../../campus/IsoMath";
import { isAllowedFloorTileKind } from "./buildCatalog";
import { MAX_LAYOUT_TILES, isLayoutCoordinate } from "./layoutTransfer";
import { objectFootprintCells } from "./roomPresets";

export type ExpandDirection = "north" | "south" | "west" | "east" | "all";

export const EXPAND_STEPS = [2, 4, 8] as const;
export type ExpandStep = (typeof EXPAND_STEPS)[number];

/** Must stay `<= MAX_BATCH_EDITS` in both Rust `acr-core` (`world.rs`) and `services/buildProjection.ts`. */
export const ROOM_EXPAND_CHUNK_LIMIT = 256;

export interface RoomSummary {
  minGx: number;
  maxGx: number;
  minGz: number;
  maxGz: number;
  width: number;
  height: number;
  tileCount: number;
}

interface RoomExpansionPlan {
  ok: true;
  nextWidth: number;
  nextHeight: number;
  addedCount: number;
  chunks: BuildEditRequest[][];
}

export type RoomExpansionResult = RoomExpansionPlan | {
  ok: false;
  errorKey: "build.expand.outOfBounds" | "build.expand.tooLarge" | "build.expand.invalidStep";
};

function tileKey(gx: number, gz: number): string {
  return `${gx},${gz}`;
}

export function computeRoomSummary(tiles: readonly TownTile[]): RoomSummary {
  if (tiles.length === 0) {
    return { minGx: 0, maxGx: 11, minGz: 0, maxGz: 9, width: 12, height: 10, tileCount: 0 };
  }
  let minGx = Infinity;
  let maxGx = -Infinity;
  let minGz = Infinity;
  let maxGz = -Infinity;
  for (const tile of tiles) {
    if (tile.gx < minGx) minGx = tile.gx;
    if (tile.gx > maxGx) maxGx = tile.gx;
    if (tile.gz < minGz) minGz = tile.gz;
    if (tile.gz > maxGz) maxGz = tile.gz;
  }
  return {
    minGx,
    maxGx,
    minGz,
    maxGz,
    width: maxGx - minGx + 1,
    height: maxGz - minGz + 1,
    tileCount: tiles.length,
  };
}

function clampInt(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function planRoomExpansion(
  tiles: readonly TownTile[],
  direction: ExpandDirection,
  step: number,
  defaultTileKind = "tile_wood",
  canInheritKind?: (kind: string) => boolean,
): RoomExpansionResult {
  if (!Number.isInteger(step) || step < 1 || step > 32) {
    return { ok: false, errorKey: "build.expand.invalidStep" };
  }
  if (tiles.length >= MAX_LAYOUT_TILES) return { ok: false, errorKey: "build.expand.tooLarge" };
  if (tiles.some(({ gx, gz }) => !isLayoutCoordinate(gx) || !isLayoutCoordinate(gz))) {
    return { ok: false, errorKey: "build.expand.outOfBounds" };
  }
  const { minGx, maxGx, minGz, maxGz } = computeRoomSummary(tiles);
  const nextMinGx = direction === "west" || direction === "all" ? minGx - step : minGx;
  const nextMaxGx = direction === "east" || direction === "all" ? maxGx + step : maxGx;
  const nextMinGz = direction === "north" || direction === "all" ? minGz - step : minGz;
  const nextMaxGz = direction === "south" || direction === "all" ? maxGz + step : maxGz;
  if (![nextMinGx, nextMaxGx, nextMinGz, nextMaxGz].every(isLayoutCoordinate)) {
    return { ok: false, errorKey: "build.expand.outOfBounds" };
  }

  const nextWidth = nextMaxGx - nextMinGx + 1;
  const nextHeight = nextMaxGz - nextMinGz + 1;
  // North and south own the corners. West and east cover only the old range of rows.
  const addedCount =
    nextWidth * (minGz - nextMinGz + nextMaxGz - maxGz) +
    (maxGz - minGz + 1) * (minGx - nextMinGx + nextMaxGx - maxGx);
  // Each tile costs one edit. The room cap also bounds the total edits in one expansion.
  if (tiles.length + addedCount > MAX_LAYOUT_TILES) return { ok: false, errorKey: "build.expand.tooLarge" };

  const existing = new Map(tiles.map((tile) => [tileKey(tile.gx, tile.gz), tile.tileKind]));
  const fallback = isAllowedFloorTileKind(defaultTileKind) ? defaultTileKind : "tile_wood";
  const chunks: BuildEditRequest[][] = [];
  let chunk: BuildEditRequest[] = [];
  const appendStrip = (x0: number, x1: number, z0: number, z1: number): void => {
    if (x0 > x1 || z0 > z1) return;
    for (let gz = z0; gz <= z1; gz += 1) {
      for (let gx = x0; gx <= x1; gx += 1) {
        const refGx = clampInt(gx, minGx, maxGx);
        const refGz = clampInt(gz, minGz, maxGz);
        const rawKind = existing.get(tileKey(refGx, refGz));
        const tileKind = rawKind && isAllowedFloorTileKind(rawKind) && (!canInheritKind || canInheritKind(rawKind))
          ? rawKind
          : fallback;
        if (chunk.length === 0) chunks.push(chunk);
        chunk.push({ kind: "set_tile", tile: { gx, gz, tileKind, variant: null } });
        if (chunk.length === ROOM_EXPAND_CHUNK_LIMIT) chunk = [];
      }
    }
  };
  appendStrip(nextMinGx, nextMaxGx, nextMinGz, minGz - 1);
  appendStrip(nextMinGx, nextMaxGx, maxGz + 1, nextMaxGz);
  appendStrip(nextMinGx, minGx - 1, minGz, maxGz);
  appendStrip(maxGx + 1, nextMaxGx, minGz, maxGz);
  return { ok: true, nextWidth, nextHeight, addedCount, chunks };
}

/** The room never gets smaller than this on either side. */
export const MIN_ROOM_SIDE = 4;

export type RoomShrinkResult =
  | { ok: true; nextWidth: number; nextHeight: number; removedCount: number; chunks: BuildEditRequest[][] }
  | { ok: false; errorKey: "build.shrink.notEmpty" | "build.shrink.tooSmall" | "build.expand.invalidStep" };

/**
 * Remove `step` rows or columns of floor from one side (or every side), only when nothing stands on them:
 * no furniture covers a removed tile, and none is in `protectedCells` (seat spots, carpets, pod tables;
 * see `collectProtectedStationCells`).
 */
export function planRoomShrink(
  tiles: readonly TownTile[],
  objects: readonly Pick<TownObject, "kind" | "assetId" | "gx" | "gz" | "rot" | "metadata">[],
  direction: ExpandDirection,
  step: number,
  protectedCells: ReadonlySet<string> = new Set(),
): RoomShrinkResult {
  if (!Number.isInteger(step) || step < 1 || step > 32) return { ok: false, errorKey: "build.expand.invalidStep" };
  const { minGx, maxGx, minGz, maxGz } = computeRoomSummary(tiles);
  const nextMinGx = direction === "west" || direction === "all" ? minGx + step : minGx;
  const nextMaxGx = direction === "east" || direction === "all" ? maxGx - step : maxGx;
  const nextMinGz = direction === "north" || direction === "all" ? minGz + step : minGz;
  const nextMaxGz = direction === "south" || direction === "all" ? maxGz - step : maxGz;
  const kept = (gx: number, gz: number): boolean => gx >= nextMinGx && gx <= nextMaxGx && gz >= nextMinGz && gz <= nextMaxGz;
  // Measured on the floor that stays, so an L-shaped room can't shrink below the minimum through a wing.
  const { width: nextWidth, height: nextHeight, tileCount } = computeRoomSummary(tiles.filter(({ gx, gz }) => kept(gx, gz)));
  if (tileCount === 0 || nextWidth < MIN_ROOM_SIDE || nextHeight < MIN_ROOM_SIDE) return { ok: false, errorKey: "build.shrink.tooSmall" };
  const occupied =
    objects.some((object) => objectFootprintCells(object).some(({ gx, gz }) => !kept(gx, gz))) ||
    tiles.some(({ gx, gz }) => !kept(gx, gz) && protectedCells.has(cellKey(gx, gz)));
  if (occupied) return { ok: false, errorKey: "build.shrink.notEmpty" };
  const chunks: BuildEditRequest[][] = [];
  let chunk: BuildEditRequest[] = [];
  let removedCount = 0;
  for (const { gx, gz } of tiles) {
    if (kept(gx, gz)) continue;
    if (chunk.length === 0) chunks.push(chunk);
    chunk.push({ kind: "remove_tile", gx, gz });
    removedCount += 1;
    if (chunk.length === ROOM_EXPAND_CHUNK_LIMIT) chunk = [];
  }
  return { ok: true, nextWidth, nextHeight, removedCount, chunks };
}
