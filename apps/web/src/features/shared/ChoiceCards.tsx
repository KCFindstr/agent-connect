/** Choices as cards: a picture on top, or a glyph beside the name. */
import type { KeyboardEvent, ReactElement, ReactNode } from "react";
import { useRef } from "react";

import { cx, radioStep } from "../../ui";

export interface ChoiceCard<T extends string> {
  value: T;
  title: string;
  description?: string | null;
  /** Fills the top of the card, edge to edge. */
  preview?: ReactNode;
  icon?: ReactNode;
}

export interface ChoiceCardsProps<T extends string> {
  label: string;
  value: T;
  choices: readonly ChoiceCard<T>[];
  disabled?: boolean;
  onChange: (value: T) => void;
}

export function ChoiceCards<T extends string>({ label, value, choices, disabled = false, onChange }: ChoiceCardsProps<T>): ReactElement {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    const step = radioStep(event.key, index, choices.length);
    const choice = step === null ? undefined : choices[step];
    if (step === null || !choice) return;
    event.preventDefault();
    onChange(choice.value);
    refs.current[step]?.focus();
  };
  return (
    <div role="radiogroup" aria-label={label} className={cx("grid gap-2 sm:grid-cols-[repeat(auto-fit,minmax(9rem,1fr))]", choices.every(({ description }) => !description) && "grid-cols-[repeat(auto-fit,minmax(5.5rem,1fr))]")}>
      {choices.map(({ value: choice, title, description, preview, icon }, index) => {
        const selected = choice === value;
        return (
          <button
            key={choice}
            ref={(el) => {
              refs.current[index] = el;
            }}
            type="button"
            role="radio"
            aria-checked={selected}
            tabIndex={selected ? 0 : -1}
            disabled={disabled}
            onClick={() => onChange(choice)}
            onKeyDown={(event) => onKeyDown(event, index)}
            className={cx(
              "flex flex-col overflow-hidden rounded-2xl border-[3px] bg-parchment-elevated text-start transition-transform disabled:cursor-not-allowed disabled:opacity-60",
              selected ? "scale-[1.02] border-sky shadow-md" : "border-gold/40 enabled:hover:-translate-y-0.5",
            )}
          >
            {preview}
            <span className="flex min-w-0 flex-col gap-1 px-2.5 py-2">
              <span className="flex min-w-0 items-center gap-2">
                {icon ? (
                  <span aria-hidden="true" className={cx("grid size-7 flex-none place-items-center rounded-pill", selected ? "bg-sky/18 text-sky-deep" : "bg-vellum text-ink-soft")}>
                    {icon}
                  </span>
                ) : null}
                <span className="pcr-display min-w-0 text-[13.5px] text-ink">{title}</span>
              </span>
              {description ? <span className="text-[11.5px] leading-snug text-ink-muted">{description}</span> : null}
            </span>
          </button>
        );
      })}
    </div>
  );
}
