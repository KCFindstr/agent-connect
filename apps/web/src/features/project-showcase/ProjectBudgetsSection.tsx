/**
 * Workspace budget gauges (hourly turns, hourly tokens, daily USD spend) against the project's saved
 * caps, with compact cap editors: a number sets the limit, blank means unlimited (sent as `null`).
 */
import type { ProjectPod } from "@acr/shared-types";
import { Coins, Gauge, Hourglass, RotateCcw, Save, Zap } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { useState } from "react";

import { useImeGuard } from "../../hooks";
import type { TranslationKey } from "../../i18n";
import { useI18n } from "../../i18n";
import { hasProjectChanges } from "../../services";
import { projectSavingKey, useGuildStore } from "../../stores";
import { GuildButton, GuildTextField, pushToast } from "../../ui";
import { BudgetMeter } from "../shared/BudgetMeter";
import { formatUsd, useFormatters } from "../shared/format";
import type { CapClearSet, CapDrafts, CapField } from "./projectDrafts";
import { CAP_FIELDS, NO_CLEARED_CAPS, capDraftsOf, capsPatch, parseCap } from "./projectDrafts";
import type { ProjectMetrics } from "./projectMetrics";
import { ShowcaseSection } from "./ShowcaseSection";

interface CapMeta {
  labelKey: TranslationKey;
  icon: ReactNode;
  inputMode: "numeric" | "decimal";
}

const CAP_META: Readonly<Record<CapField, CapMeta>> = {
  maxTurnsPerHour: { labelKey: "showcase.budgets.turns", icon: <Hourglass size={13} />, inputMode: "numeric" },
  maxTokensPerHour: { labelKey: "showcase.budgets.tokens", icon: <Zap size={13} />, inputMode: "numeric" },
  maxSpendUsdPerDay: { labelKey: "showcase.budgets.spend", icon: <Coins size={13} />, inputMode: "decimal" },
};

export function ProjectBudgetsSection({ pod, metrics }: { pod: ProjectPod; metrics: ProjectMetrics }): ReactElement {
  const { t, locale } = useI18n();
  const { compact } = useFormatters();
  const updateProject = useGuildStore((state) => state.updateProject);
  const editable = useGuildStore((state) => state.capabilities.projectEdit);
  const sessionGen = useGuildStore((state) => state.sessionGen);
  const confirmedEpoch = useGuildStore((state) => state.confirmedEpoch);
  const savingKey = projectSavingKey(sessionGen, confirmedEpoch, pod.id);
  const savingProject = useGuildStore((state) => (state.savingProjectCounts[savingKey] ?? 0) > 0);
  const [drafts, setDrafts] = useState<CapDrafts>(() => capDraftsOf(pod));
  const [cleared, setCleared] = useState<CapClearSet>(NO_CLEARED_CAPS);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const localBusy = busyKey === savingKey;
  const busy = localBusy || savingProject;
  const ime = useImeGuard();
  const patch = capsPatch(pod, drafts, cleared);
  const dirty = patch !== null && hasProjectChanges(patch);

  const used: Readonly<Record<CapField, number>> = {
    maxTurnsPerHour: metrics.workspace.turnsThisHour,
    maxTokensPerHour: metrics.usage.tokensLastHour,
    maxSpendUsdPerDay: metrics.workspace.spendTodayUsd,
  };
  const format: Readonly<Record<CapField, (value: number) => string>> = {
    maxTurnsPerHour: (value) => new Intl.NumberFormat(locale).format(value),
    maxTokensPerHour: compact,
    maxSpendUsdPerDay: (value) => formatUsd(locale, value),
  };

  const save = async (): Promise<void> => {
    if (!patch || !dirty || busy) return;
    const submittedKey = savingKey;
    setBusyKey(submittedKey);
    const updated = await updateProject(patch);
    setBusyKey((current) => (current === submittedKey ? null : current));
    if (updated) {
      setCleared(NO_CLEARED_CAPS);
      pushToast({ tone: "success", title: t("showcase.budgets.saved") });
    }
  };

  return (
    <ShowcaseSection title={t("showcase.budgets.title")} icon={<Gauge size={16} />} description={t("showcase.budgets.description")}>
      <form className="flex flex-col gap-3" {...ime.compositionHandlers} onSubmit={ime.guardSubmit(() => void save())}>
        <fieldset disabled={!editable || busy} className="flex min-w-0 flex-col gap-3">
          {CAP_FIELDS.map((field) => {
            const meta = CAP_META[field];
            const label = t(meta.labelKey);
            const cap = pod[field];
            const value = used[field];
            const text = cap == null ? format[field](value) : t("showcase.budgets.ofCap", { value: format[field](value), cap: format[field](cap) });
            const invalid = parseCap(field, drafts[field]) === undefined;
            const unknownCap = cap === undefined;
            const stagedClear = unknownCap && cleared[field] && !drafts[field].trim();
            return (
              <div key={field} className="grid items-end gap-2 sm:grid-cols-[minmax(0,1fr)_9.5rem]">
                <BudgetMeter label={label} value={value} cap={cap} text={text} icon={meta.icon} />
                <div className="flex flex-col gap-1">
                  <GuildTextField
                    size="sm"
                    mono
                    inputMode={meta.inputMode}
                    label={<span className="text-[12px]">{t("showcase.budgets.cap", { metric: label })}</span>}
                    placeholder={
                      stagedClear
                        ? t("showcase.budgets.clearing")
                        : unknownCap
                          ? t("showcase.budgets.unknown")
                          : t("settings.swarm.uncapped")
                    }
                    value={drafts[field]}
                    onValueChange={(next) => {
                      setDrafts((current) => ({ ...current, [field]: next }));
                      if (next.trim() !== "") setCleared((current) => ({ ...current, [field]: false }));
                    }}
                    error={invalid ? t("showcase.budgets.invalid") : null}
                    fieldClassName="text-end"
                  />
                  {unknownCap ? (
                    <GuildButton
                      size="xs"
                      variant={stagedClear ? "gold" : "ghost"}
                      onClick={() => {
                        setDrafts((current) => ({ ...current, [field]: "" }));
                        setCleared((current) => ({ ...current, [field]: !current[field] }));
                      }}
                    >
                      {stagedClear ? t("showcase.budgets.clearing") : t("showcase.budgets.clear")}
                    </GuildButton>
                  ) : null}
                </div>
              </div>
            );
          })}
        </fieldset>
        <div className="flex justify-end gap-2">
          <GuildButton
            size="sm"
            variant="ghost"
            leadingIcon={<RotateCcw />}
            disabled={busy || hasNoEdits(pod, drafts, cleared)}
            onClick={() => {
              setDrafts(capDraftsOf(pod));
              setCleared(NO_CLEARED_CAPS);
            }}
          >
            {t("showcase.identity.reset")}
          </GuildButton>
          <GuildButton type="submit" size="sm" variant="gold" leadingIcon={<Save />} loading={busy} disabled={!editable || !dirty}>
            {t("showcase.budgets.save")}
          </GuildButton>
        </div>
      </form>
    </ShowcaseSection>
  );
}

/** Reset is offered whenever the drafts or explicit clears differ from the saved caps. */
function hasNoEdits(pod: ProjectPod, drafts: CapDrafts, cleared: CapClearSet): boolean {
  const saved = capDraftsOf(pod);
  return CAP_FIELDS.every((field) => drafts[field].trim() === saved[field] && !cleared[field]);
}
