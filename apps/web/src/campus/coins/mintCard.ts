/**
 * Rows for the Coin Mint hover card: who the waiting coins belong to and who mints right now, live
 * between snapshots. Each seat's share grows at its own rate, and the shares are rounded so they
 * always add up to the tray total in the card header.
 */
import type { MintState, SeatId } from "@acr/shared-types";

import { mintElapsedMs, mintPendingAt } from "../../stores/coinStore";

/** A seat the card can draw: name plus the family its portrait uses (`seatVisualFamily`). */
export interface MintCardSeat {
  seatId: SeatId;
  displayName: string;
  family: string;
}

export interface MintCardRow extends MintCardSeat {
  /** Waiting coins that are this seat's, live. */
  coins: number;
  /** Coins per second this seat mints now (0 when it is not minting). */
  perSec: number;
}

/** Coins and live rate folded into one summary line. */
export interface MintCardFold {
  coins: number;
  perSec: number;
}

export interface MintCardModel {
  /** Coins waiting in the tray now; the rows, `more` and `others` add up to it. */
  total: number;
  ratePerSec: number;
  mintingAgents: number;
  rows: MintCardRow[];
  /** Named agents past the visible rows ("+N more"). */
  more: (MintCardFold & { agents: number }) | null;
  /** Coins nobody here can be named for: seats the room no longer has, or hidden from this device. */
  others: MintCardFold | null;
}

export const MINT_CARD_MAX_ROWS = 4;

const EMPTY_CARD: MintCardModel = { total: 0, ratePerSec: 0, mintingAgents: 0, rows: [], more: null, others: null };

/**
 * The card at local time `nowMs`. Rows come largest share first, then fastest minting, then by name;
 * past `maxRows` they fold into `more` (a single extra row is shown instead of a "+1 more" line).
 */
export function mintCardModel(
  mint: MintState | null,
  seats: readonly MintCardSeat[],
  nowMs: number,
  clockSkewMs = 0,
  maxRows = MINT_CARD_MAX_ROWS,
): MintCardModel {
  if (!mint) return EMPTY_CARD;
  const total = mintPendingAt(mint, nowMs, clockSkewMs);
  const elapsedMs = mintElapsedMs(mint, nowMs, clockSkewMs);

  const bySeat = new Map<SeatId, { coins: number; perSec: number }>();
  const bucket = (seatId: SeatId): { coins: number; perSec: number } => {
    let entry = bySeat.get(seatId);
    if (!entry) {
      entry = { coins: 0, perSec: 0 };
      bySeat.set(seatId, entry);
    }
    return entry;
  };
  let sharedCoins = 0;
  for (const share of mint.shares) {
    if (share.coins <= 0) continue;
    bucket(share.seatId).coins += share.coins;
    sharedCoins += share.coins;
  }
  let attributedRate = 0;
  for (const rate of mint.rates ?? []) {
    if (rate.perSec <= 0) continue;
    bucket(rate.seatId).perSec += rate.perSec;
    attributedRate += rate.perSec;
  }
  // A scoped snapshot keeps the tray totals but drops hidden seats' shares and rates (as do older
  // daemons, which send no per-seat rates): what nobody here can be named for goes to `others`.
  const hiddenCoins = Math.max(0, mint.pending - sharedCoins);
  const unattributedRate = Math.max(0, mint.ratePerSec - attributedRate);

  // Only the growth since the snapshot is rounded, in integer milli-coins: floor each part, then hand
  // the coins the floors lost to the largest remainders.
  const parts = [...bySeat.entries()].map(([seatId, entry]) => ({
    seatId: seatId as SeatId | null,
    perSec: entry.perSec,
    milli: entry.perSec * elapsedMs,
    coins: entry.coins,
  }));
  if (unattributedRate > 0) parts.push({ seatId: null, perSec: unattributedRate, milli: unattributedRate * elapsedMs, coins: 0 });
  let assigned = sharedCoins + hiddenCoins;
  for (const part of parts) {
    const grown = Math.floor(part.milli / 1000);
    part.milli -= grown * 1000;
    part.coins += grown;
    assigned += grown;
  }
  const byRemainder = parts
    .map((part, index) => ({ part, index }))
    .filter((entry) => entry.part.milli > 0)
    .sort((a, b) => b.part.milli - a.part.milli || a.index - b.index);
  for (const { part } of byRemainder) {
    if (assigned >= total) break;
    part.coins += 1;
    assigned += 1;
  }

  const known: MintCardRow[] = [];
  const seatsById = new Map(seats.map((seat) => [seat.seatId, seat]));
  let othersCoins = hiddenCoins + (total - assigned);
  let othersRate = 0;
  for (const part of parts) {
    const seat = part.seatId === null ? undefined : seatsById.get(part.seatId);
    if (seat) {
      if (part.coins > 0 || part.perSec > 0) known.push({ ...seat, coins: part.coins, perSec: part.perSec });
      continue;
    }
    othersCoins += part.coins;
    othersRate += part.perSec;
  }
  known.sort(
    (a, b) =>
      b.coins - a.coins ||
      b.perSec - a.perSec ||
      a.displayName.localeCompare(b.displayName) ||
      a.seatId.localeCompare(b.seatId),
  );

  const limit = known.length === maxRows + 1 ? known.length : maxRows;
  const hidden = known.slice(limit);
  const more =
    hidden.length > 0
      ? {
          agents: hidden.length,
          coins: hidden.reduce((sum, row) => sum + row.coins, 0),
          perSec: hidden.reduce((sum, row) => sum + row.perSec, 0),
        }
      : null;
  return {
    total,
    ratePerSec: mint.ratePerSec,
    mintingAgents: mint.mintingAgents,
    rows: known.slice(0, limit),
    more,
    others: othersCoins > 0 || othersRate > 0 ? { coins: Math.max(0, othersCoins), perSec: othersRate } : null,
  };
}
