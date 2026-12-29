import type { CSSProperties, ReactElement, ReactNode } from "react";

import { cx } from "../lib/cx";
import type { JewelTone } from "../lib/tones";
import { toneClass } from "../lib/tones";

export interface GuildZone {
  /** A jewel tone, or a paint of its own. */
  tone?: JewelTone;
  paint?: CSSProperties;
  icon?: ReactNode;
}

export interface GuildZonesProps {
  /** Where one zone ends and the next begins, lowest first. */
  values: readonly number[];
  onChange: (values: number[]) => void;
  /** One more than there are values. */
  zones: readonly GuildZone[];
  min: number;
  max: number;
  step?: number;
  formatValue: (value: number) => string;
  /** Names the handle at this place, lowest first. */
  handleLabel: (index: number) => string;
  disabled?: boolean;
  className?: string;
}

/** Readouts closer than this share of the bar lean away from each other. */
const CROWDED = 0.07;

/** A bar cut into coloured zones, with a handle on every cut. Handles never pass each other. */
export function GuildZones({ values, onChange, zones, min, max, step = 1, formatValue, handleLabel, disabled = false, className }: GuildZonesProps): ReactElement {
  const shareOf = (value: number): number => (max > min ? (value - min) / (max - min) : 0);
  const edges = [0, ...values.map(shareOf), 1];
  const move = (index: number, wanted: number): void => {
    const next = Math.min(values[index + 1] ?? max, Math.max(values[index - 1] ?? min, wanted));
    if (next !== values[index]) onChange(values.map((value, at) => (at === index ? next : value)));
  };
  return (
    <div className={cx("pcr-zones", disabled && "opacity-60", className)}>
      <div className="pcr-zones-scale" aria-hidden="true">
        {values.map((value, index) => {
          const at = shareOf(value);
          const lean = shareOf(values[index + 1] ?? Number.POSITIVE_INFINITY) - at < CROWDED ? -90 : at - shareOf(values[index - 1] ?? Number.NEGATIVE_INFINITY) < CROWDED ? -10 : -50;
          return (
            <span key={index} className="pcr-zones-value" style={{ left: `${at * 100}%`, transform: `translateX(${lean}%)` }}>
              {formatValue(value)}
            </span>
          );
        })}
        <div className="pcr-zones-bar">
          {zones.map((zone, index) => (
            <span key={index} className={cx("pcr-zones-part", zone.tone && toneClass(zone.tone))} style={{ width: `${((edges[index + 1] ?? 1) - (edges[index] ?? 0)) * 100}%`, ...zone.paint }}>
              {zone.icon}
            </span>
          ))}
        </div>
      </div>
      {values.map((value, index) => (
        <input
          key={index}
          type="range"
          min={min}
          max={max}
          step={step}
          value={value}
          disabled={disabled}
          aria-label={handleLabel(index)}
          aria-valuetext={formatValue(value)}
          onChange={(event) => move(index, Number(event.target.value))}
          className="pcr-zones-handle"
          // Two handles in one place: the one that can still move away lies on top.
          style={{ zIndex: shareOf(value) > 0.5 ? values.length - index : index + 1 }}
        />
      ))}
    </div>
  );
}
