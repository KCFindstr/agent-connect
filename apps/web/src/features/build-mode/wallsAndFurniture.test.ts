import type { BuildEditRequest, CampusSnapshot } from "@acr/shared-types";

import { FURNITURE_ACTION_BY_ASSET } from "../../campus/functionalFurniture";
import { DEFAULT_ISO, gridToWorld } from "../../campus/IsoMath";
import { DEFAULT_WALL_STYLE, wallEditFor, wallSegmentAt, wallSlotOf } from "../../campus/wallStyles";
import { projectBuildEdit } from "../../services/buildProjection";
import { createDemoWorld } from "../../services/demo/world";
import { useUiStore } from "../../stores/uiStore";
import { runFurnitureAction } from "../actions/furnitureActions";
import { BUILD_CATALOG, catalogItemsForCategory, catalogLabelKey } from "./buildCatalog";
import { parseLayoutImportText, tryExportLayoutSnapshot } from "./layoutTransfer";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function apply(snapshot: CampusSnapshot, edit: BuildEditRequest): { snapshot: CampusSnapshot; inverse: BuildEditRequest } {
  const step = projectBuildEdit(snapshot, edit);
  return { snapshot: step.snapshot, inverse: step.undo.inverse };
}

export function runWallsAndFurnitureTests(): { passed: number } {
  let passed = 0;
  const room = { minGx: 0, minGz: 0, maxGx: 12, maxGz: 10 };

  // 1. Slots and hit-testing: a point above the floor line on each back wall resolves to its 2-tile slot.
  assert(wallSlotOf(-1) === -1 && wallSlotOf(0) === 0 && wallSlotOf(5) === 2, "slots cover even/odd wall cells");
  const nwFoot = gridToWorld(0, 5.5, 0, DEFAULT_ISO);
  const neFoot = gridToWorld(8.5, 0, 0, DEFAULT_ISO);
  const hit = (x: number, y: number) => wallSegmentAt(x, y, room, DEFAULT_ISO, 130);
  assert(hit(nwFoot.x, nwFoot.y - 60)?.side === "nw" && hit(nwFoot.x, nwFoot.y - 60)?.slot === 2, "NW wall cell 5 is slot 2");
  assert(hit(neFoot.x, neFoot.y - 60)?.side === "ne" && hit(neFoot.x, neFoot.y - 60)?.slot === 4, "NE wall cell 8 is slot 4");
  assert(hit(nwFoot.x, nwFoot.y + 10) === null && hit(nwFoot.x, nwFoot.y - 200) === null, "floor and sky are not walls");
  passed += 1;

  // 2. Brush edits: defaults are implicit, painting a default back removes the record, repeats are no-ops.
  assert(wallEditFor([], "nw", 0, DEFAULT_WALL_STYLE.nw) === null, "painting the default onto a default wall is a no-op");
  const set = wallEditFor([], "ne", 1, "wall_garden");
  assert(set?.kind === "set_wall" && set.wall.style === "wall_garden", "a new style becomes set_wall");
  assert(wallEditFor([{ side: "ne", slot: 1, style: "wall_garden" }], "ne", 1, "wall_garden") === null, "same style is a no-op");
  assert(wallEditFor([{ side: "ne", slot: 1, style: "wall_garden" }], "ne", 1, "wall_wood")?.kind === "remove_wall", "back to default removes");
  passed += 1;

  // 3. Projection + undo, and the allowlist (mirrors Rust `apply_build_edit`).
  const base = createDemoWorld("en").snapshot;
  assert((base.walls ?? []).some((w) => w.style === "wall_brick") && (base.walls ?? []).some((w) => w.style === "wall_garden"), "demo shows restyled walls");
  for (const assetId of ["prop_server_rack", "prop_portal_arch"]) {
    assert(base.objects.some((o) => o.assetId === assetId), `demo places ${assetId}`);
  }
  const painted = apply(base, { kind: "set_wall", wall: { side: "nw", slot: 0, style: "wall_garden" } });
  assert(painted.snapshot.walls?.some((w) => w.side === "nw" && w.slot === 0 && w.style === "wall_garden"), "set_wall shows at once");
  assert(painted.inverse.kind === "remove_wall", "first restyle undoes to remove_wall");
  const undone = apply(painted.snapshot, painted.inverse);
  assert(JSON.stringify(undone.snapshot.walls) === JSON.stringify(base.walls), "undo restores the walls exactly");
  let rejected = false;
  try {
    projectBuildEdit(base, { kind: "set_wall", wall: { side: "nw", slot: 0, style: "wall_lava" } });
  } catch {
    rejected = true;
  }
  assert(rejected, "unknown wall styles are rejected");
  passed += 1;

  // 4. Layout files carry walls; importing one without walls resets them, with only wall edits for walls.
  const exported = tryExportLayoutSnapshot(base, "2026-12-18T00:00:00Z");
  assert(exported.ok && exported.layout.walls?.length === base.walls?.length, "export carries restyled walls");
  const plain = tryExportLayoutSnapshot({ ...base, walls: [] }, "2026-12-18T00:00:00Z");
  assert(plain.ok && plain.layout.walls === undefined, "default walls stay out of the file");
  const roundTrip = parseLayoutImportText(JSON.stringify(exported.layout), base);
  assert(roundTrip.ok && !roundTrip.plan.chunks.flat().some((e) => e.kind === "set_wall" || e.kind === "remove_wall"), "same walls import as no wall edits");
  const reset = parseLayoutImportText(JSON.stringify(plain.layout), base);
  assert(reset.ok && reset.plan.chunks.flat().filter((e) => e.kind === "remove_wall").length === base.walls?.length, "a wall-less layout resets walls");
  const badWall = parseLayoutImportText(JSON.stringify({ ...plain.layout, walls: [{ side: "nw", slot: 999, style: "wall_brick" }] }), base);
  assert(!badWall.ok, "out-of-range wall slots are rejected");
  passed += 1;

  // 5. Catalog: a Walls tab with all four styles, themed names, and the two functional pieces.
  const walls = catalogItemsForCategory("walls");
  assert(walls.length === 4 && walls.every((item) => item.mode === "wall"), "Walls tab lists the four wall brushes");
  const brick = BUILD_CATALOG.find((item) => item.assetId === "wall_brick");
  assert(brick && catalogLabelKey(brick, "pack-fantasy") === "build.item.guildStone", "themes rename wall styles");
  passed += 1;

  // 6. Functional furniture opens its panel (or cycles the lighting).
  const ui = useUiStore.getState;
  assert(Object.keys(FURNITURE_ACTION_BY_ASSET).length === 7, "seven pieces of functional furniture");
  runFurnitureAction("harnesses");
  assert(ui().settingsOpen && ui().settingsTab === "harnesses", "server rack opens Harnesses & Trust");
  runFurnitureAction("companion");
  assert(ui().settingsTab === "companion", "portal opens Remote Companion");
  ui().setSettingsOpen(false);
  runFurnitureAction("careers");
  assert(ui().statsOpen && ui().statsTab === "careers", "trophy case opens careers");
  ui().setStatsOpen(false);
  ui().setLightingMood("morning");
  runFurnitureAction("lighting");
  assert(ui().lightingMood === "afternoon", "arcade cycles the lighting mood");
  passed += 1;

  return { passed };
}
