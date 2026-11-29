/** Ledger 2 (Usage & Cost): KPI stat tiles, activity sparkline, per-seat efficiency, de-duplicated samples. */
import type { ReactElement, ReactNode } from "react";
import { useMemo } from "react";

import { useI18n } from "../../i18n";
import { useGuildStore } from "../../stores";
import { GuildPanel } from "../../ui";
import { formatUsd, useFormatters } from "../shared/format";
import { useNow } from "../shared/useNow";
import { activityBuckets, dedupeUsage, usageBySeat, usageTotals } from "./usageMath";
import { SeatEfficiencyTable, UsageSampleTable } from "./UsageTables";
import { UsageSparkline } from "./UsageSparkline";

function StatTile({ label, value, caption }: { label: string; value: string; caption?: ReactNode }): ReactElement {
  return (
    <div className="flex min-w-0 flex-col gap-0.5 rounded-2xl border-2 border-gold/50 bg-parchment-elevated px-3 py-2">
      <span className="truncate text-[11px] font-extrabold tracking-wide text-ink-muted uppercase">{label}</span>
      <span className="pcr-display pcr-tabular truncate text-[22px] leading-tight text-ink">{value}</span>
      {caption ? <span className="truncate text-[11px] text-ink-muted">{caption}</span> : null}
    </div>
  );
}

export function UsageCostLedgerTab(): ReactElement {
  const { t, locale } = useI18n();
  const { compact } = useFormatters();
  const now = useNow(30_000);
  const raw = useGuildStore((state) => state.ledgers?.usageSamples);
  const seats = useGuildStore((state) => state.snapshot?.seats);
  const seatsById = useMemo(() => new Map((seats ?? []).map((seat) => [seat.seatId, seat])), [seats]);
  const samples = useMemo(() => dedupeUsage(raw ?? []), [raw]);
  const totals = useMemo(() => usageTotals(samples), [samples]);
  const bySeat = useMemo(() => usageBySeat(samples), [samples]);
  const buckets = useMemo(() => activityBuckets(samples, now), [samples, now]);
  const plottedTokens = useMemo(
    () => buckets.reduce((sum, bucket) => sum + (Number.isFinite(bucket.tokens) && bucket.tokens > 0 ? bucket.tokens : 0), 0),
    [buckets],
  );
  const timeFormat = useMemo(() => new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" }), [locale]);
  const rawCount = raw?.length ?? 0;

  if (samples.length === 0) {
    return <p className="py-10 text-center text-[13px] text-ink-muted">{t("stats.usage.empty")}</p>;
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
        <StatTile label={t("ledgers.inputTokens")} value={compact(totals.input)} caption={t("stats.usage.turns", { count: totals.turns })} />
        <StatTile label={t("ledgers.outputTokens")} value={compact(totals.output)} />
        <StatTile label={t("ledgers.cacheRead")} value={compact(totals.cacheRead)} />
        <StatTile label={t("ledgers.cacheWrite")} value={compact(totals.cacheWrite)} />
        <StatTile
          label={t("ledgers.estimatedCost")}
          value={formatUsd(locale, totals.costUsd)}
          caption={totals.unpriced > 0 ? t("stats.usage.unpriced", { count: totals.unpriced }) : t("stats.usage.estimateNote")}
        />
      </div>
      <GuildPanel variant="vellum" padding="sm" flourishes={false} title={t("stats.usage.activity")} headingLevel={3}>
        <UsageSparkline
          buckets={buckets}
          label={t("stats.usage.activityLabel", { tokens: compact(plottedTokens) })}
          formatValue={(tokens) => t("stats.usage.tokens", { value: compact(tokens) })}
          formatPeak={(tokens) => t("stats.usage.peak", { value: compact(tokens) })}
          formatTime={(epochMs) => timeFormat.format(epochMs)}
        />
      </GuildPanel>
      <GuildPanel variant="vellum" padding="sm" flourishes={false} title={t("stats.usage.perSeat")} headingLevel={3}>
        <SeatEfficiencyTable rows={bySeat} seatsById={seatsById} />
      </GuildPanel>
      <GuildPanel
        variant="vellum"
        padding="sm"
        flourishes={false}
        title={t("stats.usage.samples")}
        headingLevel={3}
        headerActions={<span className="text-[11.5px] font-bold">{t("stats.usage.deduped", { raw: rawCount, kept: samples.length })}</span>}
      >
        <UsageSampleTable samples={samples} seatsById={seatsById} />
      </GuildPanel>
    </div>
  );
}
