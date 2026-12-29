/** Ledger 1: account limits (5 hours, 7 days and the like) with their reset, trend and forecast, and what each CLI reports about its account. */
import type { AccountQuotaRecord, HarnessKind } from "@acr/shared-types";
import { Hourglass } from "lucide-react";
import type { ReactElement } from "react";
import { useMemo } from "react";

import { useI18n } from "../../i18n";
import { useGuildStore } from "../../stores";
import { GuildBadge, GuildGaugeBar, GuildPanel } from "../../ui";
import { useFormatters } from "../shared/format";
import { formatCountdown, splitCountdownDays, useNow } from "../shared/useNow";
import { useQuotaWarnLevels } from "../shared/warnLevels";
import { CONFIDENCE_VISUALS, providerName } from "./ledgerMeta";
import { ProviderUsageSection } from "./ProviderUsageSection";
import { QuotaTrend } from "./QuotaTrend";
import { formatQuotaPercent, harnessOfProvider, mergeQuotaWindows, quotaLeft, quotaProvider, windowLabel } from "./quotaMath";

/** The order the CLIs appear in. */
const HARNESSES: readonly HarnessKind[] = ["claude_code", "codex", "acp", "grok"];

function QuotaRow({ record, now }: { record: AccountQuotaRecord; now: number }): ReactElement {
  const { t, locale } = useI18n();
  const { relative } = useFormatters();
  const levels = useQuotaWarnLevels();
  const visual = CONFIDENCE_VISUALS[record.confidence];
  const value = record.confidence === "unavailable" || record.utilization === null ? null : quotaLeft(record.utilization);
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
        <span className="pcr-display text-[13px] text-ink">{windowLabel(t, record.limitBucket)}</span>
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
        aria-label={windowLabel(t, record.limitBucket)}
        valueText={value === null ? t("ledgers.confidence.unavailable") : t("ledgers.quotaLeft", { value: formatQuotaPercent(value, locale) })}
        segments={10}
        dimmed={visual.dimmed}
        tone="mint"
        lowIsBad
        thresholds={levels}
      />
      <QuotaTrend record={record} />
      <p className="text-[11px] text-ink-muted">{t("stats.quota.observed", { source: record.source, time: relative(record.observedAt) })}</p>
    </li>
  );
}

export function QuotasLedgerTab(): ReactElement {
  const { t } = useI18n();
  const now = useNow(1000);
  const records = useGuildStore((state) => state.ledgers?.accountQuotas);
  const seats = useGuildStore((state) => state.snapshot?.seats);
  const readable = useGuildStore((state) => state.capabilities.providerUsage);
  const panels = useMemo(() => {
    const groups = new Map<string, AccountQuotaRecord[]>();
    for (const record of mergeQuotaWindows(records ?? [])) {
      const provider = quotaProvider(record.provider);
      groups.set(provider, [...(groups.get(provider) ?? []), record]);
    }
    const known = [...groups.entries()].map(([provider, group]) => ({ key: provider, harness: harnessOfProvider(provider), provider, group }));
    const used = readable ? HARNESSES.filter((harness) => seats?.some((seat) => seat.harness === harness) && !known.some((panel) => panel.harness === harness)) : [];
    const rank = (harness: HarnessKind | null): number => (harness === null ? HARNESSES.length : HARNESSES.indexOf(harness));
    return [...known, ...used.map((harness) => ({ key: harness, harness, provider: harness, group: [] as AccountQuotaRecord[] }))].sort((a, b) => rank(a.harness) - rank(b.harness));
  }, [records, seats, readable]);

  if (panels.length === 0) return <p className="py-10 text-center text-[13px] text-ink-muted">{t("stats.quota.empty")}</p>;

  // Two stacks instead of grid rows, so a short panel leaves no hole beside a tall one.
  return (
    <div className="grid items-start gap-3 md:grid-cols-2">
      {[0, 1].map((side) => (
        <div key={side} className="flex min-w-0 flex-col gap-3 empty:hidden">
          {panels.filter((_, index) => index % 2 === side).map(({ key, harness, provider, group }) => (
            <GuildPanel key={key} variant="vellum" padding="sm" flourishes={false} title={harness ? t(`settings.harness.name.${harness}`) : providerName(provider)} headingLevel={3} bodyClassName="flex min-w-0 flex-col gap-2">
              {group.length > 0 ? (
                <ul className="flex flex-col gap-2">
                  {group.map((record) => (
                    <QuotaRow key={`${record.accountId}:${record.limitBucket}`} record={record} now={now} />
                  ))}
                </ul>
              ) : (
                <p className="text-[12.5px] text-ink-muted">{t("stats.quota.noneForCli")}</p>
              )}
              {readable && harness ? <ProviderUsageSection harness={harness} /> : null}
            </GuildPanel>
          ))}
        </div>
      ))}
    </div>
  );
}
