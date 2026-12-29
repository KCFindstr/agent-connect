/**
 * Pocket stats: one summary card per ledger (never summed across ledgers), quick appearance controls,
 * Companion session controls, and shortcuts into the full Treasury and Settings.
 */
import type { AccountQuotaRecord } from "@acr/shared-types";
import { LockKeyhole, LogOut, Settings, Trophy } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { useMemo } from "react";

import { useReducedMotion } from "../../hooks";
import { LOCALE_REGISTRY, useI18n } from "../../i18n";
import type { StatsTab } from "../../stores";
import { selectLocale, useCoinBalance, useCoinStore, useGuildStore, useUiStore } from "../../stores";
import { GuildAssetIcon, GuildButton, GuildGaugeBar, GuildPanel, GuildSelect, GuildToggle, LIGHTING_MOODS, cx } from "../../ui";
import { formatUsd, useFormatters } from "../shared/format";
import { useContextWarnLevels, useQuotaWarnLevels } from "../shared/warnLevels";
import { careerRows } from "../stats/careerRows";
import { splitContextReadings } from "../stats/contextSessions";
import { providerName } from "../stats/ledgerMeta";
import { formatQuotaPercent, quotaLeft, quotaProvider, windowLabel } from "../stats/quotaMath";
import { dedupeUsage, totalUsageTokens, usageTotals } from "../stats/usageMath";

function LedgerCard({ title, tab, children }: { title: string; tab: StatsTab; children: ReactNode }): ReactElement {
  const { t } = useI18n();
  return (
    <button type="button" onClick={() => useUiStore.getState().setStatsOpen(true, tab)} aria-label={`${title} · ${t("pocket.openLedger")}`} className="flex min-w-0 flex-col gap-1.5 rounded-2xl border-2 border-gold/50 bg-parchment-elevated p-3 text-left active:scale-[0.98]">
      <span className="text-[11px] font-extrabold tracking-wide text-ink-muted uppercase">{title}</span>
      {children}
    </button>
  );
}

export function MobileStatsTab({ live, onSessionAction }: { live: boolean; onSessionAction: () => void }): ReactElement {
  const { t, locale } = useI18n();
  const { compact } = useFormatters();
  const reducedMotion = useReducedMotion();
  const quotaLevels = useQuotaWarnLevels();
  const contextLevels = useContextWarnLevels();
  const ledgers = useGuildStore((state) => state.ledgers);
  const lightingMood = useUiStore((state) => state.lightingMood);
  const ui = useUiStore.getState;
  const totals = useMemo(() => usageTotals(dedupeUsage(ledgers?.usageSamples ?? [])), [ledgers]);
  // The window with the least left, among readings that carry a number.
  const hottestQuota = useMemo(
    () =>
      (ledgers?.accountQuotas ?? []).reduce<{ record: AccountQuotaRecord; left: number } | null>((lowest, record) => {
        if (record.confidence === "unavailable" || record.utilization === null) return lowest;
        const left = quotaLeft(record.utilization);
        return lowest === null || left < lowest.left ? { record, left } : lowest;
      }, null),
    [ledgers],
  );
  const runtimes = useGuildStore((state) => state.snapshot?.runtimes);
  const fullest = useMemo(() => splitContextReadings(ledgers?.sessionContexts ?? [], runtimes ?? []).current[0] ?? null, [ledgers, runtimes]);
  const fullestContext = fullest?.metrics ?? null;
  const coins = useCoinBalance();
  const coinState = useCoinStore((state) => state.state);
  const seats = useGuildStore((state) => state.snapshot?.seats);
  const topCareer = useMemo(() => careerRows(seats ?? [], coinState)[0] ?? null, [seats, coinState]);
  const seatName = useGuildStore((state) => state.snapshot?.seats.find((seat) => seat.seatId === fullestContext?.seatId)?.displayName ?? null);
  const localeOptions = useMemo(
    () =>
      LOCALE_REGISTRY.map((descriptor) => ({
        value: descriptor.code,
        label: descriptor.nativeName,
        lang: descriptor.code,
        dir: descriptor.dir,
      })),
    [],
  );

  return (
    <div className="flex flex-col gap-3">
      <div className="grid grid-cols-2 gap-2">
        <LedgerCard title={t("ledgers.accountQuota")} tab="quotas">
          {hottestQuota ? (
            <GuildGaugeBar
              size="sm"
              tone="mint"
              lowIsBad
              thresholds={quotaLevels}
              noWrapValue
              value={hottestQuota.left}
              valueText={t("ledgers.quotaLeft", { value: formatQuotaPercent(hottestQuota.left, locale) })}
              label={`${providerName(quotaProvider(hottestQuota.record.provider))}, ${windowLabel(t, hottestQuota.record.limitBucket)}`}
            />
          ) : (
            <span className="text-[12px] text-ink-muted">{t("gauge.noData")}</span>
          )}
        </LedgerCard>
        <LedgerCard title={t("ledgers.usageCost")} tab="usage">
          <span className="pcr-display pcr-tabular text-[18px] text-ink">{compact(totalUsageTokens(totals))}</span>
          <span className="text-[11.5px] text-ink-muted">{formatUsd(locale, totals.costUsd)}</span>
        </LedgerCard>
        <LedgerCard title={t("ledgers.sessionContext")} tab="context">
          {fullestContext ? (
            <GuildGaugeBar size="sm" thresholds={contextLevels} value={fullestContext.contextTokensUsed} max={Math.max(fullestContext.contextWindowLimit, 1)} label={fullest?.isChild ? `${seatName ?? fullestContext.seatId} · ${fullest.child?.nickname || t("stats.context.subagent")}` : (seatName ?? fullestContext.seatId)} tone="lavender" />
          ) : (
            <span className="text-[12px] text-ink-muted">{t("gauge.noData")}</span>
          )}
        </LedgerCard>
        <LedgerCard title={t("ledgers.careers")} tab="careers">
          <span className="inline-flex items-center gap-1 text-[18px] font-extrabold text-ink">
            <GuildAssetIcon name="coin" size={18} />
            <span className="pcr-tabular">{compact(coins)}</span>
          </span>
          <span className="truncate text-[11.5px] text-ink-muted">{topCareer ? t("pocket.topAgent", { name: topCareer.seat.displayName }) : "-"}</span>
        </LedgerCard>
      </div>
      <GuildButton variant="gold" leadingIcon={<Trophy />} block onClick={() => ui().setStatsOpen(true)}>
        {t("hud.openTreasury")}
      </GuildButton>
      <GuildPanel variant="vellum" padding="sm" flourishes={false} title={t("settings.section.appearance")} headingLevel={3} bodyClassName="flex flex-col gap-3">
        <div role="radiogroup" aria-label={t("settings.lightingMood")} className="grid grid-cols-3 gap-1.5">
          {LIGHTING_MOODS.map((mood) => (
            <button
              key={mood}
              type="button"
              role="radio"
              aria-checked={mood === lightingMood}
              onClick={() => ui().setLightingMood(mood)}
              className={cx(
                "flex min-h-[44px] items-center justify-center rounded-xl border-2 px-1.5 py-1 text-center text-[11.5px] font-extrabold leading-tight transition-colors",
                mood === lightingMood
                  ? "border-sky-deep bg-sky/18 text-ink shadow-xs"
                  : "border-gold/40 bg-parchment-elevated text-ink-soft",
              )}
            >
              {t(`settings.lightingMood.${mood}`)}
            </button>
          ))}
        </div>
        <GuildToggle checked={reducedMotion} onChange={(reduce) => ui().setReduceMotionOverride(reduce)} label={t("settings.reduceMotion")} tone="sky" />
        <GuildSelect
          size="sm"
          label={t("settings.language")}
          value={locale}
          options={localeOptions}
          onChange={selectLocale}
        />
      </GuildPanel>
      <div className="grid grid-cols-2 gap-2">
        <GuildButton variant="wood" leadingIcon={live ? <LogOut /> : <LockKeyhole />} onClick={onSessionAction}>
          {t(live ? "pocket.signOut" : "settings.companion.lockPreview")}
        </GuildButton>
        <GuildButton variant="ghost" leadingIcon={<Settings />} onClick={() => ui().setSettingsOpen(true)}>
          {t("hud.openSettings")}
        </GuildButton>
      </div>
    </div>
  );
}
