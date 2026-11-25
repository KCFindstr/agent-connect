import type { ReactElement, ReactNode } from "react";
import { useId } from "react";

import { cx } from "../lib/cx";
import type { JewelTone } from "../lib/tones";
import { toneClass } from "../lib/tones";

export interface GuildSliderProps {
  value: number;
  min: number;
  max: number;
  step?: number;
  onChange: (value: number) => void;
  label?: ReactNode;
  /** Visible + announced readout (e.g. "30s"); defaults to the raw value. */
  valueText?: string;
  /** Small captions under the track ends. */
  minLabel?: string;
  maxLabel?: string;
  tone?: JewelTone;
  disabled?: boolean;
  className?: string;
  "aria-label"?: string;
}

/** Native range input (full keyboard + screen-reader support) dressed in a jewel tone. */
export function GuildSlider({
  value,
  min,
  max,
  step = 1,
  onChange,
  label,
  valueText,
  minLabel,
  maxLabel,
  tone = "sky",
  disabled = false,
  className,
  "aria-label": ariaLabel,
}: GuildSliderProps): ReactElement {
  const inputId = useId();
  const readout = valueText ?? String(value);

  return (
    <div className={cx("flex min-w-0 flex-col gap-1", toneClass(tone), disabled && "opacity-60", className)}>
      {label !== undefined ? (
        <div className="flex items-center justify-between gap-3">
          <label htmlFor={inputId} className="pcr-display text-[13px] text-ink-soft">
            {label}
          </label>
          <span className="pcr-tabular rounded-full bg-[var(--tone)]/15 px-2 py-0.5 text-[12px] font-extrabold text-ink">{readout}</span>
        </div>
      ) : null}
      <input
        id={inputId}
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        aria-label={label !== undefined ? undefined : ariaLabel}
        aria-valuetext={readout}
        onChange={(event) => onChange(Number(event.target.value))}
        className="h-2 w-full cursor-pointer accent-[var(--tone)] disabled:cursor-not-allowed"
      />
      {minLabel || maxLabel ? (
        <div className="flex justify-between text-[11px] font-bold text-ink-muted" aria-hidden="true">
          <span>{minLabel}</span>
          <span>{maxLabel}</span>
        </div>
      ) : null}
    </div>
  );
}
