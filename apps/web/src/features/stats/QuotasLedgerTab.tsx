/** Ledger 1: Provider Account Quotas (5h / 7d windows) with confidence badges and reset countdowns. */
import type { AccountQuotaRecord } from "@acr/shared-types";
import { Hourglass } from "lucide-react";
import type { ReactElement } from "react";
import { useMemo } from "react";

import { useI18n } from "../../i18n";
import { useGuildStore } from "../../stores";
import { GuildBadge, GuildGaugeBar, GuildPanel } from "../../ui";
import { useFormatters } from "../shared/format";
import { formatCountdown, splitCountdownDays, useNow } from "../shared/useNow";
import { CONFIDENCE_VISUALS, providerName } from "./ledgerMeta";

function QuotaRow({ record, now }: { record: AccountQuotaRecord; now: number }): ReactElement {
  const { t } = useI18n();
  const { relative } = useFormatters();
  const visual = CONFIDENCE_VISUALS[record.confidence];
  const value = record.confidence === "unavailable" ? null : record.utilization;
  const resetsAt = record.resetsAt ? Date.parse(record.resetsAt) : null;
  const multiDay = resetsAt !== null && !Number.isNaN(resetsAt) ? splitCountdownDays(resetsAt, now) : null;
  const countdownText =
    resetsAt !== null && !Number.isNaN(resetsAt)
      ? multiDay !== null
        ? t("stats.quota.daysHours", multiDay)
        : formatCountdown(resetsAt, now)
      : null;

  return (
    <li className="flex flex-col gap-1.5 rounded-2xl border-2 border-gold/40 bg-parchment-elevated px-3 py-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="pcr-display text-[13px] text-ink">{t("stats.quota.window", { bucket: record.limitBucket })}</span>
        <GuildBadge size="sm" tone={visual.tone} shape={visual.shape}>
          {t(visual.labelKey)}
        </GuildBadge>
        <span className="ms-auto inline-flex items-center gap-1 text-[12px] font-bold text-ink-soft">
          <Hourglass size={13} aria-hidden="true" />
          {countdownText !== null ? (
            <span className="pcr-tabular" aria-label={t("ledgers.quotaResets", { time: relative(record.resetsAt) })}>
              {t("stats.quota.resetsIn", { time: countdownText })}
            </span>
          ) : (
            t("stats.quota.noReset")
          )}
        </span>
      </div>
      <GuildGaugeBar
        value={value}
        label={record.accountId}
        valueText={value === null ? t("ledgers.confidence.unavailable") : t("ledgers.quotaUsed", { value: Math.round(value * 100) })}
        segments={10}
        dimmed={visual.dimmed}
        tone="sky"
      />
      <p className="text-[11px] text-ink-muted">{t("stats.quota.observed", { source: record.source, time: relative(record.observedAt) })}</p>
    </li>
  );
}

export function QuotasLedgerTab(): ReactElement {
  const { t } = useI18n();
  const now = useNow(1000);
  const records = useGuildStore((state) => state.ledgers?.accountQuotas);
  const byProvider = useMemo(() => {
    const groups = new Map<string, AccountQuotaRecord[]>();
    for (const record of records ?? []) groups.set(record.provider, [...(groups.get(record.provider) ?? []), record]);
    for (const group of groups.values()) group.sort((a, b) => a.limitBucket.localeCompare(b.limitBucket, undefined, { numeric: true }));
    return [...groups.entries()];
  }, [records]);

  if (byProvider.length === 0) return <p className="py-10 text-center text-[13px] text-ink-muted">{t("stats.quota.empty")}</p>;

  return (
    <div className="grid gap-3 md:grid-cols-2">
      {byProvider.map(([provider, group]) => (
        <GuildPanel key={provider} variant="vellum" padding="sm" flourishes={false} title={providerName(provider)} headingLevel={3}>
          <ul className="flex flex-col gap-2">
            {group.map((record) => (
              <QuotaRow key={`${record.accountId}:${record.limitBucket}`} record={record} now={now} />
            ))}
          </ul>
        </GuildPanel>
      ))}
    </div>
  );
}
