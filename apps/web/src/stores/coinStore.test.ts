import type { CoinState, FurnitureOwnership, MintState, SeatInstance, TownObject } from "@acr/shared-types";

import { catalogPrice } from "../features/build-mode/buildPricing";
import { layoutPlanCost } from "../features/build-mode/roomPresets";
import { careerRows } from "../features/stats/careerRows";
import { treatShortfall } from "../ui/lib/treatMeta";
import { MINT_EXTRAPOLATION_LIMIT_S, mintPendingAt, mintShowsBubble, mintTrayStage, moveToPurse, placementCost, useCoinStore } from "./coinStore";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const mint = (pending: number, ratePerSec: number, asOfMs: number): MintState => ({
  pending, ratePerSec, mintingAgents: 1, asOfMs, shares: [], objectId: "obj-mint", level: 1,
});

const owned = (assetId: string, spares: number): FurnitureOwnership => ({ assetId, owned: spares + 1, placedPaid: 1, spares });

export function runCoinStoreTests(): { passed: number } {
  let passed = 0;

  // Mint tray: extrapolation, stages, bubble threshold.
  {
    assert(mintPendingAt(mint(10, 3, 1_000), 3_500) === 17, "2.5 s at 3/s adds 7 whole coins");
    assert(mintPendingAt(mint(10, 3, 5_000), 1_000) === 10, "a snapshot from the future never goes negative");
    assert(mintPendingAt(mint(0, 1, 1_000), 1_000, 4_000) === 4, "clock skew shifts the local clock");
    assert(mintTrayStage(0) === 0 && mintTrayStage(1) === 1 && mintTrayStage(299) === 1, "a few under 300");
    assert(mintTrayStage(300) === 2 && mintTrayStage(3_599) === 2 && mintTrayStage(3_600) === 3, "heap, then sparkling heap");
    assert(!mintShowsBubble(299) && mintShowsBubble(300), "bubble from 300");
    assert(mintPendingAt(mint(10, 2, 0), 3_600_000) === 10 + 2 * MINT_EXTRAPOLATION_LIMIT_S, "a stale snapshot stops filling the tray");
    passed += 1;
  }

  // Snapshot order: an older revision never replaces a newer one in the same epoch; a new epoch always does.
  {
    const store = useCoinStore.getState();
    const snap = (revision: number, balance: number): CoinState => ({
      revision, balance, mint: mint(0, 0, 0), furniture: [], purses: [], careers: [], arcadeBoards: [], outings: [],
    });
    store.applyState(snap(5, 500), 7);
    useCoinStore.getState().applyState(snap(4, 400), 7);
    assert(useCoinStore.getState().state?.balance === 500, "a late, older snapshot is ignored");
    const delayed = { ...snap(4, 400), mint: mint(30, 1, 0) };
    useCoinStore.getState().applyState(delayed, 7);
    assert(useCoinStore.getState().state?.mint.pending === 0, "a delayed older snapshot with a different tray does not overwrite");
    useCoinStore.getState().applyState(snap(5, 450), 7);
    assert(useCoinStore.getState().state?.balance === 500, "the same revision is a duplicate");
    useCoinStore.getState().applyState(snap(6, 450), 7);
    assert(useCoinStore.getState().state?.balance === 450, "a newer revision applies");
    useCoinStore.getState().applyState(snap(1, 100), 8);
    assert(useCoinStore.getState().state?.balance === 100 && useCoinStore.getState().epoch === 8, "a new daemon epoch replaces");
    useCoinStore.getState().invalidate(8, 1);
    useCoinStore.getState().reset();
    assert(useCoinStore.getState().state === null && useCoinStore.getState().epoch === null, "reset forgets the epoch");
    passed += 1;
  }

  // Placement cost: spares first, then full price; Creative is free; unpriced is free.
  {
    assert(placementCost(["prop_cafe", "prop_cafe", "prop_plant"], [owned("prop_cafe", 1)], false) === 1_800, "one spare, one bought");
    assert(placementCost(["tile_accent", "tile_accent", "wall_brick", "wall_garden"], [owned("tile_accent", 1)], false) === 20 + 100 + 150, "surfaces use spares then pay per piece");
    assert(placementCost(["prop_cafe", "tile_accent"], [], true) === 0, "Creative Mode is free");
    assert(placementCost(["coding_desk", "prop_plant", "tile_wood", "tile_stone", "wall_window", "wall_wood"], [], false) === 0, "default stations, floors and walls are free");
    passed += 1;
  }

  // Catalog tiles: price, spares, free, shortfall against total + tray.
  {
    const cafe = catalogPrice("prop_cafe", [], false, 1_000);
    assert(cafe.kind === "price" && cafe.coins === 1_800 && cafe.short === 800, "short by 800");
    const covered = catalogPrice("prop_cafe", [], false, 1_800);
    assert(covered.kind === "price" && covered.short === 0, "total plus tray covers it");
    const spare = catalogPrice("prop_cafe", [owned("prop_cafe", 2)], false, 0);
    assert(spare.kind === "spares" && spare.count === 2, "spares show instead of the price");
    assert(catalogPrice("prop_arcade", [], true, 0).kind === "free", "Creative shows free");
    assert(catalogPrice("prop_plant", [], false, 0).kind === "free", "unpriced shows free");

    const accent = catalogPrice("tile_accent", [], false, 10);
    assert(accent.kind === "price" && accent.coins === 20 && accent.short === 10, "accent floor costs 20");
    const brick = catalogPrice("wall_brick", [], false, 100);
    assert(brick.kind === "price" && brick.coins === 100 && brick.short === 0, "brick wall costs 100");
    const garden = catalogPrice("wall_garden", [], false, 120);
    assert(garden.kind === "price" && garden.coins === 150 && garden.short === 30, "garden wall costs 150");
    const accentSpare = catalogPrice("tile_accent", [owned("tile_accent", 3)], false, 0);
    assert(accentSpare.kind === "spares" && accentSpare.count === 3, "surface spares show just like furniture");
    assert(catalogPrice("wall_garden", [], true, 0).kind === "free", "Creative surface shows free");
    assert(catalogPrice("tile_stone", [], false, 0).kind === "free" && catalogPrice("wall_window", [], false, 0).kind === "free", "default floors and walls stay free");
    passed += 1;
  }

  // Preset totals: removed copies become spares inside the same batch, and surfaces count net additions.
  {
    const cafe: TownObject = { id: "o1", kind: "decor", assetId: "prop_cafe", gx: 0, gz: 0, rot: 0, projectId: null, metadata: {} };
    const room = {
      objects: [cafe],
      tiles: [
        { gx: 0, gz: 0, tileKind: "tile_wood", variant: null },
        { gx: 1, gz: 0, tileKind: "tile_wood", variant: null },
        { gx: 2, gz: 0, tileKind: "tile_accent", variant: null },
      ],
      walls: [{ side: "ne" as const, slot: 0, style: "wall_brick" }],
    };
    const place = (id: string, assetId: string) => ({ kind: "place_object" as const, object: { ...cafe, id, assetId } });
    const edits = [
      { kind: "remove_object" as const, objectId: "o1" },
      place("n1", "prop_cafe"),
      place("n2", "prop_cafe"),
      place("n3", "prop_sofa"),
      // Move 1 accent tile (2,0 -> 0,0) and add 1 net new accent tile (1,0).
      { kind: "set_tile" as const, tile: { gx: 2, gz: 0, tileKind: "tile_wood", variant: null } },
      { kind: "set_tile" as const, tile: { gx: 0, gz: 0, tileKind: "tile_accent", variant: null } },
      { kind: "set_tile" as const, tile: { gx: 1, gz: 0, tileKind: "tile_accent", variant: null } },
      // Keep ne:0 brick and add 1 net new brick at nw:1.
      { kind: "set_wall" as const, wall: { side: "nw" as const, slot: 1, style: "wall_brick" } },
    ];
    assert(
      layoutPlanCost(edits, room, [], false) === 1_800 + 3_600 + 20 + 100,
      "moved cafe and moved accent tile are free; net new copies are charged per piece",
    );
    assert(
      layoutPlanCost(edits, room, [owned("tile_accent", 1)], false) === 1_800 + 3_600 + 100,
      "surface spare covers the net new accent tile",
    );
    assert(layoutPlanCost(edits, room, [], true) === 0, "Creative presets are free");
    passed += 1;
  }

  // Treat tiles: headpat always works; others show the shortfall.
  {
    assert(treatShortfall("headpat", 0) === 0, "headpat is never short");
    assert(treatShortfall("honey_scone", 100) === 200, "scone short by 200");
    assert(treatShortfall("mvp_trophy", 3_600) === 0, "exactly enough");
    passed += 1;
  }

  // Optimistic treat and dedupe of the treat moment.
  {
    const state: CoinState = {
      revision: 1, balance: 1_000, mint: mint(0, 0, 0), furniture: [], purses: [{ seatId: "s1", coins: 5, lastPocketAt: null }],
      careers: [], arcadeBoards: [], outings: [],
    };
    const moved = moveToPurse(state, "s1", 300);
    assert(moved.balance === 700 && moved.purses[0]?.coins === 305, "coins move from the total to the purse");
    assert(moveToPurse(state, "s2", 300).purses.some((purse) => purse.seatId === "s2" && purse.coins === 300), "a new purse appears");
    const record = { treatId: "t1", seatId: "s1", treat: "headpat" as const, coins: 0, note: null, createdAt: "2026-12-01T00:00:00Z", undoUntilMs: null };
    useCoinStore.getState().noteTreat(record);
    const first = useCoinStore.getState().lastTreat;
    useCoinStore.getState().noteTreat(record);
    assert(useCoinStore.getState().lastTreat === first, "the same treat animates once");
    useCoinStore.getState().reset();
    passed += 1;
  }

  // Careers: MVP trophies first, then coins minted.
  {
    const seat = (seatId: string, displayName: string) => ({ seatId, displayName }) as SeatInstance;
    const treats = (mvp: number) => ({ headpat: 0, honey_scone: 0, mana_parfait: 0, mvp_trophy: mvp });
    const coins = {
      revision: 1, balance: 0, mint: mint(0, 0, 0), furniture: [], arcadeBoards: [], outings: [],
      purses: [{ seatId: "d", coins: 50, lastPocketAt: null }],
      careers: [
        { seatId: "a", treats: treats(0), coinsMinted: 9_000, arcadeBest: null, lastTreatAt: null },
        { seatId: "b", treats: treats(1), coinsMinted: 10, arcadeBest: 4_000, lastTreatAt: null },
        { seatId: "c", treats: treats(0), coinsMinted: 20, arcadeBest: null, lastTreatAt: null },
      ],
    } satisfies CoinState;
    const rows = careerRows([seat("a", "A"), seat("b", "B"), seat("c", "C"), seat("d", "D"), seat("e", "E")], coins);
    assert(rows.map((row) => row.seat.seatId).join() === "b,a,c,d", `ranked by trophies then minted (got ${rows.map((row) => row.seat.seatId).join()})`);
    assert(rows[3]?.purse === 50, "an agent with only a purse still shows");
    passed += 1;
  }

  return { passed };
}
