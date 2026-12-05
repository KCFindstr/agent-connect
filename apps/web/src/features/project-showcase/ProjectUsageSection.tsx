/** What this project used lately: turns and tokens in the last hour, reported cost today. */
import { BarChart3, Coins, Gauge, Hourglass, Zap } from "lucide-react";
import type { ReactElement, ReactNode } from "react";

import { useI18n } from "../../i18n";
import { useUiStore } from "../../stores";
import { GuildButton } from "../../ui";
import { formatUsd, useFormatters } from "../shared/format";
import type { ProjectMetrics } from "./projectMetrics";
import { ShowcaseSection } from "./ShowcaseSection";

function Reading({ icon, label, value }: { icon: ReactNode; label: string; value: string }): ReactElement {
  return (
    <div className="flex min-w-0 flex-col gap-0.5 rounded-xl border-2 border-gold/40 bg-parchment-elevated px-2.5 py-1.5">
      <dt className="flex min-w-0 items-center gap-1 text-[11.5px] font-bold text-ink-muted">
        {icon}
        <span className="truncate">{label}</span>
      </dt>
      <dd className="pcr-display pcr-tabular truncate text-[18px] leading-tight text-ink">{value}</dd>
    </div>
  );
}

export function ProjectUsageSection({ metrics }: { metrics: ProjectMetrics }): ReactElement {
  const { t, locale } = useI18n();
  const { compact } = useFormatters();
  const showStats = (): void => {
    const ui = useUiStore.getState();
    ui.closeProjectShowcase();
    ui.setStatsOpen(true, "usage");
  };
  return (
    <ShowcaseSection title={t("showcase.usage.title")} icon={<Gauge size={16} />}>
      <dl className="grid gap-2 sm:grid-cols-3">
        <Reading icon={<Hourglass size={12} aria-hidden="true" />} label={t("ledgers.turnsThisHour")} value={new Intl.NumberFormat(locale).format(metrics.workspace.turnsThisHour)} />
        <Reading icon={<Zap size={12} aria-hidden="true" />} label={t("ledgers.tokensThisHour")} value={compact(metrics.usage.tokensLastHour)} />
        <Reading icon={<Coins size={12} aria-hidden="true" />} label={t("ledgers.spendToday")} value={formatUsd(locale, metrics.workspace.spendTodayUsd)} />
      </dl>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="min-w-0 flex-1 text-[12px] leading-snug text-ink-muted">{t("stats.usage.costNote")}</p>
        <GuildButton size="xs" variant="ghost" leadingIcon={<BarChart3 />} onClick={showStats}>{t("showcase.usage.more")}</GuildButton>
      </div>
    </ShowcaseSection>
  );
}
