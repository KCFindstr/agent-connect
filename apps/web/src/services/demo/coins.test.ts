import type { BuildEditRequest, CampusSnapshot, TownObject } from "@acr/shared-types";

import { projectBuildEdit } from "../buildProjection";
import { layoutImportDiff } from "../../features/build-mode/layoutDiff";
import { layoutPlanCost } from "../../features/build-mode/roomPresets";
import { DaemonClientError } from "../errors";
import type { DemoCoinEconomy } from "./coins";
import {
  accrueDemoMint,
  collectDemoMint,
  createDemoCoinEconomy,
  demoCoinState,
  demoMintRates,
  giveDemoTreat,
  refundDemoPurchase,
  settleDemoFurniture,
  undoDemoTreat,
} from "./coins";
import { createDemoWorld } from "./world";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function rejects(operation: () => unknown, code: string, message: string): void {
  try {
    operation();
  } catch (error: unknown) {
    assert(error instanceof DaemonClientError && error.code === code, `${message}: expected ${code}`);
    return;
  }
  throw new Error(`${message}: expected a rejection`);
}

const object = (id: string, assetId: string, metadata: Record<string, unknown> = {}): TownObject => ({
  id, kind: "decor", assetId, gx: 0, gz: 0, rot: 0, projectId: null, metadata,
});
/** Read through a call so assertions never narrow the mutable total. */
const balanceOf = (economy: { balance: number }): number => economy.balance;
const place = (id: string, assetId: string, metadata: Record<string, unknown> = {}): BuildEditRequest => ({
  kind: "place_object",
  object: object(id, assetId, metadata),
});
/** Applies `edit` to `before`, then settles furniture from the room it produced (what the sandbox does). */
const settle = (economy: DemoCoinEconomy, before: CampusSnapshot, edit: BuildEditRequest, creative: boolean) =>
  settleDemoFurniture(economy, before, projectBuildEdit(before, edit).snapshot, creative, 0);
const objectIn = (room: CampusSnapshot, id: string): TownObject | undefined => room.objects.find((item) => item.id === id);

export function runDemoCoinTests(): { passed: number } {
  let passed = 0;
  const world = createDemoWorld("en");
  const snapshot = world.snapshot;

  // Seeded furniture stays free (owned), and the welcome gift is the total.
  {
    const economy = createDemoCoinEconomy(snapshot.objects, 0);
    const state = demoCoinState(economy, snapshot, 0);
    assert(state.balance === 3_600, "welcome gift");
    assert(state.furniture.every((entry) => entry.spares === 0), "placed furniture counts as owned, no spares");
    assert(state.mint.objectId === "obj-coin-mint", "the demo room has a Mint");
    passed += 1;
  }

  // Purchases: charged once, refunded on undo; a removed copy becomes a spare and places free.
  {
    const economy = createDemoCoinEconomy(snapshot.objects, 0);
    economy.trays.clear();
    const { purchase } = settle(economy, snapshot, place("n1", "prop_cafe"), false);
    assert(purchase.coins === 1_800 && balanceOf(economy) === 1_800, "cafe costs 1,800");
    refundDemoPurchase(economy, purchase);
    assert(balanceOf(economy) === 3_600 && (economy.owned.get("prop_cafe") ?? 0) === 1, "undo refunds in full");
    const withoutCafe = { ...snapshot, objects: snapshot.objects.filter((item) => item.assetId !== "prop_cafe") };
    const reuse = settle(economy, withoutCafe, place("n2", "prop_cafe"), false);
    assert(reuse.purchase.coins === 0, "a spare places free");
    passed += 1;
  }

  // Short of coins rejects, the tray auto-collects when it covers it, Creative is free, the Mint stays.
  {
    const economy = createDemoCoinEconomy(snapshot.objects, 0);
    economy.trays.clear();
    rejects(() => settle(economy, snapshot, place("n3", "prop_arcade"), false), "INSUFFICIENT_COINS", "arcade is too expensive");
    assert(balanceOf(economy) === 3_600, "a refused purchase spends nothing");
    economy.trays.set("seat-x", { pending: 7_300, minted: 7_300 });
    const bought = settle(economy, snapshot, place("n4", "prop_arcade"), false);
    assert(bought.purchase.coins === 10_800 && balanceOf(economy) === 100, "tray auto-collected to cover the arcade");
    const creative = settle(economy, snapshot, place("n5", "prop_portal_arch"), true);
    assert(creative.purchase.coins === 0 && objectIn(creative.snapshot, "n5")?.metadata.creative === true, "Creative places free and marks the copy");
    rejects(() => settle(economy, snapshot, { kind: "remove_object", objectId: "obj-coin-mint" }, false), "INVALID_INPUT", "the Mint cannot be removed");
    passed += 1;
  }

  // Settlement follows the resulting room: a refusal keeps the tray split; the Creative flag needs the same object.
  {
    const economy = createDemoCoinEconomy(snapshot.objects, 0);
    economy.trays.clear();
    economy.trays.set("seat-x", { pending: 100, minted: 100 });
    rejects(() => settle(economy, snapshot, place("n6", "prop_arcade"), false), "INSUFFICIENT_COINS", "tray does not cover it");
    assert(economy.trays.get("seat-x")?.pending === 100 && balanceOf(economy) === 3_600, "a refusal never collects the tray");
    const forged = settle(economy, snapshot, place("n7", "prop_cafe", { creative: true }), false);
    assert(forged.purchase.coins === 1_800 && objectIn(forged.snapshot, "n7")?.metadata.creative === undefined, "a client-sent Creative flag is dropped outside Creative Mode");
    const freeCopy = settle(economy, snapshot, place("n8", "prop_lantern"), true).snapshot;
    const moved = settle(economy, freeCopy, { kind: "move_object", objectId: "n8", gx: 1, gz: 0, rot: 1 }, false);
    assert(moved.purchase.coins === 0 && objectIn(moved.snapshot, "n8")?.metadata.creative === true, "a moved Creative copy stays Creative and free");
    passed += 1;
  }

  // Minting: every tick credits the rate in effect since the last one, so a rate change never undercredits.
  {
    const economy = createDemoCoinEconomy(snapshot.objects, 0);
    economy.trays.clear();
    const working = snapshot.runtimes.find((runtime) => runtime.activeOperation !== null && runtime.pendingApprovals.length === 0);
    assert(working, "the demo room has a working agent");
    const idle: CampusSnapshot = { ...snapshot, runtimes: snapshot.runtimes.map((runtime) => ({ ...runtime, activeOperation: null })) };
    const traysOf = () => [...economy.trays.values()].reduce((sum, tray) => sum + tray.pending, 0);
    accrueDemoMint(economy, snapshot, 0);
    for (let second = 1; second <= 3; second += 1) accrueDemoMint(economy, snapshot, second * 1_000);
    const afterWork = traysOf();
    assert(afterWork > 0, "3 s of work mints");
    accrueDemoMint(economy, idle, 3_500);
    assert(traysOf() > afterWork, "the half second before the agent stops still counts");
    const stopped = traysOf();
    accrueDemoMint(economy, idle, 4_500);
    assert(traysOf() === stopped, "nothing mints once every agent stopped");
    passed += 1;
  }

  // Layout import diff: decor by id, the Mint only moves, a missing piece goes.
  {
    const layout = {
      schemaVersion: 1,
      exportedAt: "2026-12-22T00:00:00Z",
      tiles: snapshot.tiles,
      decor: snapshot.objects.filter((item) => item.kind === "decor" && item.projectId === null && item.assetId !== "prop_plant"),
      walls: snapshot.walls ?? [],
    };
    const edits = layoutImportDiff(snapshot, { ...layout, decor: [...layout.decor.filter((item) => item.assetId !== "coin_mint"), object("n9", "prop_cafe")] });
    assert(!edits.some((edit) => edit.kind === "remove_object" && edit.objectId === "obj-coin-mint"), "a layout without the Mint keeps it");
    assert(edits.some((edit) => edit.kind === "place_object" && edit.object.id === "n9"), "new decor is placed");
    assert(edits.every((edit) => edit.kind === "remove_object" || edit.kind === "place_object"), "unchanged floor and walls emit nothing");
    passed += 1;
  }

  // The total shown before an import is the total its settlement charges, with Creative copies from before in the room.
  {
    const economy = createDemoCoinEconomy(snapshot.objects, 0);
    const lantern = settle(economy, snapshot, place("creative-lantern", "prop_lantern"), true).snapshot;
    const room = settle(economy, lantern, place("creative-cafe", "prop_cafe"), true).snapshot;
    const decor = room.objects.filter((item) => item.kind === "decor" && item.projectId === null);
    const imports: readonly [string, TownObject[], number][] = [
      ["a Creative copy that only turned stays free", decor.map((item) => (item.id === "creative-lantern" ? { ...item, rot: 1 } : item)), 0],
      ["another piece under a Creative copy's ID is paid", decor.map((item) => (item.id === "creative-lantern" ? { ...item, assetId: "prop_cafe" } : item)), 1_800],
      ["a second copy that claims to be Creative is paid", [...decor, object("claimed", "prop_lantern", { creative: true })], 900],
    ];
    for (const [message, wanted, coins] of imports) {
      const edits = layoutImportDiff(room, { schemaVersion: 1, exportedAt: "2026-12-26T00:00:00Z", tiles: room.tiles, decor: wanted, walls: room.walls ?? [] });
      const after = edits.reduce((view, edit) => projectBuildEdit(view, edit).snapshot, room);
      const shown = layoutPlanCost(edits, room, demoCoinState(economy, room, 0).furniture, false);
      const charged = settleDemoFurniture({ ...economy, owned: new Map(economy.owned) }, room, after, false, 0).purchase.coins;
      assert(shown === coins && charged === coins, `${message}: shown ${shown}, charged ${charged}`);
    }
    passed += 1;
  }

  // Collect, treats and undo.
  {
    const economy = createDemoCoinEconomy(snapshot.objects, 0);
    const result = collectDemoMint(economy, snapshot, 0);
    assert(result.collected === 380 && balanceOf(economy) === 3_980, "collect moves the tray to the total");
    const treat = giveDemoTreat(economy, snapshot, { seatId: "seat-gpt-dragon", treat: "mana_parfait", note: " nice " }, 0);
    assert(balanceOf(economy) === 2_780 && economy.purses.get("seat-gpt-dragon") === 1_720 && treat.note === "nice", "parfait moves 1,200");
    undoDemoTreat(economy, treat.treatId, 1_000);
    assert(balanceOf(economy) === 3_980 && economy.purses.get("seat-gpt-dragon") === 520, "undo puts it back");
    const late = giveDemoTreat(economy, snapshot, { seatId: "seat-gpt-dragon", treat: "headpat" }, 0);
    rejects(() => undoDemoTreat(economy, late.treatId, 61_000), "CONFLICT", "undo after 60 s");
    economy.balance = 100;
    rejects(() => giveDemoTreat(economy, snapshot, { seatId: "seat-gpt-dragon", treat: "honey_scone" }, 0), "INSUFFICIENT_COINS", "scone without coins");
    passed += 1;
  }

  // The seeded demo mints a known rate: Gemini's turn, Claude's running scout (its lead waits on a question), and
  // GPT's turn (its test runner waits on its own approval) are 1 coin/s each.
  {
    const rates = demoMintRates(snapshot);
    assert(rates.size === 3 && rates.get("seat-gemini") === 1 && rates.get("seat-claude") === 1 && rates.get("seat-gpt-dragon") === 1, "each working seat mints 1 coin per second");
    assert([...rates.values()].reduce((sum, value) => sum + value, 0) === 3, "the seeded demo mints 3 coins per second in all");
    passed += 1;
  }

  // A child awaiting approval holds only itself; the lead is held only by approvals without a child (as the daemon does).
  {
    const runtime = snapshot.runtimes.find((entry) => entry.seatId === "seat-gpt-dragon" && entry.pendingApprovals.some((approval) => approval.childId !== null));
    assert(runtime?.activeOperation, "the demo has a seat with a child approval");
    const childApproval = runtime.pendingApprovals.find((approval) => approval.childId !== null);
    assert(childApproval, "the child approval exists");
    const withRuntime = (next: typeof runtime): CampusSnapshot => ({ ...snapshot, runtimes: snapshot.runtimes.map((entry) => (entry.seatId === next.seatId ? next : entry)) });
    const runningChildren = runtime.subagents.filter((child) => child.lifecycleState === "running" && child.childId !== childApproval.childId).length;
    const rateOf = (next: typeof runtime): number => demoMintRates(withRuntime(next)).get(next.seatId) ?? 0;
    const perUnit = rateOf({ ...runtime, pendingApprovals: [], subagents: [] });
    assert(perUnit > 0, "an unblocked lead mints");
    assert(rateOf(runtime) === perUnit * (1 + runningChildren), "a child's own approval does not stop the lead or the other children");
    const leadApproval = { ...childApproval, childId: null };
    assert(rateOf({ ...runtime, pendingApprovals: [leadApproval] }) === perUnit * (runtime.subagents.filter((child) => child.lifecycleState === "running").length), "a lead approval holds only the lead");
    passed += 1;
  }

  // A confirmed maximum is binding: a dearer settlement is refused before anything is charged.
  {
    const economy = createDemoCoinEconomy(snapshot.objects, 0);
    economy.trays.clear();
    const dearer = projectBuildEdit(snapshot, place("n9", "prop_cafe")).snapshot;
    const cafesOwned = economy.owned.get("prop_cafe") ?? 0;
    rejects(() => settleDemoFurniture(economy, snapshot, dearer, false, 0, 1_799), "PRICE_CHANGED", "above the confirmed maximum");
    assert(balanceOf(economy) === 3_600 && (economy.owned.get("prop_cafe") ?? 0) === cafesOwned, "a repriced settlement charges and buys nothing");
    assert(settleDemoFurniture(economy, snapshot, dearer, false, 0, 1_800).purchase.coins === 1_800, "the confirmed total settles");
    passed += 1;
  }

  // The revision moves when whole coins accrue, so a delayed older snapshot can be told apart.
  {
    const economy = createDemoCoinEconomy(snapshot.objects, 0);
    accrueDemoMint(economy, snapshot, 0);
    const before = economy.revision;
    accrueDemoMint(economy, snapshot, 2_000);
    assert(economy.revision > before, "accrued whole coins bump the revision");
    passed += 1;
  }

  // Priced floor (`tile_accent`: 20) and non-default walls (`wall_brick`: 100, `wall_garden`: 150) follow per-copy & spare rules.
  {
    const plainRoom: CampusSnapshot = {
      ...snapshot,
      tiles: snapshot.tiles.map((tile) => ({ ...tile, tileKind: "tile_wood" })),
      walls: [],
    };
    const economy = createDemoCoinEconomy(plainRoom.objects, 0, plainRoom.tiles, plainRoom.walls);
    economy.trays.clear();
    const batchAccent: BuildEditRequest = {
      kind: "batch",
      label: "Accent",
      edits: [
        { kind: "set_tile", tile: { gx: 0, gz: 0, tileKind: "tile_accent", variant: null } },
        { kind: "set_tile", tile: { gx: 1, gz: 0, tileKind: "tile_accent", variant: null } },
      ],
    };
    const twoAccents = settle(economy, plainRoom, batchAccent, false);
    assert(twoAccents.purchase.coins === 40 && balanceOf(economy) === 3_560, "2 accent tiles cost 40");
    const removedOne = settle(economy, twoAccents.snapshot, { kind: "set_tile", tile: { gx: 1, gz: 0, tileKind: "tile_wood", variant: null } }, false);
    assert(removedOne.purchase.coins === 0 && demoCoinState(economy, removedOne.snapshot, 0).furniture.find((f) => f.assetId === "tile_accent")?.spares === 1, "painted-over accent tile becomes 1 spare");
    const reusedSpare = settle(economy, removedOne.snapshot, { kind: "set_tile", tile: { gx: 2, gz: 0, tileKind: "tile_accent", variant: null } }, false);
    assert(reusedSpare.purchase.coins === 0 && balanceOf(economy) === 3_560, "painting with a spare is free");

    const brick = settle(economy, reusedSpare.snapshot, { kind: "set_wall", wall: { side: "ne", slot: 0, style: "wall_brick" } }, false);
    assert(brick.purchase.coins === 100 && balanceOf(economy) === 3_460, "brick wall costs 100");
    const creativeGarden = settle(economy, brick.snapshot, { kind: "set_wall", wall: { side: "nw", slot: 0, style: "wall_garden" } }, true);
    assert(creativeGarden.purchase.coins === 0 && (economy.owned.get("wall_garden") ?? 0) === 0, "Creative wall is free and unowned");

    economy.balance = 100;
    rejects(
      () => settle(economy, creativeGarden.snapshot, { kind: "set_wall", wall: { side: "ne", slot: 1, style: "wall_garden" } }, false),
      "INSUFFICIENT_COINS",
      "garden wall (150) rejected with 100 left",
    );

    refundDemoPurchase(economy, brick.purchase);
    assert(balanceOf(economy) === 200 && (economy.owned.get("wall_brick") ?? 0) === 0, "undo refunds brick wall and lowers owned");
    passed += 1;
  }

  return { passed };
}
