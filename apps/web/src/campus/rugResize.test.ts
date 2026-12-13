import type { TownObject } from "@acr/shared-types";

import { getFurnitureManifest } from "./assetPacks";
import {
  computeResizedRugBounds,
  cursorForRugResize,
  hitTestRugResizeHandle,
  protectedCarpetStationCells,
  rugBoundsEqual,
  rugResizeHandles,
  rugResizeKeepsProtectedStations,
} from "./rugResize";
import type { GridBounds } from "./types";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`rugResize: ${message}`);
}

function makeObj(
  id: string,
  kind: TownObject["kind"],
  assetId: string,
  gx: number,
  gz: number,
  projectId: string | null,
  rot: TownObject["rot"] = 0,
): TownObject {
  return { id, kind, assetId, gx, gz, rot, projectId, metadata: {} };
}

export function runRugResizeTests(): { passed: number } {
  let passed = 0;
  const rug: GridBounds = { minGx: 2, minGz: 2, maxGx: 6, maxGz: 6 };

  // 1. Handle layout + corner/edge hit testing keeps the center clear.
  assert(rugResizeHandles(rug).length === 8, "carpet exposes 4 corners and 4 edges");
  assert(hitTestRugResizeHandle(rug, { gx: 4, gz: 4 }) === null, "carpet center is not a resize handle");
  assert(hitTestRugResizeHandle(rug, { gx: 6.1, gz: 6.05 })?.id === "maxX_maxZ", "outer corner hit snaps to maxX_maxZ");
  assert(hitTestRugResizeHandle(rug, { gx: 2.1, gz: 4.0 })?.id === "minX", "minX edge hit snaps to minX");
  assert(hitTestRugResizeHandle(rug, { gx: 4.0, gz: 6.15 })?.id === "maxZ", "maxZ edge hit snaps to maxZ");
  assert(hitTestRugResizeHandle(rug, { gx: 0.5, gz: 4.0 }) === null, "far point misses handles");
  passed += 1;

  // 2. Small 1x1 carpet still leaves its center clickable while corners remain grabbable.
  const tiny: GridBounds = { minGx: 3, minGz: 3, maxGx: 4, maxGz: 4 };
  assert(hitTestRugResizeHandle(tiny, { gx: 3.5, gz: 3.5 }) === null, "1x1 center stays free for pick-up");
  assert(hitTestRugResizeHandle(tiny, { gx: 4.1, gz: 4.1 })?.id === "maxX_maxZ", "1x1 outer corner is still grabbable");
  passed += 1;

  // 3. Cursors align with isometric projection axes.
  assert(cursorForRugResize({ minX: true, minZ: true }) === "ns-resize", "top corner resizes vertically");
  assert(cursorForRugResize({ maxX: true, minZ: true }) === "ew-resize", "right corner resizes horizontally");
  assert(cursorForRugResize({ maxX: true }) === "nwse-resize", "SE edge resizes along NW-SE");
  assert(cursorForRugResize({ maxZ: true }) === "nesw-resize", "SW edge resizes along NE-SW");
  passed += 1;

  // 4. Dragging edges/corners clamps to [1, maxSpan] without inverting.
  const grown = computeResizedRugBounds(rug, { maxX: true, maxZ: true }, { gx: 8.2, gz: 6.8 });
  assert(rugBoundsEqual(grown, { minGx: 2, minGz: 2, maxGx: 8, maxGz: 7 }), "corner drag updates both max edges");
  const clampedMin = computeResizedRugBounds(rug, { maxX: true }, { gx: 0.2, gz: 4 }, 32);
  assert(rugBoundsEqual(clampedMin, { minGx: 2, minGz: 2, maxGx: 3, maxGz: 6 }), "drag never shrinks below 1 tile");
  const clampedMax = computeResizedRugBounds(rug, { minX: true }, { gx: -100, gz: 4 }, 8);
  assert(rugBoundsEqual(clampedMax, { minGx: -2, minGz: 2, maxGx: 6, maxGz: 6 }), "drag respects maxSpan");
  passed += 1;

  // 5. Project-functional stations cannot drop off the carpet during resize, while decor can.
  const furniture = getFurnitureManifest("modern");
  const carpetObj = makeObj("rug-1", "rug_pod", "rug_pod", 2, 2, "proj-a");
  const objects: TownObject[] = [
    carpetObj,
    // 2x1 coding desk at (3,3) + (4,3)
    makeObj("desk-1", "coding_desk", "coding_desk", 3, 3, "proj-a", 0),
    // whiteboard at (2,4)
    makeObj("wb-1", "guild_whiteboard", "whiteboard", 2, 4, "proj-a", 0),
    // unbound quest bell sitting on the carpet at (3,5)
    makeObj("bell-1", "quest_bell", "quest_bell", 3, 5, null, 0),
    // decorative plant at (5,5) — allowed to drop off when shrinking!
    makeObj("plant-1", "decor", "prop_plant", 5, 5, null, 0),
    // station of same project that was ALREADY outside the carpet at (0,0) — must not block growing/resizing
    makeObj("desk-outside", "coding_desk", "coding_desk", 0, 0, "proj-a", 0),
  ];
  const protectedCells = protectedCarpetStationCells(carpetObj, rug, objects, furniture);
  assert(
    rugResizeKeepsProtectedStations({ minGx: 2, minGz: 2, maxGx: 5, maxGz: 6 }, protectedCells),
    "shrinking column 5 (which only holds decor) is allowed",
  );
  assert(
    !rugResizeKeepsProtectedStations({ minGx: 2, minGz: 2, maxGx: 4, maxGz: 6 }, protectedCells),
    "shrinking column 4 drops half of coding_desk and is blocked",
  );
  assert(
    !rugResizeKeepsProtectedStations({ minGx: 3, minGz: 2, maxGx: 6, maxGz: 6 }, protectedCells),
    "shrinking column 2 drops guild_whiteboard and is blocked",
  );
  assert(
    !rugResizeKeepsProtectedStations({ minGx: 2, minGz: 2, maxGx: 6, maxGz: 5 }, protectedCells),
    "shrinking row 5 drops quest_bell and is blocked",
  );
  assert(
    rugResizeKeepsProtectedStations({ minGx: 1, minGz: 1, maxGx: 7, maxGz: 7 }, protectedCells),
    "expanding carpet is allowed even when another station already sat outside",
  );
  passed += 1;

  return { passed };
}
