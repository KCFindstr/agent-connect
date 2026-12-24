import type { AxialRotation, TownObject, TownTile } from "@acr/shared-types";
import { LineSegments, Texture } from "three";

import { AssetPackLoader } from "./AssetPackLoader";
import { BUNDLED_FURNITURE_BY_THEME, BUNDLED_RIGS, getFurnitureManifest } from "./assetPacks";
import { carpetAt } from "./furnitureGeometry";
import { DEFAULT_ISO, cellKey } from "./IsoMath";
import { resolveCampusPalette } from "./palette";
import { fitProjectTagBetweenHud } from "./projectTagPlacement";
import { rugAxisSegments } from "./rugSlices";
import { TileMapLayer } from "./TileMapLayer";
import type { FurnitureLayerSpec, RigArmVariantKey, RotationKey } from "./types";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

class TestAssetLoader extends AssetPackLoader {
  private readonly stub = new Texture({ width: 416, height: 222 });
  override getTexture(): Texture { return this.stub; }
  override utilityTexture(): Texture { return this.stub; }
}

const ROTATION_KEYS: readonly RotationKey[] = ["0", "1", "2", "3"];
const RAISE_DEG_BOUNDS: Readonly<Partial<Record<RigArmVariantKey, readonly [number, number]>>> = {
  raisedArmNear: [-75, 30],
  raisedArmFar: [-30, 75],
  raisedBackArmNear: [-30, 75],
  raisedBackArmFar: [-75, 30],
  mouthArm: [-75, 20],
  sipArm: [-75, 20],
  holdArm: [-30, 30],
};

function validateStaticAssetPacks(): void {
  // Validate bundled rigs.json: all 5 characters, finite dims/scales, acyclic sockets, unit deform axes, and cup/arm variants.
  assert(BUNDLED_RIGS.packId === "pack-fantasy", "rigs.json packId is pack-fantasy");
  assert(BUNDLED_RIGS.kinematics.walkCurves.pyCurve.length >= 2, "pyCurve has >= 2 keyframes");
  assert(BUNDLED_RIGS.kinematics.walkCurves.squashCurve.length >= 2, "squashCurve has >= 2 keyframes");
  assert(BUNDLED_RIGS.kinematics.walkCurves.legCurveDeg.length >= 2, "legCurveDeg has >= 2 keyframes");
  for (const id of ["gemini", "claude", "gpt", "grok", "deepseek"] as const) {
    const c = BUNDLED_RIGS.characters[id];
    assert(c !== undefined, `rigs.json ships ${id}`);
    assert(c.drag.width > 0 && c.drag.height > 0 && Number.isFinite(c.drag.scale), `${id}.drag has valid dims`);
    for (const viewName of ["front", "back"] as const) {
      const view = c[viewName];
      assert(view.zOrder.length > 0, `${id}.${viewName} has non-empty zOrder`);
      for (const zKey of view.zOrder) {
        assert(zKey in view.parts, `${id}.${viewName}.zOrder key "${zKey}" exists in parts`);
      }
      for (const [partKey, part] of Object.entries(view.parts)) {
        assert(part.width >= 1 && part.width <= 8192 && part.height >= 1 && part.height <= 8192, `${id}.${viewName}.${partKey} dims valid`);
        assert(Number.isFinite(part.scale) && part.scale > 0, `${id}.${viewName}.${partKey} scale valid`);
        if (part.restDeg !== null) assert(part.restDeg >= -90 && part.restDeg <= 90, `${id}.${viewName}.${partKey}.restDeg in [-90, 90]`);
        if (part.restBendDeg !== null) assert(part.restBendDeg >= -60 && part.restBendDeg <= 60, `${id}.${viewName}.${partKey}.restBendDeg in [-60, 60]`);
        if (part.workDeg !== null) assert(part.workDeg >= -10 && part.workDeg <= 60, `${id}.${viewName}.${partKey}.workDeg in [-10, 60]`);
        if (part.parentPart !== null) {
          assert(part.parentPart in view.parts && part.socket !== null, `${id}.${viewName}.${partKey} socketed to existing part`);
          const seen = new Set<string>([partKey]);
          let cursor: string | null = part.parentPart;
          while (cursor !== null) {
            assert(!seen.has(cursor), `${id}.${viewName}.${partKey} has parent cycle through ${cursor}`);
            seen.add(cursor);
            cursor = view.parts[cursor]?.parentPart ?? null;
          }
        }
        if (part.deform) {
          const d = part.deform;
          assert(Math.abs(Math.hypot(d.axis.x, d.axis.y) - 1) < 1e-6, `${id}.${viewName}.${partKey} deform axis normalized`);
          assert(d.segments.x >= 1 && d.segments.x <= 32 && d.segments.y >= 1 && d.segments.y <= 32, `${id}.${viewName}.${partKey} deform segments in 1..32`);
          assert(d.stiffness >= 0 && d.stiffness <= 1 && d.weightPower >= 0.1 && d.weightPower <= 8, `${id}.${viewName}.${partKey} deform params valid`);
          if (d.band) assert(d.band.from >= 0 && d.band.to <= 1 && d.band.from < d.band.to, `${id}.${viewName}.${partKey} deform band valid`);
        }
      }
    }
    assert(c.armVariants.holdArm !== undefined && c.armVariants.sipArm !== undefined, `${id} ships holdArm + sipArm`);
    for (const [vk, variant] of Object.entries(c.armVariants)) {
      if (!variant) continue;
      assert(variant.width >= 1 && variant.height >= 1, `${id}.armVariants.${vk} dims valid`);
      if (variant.scale !== null) assert(variant.scale >= 0.05 && variant.scale <= 10, `${id}.armVariants.${vk}.scale in [0.05, 10]`);
      if (variant.raiseDeg !== null) {
        const [min, max] = RAISE_DEG_BOUNDS[vk as RigArmVariantKey] ?? [-75, -10];
        assert(variant.raiseDeg >= min && variant.raiseDeg <= max, `${id}.armVariants.${vk}.raiseDeg in [${min}, ${max}]`);
      }
      if (variant.frontFrom !== null) assert(variant.frontFrom >= 0 && variant.frontFrom <= 1, `${id}.armVariants.${vk}.frontFrom in [0, 1]`);
    }
  }

  // Validate all 3 bundled theme furniture.json packs.
  const checkLayer = (layer: FurnitureLayerSpec, label: string): void => {
    assert(layer.width >= 1 && layer.width <= 8192 && layer.height >= 1 && layer.height <= 8192, `${label} dims valid`);
    assert(layer.verticalStrips.length > 0, `${label} has verticalStrips`);
    for (const s of layer.verticalStrips) {
      assert(
        Number.isInteger(s.x) && Number.isInteger(s.y) && Number.isInteger(s.width) && Number.isInteger(s.height) &&
          s.x >= 0 && s.y >= 0 && s.width >= 1 && s.height >= 1 && s.x + s.width <= layer.width && s.y + s.height <= layer.height,
        `${label} strip ${s.stripIndex} fits inside ${layer.width}x${layer.height}`,
      );
      assert(Number.isInteger(s.tileAnchor.dx) && Number.isInteger(s.tileAnchor.dz), `${label} strip anchor is integer`);
    }
  };
  for (const [theme, furniture] of Object.entries(BUNDLED_FURNITURE_BY_THEME)) {
    assert(furniture.projection.tileWidthPx > 0 && furniture.projection.tileHeightPx > 0, `${theme} projection valid`);
    for (const requiredTile of ["tile_wood", "tile_stone", "tile_accent", "rug_pod", "wall_window", "wall_wood", "wall_brick", "wall_garden"] as const) {
      assert(furniture.tiles[requiredTile] !== undefined, `${theme} ships ${requiredTile}`);
    }
    for (const wallStyle of ["wall_window", "wall_wood", "wall_brick", "wall_garden"] as const) {
      const wall = furniture.tiles[wallStyle];
      assert(wall?.kind === "wall" && wall.size[0] === 408 && wall.size[1] === 512 && wall.verticalStrips.length === 2, `${theme} ${wallStyle} is a 2-strip 408x512 wall`);
    }
    for (const requiredItem of ["prop_server_rack", "prop_portal_arch"] as const) {
      assert(furniture.items[requiredItem]?.rotations !== null && furniture.items[requiredItem] !== undefined, `${theme} ships rotatable ${requiredItem}`);
    }
    assert(furniture.tiles.tile_stone?.size[0] === 416 && furniture.tiles.tile_stone?.size[1] === 222, `${theme} tile_stone is 416x222`);
    for (const [itemId, item] of Object.entries(furniture.items)) {
      const base = item.footprint;
      assert(Number.isInteger(base.w) && base.w >= 1 && base.w <= 32 && Number.isInteger(base.h) && base.h >= 1 && base.h <= 32, `${theme}.${itemId} footprint valid`);
      for (const rk of ROTATION_KEYS) {
        const expected = rk === "0" || rk === "2" ? base : { w: base.h, h: base.w };
        const fp = item.footprintsByRotation[rk];
        assert(fp.w === expected.w && fp.h === expected.h, `${theme}.${itemId}.footprintsByRotation.${rk} matches ${expected.w}x${expected.h}`);
        if (item.rotations) {
          const rot = item.rotations[rk];
          assert(rot.footprint.w === expected.w && rot.footprint.h === expected.h, `${theme}.${itemId}.rotations.${rk}.footprint matches`);
          checkLayer(rot.frontLayer, `${theme}.${itemId}.rotations.${rk}.frontLayer`);
          if (rot.backLayer) checkLayer(rot.backLayer, `${theme}.${itemId}.rotations.${rk}.backLayer`);
        }
      }
      if (!item.rotations) {
        assert(item.layers.front !== null, `${theme}.${itemId} non-rotatable prop has layers.front`);
        checkLayer(item.layers.front, `${theme}.${itemId}.layers.front`);
      }
    }
    for (const stationId of ["coding_desk", "browser_bay", "drawing_corner", "research_nook", "whiteboard"] as const) {
      const station = furniture.items[stationId];
      assert(station?.rotations !== null && station?.rotations !== undefined, `${theme}.${stationId} defines per-direction rotations`);
      for (const rk of ROTATION_KEYS) {
        const rot = station.rotations[rk];
        assert(rot.seatAnchorGrid !== null && rot.sitFacing !== null, `${theme}.${stationId}.rotations.${rk} defines seatAnchorGrid + sitFacing`);
      }
    }
  }
}

export function runTileMapLayerTests(): { passed: number } {
  validateStaticAssetPacks();
  const furniture = getFurnitureManifest("fantasy");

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
    { id: "desk", kind: "coding_desk", assetId: "coding_desk", gx: 3, gz: 3, rot: 0, projectId: "desk", metadata: {} },
  ];
  const under = (gx: number, gz: number): string | null => carpetAt(rugs, gx, gz)?.id ?? null;
  assert(under(2, 2) === "wide" && under(6, 4) === "wide" && under(7, 2) === null && under(2, 5) === null, "A 5 by 3 carpet covers exactly its cells");
  assert(under(12, 6) === "turned" && under(13, 2) === null && under(12, 7) === null, "A quarter turn swaps the carpet's sides");
  assert(under(3, 13) === "default" && under(4, 10) === null, "A carpet without a size is 4 by 4");
  assert(under(3, 3) === "wide", "Other furniture never counts as a carpet");
  assert(carpetAt([...rugs, carpet("top", 4, 3, 0, { w: 1, h: 1 })], 4, 3)?.id === "top", "The carpet laid last wins where two meet");
  return { passed: 6 };
}
