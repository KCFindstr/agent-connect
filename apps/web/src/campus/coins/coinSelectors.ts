/**
 * Campus-side coin selectors on top of `stores/coinStore.ts`: the Mint tray as it fills (ticking once
 * a second, shared by every subscriber) and seat names for the collect note.
 */
import type { MintShare } from "@acr/shared-types";
import { useSyncExternalStore } from "react";

import { mintPendingAt, useCoinStore } from "../../stores/coinStore";

const tickListeners = new Set<() => void>();
let tickTimer: ReturnType<typeof setInterval> | null = null;
let tickNow = Date.now();

function subscribeSecond(listener: () => void): () => void {
  tickListeners.add(listener);
  if (tickTimer === null) {
    tickNow = Date.now();
    tickTimer = setInterval(() => {
      tickNow = Date.now();
      for (const fn of tickListeners) fn();
    }, 1000);
  }
  return () => {
    tickListeners.delete(listener);
    if (tickListeners.size === 0 && tickTimer !== null) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
  };
}

function secondNow(): number {
  return tickNow;
}

/** Local time, updated once a second while something shows it. */
export function useSecondClock(): number {
  return useSyncExternalStore(subscribeSecond, secondNow, secondNow);
}

/** Coins waiting in the Mint tray right now (extrapolated between snapshots). */
export function useMintPendingNow(): number {
  const mint = useCoinStore((store) => store.state?.mint ?? null);
  const skew = useCoinStore((store) => store.clockSkewMs);
  const now = useSecondClock();
  return mint ? mintPendingAt(mint, now, skew) : 0;
}

/**
 * "Who earned what" lines for the collect note: the largest shares by seat (`seatOf` resolves a seat
 * the room still has), the rest and any deleted seat folded into `othersCoins`.
 */
export function collectNoteLines<S>(
  shares: readonly MintShare[],
  seatOf: (seatId: string) => S | null,
  maxNamed = 4,
): { named: Array<{ seat: S; coins: number }>; othersCoins: number } {
  const sorted = [...shares].filter((share) => share.coins > 0).sort((a, b) => b.coins - a.coins);
  const named: Array<{ seat: S; coins: number }> = [];
  let othersCoins = 0;
  for (const share of sorted) {
    const seat = seatOf(share.seatId);
    if (seat !== null && named.length < maxNamed) named.push({ seat, coins: share.coins });
    else othersCoins += share.coins;
  }
  return { named, othersCoins };
}
