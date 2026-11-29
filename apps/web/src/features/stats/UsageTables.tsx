/** Ledger 2 tables: per-seat efficiency breakdown and the de-duplicated `UsageSample` rows. */
import type { SeatInstance, UsageSample } from "@acr/shared-types";
import type { ReactElement, ReactNode } from "react";

import { useI18n } from "../../i18n";
import { CharacterPortraitFrame, GuildBadge, GuildGaugeBar, cx } from "../../ui";
import { formatUsd, useFormatters } from "../shared/format";
import type { SeatEfficiency } from "./usageMath";

function Th({ children, end = false }: { children: ReactNode; end?: boolean }): ReactElement {
  return <th scope="col" className={cx("px-2 py-1.5 text-[11px] font-extrabold tracking-wide text-ink-muted uppercase", end ? "text-end" : "text-start")}>{children}</th>;
}

function Td({ children, end = false, mono = false }: { children: ReactNode; end?: boolean; mono?: boolean }): ReactElement {
  return <td className={cx("px-2 py-1.5 align-middle text-[12.5px] text-ink", end && "pcr-tabular text-end", mono && "font-mono")}>{children}</td>;
}

export function SeatEfficiencyTable({ rows, seatsById }: { rows: readonly SeatEfficiency[]; seatsById: ReadonlyMap<string, SeatInstance> }): ReactElement {
  const { t, locale } = useI18n();
  const { compact } = useFormatters();
  return (
    <div className="pcr-scroll overflow-x-auto">
      <table className="w-full min-w-[560px] border-collapse">
        <caption className="sr-only">{t("stats.usage.perSeat")}</caption>
        <thead className="border-b-2 border-gold/40">
          <tr>
            <Th>{t("stats.usage.seat")}</Th>
            <Th end>{t("ledgers.inputTokens")}</Th>
            <Th end>{t("ledgers.outputTokens")}</Th>
            <Th>{t("stats.usage.cacheHit")}</Th>
            <Th end>{t("ledgers.estimatedCost")}</Th>
            <Th end>{t("stats.usage.perKOutput")}</Th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const seat = seatsById.get(row.seatId);
            const cacheHit =
              row.cacheHitRatio !== null && Number.isFinite(row.cacheHitRatio)
                ? Math.min(1, Math.max(0, row.cacheHitRatio))
                : null;
            const cacheHitText = cacheHit === null ? "-" : t("common.percent", { value: Math.round(cacheHit * 100) });
            return (
              <tr key={row.seatId} className="border-b border-gold/20 last:border-b-0">
                <Td>
                  <span className="flex min-w-0 items-center gap-2">
                    <CharacterPortraitFrame family={seat?.canonicalModelFamily ?? row.modelSlug} name={seat?.displayName ?? row.seatId} seatRole={seat?.seatRole} size={28} showCrown={false} framed={false} />
                    <span className="min-w-0">
                      <span className="block truncate font-bold">{seat?.displayName ?? row.seatId}</span>
                      <span className="block truncate font-mono text-[11px] text-ink-muted">{row.modelSlug}</span>
                    </span>
                  </span>
                </Td>
                <Td end>{compact(row.totals.input)}</Td>
                <Td end>{compact(row.totals.output)}</Td>
                <Td>
                  <div className="flex items-center gap-2">
                    <GuildGaugeBar
                      size="sm"
                      tone="mint"
                      thresholds={null}
                      value={cacheHit}
                      label={t("stats.usage.cacheHit")}
                      showReadout={false}
                      aria-label={`${t("stats.usage.cacheHit")}: ${cacheHitText}`}
                      className="min-w-20 flex-1"
                    />
                    <span className="pcr-tabular w-9 flex-none text-end text-[11.5px] font-bold text-ink-soft">
                      {cacheHitText}
                    </span>
                  </div>
                </Td>
                <Td end>{row.totals.unpriced > 0 && row.totals.costUsd === 0 ? "-" : formatUsd(locale, row.totals.costUsd)}</Td>
                <Td end>{formatUsd(locale, row.costPerKOutput, 3)}</Td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function UsageSampleTable({ samples, seatsById }: { samples: readonly UsageSample[]; seatsById: ReadonlyMap<string, SeatInstance> }): ReactElement {
  const { t, locale } = useI18n();
  const { compact, relative } = useFormatters();
  return (
    <div className="pcr-scroll max-h-72 overflow-auto">
      <table className="w-full min-w-[720px] border-collapse">
        <caption className="sr-only">{t("stats.usage.samples")}</caption>
        <thead className="sticky top-0 border-b-2 border-gold/40 bg-parchment">
          <tr>
            <Th>{t("stats.usage.time")}</Th>
            <Th>{t("stats.usage.seat")}</Th>
            <Th>{t("stats.usage.turn")}</Th>
            <Th end>{t("ledgers.inputTokens")}</Th>
            <Th end>{t("ledgers.outputTokens")}</Th>
            <Th end>{t("ledgers.cacheRead")}</Th>
            <Th end>{t("ledgers.cacheWrite")}</Th>
            <Th end>{t("stats.usage.usd")}</Th>
            <Th>{t("stats.usage.mode")}</Th>
          </tr>
        </thead>
        <tbody>
          {samples.map((sample) => (
            <tr key={sample.id} className="border-b border-gold/20 last:border-b-0">
              <Td>{relative(sample.observedAt)}</Td>
              <Td>
                {seatsById.get(sample.seatId)?.displayName ?? sample.seatId}
                {sample.childId ? <span className="ms-1 text-[11px] text-ink-muted">↳ {sample.childId}</span> : null}
              </Td>
              <Td mono>
                <span title={sample.harnessTurnId}>{sample.harnessTurnId.length > 14 ? `${sample.harnessTurnId.slice(0, 13)}…` : sample.harnessTurnId}</span>
              </Td>
              <Td end>{compact(sample.inputTokens)}</Td>
              <Td end>{compact(sample.outputTokens)}</Td>
              <Td end>{compact(sample.cacheReadTokens)}</Td>
              <Td end>{compact(sample.cacheWriteTokens)}</Td>
              <Td end>{formatUsd(locale, sample.estimatedCostUsd)}</Td>
              <Td>
                <GuildBadge size="sm" tone={sample.isCumulative ? "lavender" : "sky"} variant="outline">
                  {t(sample.isCumulative ? "stats.usage.mode.cumulative" : "stats.usage.mode.delta")}
                </GuildBadge>
              </Td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
