/**
 * Safe Layout JSON Export & Import: strictly floor tiles, `decor` objects, and restyled back-wall
 * segments only (schemaVersion 1; `walls` is optional and omitted when every wall is default).
 * Never exports or touches projects, repo paths, seats, stations, whiteboards, quest bells,
 * Project Carpets, or free-text decor metadata. Validation fails closed on malformed, oversized,
 * unknown-key, non-decor, overlapping, or out-of-bounds payloads, and skips imported decor
 * colliding with protected stations, carpets, Guild Tables, or seats. The Coin Mint is protected
 * infrastructure: it exports, a file carrying one imports (the room keeps its own Mint), and it never
 * counts toward the decor limit. A valid import becomes one whole-room `CampusLayoutExport` that the
 * daemon applies atomically (`import_campus_layout`).
 */
import type { AxialRotation, CampusLayoutExport, CampusSnapshot, TownObject, TownTile, TownWall, WallSide } from "@acr/shared-types";
import { COIN_MINT_ASSET_ID } from "@acr/shared-types";

import { cellKey } from "../../campus/IsoMath";
import { isWallSlot, isWallStyle, wallKey, type WallStyle } from "../../campus/wallStyles";
import type { FurnitureManifest, GridPoint } from "../../campus/types";
import type { TranslationKey } from "../../i18n";
import type { BuildEditRequest } from "../../services";
import { downloadText } from "../shared/download";
import type { AllowedDecorAssetId, AllowedFloorTileKind } from "./buildCatalog";
import { DECOR_ASSET_IDS, FLOOR_TILE_KINDS, isAllowedFloorTileKind, isProtectedDecorAsset } from "./buildCatalog";
import { MAX_LAYOUT_TILES } from "./layoutLimits";
import type { LayoutDiffPlan, PlannedDecorPlacement } from "./roomPresets";
import { buildSafeLayoutDiff, collectProtectedStationCells, decorFootprintCells } from "./roomPresets";

export { MAX_LAYOUT_TILES };
export const LAYOUT_SCHEMA_VERSION = 1 as const;
/** Aligned with Rust `MAX_LAYOUT_IMPORT_BYTES` (1 MiB). */
export const MAX_IMPORT_BYTES = 1_048_576;
export const MAX_IMPORT_DECOR = 256;
const LAYOUT_COORD_LIMIT = 512;
const MAX_EXPORTED_AT_LEN = 64;

export interface ExportedLayoutTile {
  gx: number;
  gz: number;
  tileKind: AllowedFloorTileKind;
}

export interface ExportedLayoutDecor {
  assetId: AllowedDecorAssetId | typeof COIN_MINT_ASSET_ID;
  gx: number;
  gz: number;
  rot: AxialRotation;
}

export interface ExportedLayoutWall {
  side: WallSide;
  slot: number;
  style: WallStyle;
}

export interface GuildhouseLayoutFile {
  schemaVersion: typeof LAYOUT_SCHEMA_VERSION;
  exportedAt: string;
  tiles: ExportedLayoutTile[];
  decor: ExportedLayoutDecor[];
  walls?: ExportedLayoutWall[];
}

export type LayoutExportResult =
  | { ok: true; layout: GuildhouseLayoutFile }
  | { ok: false; errorKey: TranslationKey; detail: string };

export type LayoutImportValidationResult =
  | {
      ok: true;
      /** The diff against the room it was validated on (cost, collisions and the shown edit). */
      plan: LayoutDiffPlan;
      /** The whole room after the import, as `import_campus_layout` takes it. */
      layout: CampusLayoutExport;
      tileCount: number;
      decorCount: number;
    }
  | {
      ok: false;
      errorKey: TranslationKey;
      detail: string;
    };

const FLOOR_KIND_SET: ReadonlySet<string> = new Set(FLOOR_TILE_KINDS);
const DECOR_ASSET_SET: ReadonlySet<string> = new Set(DECOR_ASSET_IDS);
const ROOT_ALLOWED_KEYS: ReadonlySet<string> = new Set(["schemaVersion", "exportedAt", "tiles", "decor", "walls"]);
const WALL_ALLOWED_KEYS: ReadonlySet<string> = new Set(["side", "slot", "style"]);
const TILE_ALLOWED_KEYS: ReadonlySet<string> = new Set(["gx", "gz", "tileKind", "variant"]);
const DECOR_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  "assetId",
  "gx",
  "gz",
  "rot",
  "id",
  "kind",
  "projectId",
  "metadata",
]);
const UTF8_ENCODER = new TextEncoder();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unknownKey(record: Record<string, unknown>, allowed: ReadonlySet<string>): string | null {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) return key;
  }
  return null;
}

export function isLayoutCoordinate(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && Math.abs(value) <= LAYOUT_COORD_LIMIT;
}

function isAllowedDecorAssetId(assetId: string): assetId is AllowedDecorAssetId {
  return DECOR_ASSET_SET.has(assetId);
}

function isAxialRot(value: unknown): value is AxialRotation {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 3;
}

/** Exact UTF-8 encoded byte length matching Rust's `MAX_LAYOUT_IMPORT_BYTES`. */
export function utf8ByteLength(text: string): number {
  return UTF8_ENCODER.encode(text).byteLength;
}

/**
 * Serialize ONLY the room's floor tiles and allowlisted `decor` objects into a portable layout file.
 * Strips all free-text metadata/labels, repo paths, projects, seats, stations, carpets, and secrets.
 */
export function tryExportLayoutSnapshot(
  snapshot: CampusSnapshot,
  exportedAt: string = new Date().toISOString(),
): LayoutExportResult {
  if (snapshot.tiles.length > MAX_LAYOUT_TILES) {
    return {
      ok: false,
      errorKey: "build.layout.importTooLarge",
      detail: `Room has ${snapshot.tiles.length} floor tiles (export limit ${MAX_LAYOUT_TILES})`,
    };
  }
  if (snapshot.tiles.some(({ gx, gz }) => !isLayoutCoordinate(gx) || !isLayoutCoordinate(gz))) {
    return { ok: false, errorKey: "build.layout.importOutOfBounds", detail: "Room has tiles outside [-512, 512]" };
  }

  const decor: ExportedLayoutDecor[] = [];
  let pieces = 0;
  for (const obj of snapshot.objects) {
    if (obj.kind !== "decor") continue;
    const { assetId } = obj;
    const allowed = isAllowedDecorAssetId(assetId);
    if (!allowed && !isProtectedDecorAsset(assetId)) continue;
    if (!isLayoutCoordinate(obj.gx) || !isLayoutCoordinate(obj.gz)) {
      return { ok: false, errorKey: "build.layout.importOutOfBounds", detail: "Room has decor outside [-512, 512]" };
    }
    if (!allowed) {
      // The Mint travels with the file but never counts toward the decor limit.
      decor.push({ assetId: COIN_MINT_ASSET_ID, gx: obj.gx, gz: obj.gz, rot: obj.rot });
      continue;
    }
    if (pieces >= MAX_IMPORT_DECOR) {
      return {
        ok: false,
        errorKey: "build.layout.importTooLarge",
        detail: `Room has more than ${MAX_IMPORT_DECOR} decor pieces (export limit ${MAX_IMPORT_DECOR})`,
      };
    }
    pieces += 1;
    decor.push({ assetId, gx: obj.gx, gz: obj.gz, rot: obj.rot });
  }

  const tiles: ExportedLayoutTile[] = snapshot.tiles
    .map((tile) => ({
      gx: tile.gx,
      gz: tile.gz,
      tileKind: isAllowedFloorTileKind(tile.tileKind) ? tile.tileKind : "tile_wood",
    }))
    .sort((a, b) => a.gz - b.gz || a.gx - b.gx);

  decor.sort((a, b) => a.gz - b.gz || a.gx - b.gx || a.assetId.localeCompare(b.assetId));
  const walls: ExportedLayoutWall[] = (snapshot.walls ?? [])
    .flatMap((wall) => (isWallStyle(wall.style) && isWallSlot(wall.slot) ? [{ side: wall.side, slot: wall.slot, style: wall.style }] : []))
    .sort((a, b) => a.side.localeCompare(b.side) || a.slot - b.slot);

  return {
    ok: true,
    layout: { schemaVersion: LAYOUT_SCHEMA_VERSION, exportedAt, tiles, decor, ...(walls.length > 0 ? { walls } : {}) },
  };
}

/** Whether a raw decor entry is the Coin Mint (kept by the room, never counted toward the limit). */
function isMintEntry(entry: unknown): boolean {
  return isRecord(entry) && entry.assetId === COIN_MINT_ASSET_ID;
}

/** Validate a portable layout and plan it against the destination as one whole-room import. */
export function validateLayoutImport(
  raw: unknown,
  snapshot: CampusSnapshot,
  batchLabel = "Import layout",
  makeId?: () => string,
  extraSeatPoints?: readonly GridPoint[],
  furniture?: FurnitureManifest | null,
): LayoutImportValidationResult {
  if (!isRecord(raw)) {
    return { ok: false, errorKey: "build.layout.importInvalid", detail: "Root value must be a JSON object" };
  }
  const badRootKey = unknownKey(raw, ROOT_ALLOWED_KEYS);
  if (badRootKey !== null) {
    return { ok: false, errorKey: "build.layout.importInvalid", detail: `Root contains unknown key "${badRootKey}"` };
  }
  if (raw.schemaVersion !== LAYOUT_SCHEMA_VERSION) {
    return {
      ok: false,
      errorKey: "build.layout.importUnsupportedVersion",
      detail: `Unsupported schemaVersion: ${typeof raw.schemaVersion === "object" && raw.schemaVersion !== null ? "object" : String(raw.schemaVersion)}`,
    };
  }
  if (raw.exportedAt !== undefined && (typeof raw.exportedAt !== "string" || raw.exportedAt.length > MAX_EXPORTED_AT_LEN)) {
    return { ok: false, errorKey: "build.layout.importInvalid", detail: "exportedAt must be a short string" };
  }
  if (!Array.isArray(raw.tiles) || !Array.isArray(raw.decor)) {
    return { ok: false, errorKey: "build.layout.importInvalid", detail: "tiles and decor must both be arrays" };
  }
  const pieceCount = raw.decor.filter((entry) => !isMintEntry(entry)).length;
  if (raw.tiles.length > MAX_LAYOUT_TILES || pieceCount > MAX_IMPORT_DECOR) {
    return {
      ok: false,
      errorKey: "build.layout.importTooLarge",
      detail: `Layout exceeds limit (${raw.tiles.length}/${MAX_LAYOUT_TILES} tiles, ${pieceCount}/${MAX_IMPORT_DECOR} decor)`,
    };
  }

  const desiredTiles = new Map<string, ExportedLayoutTile>();
  for (let i = 0; i < raw.tiles.length; i += 1) {
    const entry: unknown = raw.tiles[i];
    if (!isRecord(entry)) {
      return { ok: false, errorKey: "build.layout.importInvalid", detail: `Tile #${i} is not an object` };
    }
    const badKey = unknownKey(entry, TILE_ALLOWED_KEYS);
    if (badKey !== null) {
      return { ok: false, errorKey: "build.layout.importInvalid", detail: `Tile #${i} contains unknown key "${badKey}"` };
    }
    const { gx, gz, tileKind, variant } = entry;
    if (variant !== undefined && variant !== null) {
      return { ok: false, errorKey: "build.layout.importInvalid", detail: `Tile #${i} has unsupported variant` };
    }
    if (!isLayoutCoordinate(gx) || !isLayoutCoordinate(gz)) {
      return { ok: false, errorKey: "build.layout.importOutOfBounds", detail: `Tile #${i} must have integer coordinates within [-512, 512]` };
    }
    const normalizedTileKind = tileKind === "rug_pod" ? "tile_accent" : tileKind;
    if (typeof normalizedTileKind !== "string" || !FLOOR_KIND_SET.has(normalizedTileKind)) {
      return { ok: false, errorKey: "build.layout.importInvalid", detail: `Tile #${i} has unknown tileKind` };
    }
    const key = cellKey(gx, gz);
    if (desiredTiles.has(key)) {
      return { ok: false, errorKey: "build.layout.importInvalid", detail: `Duplicate tile at (${gx}, ${gz})` };
    }
    desiredTiles.set(key, { gx, gz, tileKind: normalizedTileKind as AllowedFloorTileKind });
  }

  // An empty tile list is also used by schema v1 decor-only imports.
  const replaceFootprint = desiredTiles.size > 0;
  const walkable = replaceFootprint ? desiredTiles : new Set(snapshot.tiles.map(({ gx, gz }) => cellKey(gx, gz)));
  if (walkable.size > MAX_LAYOUT_TILES) {
    return { ok: false, errorKey: "build.layout.importTooLarge", detail: `Target footprint exceeds ${MAX_LAYOUT_TILES} tiles` };
  }
  if (replaceFootprint) {
    const protectedCells = collectProtectedStationCells(snapshot, extraSeatPoints, furniture);
    const removedProtected = snapshot.tiles.find(({ gx, gz }) => {
      const key = cellKey(gx, gz);
      return !desiredTiles.has(key) && protectedCells.has(key);
    });
    if (removedProtected) {
      return {
        ok: false,
        errorKey: "build.layout.importOutOfBounds",
        detail: `Target footprint removes protected floor at (${removedProtected.gx}, ${removedProtected.gz})`,
      };
    }
  }

  const desiredDecor: PlannedDecorPlacement[] = [];
  const incomingDecorCells = new Set<string>();
  for (let i = 0; i < raw.decor.length; i += 1) {
    const entry: unknown = raw.decor[i];
    if (!isRecord(entry)) {
      return { ok: false, errorKey: "build.layout.importInvalid", detail: `Decor #${i} is not an object` };
    }
    if ("kind" in entry && entry.kind !== "decor") {
      return { ok: false, errorKey: "build.layout.importInvalidDecor", detail: `Decor #${i} has non-decor kind` };
    }
    if ("projectId" in entry && entry.projectId !== null && entry.projectId !== undefined) {
      return { ok: false, errorKey: "build.layout.importInvalid", detail: `Decor #${i} must not bind projectId` };
    }
    if ("id" in entry && entry.id !== undefined && (typeof entry.id !== "string" || entry.id.length > 128)) {
      return { ok: false, errorKey: "build.layout.importInvalid", detail: `Decor #${i} has invalid id` };
    }
    if ("metadata" in entry && entry.metadata !== undefined) {
      if (!isRecord(entry.metadata)) {
        return { ok: false, errorKey: "build.layout.importInvalid", detail: `Decor #${i} has invalid metadata` };
      }
      if (Object.keys(entry.metadata).some((k) => k === "__proto__" || k === "constructor" || k === "prototype")) {
        return { ok: false, errorKey: "build.layout.importInvalid", detail: `Decor #${i} metadata contains forbidden key` };
      }
    }
    const badKey = unknownKey(entry, DECOR_ALLOWED_KEYS);
    if (badKey !== null) {
      return { ok: false, errorKey: "build.layout.importInvalid", detail: `Decor #${i} contains unknown key "${badKey}"` };
    }
    const { assetId, gx, gz, rot } = entry;
    // The room keeps its own Mint where it stands; a Mint in the file is accepted and left out.
    if (typeof assetId === "string" && isProtectedDecorAsset(assetId)) continue;
    if (typeof assetId !== "string" || !isAllowedDecorAssetId(assetId)) {
      return { ok: false, errorKey: "build.layout.importInvalidDecor", detail: `Decor #${i} has disallowed assetId` };
    }
    if (!isLayoutCoordinate(gx) || !isLayoutCoordinate(gz)) {
      return { ok: false, errorKey: "build.layout.importInvalid", detail: `Decor #${i} must have integer coordinates within [-512, 512]` };
    }
    if (!isAxialRot(rot)) {
      return { ok: false, errorKey: "build.layout.importInvalid", detail: `Decor #${i} has invalid rotation` };
    }
    const cells = decorFootprintCells(assetId, gx, gz, rot, furniture);
    if (!cells.every((cell) => isLayoutCoordinate(cell.gx) && isLayoutCoordinate(cell.gz) && walkable.has(cellKey(cell.gx, cell.gz)))) {
      return { ok: false, errorKey: "build.layout.importOutOfBounds", detail: `Decor ${assetId} at (${gx}, ${gz}) extends outside the room grid` };
    }
    for (const cell of cells) {
      const key = cellKey(cell.gx, cell.gz);
      if (incomingDecorCells.has(key)) {
        return { ok: false, errorKey: "build.layout.importInvalid", detail: `Decor #${i} (${assetId}) overlaps another imported decor item at (${cell.gx}, ${cell.gz})` };
      }
    }
    for (const cell of cells) incomingDecorCells.add(cellKey(cell.gx, cell.gz));
    desiredDecor.push({ assetId, gx, gz, rot });
  }

  const desiredWalls = parseLayoutWalls(raw.walls);
  if (!desiredWalls.ok) return desiredWalls;

  const plan = buildSafeLayoutDiff(snapshot, batchLabel, desiredTiles, desiredDecor, makeId, extraSeatPoints, furniture, {
    replaceFootprint,
    tileLimit: MAX_LAYOUT_TILES,
  });
  // A full room layout without `walls` means every wall uses its default; a decor-only import keeps them.
  const wallTarget = desiredWalls.walls ?? (replaceFootprint ? [] : null);
  const edits = wallTarget ? [...plan.edits, ...wallDiffEdits(snapshot.walls ?? [], wallTarget)] : plan.edits;
  return {
    ok: true,
    plan: { ...plan, edits, requiredEditCount: edits.length },
    layout: layoutAfterEdits(snapshot, edits),
    tileCount: desiredTiles.size,
    decorCount: desiredDecor.length,
  };
}

/**
 * The whole room `edits` would leave, in `import_campus_layout` form: floor, back walls, and every unbound
 * decor object (kept ones unchanged, the Mint included, so the daemon's id-matched diff keeps them).
 */
export function layoutAfterEdits(
  snapshot: CampusSnapshot,
  edits: readonly BuildEditRequest[],
  exportedAt: string = new Date().toISOString(),
): CampusLayoutExport {
  const tiles = new Map<string, TownTile>(snapshot.tiles.map((tile) => [cellKey(tile.gx, tile.gz), tile]));
  const walls = new Map<string, TownWall>((snapshot.walls ?? []).map((wall) => [wallKey(wall.side, wall.slot), wall]));
  const removed = new Set<string>();
  const placed: TownObject[] = [];
  for (const edit of edits) {
    if (edit.kind === "set_tile") tiles.set(cellKey(edit.tile.gx, edit.tile.gz), edit.tile);
    else if (edit.kind === "remove_tile") tiles.delete(cellKey(edit.gx, edit.gz));
    else if (edit.kind === "set_wall") walls.set(wallKey(edit.wall.side, edit.wall.slot), edit.wall);
    else if (edit.kind === "remove_wall") walls.delete(wallKey(edit.side, edit.slot));
    else if (edit.kind === "remove_object") removed.add(edit.objectId);
    else if (edit.kind === "place_object") placed.push(edit.object);
  }
  const kept = snapshot.objects.filter((obj) => obj.kind === "decor" && obj.projectId === null && !removed.has(obj.id));
  return {
    schemaVersion: LAYOUT_SCHEMA_VERSION,
    exportedAt,
    tiles: [...tiles.values()].sort((a, b) => a.gz - b.gz || a.gx - b.gx),
    decor: [...kept, ...placed],
    walls: [...walls.values()].sort((a, b) => a.side.localeCompare(b.side) || a.slot - b.slot),
  };
}

function parseLayoutWalls(
  raw: unknown,
): { ok: true; walls: TownWall[] | null } | { ok: false; errorKey: TranslationKey; detail: string } {
  if (raw === undefined) return { ok: true, walls: null };
  if (!Array.isArray(raw)) return { ok: false, errorKey: "build.layout.importInvalid", detail: "walls must be an array" };
  const seen = new Set<string>();
  const walls: TownWall[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const entry: unknown = raw[i];
    if (!isRecord(entry) || unknownKey(entry, WALL_ALLOWED_KEYS) !== null) {
      return { ok: false, errorKey: "build.layout.importInvalid", detail: `Wall #${i} must be an object with side, slot, and style` };
    }
    const { side, slot, style } = entry;
    if ((side !== "nw" && side !== "ne") || !isWallSlot(slot) || !isWallStyle(style)) {
      return { ok: false, errorKey: "build.layout.importInvalid", detail: `Wall #${i} has an invalid side, slot, or style` };
    }
    const key = wallKey(side, slot);
    if (seen.has(key)) return { ok: false, errorKey: "build.layout.importInvalid", detail: `Duplicate wall ${side} slot ${slot}` };
    seen.add(key);
    walls.push({ side, slot, style });
  }
  return { ok: true, walls };
}

/** Edits that turn `current` back-wall styles into exactly `target`. */
function wallDiffEdits(current: readonly TownWall[], target: readonly TownWall[]): BuildEditRequest[] {
  const wanted = new Map(target.map((wall) => [wallKey(wall.side, wall.slot), wall]));
  const existing = new Map(current.map((wall) => [wallKey(wall.side, wall.slot), wall]));
  const edits: BuildEditRequest[] = [];
  for (const [key, wall] of existing) {
    if (!wanted.has(key)) edits.push({ kind: "remove_wall", side: wall.side, slot: wall.slot });
  }
  for (const [key, wall] of wanted) {
    if (existing.get(key)?.style !== wall.style) edits.push({ kind: "set_wall", wall });
  }
  return edits;
}

/** Parse raw JSON text with an exact UTF-8 byte-size guard, then validate against the live snapshot. */
export function parseLayoutImportText(
  text: string,
  snapshot: CampusSnapshot,
  batchLabel = "Import layout",
  makeId?: () => string,
  extraSeatPoints?: readonly GridPoint[],
  furniture?: FurnitureManifest | null,
): LayoutImportValidationResult {
  if (utf8ByteLength(text) > MAX_IMPORT_BYTES) {
    return { ok: false, errorKey: "build.layout.importTooLarge", detail: `File exceeds ${MAX_IMPORT_BYTES} UTF-8 bytes` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return { ok: false, errorKey: "build.layout.importInvalid", detail: "Malformed JSON" };
  }
  return validateLayoutImport(parsed, snapshot, batchLabel, makeId, extraSeatPoints, furniture);
}

/** Trigger a browser download of `guildhouse-layout.json`. */
export function downloadLayoutJson(layout: GuildhouseLayoutFile, filename = "guildhouse-layout.json"): void {
  downloadText(`${JSON.stringify(layout, null, 2)}\n`, filename, "application/json");
}
