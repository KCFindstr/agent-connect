/** Compact radiogroup of filter pills with counts and roving ←/→ focus (channel / status filters). */
import type { KeyboardEvent, ReactElement, ReactNode } from "react";
import { useRef } from "react";

import type { ShapeKind, ToneName } from "../../ui";
import { CountBubble, ShapeGlyph, cx, toneClass } from "../../ui";

export interface FilterPillItem<T extends string> {
  id: T;
  label: ReactNode;
  count?: number;
  tone?: ToneName;
  shape?: ShapeKind;
}

export interface FilterPillsProps<T extends string> {
  items: readonly FilterPillItem<T>[];
  value: T;
  onChange: (id: T) => void;
  "aria-label": string;
  className?: string;
}

export function FilterPills<T extends string>({ items, value, onChange, "aria-label": ariaLabel, className }: FilterPillsProps<T>): ReactElement {
  const refs = useRef(new Map<T, HTMLButtonElement>());

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (step === 0 || items.length === 0) return;
    event.preventDefault();
    const current = Math.max(items.findIndex((item) => item.id === value), 0);
    const next = items[(current + step + items.length) % items.length];
    if (!next) return;
    onChange(next.id);
    refs.current.get(next.id)?.focus();
  };

  return (
    <div role="radiogroup" aria-label={ariaLabel} onKeyDown={onKeyDown} className={cx("pcr-no-scrollbar flex flex-none gap-1.5 overflow-x-auto", className)}>
      {items.map((item) => {
        const selected = item.id === value;
        return (
          <button
            key={item.id}
            ref={(node) => {
              if (node) refs.current.set(item.id, node);
              else refs.current.delete(item.id);
            }}
            type="button"
            role="radio"
            aria-checked={selected}
            tabIndex={selected ? 0 : -1}
            onClick={() => onChange(item.id)}
            className={cx(
              "inline-flex flex-none items-center gap-1.5 rounded-full border-2 px-2.5 py-1 text-[12px] font-extrabold transition-colors",
              toneClass(item.tone ?? "gold"),
              selected ? "border-[var(--tone)] bg-[var(--tone)]/15 text-ink" : "border-gold/40 bg-parchment-elevated text-ink-soft hover:bg-vellum",
            )}
          >
            {item.shape ? <ShapeGlyph shape={item.shape} size={11} /> : null}
            {item.label}
            {item.count != null && item.count > 0 ? <CountBubble count={item.count} /> : null}
          </button>
        );
      })}
    </div>
  );
}
