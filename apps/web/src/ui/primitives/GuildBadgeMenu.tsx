/**
 * Reusable clickable badge trigger paired with a `GuildPopover` menu.
 * Supports either declarative option lists (`items` + `value` + `onSelect`) or custom popover
 * content (`children`), so compact chip menus (task status, seat model, etc.) share one trigger
 * and popover pattern.
 */
import { Check, ChevronDown } from "lucide-react";
import type { KeyboardEvent, ReactElement, ReactNode } from "react";
import { useRef, useState } from "react";

import { cx } from "../lib/cx";
import type { ShapeKind } from "../lib/shapes";
import type { ToneName } from "../lib/tones";
import { toneClass } from "../lib/tones";
import type { BadgeSize, BadgeVariant } from "./GuildBadge";
import { GuildPopover } from "./GuildPopover";
import { ShapeGlyph } from "./ShapeGlyph";

const GLYPH_SIZE: Readonly<Record<BadgeSize, number>> = { sm: 11, md: 13, lg: 16 };
const CHEVRON_SIZE: Readonly<Record<BadgeSize, number>> = { sm: 10, md: 12, lg: 14 };

export interface GuildBadgeMenuItem<T extends string = string> {
  value: T;
  label: string;
  tone?: ToneName;
  shape?: ShapeKind;
  icon?: ReactNode;
  description?: string;
  disabled?: boolean;
}

export interface GuildBadgeMenuProps<T extends string = string> {
  /** Content rendered inside the badge trigger button. */
  trigger: ReactNode;
  tone?: ToneName;
  variant?: BadgeVariant;
  size?: BadgeSize;
  shape?: ShapeKind;
  icon?: ReactNode;
  showChevron?: boolean;
  disabled?: boolean;
  ariaLabel?: string;
  title?: string;
  className?: string;
  prefer?: "above" | "below";
  popoverLabel: string;
  popoverClassName?: string;
  /** Declarative option list rendered as a selectable menu inside the popover. */
  items?: readonly GuildBadgeMenuItem<T>[];
  value?: T;
  onSelect?: (value: T) => void;
  /** Custom popover content (used when `items` is omitted, e.g. multi-section menus like `ModelMenu`). */
  children?: ReactNode | ((close: () => void) => ReactNode);
}

export function GuildBadgeMenu<T extends string = string>({
  trigger,
  tone = "neutral",
  variant = "soft",
  size = "md",
  shape,
  icon,
  showChevron = true,
  disabled = false,
  ariaLabel,
  title,
  className,
  prefer = "below",
  popoverLabel,
  popoverClassName,
  items,
  value,
  onSelect,
  children,
}: GuildBadgeMenuProps<T>): ReactElement {
  const anchorRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const isOpen = open && !disabled;
  const close = (): void => setOpen(false);

  const handleMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (!items || items.length === 0) return;
    const enabled = items.filter((item) => !item.disabled);
    if (enabled.length === 0) return;
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button[role="menuitemradio"]:not(:disabled)'));
    if (buttons.length === 0) return;
    const currentIdx = buttons.findIndex((button) => button === document.activeElement);
    const delta = event.key === "ArrowDown" ? 1 : -1;
    const nextIdx = currentIdx < 0 ? (delta > 0 ? 0 : buttons.length - 1) : (currentIdx + delta + buttons.length) % buttons.length;
    buttons[nextIdx]?.focus();
  };

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        disabled={disabled}
        aria-haspopup={items ? "menu" : "dialog"}
        aria-expanded={isOpen}
        aria-label={ariaLabel}
        title={title}
        onClick={() => setOpen((current) => !current)}
        className={cx(
          "pcr-badge min-w-0 max-w-full cursor-pointer disabled:cursor-default",
          `pcr-badge--${variant}`,
          size !== "md" && `pcr-badge--${size}`,
          toneClass(tone),
          variant === "solid" && tone !== "gold" && "pcr-text-outline",
          className,
        )}
      >
        {shape ? <ShapeGlyph shape={shape} size={GLYPH_SIZE[size]} /> : null}
        {icon ? (
          <span className="inline-flex flex-none items-center justify-center" aria-hidden="true">
            {icon}
          </span>
        ) : null}
        {trigger}
        {showChevron && !disabled ? (
          <ChevronDown size={CHEVRON_SIZE[size]} strokeWidth={3} aria-hidden="true" className="flex-none opacity-80" />
        ) : null}
      </button>
      <GuildPopover
        open={isOpen}
        onClose={close}
        anchorRef={anchorRef}
        prefer={prefer}
        label={popoverLabel}
        className={popoverClassName}
      >
        {items ? (
          <div role="menu" aria-label={popoverLabel} onKeyDown={handleMenuKeyDown} className="flex flex-col gap-0.5 p-1">
            {items.map((item) => {
              const selected = item.value === value;
              return (
                <button
                  key={item.value}
                  type="button"
                  role="menuitemradio"
                  aria-checked={selected}
                  disabled={item.disabled}
                  onClick={() => {
                    close();
                    if (!item.disabled && item.value !== value) {
                      onSelect?.(item.value);
                    }
                  }}
                  className={cx(
                    "flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-start text-[12px] font-bold transition-colors",
                    selected ? "bg-gold/20 text-ink" : "text-ink-soft hover:bg-vellum hover:text-ink",
                    item.disabled && "cursor-not-allowed opacity-50",
                  )}
                >
                  {item.shape ? (
                    <span className={cx("inline-flex flex-none items-center", item.tone && toneClass(item.tone))} style={item.tone ? { color: "var(--tone-deep)" } : undefined}>
                      <ShapeGlyph shape={item.shape} size={12} />
                    </span>
                  ) : item.icon ? (
                    <span className="inline-flex flex-none items-center" aria-hidden="true">
                      {item.icon}
                    </span>
                  ) : null}
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{item.label}</span>
                    {item.description ? (
                      <span className="block truncate text-[10.5px] font-normal text-ink-muted">{item.description}</span>
                    ) : null}
                  </span>
                  {selected ? <Check size={13} strokeWidth={2.8} aria-hidden="true" className="flex-none text-oak" /> : null}
                </button>
              );
            })}
          </div>
        ) : typeof children === "function" ? (
          children(close)
        ) : (
          children
        )}
      </GuildPopover>
    </>
  );
}
