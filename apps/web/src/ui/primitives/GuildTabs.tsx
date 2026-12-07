import type { KeyboardEvent, ReactElement, ReactNode } from "react";
import { useEffect, useId, useRef } from "react";

import { cx } from "../lib/cx";
import type { JewelTone } from "../lib/tones";
import { toneClass } from "../lib/tones";
import { CountBubble } from "./CountBubble";

export interface GuildTabItem<T extends string> {
  id: T;
  label: ReactNode;
  icon?: ReactNode;
  /** Count bubble (hidden when 0 / null). */
  badge?: number | null;
  disabled?: boolean;
}

export function tabDomId(idBase: string, tabId: string): string {
  return `${idBase}-tab-${tabId}`;
}

export function tabPanelDomId(idBase: string, tabId: string): string {
  return `${idBase}-panel-${tabId}`;
}

export interface GuildTabsProps<T extends string> {
  items: readonly GuildTabItem<T>[];
  value: T;
  onChange: (id: T) => void;
  variant?: "pill" | "ribbon";
  tone?: JewelTone;
  /** Stretch tabs to fill the row. */
  block?: boolean;
  /** Wrap tabs onto multiple rows instead of horizontally clipping on narrow containers. */
  wrap?: boolean;
  /** Compact tab height & padding for dense panels (e.g. the Inspector). */
  dense?: boolean;
  /** Share with `GuildTabPanel` to wire `aria-controls` / `aria-labelledby`. */
  idBase?: string;
  className?: string;
  "aria-label"?: string;
}

/** Tactile ribbon / pill tab bar with roving focus (←/→/Home/End) and count badges. */
export function GuildTabs<T extends string>({
  items,
  value,
  onChange,
  variant = "pill",
  tone = "gold",
  block = false,
  wrap = false,
  dense = false,
  idBase,
  className,
  "aria-label": ariaLabel,
}: GuildTabsProps<T>): ReactElement {
  const generatedId = useId();
  const base = idBase ?? generatedId;
  const listRef = useRef<HTMLDivElement>(null);
  const tabRefs = useRef(new Map<T, HTMLButtonElement>());
  const enabled = items.filter((item) => !item.disabled);
  const focusableId = enabled.some((item) => item.id === value) ? value : enabled[0]?.id;

  // Convert vertical mouse-wheel scrolling into horizontal scrolling when tabs overflow.
  useEffect(() => {
    const el = listRef.current;
    if (!el || wrap) return;
    const onWheel = (event: WheelEvent): void => {
      if (el.scrollWidth <= el.clientWidth) return;
      if (event.deltaY === 0 || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
      el.scrollLeft += event.deltaY;
      event.preventDefault();
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [wrap]);

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (enabled.length === 0) return;
    const current = Math.max(
      enabled.findIndex((item) => item.id === value),
      0,
    );
    const targets: Partial<Record<string, GuildTabItem<T> | undefined>> = {
      ArrowRight: enabled[(current + 1) % enabled.length],
      ArrowLeft: enabled[(current - 1 + enabled.length) % enabled.length],
      Home: enabled.at(0),
      End: enabled.at(-1),
    };
    const next = targets[event.key];
    if (!next) return;
    event.preventDefault();
    const button = tabRefs.current.get(next.id);
    button?.focus({ preventScroll: true });
    button?.scrollIntoView({ inline: "nearest", block: "nearest" });
    onChange(next.id);
  };

  return (
    <div
      ref={listRef}
      role="tablist"
      aria-label={ariaLabel}
      aria-orientation="horizontal"
      onKeyDown={handleKeyDown}
      className={cx(
        "pcr-tabs",
        variant === "ribbon" && "pcr-tabs--ribbon",
        block && "pcr-tabs--block",
        wrap && "pcr-tabs--wrap",
        dense && "pcr-tabs--dense",
        toneClass(tone),
        className,
      )}
    >
      {items.map((item) => {
        const selected = item.id === value;
        return (
          <button
            key={item.id}
            ref={(node) => {
              if (node) tabRefs.current.set(item.id, node);
              else tabRefs.current.delete(item.id);
            }}
            type="button"
            role="tab"
            id={tabDomId(base, item.id)}
            aria-selected={selected}
            aria-controls={tabPanelDomId(base, item.id)}
            tabIndex={item.id === focusableId ? 0 : -1}
            disabled={item.disabled}
            onClick={() => onChange(item.id)}
            className={cx("pcr-tab", selected && tone !== "gold" && "pcr-text-outline")}
          >
            {item.icon ? (
              <span className="inline-flex items-center justify-center" aria-hidden="true">
                {item.icon}
              </span>
            ) : null}
            {item.label}
            {item.badge != null && item.badge > 0 ? <CountBubble count={item.badge} /> : null}
          </button>
        );
      })}
    </div>
  );
}

export interface GuildTabPanelProps {
  idBase: string;
  tabId: string;
  active: boolean;
  children?: ReactNode;
  className?: string;
}

/** Accessible tab panel paired with `GuildTabs` via a shared `idBase`. */
export function GuildTabPanel({
  idBase,
  tabId,
  active,
  children,
  className,
}: GuildTabPanelProps): ReactElement | null {
  if (!active) return null;
  return (
    <div
      role="tabpanel"
      id={tabPanelDomId(idBase, tabId)}
      aria-labelledby={tabDomId(idBase, tabId)}
      tabIndex={0}
      className={className}
    >
      {children}
    </div>
  );
}
