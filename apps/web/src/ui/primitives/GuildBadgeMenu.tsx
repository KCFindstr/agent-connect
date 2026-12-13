/**
 * Reusable clickable badge trigger paired with a `GuildPopover` menu.
 * Supports either declarative option lists (`items` + `value` + `onSelect`) or custom popover
 * content (`children`), so compact chip menus (task status, seat model, etc.) share one trigger
 * and popover pattern.
 */
import { ChevronDown } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { useRef, useState } from "react";

import { cx } from "../lib/cx";
import type { ShapeKind } from "../lib/shapes";
import type { ToneName } from "../lib/tones";
import { toneClass } from "../lib/tones";
import type { BadgeSize, BadgeVariant } from "./GuildBadge";
import { GuildMenuList } from "./GuildMenu";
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
  /** When true, clicking the already-selected value still invokes `onSelect` (used for bulk multi-select updates). */
  allowReselect?: boolean;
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
  allowReselect = false,
  onSelect,
  children,
}: GuildBadgeMenuProps<T>): ReactElement {
  const anchorRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const isOpen = open && !disabled;
  const close = (): void => setOpen(false);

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
          <GuildMenuList
            label={popoverLabel}
            onAfterSelect={close}
            items={items.map((item) => ({
              kind: "radio",
              id: item.value,
              label: item.label,
              description: item.description,
              shape: item.shape,
              tone: item.tone,
              icon: item.icon,
              selected: item.value === value,
              disabled: item.disabled,
              onSelect: () => {
                if (allowReselect || item.value !== value) onSelect?.(item.value);
              },
            }))}
          />
        ) : typeof children === "function" ? (
          children(close)
        ) : (
          children
        )}
      </GuildPopover>
    </>
  );
}
