/** Choices as a row of badges, for levels and modes that have a glyph or a colour of their own. */
import type { KeyboardEvent, ReactElement, ReactNode } from "react";
import { useRef } from "react";

import type { ToneName } from "../../ui";
import { cx, radioStep, toneClass } from "../../ui";

export interface ChoiceChip<T extends string> {
  value: T;
  label: string;
  /** The badge is outlined in this tone; a neutral one turns gold once chosen. */
  tone?: ToneName;
  glyph?: (selected: boolean) => ReactNode;
  className?: string;
}

export interface ChoiceChipsProps<T extends string> {
  items: readonly ChoiceChip<T>[];
  value: T;
  onChange: (value: T) => void;
  disabled?: boolean;
  /** Pushes the chips to the end of the row they wrap in. */
  end?: boolean;
  "aria-label"?: string;
  "aria-labelledby"?: string;
}

export function ChoiceChips<T extends string>({ items, value, onChange, disabled = false, end = false, "aria-label": ariaLabel, "aria-labelledby": labelledBy }: ChoiceChipsProps<T>): ReactElement {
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
    <div ref={groupRef} role="radiogroup" aria-label={ariaLabel} aria-labelledby={labelledBy} onKeyDown={onKeyDown} className={cx("flex min-w-0 flex-wrap gap-1.5 py-1", end && "justify-end")}>
      {items.map(({ value: choice, label, tone = "neutral", glyph, className }, index) => {
        const selected = choice === value;
        return (
          <button
            key={choice}
            type="button"
            role="radio"
            aria-checked={selected}
            tabIndex={index === focusable ? 0 : -1}
            disabled={disabled}
            onClick={() => onChange(choice)}
            className={cx("pcr-badge disabled:cursor-not-allowed disabled:opacity-55", toneClass(selected && tone === "neutral" ? "gold" : tone), selected ? "pcr-badge--solid pcr-text-outline" : "pcr-badge--outline", className)}
          >
            {glyph?.(selected)}
            {label}
          </button>
        );
      })}
    </div>
  );
}
