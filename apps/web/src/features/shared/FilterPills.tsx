/** Filter pills with counts, on one row that scrolls sideways: single-select (radio group) and multi-select. */
import type { KeyboardEvent, ReactElement, ReactNode, Ref } from "react";
import { useRef } from "react";

import type { ShapeKind, ToneName } from "../../ui";
import { CountBubble, ScrollStrip, ShapeGlyph, cx, toneClass } from "../../ui";

export interface FilterPillItem<T extends string> {
  id: T;
  label: ReactNode;
  count?: number;
  tone?: ToneName;
  shape?: ShapeKind;
  /** Decorative glyph or portrait, instead of `shape`. */
  icon?: ReactNode;
}

interface FilterPillsBaseProps<T extends string> {
  items: readonly FilterPillItem<T>[];
  "aria-label": string;
  className?: string;
}

export interface FilterPillsProps<T extends string> extends FilterPillsBaseProps<T> {
  value: T;
  onChange: (id: T) => void;
}

export interface MultiFilterPillsProps<T extends string> extends FilterPillsBaseProps<T> {
  selectedIds: ReadonlySet<T>;
  onToggle: (id: T) => void;
}

/** The padding keeps focus rings whole; the negative margin takes it back from the layout. */
const STRIP_CLASS = "-m-1 max-w-[calc(100%+0.5rem)] gap-1.5 p-1";

interface PillProps<T extends string> {
  item: FilterPillItem<T>;
  selected: boolean;
  onSelect: (id: T) => void;
  /** A radio of the group, or a toggle of its own. */
  radio?: { ref: Ref<HTMLButtonElement> };
}

function Pill<T extends string>({ item, selected, onSelect, radio }: PillProps<T>): ReactElement {
  return (
    <button
      ref={radio?.ref}
      type="button"
      {...(radio ? { role: "radio", "aria-checked": selected, tabIndex: selected ? 0 : -1 } : { "aria-pressed": selected })}
      onClick={() => onSelect(item.id)}
      className={cx(
        "pcr-filter-pill inline-flex flex-none cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-pill border-2 px-2.5 py-1 text-[12px] font-extrabold leading-[1.2] transition-colors",
        toneClass(item.tone ?? "gold"),
        selected
          ? item.tone === "neutral"
            ? "border-ink-soft bg-ink/10 text-ink"
            : "border-[var(--tone)] bg-[var(--tone)]/15 text-ink"
          : "border-gold/40 bg-parchment-elevated text-ink-soft hover:bg-vellum",
      )}
    >
      {item.icon ? (
        <span aria-hidden="true" className="inline-flex flex-none">
          {item.icon}
        </span>
      ) : item.shape ? (
        <ShapeGlyph shape={item.shape} size={11} />
      ) : null}
      {item.label}
      {item.count != null && item.count > 0 ? <CountBubble count={item.count} /> : null}
    </button>
  );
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
    <ScrollStrip role="radiogroup" aria-label={ariaLabel} onKeyDown={onKeyDown} className={cx(STRIP_CLASS, className)}>
      {items.map((item) => (
        <Pill
          key={item.id}
          item={item}
          selected={item.id === value}
          onSelect={onChange}
          radio={{
            ref: (node) => {
              if (node) refs.current.set(item.id, node);
              else refs.current.delete(item.id);
            },
          }}
        />
      ))}
    </ScrollStrip>
  );
}

/** Each pill toggles on its own (e.g. quest status filters, where "All" resets the others). */
export function MultiFilterPills<T extends string>({ items, selectedIds, onToggle, "aria-label": ariaLabel, className }: MultiFilterPillsProps<T>): ReactElement {
  return (
    <ScrollStrip role="group" aria-label={ariaLabel} className={cx(STRIP_CLASS, className)}>
      {items.map((item) => (
        <Pill key={item.id} item={item} selected={selectedIds.has(item.id)} onSelect={onToggle} />
      ))}
    </ScrollStrip>
  );
}
