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
import { COIN_MINT_ASSET_ID } from "@acr/shared-types";

import { resolveAssetCandidates } from "../../campus/AssetPackLoader";
import { BUNDLED_FURNITURE_BY_THEME, getFurnitureManifest } from "../../campus/assetPacks";
import { sampleBrushStrokeSegment } from "../../campus/CampusEngine";
import { cellKey } from "../../campus/IsoMath";
import { computePodLayouts, computeSeatHome, indexScene } from "../../campus/sceneModel";
import { applyDemoBuildEdit } from "../../services/demo/buildEdits";
import { seedObjects, seedProjects, seedSeats, seedTiles } from "../../services/demo/seedCampus";
import type { DemoWorld } from "../../services/demo/world";
import { ScopedSerialQueue, fetchPostCommitSnapshot } from "../../stores/guild/buildActions";
import { projectSetupTrustMatches } from "./ProjectSetupModal";
import { BUILD_CATALOG, catalogItemsForCategory, isAllowedFloorTileKind } from "./buildCatalog";
import {
  MAX_IMPORT_BYTES,
  MAX_IMPORT_DECOR,
  MAX_LAYOUT_TILES,
  type GuildhouseLayoutFile,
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

function exportLayoutSnapshot(snapshot: CampusSnapshot, exportedAt?: string): GuildhouseLayoutFile {
  const res = tryExportLayoutSnapshot(snapshot, exportedAt);
  assert(res.ok, res.ok ? "" : res.detail);
  return res.layout;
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
          assert(target.assetId !== "coin_mint", `preset ${preset.id} never removes the Coin Mint`);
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
    assert(exported.decor.filter((item) => item.assetId === COIN_MINT_ASSET_ID).length === 1, "the Coin Mint exports once, as protected infrastructure");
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
    assert(good.ok && good.plan.edits.length === 0, "round-trip exported layout (Mint included) validates cleanly with no edits");
    const localMint = snap.objects.find((o) => o.assetId === COIN_MINT_ASSET_ID);
    assert(
      good.layout.decor.filter((o) => o.assetId === COIN_MINT_ASSET_ID).length === 1 &&
        good.layout.decor.some((o) => o.id === localMint?.id && o.gx === localMint.gx && o.gz === localMint.gz),
      "the import keeps exactly the room's own Mint",
    );
    const fullPlusMint = validateLayoutImport(
      {
        schemaVersion: 1,
        exportedAt: "",
        tiles: [],
        decor: [
          { assetId: COIN_MINT_ASSET_ID, gx: 0, gz: 0, rot: 0 },
          { assetId: COIN_MINT_ASSET_ID, gx: 1, gz: 0, rot: 0 },
          ...Array.from({ length: MAX_IMPORT_DECOR }, () => ({ assetId: "prop_plant", gx: 999, gz: 0, rot: 0 })),
        ],
      },
      snap,
    );
    assert(!fullPlusMint.ok && fullPlusMint.errorKey !== "build.layout.importTooLarge", "Mint entries never count toward the 256-piece limit");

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
    assert(BUILD_CATALOG.length === 29, `catalog has 29 total items, got ${BUILD_CATALOG.length}`);
    assert(isAllowedFloorTileKind("tile_wood"), "tile_wood is an allowed floor tile");
    assert(isAllowedFloorTileKind("tile_stone"), "tile_stone is an allowed floor tile");
    assert(isAllowedFloorTileKind("tile_accent"), "tile_accent is an allowed floor tile");
    assert(!isAllowedFloorTileKind("wall_wood"), "wall_wood is rejected as floor tile");
    assert(!isAllowedFloorTileKind("rug_pod"), "rug_pod is rejected as floor tile");
    passed += 1;
  }

  // 9. P0-1: Project Carpets and manual floor seat coordinates are strictly protected.
  {
    const world = makeWorld(makeDemoSnapshot());
    const furniture = getFurnitureManifest("fantasy");
    const layoutsBefore = computePodLayouts(indexScene(world.snapshot, furniture), furniture);
    const corePodId = world.snapshot.projects[0]?.id;
    assert(corePodId !== undefined, "demo snapshot has Core project pod");
    const coreBefore = layoutsBefore.find((layout) => layout.projectId === corePodId);
    assert(coreBefore !== undefined, "Core pod has a computed layout");

    // Import plants onto Core Project Carpet (1,1) and a live manual floor seat (6,4),
    // plus one valid open lounge cell (10,8).
    const imported = validateLayoutImport(
      {
        schemaVersion: 1,
        exportedAt: "2026-12-01T00:00:00Z",
        tiles: [],
        decor: [
          { assetId: "prop_plant", gx: 1, gz: 1, rot: 0 },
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
    assert(imported.plan.skippedDecorCount === 2, `expected 2 protected skips (carpet, seat), got ${imported.plan.skippedDecorCount}`);
    assert(imported.plan.appliedDecorCount === 1, "only unblocked lounge arcade is applied");
    const placed = imported.plan.edits.filter((e) => e.kind === "place_object");
    assert(placed.length === 1 && placed[0]?.kind === "place_object" && placed[0].object.assetId === "prop_arcade", "only prop_arcade placed");

    applyDemoBuildEdit(world, { kind: "batch", label: imported.plan.label, edits: imported.plan.edits });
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
    assert(placeEdit.object.metadata.label === "Guild Harp", "imported decor derives the fantasy pack label");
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
      overBatch.ok && overBatch.plan.edits.length === MAX_LAYOUT_BATCH_EDITS + 1 &&
        overBatch.layout.tiles.every((tile) => tile.tileKind === "tile_stone") &&
        overBatch.layout.decor.some((obj) => obj.assetId === "prop_plant" && obj.gx === 0 && obj.gz === 0),
      "256 tile edits and one decor placement stay one whole-room import (never split into batches)",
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
    const baseManifest = getFurnitureManifest("fantasy");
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
    const modernRug = modernLayouts[0]?.rug;
    assert(modernRug !== null && modernRug !== undefined, "modern test layout produces a project rug");
    const importOnModernRug = validateLayoutImport(
      {
        schemaVersion: 1,
        exportedAt: "",
        tiles: [],
        decor: [{ assetId: "prop_plant", gx: modernRug.minGx, gz: modernRug.minGz, rot: 0 }],
      },
      modernSnap,
      "Modern pack carpet protection",
      undefined,
      [],
      modernManifest,
    );
    assert(importOnModernRug.ok, "modern pack import validates cleanly");
    assert(
      importOnModernRug.plan.skippedDecorCount === 1,
      `plant on active-pack Project Carpet (${modernRug.minGx},${modernRug.minGz}) must be skipped`,
    );
    passed += 1;
  }

  // 15. Unchanged round-trip with retained carpet decor emits 0 edits, and demo `set_tile` keeps fallback seat homes order-independent.
  {
    const furniture = getFurnitureManifest("fantasy");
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
    const unchanged = validateLayoutImport(exportLayoutSnapshot(snapWithRetained, "2026-12-01T00:00:00Z"), snapWithRetained);
    assert(unchanged.ok && unchanged.plan.edits.length === 0, "unchanged round-trip emits 0 edits");
    const wallOnly = validateLayoutImport(
      { ...exportLayoutSnapshot(snapWithRetained, "2026-12-01T00:00:00Z"), walls: [{ side: "nw", slot: 0, style: "wall_brick" }] },
      snapWithRetained,
    );
    assert(wallOnly.ok && wallOnly.plan.edits.length === 1 && wallOnly.plan.requiredEditCount === 1 && wallOnly.layout.walls?.some((wall) => wall.style === "wall_brick") === true, "wall-only import reports wall edit in plan.edits and requiredEditCount");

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

  // 16. Void-crossing brush stroke interpolation and bundled theme pack asset resolution.
  {
    // Void-crossing brush stroke `(0,0) -> void(0,2) -> (2,2)` advances origin on void and NEVER paints chord `(1,1)`!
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

    assert(BUNDLED_FURNITURE_BY_THEME.fantasy.packId === "pack-fantasy", "fantasy resolves bundled pack-fantasy");
    assert(BUNDLED_FURNITURE_BY_THEME.modern.packId === "pack-modern", "modern resolves bundled pack-modern");
    assert(BUNDLED_FURNITURE_BY_THEME.cyberpunk.packId === "pack-cyberpunk", "cyberpunk resolves bundled pack-cyberpunk");
    const defaultOnlyCandidates = resolveAssetCandidates("furniture/prop_sofa_se.webp", "modern", true);
    assert(
      defaultOnlyCandidates.length === 1 && (defaultOnlyCandidates[0]?.includes("pack-fantasy") ?? false),
      "defaultPackOnly resolves art strictly from pack-fantasy",
    );
    passed += 1;
  }

  // ── 17. Post-commit coalesced refresh and per-scope serial queue ──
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
