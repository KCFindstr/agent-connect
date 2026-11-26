/**
 * Anti-Wake-Storm controls (causal wake budget per root + debounce window), persisted to
 * `GuildSettings` with a short debounce, plus a per-Pod turn / token / spend overview derived from
 * Ledger 2 into the shared `PodBudgetSnapshot` shape.
 */
import type { CampusSnapshot, PodBudgetSnapshot } from "@acr/shared-types";
import { Gauge, Minus, Plus, Waves } from "lucide-react";
import type { ReactElement } from "react";
import { useEffect, useId, useMemo, useState } from "react";

import { useI18n } from "../../i18n";
import type { GuildLedgers } from "../../services";
import { podUsageWindow } from "../../services";
import { useGuildStore } from "../../stores";
import { GuildBadge, GuildButton, GuildSlider, PodShapeGlyph, useLatestRef } from "../../ui";
import { BudgetMeter } from "../shared/BudgetMeter";
import { formatUsd, useFormatters } from "../shared/format";
import { useNow } from "../shared/useNow";
import { SettingsSection } from "./SettingsSection";

const WAKE_MIN = 1;
const WAKE_MAX = 24;
const DEBOUNCE_MIN_S = 10;
const DEBOUNCE_MAX_S = 120;
const COMMIT_DELAY_MS = 450;

interface DerivedPodBudget extends PodBudgetSnapshot {
  capTurns: number | null | undefined;
  capTokens: number | null | undefined;
  capSpend: number | null | undefined;
}

function derivePodBudgets(snapshot: CampusSnapshot | null, ledgers: GuildLedgers | null, now: number): DerivedPodBudget[] {
  const workspacesByProject = new Map((snapshot?.projectWorkspaces ?? []).map((ws) => [ws.projectId, ws] as const));
  return (snapshot?.projects ?? [])
    .filter((pod) => pod.orphanedAt === null)
    .map((pod) => {
      // Include retired seats in fallback ledger aggregation, and prefer authoritative `projectWorkspaces` totals (P2 #12).
      const seatIds = new Set((snapshot?.seats ?? []).filter((seat) => seat.projectId === pod.id).map((seat) => seat.seatId));
      const derived = podUsageWindow(ledgers?.usageSamples ?? [], seatIds, now);
      const workspace = workspacesByProject.get(pod.id);
      return {
        projectId: pod.id,
        turnsLastHour: workspace?.turnsThisHour ?? derived.turnsLastHour,
        tokensLastHour: derived.tokensLastHour,
        spendUsdToday: workspace?.spendTodayUsd ?? derived.spendUsdToday,
        pausedByBudget: false,
        config: {
          projectId: pod.id,
          maxTurnsPerHour: pod.maxTurnsPerHour ?? null,
          maxTokensPerHour: pod.maxTokensPerHour ?? null,
          maxSpendUsdPerDay: pod.maxSpendUsdPerDay ?? null,
        },
        capTurns: pod.maxTurnsPerHour,
        capTokens: pod.maxTokensPerHour,
        capSpend: pod.maxSpendUsdPerDay,
      };
    });
}

/** Local draft that commits to the store once the user pauses (sliders fire on every tick). */
function useDebouncedSetting(value: number, commit: (next: number) => void): [number, (next: number) => void] {
  const [draft, setDraft] = useState(value);
  const commitRef = useLatestRef(commit);
  useEffect(() => setDraft(value), [value]);
  useEffect(() => {
    if (draft === value) return undefined;
    const timer = window.setTimeout(() => commitRef.current(draft), COMMIT_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [draft, value, commitRef]);
  return [draft, setDraft];
}

export function SwarmBudgetsTab(): ReactElement {
  const { t, locale } = useI18n();
  const { compact } = useFormatters();
  const wakesLabelId = useId();
  const now = useNow(60_000);
  const settings = useGuildStore((state) => state.settings);
  const snapshot = useGuildStore((state) => state.snapshot);
  const ledgers = useGuildStore((state) => state.ledgers);
  const updateSettings = useGuildStore((state) => state.updateSettings);
  const [wakes, setWakes] = useDebouncedSetting(settings?.defaultCausalWakeBudget ?? 6, (next) => void updateSettings({ defaultCausalWakeBudget: next }));
  const [debounce, setDebounce] = useDebouncedSetting(settings?.wakeDebounceSeconds ?? 30, (next) => void updateSettings({ wakeDebounceSeconds: next }));
  const budgets = useMemo(() => derivePodBudgets(snapshot, ledgers, now), [snapshot, ledgers, now]);
  const disabled = settings === null;
  const clampWakes = (next: number): void => setWakes(Math.min(Math.max(next, WAKE_MIN), WAKE_MAX));

  return (
    <div className="flex flex-col gap-3">
      <SettingsSection title={t("settings.swarm.title")} description={t("settings.swarm.subtitle")} icon={<Waves size={16} />}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <p id={wakesLabelId} className="pcr-display text-[13.5px] text-ink">{t("settings.swarm.maxWakes")}</p>
            <p className="text-[12px] leading-snug text-ink-muted">{t("settings.swarm.maxWakes.description")}</p>
          </div>
          <div role="group" aria-labelledby={wakesLabelId} className="flex items-center gap-1.5">
            <GuildButton size="sm" variant="ghost" iconOnly aria-label={t("settings.swarm.decrease")} disabled={disabled || wakes <= WAKE_MIN} onClick={() => clampWakes(wakes - 1)}>
              <Minus />
            </GuildButton>
            <input
              type="number"
              min={WAKE_MIN}
              max={WAKE_MAX}
              value={wakes}
              disabled={disabled}
              aria-labelledby={wakesLabelId}
              onChange={(event) => {
                const next = Number(event.target.value);
                if (Number.isFinite(next)) clampWakes(Math.round(next));
              }}
              className="pcr-tabular w-16 rounded-xl border-2 border-gold bg-parchment-elevated px-2 py-1 text-center font-mono text-[15px] font-extrabold text-ink outline-none focus-visible:ring-[3px] focus-visible:ring-sky/40"
            />
            <GuildButton size="sm" variant="ghost" iconOnly aria-label={t("settings.swarm.increase")} disabled={disabled || wakes >= WAKE_MAX} onClick={() => clampWakes(wakes + 1)}>
              <Plus />
            </GuildButton>
          </div>
        </div>
        <GuildSlider
          label={t("settings.swarm.debounce")}
          min={DEBOUNCE_MIN_S}
          max={DEBOUNCE_MAX_S}
          step={5}
          value={debounce}
          disabled={disabled}
          onChange={setDebounce}
          valueText={t("settings.swarm.seconds", { value: debounce })}
          minLabel={t("settings.swarm.seconds", { value: DEBOUNCE_MIN_S })}
          maxLabel={t("settings.swarm.seconds", { value: DEBOUNCE_MAX_S })}
          tone="lavender"
        />
        <p className="text-[12px] leading-snug text-ink-muted">{t("settings.swarm.debounce.description")}</p>
      </SettingsSection>
      <SettingsSection title={t("ledgers.podBudget")} description={t("settings.swarm.budgetNote")} icon={<Gauge size={16} />}>
        {budgets.length === 0 ? (
          <p className="text-[12.5px] text-ink-muted">{t("campus.noPods")}</p>
        ) : (
          <ul className="grid gap-2 md:grid-cols-2">
            {budgets.map((budget) => {
              const pod = snapshot?.projects.find((candidate) => candidate.id === budget.projectId);
              return (
                <li key={budget.projectId} className="flex flex-col gap-1.5 rounded-2xl border-2 border-gold/50 bg-parchment-elevated p-3">
                  <div className="flex items-center gap-2">
                    {pod ? <PodShapeGlyph pod={pod} size={20} showName className="min-w-0 flex-1" /> : null}
                    {budget.pausedByBudget ? <GuildBadge size="sm" tone="rose">{t("ledgers.pausedByBudget")}</GuildBadge> : null}
                  </div>
                  <BudgetMeter label={t("ledgers.turnsThisHour")} value={budget.turnsLastHour} cap={budget.capTurns} text={String(budget.turnsLastHour)} />
                  <BudgetMeter label={t("ledgers.tokensThisHour")} value={budget.tokensLastHour} cap={budget.capTokens} text={compact(budget.tokensLastHour)} />
                  <BudgetMeter label={t("ledgers.spendToday")} value={budget.spendUsdToday} cap={budget.capSpend} text={formatUsd(locale, budget.spendUsdToday)} />
                </li>
              );
            })}
          </ul>
        )}
      </SettingsSection>
    </div>
  );
}
