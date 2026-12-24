/** Careers by agent: treats received (4 kinds), coins minted, arcade best, and purse. */
import { TREAT_KINDS } from "@acr/shared-types";
import type { ReactElement } from "react";
import { useMemo } from "react";

import { useI18n } from "../../i18n";
import { useCoinStore, useGuildStore } from "../../stores";
import { CharacterPortraitFrame, GuildAssetIcon, TREAT_VISUALS, cx } from "../../ui";
import { useFormatters } from "../shared/format";
import { careerRows } from "./careerRows";

export function CareersLedgerTab(): ReactElement {
  const { t } = useI18n();
  const { compact } = useFormatters();
  const seats = useGuildStore((state) => state.snapshot?.seats);
  const coins = useCoinStore((state) => state.state);
  const rows = useMemo(() => careerRows(seats ?? [], coins), [seats, coins]);

  if (rows.length === 0) return <p className="py-8 text-center text-[13px] text-ink-muted">{t("stats.careers.empty")}</p>;

  const stat = "pcr-tabular w-16 flex-none text-end text-[12.5px] font-extrabold text-ink";
  const treatCounts = (row: (typeof rows)[number]): ReactElement[] =>
    TREAT_KINDS.map((treat) => {
      const label = t("stats.careers.treatCount", { treat: t(TREAT_VISUALS[treat].labelKey), count: row.treats[treat] });
      return (
        <span key={treat} title={label} aria-label={label} className={cx("inline-flex items-center gap-0.5 text-[12px] font-extrabold", row.treats[treat] > 0 ? "text-ink" : "text-ink-muted opacity-60")}>
          <GuildAssetIcon name={TREAT_VISUALS[treat].icon} size={16} />
          <span className="pcr-tabular">{row.treats[treat]}</span>
        </span>
      );
    });
  const arcadeBest = (row: (typeof rows)[number]): string => (row.arcadeBest === null ? "-" : compact(row.arcadeBest));
  return (
    <div className="flex flex-col gap-1.5">
      <div aria-hidden="true" className="flex items-center gap-2 px-3 text-[11px] font-bold text-ink-muted">
        <span className="w-6 flex-none" />
        <span className="min-w-0 flex-1">{t("stats.careers.agent")}</span>
        <span className="hidden w-44 flex-none text-center sm:block">{t("stats.careers.treats")}</span>
        <span className="w-16 flex-none text-end">{t("stats.careers.minted")}</span>
        <span className="hidden w-16 flex-none text-end sm:block">{t("stats.careers.arcade")}</span>
        <span className="w-16 flex-none text-end">{t("stats.careers.purse")}</span>
      </div>
      <ol aria-label={t("stats.careers.list")} className="flex flex-col gap-1.5">
        {rows.map((row, index) => (
          <li
            key={row.seat.seatId}
            className={cx(
              "flex flex-col gap-1 rounded-2xl border-2 bg-parchment-elevated px-3 py-1.5",
              index === 0 ? "border-gold" : "border-gold/40",
              row.seat.lifecycleState === "retired" && "opacity-70",
            )}
          >
            <div className="flex items-center gap-2">
              <span className="pcr-display w-6 flex-none text-[13px] text-ink-muted">{index + 1}</span>
              <CharacterPortraitFrame family={row.seat.canonicalModelFamily} name={row.seat.displayName} size={28} showCrown={false} framed={false} />
              <span className="pcr-display min-w-0 flex-1 truncate text-[13px] text-ink">{row.seat.displayName}</span>
              <span className="hidden w-44 flex-none items-center justify-center gap-2 sm:flex">{treatCounts(row)}</span>
              <span className={stat} title={t("stats.careers.minted")}>{compact(row.coinsMinted)}</span>
              <span className={cx(stat, "hidden sm:block")} title={t("stats.careers.arcade")}>{arcadeBest(row)}</span>
              <span className={cx(stat, "inline-flex items-center justify-end gap-0.5")} title={t("stats.careers.purse")}>
                <GuildAssetIcon name="coin" size={14} />
                {compact(row.purse)}
              </span>
            </div>
            {/* Small screens: treats and the arcade best on a compact second row. */}
            <div className="flex items-center gap-2 ps-8 sm:hidden">
              {treatCounts(row)}
              <span className="ms-auto text-[11.5px] font-bold text-ink-muted">
                {t("stats.careers.arcade")} <span className="pcr-tabular font-extrabold text-ink">{arcadeBest(row)}</span>
              </span>
            </div>
          </li>
        ))}
      </ol>
    </div>
  );
}
