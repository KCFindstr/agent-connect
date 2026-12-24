/** The edits a whole-room layout import makes to a room, as the daemon works them out. */
import type { BuildEditRequest, CampusLayoutExport, CampusSnapshot, TownObject, TownTile, TownWall } from "@acr/shared-types";
import { COIN_MINT_ASSET_ID } from "@acr/shared-types";

/** The part of a room a layout describes: floor, back walls, and unbound decor (the Mint included). */
function layoutOf(snapshot: CampusSnapshot): { tiles: TownTile[]; decor: TownObject[]; walls: TownWall[] } {
  return {
    tiles: snapshot.tiles,
    decor: snapshot.objects.filter((object) => object.kind === "decor" && object.projectId === null),
    walls: snapshot.walls ?? [],
  };
}

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * The daemon's `layout_diff`: edits that turn `snapshot` into `layout`, matching decor by id, so a saved layout is
 * priced against the room it lands on now. The Mint is never removed or duplicated; a layout can only move it.
 */
export function layoutImportDiff(snapshot: CampusSnapshot, layout: CampusLayoutExport): BuildEditRequest[] {
  const before = layoutOf(snapshot);
  const isMint = (object: TownObject): boolean => object.assetId === COIN_MINT_ASSET_ID;
  const tileKey = (gx: number, gz: number): string => `${gx},${gz}`;
  const oldTiles = new Map(before.tiles.map((tile) => [tileKey(tile.gx, tile.gz), tile]));
  const newTiles = new Set(layout.tiles.map((tile) => tileKey(tile.gx, tile.gz)));
  const oldWalls = new Map(before.walls.map((wall) => [`${wall.side}:${wall.slot}`, wall]));
  const afterWalls = layout.walls ?? [];
  const newWalls = new Set(afterWalls.map((wall) => `${wall.side}:${wall.slot}`));
  const oldDecor = new Map(before.decor.map((object) => [object.id, object]));
  const newDecor = new Map(layout.decor.map((object) => [object.id, object]));
  const edits: BuildEditRequest[] = [];
  for (const tile of before.tiles) {
    if (!newTiles.has(tileKey(tile.gx, tile.gz))) edits.push({ kind: "remove_tile", gx: tile.gx, gz: tile.gz });
  }
  for (const tile of layout.tiles) {
    const old = oldTiles.get(tileKey(tile.gx, tile.gz));
    if (!old || old.tileKind !== tile.tileKind || (old.variant ?? null) !== (tile.variant ?? null)) {
      edits.push({ kind: "set_tile", tile: { ...tile, variant: tile.variant ?? null } });
    }
  }
  for (const wall of before.walls) {
    if (!newWalls.has(`${wall.side}:${wall.slot}`)) edits.push({ kind: "remove_wall", side: wall.side, slot: wall.slot });
  }
  for (const wall of afterWalls) {
    if (oldWalls.get(`${wall.side}:${wall.slot}`)?.style !== wall.style) edits.push({ kind: "set_wall", wall });
  }
  for (const object of before.decor) {
    const next = newDecor.get(object.id);
    if (!isMint(object) && !(next && sameJson(next, object))) edits.push({ kind: "remove_object", objectId: object.id });
  }
  for (const object of layout.decor) {
    const old = oldDecor.get(object.id);
    if (old && sameJson(old, object)) continue;
    if (old && isMint(old)) {
      if (isMint(object) && (old.gx !== object.gx || old.gz !== object.gz || old.rot !== object.rot)) {
        edits.push({ kind: "move_object", objectId: object.id, gx: object.gx, gz: object.gz, rot: object.rot });
      }
      continue;
    }
    if (isMint(object)) continue;
    edits.push({ kind: "place_object", object: { ...object, kind: "decor", projectId: null } });
  }
  return edits;
}
