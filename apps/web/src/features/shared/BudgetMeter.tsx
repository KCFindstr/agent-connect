/** One pod budget reading: a gold gauge against its cap, or the plain value with a "No cap" tag. */
import type { ReactElement, ReactNode } from "react";

import { useI18n } from "../../i18n";
import { GuildBadge, GuildGaugeBar } from "../../ui";

export interface BudgetMeterProps {
  label: string;
  value: number;
  /** `null` = confirmed uncapped; `undefined` = cap omitted by a partial/remote summary. */
  cap: number | null | undefined;
  /** Formatted current value (e.g. `42K`, `$1.20`). */
  text: string;
  icon?: ReactNode;
}

export function BudgetMeter({ label, value, cap, text, icon }: BudgetMeterProps): ReactElement {
  const { t } = useI18n();
  if (cap === null || cap === undefined) {
    return (
      <div className="flex items-center justify-between gap-2 text-[12.5px]">
        <span className="inline-flex min-w-0 items-center gap-1.5 text-ink-soft">
          {icon}
          <span className="truncate">{label}</span>
        </span>
        <span className="flex flex-none items-center gap-1.5">
          <span className="pcr-tabular font-extrabold text-ink">{text}</span>
          <GuildBadge size="sm" tone={cap === undefined ? "gold" : "neutral"} variant="outline">
            {cap === undefined ? t("showcase.budgets.unknown") : t("settings.swarm.uncapped")}
          </GuildBadge>
        </span>
      </div>
    );
  }
  return <GuildGaugeBar size="sm" value={value} max={cap} label={label} icon={icon} valueText={text} tone="gold" />;
}
