/** Careers page by agent (docs/design/guild-coin-economy.md): treats, coins minted, arcade best, purse. */
import type { AgentCareer, CoinState, SeatInstance, TreatKind } from "@acr/shared-types";

export interface CareerRow {
  seat: SeatInstance;
  treats: Readonly<Record<TreatKind, number>>;
  coinsMinted: number;
  arcadeBest: number | null;
  purse: number;
}

const NO_TREATS: Readonly<Record<TreatKind, number>> = { headpat: 0, honey_scone: 0, mana_parfait: 0, mvp_trophy: 0 };

/**
 * One row per agent that has a career (or a purse), ranked by MVP Trophies, then coins minted,
 * then the other treats from the most valuable down, then name.
 */
export function careerRows(seats: readonly SeatInstance[], coins: CoinState | null): CareerRow[] {
  const careers = new Map<string, AgentCareer>((coins?.careers ?? []).map((career) => [career.seatId, career]));
  const purses = new Map((coins?.purses ?? []).map((purse) => [purse.seatId, purse.coins]));
  const rows = seats.flatMap((seat): CareerRow[] => {
    const career = careers.get(seat.seatId);
    const purse = purses.get(seat.seatId) ?? 0;
    if (!career && purse === 0) return [];
    return [{
      seat,
      treats: career?.treats ?? NO_TREATS,
      coinsMinted: career?.coinsMinted ?? 0,
      arcadeBest: career?.arcadeBest ?? null,
      purse,
    }];
  });
  return rows.sort(
    (a, b) =>
      b.treats.mvp_trophy - a.treats.mvp_trophy ||
      b.coinsMinted - a.coinsMinted ||
      b.treats.mana_parfait - a.treats.mana_parfait ||
      b.treats.honey_scone - a.treats.honey_scone ||
      b.treats.headpat - a.treats.headpat ||
      a.seat.displayName.localeCompare(b.seat.displayName),
  );
}
