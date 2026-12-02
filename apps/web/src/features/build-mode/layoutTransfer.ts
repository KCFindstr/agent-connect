/**
 * Safe Layout JSON Export & Import: strictly floor tiles + `decor` objects only (schemaVersion 1).
 * Never exports or touches projects, repo paths, seats, stations, whiteboards, quest bells,
 * Project Carpets, or free-text decor metadata. Validation fails closed on malformed, oversized,
 * unknown-key, prototype-key, non-decor, overlapping, or out-of-bounds
 * payloads, and gracefully skips imported decor colliding with protected stations, carpets,
 * Guild Tables, or seats.
 */
import type { AxialRotation, CampusSnapshot } from "@acr/shared-types";

import { cellKey } from "../../campus/IsoMath";
import type { FurnitureManifest, GridPoint } from "../../campus/types";
import type { TranslationKey } from "../../i18n";
import type { BuildEditRequest } from "../../services";
import type { AllowedDecorAssetId, AllowedFloorTileKind } from "./buildCatalog";
import { DECOR_ASSET_IDS, FLOOR_TILE_KINDS } from "./buildCatalog";
import type { LayoutDiffPlan, PlannedDecorPlacement } from "./roomPresets";
import { MAX_LAYOUT_BATCH_EDITS, buildSafeLayoutDiff, collectProtectedStationCells, decorFootprintCells, normalizeFloorKindForExport } from "./roomPresets";

export const LAYOUT_SCHEMA_VERSION = 1 as const;
/** Aligned with Rust `MAX_LAYOUT_IMPORT_BYTES` (1 MiB). */
export const MAX_IMPORT_BYTES = 1_048_576;
export const MAX_LAYOUT_TILES = 4096;
export const MAX_IMPORT_DECOR = 256;
const LAYOUT_COORD_LIMIT = 512;
const MAX_EXPORTED_AT_LEN = 64;

export interface ExportedLayoutTile {
  gx: number;
  gz: number;
  tileKind: AllowedFloorTileKind;
}

export interface ExportedLayoutDecor {
  assetId: AllowedDecorAssetId;
  gx: number;
  gz: number;
  rot: AxialRotation;
}

export interface GuildhouseLayoutFile {
  schemaVersion: typeof LAYOUT_SCHEMA_VERSION;
  exportedAt: string;
  tiles: ExportedLayoutTile[];
  decor: ExportedLayoutDecor[];
}

export type LayoutExportResult =
  | {
      ok: true;
      layout: GuildhouseLayoutFile;
    }
  | {
      ok: false;
      errorKey: TranslationKey;
      detail: string;
    };

export type LayoutImportValidationResult =
  | {
      ok: true;
      plan: LayoutDiffPlan & { chunks: BuildEditRequest[][] };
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
const ROOT_ALLOWED_KEYS: ReadonlySet<string> = new Set(["schemaVersion", "exportedAt", "tiles", "decor"]);
const TILE_ALLOWED_KEYS: ReadonlySet<string> = new Set(["gx", "gz", "tileKind"]);
const DECOR_ALLOWED_KEYS: ReadonlySet<string> = new Set(["assetId", "gx", "gz", "rot"]);
const FORBIDDEN_OWN_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
const UTF8_ENCODER = new TextEncoder();

function hasOwn(record: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function isStrictPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function validateOwnKeys(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  context: string,
): { ok: true } | { ok: false; detail: string } {
  const keys = Object.getOwnPropertyNames(record);
  for (const key of keys) {
    if (FORBIDDEN_OWN_KEYS.has(key)) {
      return { ok: false, detail: `${context} contains forbidden key "${key}"` };
    }
    if (!allowed.has(key)) {
      return { ok: false, detail: `${context} contains unknown key "${key}"` };
    }
  }
  return { ok: true };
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
 * Strips ALL free-text metadata/labels, repo paths, projects, seats, stations, carpets, and secrets.
 * Fails closed instead of silently truncating when tile or decor counts exceed export limits.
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
  for (const obj of snapshot.objects) {
    if (obj.kind !== "decor") continue;
    if (!isAllowedDecorAssetId(obj.assetId)) continue;
    if (!isLayoutCoordinate(obj.gx) || !isLayoutCoordinate(obj.gz)) {
      return { ok: false, errorKey: "build.layout.importOutOfBounds", detail: "Room has decor outside [-512, 512]" };
    }
    if (decor.length >= MAX_IMPORT_DECOR) {
      return {
        ok: false,
        errorKey: "build.layout.importTooLarge",
        detail: `Room has more than ${MAX_IMPORT_DECOR} decor pieces (export limit ${MAX_IMPORT_DECOR})`,
      };
    }
    decor.push({
      assetId: obj.assetId,
      gx: obj.gx,
      gz: obj.gz,
      rot: obj.rot,
    });
  }

  const tiles: ExportedLayoutTile[] = snapshot.tiles
    .map((tile) => ({
      gx: tile.gx,
      gz: tile.gz,
      tileKind: normalizeFloorKindForExport(tile.tileKind),
    }))
    .sort((a, b) => a.gz - b.gz || a.gx - b.gx);

  decor.sort((a, b) => a.gz - b.gz || a.gx - b.gx || a.assetId.localeCompare(b.assetId));

  return {
    ok: true,
    layout: {
      schemaVersion: LAYOUT_SCHEMA_VERSION,
      exportedAt,
      tiles,
      decor,
    },
  };
}

/**
 * Serialize ONLY the room's floor tiles and allowlisted `decor` objects into a portable layout file.
 * Throws if the snapshot exceeds export limits rather than silently dropping tiles or decor.
 */
export function exportLayoutSnapshot(
  snapshot: CampusSnapshot,
  exportedAt: string = new Date().toISOString(),
): GuildhouseLayoutFile {
  const result = tryExportLayoutSnapshot(snapshot, exportedAt);
  if (!result.ok) {
    throw new Error(result.detail);
  }
  return result.layout;
}

/** Validate a portable layout and plan ordered atomic batches for the destination. */
export function validateLayoutImport(
  raw: unknown,
  snapshot: CampusSnapshot,
  batchLabel = "Import layout",
  makeId?: () => string,
  extraSeatPoints?: readonly GridPoint[],
  furniture?: FurnitureManifest | null,
): LayoutImportValidationResult {
  if (!isStrictPlainRecord(raw)) {
    return { ok: false, errorKey: "build.layout.importInvalid", detail: "Root value must be a JSON object" };
  }
  const rootKeys = validateOwnKeys(raw, ROOT_ALLOWED_KEYS, "Root");
  if (!rootKeys.ok) {
    return { ok: false, errorKey: "build.layout.importInvalid", detail: rootKeys.detail };
  }
  const schemaVersion = hasOwn(raw, "schemaVersion") ? raw.schemaVersion : undefined;
  if (schemaVersion !== LAYOUT_SCHEMA_VERSION) {
    const versionSummary =
      typeof schemaVersion === "number" || typeof schemaVersion === "string" || typeof schemaVersion === "boolean" || schemaVersion === null
        ? String(schemaVersion)
        : typeof schemaVersion;
    return {
      ok: false,
      errorKey: "build.layout.importUnsupportedVersion",
      detail: `Unsupported schemaVersion: ${versionSummary}`,
    };
  }
  if (hasOwn(raw, "exportedAt")) {
    if (typeof raw.exportedAt !== "string" || raw.exportedAt.length > MAX_EXPORTED_AT_LEN) {
      return { ok: false, errorKey: "build.layout.importInvalid", detail: "exportedAt must be a short string" };
    }
  }
  const rawTiles = hasOwn(raw, "tiles") ? raw.tiles : undefined;
  const rawDecor = hasOwn(raw, "decor") ? raw.decor : undefined;
  if (!Array.isArray(rawTiles) || !Array.isArray(rawDecor)) {
    return { ok: false, errorKey: "build.layout.importInvalid", detail: "tiles and decor must both be arrays" };
  }
  if (rawTiles.length > MAX_LAYOUT_TILES || rawDecor.length > MAX_IMPORT_DECOR) {
    return {
      ok: false,
      errorKey: "build.layout.importTooLarge",
      detail: `Layout exceeds limit (${rawTiles.length}/${MAX_LAYOUT_TILES} tiles, ${rawDecor.length}/${MAX_IMPORT_DECOR} decor)`,
    };
  }

  const desiredTiles = new Map<string, ExportedLayoutTile>();

  for (let i = 0; i < rawTiles.length; i += 1) {
    if (!hasOwn(rawTiles, String(i))) {
      return { ok: false, errorKey: "build.layout.importInvalid", detail: `Tile #${i} is sparse` };
    }
    const entry: unknown = rawTiles[i];
    if (!isStrictPlainRecord(entry)) {
      return { ok: false, errorKey: "build.layout.importInvalid", detail: `Tile #${i} is not an object` };
    }
    const tileKeys = validateOwnKeys(entry, TILE_ALLOWED_KEYS, `Tile #${i}`);
    if (!tileKeys.ok) {
      return { ok: false, errorKey: "build.layout.importInvalid", detail: tileKeys.detail };
    }
    if (!hasOwn(entry, "gx") || !hasOwn(entry, "gz") || !hasOwn(entry, "tileKind")) {
      return { ok: false, errorKey: "build.layout.importInvalid", detail: `Tile #${i} is missing required fields` };
    }
    const gx = entry.gx;
    const gz = entry.gz;
    const tileKind = entry.tileKind;
    if (!isLayoutCoordinate(gx) || !isLayoutCoordinate(gz)) {
      return {
        ok: false,
        errorKey: "build.layout.importOutOfBounds",
        detail: `Tile #${i} must have integer coordinates within [-512, 512]`,
      };
    }
    if (typeof tileKind !== "string" || !FLOOR_KIND_SET.has(tileKind)) {
      return { ok: false, errorKey: "build.layout.importInvalid", detail: `Tile #${i} has unknown tileKind` };
    }
    const key = cellKey(gx, gz);
    if (desiredTiles.has(key)) {
      return { ok: false, errorKey: "build.layout.importInvalid", detail: `Duplicate tile at (${gx}, ${gz})` };
    }
    desiredTiles.set(key, { gx, gz, tileKind: tileKind as AllowedFloorTileKind });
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
  for (let i = 0; i < rawDecor.length; i += 1) {
    if (!hasOwn(rawDecor, String(i))) {
      return { ok: false, errorKey: "build.layout.importInvalid", detail: `Decor #${i} is sparse` };
    }
    const entry: unknown = rawDecor[i];
    if (!isStrictPlainRecord(entry)) {
      return { ok: false, errorKey: "build.layout.importInvalid", detail: `Decor #${i} is not an object` };
    }
    if (hasOwn(entry, "kind") && entry.kind !== "decor") {
      return { ok: false, errorKey: "build.layout.importInvalidDecor", detail: `Decor #${i} has non-decor kind` };
    }
    const decorKeys = validateOwnKeys(entry, DECOR_ALLOWED_KEYS, `Decor #${i}`);
    if (!decorKeys.ok) {
      return { ok: false, errorKey: "build.layout.importInvalid", detail: decorKeys.detail };
    }
    if (!hasOwn(entry, "assetId") || !hasOwn(entry, "gx") || !hasOwn(entry, "gz") || !hasOwn(entry, "rot")) {
      return { ok: false, errorKey: "build.layout.importInvalid", detail: `Decor #${i} is missing required fields` };
    }
    const assetId = entry.assetId;
    const gx = entry.gx;
    const gz = entry.gz;
    const rot = entry.rot;
    if (typeof assetId !== "string" || !isAllowedDecorAssetId(assetId)) {
      return { ok: false, errorKey: "build.layout.importInvalidDecor", detail: `Decor #${i} has disallowed assetId` };
    }
    if (!isLayoutCoordinate(gx) || !isLayoutCoordinate(gz)) {
      return {
        ok: false,
        errorKey: "build.layout.importInvalid",
        detail: `Decor #${i} must have integer coordinates within [-512, 512]`,
      };
    }
    if (!isAxialRot(rot)) {
      return { ok: false, errorKey: "build.layout.importInvalid", detail: `Decor #${i} has invalid rotation` };
    }
    const cells = decorFootprintCells(assetId, gx, gz, rot, furniture);
    if (!cells.every((cell) => isLayoutCoordinate(cell.gx) && isLayoutCoordinate(cell.gz) && walkable.has(cellKey(cell.gx, cell.gz)))) {
      return {
        ok: false,
        errorKey: "build.layout.importOutOfBounds",
        detail: `Decor ${assetId} at (${gx}, ${gz}) extends outside the room grid`,
      };
    }
    for (const cell of cells) {
      const key = cellKey(cell.gx, cell.gz);
      if (incomingDecorCells.has(key)) {
        return {
          ok: false,
          errorKey: "build.layout.importInvalid",
          detail: `Decor #${i} (${assetId}) overlaps another imported decor item at (${cell.gx}, ${cell.gz})`,
        };
      }
    }
    for (const cell of cells) {
      incomingDecorCells.add(cellKey(cell.gx, cell.gz));
    }
    desiredDecor.push({ assetId, gx, gz, rot });
  }

  const plan = buildSafeLayoutDiff(snapshot, batchLabel, desiredTiles, desiredDecor, makeId, extraSeatPoints, furniture, {
    replaceFootprint,
    tileLimit: MAX_LAYOUT_TILES,
  });
  if (plan.blockedBySeatCollision) {
    return {
      ok: false,
      errorKey: "build.layout.importInvalid",
      detail: "Layout mutation would move a companion or Guild Table onto existing decor",
    };
  }
  const chunks: BuildEditRequest[][] = [];
  for (let start = 0; start < plan.edits.length; start += MAX_LAYOUT_BATCH_EDITS) {
    chunks.push(plan.edits.slice(start, start + MAX_LAYOUT_BATCH_EDITS));
  }
  return {
    ok: true,
    plan: { ...plan, chunks },
    tileCount: desiredTiles.size,
    decorCount: desiredDecor.length,
  };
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
  const json = `${JSON.stringify(layout, null, 2)}\n`;
  const blob = new Blob([json], { type: "application/json;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = "noopener";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
