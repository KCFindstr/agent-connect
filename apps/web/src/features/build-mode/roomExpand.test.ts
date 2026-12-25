import type { BuildEditRequest, TownTile } from "@acr/shared-types";

import { accumulateBrushStrokeCells } from "../../campus/CampusEngine";
import { cellKey } from "../../campus/IsoMath";
import { createDemoWorld } from "../../services/demo/world";
import { createDemoSandboxClient } from "../../services/demoSandbox";
import { DaemonClientError } from "../../services";
import type { DaemonClient } from "../../services/types";
import { installClient } from "../../stores/guild/support";
import { useGuildStore } from "../../stores/guildStore";
import { MAX_LAYOUT_TILES, layoutAfterEdits, parseLayoutImportText, tryExportLayoutSnapshot } from "./layoutTransfer";
import { planRoomExpansion, planRoomShrink } from "./roomExpand";
import { planRoomPreset } from "./roomPresets";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function tileAt(gx: number, gz: number, tileKind = "tile_wood"): TownTile {
  return { gx, gz, tileKind, variant: null };
}

export async function runRoomExpansionTests(): Promise<{ passed: number }> {
  const sparse = [tileAt(-1, -2, "tile_stone"), tileAt(1, 0)];
  for (const [direction, tilesAdded] of [["north", 6], ["south", 6], ["west", 6], ["east", 6], ["all", 40]] as const) {
    const plan = planRoomExpansion(sparse, direction, 2);
    assert(plan.ok && plan.addedCount === tilesAdded, "Expansion plans only " + direction + " strips");
    const keys = new Set<string>();
    for (const edit of plan.chunks.flat()) {
      assert(edit.kind === "set_tile", "Expansion only appends floor tiles");
      const { gx, gz } = edit.tile;
      assert(gx < -1 || gx > 1 || gz < -2 || gz > 0, "Interior holes stay empty");
      keys.add([gx, gz].join(","));
    }
    assert(keys.size === tilesAdded, "Corners are emitted exactly once");
  }
  const hugeSparse = [tileAt(-510, -510), tileAt(510, 510)];
  const oversized = planRoomExpansion(hugeSparse, "all", 2);
  assert(!oversized.ok && oversized.errorKey === "build.expand.tooLarge", "Huge sparse perimeter is rejected before generating edits");
  const singleStrip = planRoomExpansion(hugeSparse, "north", 2);
  assert(singleStrip.ok && singleStrip.addedCount === 2042, "A bounded strip ignores the huge sparse interior");
  const oob = planRoomExpansion([tileAt(-512, 0)], "west", 2);
  assert(!oob.ok && oob.errorKey === "build.expand.outOfBounds", "West expansion stops before -513");
  assert(!planRoomExpansion(sparse, "north", Number.NaN).ok, "An invalid step is rejected");

  // Shrinking removes only empty edges and keeps at least 4 x 4.
  const square = Array.from({ length: 100 }, (_, i) => tileAt(i % 10, Math.floor(i / 10)));
  const lamp = { kind: "decor" as const, assetId: "decor_lamp", gx: 9, gz: 5, rot: 0 as const, metadata: {} };
  const west = planRoomShrink(square, [lamp], "west", 2);
  assert(west.ok && west.removedCount === 20 && west.nextWidth === 8, "An empty west edge comes off");
  assert(west.ok && west.chunks.flat().every((edit) => edit.kind === "remove_tile" && edit.gx < 2), "Only the west strip is removed");
  const east = planRoomShrink(square, [lamp], "east", 2);
  assert(!east.ok && east.errorKey === "build.shrink.notEmpty", "An edge with furniture on it stays");
  const seatSpot = planRoomShrink(square, [], "west", 2, new Set([cellKey(1, 4)]));
  assert(!seatSpot.ok && seatSpot.errorKey === "build.shrink.notEmpty", "A seat spot or carpet on the edge keeps it");
  const ell = [...square.filter(({ gz }) => gz < 4), ...Array.from({ length: 6 }, (_, i) => tileAt(0, 4 + i))];
  const wing = planRoomShrink(ell, [], "north", 4);
  assert(!wing.ok && wing.errorKey === "build.shrink.tooSmall", "Shrinking measures the floor that stays, not the old bounds");
  assert(!planRoomShrink([], [], "west", 2).ok, "An empty floor has nothing to shrink");
  const tiny = planRoomShrink(square, [], "all", 4);
  assert(!tiny.ok && tiny.errorKey === "build.shrink.tooSmall", "The room keeps at least 4 x 4");

  const world = createDemoWorld("en");
  const portable = {
    ...world.snapshot,
    objects: [],
    tiles: Array.from({ length: MAX_LAYOUT_TILES }, (_, i) => tileAt(i % 64 - 512, Math.floor(i / 64) + 449)),
  };
  const exported = tryExportLayoutSnapshot(portable);
  assert(exported.ok && exported.layout.tiles.length === MAX_LAYOUT_TILES, "A full signed-coordinate layout exports");
  assert(exported.layout.tiles[0]?.gx === -512 && exported.layout.tiles.at(-1)?.gz === 512, "Signed coordinates retain both inclusive endpoints");
  const imported = parseLayoutImportText(JSON.stringify(exported.layout), portable);
  assert(imported.ok && imported.tileCount === MAX_LAYOUT_TILES && imported.plan.edits.length === 0, "A 4096-tile signed layout round-trips");
  const tooFar = { ...portable, tiles: [tileAt(0, 513)] };
  assert(!tryExportLayoutSnapshot(tooFar).ok, "Export rejects an out-of-range tile");
  assert(!parseLayoutImportText(JSON.stringify({ ...exported.layout, tiles: [{ gx: 0, gz: 513, tileKind: "tile_wood" }] }), tooFar).ok, "Import rejects an out-of-range tile even if it exists in the snapshot");

  const initialState = useGuildStore.getState();
  const client = createDemoSandboxClient();
  // The demo import is one transaction: a layout the total plus the tray can't pay applies nothing at all.
  {
    const before = await client.getCampusSnapshot();
    const coinsBefore = await client.getCoinState();
    const spot = before.tiles[0]!;
    const piece = (id: string, assetId: string) => ({ id, kind: "decor" as const, assetId, gx: spot.gx, gz: spot.gz, rot: 0 as const, projectId: null, metadata: {} });
    const pricey = layoutAfterEdits(before, [{ kind: "place_object", object: piece("arch-1", "prop_portal_arch") }]);
    let refused = "";
    await client.importCampusLayout(pricey, 1_000_000).catch((error: unknown) => { refused = error instanceof Error && "code" in error ? String(error.code) : "other"; });
    const after = await client.getCampusSnapshot();
    const coinsAfter = await client.getCoinState();
    assert(refused === "INSUFFICIENT_COINS", `an unaffordable import is refused (got ${refused})`);
    assert(!after.objects.some((obj) => obj.id === "arch-1") && after.tiles.length === before.tiles.length, "nothing of a refused import applies");
    assert(coinsAfter.balance === coinsBefore.balance && coinsAfter.mint.pending >= coinsBefore.mint.pending, "a refused import keeps the total and the tray");
    const cheap = layoutAfterEdits(before, [{ kind: "place_object", object: piece("lantern-1", "prop_lantern") }]);
    // The confirmed maximum is binding: a settlement above it is refused with PRICE_CHANGED and applies nothing.
    let repriced = "";
    await client.importCampusLayout(cheap, 899).catch((error: unknown) => { repriced = error instanceof Error && "code" in error ? String(error.code) : "other"; });
    const afterRepriced = await client.getCoinState();
    assert(repriced === "PRICE_CHANGED", `an import above the confirmed maximum is refused (got ${repriced})`);
    assert(!(await client.getCampusSnapshot()).objects.some((obj) => obj.id === "lantern-1") && afterRepriced.balance === coinsBefore.balance, "a repriced import changes nothing");
    const undo = await client.importCampusLayout(cheap, 900);
    assert(undo.coinsSpent === 900 && (await client.getCoinState()).balance === coinsBefore.balance - 900, "an affordable import charges once");
    await client.undoBuildEdit();
    assert((await client.getCoinState()).balance === coinsBefore.balance, "one undo refunds the whole import");
  }
  // Queue ordering is under test here, not pricing: Creative Mode keeps the preset free.
  await client.updateSettings({ ...(await client.getSettings()), creativeUnlockAll: true });
  const tileCount = world.snapshot.tiles.length;
  const chunks: BuildEditRequest[][] = [
    [{ kind: "set_tile", tile: tileAt(-1, -1) }],
    [{ kind: "set_tile", tile: tileAt(-2, -1) }, { kind: "set_tile", tile: tileAt(-3, -1) }],
    [{ kind: "set_tile", tile: tileAt(-4, -1) }],
  ];
  let attempts = 0;
  let imports = 0;
  let interrupt: "scope" | "failure" | null = null;
  let afterFirstChunk: (() => Promise<void> | void) | null = null;
  const wrapped: DaemonClient = {
    ...client,
    subscribe: () => () => undefined,
    applyBuildEdit: async (edit) => {
      attempts += 1;
      if (interrupt === "failure" && attempts === 2) throw new Error("Test batch failure");
      const undo = await client.applyBuildEdit(edit);
      if (attempts === 1) await afterFirstChunk?.();
      if (interrupt === "scope" && attempts === 1) {
        useGuildStore.setState({ confirmedEpoch: world.snapshot.daemonEpoch + 1, buildHistory: [], redoStack: [] });
      }
      return undo;
    },
    importCampusLayout: (layout, maxCoins) => {
      imports += 1;
      return client.importCampusLayout(layout, maxCoins);
    },
  };
  installClient(wrapped, () => undefined);
  useGuildStore.setState({ capabilities: client.capabilities, confirmedEpoch: world.snapshot.daemonEpoch, snapshot: world.snapshot });
  try {
    const result = await useGuildStore.getState().expandRoom("Expand", chunks);
    assert(result.stopped === null && result.committedChunks === 3 && result.committedTiles === 4, "All committed chunks and tiles are counted");
    assert(useGuildStore.getState().buildHistory.length === 1, "Expansion publishes one undo group");
    assert(useGuildStore.getState().snapshot?.tiles.length === tileCount + 4, "Snapshot observes each committed tile");
    await useGuildStore.getState().undoBuild();
    assert(useGuildStore.getState().snapshot?.tiles.length === tileCount, "One undo removes all expansion chunks");
    assert(useGuildStore.getState().redoStack.length === 1, "Undo publishes one redo group");
    await useGuildStore.getState().redoBuild();
    assert(useGuildStore.getState().snapshot?.tiles.length === tileCount + 4, "One redo restores all expansion chunks");
    await useGuildStore.getState().undoBuild();

    const independentTile = tileAt(-5, -1, "tile_stone");
    const independentEdit: BuildEditRequest = { kind: "set_tile", tile: independentTile };
    const hasTile = (gx: number, gz: number) => useGuildStore.getState().snapshot?.tiles.some((tile) => tile.gx === gx && tile.gz === gz);
    // Shown edits resolve before the daemon answers. A queued plan that plans nothing resolves once every earlier edit is answered.
    const settleBuild = () => useGuildStore.getState().applyPlannedBuildChunks(() => null);
    const twoChunks = chunks.slice(0, 2);
    attempts = 0;
    const queuedEdits: Promise<boolean>[] = [];
    afterFirstChunk = () => {
      queuedEdits.push(useGuildStore.getState().applyBuildBatch("Independent edit", [independentEdit]));
    };
    await useGuildStore.getState().expandRoom("Expand", twoChunks);
    assert((await Promise.all(queuedEdits))[0], "Independent UI edit commits after the whole expansion");
    afterFirstChunk = null;
    await useGuildStore.getState().undoBuild();
    assert(!hasTile(-5, -1) && hasTile(-1, -1) && hasTile(-2, -1), "Undo first removes only the queued independent edit");
    await useGuildStore.getState().undoBuild();
    assert(!hasTile(-1, -1) && !hasTile(-2, -1), "The expansion can then be undone as a group");

    for (const compoundUndo of [true, false]) {
      useGuildStore.setState({ capabilities: { ...client.capabilities, compoundUndo } });
      attempts = 0;
      afterFirstChunk = async () => { await client.applyBuildEdit(independentEdit); };
      await useGuildStore.getState().expandRoom("Expand", twoChunks);
      afterFirstChunk = null;
      await useGuildStore.getState().undoBuild();
      assert(hasTile(-5, -1) && hasTile(-1, -1) && !hasTile(-2, -1), "Undo never pops the external edit after undoing an expansion chunk");
      await client.undoBuildEdit();
      await useGuildStore.getState().undoBuild();
      assert(useGuildStore.getState().snapshot?.tiles.length === tileCount, "Snapshot and history reconcile after the external edit is undone");
    }
    useGuildStore.setState({ capabilities: client.capabilities });

    await useGuildStore.getState().applyBuildBatch("Obsolete floor and decor", [
      { kind: "set_tile", tile: tileAt(-1, -1) },
      { kind: "place_object", object: {
        id: "obsolete-plant", kind: "decor", assetId: "prop_plant", gx: -1, gz: -1, rot: 0, projectId: null, metadata: {},
      } },
    ]);
    const destination = useGuildStore.getState().snapshot;
    assert(destination, "Demo has a destination layout");
    const source = {
      ...destination,
      tiles: Array.from({ length: MAX_LAYOUT_TILES }, (_, i) => tileAt(i % 64 - 2, Math.floor(i / 64), i % 2 === 0 ? "tile_accent" : "tile_stone")),
      objects: [
        // The room's own Coin Mint stays: it travels with the file but the import never replaces it.
        ...destination.objects.filter(({ kind, assetId }) => kind !== "decor" || assetId === "coin_mint"),
        { id: "incoming-plant", kind: "decor" as const, assetId: "prop_plant", gx: 61, gz: 63, rot: 0 as const, projectId: null, metadata: {} },
      ],
    };
    const sourceExport = tryExportLayoutSnapshot(source, "2026-12-02T00:00:00.000Z");
    assert(sourceExport.ok, "The larger source layout exports");
    const offFloor = {
      ...sourceExport.layout,
      decor: [{ assetId: "prop_plant", gx: -1, gz: -1, rot: 0 }],
    };
    const offFloorImport = parseLayoutImportText(JSON.stringify(offFloor), destination);
    assert(!offFloorImport.ok && offFloorImport.errorKey === "build.layout.importOutOfBounds", "Decor on obsolete destination floor is rejected against the resulting footprint");
    const plan = parseLayoutImportText(JSON.stringify(sourceExport.layout), destination);
    assert(plan.ok && plan.tileCount === MAX_LAYOUT_TILES, "A 4096-tile layout imports into the smaller room");
    assert(plan.plan.appliedTileCount > 256 && plan.layout.tiles.length === MAX_LAYOUT_TILES, "More than 256 tile changes stay one whole-room import");
    const edits = plan.plan.edits;
    const removeDecor = edits.findIndex((edit) => edit.kind === "remove_object" && edit.objectId === "obsolete-plant");
    const removeTile = edits.findIndex((edit) => edit.kind === "remove_tile" && edit.gx === -1 && edit.gz === -1);
    const addTile = edits.findIndex((edit) => edit.kind === "set_tile" && edit.tile.gx === 61 && edit.tile.gz === 63);
    const addDecor = edits.findIndex((edit) => edit.kind === "place_object" && edit.object.gx === 61 && edit.object.gz === 63);
    assert(removeDecor >= 0 && removeDecor < removeTile && removeTile < addTile && addTile < addDecor, "Batches order floor and decor dependencies and free capacity before the last addition");
    const footprint = new Set(destination.tiles.map(({ gx, gz }) => `${gx},${gz}`));
    for (const edit of edits) {
      if (edit.kind === "remove_tile") footprint.delete(`${edit.gx},${edit.gz}`);
      if (edit.kind === "set_tile") footprint.add(`${edit.tile.gx},${edit.tile.gz}`);
      assert(footprint.size > 0 && footprint.size <= MAX_LAYOUT_TILES, "Every intermediate footprint stays within the daemon floor limit");
    }
    const importsBefore = imports;
    const applied = await useGuildStore.getState().importLayout(() => ({ label: plan.plan.label, edits: plan.plan.edits, layout: plan.layout, maxCoins: 0 }));
    assert(applied.stopped === null && applied.committed && imports === importsBefore + 1, "The import commits through the store as one atomic call");
    const importedSnapshot = useGuildStore.getState().snapshot;
    assert(importedSnapshot, "The store refreshes the imported snapshot");
    const importedExport = tryExportLayoutSnapshot(importedSnapshot, sourceExport.layout.exportedAt);
    assert(importedExport.ok && JSON.stringify(importedExport.layout) === JSON.stringify(sourceExport.layout), "The destination matches the source footprint, floor kinds, and decor");
    await useGuildStore.getState().undoBuild();
    assert(hasTile(-1, -1) && !hasTile(61, 63), "Undo restores the destination's original footprint");
    await useGuildStore.getState().undoBuild();

    attempts = 0;
    interrupt = "failure";
    const failed = await useGuildStore.getState().expandRoom("Expand", chunks);
    assert(failed.stopped === "chunk_failed" && failed.committedChunks === 1 && failed.committedTiles === 1 && attempts === 2, "Failure stops the next chunk and reports the committed prefix");
    await useGuildStore.getState().undoBuild();
    assert(useGuildStore.getState().snapshot?.tiles.length === tileCount, "Committed prefix can be undone as one group");

    attempts = 0;
    interrupt = "scope";
    const changed = await useGuildStore.getState().expandRoom("Expand", chunks);
    assert(changed.stopped === "scope_changed" && changed.committedChunks === 1 && changed.committedTiles === 1 && attempts === 1, "Epoch change prevents further dispatch and still reports the committed batch");
    assert(useGuildStore.getState().buildHistory.length === 0, "Retired scope cannot write undo history");

    // Queued paintFloorTile and applyPlannedBuildChunks must plan against post-FIFO snapshots, never stale pre-queue state.
    interrupt = null;
    attempts = 0;
    useGuildStore.setState({ confirmedEpoch: world.snapshot.daemonEpoch, buildHistory: [], redoStack: [] });
    await useGuildStore.getState().applyBuildBatch("Reset extra tile", [{ kind: "remove_tile", gx: -1, gz: -1 }]);
    const firstTile = useGuildStore.getState().snapshot?.tiles[0];
    assert(firstTile, "Demo snapshot has at least one floor tile");
    const altKind = firstTile.tileKind === "tile_accent" ? "tile_stone" : "tile_accent";
    const paintedFirst = await useGuildStore.getState().paintFloorTile(firstTile.gx, firstTile.gz, altKind);
    assert(paintedFirst, "Initial floor paint commits");
    const undoPromise = useGuildStore.getState().undoBuild();
    const repaintPromise = useGuildStore.getState().paintFloorTile(firstTile.gx, firstTile.gz, altKind);
    const [, repainted] = await Promise.all([undoPromise, repaintPromise]);
    const tileAfterRepaint = useGuildStore.getState().snapshot?.tiles.find((t) => t.gx === firstTile.gx && t.gz === firstTile.gz);
    assert(repainted && tileAfterRepaint?.tileKind === altKind, "paintFloorTile queued behind undoBuild re-evaluates the post-undo tileKind");
    await useGuildStore.getState().undoBuild();

    const baselineSnap = useGuildStore.getState().snapshot;
    assert(baselineSnap, "Baseline snapshot is present before queued layout import");
    const baselineExport = tryExportLayoutSnapshot(baselineSnap, "2026-12-02T00:00:00.000Z");
    assert(baselineExport.ok, "Baseline layout exports cleanly");
    const addExtra = useGuildStore.getState().applyBuildBatch("Add transient tile", [{ kind: "set_tile", tile: tileAt(-6, -1) }]);
    const queuedImport = useGuildStore.getState().importLayout((liveSnapshot) => {
      const parsed = parseLayoutImportText(JSON.stringify(baselineExport.layout), liveSnapshot);
      if (!parsed.ok) return null;
      return { label: parsed.plan.label, edits: parsed.plan.edits, layout: parsed.layout, maxCoins: 0 };
    });
    const [addedExtra, plannedOutcome] = await Promise.all([addExtra, queuedImport]);
    assert(addedExtra && plannedOutcome.stopped === null && plannedOutcome.committed, "Queued planned import runs after earlier tile edit");
    assert(!hasTile(-6, -1), "Queued planned import sees and removes the tile added by the preceding queued edit");

    // Redoing an imported layout after the price moved reconfirms instead of failing silently, and reloads what the price depends on.
    {
      let refusals = 1;
      let settingsReads = 0;
      let coinReads = 0;
      const repricing: DaemonClient = {
        ...wrapped,
        subscribe: () => () => undefined,
        getSettings: () => { settingsReads += 1; return client.getSettings(); },
        getCoinState: () => { coinReads += 1; return client.getCoinState(); },
        importCampusLayout: (layout, maxCoins) => {
          if (refusals > 0) { refusals -= 1; return Promise.reject(new DaemonClientError("PRICE_CHANGED", "The price rose")); }
          return client.importCampusLayout(layout, maxCoins);
        },
      };
      installClient(repricing, () => undefined);
      useGuildStore.setState({ buildHistory: [], redoStack: [] });
      const live = useGuildStore.getState().snapshot;
      assert(live, "A room is shown before the redo import");
      const extraTile: BuildEditRequest[] = [{ kind: "set_tile", tile: tileAt(-7, -1) }];
      refusals = 0;
      const first = await useGuildStore.getState().importLayout(() => ({ label: "Redo import", edits: extraTile, layout: layoutAfterEdits(live, extraTile), maxCoins: 0 }));
      assert(first.committed, "The layout import commits before it is undone");
      await useGuildStore.getState().undoBuild();
      assert(useGuildStore.getState().redoStack.length === 1 && !hasTile(-7, -1), "The undone import waits on the redo stack");
      // Another device changes the room while the import waits to be redone: the daemon settles the saved layout
      // against that room, so the new total is worked out from it, not from the first import's edits.
      const external = await client.applyBuildEdit({ kind: "set_tile", tile: tileAt(-8, -1) });
      refusals = 1;
      settingsReads = 0;
      coinReads = 0;
      const refused = await useGuildStore.getState().redoBuild();
      const repriced = refused.priceChanged;
      assert(repriced, "A PRICE_CHANGED redo asks for the new total instead of failing silently");
      assert(
        repriced.edits.some((edit) => edit.kind === "remove_tile" && edit.gx === -8 && edit.gz === -1) &&
          repriced.edits.some((edit) => edit.kind === "set_tile" && edit.tile.gx === -7) &&
          repriced.room.tiles.some((tile) => tile.gx === -8 && tile.gz === -1),
        "The redo is priced as the saved layout against the refreshed room",
      );
      assert(settingsReads >= 1 && coinReads >= 1, "Recovery reloads the settings and the coin state, not only the room");
      assert(useGuildStore.getState().redoStack.length === 1 && !hasTile(-7, -1), "A refused redo applies nothing and stays redoable");
      // Another undo before the confirmation is clicked puts a different group on top: the confirmation leaves it alone.
      useGuildStore.setState((state) => ({ redoStack: [...state.redoStack, [{ kind: "set_tile", tile: tileAt(-9, -1) }]] }));
      const elsewhere = await useGuildStore.getState().redoBuild({ confirmed: { maxCoins: 0, group: repriced.group } });
      assert(
        elsewhere.priceChanged === undefined && !hasTile(-9, -1) && !hasTile(-7, -1) && useGuildStore.getState().redoStack.length === 2,
        "A confirmation for one redo group never redoes another",
      );
      useGuildStore.setState((state) => ({ redoStack: state.redoStack.slice(0, -1) }));
      const confirmed = await useGuildStore.getState().redoBuild({ confirmed: { maxCoins: 0, group: repriced.group } });
      assert(confirmed.priceChanged === undefined && hasTile(-7, -1) && useGuildStore.getState().redoStack.length === 0, "Redo after confirming the new total goes through");
      await useGuildStore.getState().undoBuild();
      await client.undoBuildEdit(external.undoId);
    }

    // End-to-end engine brush gate + queued expansion/preset behind delayed in-flight undo.
    const undoGate: { release: (() => void) | null } = { release: null };
    let delayNextUndo = false;
    let staleSnapshotOnce: typeof baselineSnap | null = null;
    const delayedClient: DaemonClient = {
      ...client,
      subscribe: () => () => undefined,
      undoBuildEdit: async (expectedUndoId) => {
        if (delayNextUndo) {
          delayNextUndo = false;
          await new Promise<void>((resolve) => { undoGate.release = resolve; });
        }
        return client.undoBuildEdit(expectedUndoId);
      },
      getCampusSnapshot: async () => {
        if (staleSnapshotOnce) {
          const stale = staleSnapshotOnce;
          staleSnapshotOnce = null;
          return stale;
        }
        return client.getCampusSnapshot();
      },
    };
    installClient(delayedClient, () => undefined);
    const snapBeforeGate = await client.getCampusSnapshot();
    useGuildStore.setState({ snapshot: snapBeforeGate, buildHistory: [], redoStack: [] });

    const brushCell = snapBeforeGate.tiles[0]!;
    const brushCell2 = snapBeforeGate.tiles[1]!;
    const brushThroughEngine = (cell: { gx: number; gz: number }, assetId: string) => {
      const liveTiles = useGuildStore.getState().snapshot?.tiles ?? [];
      const walkable = new Set(liveTiles.map((t) => cellKey(t.gx, t.gz)));
      const stroke = new Map<string, TownTile>();
      accumulateBrushStrokeCells(stroke, [cell], walkable, walkable, assetId);
      const cells = [...stroke.values()].map(({ gx, gz }) => ({ gx, gz }));
      assert(cells.length === 1, "Engine brush gate never drops cell based on stale pre-queue tileKind");
      return useGuildStore.getState().placeOrMoveObject({
        assetId,
        stationKind: "decor",
        mode: "tile",
        gx: cell.gx,
        gz: cell.gz,
        rot: 0,
        cells,
        valid: true,
        blockedReason: null,
        snappedProjectId: null,
        movingObjectId: null,
      });
    };

    // Scenario A1: paint B accent -> delayed undo -> brush B accent through engine gate -> ends accent.
    await brushThroughEngine(brushCell, "tile_accent");
    await settleBuild();
    delayNextUndo = true;
    const stalePreUndoSnap = useGuildStore.getState().snapshot;
    staleSnapshotOnce = stalePreUndoSnap;
    const delayedUndo = useGuildStore.getState().undoBuild();
    await new Promise((r) => setTimeout(r, 0));
    const repaintThroughEngine = brushThroughEngine(brushCell, "tile_accent");
    undoGate.release?.();
    await Promise.all([delayedUndo, repaintThroughEngine]);
    const finalA1 = useGuildStore.getState().snapshot?.tiles.find((t) => t.gx === brushCell.gx && t.gz === brushCell.gz);
    assert(finalA1?.tileKind === "tile_accent", "Engine brush stroke queued behind undo + stale coalesced snapshot repaints accent");
    await useGuildStore.getState().undoBuild();

    // Scenario A2: in-flight stroke A, queued B->accent, queued B->wood -> ends wood.
    await brushThroughEngine(brushCell, "tile_wood");
    const strokeA = brushThroughEngine(brushCell2, "tile_stone");
    const strokeBAccent = brushThroughEngine(brushCell, "tile_accent");
    const strokeBWood = brushThroughEngine(brushCell, "tile_wood");
    await Promise.all([strokeA, strokeBAccent, strokeBWood]);
    const finalA2 = useGuildStore.getState().snapshot?.tiles.find((t) => t.gx === brushCell.gx && t.gz === brushCell.gz);
    assert(finalA2?.tileKind === "tile_wood", "Engine brush revert queued behind an earlier paint ends on tile_wood");

    // Scenario B1: expand east +4 -> delayed undo -> queue east +4 via applyPlannedBuildChunks -> zero detached island!
    const preExpandBounds = useGuildStore.getState().snapshot!.tiles.reduce((max, t) => Math.max(max, t.gx), -Infinity);
    const firstExpand = await useGuildStore.getState().applyPlannedBuildChunks((live) => {
      const p = planRoomExpansion(live.tiles, "east", 4);
      return p.ok ? { label: "Expand +4", chunks: p.chunks } : null;
    });
    assert(firstExpand.stopped === null && firstExpand.committedChunks > 0, "Initial east expansion commits");
    delayNextUndo = true;
    const undoExpand = useGuildStore.getState().undoBuild();
    await new Promise((r) => setTimeout(r, 0));
    const secondExpand = useGuildStore.getState().applyPlannedBuildChunks((live) => {
      const p = planRoomExpansion(live.tiles, "east", 4);
      return p.ok ? { label: "Expand +4", chunks: p.chunks } : null;
    });
    undoGate.release?.();
    await Promise.all([undoExpand, secondExpand]);
    const postExpandCols = new Set(useGuildStore.getState().snapshot!.tiles.map((t) => t.gx));
    for (let x = preExpandBounds; x <= preExpandBounds + 4; x += 1) {
      assert(postExpandCols.has(x), `Expanded column ${x} must be contiguous without detached island`);
    }
    assert(!postExpandCols.has(preExpandBounds + 5), "Queued expansion after undo must not overshoot into +5..+8");

    // Scenario B2: preset queued behind delayed undo plans against post-undo snapshot.
    delayNextUndo = true;
    const undoExpand2 = useGuildStore.getState().undoBuild();
    await new Promise((r) => setTimeout(r, 0));
    let plannedPresetSnapshotTileCount = 0;
    const queuedPreset = useGuildStore.getState().applyPlannedBuildChunks((live) => {
      plannedPresetSnapshotTileCount = live.tiles.length;
      const p = planRoomPreset("cozy_studio", live, "Cozy Studio");
      if (p.exceedsBatchLimit) return null;
      return { label: p.label, chunks: p.edits.length > 0 ? [p.edits] : [] };
    });
    undoGate.release?.();
    const [, presetOutcome] = await Promise.all([undoExpand2, queuedPreset]);
    assert(presetOutcome.stopped === null && plannedPresetSnapshotTileCount === snapBeforeGate.tiles.length, "Queued preset plans against post-undo live snapshot");
  } finally {
    client.dispose();
    useGuildStore.setState(initialState);
  }
  const guardedExpand = planRoomExpansion(
    [{ gx: 0, gz: 0, tileKind: "tile_accent", variant: null }],
    "east",
    2,
    "tile_wood",
    (kind) => kind !== "tile_accent",
  );
  assert(
    guardedExpand.ok
      && guardedExpand.chunks.flat().every((edit) => edit.kind === "set_tile" && edit.tile.tileKind === "tile_wood"),
    "Room expansion falls back to free floor when edge style is not unlocked",
  );
  return { passed: 17 };
}
