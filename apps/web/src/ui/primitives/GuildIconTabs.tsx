import type { LucideIcon } from "lucide-react";
import type { KeyboardEvent, ReactElement } from "react";
import { useRef } from "react";

import { cx } from "../lib/cx";

export interface GuildIconTabItem<T extends string> {
  id: T;
  /** Accessible name and tooltip. */
  label: string;
  icon: LucideIcon;
  /** Small count on the icon's corner (hidden when 0). */
  count?: number;
}

export interface GuildIconTabsProps<T extends string> {
  items: readonly GuildIconTabItem<T>[];
  /** Selected tab, or `null` when the current view is none of these. */
  value: T | null;
  onChange: (id: T) => void;
  className?: string;
  "aria-label": string;
}

/** Icon-only segmented tabs for a one-row header, with roving focus (←/→/Home/End). */
export function GuildIconTabs<T extends string>({ items, value, onChange, className, "aria-label": ariaLabel }: GuildIconTabsProps<T>): ReactElement {
  const listRef = useRef<HTMLDivElement>(null);
  const selectedIndex = items.findIndex((item) => item.id === value);
  const focusableIndex = Math.max(selectedIndex, 0);

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const count = items.length;
    const targets: Partial<Record<string, number>> = {
      ArrowRight: (focusableIndex + 1) % count,
      ArrowLeft: (focusableIndex - 1 + count) % count,
      Home: 0,
      End: count - 1,
    };
    const index = targets[event.key];
    const next = index === undefined ? undefined : items[index];
    if (index === undefined || !next) return;
    event.preventDefault();
    listRef.current?.querySelectorAll<HTMLButtonElement>("[role='tab']")[index]?.focus({ preventScroll: true });
    onChange(next.id);
  };

  return (
    <div
      ref={listRef}
      role="tablist"
      aria-label={ariaLabel}
      aria-orientation="horizontal"
      onKeyDown={handleKeyDown}
      className={cx("flex flex-none items-center gap-px rounded-lg border border-gold/45 bg-vellum/50 p-0.5", className)}
    >
      {items.map(({ id, label, icon: Icon, count = 0 }, index) => {
        const selected = index === selectedIndex;
        return (
          <button
            key={id}
            type="button"
            role="tab"
            aria-label={label}
            title={label}
            aria-selected={selected}
            tabIndex={index === focusableIndex ? 0 : -1}
            onClick={() => onChange(id)}
            className={cx(
              "relative inline-flex size-6.5 flex-none items-center justify-center rounded-md outline-none transition-colors",
              "focus-visible:ring-2 focus-visible:ring-sky/50",
              selected
                ? "bg-parchment-elevated text-gold-deep shadow-xs ring-1 ring-gold/70"
                : "text-ink-muted hover:bg-parchment-elevated/70 hover:text-ink",
            )}
          >
            <Icon size={14} aria-hidden="true" strokeWidth={selected ? 2.4 : 2} />
            {count > 0 ? (
              <span
                aria-hidden="true"
                className="pcr-pill-sky pointer-events-none absolute -end-1 -top-1 inline-flex h-3.5 min-w-3.5 items-center justify-center rounded-full px-[3px] text-[9px] leading-none font-extrabold ring-1 ring-parchment-elevated"
              >
                {count > 9 ? "9+" : count}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}
