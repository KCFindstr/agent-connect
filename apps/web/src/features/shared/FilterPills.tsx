/** Compact filter pill groups (single-select radiogroup & multi-select toggle group) with counts. */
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

export interface MultiFilterPillsProps<T extends string> {
  items: readonly FilterPillItem<T>[];
  selectedIds: ReadonlySet<T>;
  onToggle: (id: T) => void;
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
    <div role="radiogroup" aria-label={ariaLabel} onKeyDown={onKeyDown} className={cx("flex flex-wrap gap-1.5", className)}>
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
              "inline-flex flex-none items-center justify-center gap-1.5 rounded-full border-2 px-2.5 py-1 text-[12px] font-extrabold leading-[1.2] transition-colors",
              toneClass(item.tone ?? "gold"),
              selected
                ? item.tone === "neutral"
                  ? "border-ink-soft bg-ink/10 text-ink"
                  : "border-[var(--tone)] bg-[var(--tone)]/15 text-ink"
                : "border-gold/40 bg-parchment-elevated text-ink-soft hover:bg-vellum",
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

/** Multi-select toggle pill bar (e.g. quest status filters where "All" resets and statuses multi-toggle). */
export function MultiFilterPills<T extends string>({
  items,
  selectedIds,
  onToggle,
  "aria-label": ariaLabel,
  className,
}: MultiFilterPillsProps<T>): ReactElement {
  return (
    <div role="group" aria-label={ariaLabel} className={cx("flex flex-wrap gap-1.5", className)}>
      {items.map((item) => {
        const selected = selectedIds.has(item.id);
        return (
          <button
            key={item.id}
            type="button"
            aria-pressed={selected}
            onClick={() => onToggle(item.id)}
            className={cx(
              "inline-flex flex-none cursor-pointer items-center justify-center gap-1.5 rounded-full border-2 px-2.5 py-1 text-[12px] font-extrabold leading-[1.2] transition-colors",
              toneClass(item.tone ?? "gold"),
              selected
                ? item.tone === "neutral"
                  ? "border-ink-soft bg-ink/10 text-ink"
                  : "border-[var(--tone)] bg-[var(--tone)]/15 text-ink"
                : "border-gold/40 bg-parchment-elevated text-ink-soft hover:bg-vellum",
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
