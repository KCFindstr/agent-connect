import type { CSSProperties, ReactElement, ReactNode } from "react";
import { useRef } from "react";

import { cx } from "../lib/cx";
import type { ToneName } from "../lib/tones";
import { toneClass } from "../lib/tones";
import { freeCut, moveCut, nextCut, snapCut } from "../lib/zoneCuts";

export interface GuildZone {
  /** A named tone, or a paint of its own. */
  tone?: ToneName;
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
  /** Where each handle stops, for those that stop short of `max`. */
  handleMax?: readonly (number | undefined)[];
  /** How far one key press or the smallest drag goes. A value between two steps stays where it is until it is moved. */
  step?: number;
  /** Off when the values stand elsewhere, next to the bar. */
  showValues?: boolean;
  formatValue: (value: number) => string;
  /** Names the handle at this place, lowest first. */
  handleLabel: (index: number) => string;
  disabled?: boolean;
  className?: string;
}

/** Readouts closer than this share of the bar lean away from each other. */
const CROWDED = 0.095;

const KEY_DIRECTION: Readonly<Record<string, 1 | -1>> = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1 };

/** A bar cut into coloured zones, with a handle on every cut. Handles never pass each other. */
export function GuildZones({ values, onChange, zones, min, max, handleMax, step = 1, showValues = true, formatValue, handleLabel, disabled = false, className }: GuildZonesProps): ReactElement {
  const shareOf = (value: number): number => (max > min ? (value - min) / (max - min) : 0);
  const edges = [0, ...values.map(shareOf), 1];
  // Of two handles in one place only the top one can be grabbed, so the way it is pulled decides which of them moves.
  const drag = useRef<{ index: number | null } | null>(null);
  const move = (index: number, wanted: number): void => {
    if (drag.current !== null) drag.current.index ??= freeCut(values, index, wanted);
    const moved = drag.current?.index ?? index;
    const next = moveCut(values, moved, snapCut(values[moved] ?? min, wanted, min, step), min, handleMax?.[moved] ?? max);
    if (next[moved] !== values[moved]) onChange(next);
  };
  return (
    <div className={cx("pcr-zones", !showValues && "pcr-zones--plain", disabled && "opacity-60", className)}>
      <div className="pcr-zones-scale" aria-hidden="true">
        {values.map((value, index) => {
          const at = shareOf(value);
          // Handles in one place share a readout.
          if (!showValues || value === values[index + 1]) return null;
          const before = values[values.indexOf(value) - 1] ?? Number.NEGATIVE_INFINITY;
          const lean = shareOf(values[index + 1] ?? Number.POSITIVE_INFINITY) - at < CROWDED ? -90 : at - shareOf(before) < CROWDED ? -10 : -50;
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
          step="any"
          value={value}
          disabled={disabled}
          aria-label={handleLabel(index)}
          aria-valuetext={formatValue(value)}
          onPointerDown={() => (drag.current = { index: null })}
          onKeyDown={(event) => {
            drag.current = null;
            const direction = KEY_DIRECTION[event.key];
            if (direction === undefined) return;
            event.preventDefault();
            move(index, nextCut(value, direction, min, step));
          }}
          onChange={(event) => move(index, Number(event.target.value))}
          className="pcr-zones-handle"
          // Two handles in one place: the one that can still move away lies on top.
          style={{ zIndex: shareOf(value) > 0.5 ? values.length - index : index + 1 }}
        />
      ))}
    </div>
  );
}
