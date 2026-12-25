/**
 * Rows shared by the Coin Mint hover card and the collect note: a seat's portrait, name and coins,
 * plus the "+N more" / "Others" summary line, in the theme's parchment, ink and gold.
 */
import { useMemo, type ReactElement } from "react";

import { useI18n } from "../../i18n";
import { CharacterPortraitFrame, cx } from "../../ui";
import type { MintCardSeat } from "./mintCard";

const AVATAR_PX = 18;

function useNumbers(): Intl.NumberFormat {
  const { locale } = useI18n();
  return useMemo(() => new Intl.NumberFormat(locale), [locale]);
}

/** Small "+2/s" pill with a live dot; the dot's pulse stops under Reduce Motion (global motion rules). */
export function RatePill({ label, compact = false }: { label: string; compact?: boolean }): ReactElement {
  return (
    <span
      className={cx(
        "flex flex-none items-center gap-1 rounded-full border border-mint-deep/45 bg-mint/20 font-display font-extrabold leading-none text-mint-deep",
        compact ? "px-1.5 py-[2.5px] text-[9.5px]" : "px-2 py-1 text-[10.5px]",
      )}
    >
      <span aria-hidden="true" className="size-1.5 flex-none rounded-full bg-mint animate-pcr-pulse-halo" />
      <span className="pcr-tabular">{label}</span>
    </span>
  );
}

/** One seat: frameless portrait (its `seatVisualFamily`), name, a live rate when minting, and `+coins`. */
export function CoinShareRow({ seat, coins, perSec = 0 }: { seat: MintCardSeat; coins: number; perSec?: number }): ReactElement {
  const { t } = useI18n();
  const numbers = useNumbers();
  return (
    <span className="flex min-h-[20px] items-center gap-1.5">
      {/* Decorative: the name beside it is the accessible label. */}
      <span aria-hidden="true" className="flex flex-none">
        <CharacterPortraitFrame as="span" family={seat.family} name={seat.displayName} size={AVATAR_PX} framed={false} showCrown={false} />
      </span>
      <span className="flex min-w-0 flex-1 items-center gap-1">
        <span className="min-w-0 truncate text-[11px] font-bold leading-tight text-ink">{seat.displayName}</span>
        {perSec > 0 ? <RatePill compact label={t("campus.coins.cardRate", { rate: numbers.format(perSec) })} /> : null}
      </span>
      <span className="pcr-tabular min-w-[2.25rem] flex-none text-end text-[11px] font-extrabold text-gold-deep">+{numbers.format(coins)}</span>
    </span>
  );
}

/** A summary line under the rows: "+2 more" or "Others" (a `?` disc where a portrait would be). */
export function CoinFoldRow({ badge, label, coins, perSec = 0 }: { badge: string; label: string; coins: number; perSec?: number }): ReactElement {
  const { t } = useI18n();
  const numbers = useNumbers();
  return (
    <span className="flex min-h-[20px] items-center gap-1.5 text-ink-muted">
      <span
        aria-hidden="true"
        className="grid flex-none place-items-center rounded-full bg-vellum font-display text-[9px] font-extrabold ring-1 ring-gold/45"
        style={{ width: AVATAR_PX, height: AVATAR_PX }}
      >
        {badge}
      </span>
      <span className="flex min-w-0 flex-1 items-center gap-1">
        <span className="min-w-0 truncate text-[10.5px] font-bold leading-tight">{label}</span>
        {perSec > 0 ? <RatePill compact label={t("campus.coins.cardRate", { rate: numbers.format(perSec) })} /> : null}
      </span>
      <span className="pcr-tabular min-w-[2.25rem] flex-none text-end text-[10.5px] font-extrabold">+{numbers.format(coins)}</span>
    </span>
  );
}
