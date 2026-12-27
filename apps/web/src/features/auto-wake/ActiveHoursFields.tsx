import type { AutoWakeActiveHours } from "@acr/shared-types";
import type { ReactElement } from "react";

import type { TranslationKey } from "../../i18n";
import { useI18n } from "../../i18n";
import { cx } from "../../ui";
import { formatMinuteOfDay, parseMinuteOfDay } from "./autoWakeModel";

const WEEKDAY_KEYS: readonly { day: number; key: TranslationKey }[] = [
  { day: 1, key: "autoWake.weekday.1" },
  { day: 2, key: "autoWake.weekday.2" },
  { day: 3, key: "autoWake.weekday.3" },
  { day: 4, key: "autoWake.weekday.4" },
  { day: 5, key: "autoWake.weekday.5" },
  { day: 6, key: "autoWake.weekday.6" },
  { day: 7, key: "autoWake.weekday.7" },
] as const;

export interface ActiveHoursFieldsProps {
  value: AutoWakeActiveHours;
  disabled?: boolean;
  onChange: (next: AutoWakeActiveHours) => void;
}

export function ActiveHoursFields({ value, disabled = false, onChange }: ActiveHoursFieldsProps): ReactElement {
  const { t } = useI18n();
  const invalidRange = value.startMinute === value.endMinute;

  const updateTime = (field: "startMinute" | "endMinute", raw: string): void => {
    const parsed = parseMinuteOfDay(raw);
    if (parsed === null) return;
    const next: AutoWakeActiveHours = { ...value, [field]: parsed };
    if (next.startMinute === next.endMinute) return;
    onChange(next);
  };

  const toggleWeekday = (day: number): void => {
    if (disabled) return;
    const exists = value.weekdays.includes(day);
    if (exists && value.weekdays.length <= 1) return;
    const weekdays = exists
      ? value.weekdays.filter((d) => d !== day)
      : [...value.weekdays, day].sort((a, b) => a - b);
    onChange({ ...value, weekdays });
  };

  return (
    <div className="flex flex-col gap-2 rounded-xl border border-gold/45 bg-vellum/60 p-2.5">
      <div className="flex flex-wrap items-center gap-2 text-[12px] text-ink-soft">
        <label className="flex items-center gap-1.5">
          <span>{t("autoWake.activeHours.start")}</span>
          <input
            type="time"
            disabled={disabled}
            value={formatMinuteOfDay(value.startMinute)}
            onChange={(event) => updateTime("startMinute", event.target.value)}
            className="rounded-lg border border-gold/60 bg-parchment px-2 py-1 text-[12px] tabular-nums text-ink outline-none focus:border-lavender-deep disabled:cursor-not-allowed disabled:opacity-60"
          />
        </label>
        <label className="flex items-center gap-1.5">
          <span>{t("autoWake.activeHours.end")}</span>
          <input
            type="time"
            disabled={disabled}
            value={formatMinuteOfDay(value.endMinute)}
            onChange={(event) => updateTime("endMinute", event.target.value)}
            className="rounded-lg border border-gold/60 bg-parchment px-2 py-1 text-[12px] tabular-nums text-ink outline-none focus:border-lavender-deep disabled:cursor-not-allowed disabled:opacity-60"
          />
        </label>
        <span className="text-[11px] text-ink-muted">{t("autoWake.activeHours.localTime")}</span>
      </div>
      <div className="flex flex-wrap gap-1" role="group" aria-label={t("autoWake.activeHours.weekdays")}>
        {WEEKDAY_KEYS.map(({ day, key }) => {
          const active = value.weekdays.includes(day);
          return (
            <button
              key={day}
              type="button"
              disabled={disabled || (active && value.weekdays.length <= 1)}
              aria-pressed={active}
              onClick={() => toggleWeekday(day)}
              className={cx(
                "rounded-lg border px-2 py-0.5 text-[11.5px] font-medium transition-colors",
                active
                  ? "border-lavender-deep/60 bg-lavender/20 text-ink"
                  : "border-gold/45 bg-parchment text-ink-muted hover:text-ink",
                disabled && "cursor-not-allowed opacity-55",
              )}
            >
              {t(key)}
            </button>
          );
        })}
      </div>
      {invalidRange ? (
        <p className="text-[11px] text-rose-deep">{t("autoWake.activeHours.invalid")}</p>
      ) : null}
    </div>
  );
}
