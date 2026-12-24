/**
 * Guild coin economy state (docs/design/guild-coin-economy.md).
 * The daemon owns every number; this store mirrors its `CoinState` snapshot, extrapolates the
 * Mint tray between snapshots, and keeps short-lived UI moments (a collect, a treat) for animations.
 */
import type {
  AgentOuting,
  ArcadeBoard,
  CoinState,
  CollectMintResult,
  FurnitureOwnership,
  GiveTreatRequest,
  MintShare,
  MintState,
  ObjectId,
  SeatId,
  TreatRecord,
} from "@acr/shared-types";
import { COIN_ECONOMY, furniturePrice, treatPrice } from "@acr/shared-types";
import { create } from "zustand";

import type { GuildGet, ScopeOrigin } from "./guild/support";
import { captureScopeOrigin, getClient, isScopeOriginActive } from "./guild/support";

/** The tray stops filling on screen this long after the last snapshot, until the next one arrives. */
export const MINT_EXTRAPOLATION_LIMIT_S = 90;

/** The guild store's scope, bound once by the connection actions so late replies from an old scope drop. */
let scopeGet: GuildGet | null = null;

export function bindCoinScope(get: GuildGet): void {
  scopeGet = get;
}

/** The scope a coin request starts in, and whether it is still the active one when the reply lands. */
function captureCoinOrigin(): { origin: ScopeOrigin | null; active: () => boolean } {
  const get = scopeGet;
  if (!get) return { origin: null, active: () => true };
  const origin = captureScopeOrigin(get);
  return { origin, active: () => isScopeOriginActive(get, origin) };
}

/** A collect the campus animates (coins fly to the total, then a short note). */
export interface CoinCollectMoment {
  collected: number;
  shares: MintShare[];
  at: number;
}

/** A treat the campus animates on the agent. */
export interface TreatMoment {
  treat: TreatRecord;
  at: number;
}

interface CoinStoreState {
  state: CoinState | null;
  /** Daemon epoch `state` came from (null when unknown). Revisions only compare within one epoch. */
  epoch: number | null;
  /** Daemon clock minus local clock (ms), from the last snapshot. */
  clockSkewMs: number;
  lastCollect: CoinCollectMoment | null;
  lastTreat: TreatMoment | null;
  /**
   * Takes a daemon snapshot. Within one epoch an older or equal revision (a late or duplicate snapshot)
   * never replaces the one held, since the daemon bumps the revision on every change; a new epoch always replaces. `epoch` defaults to the one held.
   */
  applyState: (state: CoinState, epoch?: number | null) => void;
  /** `coins_invalidated`: refetch the snapshot when `revision` is newer than the one held. */
  invalidate: (epoch: number, revision: number) => void;
  /** Recent outings the daemon cancelled (work started), newest last; a finished one is never listed. */
  cancelledOutingIds: readonly string[];
  applyOuting: (outing: AgentOuting) => void;
  noteTreat: (treat: TreatRecord) => void;
  refresh: () => Promise<void>;
  /** Collects the tray. Returns null when there was nothing to collect. */
  collect: () => Promise<CollectMintResult | null>;
  /** Shows the coins moving at once; a refusal puts them back and rethrows. */
  giveTreat: (request: GiveTreatRequest) => Promise<TreatRecord>;
  undoTreat: (treatId: string) => Promise<void>;
  listTreats: (seatId: SeatId, limit?: number) => Promise<TreatRecord[]>;
  reset: () => void;
}

const EMPTY_MOMENTS = { lastCollect: null, lastTreat: null, cancelledOutingIds: [] } as const;
const CANCELLED_OUTINGS_KEPT = 16;

/** One refetch at a time; an invalidation during it asks for one more. */
let refreshing: Promise<void> | null = null;
let refreshAgain = false;

export const useCoinStore = create<CoinStoreState>()((set, get) => ({
  state: null,
  epoch: null,
  clockSkewMs: 0,
  ...EMPTY_MOMENTS,

  applyState: (state, epoch) =>
    set((prev) => {
      const nextEpoch = epoch === undefined ? prev.epoch : epoch;
      if (prev.state && nextEpoch === prev.epoch && state.revision <= prev.state.revision) return prev;
      return { state, epoch: nextEpoch, clockSkewMs: state.mint.asOfMs - Date.now() };
    }),

  invalidate: (epoch, revision) => {
    const { state, epoch: held } = get();
    if (state && held === epoch && revision <= state.revision) return;
    void get().refresh().catch(() => undefined);
  },

  applyOuting: (outing) =>
    set((prev) => {
      if (!prev.state) return prev;
      const others = prev.state.outings.filter((entry) => entry.outingId !== outing.outingId);
      const outings = outing.phase === "started" ? [...others, outing] : others;
      const cancelledOutingIds =
        outing.phase === "cancelled"
          ? [...prev.cancelledOutingIds, outing.outingId].slice(-CANCELLED_OUTINGS_KEPT)
          : prev.cancelledOutingIds;
      return { state: { ...prev.state, outings }, cancelledOutingIds };
    }),

  // The giver's own call and the `treat_given` event both report a treat: animate it once.
  noteTreat: (treat) =>
    set((prev) => (prev.lastTreat?.treat.treatId === treat.treatId ? prev : { lastTreat: { treat, at: Date.now() } })),

  refresh: async () => {
    if (refreshing) {
      refreshAgain = true;
      return refreshing;
    }
    const run = async (): Promise<void> => {
      do {
        refreshAgain = false;
        const { origin, active } = captureCoinOrigin();
        const state = await (origin?.client ?? getClient()).getCoinState();
        if (active()) get().applyState(state, origin ? origin.epoch : undefined);
      } while (refreshAgain);
    };
    refreshing = run().finally(() => {
      refreshing = null;
      refreshAgain = false;
    });
    return refreshing;
  },

  collect: async () => {
    const { origin, active } = captureCoinOrigin();
    const result = await (origin?.client ?? getClient()).collectMint();
    if (!active()) return null;
    get().applyState(result.state, origin ? origin.epoch : undefined);
    if (result.collected <= 0) return null;
    set({ lastCollect: { collected: result.collected, shares: result.shares, at: Date.now() } });
    return result;
  },

  giveTreat: async (request) => {
    const { origin, active } = captureCoinOrigin();
    const before = get().state;
    const shown = before ? moveToPurse(before, request.seatId, treatPrice(request.treat)) : null;
    if (shown) set({ state: shown });
    try {
      const treat = await (origin?.client ?? getClient()).giveTreat(request);
      if (active()) get().noteTreat(treat);
      return treat;
    } catch (error) {
      // Only take it back while nothing newer from the daemon has replaced the shown state.
      if (shown && active() && get().state === shown) set({ state: before });
      throw error;
    }
  },

  undoTreat: async (treatId) => {
    const { origin, active } = captureCoinOrigin();
    const state = await (origin?.client ?? getClient()).undoTreat({ treatId });
    if (active()) get().applyState(state, origin ? origin.epoch : undefined);
  },

  listTreats: (seatId, limit) => getClient().listTreats(seatId, limit),

  reset: () => set({ state: null, epoch: null, clockSkewMs: 0, ...EMPTY_MOMENTS }),
}));

/** `state` with `coins` moved from the total to one agent's purse (what a treat does). */
export function moveToPurse(state: CoinState, seatId: SeatId, coins: number): CoinState {
  if (coins <= 0) return state;
  const has = state.purses.some((purse) => purse.seatId === seatId);
  const purses = has
    ? state.purses.map((purse) => (purse.seatId === seatId ? { ...purse, coins: purse.coins + coins } : purse))
    : [...state.purses, { seatId, coins, lastPocketAt: null }];
  return { ...state, balance: Math.max(0, state.balance - coins), purses };
}

/**
 * Whole milliseconds the tray has grown since the snapshot, at most `MINT_EXTRAPOLATION_LIMIT_S`
 * (a stale snapshot stops growing instead of promising coins).
 */
export function mintElapsedMs(mint: MintState, nowMs: number, clockSkewMs = 0): number {
  return Math.min(MINT_EXTRAPOLATION_LIMIT_S * 1000, Math.max(0, Math.round(nowMs + clockSkewMs - mint.asOfMs)));
}

/**
 * Whole coins in the tray at local time `nowMs`, extrapolated from the last snapshot. Integer
 * milli-coins (rate times whole ms) before the one division, so per-seat shares add up exactly.
 */
export function mintPendingAt(mint: MintState, nowMs: number, clockSkewMs = 0): number {
  return mint.pending + Math.floor((mint.ratePerSec * mintElapsedMs(mint, nowMs, clockSkewMs)) / 1000);
}

/** Tray fill stage for the Mint sprite: 0 empty, 1 a few, 2 a heap, 3 a sparkling heap. */
export function mintTrayStage(pending: number): 0 | 1 | 2 | 3 {
  if (pending <= 0) return 0;
  if (pending < COIN_ECONOMY.bubbleThreshold) return 1;
  if (pending < 3600) return 2;
  return 3;
}

export function mintShowsBubble(pending: number): boolean {
  return pending >= COIN_ECONOMY.bubbleThreshold;
}

export function useCoinBalance(): number {
  return useCoinStore((store) => store.state?.balance ?? 0);
}

export function useMintState(): MintState | null {
  return useCoinStore((store) => store.state?.mint ?? null);
}

export function useOutings(): readonly AgentOuting[] {
  return useCoinStore((store) => store.state?.outings ?? EMPTY_OUTINGS);
}

export function useArcadeBoard(objectId: ObjectId): ArcadeBoard | null {
  return useCoinStore((store) => store.state?.arcadeBoards.find((board) => board.objectId === objectId) ?? null);
}

export function usePurseCoins(seatId: SeatId): number {
  return useCoinStore((store) => store.state?.purses.find((purse) => purse.seatId === seatId)?.coins ?? 0);
}

const EMPTY_OUTINGS: readonly AgentOuting[] = [];

/** Spares available for `assetId` (0 when none or unpriced). */
export function sparesFor(furniture: readonly FurnitureOwnership[], assetId: string): number {
  return furniture.find((entry) => entry.assetId === assetId)?.spares ?? 0;
}

/**
 * Coins a set of placements would cost: owned spares first, then full price per copy.
 * `creative` makes everything free. Used for the build dock and preset totals.
 */
export function placementCost(
  assetIds: readonly string[],
  furniture: readonly FurnitureOwnership[],
  creative: boolean,
): number {
  if (creative) return 0;
  const spares = new Map<string, number>();
  let total = 0;
  for (const assetId of assetIds) {
    const price = furniturePrice(assetId);
    if (price <= 0) continue;
    const left = spares.has(assetId) ? spares.get(assetId) ?? 0 : sparesFor(furniture, assetId);
    if (left > 0) spares.set(assetId, left - 1);
    else {
      spares.set(assetId, 0);
      total += price;
    }
  }
  return total;
}
