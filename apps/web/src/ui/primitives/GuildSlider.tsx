import type { CSSProperties, ReactElement, ReactNode } from "react";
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
  /** Visible + announced readout (e.g. "30s"); defaults to the normalized value. */
  valueText?: string;
  /** Formats the normalized/clamped value for both the visible readout and `aria-valuetext`. */
  formatValue?: (normalizedValue: number) => string;
  /** Small captions under the track ends. */
  minLabel?: string;
  maxLabel?: string;
  tone?: JewelTone;
  disabled?: boolean;
  className?: string;
  "aria-label"?: string;
  "aria-describedby"?: string;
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
  formatValue,
  minLabel,
  maxLabel,
  tone = "sky",
  disabled = false,
  className,
  "aria-label": ariaLabel,
  "aria-describedby": ariaDescribedBy,
}: GuildSliderProps): ReactElement {
  const inputId = useId();
  const safeMin = Number.isFinite(min) ? min : 0;
  const rawMax = Number.isFinite(max) ? max : safeMin;
  const safeMax = rawMax >= safeMin ? rawMax : safeMin;
  const safeValue = Number.isFinite(value) ? Math.min(safeMax, Math.max(safeMin, value)) : safeMin;
  const readout = formatValue ? formatValue(safeValue) : (valueText ?? String(safeValue));
  // Use direct span when finite (preserves tiny subnormal ranges); halve only when `safeMax - safeMin` overflows Infinity.
  const directSpan = safeMax - safeMin;
  const pct =
    directSpan > 0 && Number.isFinite(directSpan)
      ? Math.min(100, Math.max(0, ((safeValue - safeMin) / directSpan) * 100))
      : safeMax > safeMin
        ? Math.min(100, Math.max(0, ((safeValue / 2 - safeMin / 2) / (safeMax / 2 - safeMin / 2)) * 100))
        : 0;
  const trackStyle = { "--slider-pct": `${pct}%` } as CSSProperties;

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
        min={safeMin}
        max={safeMax}
        step={step}
        value={safeValue}
        disabled={disabled}
        aria-label={label !== undefined ? undefined : ariaLabel}
        aria-describedby={ariaDescribedBy}
        aria-valuetext={readout}
        onChange={(event) => onChange(Number(event.target.value))}
        style={trackStyle}
        className="pcr-slider"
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
