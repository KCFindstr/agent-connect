/**
 * Unit tests for Wave 2 Build Mode features:
 * - Demo starter campus zero-collision layout & Wave 2 showcase pieces
 * - Curated Room Presets zero-collision safety (never touches stations, carpets, projects, or seats)
 * - Layout JSON export privacy (zero repo paths / projects / seats / stations)
 * - Layout JSON import schema validation & rejection of malformed / non-decor / out-of-bounds / oversized payloads
 * - Demo `batch` atomic rollback & 1-click Undo round-trip
 * - Build catalog categories, footprints, and floor brush paths
 */
import type { CampusSnapshot, TownObject } from "@acr/shared-types";

import { resolveAssetCandidates, shouldUseDefaultScenePack } from "../../campus/AssetPackLoader";
import { sampleBrushStrokeSegment } from "../../campus/CampusEngine";
import { cellKey } from "../../campus/IsoMath";
import { createFallbackFurnitureManifest } from "../../campus/fallbackManifests";
import { computePodLayouts, computeSeatHome, indexScene } from "../../campus/sceneModel";
import { applyDemoBuildEdit } from "../../services/demo/buildEdits";
import { seedObjects, seedProjects, seedSeats, seedTiles } from "../../services/demo/seedCampus";
import type { DemoWorld } from "../../services/demo/world";
import { FloorWriteTracker, ScopedSerialQueue, fetchPostCommitSnapshot } from "../../stores/guild/buildActions";
import { createBuildModeSessionFence } from "./BuildModeDock";
import { projectSetupTrustMatches } from "./ProjectSetupModal";
import { BUILD_CATALOG, catalogItemsForCategory, isAllowedFloorTileKind } from "./buildCatalog";
import {
  MAX_IMPORT_BYTES,
  MAX_IMPORT_DECOR,
  MAX_LAYOUT_TILES,
  exportLayoutSnapshot,
  parseLayoutImportText,
  tryExportLayoutSnapshot,
  validateLayoutImport,
} from "./layoutTransfer";
import { MAX_LAYOUT_BATCH_EDITS, ROOM_PRESETS, objectFootprintCells, planRoomPreset } from "./roomPresets";

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) {
    throw new Error(`roomPresets test failed: ${message}`);
  }
}

function makeDemoSnapshot(): CampusSnapshot {
  return {
    daemonEpoch: 1,
    schemaVersion: 1,
    tiles: seedTiles(),
    objects: seedObjects("en"),
    projects: seedProjects("en"),
    seats: seedSeats("en"),
    runtimes: [],
    generatedAt: "2026-12-01T00:00:00Z",
  };
}

function makeWorld(snapshot: CampusSnapshot): DemoWorld {
  return {
    snapshot,
    undoOrphanedSnapshots: new Map(),
  } as unknown as DemoWorld;
}

function tileSignature(snapshot: CampusSnapshot): string {
  return [...snapshot.tiles]
    .sort((a, b) => a.gz - b.gz || a.gx - b.gx)
    .map((t) => `${t.gx},${t.gz}:${t.tileKind}`)
    .join("|");
}

function objectSignature(objects: readonly TownObject[]): string {
  return [...objects]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((o) => `${o.id}:${o.kind}:${o.assetId}@${o.gx},${o.gz}:${o.rot}:${o.projectId ?? ""}`)
    .join("|");
}

export async function runRoomPresetsTests(): Promise<{ passed: number }> {
  let passed = 0;

  // 1. Starter demo campus: zero solid footprint collisions and includes Wave 2 showcase pieces.
  {
    const snap = makeDemoSnapshot();
    const walkable = new Set(snap.tiles.map((t) => cellKey(t.gx, t.gz)));
    const occupied = new Map<string, string>();
    for (const obj of snap.objects) {
      if (obj.kind === "rug_pod") continue;
      for (const cell of objectFootprintCells(obj)) {
        const key = cellKey(cell.gx, cell.gz);
        assert(walkable.has(key), `starter object ${obj.id} cell ${key} must be inside walkable grid`);
        assert(!occupied.has(key), `starter object ${obj.id} collides with ${occupied.get(key)} at ${key}`);
        occupied.set(key, obj.id);
      }
    }
    const assetIds = new Set(snap.objects.map((o) => o.assetId));
    assert(assetIds.has("prop_sofa"), "demo starter campus includes prop_sofa");
    assert(assetIds.has("prop_coffee_bar"), "demo starter campus includes prop_coffee_bar");
    assert(assetIds.has("prop_cat_tree"), "demo starter campus includes prop_cat_tree");
    assert(snap.tiles.some((t) => t.tileKind === "tile_accent"), "demo starter campus includes tile_accent border");
    passed += 1;
  }

  // 2. All 3 Room Presets never move, remove, or touch stations, carpets, projects, or seats.
  {
    for (const preset of ROOM_PRESETS) {
      const world = makeWorld(makeDemoSnapshot());
      const protectedBefore = objectSignature(world.snapshot.objects.filter((o) => o.kind !== "decor"));
      const seatsBefore = JSON.stringify(world.snapshot.seats);
      const projectsBefore = JSON.stringify(world.snapshot.projects);
      const plan = planRoomPreset(preset.id, world.snapshot, preset.id);
      assert(!plan.exceedsBatchLimit && plan.edits.length <= 256, `preset ${preset.id} fits within 256-edit budget`);
      if (preset.id !== "cozy_studio") {
        assert(plan.edits.length > 0, `preset ${preset.id} emits edits against starter campus`);
      }
      for (const edit of plan.edits) {
        assert(
          edit.kind === "set_tile" || edit.kind === "remove_object" || edit.kind === "place_object",
          `preset ${preset.id} only emits tile/decor edits`,
        );
        if (edit.kind === "place_object") {
          assert(edit.object.kind === "decor", `preset ${preset.id} only places decor`);
        }
        if (edit.kind === "remove_object") {
          const target = world.snapshot.objects.find((o) => o.id === edit.objectId);
          assert(target?.kind === "decor", `preset ${preset.id} only removes decor`);
        }
      }
      if (plan.edits.length > 0) {
        applyDemoBuildEdit(world, { kind: "batch", label: plan.label, edits: plan.edits });
      }
      const protectedAfter = objectSignature(world.snapshot.objects.filter((o) => o.kind !== "decor"));
      assert(protectedAfter === protectedBefore, `preset ${preset.id} preserved every station and carpet`);
      assert(JSON.stringify(world.snapshot.seats) === seatsBefore, `preset ${preset.id} preserved seats`);
      assert(JSON.stringify(world.snapshot.projects) === projectsBefore, `preset ${preset.id} preserved projects`);
    }
    passed += 1;
  }

  // 3. Preset skips colliding decor when a station occupies the preset's planned lounge tile.
  {
    const snap = makeDemoSnapshot();
    const extraDesk: TownObject = {
      id: "obj-blocking-desk",
      kind: "coding_desk",
      assetId: "coding_desk",
      gx: 2,
      gz: 8,
      rot: 0,
      projectId: snap.projects[0]?.id ?? null,
      metadata: { label: "Blocking Desk" },
    };
    snap.objects = [...snap.objects.filter((o) => o.id !== "obj-lounge-sofa"), extraDesk];
    const plan = planRoomPreset("cozy_studio", snap, "Cozy Studio");
    assert(plan.skippedDecorCount >= 1, "colliding sofa is skipped when coding_desk occupies (2,8)-(3,8)");
    const placedSofa = plan.edits.some((e) => e.kind === "place_object" && e.object.assetId === "prop_sofa");
    assert(!placedSofa, "skipped sofa is not emitted in batch");
    const touchedDesk = plan.edits.some(
      (e) => (e.kind === "remove_object" || e.kind === "move_object") && e.objectId === extraDesk.id,
    );
    assert(!touchedDesk, "blocking coding desk is never removed or moved");
    passed += 1;
  }

  // 4. Layout JSON export strictly emits floor tiles + decor only (never leaks repoPath / projects / seats / stations).
  {
    const snap = makeDemoSnapshot();
    const exported = exportLayoutSnapshot(snap, "2026-12-01T00:00:00Z");
    const serialized = JSON.stringify(exported);
    assert(exported.schemaVersion === 1, "exported schemaVersion is 1");
    assert(exported.tiles.length === snap.tiles.length, "exported all floor tiles");
    assert(exported.decor.length === snap.objects.filter((o) => o.kind === "decor").length, "exported only decor items");
    assert(!serialized.includes("repoPath"), "export never leaks repoPath");
    assert(!serialized.includes("coding_desk"), "export never includes coding_desk");
    assert(!serialized.includes("rug_pod"), "export never includes rug_pod");
    assert(!serialized.includes("seat-gemini"), "export never includes seat IDs");
    passed += 1;
  }

  // 5. Layout JSON import strict schema validation & rejection of bad/non-decor/oversized/OOB payloads.
  {
    const snap = makeDemoSnapshot();
    const exported = exportLayoutSnapshot(snap, "2026-12-01T00:00:00Z");
    const good = validateLayoutImport(exported, snap);
    assert(good.ok, "round-trip exported layout validates cleanly");

    const badJson = parseLayoutImportText("{ not json", snap);
    assert(!badJson.ok && badJson.errorKey === "build.layout.importInvalid", "malformed JSON rejected");

    const badVersion = validateLayoutImport({ schemaVersion: 2, exportedAt: "", tiles: [], decor: [] }, snap);
    assert(!badVersion.ok && badVersion.errorKey === "build.layout.importUnsupportedVersion", "unsupported schemaVersion rejected");

    const nonDecor = validateLayoutImport(
      { schemaVersion: 1, exportedAt: "", tiles: [], decor: [{ assetId: "coding_desk", gx: 2, gz: 8, rot: 0 }] },
      snap,
    );
    assert(!nonDecor.ok && nonDecor.errorKey === "build.layout.importInvalidDecor", "non-decor station asset rejected");

    const badTile = validateLayoutImport(
      { schemaVersion: 1, exportedAt: "", tiles: [{ gx: 0, gz: 0, tileKind: "lava_pit" }], decor: [] },
      snap,
    );
    assert(!badTile.ok && badTile.errorKey === "build.layout.importInvalid", "unknown tileKind rejected");

    const oobTile = validateLayoutImport(
      { schemaVersion: 1, exportedAt: "", tiles: [{ gx: 513, gz: 0, tileKind: "tile_wood" }], decor: [] },
      snap,
    );
    assert(!oobTile.ok && oobTile.errorKey === "build.layout.importOutOfBounds", "out-of-bounds tile rejected");

    // 1x2 sofa at bottom row (11,9) rot 0 extends to (11,10) which is out of bounds.
    const oobWideDecor = validateLayoutImport(
      { schemaVersion: 1, exportedAt: "", tiles: [], decor: [{ assetId: "prop_sofa", gx: 11, gz: 9, rot: 0 }] },
      snap,
    );
    assert(!oobWideDecor.ok && oobWideDecor.errorKey === "build.layout.importOutOfBounds", "out-of-bounds 1x2 decor rejected");

    const tooManyTiles = validateLayoutImport(
      {
        schemaVersion: 1,
        exportedAt: "",
        tiles: Array.from({ length: MAX_LAYOUT_TILES + 1 }, () => ({ gx: 0, gz: 0, tileKind: "tile_wood" })),
        decor: [],
      },
      snap,
    );
    assert(!tooManyTiles.ok && tooManyTiles.errorKey === "build.layout.importTooLarge", "oversized tiles array rejected");

    const tooManyDecor = validateLayoutImport(
      {
        schemaVersion: 1,
        exportedAt: "",
        tiles: [],
        decor: Array.from({ length: MAX_IMPORT_DECOR + 1 }, () => ({ assetId: "prop_plant", gx: 0, gz: 0, rot: 0 })),
      },
      snap,
    );
    assert(!tooManyDecor.ok && tooManyDecor.errorKey === "build.layout.importTooLarge", "oversized decor array rejected");

    const oversizedText = parseLayoutImportText(" ".repeat(MAX_IMPORT_BYTES + 1), snap);
    assert(!oversizedText.ok && oversizedText.errorKey === "build.layout.importTooLarge", "oversized raw JSON rejected");

    // Decor colliding with an existing station (Gemini desk at 2,2) is gracefully skipped without error.
    const collidingImport = validateLayoutImport(
      {
        schemaVersion: 1,
        exportedAt: "",
        tiles: exported.tiles.map((tile) => tile.gx === 0 && tile.gz === 0 ? { ...tile, tileKind: "tile_accent" } : tile),
        decor: [
          { assetId: "prop_plant", gx: 2, gz: 2, rot: 0 },
          { assetId: "prop_arcade", gx: 10, gz: 8, rot: 0 },
        ],
      },
      snap,
    );
    assert(collidingImport.ok, "decor colliding with station skips cleanly");
    assert(collidingImport.plan.skippedDecorCount === 1, "one colliding decor skipped");
    assert(collidingImport.plan.appliedDecorCount === 1, "non-colliding decor still applied");
    passed += 1;
  }

  // 6. Demo `batch` 1-click Undo restores exact original tiles & decor.
  {
    const world = makeWorld(makeDemoSnapshot());
    const tilesBefore = tileSignature(world.snapshot);
    const objectsBefore = objectSignature(world.snapshot.objects);

    const plan = planRoomPreset("arcade_cafe", world.snapshot, "Arcade & Cafe Hall");
    const undo = applyDemoBuildEdit(world, { kind: "batch", label: plan.label, edits: plan.edits });
    assert(undo.inverse.kind === "batch", "batch undo inverse is a single batch");
    assert(tileSignature(world.snapshot) !== tilesBefore, "preset mutated floor tiles");

    applyDemoBuildEdit(world, undo.inverse);
    assert(tileSignature(world.snapshot) === tilesBefore, "1-click batch undo restored exact tiles");
    assert(objectSignature(world.snapshot.objects) === objectsBefore, "1-click batch undo restored exact objects");
    passed += 1;
  }

  // 7. Demo `batch` validation & 100% atomic rollback on mid-batch error.
  {
    const world = makeWorld(makeDemoSnapshot());
    const tilesBefore = tileSignature(world.snapshot);
    const objectsBefore = objectSignature(world.snapshot.objects);

    const expectThrow = (fn: () => void, label: string): void => {
      let threw = false;
      try {
        fn();
      } catch {
        threw = true;
      }
      assert(threw, label);
    };

    expectThrow(() => applyDemoBuildEdit(world, { kind: "batch", label: "Empty", edits: [] }), "rejects empty batch");
    expectThrow(
      () => applyDemoBuildEdit(world, { kind: "batch", label: "   ", edits: [{ kind: "set_tile", tile: { gx: 0, gz: 0, tileKind: "tile_stone", variant: null } }] }),
      "rejects blank batch label",
    );
    expectThrow(
      () => applyDemoBuildEdit(world, { kind: "batch", label: "x".repeat(121), edits: [{ kind: "set_tile", tile: { gx: 0, gz: 0, tileKind: "tile_stone", variant: null } }] }),
      "rejects >120-char batch label",
    );
    expectThrow(
      () =>
        applyDemoBuildEdit(world, {
          kind: "batch",
          label: "Too big",
          edits: Array.from({ length: 257 }, () => ({ kind: "set_tile", tile: { gx: 0, gz: 0, tileKind: "tile_stone", variant: null } })),
        }),
      "rejects >256 edits",
    );
    expectThrow(
      () =>
        applyDemoBuildEdit(world, {
          kind: "batch",
          label: "Nested",
          edits: [
            {
              kind: "batch",
              label: "Inner",
              edits: [{ kind: "set_tile", tile: { gx: 0, gz: 0, tileKind: "tile_stone", variant: null } }],
            },
          ],
        }),
      "rejects nested batch",
    );

    // Mid-batch failure: first 2 edits succeed, 3rd fails -> world.snapshot must stay completely untouched!
    expectThrow(
      () =>
        applyDemoBuildEdit(world, {
          kind: "batch",
          label: "Atomic failure",
          edits: [
            { kind: "set_tile", tile: { gx: 0, gz: 0, tileKind: "tile_accent", variant: null } },
            { kind: "set_tile", tile: { gx: 1, gz: 0, tileKind: "tile_accent", variant: null } },
            { kind: "remove_object", objectId: "obj-does-not-exist" },
          ],
        }),
      "mid-batch invalid edit throws",
    );
    assert(tileSignature(world.snapshot) === tilesBefore, "atomic rollback preserved all tiles");
    assert(objectSignature(world.snapshot.objects) === objectsBefore, "atomic rollback preserved all objects");
    passed += 1;
  }

  // 8. Build catalog contains all Wave 2 & Wave 6 furniture items + 3 floor brushes in exact categories.
  {
    const loungeIds = new Set(catalogItemsForCategory("lounge").map((i) => i.assetId));
    for (const id of [
      "prop_sofa",
      "prop_coffee_bar",
      "prop_arcade",
      "prop_cat_tree",
      "prop_trophy_case",
      "prop_divider",
      "prop_aquarium",
      "prop_vinyl_deck",
      "prop_snack_bar",
      "prop_bulletin_kiosk",
    ]) {
      assert(loungeIds.has(id), `lounge category includes ${id}`);
    }
    const floors = catalogItemsForCategory("floors");
    assert(floors.length === 3, "floors category has 3 brushes");
    for (const brush of floors) {
      assert(brush.mode === "tile", `${brush.assetId} uses tile mode`);
      assert(brush.packPath === `tiles/${brush.assetId}.webp`, `${brush.assetId} thumbnail points to tiles/${brush.assetId}.webp`);
    }
    assert(BUILD_CATALOG.length === 23, `catalog has 23 total items, got ${BUILD_CATALOG.length}`);
    assert(isAllowedFloorTileKind("tile_wood"), "tile_wood is an allowed floor tile");
    assert(isAllowedFloorTileKind("tile_stone"), "tile_stone is an allowed floor tile");
    assert(isAllowedFloorTileKind("tile_accent"), "tile_accent is an allowed floor tile");
    assert(!isAllowedFloorTileKind("wall_wood"), "wall_wood is rejected as floor tile");
    assert(!isAllowedFloorTileKind("rug_pod"), "rug_pod is rejected as floor tile");
    passed += 1;
  }

  // 9. P0-1: Project Carpets, computed Guild Tables, and manual floor seat coordinates are strictly protected.
  {
    const world = makeWorld(makeDemoSnapshot());
    const furniture = createFallbackFurnitureManifest();
    const layoutsBefore = computePodLayouts(indexScene(world.snapshot, furniture), furniture);
    const corePodId = world.snapshot.projects[0]?.id;
    assert(corePodId !== undefined, "demo snapshot has Core project pod");
    const coreBefore = layoutsBefore.find((layout) => layout.projectId === corePodId);
    assert(coreBefore !== undefined && coreBefore.tableTile !== null, "Core pod has a computed Guild Table");
    const coreTable = coreBefore.tableTile;

    // Import plants onto Core Project Carpet (1,1), Core Guild Table (3,4), and a live manual floor seat (6,4),
    // plus one valid open lounge cell (10,8).
    const imported = validateLayoutImport(
      {
        schemaVersion: 1,
        exportedAt: "2026-12-01T00:00:00Z",
        tiles: [],
        decor: [
          { assetId: "prop_plant", gx: 1, gz: 1, rot: 0 },
          { assetId: "prop_plant", gx: coreTable.gx, gz: coreTable.gz, rot: 0 },
          { assetId: "prop_plant", gx: 6, gz: 4, rot: 0 },
          { assetId: "prop_arcade", gx: 10, gz: 8, rot: 0 },
        ],
      },
      world.snapshot,
      "Import protected test",
      undefined,
      [{ gx: 6.5, gz: 4.5 }],
    );
    assert(imported.ok, "protected import validates cleanly");
    assert(imported.plan.skippedDecorCount === 3, `expected 3 protected skips (carpet, guild table, seat), got ${imported.plan.skippedDecorCount}`);
    assert(imported.plan.appliedDecorCount === 1, "only unblocked lounge arcade is applied");
    const placed = imported.plan.edits.filter((e) => e.kind === "place_object");
    assert(placed.length === 1 && placed[0]?.kind === "place_object" && placed[0].object.assetId === "prop_arcade", "only prop_arcade placed");

    applyDemoBuildEdit(world, { kind: "batch", label: imported.plan.label, edits: imported.plan.edits });
    const layoutsAfter = computePodLayouts(indexScene(world.snapshot, furniture), furniture);
    const coreAfter = layoutsAfter.find((layout) => layout.projectId === corePodId);
    assert(
      coreAfter?.tableTile?.gx === coreTable.gx && coreAfter?.tableTile?.gz === coreTable.gz,
      "Core Guild Table was never displaced",
    );
    const hasDecorOnCarpet = world.snapshot.objects.some(
      (obj) => obj.kind === "decor" && obj.gx >= 1 && obj.gx < 6 && obj.gz >= 1 && obj.gz < 7,
    );
    assert(!hasDecorOnCarpet, "no decor ever occupies Core Project Carpet");
    passed += 1;
  }

  // 10. P0-2: Export strips ALL free-text decor metadata/labels and import derives display metadata from catalog.
  {
    const snap = makeDemoSnapshot();
    snap.objects = [
      ...snap.objects,
      {
        id: "obj-private-plant",
        kind: "decor",
        assetId: "prop_plant",
        gx: 10,
        gz: 8,
        rot: 0,
        projectId: null,
        metadata: { label: "D:/Private/Audit-Marker", secretToken: "sk-live-secret" },
      },
    ];
    const exported = exportLayoutSnapshot(snap, "2026-12-01T00:00:00Z");
    const serialized = JSON.stringify(exported);
    assert(!serialized.includes("D:/Private/Audit-Marker"), "export strips private label strings");
    assert(!serialized.includes("sk-live-secret"), "export strips arbitrary metadata keys");
    assert(!serialized.includes("\"label\""), "export never includes label keys");
    for (const item of exported.decor) {
      const keys = Object.keys(item).sort().join(",");
      assert(keys === "assetId,gx,gz,rot", `exported decor contains only assetId,gx,gz,rot (got ${keys})`);
    }
    const freshSnap = makeDemoSnapshot();
    const imported = validateLayoutImport(
      { schemaVersion: 1, exportedAt: "", tiles: [], decor: [{ assetId: "prop_arcade", gx: 10, gz: 8, rot: 0 }] },
      freshSnap,
    );
    assert(imported.ok, "clean decor import succeeds");
    const placeEdit = imported.plan.edits.find((e) => e.kind === "place_object");
    assert(placeEdit?.kind === "place_object", "emitted place_object edit");
    assert(placeEdit.object.metadata.label === "Arcade Cabinet", "imported decor derives label from buildCatalog");
    passed += 1;
  }

  // 11. P1-4: Strict own-key allowlist, prototype pollution rejection, signed coords, and overlapping decor rejection.
  {
    const snap = makeDemoSnapshot();

    const protoRoot = parseLayoutImportText(
      '{"schemaVersion":1,"exportedAt":"","__proto__":{"polluted":true},"tiles":[],"decor":[]}',
      snap,
    );
    assert(!protoRoot.ok && protoRoot.errorKey === "build.layout.importInvalid", "root __proto__ own key rejected");

    const ctorDecor = parseLayoutImportText(
      '{"schemaVersion":1,"exportedAt":"","tiles":[],"decor":[{"assetId":"prop_plant","gx":10,"gz":8,"rot":0,"constructor":{}}]}',
      snap,
    );
    assert(!ctorDecor.ok && ctorDecor.errorKey === "build.layout.importInvalid", "decor constructor own key rejected");

    const unknownRootKey = validateLayoutImport(
      { schemaVersion: 1, exportedAt: "", tiles: [], decor: [], extra: 1 },
      snap,
    );
    assert(!unknownRootKey.ok && unknownRootKey.errorKey === "build.layout.importInvalid", "unknown root key rejected");

    const unknownTileKey = validateLayoutImport(
      { schemaVersion: 1, exportedAt: "", tiles: [{ gx: 0, gz: 0, tileKind: "tile_wood", variant: "hack" }], decor: [] },
      snap,
    );
    assert(!unknownTileKey.ok && unknownTileKey.errorKey === "build.layout.importInvalid", "unknown tile key rejected");

    const kindStation = validateLayoutImport(
      { schemaVersion: 1, exportedAt: "", tiles: [], decor: [{ assetId: "prop_plant", gx: 10, gz: 8, rot: 0, kind: "coding_desk" }] },
      snap,
    );
    assert(!kindStation.ok && kindStation.errorKey === "build.layout.importInvalidDecor", "non-decor kind key rejected");

    const projectIdDecor = validateLayoutImport(
      { schemaVersion: 1, exportedAt: "", tiles: [], decor: [{ assetId: "prop_plant", gx: 10, gz: 8, rot: 0, projectId: "pod-core" }] },
      snap,
    );
    assert(!projectIdDecor.ok && projectIdDecor.errorKey === "build.layout.importInvalid", "projectId on decor rejected");

    const labelDecor = validateLayoutImport(
      { schemaVersion: 1, exportedAt: "", tiles: [], decor: [{ assetId: "prop_plant", gx: 10, gz: 8, rot: 0, label: "injected" }] },
      snap,
    );
    assert(!labelDecor.ok && labelDecor.errorKey === "build.layout.importInvalid", "free-text label on decor rejected");

    // Signed coordinates apply when present on the current room grid.
    const negSnap: CampusSnapshot = {
      ...snap,
      tiles: [...snap.tiles, { gx: -1, gz: 0, tileKind: "tile_wood", variant: null }],
    };
    const negTile = validateLayoutImport(
      {
        ...exportLayoutSnapshot(negSnap),
        tiles: exportLayoutSnapshot(negSnap).tiles.map((tile) => tile.gx === -1 ? { ...tile, tileKind: "tile_stone" } : tile),
        decor: [],
      },
      negSnap,
    );
    assert(negTile.ok && negTile.plan.appliedTileCount === 1, "negative tile coordinate accepted");

    const negDecor = validateLayoutImport(
      { schemaVersion: 1, exportedAt: "", tiles: [], decor: [{ assetId: "prop_plant", gx: -1, gz: 0, rot: 0 }] },
      negSnap,
    );
    assert(negDecor.ok, "negative decor coordinate accepted");

    // Overlapping incoming decor footprints rejected before planning (1x2 sofa at (2,8)+(2,9) overlaps plant at (2,9)).
    const overlapDecor = validateLayoutImport(
      {
        schemaVersion: 1,
        exportedAt: "",
        tiles: [],
        decor: [
          { assetId: "prop_sofa", gx: 2, gz: 8, rot: 0 },
          { assetId: "prop_plant", gx: 2, gz: 9, rot: 0 },
        ],
      },
      snap,
    );
    assert(!overlapDecor.ok && overlapDecor.errorKey === "build.layout.importInvalid", "overlapping incoming decor rejected");
    passed += 1;
  }

  // 12. P1-5 & P2-2: Unchanged decor diffed in place, explicit error on >256 edits or oversized export, UTF-8 byte guard.
  {
    const snap = makeDemoSnapshot();
    const exported = exportLayoutSnapshot(snap, "2026-12-01T00:00:00Z");
    const sameRoundTrip = validateLayoutImport(exported, snap);
    assert(sameRoundTrip.ok, "re-importing identical layout succeeds");
    assert(sameRoundTrip.plan.edits.length === 0, `unchanged round-trip emits 0 edits, got ${sameRoundTrip.plan.edits.length}`);

    // 256 tile changes + 1 new plant = 257 edits -> must fail explicitly rather than silently dropping the plant!
    const bigTiles = Array.from({ length: 16 * 16 }, (_, idx) => ({
      gx: idx % 16,
      gz: Math.floor(idx / 16),
      tileKind: "tile_wood",
      variant: null,
    }));
    const bigSnap: CampusSnapshot = {
      ...snap,
      tiles: bigTiles,
      objects: [],
      projects: [],
      seats: [],
    };
    const overBatch = validateLayoutImport(
      {
        schemaVersion: 1,
        exportedAt: "",
        tiles: bigTiles.map((t) => ({ gx: t.gx, gz: t.gz, tileKind: "tile_stone" })),
        decor: [{ assetId: "prop_plant", gx: 0, gz: 0, rot: 0 }],
      },
      bigSnap,
    );
    assert(
      overBatch.ok && overBatch.plan.chunks.length === 2 &&
        overBatch.plan.chunks[0]?.length === MAX_LAYOUT_BATCH_EDITS && overBatch.plan.chunks[1]?.length === 1,
      "256 tile edits and one decor placement split into two batches",
    );

    // Oversized export fails cleanly at the portable layout tile limit.
    const hugeSnap: CampusSnapshot = {
      ...bigSnap,
      tiles: Array.from({ length: MAX_LAYOUT_TILES + 1 }, (_, i) => ({
        gx: (i % 65) - 32, gz: Math.floor(i / 65) - 32, tileKind: "tile_wood", variant: null,
      })),
    };
    const hugeExport = tryExportLayoutSnapshot(hugeSnap);
    assert(!hugeExport.ok && hugeExport.errorKey === "build.layout.importTooLarge", "oversized export fails explicitly");

    // P2-2: Multi-byte UTF-8 string whose UTF-16 length <= MAX_IMPORT_BYTES (1 MiB) but UTF-8 byte length > MAX_IMPORT_BYTES is rejected!
    // Each CJK char is 1 UTF-16 code unit and 3 UTF-8 bytes: 360,000 chars = 360,000 UTF-16 units (< 1,048,576), 1,080,000 UTF-8 bytes (> 1,048,576).
    const multibytePayload = `{"schemaVersion":1,"exportedAt":"${"中".repeat(360_000)}","tiles":[],"decor":[]}`;
    assert(multibytePayload.length < MAX_IMPORT_BYTES, "test fixture has UTF-16 length below 1 MiB");
    const multibyteResult = parseLayoutImportText(multibytePayload, snap);
    assert(!multibyteResult.ok && multibyteResult.errorKey === "build.layout.importTooLarge", "UTF-8 byte length cap enforced");

    // P2-1: Malformed schemaVersion object with null toString returns clean validation failure instead of throwing.
    const hostileVersion = parseLayoutImportText(
      '{"schemaVersion":{"toString":null},"exportedAt":"","tiles":[],"decor":[]}',
      snap,
    );
    assert(
      !hostileVersion.ok && hostileVersion.errorKey === "build.layout.importUnsupportedVersion",
      "hostile schemaVersion object fails cleanly without throwing",
    );
    passed += 1;
  }

  // 13. P1-6 & P2-2: Demo batch label validation & inverse label truncation match Rust Unicode scalar semantics.
  {
    const world = makeWorld(makeDemoSnapshot());
    const singleTileEdit = [{ kind: "set_tile" as const, tile: { gx: 0, gz: 0, tileKind: "tile_stone", variant: null } }];

    const expectReject = (label: string, desc: string): void => {
      let threw = false;
      try {
        applyDemoBuildEdit(world, { kind: "batch", label, edits: singleTileEdit });
      } catch {
        threw = true;
      }
      assert(threw, desc);
    };

    expectReject("Line 1\nLine 2", "rejects LF control char");
    expectReject("Line 1\rLine 2", "rejects CR control char");
    expectReject("Tab\there", "rejects TAB control char");
    expectReject("Null\u0000byte", "rejects NUL control char");
    expectReject("Del\u007Fchar", "rejects DEL control char");
    expectReject("Nel\u0085sep", "rejects U+0085 NEL control char");
    expectReject("Ls\u2028sep", "rejects U+2028 line separator");
    expectReject("Ps\u2029sep", "rejects U+2029 paragraph separator");
    expectReject("Lone high \uD800 surrogate", "rejects isolated high UTF-16 surrogate");
    expectReject("Lone low \uDC00 surrogate", "rejects isolated low UTF-16 surrogate");
    expectReject("😀".repeat(121), "rejects 121 supplementary Unicode scalars");

    // Rust `char::is_whitespace` does NOT trim U+FEFF (BOM), so a standalone U+FEFF is non-blank and preserved!
    const feffUndo = applyDemoBuildEdit(world, { kind: "batch", label: "\uFEFF", edits: singleTileEdit });
    assert(feffUndo.description === "\uFEFF", "U+FEFF is not trimmed as whitespace (matches Rust)");

    // 120 supplementary Unicode scalars (240 UTF-16 code units) MUST be accepted and inverse truncated by scalar count!
    const label120Emoji = "😀".repeat(120);
    assert(label120Emoji.length === 240, "120 emoji = 240 UTF-16 code units");
    const undo = applyDemoBuildEdit(world, { kind: "batch", label: label120Emoji, edits: singleTileEdit });
    assert(undo.inverse.kind === "batch", "120-emoji batch emits inverse batch");
    assert(Array.from(undo.inverse.label).length === 120, "inverse label truncated to exactly 120 Unicode scalars");
    assert(undo.inverse.label === `Undo ${"😀".repeat(115)}`, "inverse label preserves intact surrogate pairs");
    passed += 1;
  }

  // 14. Round 2 P0-1, P0-2, P1-5: Manual companion protection, active pack geometry, post-edit Guild Table shift, & unchanged carpet decor round-trip.
  {
    // (a) P0-1: Rotated 1x2 sofa at (6,8) rot 1 covers (6,8)+(5,8) -> skipped when manual companion is parked at (5,8).
    const snap = makeDemoSnapshot();
    const sofaOverCompanion = validateLayoutImport(
      {
        schemaVersion: 1,
        exportedAt: "",
        tiles: [],
        decor: [{ assetId: "prop_sofa", gx: 6, gz: 8, rot: 1 }],
      },
      snap,
      "Manual companion check",
      undefined,
      [{ gx: 5.5, gz: 8.5 }],
    );
    assert(sofaOverCompanion.ok, "import with sofa colliding manual companion succeeds by skipping");
    assert(sofaOverCompanion.plan.skippedDecorCount === 1, "rotated sofa covering manual companion at (5,8) is skipped");
    assert(!sofaOverCompanion.plan.edits.some((e) => e.kind === "place_object"), "no sofa placed over manual companion");

    // (b) P1-5: Exporting & re-importing a room with an existing plant already on Core Project Carpet (1,1) emits 0 edits!
    const carpetPlantSnap = makeDemoSnapshot();
    carpetPlantSnap.objects = [
      ...carpetPlantSnap.objects,
      {
        id: "obj-existing-carpet-plant",
        kind: "decor",
        assetId: "prop_plant",
        gx: 1,
        gz: 1,
        rot: 0,
        projectId: null,
        metadata: { label: "Existing Plant" },
      },
    ];
    const exportedCarpetPlant = exportLayoutSnapshot(carpetPlantSnap, "2026-12-01T00:00:00Z");
    const roundTripCarpetPlant = validateLayoutImport(exportedCarpetPlant, carpetPlantSnap);
    assert(roundTripCarpetPlant.ok, "round-trip with existing carpet plant validates cleanly");
    assert(
      roundTripCarpetPlant.plan.edits.length === 0,
      `unchanged round-trip with plant on carpet must emit 0 edits, got ${roundTripCarpetPlant.plan.edits.length}`,
    );

    // (c) P0-2: Active pack furniture geometry (e.g. Modern pack custom coding_desk seat anchor shifting keep-clear & Guild Table to (7,7)).
    const baseManifest = createFallbackFurnitureManifest();
    const baseDesk = baseManifest.items.coding_desk!;
    // Shift rot-0 seat anchor so (6,7) becomes keep-clear and Guild Table moves to (7,7).
    const modernDesk = {
      ...baseDesk,
      rotations: baseDesk.rotations
        ? {
            ...baseDesk.rotations,
            "0": {
              ...baseDesk.rotations["0"],
              seatAnchorGrid: { dx: 0.9, dz: 1.0 },
            },
          }
        : null,
    };
    const modernManifest = {
      ...baseManifest,
      packId: "pack-modern-test",
      items: { ...baseManifest.items, coding_desk: modernDesk },
    };
    const modernTiles = Array.from({ length: 10 * 10 }, (_, idx) => ({
      gx: idx % 10,
      gz: Math.floor(idx / 10),
      tileKind: "tile_wood",
      variant: null,
    }));
    const modernSnap: CampusSnapshot = {
      ...makeDemoSnapshot(),
      tiles: modernTiles,
      projects: [makeDemoSnapshot().projects[0]!],
      seats: [],
      objects: [
        {
          id: "obj-mod-rug",
          kind: "rug_pod",
          assetId: "rug_pod",
          gx: 5,
          gz: 6,
          rot: 0,
          projectId: makeDemoSnapshot().projects[0]!.id,
          metadata: { w: 4, h: 1 },
        },
        {
          id: "obj-mod-desk",
          kind: "coding_desk",
          assetId: "coding_desk",
          gx: 5,
          gz: 5,
          rot: 0,
          projectId: makeDemoSnapshot().projects[0]!.id,
          metadata: {},
        },
      ],
    };
    const modernLayouts = computePodLayouts(indexScene(modernSnap, modernManifest), modernManifest);
    const modernTable = modernLayouts[0]?.tableTile;
    assert(modernTable !== null && modernTable !== undefined, "modern test layout produces a Guild Table");
    const importAtModernTable = validateLayoutImport(
      {
        schemaVersion: 1,
        exportedAt: "",
        tiles: [],
        decor: [{ assetId: "prop_plant", gx: modernTable.gx, gz: modernTable.gz, rot: 0 }],
      },
      modernSnap,
      "Modern pack table protection",
      undefined,
      [],
      modernManifest,
    );
    assert(importAtModernTable.ok, "modern pack import validates cleanly");
    assert(
      importAtModernTable.plan.skippedDecorCount === 1,
      `plant at active-pack Guild Table (${modernTable.gx},${modernTable.gz}) must be skipped`,
    );

    // (d) P0-2: Removing an existing plant from a 1x1 rug shifts Guild Table & unseated companion home onto a cell
    // covered by the same import's rotated sofa -> post-edit projected fixpoint MUST skip that sofa!
    const podId = makeDemoSnapshot().projects[0]!.id;
    const unseatedSeat = {
      ...makeDemoSnapshot().seats[0]!,
      seatId: "seat-unseated-shift",
      projectId: podId,
      seatObjectId: null,
    };
    const shiftSnap: CampusSnapshot = {
      ...makeDemoSnapshot(),
      tiles: modernTiles,
      projects: [makeDemoSnapshot().projects[0]!],
      seats: [unseatedSeat],
      objects: [
        {
          id: "obj-1x1-rug",
          kind: "rug_pod",
          assetId: "rug_pod",
          gx: 4,
          gz: 4,
          rot: 0,
          projectId: podId,
          metadata: { w: 1, h: 1 },
        },
        {
          id: "obj-blocking-plant",
          kind: "decor",
          assetId: "prop_plant",
          gx: 4,
          gz: 4,
          rot: 0,
          projectId: null,
          metadata: {},
        },
      ],
    };
    // When obj-blocking-plant at (4,4) is removed, Guild Table shifts into (4,4) and unseatedSeat's lounge ring slot 0
    // lands at (4.5 + cos(pi/6)*0.95 = 5.32, 4.5 + sin(pi/6)*0.95 = 4.97) -> tile (5,4)!
    // Importing a rotated 1x2 sofa at (6,4) rot 1 covers (6,4)+(5,4), colliding with the shifted unseated companion home!
    const shiftImport = validateLayoutImport(
      {
        schemaVersion: 1,
        exportedAt: "",
        tiles: [],
        decor: [{ assetId: "prop_sofa", gx: 6, gz: 4, rot: 1 }],
      },
      shiftSnap,
      "Post-edit shift check",
    );
    assert(shiftImport.ok, "post-edit shift import validates cleanly");
    assert(
      shiftImport.plan.skippedDecorCount === 1,
      "rotated sofa covering shifted post-edit unseated companion home (5,4) must be skipped",
    );
    assert(
      !shiftImport.plan.edits.some((e) => e.kind === "place_object"),
      "no sofa emitted over shifted companion home",
    );
    passed += 1;
  }

  // 15. Round 3 P0-1: Removing a plant on a 1x1 carpet that shifts an unseated companion onto a RETAINED plant is rejected,
  // while demo `set_tile` keeps fallback seat homes strictly order-independent.
  {
    const furniture = createFallbackFurnitureManifest();
    const tiles = Array.from({ length: 10 * 10 }, (_, idx) => ({
      gx: idx % 10,
      gz: Math.floor(idx / 10),
      tileKind: "tile_wood",
      variant: null,
    }));
    const pod = makeDemoSnapshot().projects[0]!;
    const unseated = {
      ...makeDemoSnapshot().seats[0]!,
      seatId: "seat-unseated-retained",
      projectId: pod.id,
      seatObjectId: null,
    };
    const snapWithRetained: CampusSnapshot = {
      ...makeDemoSnapshot(),
      tiles,
      projects: [pod],
      seats: [unseated],
      objects: [
        { id: "obj-1x1-rug-r3", kind: "rug_pod", assetId: "rug_pod", gx: 4, gz: 4, rot: 0, projectId: pod.id, metadata: { w: 1, h: 1 } },
        { id: "obj-carpet-plant", kind: "decor", assetId: "prop_plant", gx: 4, gz: 4, rot: 0, projectId: null, metadata: {} },
        { id: "obj-retained-plant", kind: "decor", assetId: "prop_plant", gx: 5, gz: 4, rot: 0, projectId: null, metadata: {} },
      ],
    };
    // Unchanged round-trip MUST remain 0-edit valid.
    const unchanged = validateLayoutImport(exportLayoutSnapshot(snapWithRetained, "2026-12-01T00:00:00Z"), snapWithRetained);
    assert(unchanged.ok && unchanged.plan.edits.length === 0, "unchanged round-trip emits 0 edits");

    // Removing obj-carpet-plant while retaining obj-retained-plant at (5,4) shifts Guild Table to (4,4)
    // and shifts unseated companion home directly onto retained plant at (5,4) -> MUST be rejected!
    const shiftedOntoRetained = validateLayoutImport(
      {
        schemaVersion: 1,
        exportedAt: "",
        tiles: [],
        decor: [{ assetId: "prop_plant", gx: 5, gz: 4, rot: 0 }],
      },
      snapWithRetained,
    );
    assert(
      !shiftedOntoRetained.ok && shiftedOntoRetained.errorKey === "build.layout.importInvalid",
      "layout removing carpet plant and shifting unseated companion onto retained plant is rejected",
    );

    // Demo `set_tile` order independence: painting (0,0) does not reorder tiles and fallback seat home stays identical.
    const noPodSnap: CampusSnapshot = {
      ...makeDemoSnapshot(),
      tiles,
      projects: [],
      objects: [],
      seats: [{ ...unseated, projectId: "pod-none" }],
    };
    const world = makeWorld(noPodSnap);
    const homeBefore = computeSeatHome(noPodSnap.seats[0]!, indexScene(world.snapshot, furniture), furniture, new Map(), 0);
    applyDemoBuildEdit(world, { kind: "set_tile", tile: { gx: 0, gz: 0, tileKind: "tile_stone", variant: null } });
    const homeAfter = computeSeatHome(noPodSnap.seats[0]!, indexScene(world.snapshot, furniture), furniture, new Map(), 0);
    assert(
      homeBefore.point.gx === homeAfter.point.gx && homeBefore.point.gz === homeAfter.point.gz,
      "demo set_tile keeps fallback seat home strictly order-independent",
    );
    passed += 1;
  }

  // 16. Round 3 P1-1, P1-2, P1-3, P2-3: Session fence rerender safety, floor tracker scope/failed-refresh,
  // void-crossing brush stroke interpolation, & geometry-pack alignment on manifest fallback.
  {
    // (a) P1-1: Session fence stays valid across rerenders (`setBusyLayout(true)`) and invalidates on Build Mode exit/unmount.
    const fence = createBuildModeSessionFence();
    const origin = fence.current();
    // Simulate ordinary React rerenders while `file.text()` is pending:
    assert(fence.isCurrent(origin), "session fence remains current across rerenders");
    assert(fence.current() === origin, "reading current session does not mutate token");
    // Simulate exiting Build Mode (even if re-entered later):
    fence.invalidate();
    assert(!fence.isCurrent(origin), "Build Mode exit/unmount invalidates pending async import session");

    // (b) P1-2: FloorWriteTracker binds overrides to `(client, session, epoch)` and preserves committed state on failed refresh.
    const tracker = new FloorWriteTracker();
    const snapA = makeDemoSnapshot();
    const snapB = makeDemoSnapshot();
    const scopeA = "1:1:1";
    const scopeB = "2:2:1";
    const stoneMap = new Map([["0,0", "tile_stone" as const]]);
    const w1 = tracker.enqueue(scopeA, stoneMap);
    assert(tracker.overrideFor("0,0", { scopeKey: scopeA, snapshot: snapA }) === "tile_stone", "queued stone override visible in scopeA");
    assert(tracker.overrideFor("0,0", { scopeKey: scopeB, snapshot: snapB }) === null, "scopeA override never leaks across client switch into scopeB");
    // Simulate commit succeeded on daemon but snapshot refresh failed -> preserve committed stone until new snapshot arrives!
    tracker.recordCommittedUnrefreshed(w1, scopeA, snapA, stoneMap);
    tracker.complete(w1);
    assert(
      tracker.overrideFor("0,0", { scopeKey: scopeA, snapshot: snapA }) === "tile_stone",
      "failed post-commit refresh preserves committed stone override against stale snapshot",
    );
    // Once a newer authoritative snapshot replaces snapA, committed override prunes cleanly:
    assert(
      tracker.overrideFor("0,0", { scopeKey: scopeA, snapshot: snapB }) === null,
      "newer authoritative snapshot reconciles & prunes committed override",
    );

    // (c) P1-3: Void-crossing brush stroke `(0,0) -> void(0,2) -> (2,2)` advances origin on void and NEVER paints chord `(1,1)`!
    const donutWalkable = new Set<string>([
      cellKey(0, 0),
      cellKey(1, 0),
      cellKey(2, 0),
      cellKey(1, 1),
      cellKey(2, 1),
      cellKey(2, 2),
    ]);
    // (0,1), (0,2), (1,2) are VOID!
    const s1 = sampleBrushStrokeSegment(null, { gx: 0, gz: 0 }, donutWalkable);
    const s2 = sampleBrushStrokeSegment(s1.nextLastTile, { gx: 0, gz: 2 }, donutWalkable);
    const s3 = sampleBrushStrokeSegment(s2.nextLastTile, { gx: 2, gz: 2 }, donutWalkable);
    const paintedKeys = new Set([...s1.cells, ...s2.cells, ...s3.cells].map((c) => cellKey(c.gx, c.gz)));
    assert(paintedKeys.has("0,0") && paintedKeys.has("2,2"), "endpoints (0,0) and (2,2) are painted");
    assert(!paintedKeys.has("1,1"), "void-crossing stroke (0,0)->void(0,2)->(2,2) never paints interior walkable chord (1,1)");
    assert(!paintedKeys.has("0,2") && !paintedKeys.has("1,2"), "void cells are never painted");

    // (d) P2-3: Fallback geometry aligns with `pack-default` art (never pairing Modern art with Default geometry) & stone is 416x222.
    const fallbackManifest = createFallbackFurnitureManifest();
    assert(
      fallbackManifest.tiles.tile_stone?.size[0] === 416 && fallbackManifest.tiles.tile_stone?.size[1] === 222,
      "built-in stone fallback tile spec is 416x222",
    );
    assert(shouldUseDefaultScenePack("modern", fallbackManifest), "Modern falling back to pack-default geometry forces defaultPackOnly");
    assert(!shouldUseDefaultScenePack("modern", { packId: "pack-modern" }), "Modern pack geometry loads Modern pack art");
    const defaultOnlyCandidates = resolveAssetCandidates(
      "furniture/prop_sofa_se.webp",
      "modern",
      shouldUseDefaultScenePack("modern", fallbackManifest),
    );
    assert(
      defaultOnlyCandidates.length === 1 && (defaultOnlyCandidates[0]?.includes("pack-default") ?? false),
      "manifest fallback resolves sofa art strictly from pack-default",
    );
    passed += 1;
  }

  // ── 17. Round 4 P1-3 & P2-1: Post-commit coalesced refresh, per-scope queue, per-anchor collision & starter rug_pod round-trip ──
  {
    // (a) P1-3(a): fetchPostCommitSnapshot retries once if call #1 coalesces onto a stale pre-commit snapshot!
    const snapStale = makeDemoSnapshot();
    const snapPost: CampusSnapshot = {
      ...snapStale,
      tiles: snapStale.tiles.map((t) => (t.gx === 0 && t.gz === 0 ? { ...t, tileKind: "tile_stone", variant: null } : t)),
    };
    const expectedStone = new Map<string, "tile_stone">([["0,0", "tile_stone"]]);
    let fetchCalls = 0;
    const recovered = await fetchPostCommitSnapshot(
      async () => {
        fetchCalls += 1;
        return fetchCalls === 1 ? snapStale : snapPost;
      },
      expectedStone,
    );
    assert(fetchCalls === 2, `stale coalesced pre-commit refresh must trigger 1 fresh post-commit fetch (got ${fetchCalls})`);
    assert(recovered === snapPost, "fetchPostCommitSnapshot returns authoritative post-commit snapshot");

    // Happy path: call #1 already reflects committed tile -> zero extra fetches!
    let fastCalls = 0;
    const fast = await fetchPostCommitSnapshot(
      async () => {
        fastCalls += 1;
        return snapPost;
      },
      expectedStone,
    );
    assert(fastCalls === 1 && fast === snapPost, "fresh first snapshot completes in 1 call");

    // (b) P1-3(b): ScopedSerialQueue keeps same-scope writes serial while an abandoned stalled scope NEVER blocks a new scope!
    const queue = new ScopedSerialQueue();
    const order: string[] = [];
    // Enqueue a permanently-stalled promise on abandoned scope A:
    void queue.enqueue("1:1:7", () => new Promise<void>(() => {}));
    // Immediately enqueue two writes on newly connected scope B -> both execute right away in strict serial order!
    let releaseB1!: () => void;
    const b1Gate = new Promise<void>((resolve) => {
      releaseB1 = resolve;
    });
    const pB1 = queue.enqueue("2:2:8", async () => {
      order.push("b1-start");
      await b1Gate;
      order.push("b1-end");
    });
    const pB2 = queue.enqueue("2:2:8", async () => {
      order.push("b2-start");
      order.push("b2-end");
    });
    await Promise.resolve();
    await Promise.resolve();
    assert(order.join(",") === "b1-start", `scope B dispatches immediately despite stalled scope A (order=${order.join(",")})`);
    releaseB1();
    await Promise.all([pB1, pB2]);
    assert(order.join(",") === "b1-start,b1-end,b2-start,b2-end", `same-scope writes stay strictly serial (${order.join(",")})`);

    // (c) P2-1(a): Per-anchor identity rejects moving seat-0 onto a retained decor cell previously occupied by seat-2!
    const base = makeDemoSnapshot();
    const proj = base.projects[0]!;
    const baseSeat0 = base.seats[0]!;
    const baseSeat1 = base.seats[1]!;
    const baseSeat2 = base.seats[2]!;
    // 7x1 strip at gz=2 with 1x1 rug at (3,2), retainedPlant at (3,2), removablePlant at (2,2):
    //   Before removal: tableTile=(4,2) -> seat-0 at (5,2), seat-2 at (3,2) [retainedPlant].
    //   After removing (2,2): tableTile=(2,2) -> seat-0 shifts onto (3,2) [retainedPlant, previously seat-2]!
    const roomTiles = [0, 1, 2, 3, 4, 5, 6].map((gx) => ({ gx, gz: 2, tileKind: "tile_wood", variant: null }));
    const rug1x1: TownObject = {
      id: "rug-anchor-test",
      kind: "rug_pod",
      assetId: "rug_pod",
      gx: 3,
      gz: 2,
      rot: 0,
      projectId: proj.id,
      metadata: { w: 1, h: 1 },
    };
    const removablePlant: TownObject = {
      id: "plant-removable-anchor",
      kind: "decor",
      assetId: "prop_plant",
      gx: 2,
      gz: 2,
      rot: 0,
      projectId: null,
      metadata: {},
    };
    const retainedPlant: TownObject = {
      id: "plant-retained-anchor",
      kind: "decor",
      assetId: "prop_plant",
      gx: 3,
      gz: 2,
      rot: 0,
      projectId: null,
      metadata: {},
    };
    const swapSnap: CampusSnapshot = {
      ...base,
      tiles: roomTiles,
      objects: [rug1x1, removablePlant, retainedPlant],
      projects: [proj],
      seats: [
        { ...baseSeat0, projectId: proj.id, seatObjectId: null },
        { ...baseSeat1, projectId: proj.id, seatObjectId: null },
        { ...baseSeat2, projectId: proj.id, seatObjectId: null },
      ],
    };
    const fallbackF = createFallbackFurnitureManifest();
    const beforeIdx = indexScene(swapSnap, fallbackF);
    const beforeLayouts = computePodLayouts(beforeIdx, fallbackF);
    const beforePods = new Map(beforeLayouts.map((l) => [l.projectId, l] as const));
    const hBefore0 = computeSeatHome(beforeIdx.seats[0]!, beforeIdx, fallbackF, beforePods, 0);
    const hBefore2 = computeSeatHome(beforeIdx.seats[2]!, beforeIdx, fallbackF, beforePods, 2);
    assert(
      Math.floor(hBefore0.point.gx) === 5 && Math.floor(hBefore2.point.gx) === 3,
      `expected before homes seat-0@(5,2) & seat-2@(3,2), got seat-0@(${Math.floor(hBefore0.point.gx)},2) & seat-2@(${Math.floor(hBefore2.point.gx)},2)`,
    );
    const afterSwapSnap: CampusSnapshot = {
      ...swapSnap,
      objects: swapSnap.objects.filter((o) => o.id !== "plant-removable-anchor"),
    };
    const afterIdx = indexScene(afterSwapSnap, fallbackF);
    const afterLayouts = computePodLayouts(afterIdx, fallbackF);
    const afterPods = new Map(afterLayouts.map((l) => [l.projectId, l] as const));
    const hAfter0 = computeSeatHome(afterIdx.seats[0]!, afterIdx, fallbackF, afterPods, 0);
    assert(Math.floor(hAfter0.point.gx) === 3, `expected seat-0 to shift onto (3,2) after removal, got ${Math.floor(hAfter0.point.gx)}`);
    // Import removing plant at (2,2) while retaining plant at (3,2) -> shifts seat-0 onto retained plant at (3,2)!
    const swapImportRes = validateLayoutImport(
      {
        schemaVersion: 1,
        exportedAt: "2026-12-01T00:00:00Z",
        tiles: roomTiles.map((t) => ({ gx: t.gx, gz: t.gz, tileKind: "tile_wood" })),
        decor: [{ assetId: "prop_plant", gx: 3, gz: 2, rot: 0 }],
      },
      swapSnap,
    );
    assert(!swapImportRes.ok, "shifting seat-0 onto retained decor cell (3,2) previously occupied by seat-2 must be rejected");

    // (d) P2-1(b): Starter room with 16 legacy `"rug_pod"` floor tiles round-trips export -> import with 0 set_tile edits!
    const starterWithRugTiles: CampusSnapshot = {
      ...base,
      tiles: base.tiles.map((t) =>
        t.gx >= 1 && t.gx <= 4 && t.gz >= 1 && t.gz <= 4 ? { ...t, tileKind: "rug_pod", variant: null } : t,
      ),
    };
    const rugTileCount = starterWithRugTiles.tiles.filter((t) => t.tileKind === "rug_pod").length;
    assert(rugTileCount === 16, `expected 16 starter rug_pod floor tiles, got ${rugTileCount}`);
    const exportedStarter = exportLayoutSnapshot(starterWithRugTiles, "2026-12-01T00:00:00Z");
    const roundTripStarter = validateLayoutImport(exportedStarter, starterWithRugTiles);
    assert(roundTripStarter.ok, "starter room export with 16 rug_pod tiles validates cleanly");
    assert(
      roundTripStarter.plan.edits.length === 0 && roundTripStarter.plan.appliedTileCount === 0,
      `starter room with 16 rug_pod tiles must round-trip with 0 edits (got ${roundTripStarter.plan.edits.length})`,
    );
    // Painting those 16 rug_pod tiles explicitly to tile_stone STILL emits 16 set_tile edits!
    const stoneOverRug = validateLayoutImport(
      {
        ...exportedStarter,
        tiles: exportedStarter.tiles.map((t) =>
          t.gx >= 1 && t.gx <= 4 && t.gz >= 1 && t.gz <= 4 ? { ...t, tileKind: "tile_stone" as const } : t,
        ),
      },
      starterWithRugTiles,
    );
    assert(stoneOverRug.ok && stoneOverRug.plan.appliedTileCount === 16, "painting 16 rug_pod tiles to tile_stone emits 16 set_tile edits");
    passed += 1;
  }

  {
    const retry = { id: "pod", repoPath: "D:/persisted/repo" };
    assert(projectSetupTrustMatches(retry, retry), "Placement retry can trust the persisted repository");
    assert(!projectSetupTrustMatches({ ...retry, repoPath: "D:/unsaved/repo" }, retry), "Placement retry cannot trust a different repository");
    assert(!projectSetupTrustMatches({ ...retry, id: "other-pod" }, retry), "Placement retry cannot trust another pod at the same repository");
    assert(!projectSetupTrustMatches({ ...retry, repoPath: null }, null), "Trust requires a persisted repository path");
    passed += 1;
  }

  return { passed };
}
