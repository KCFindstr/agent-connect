import type { AxialRotation, TownObject, TownTile } from "@acr/shared-types";
import { LineSegments, Texture } from "three";

import shippedFurniture from "../../../../assets/pack-default/furniture.json";
import { AssetPackLoader } from "./AssetPackLoader";
import { createFallbackFurnitureManifest } from "./fallbackManifests";
import { DEFAULT_ISO, cellKey } from "./IsoMath";
import { parseFurnitureManifest } from "./manifestParsers";
import { resolveCampusPalette } from "./palette";
import { rugAxisSegments } from "./rugSlices";
import { carpetAt } from "./furnitureGeometry";
import { fitProjectTagBetweenHud } from "./projectTagPlacement";
import { TileMapLayer } from "./TileMapLayer";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

class TestAssetLoader extends AssetPackLoader {
  private readonly stub = new Texture({ width: 416, height: 222 });
  override getTexture(): Texture { return this.stub; }
  override utilityTexture(): Texture { return this.stub; }
}

export function runTileMapLayerTests(): { passed: number } {
  const furniture = createFallbackFurnitureManifest();
  const shipped = parseFurnitureManifest(shippedFurniture);
  for (const [id, item] of Object.entries(shipped.items)) {
    assert(JSON.stringify(furniture.items[id]) === JSON.stringify(item), "Fallback geometry differs for " + id);
  }
  assert(JSON.stringify(furniture) === JSON.stringify(shipped), "The full default furniture manifest matches the shipped pack");

  const palette = resolveCampusPalette();
  const loader = new TestAssetLoader(palette);
  const layer = new TileMapLayer({ furniture, palette, loader, proj: DEFAULT_ISO });
  const tile = (gx: number, gz: number): TownTile => ({ gx, gz, tileKind: "tile_wood", variant: null });
  // Cover both axes across -8, 0 and 8, including three separate seams in each direction.
  const coords = [-9, -8, -1, 0, 7, 8];
  const tiles = [
    ...coords.map((x) => tile(x, 0)),
    ...coords.map((z) => tile(2, z)),
    ...Array.from({ length: 64 }, (_, i) => tile(16 + (i % 8) * 8, 16 + Math.floor(i / 8) * 8)),
  ];
  const room = { minGx: -9, minGz: -9, maxGx: 73, maxGz: 73 };
  layer.setTiles(tiles, room);
  layer.cullToBounds(room);

  const edges = new Map<string, string>();
  layer.floorRoot.traverse((node) => {
    if (!(node instanceof LineSegments) || !node.parent?.name.startsWith("grid-chunk:")) return;
    const vertices = node.geometry.getAttribute("position");
    for (let i = 0; i < vertices.count; i += 2) {
      const from = cellKey(vertices.getX(i), vertices.getZ(i));
      const to = cellKey(vertices.getX(i + 1), vertices.getZ(i + 1));
      const edge = [from, to].sort().join("|");
      assert(!edges.has(edge), "Duplicate grid edge " + edge);
      edges.set(edge, node.parent.name);
    }
  });
  for (const seam of [-8, 0, 8]) {
    const chunk = Math.floor(seam / 8);
    assert(edges.get([cellKey(seam, 0), cellKey(seam, 1)].sort().join("|")) === "grid-chunk:" + cellKey(chunk, 0), "East tile owns seam");
    assert(edges.get([cellKey(2, seam), cellKey(3, seam)].sort().join("|")) === "grid-chunk:" + cellKey(0, chunk), "South tile owns seam");
  }
  assert(edges.has("8,1|9,1") && edges.has("9,0|9,1"), "Outer south/east edges are preserved");
  const node = (name: string) => {
    const group = layer.floorRoot.getObjectByName(name);
    assert(group, "Expected chunk " + name);
    return group;
  };
  const untouched = node("floor-chunk:1,0");
  const grid = node("grid-chunk:0,0");
  const before = node("floor-chunk:0,0");
  const tilesRoot = node("campus:floor-chunks");
  const gridRoot = node("campus:grid-chunks");
  assert(tilesRoot.children.length >= 64 && tilesRoot.children.length === gridRoot.children.length, "Full view attaches all floor and grid chunks");
  const viewport = { minGx: 0.25, minGz: 0.25, maxGx: 2, maxGz: 2 };
  assert(layer.cullToBounds(viewport), "Shrinking the viewport changes the scene");
  assert(tilesRoot.children.length === 1 && gridRoot.children.length === 1, "Only the visible floor and grid chunk remain attached");
  assert(tilesRoot.children[0] === before && untouched.parent === null, "Off-screen floor chunks leave the scene graph");
  assert(!layer.cullToBounds({ ...viewport, minGx: 0.5 }), "Panning within the same chunks and wall window leaves the scene unchanged");
  const overrides = new Map([[cellKey(0, 0), { ...tile(0, 0), tileKind: "tile_stone" }]]);
  assert(layer.setPreviewTiles(overrides), "A new brush preview changes the affected chunk");
  const previewed = node("floor-chunk:0,0");
  assert(previewed !== before && previewed.visible, "Replacement retains chunk visibility");
  assert(untouched.parent === null && node("grid-chunk:0,0") === grid, "Preview preserves detached chunks and unrelated grid meshes");
  assert(!layer.setPreviewTiles(overrides), "An unchanged brush preview leaves the geometry alone");
  overrides.set(cellKey(8, 0), { ...tile(8, 0), tileKind: "tile_stone" });
  layer.setPreviewTiles(overrides);
  assert(node("floor-chunk:0,0") === previewed && tilesRoot.children.length === 1, "Off-screen brush changes stay detached");
  layer.setPreviewTiles(null);
  assert(node("floor-chunk:0,0") !== previewed && node("grid-chunk:0,0") === grid, "Clearing the preview restores changed floor chunks");
  const restored = node("floor-chunk:0,0");
  assert(layer.cullToBounds({ minGx: -8, minGz: 0, maxGx: -7.5, maxGz: 1 }), "Moving across a chunk boundary changes the scene");
  assert(node("floor-chunk:-1,0").parent === tilesRoot && restored.parent === null && grid.parent === null, "The viewport detaches both kinds of exited chunk");
  layer.destroy();
  loader.destroy();

  const preferred = { x: 200, y: 390 };
  const horizontal = { minCenterX: 80, maxCenterX: 320, halfWidth: 65 };
  const vertical = { top: 8, bottom: 392, height: 150 };
  const hud = [
    { x0: 0, x1: 400, y0: 0, y1: 88 },
    { x0: 0, x1: 400, y0: 310, y1: 400 },
    { x0: 120, x1: 280, y0: 95, y1: 140 },
  ];
  const fallback = fitProjectTagBetweenHud(preferred, horizontal, vertical, hud);
  assert(fallback && fallback.y > 140 && fallback.y + vertical.height < 310, "Fallback stays between measured HUD obstacles");
  assert(!fitProjectTagBetweenHud(preferred, horizontal, { ...vertical, height: 230 }, hud), "No fallback when no slot can fit the measured card");
  const alternate = fitProjectTagBetweenHud(preferred, horizontal, vertical, [
    ...hud.slice(0, 2), { x0: 155, x1: 240, y0: 100, y1: 305 },
  ]);
  assert(alternate && alternate.x !== preferred.x, "A horizontal alternative can open a vertical slot");

  // Carpets of any size: the border keeps its printed width and the art never jumps at a seam.
  assert(JSON.stringify(rugAxisSegments(2, 2)) === JSON.stringify([{ from: 0, to: 2, artFrom: 0, artTo: 1 }]), "A natural-size carpet is one piece");
  assert(rugAxisSegments(1, 2).length === 1, "A smaller carpet shrinks the whole art");
  for (let length = 3; length <= 32; length += 1) {
    const segments = rugAxisSegments(length, 2);
    const first = segments[0];
    const last = segments[segments.length - 1];
    assert(first && last && first.from === 0 && Math.abs(last.to - length) < 1e-9, `Segments cover all ${length} tiles`);
    assert(Math.abs(first.to - 0.6) < 1e-9 && Math.abs(last.to - last.from - 0.6) < 1e-9, `Borders keep their size at ${length}`);
    assert(segments.length % 2 === 1, `An odd number of middle copies at ${length}`);
    for (let index = 1; index < segments.length; index += 1) {
      const before = segments[index - 1];
      const after = segments[index];
      assert(before && after && Math.abs(before.to - after.from) < 1e-9 && Math.abs(before.artTo - after.artFrom) < 1e-9, `No seam jump at ${length}`);
      const scale = (after.to - after.from) / Math.abs(after.artTo - after.artFrom) / 2;
      assert(index === segments.length - 1 || (scale > 0.5 && scale < 1.8), `Pattern stays near its printed scale at ${length}`);
    }
  }

  // A Quest Bell belongs to the project of the carpet under it, whatever the carpet's size and turn.
  const carpet = (id: string, gx: number, gz: number, rot: AxialRotation, metadata: Record<string, unknown>): TownObject => ({
    id, kind: "rug_pod", assetId: "rug_pod", gx, gz, rot, projectId: id, metadata,
  });
  const rugs: TownObject[] = [
    carpet("wide", 2, 2, 0, { w: 5, h: 3 }),
    carpet("turned", 10, 2, 1, { w: 5, h: 3 }),
    carpet("default", 0, 10, 0, {}),
    carpet("aliased", 20, 20, 0, { width: 2, height: 1 }),
    { id: "desk", kind: "coding_desk", assetId: "coding_desk", gx: 3, gz: 3, rot: 0, projectId: "desk", metadata: {} },
  ];
  const under = (gx: number, gz: number): string | null => carpetAt(rugs, gx, gz)?.id ?? null;
  assert(under(2, 2) === "wide" && under(6, 4) === "wide" && under(7, 2) === null && under(2, 5) === null, "A 5 by 3 carpet covers exactly its cells");
  assert(under(12, 6) === "turned" && under(13, 2) === null && under(12, 7) === null, "A quarter turn swaps the carpet's sides");
  assert(under(3, 13) === "default" && under(4, 10) === null, "A carpet without a size is 4 by 4");
  assert(under(21, 20) === "aliased" && under(20, 21) === null, "width and height are read like w and h");
  assert(under(3, 3) === "wide", "Other furniture never counts as a carpet");
  assert(carpetAt([...rugs, carpet("top", 4, 3, 0, { w: 1, h: 1 })], 4, 3)?.id === "top", "The carpet laid last wins where two meet");
  return { passed: 6 };
}
