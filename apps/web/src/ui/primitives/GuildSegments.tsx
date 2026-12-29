import type { KeyboardEvent, ReactElement, ReactNode } from "react";
import { useRef } from "react";

import { cx } from "../lib/cx";
import { radioStep } from "../lib/radioKeys";
import { toneClass } from "../lib/tones";

export interface GuildSegment<T extends string> {
  value: T;
  label: string;
  icon?: ReactNode;
}

export interface GuildSegmentsProps<T extends string> {
  items: readonly GuildSegment<T>[];
  value: T;
  onChange: (value: T) => void;
  disabled?: boolean;
  "aria-label": string;
}

/** A few short choices side by side, so all of them show and one click is enough. */
export function GuildSegments<T extends string>({ items, value, onChange, disabled = false, "aria-label": ariaLabel }: GuildSegmentsProps<T>): ReactElement {
  const groupRef = useRef<HTMLDivElement>(null);
  const focusable = Math.max(items.findIndex((item) => item.value === value), 0);
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const step = radioStep(event.key, focusable, items.length);
    const next = step === null ? undefined : items[step];
    if (step === null || !next || disabled) return;
    event.preventDefault();
    onChange(next.value);
    groupRef.current?.querySelectorAll<HTMLButtonElement>("[role=radio]")[step]?.focus();
  };
  return (
    <div ref={groupRef} role="radiogroup" aria-label={ariaLabel} onKeyDown={onKeyDown} className={cx("pcr-segments", toneClass("gold"))}>
      {items.map((item, index) => (
        <button
          key={item.value}
          type="button"
          role="radio"
          aria-checked={item.value === value}
          tabIndex={index === focusable ? 0 : -1}
          disabled={disabled}
          onClick={() => onChange(item.value)}
          className="pcr-segment"
        >
          {item.icon}
          {item.label}
        </button>
      ))}
    </div>
  );
}
