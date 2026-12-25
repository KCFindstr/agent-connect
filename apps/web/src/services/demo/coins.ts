/**
 * Sandbox Guild coin economy (docs/design/guild-coin-economy.md), kept small: a 3,600 welcome total,
 * a Mint tray that fills while demo agents work, collect, treats with a 60 s undo, and furniture
 * settled from the room each build edit or import produces (spares first, Creative Mode free,
 * `INSUFFICIENT_COINS` when short, with nothing applied).
 */
import type {
  AgentCareer,
  CampusSnapshot,
  CoinState,
  CollectMintResult,
  GiveTreatRequest,
  MintShare,
  SeatId,
  TownObject,
  TownTile,
  TownWall,
  TreatKind,
  TreatRecord,
} from "@acr/shared-types";
import { COIN_ECONOMY, COIN_MINT_ASSET_ID, TREAT_KINDS, furniturePrice, treatPrice } from "@acr/shared-types";

import { DaemonClientError } from "../errors";
import { randomId } from "../requestId";
import { SEAT_CLAUDE, SEAT_GEMINI, SEAT_GPT } from "./constants";

interface SeatTray {
  /** Fractional coins waiting; whole coins show and collect. */
  pending: number;
  minted: number;
}

/** What a build edit bought, so its undo can refund it. */
export interface DemoPurchase {
  coins: number;
  assets: string[];
}

export interface DemoCoinEconomy {
  balance: number;
  trays: Map<SeatId, SeatTray>;
  owned: Map<string, number>;
  purses: Map<SeatId, number>;
  treats: TreatRecord[];
  arcadeBest: Map<SeatId, number>;
  purchases: Map<string, DemoPurchase>;
  lastAccrualMs: number;
  /** Minting rates in effect since `lastAccrualMs`, so a rate change credits the old rate up to it. */
  rates: Map<SeatId, number>;
  /** Bumps on every change, like the daemon's `CoinState.revision`. */
  revision: number;
}

function emptyTreatCounts(): Record<TreatKind, number> {
  return { headpat: 0, honey_scone: 0, mana_parfait: 0, mvp_trophy: 0 };
}

/** Placed copies that were paid for (Creative copies excluded), per priced asset. */
function placedPaid(objects: readonly TownObject[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const object of objects) {
    if (furniturePrice(object.assetId) <= 0 || object.metadata.creative === true) continue;
    counts.set(object.assetId, (counts.get(object.assetId) ?? 0) + 1);
  }
  return counts;
}

/** Counts of placed priced floor tiles and wall segments, keyed by style ID. */
function placedSurfaces(tiles: readonly TownTile[], walls: readonly TownWall[] = []): Map<string, number> {
  const counts = new Map<string, number>();
  for (const tile of tiles) {
    if (furniturePrice(tile.tileKind) > 0) counts.set(tile.tileKind, (counts.get(tile.tileKind) ?? 0) + 1);
  }
  for (const wall of walls) {
    if (furniturePrice(wall.style) > 0) counts.set(wall.style, (counts.get(wall.style) ?? 0) + 1);
  }
  return counts;
}

/** Seeds the welcome gift, a little history, and ownership of everything already placed (it stays free). */
export function createDemoCoinEconomy(
  objects: readonly TownObject[],
  nowMs = Date.now(),
  tiles: readonly TownTile[] = [],
  walls: readonly TownWall[] = [],
): DemoCoinEconomy {
  const at = (agoMs: number): string => new Date(nowMs - agoMs).toISOString();
  const seedTreat = (id: string, seatId: SeatId, treat: TreatKind, agoMs: number): TreatRecord => ({
    treatId: id, seatId, treat, coins: treatPrice(treat), note: null, createdAt: at(agoMs), undoUntilMs: null,
  });
  const owned = placedPaid(objects);
  for (const [styleId, count] of placedSurfaces(tiles, walls)) {
    owned.set(styleId, (owned.get(styleId) ?? 0) + count);
  }
  return {
    balance: COIN_ECONOMY.welcomeGift,
    trays: new Map([
      [SEAT_GEMINI, { pending: 180, minted: 5_420 }],
      [SEAT_CLAUDE, { pending: 140, minted: 7_310 }],
      [SEAT_GPT, { pending: 60, minted: 3_980 }],
    ]),
    owned,
    purses: new Map([[SEAT_GEMINI, 1_450], [SEAT_CLAUDE, 3_850], [SEAT_GPT, 520]]),
    treats: [
      seedTreat("treat-seed-4", SEAT_GPT, "headpat", 2 * 60_000),
      seedTreat("treat-seed-3", SEAT_GEMINI, "mana_parfait", 35 * 60_000),
      seedTreat("treat-seed-2", SEAT_CLAUDE, "mvp_trophy", 5 * 3_600_000),
      seedTreat("treat-seed-1", SEAT_GPT, "honey_scone", 26 * 3_600_000),
    ],
    arcadeBest: new Map([[SEAT_CLAUDE, 6_800], [SEAT_GEMINI, 4_200]]),
    purchases: new Map(),
    lastAccrualMs: nowMs,
    rates: new Map(),
    revision: 1,
  };
}

/**
 * Coins per second per seat: 1 for a running turn not blocked on an approval, plus 1 per running subagent
 * not blocked on its own approval. The lead is held only by approvals without a `childId`.
 */
export function demoMintRates(snapshot: CampusSnapshot): Map<SeatId, number> {
  const rates = new Map<SeatId, number>();
  for (const runtime of snapshot.runtimes) {
    if (runtime.activeOperation === null) continue;
    const blockedChildren = new Set(runtime.pendingApprovals.map((approval) => approval.childId).filter((id) => id !== null));
    const leadBlocked = runtime.pendingApprovals.some((approval) => approval.childId === null);
    const running = runtime.subagents.filter((child) => child.lifecycleState === "running" && !blockedChildren.has(child.childId)).length;
    const units = (leadBlocked ? 0 : 1) + running;
    if (units > 0) rates.set(runtime.seatId, COIN_ECONOMY.mintCoinsPerSecond * units);
  }
  return rates;
}

/**
 * Adds what the tray earned since the last accrual at the rates in effect then (a gap over 5 s credits
 * 1 s), then takes up `snapshot`'s rates. Runs on every 1 s tick and whenever the room's work changes.
 */
export function accrueDemoMint(economy: DemoCoinEconomy, snapshot: CampusSnapshot, nowMs = Date.now()): void {
  const elapsedS = Math.max(0, (nowMs - economy.lastAccrualMs) / 1000);
  economy.lastAccrualMs = nowMs;
  const creditS = elapsedS > 5 ? 1 : elapsedS;
  if (creditS > 0) {
    const wholeBefore = trayTotal(economy);
    for (const [seatId, rate] of economy.rates) {
      const tray = economy.trays.get(seatId) ?? { pending: 0, minted: 0 };
      tray.pending += rate * creditS;
      tray.minted += rate * creditS;
      economy.trays.set(seatId, tray);
    }
    if (trayTotal(economy) !== wholeBefore) economy.revision += 1;
  }
  economy.rates = demoMintRates(snapshot);
}

function trayShares(economy: DemoCoinEconomy): MintShare[] {
  return [...economy.trays.entries()]
    .map(([seatId, tray]) => ({ seatId, coins: Math.floor(tray.pending) }))
    .filter((share) => share.coins > 0)
    .sort((a, b) => b.coins - a.coins);
}

function trayTotal(economy: DemoCoinEconomy): number {
  return trayShares(economy).reduce((sum, share) => sum + share.coins, 0);
}

export function demoCoinState(economy: DemoCoinEconomy, snapshot: CampusSnapshot, nowMs = Date.now()): CoinState {
  accrueDemoMint(economy, snapshot, nowMs);
  const rates = demoMintRates(snapshot);
  const paid = placedPaid(snapshot.objects);
  for (const [styleId, count] of placedSurfaces(snapshot.tiles, snapshot.walls)) {
    paid.set(styleId, (paid.get(styleId) ?? 0) + count);
  }
  const careers: AgentCareer[] = snapshot.seats.map((seat) => {
    const treats = emptyTreatCounts();
    let lastTreatAt: string | null = null;
    for (const record of economy.treats) {
      if (record.seatId !== seat.seatId) continue;
      treats[record.treat] += 1;
      if (lastTreatAt === null || record.createdAt > lastTreatAt) lastTreatAt = record.createdAt;
    }
    return {
      seatId: seat.seatId,
      treats,
      coinsMinted: Math.floor(economy.trays.get(seat.seatId)?.minted ?? 0),
      arcadeBest: economy.arcadeBest.get(seat.seatId) ?? null,
      lastTreatAt,
    };
  });
  economy.revision += 1;
  return {
    revision: economy.revision,
    balance: economy.balance,
    mint: {
      pending: trayTotal(economy),
      ratePerSec: [...rates.values()].reduce((sum, rate) => sum + rate, 0),
      mintingAgents: rates.size,
      asOfMs: nowMs,
      shares: trayShares(economy),
      rates: [...rates.entries()]
        .map(([seatId, perSec]) => ({ seatId, perSec }))
        .sort((a, b) => b.perSec - a.perSec || a.seatId.localeCompare(b.seatId)),
      objectId: snapshot.objects.find((object) => object.assetId === COIN_MINT_ASSET_ID)?.id ?? null,
      level: 1,
    },
    furniture: Object.keys(COIN_ECONOMY.furniturePrices).map((assetId) => {
      const owned = economy.owned.get(assetId) ?? 0;
      const placed = paid.get(assetId) ?? 0;
      return { assetId, owned, placedPaid: placed, spares: Math.max(0, owned - placed) };
    }),
    purses: [...economy.purses.entries()].map(([seatId, coins]) => ({ seatId, coins, lastPocketAt: null })),
    careers,
    arcadeBoards: [],
    outings: [],
  };
}

export function collectDemoMint(economy: DemoCoinEconomy, snapshot: CampusSnapshot, nowMs = Date.now()): CollectMintResult {
  accrueDemoMint(economy, snapshot, nowMs);
  const shares = trayShares(economy);
  const collected = shares.reduce((sum, share) => sum + share.coins, 0);
  for (const share of shares) {
    const tray = economy.trays.get(share.seatId);
    if (tray) tray.pending -= share.coins;
  }
  economy.balance += collected;
  return { collected, shares, state: demoCoinState(economy, snapshot, nowMs) };
}

/** Spends from the total. A furniture purchase auto-collects the tray first when it covers the shortfall. */
function spend(economy: DemoCoinEconomy, snapshot: CampusSnapshot, coins: number, nowMs: number, autoCollect: boolean): void {
  if (coins <= 0) return;
  if (autoCollect && economy.balance < coins && economy.balance + trayTotal(economy) >= coins) collectDemoMint(economy, snapshot, nowMs);
  if (economy.balance < coins) {
    throw new DaemonClientError("INSUFFICIENT_COINS", `Needs ${coins - economy.balance} more coins`);
  }
  economy.balance -= coins;
}

export function giveDemoTreat(economy: DemoCoinEconomy, snapshot: CampusSnapshot, request: GiveTreatRequest, nowMs = Date.now()): TreatRecord {
  if (!TREAT_KINDS.includes(request.treat)) throw new DaemonClientError("INVALID_INPUT", "Unknown treat");
  const coins = treatPrice(request.treat);
  spend(economy, snapshot, coins, nowMs, false);
  economy.purses.set(request.seatId, (economy.purses.get(request.seatId) ?? 0) + coins);
  const record: TreatRecord = {
    treatId: randomId("treat"),
    seatId: request.seatId,
    treat: request.treat,
    coins,
    note: request.note?.trim() || null,
    createdAt: new Date(nowMs).toISOString(),
    undoUntilMs: nowMs + COIN_ECONOMY.treatUndoSecs * 1000,
  };
  economy.treats = [record, ...economy.treats];
  return record;
}

export function undoDemoTreat(economy: DemoCoinEconomy, treatId: string, nowMs = Date.now()): void {
  const record = economy.treats.find((candidate) => candidate.treatId === treatId);
  const purse = record ? (economy.purses.get(record.seatId) ?? 0) : 0;
  if (!record || record.undoUntilMs === null || record.undoUntilMs < nowMs || purse < record.coins) {
    throw new DaemonClientError("CONFLICT", "This treat can no longer be undone");
  }
  economy.purses.set(record.seatId, purse - record.coins);
  economy.balance += record.coins;
  economy.treats = economy.treats.filter((candidate) => candidate !== record);
}

/**
 * Settles furniture from the room a build edit produced, as the daemon does: a priced copy keeps its
 * Creative flag only while the same object keeps the same asset; a new copy is Creative in Creative Mode.
 * Placed paid copies beyond `owned` are bought as one total (spares are simply owned copies not placed),
 * auto-collecting the tray when that covers it. Nothing changes when it throws: the caller keeps the
 * room it had, and the tray keeps its split. A settlement above `maxCoins` (the total the user confirmed)
 * is refused with `PRICE_CHANGED` before anything is charged.
 */
export function settleDemoFurniture(
  economy: DemoCoinEconomy,
  before: CampusSnapshot,
  after: CampusSnapshot,
  creative: boolean,
  nowMs = Date.now(),
  maxCoins?: number,
): { snapshot: CampusSnapshot; purchase: DemoPurchase } {
  const afterIds = new Set(after.objects.map((object) => object.id));
  if (before.objects.some((object) => object.assetId === COIN_MINT_ASSET_ID && !afterIds.has(object.id))) {
    throw new DaemonClientError("INVALID_INPUT", "The Coin Mint can be moved but not removed");
  }
  const prior = new Map(before.objects.map((object) => [object.id, object]));
  const objects = after.objects.map((object): TownObject => {
    if (furniturePrice(object.assetId) <= 0) return object;
    const was = prior.get(object.id);
    const flagged = was && was.assetId === object.assetId ? was.metadata.creative === true : creative;
    if ((object.metadata.creative === true) === flagged) return object;
    const { creative: _dropped, ...rest } = object.metadata;
    return { ...object, metadata: flagged ? { ...rest, creative: true } : rest };
  });
  const bought: string[] = [];
  let coins = 0;
  for (const [assetId, placed] of placedPaid(objects)) {
    for (let copy = economy.owned.get(assetId) ?? 0; copy < placed; copy += 1) {
      bought.push(assetId);
      coins += furniturePrice(assetId);
    }
  }
  if (!creative) {
    const surfacesBefore = placedSurfaces(before.tiles, before.walls);
    for (const [styleId, afterCount] of placedSurfaces(after.tiles, after.walls)) {
      const beforeCount = surfacesBefore.get(styleId) ?? 0;
      const added = afterCount - beforeCount;
      if (added <= 0) continue;
      const spares = Math.max(0, (economy.owned.get(styleId) ?? 0) - beforeCount);
      const copies = added - spares;
      for (let i = 0; i < copies; i += 1) {
        bought.push(styleId);
        coins += furniturePrice(styleId);
      }
    }
  }
  if (maxCoins !== undefined && coins > maxCoins) {
    throw new DaemonClientError("PRICE_CHANGED", `The settlement is ${coins} coins, above the confirmed ${maxCoins}`);
  }
  const snapshot = { ...after, objects };
  spend(economy, snapshot, coins, nowMs, true);
  for (const assetId of bought) economy.owned.set(assetId, (economy.owned.get(assetId) ?? 0) + 1);
  return { snapshot, purchase: { coins, assets: bought } };
}

/** Undoing a purchase refunds it in full and lowers ownership again. */
export function refundDemoPurchase(economy: DemoCoinEconomy, purchase: DemoPurchase): void {
  economy.balance += purchase.coins;
  for (const assetId of purchase.assets) economy.owned.set(assetId, Math.max(0, (economy.owned.get(assetId) ?? 0) - 1));
}
