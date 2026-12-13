import type { TownObject } from "@acr/shared-types";

import { isLastProjectAnchor } from "../services/projectWorkspaces";
import { getFurnitureManifest } from "./assetPacks";
import { buildGhostSignature } from "./BuildGhost";
import { centerGrabOffsetForObject, grabOffsetForObject, rotateBuildDraft } from "./furnitureGeometry";
import { cellsOfBounds } from "./IsoMath";
import {
  computeResizedRugBounds,
  cursorForRugResize,
  hitTestRugResizeHandle,
  pickBestRugResizeHit,
  protectedCarpetStationCells,
  rugBoundsEqual,
  rugChangeDropsProtectedStations,
  rugResizeHandles,
  rugResizeKeepsProtectedStations,
} from "./rugResize";
import type { BuildPlacementDraft, BuildPlacementPreview, GridBounds } from "./types";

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

  // 6. Adjacent carpets resolve overlapping resize handle zones by containment first, then proximity.
  const adjacentA: GridBounds = { minGx: 0, minGz: 0, maxGx: 4, maxGz: 4 };
  const adjacentB: GridBounds = { minGx: 4, minGz: 0, maxGx: 8, maxGz: 4 };
  const adjacent = [
    { bounds: adjacentA, data: "A" },
    { bounds: adjacentB, data: "B" },
  ];
  const insideA = pickBestRugResizeHit(adjacent, { gx: 3.85, gz: 2.0 });
  assert(insideA?.data === "A" && insideA.handle.id === "maxX", "pointer inside carpet A targets carpet A even when B is later in order");
  const insideB = pickBestRugResizeHit(adjacent, { gx: 4.15, gz: 2.0 });
  assert(insideB?.data === "B" && insideB.handle.id === "minX", "pointer inside carpet B targets carpet B");
  const outsideNearA = pickBestRugResizeHit(adjacent, { gx: 3.9, gz: -0.15 });
  assert(outsideNearA?.data === "A" && outsideNearA.handle.id === "maxX_minZ", "pointer outside shared corner nearer A picks A");
  const outsideNearB = pickBestRugResizeHit(adjacent, { gx: 4.1, gz: -0.15 });
  assert(outsideNearB?.data === "B" && outsideNearB.handle.id === "minX_minZ", "pointer outside shared corner nearer B picks B");
  passed += 1;

  // 7. Consistent station protection rule: pure translation is allowed, resizing past stations is blocked.
  assert(
    !rugChangeDropsProtectedStations(rug, { minGx: 10, minGz: 10, maxGx: 14, maxGz: 14 }, protectedCells),
    "pure translation (same 4x4 size moved or redrawn elsewhere) is allowed consistently",
  );
  assert(
    rugChangeDropsProtectedStations(rug, { minGx: 10, minGz: 10, maxGx: 13, maxGz: 14 }, protectedCells),
    "resizing elsewhere (4x4 -> 3x4) that excludes stations is blocked",
  );
  assert(
    rugChangeDropsProtectedStations(rug, { minGx: 2, minGz: 2, maxGx: 4, maxGz: 6 }, protectedCells),
    "shrinking in place past a desk is blocked",
  );
  assert(
    !rugChangeDropsProtectedStations(rug, { minGx: 1, minGz: 1, maxGx: 7, maxGz: 7 }, protectedCells),
    "expanding in place while keeping stations inside is allowed",
  );
  passed += 1;

  // 8. "Send to Storage" only applies when removing the project's last remaining anchor.
  const twoAnchors = [
    makeObj("rug-a", "rug_pod", "rug_pod", 1, 1, "proj-a"),
    makeObj("desk-a", "coding_desk", "coding_desk", 2, 2, "proj-a"),
    makeObj("plant-a", "decor", "prop_plant", 3, 3, "proj-a"),
  ];
  assert(!isLastProjectAnchor(twoAnchors, twoAnchors[0]!), "carpet is not last anchor while coding desk remains");
  assert(!isLastProjectAnchor(twoAnchors, twoAnchors[1]!), "desk is not last anchor while carpet remains");
  assert(!isLastProjectAnchor(twoAnchors, twoAnchors[2]!), "decor is never a project anchor");
  assert(isLastProjectAnchor([twoAnchors[0]!, twoAnchors[2]!], twoAnchors[0]!), "sole remaining carpet sends project to storage");
  assert(isLastProjectAnchor([twoAnchors[1]!], twoAnchors[1]!), "sole remaining desk sends project to storage");
  passed += 1;

  // 9. BuildGhost signature differentiates 2x3 vs 3x2 previews with identical origin and cell count.
  const previewBase: Omit<BuildPlacementPreview, "cells" | "rugSize"> = {
    assetId: "rug_pod",
    stationKind: "rug_pod",
    gx: 2,
    gz: 2,
    rot: 0,
    valid: true,
    blockedReason: null,
    snappedProjectId: null,
    movingObjectId: "rug-1",
  };
  const sig2x3 = buildGhostSignature({
    ...previewBase,
    cells: cellsOfBounds({ minGx: 2, minGz: 2, maxGx: 4, maxGz: 5 }),
    rugSize: { w: 2, h: 3 },
  });
  const sig3x2 = buildGhostSignature({
    ...previewBase,
    cells: cellsOfBounds({ minGx: 2, minGz: 2, maxGx: 5, maxGz: 4 }),
    rugSize: { w: 3, h: 2 },
  });
  assert(sig2x3 !== sig3x2, "2x3 and 3x2 carpet previews never share a BuildGhost cache signature");
  passed += 1;

  // 10. Multi-grid grab offset preserves exact click tile on pick-up and tracks rotation cleanly.
  const bigCarpet: TownObject = {
    id: "rug-big",
    kind: "rug_pod",
    assetId: "rug_pod",
    gx: 1,
    gz: 1,
    rot: 0,
    projectId: "proj-a",
    metadata: { w: 5, h: 6 },
  };
  const carpetGrab = grabOffsetForObject(furniture, bigCarpet, { gx: 4.3, gz: 5.7 });
  assert(carpetGrab.gx === 3 && carpetGrab.gz === 4, "5x6 carpet grabbed at (4,5) records offset (3,4) so corner stays at (1,1)");
  const centerGrab = centerGrabOffsetForObject(furniture, bigCarpet);
  assert(centerGrab.gx === 2 && centerGrab.gz === 3, "carpet center grab offset lands inside the carpet center");

  const deskNw = makeObj("desk-nw", "coding_desk", "coding_desk", 5, 5, "proj-a", 2);
  const deskChairGrab = grabOffsetForObject(furniture, deskNw, { gx: 4.4, gz: 5.2 });
  assert(deskChairGrab.gx === -1 && deskChairGrab.gz === 0, "NW 2x1 desk grabbed on its chair at (4,5) records negative offset (-1,0)");
  let draft: BuildPlacementDraft = {
    assetId: "coding_desk",
    stationKind: "coding_desk",
    rot: 2,
    movingObjectId: "desk-nw",
    grabOffset: deskChairGrab,
  };
  draft = rotateBuildDraft(draft);
  assert(draft.rot === 3 && draft.grabOffset?.gx === 0 && draft.grabOffset?.gz === -1, "rotating NW desk to NE rotates chair offset to (0,-1)");
  draft = rotateBuildDraft(draft);
  assert(draft.rot === 0 && draft.grabOffset?.gx === 1 && draft.grabOffset?.gz === 0, "rotating NE desk to SE rotates chair offset to (1,0)");
  draft = rotateBuildDraft(draft);
  assert(draft.rot === 1 && draft.grabOffset?.gx === 0 && draft.grabOffset?.gz === 1, "rotating SE desk to SW rotates chair offset to (0,1)");
  draft = rotateBuildDraft(draft);
  assert(draft.rot === 2 && draft.grabOffset?.gx === -1 && draft.grabOffset?.gz === 0, "four quarter turns return grabOffset to exact start");

  const plant = makeObj("plant-single", "decor", "prop_plant", 5, 5, null, 0);
  const spriteTopGrab = grabOffsetForObject(furniture, plant, { gx: 4.2, gz: 4.1 });
  assert(spriteTopGrab.gx === 0 && spriteTopGrab.gz === 0, "clicking high on a 1x1 sprite clamps grabOffset to (0,0)");
  passed += 1;

  return { passed };
}
