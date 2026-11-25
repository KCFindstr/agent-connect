import type { ReactElement, ReactNode } from "react";
import { useId } from "react";

import { useI18n } from "../../i18n";
import { cx } from "../lib/cx";
import type { JewelTone } from "../lib/tones";
import { toneClass } from "../lib/tones";

export interface GaugeThresholds {
  /** Fill ratio (0–1) at which the bar turns amber. */
  warn: number;
  /** Fill ratio (0–1) at which the bar turns rose and pulses. */
  danger: number;
}

export const DEFAULT_GAUGE_THRESHOLDS: GaugeThresholds = { warn: 0.75, danger: 0.9 };

type GaugeLevel = "normal" | "warn" | "danger";

function resolveLevel(ratio: number | null, thresholds: GaugeThresholds | null): GaugeLevel {
  if (ratio === null || thresholds === null) return "normal";
  if (ratio >= thresholds.danger) return "danger";
  if (ratio >= thresholds.warn) return "warn";
  return "normal";
}

const LEVEL_TONE: Readonly<Record<Exclude<GaugeLevel, "normal">, JewelTone>> = {
  warn: "gold",
  danger: "rose",
};

export interface GuildGaugeBarProps {
  /** Current value; `null` renders an "unknown / unavailable" striped track. */
  value: number | null;
  max?: number;
  label?: ReactNode;
  /** Overrides the default percentage readout (e.g. "42k / 200k"). */
  valueText?: string;
  tone?: JewelTone;
  /** Number of segments; draws `segments - 1` tick marks. */
  segments?: number;
  /** Ascending warning thresholds; `null` disables threshold colouring. */
  thresholds?: GaugeThresholds | null;
  size?: "sm" | "md" | "lg";
  showReadout?: boolean;
  /** Desaturate for stale / estimated data. */
  dimmed?: boolean;
  icon?: ReactNode;
  className?: string;
  "aria-label"?: string;
}

/** Segmented glossy HP/MP-style gauge for quotas, context fill, and pod spend caps. */
export function GuildGaugeBar({
  value,
  max = 1,
  label,
  valueText,
  tone = "sky",
  segments = 0,
  thresholds = DEFAULT_GAUGE_THRESHOLDS,
  size = "md",
  showReadout = true,
  dimmed = false,
  icon,
  className,
  "aria-label": ariaLabel,
}: GuildGaugeBarProps): ReactElement {
  const { t } = useI18n();
  const labelId = useId();
  const ratio = value === null || max <= 0 ? null : Math.min(Math.max(value / max, 0), 1);
  const level = resolveLevel(ratio, thresholds);
  const effectiveTone = level === "normal" ? tone : LEVEL_TONE[level];
  const readout =
    valueText ??
    (ratio === null ? t("gauge.noData") : t("common.percent", { value: Math.round(ratio * 100) }));
  const ticks =
    segments > 1 ? Array.from({ length: segments - 1 }, (_, index) => (index + 1) / segments) : [];
  const labelVisible = showReadout && label !== undefined;

  return (
    <div
      className={cx(
        "pcr-gauge",
        size !== "md" && `pcr-gauge--${size}`,
        toneClass(effectiveTone),
        ratio === null && "pcr-gauge--unknown",
        level === "danger" && "pcr-gauge--danger",
        dimmed && "pcr-gauge--dimmed",
        className,
      )}
    >
      {showReadout ? (
        <div className="pcr-gauge-readout">
          <span id={labelId} className="inline-flex min-w-0 items-center gap-1.5 truncate">
            {icon}
            {label}
          </span>
          <span className="pcr-gauge-value">{readout}</span>
        </div>
      ) : null}
      <div
        className="pcr-gauge-track"
        role="progressbar"
        aria-labelledby={labelVisible ? labelId : undefined}
        aria-label={labelVisible ? undefined : ariaLabel ?? (typeof label === "string" ? label : undefined)}
        aria-valuemin={0}
        aria-valuemax={max}
        aria-valuenow={ratio === null ? undefined : (value ?? undefined)}
        aria-valuetext={readout}
      >
        {ratio !== null && ratio > 0 ? (
          <div className="pcr-gauge-fill" style={{ width: `max(${ratio * 100}%, var(--gauge-h))` }} />
        ) : null}
        {ticks.map((position) => (
          <span
            key={position}
            className="pcr-gauge-tick"
            style={{ left: `${position * 100}%` }}
            aria-hidden="true"
          />
        ))}
      </div>
    </div>
  );
}
