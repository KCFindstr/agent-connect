/** What a CLI itself reports about its account, also for work done outside this app. Costs no tokens to read. */
import type { HarnessKind, ProviderUsage } from "@acr/shared-types";
import { RefreshCw } from "lucide-react";
import type { ReactElement } from "react";
import { useMemo, useRef } from "react";

import { useI18n } from "../../i18n";
import { useGuildStore } from "../../stores";
import { GuildButton } from "../../ui";
import { formatUsd, useFormatters } from "../shared/format";
import { useClientQuery } from "../shared/useClientQuery";
import { QueryNote } from "./QueryNote";
import { UsageColumnsChart } from "./UsageColumnsChart";
import type { UsageColumn } from "./usageMath";
import { totalInputTokens } from "./usageMath";

const DAYS_SHOWN = 30;

/** One column per calendar day up to today; days the CLI left out count as none. */
export function dailyColumns(daily: NonNullable<ProviderUsage["daily"]>, now: number): UsageColumn[] {
  const tokens = new Map(daily.map(({ date, tokens: count }) => [date, count] as const));
  const two = (value: number): string => String(value).padStart(2, "0");
  return Array.from({ length: DAYS_SHOWN }, (_, index) => {
    const today = new Date(now);
    const day = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (DAYS_SHOWN - 1 - index));
    const next = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1);
    const key = `${day.getFullYear()}-${two(day.getMonth() + 1)}-${two(day.getDate())}`;
    return { start: day.getTime(), end: next.getTime(), tokens: tokens.get(key) ?? 0, turns: 0, costUsd: null };
  });
}

export function ProviderUsageSection({ harness }: { harness: HarnessKind }): ReactElement {
  const { t, locale } = useI18n();
  const { compact, relative } = useFormatters();
  const refreshLedgers = useGuildStore((state) => state.refreshLedgers);
  const force = useRef(false);
  const query = useClientQuery(`provider-usage:${harness}`, true, async (client) => {
    const refresh = force.current;
    force.current = false;
    const usage = await client.readProviderUsage({ harness, refresh });
    if (refresh) void refreshLedgers();
    return usage;
  });
  const usage = query.data;
  const columns = useMemo(() => (usage?.daily ? dailyColumns(usage.daily, Date.parse(usage.readAt)) : null), [usage]);
  const total = columns?.reduce((sum, { tokens }) => sum + tokens, 0) ?? 0;
  const session = usage?.session ?? null;
  const models = Object.entries(session?.modelUsage ?? {});
  return (
    <section className="flex min-w-0 flex-col gap-1.5 border-t border-gold/30 pt-2" aria-label={t("stats.account.title")}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-[13px] font-extrabold text-ink">{t("stats.account.title")}</h4>
        <span className="flex items-center gap-2">
          {usage ? <span className="text-[11.5px] text-ink-muted">{t("stats.account.readAt", { time: relative(usage.readAt) })}</span> : null}
          <GuildButton
            size="xs"
            variant="ghost"
            iconOnly
            loading={query.loading}
            aria-label={t("stats.account.refresh")}
            title={t("stats.account.refresh")}
            onClick={() => {
              force.current = true;
              query.reload();
            }}
          >
            <RefreshCw size={14} />
          </GuildButton>
        </span>
      </div>
      <QueryNote loading={query.loading && !usage} error={query.error} onRetry={query.reload} />
      {columns ? (
        <>
          <p className="text-[12.5px] text-ink-soft">
            {t("stats.account.daily", { tokens: compact(total), days: DAYS_SHOWN })}
            {usage?.lifetimeTokens != null ? ` ${t("stats.account.lifetime", { tokens: compact(usage.lifetimeTokens) })}` : ""}
          </p>
          <UsageColumnsChart unit="day" columns={columns} tokensOnly label={t("stats.account.chart", { tokens: compact(total), days: DAYS_SHOWN })} />
        </>
      ) : null}
      {models.length > 0 ? (
        <div className="pcr-scroll overflow-x-auto">
          <table className="w-full min-w-[24rem] border-collapse text-[12.5px]">
            <caption className="pb-1 text-start text-[12px] text-ink-muted">{t("stats.account.session")}</caption>
            <tbody className="pcr-tabular">
              {models.map(([model, row]) => (
                <tr key={model} className="border-t border-gold/20">
                  <th scope="row" className="px-2 py-1 text-start font-mono text-[12px] font-semibold text-ink">{model}</th>
                  <td className="px-2 py-1 text-end">{t("history.tokens", { input: compact(totalInputTokens(row)), output: compact(row.output ?? 0) })}</td>
                  <td className="px-2 py-1 text-end">{formatUsd(locale, row.costUsd)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {usage && !columns && models.length === 0 ? <p className="text-[12.5px] text-ink-muted">{t(usage.note === "DRIVER_UNAVAILABLE" ? "stats.account.unavailable" : "stats.account.noHistory")}</p> : null}
    </section>
  );
}
