import { Check } from "lucide-react";
import type { KeyboardEvent, ReactElement, ReactNode, RefObject } from "react";

import { cx } from "../lib/cx";
import type { ShapeKind } from "../lib/shapes";
import type { ToneName } from "../lib/tones";
import { toneClass } from "../lib/tones";
import { GuildPopover } from "./GuildPopover";
import { ShapeGlyph } from "./ShapeGlyph";

export interface GuildMenuItem {
  kind?: "action" | "radio";
  id: string;
  label: string;
  description?: string;
  icon?: ReactNode;
  shape?: ShapeKind;
  tone?: ToneName;
  code?: string;
  lang?: string;
  dir?: "ltr" | "rtl";
  selected?: boolean;
  danger?: boolean;
  disabled?: boolean;
  title?: string;
  onSelect: () => void;
}

export type GuildMenuEntry =
  | GuildMenuItem
  | { kind: "separator"; id: string }
  | { kind: "title"; id: string; label: string };

export interface GuildMenuListProps {
  id?: string;
  label: string;
  items: readonly GuildMenuEntry[];
  onAfterSelect?: () => void;
  className?: string;
}

function handleMenuKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Home" && event.key !== "End") return;
  const buttons = Array.from(
    event.currentTarget.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled), button[role="menuitemradio"]:not(:disabled)'),
  );
  if (buttons.length === 0) return;
  event.preventDefault();
  if (event.key === "Home") {
    buttons[0]?.focus();
    return;
  }
  if (event.key === "End") {
    buttons[buttons.length - 1]?.focus();
    return;
  }
  const currentIdx = buttons.findIndex((button) => button === document.activeElement);
  const delta = event.key === "ArrowDown" ? 1 : -1;
  const nextIdx = currentIdx < 0 ? (delta > 0 ? 0 : buttons.length - 1) : (currentIdx + delta + buttons.length) % buttons.length;
  buttons[nextIdx]?.focus();
}

export function GuildMenuList({ id, label, items, onAfterSelect, className }: GuildMenuListProps): ReactElement {
  return (
    <div id={id} role="menu" aria-label={label} onKeyDown={handleMenuKeyDown} className={cx("flex flex-col gap-px", className)}>
      {items.map((entry) => {
        if (entry.kind === "separator") {
          return <div key={entry.id} role="separator" className="pcr-menu-separator" />;
        }
        if (entry.kind === "title") {
          return (
            <p key={entry.id} className="pcr-menu-title truncate">
              {entry.label}
            </p>
          );
        }
        const isRadio = entry.kind === "radio";
        return (
          <button
            key={entry.id}
            type="button"
            role={isRadio ? "menuitemradio" : "menuitem"}
            aria-checked={isRadio ? Boolean(entry.selected) : undefined}
            disabled={entry.disabled}
            title={entry.title}
            onClick={() => {
              if (entry.disabled) return;
              onAfterSelect?.();
              entry.onSelect();
            }}
            className={cx("pcr-menu-item", entry.danger && "pcr-menu-item--danger")}
          >
            {entry.code ? (
              <span lang={entry.lang} className="pcr-menu-code" aria-hidden="true">
                {entry.code}
              </span>
            ) : entry.shape ? (
              <span
                className={cx("inline-flex flex-none items-center", entry.tone && toneClass(entry.tone))}
                style={entry.tone ? { color: "var(--tone-deep)" } : undefined}
              >
                <ShapeGlyph shape={entry.shape} size={12} />
              </span>
            ) : entry.icon ? (
              <span className="inline-flex flex-none items-center justify-center" aria-hidden="true">
                {entry.icon}
              </span>
            ) : null}
            <span className="min-w-0 flex-1">
              <span lang={entry.lang} dir={entry.dir} className="block truncate">
                {entry.label}
              </span>
              {entry.description ? (
                <span className="block truncate text-[10.5px] font-normal text-ink-muted">{entry.description}</span>
              ) : null}
            </span>
            {entry.selected ? (
              <span className="pcr-menu-check" aria-hidden="true">
                <Check size={14} strokeWidth={2.7} />
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

export interface GuildMenuProps {
  id?: string;
  open: boolean;
  onClose: () => void;
  anchorRef: RefObject<HTMLElement | null>;
  label: string;
  prefer?: "above" | "below";
  align?: "start" | "end";
  className?: string;
  items: readonly GuildMenuEntry[];
  closeOnSelect?: boolean;
  restoreFocusOnSelect?: boolean;
}

export function GuildMenu({
  id,
  open,
  onClose,
  anchorRef,
  label,
  prefer = "below",
  align = "start",
  className,
  items,
  closeOnSelect = true,
  restoreFocusOnSelect = false,
}: GuildMenuProps): ReactElement | null {
  return (
    <GuildPopover open={open} onClose={onClose} anchorRef={anchorRef} prefer={prefer} align={align} label={label} className={className}>
      <GuildMenuList
        id={id}
        label={label}
        items={items}
        onAfterSelect={
          closeOnSelect
            ? () => {
                onClose();
                if (restoreFocusOnSelect) anchorRef.current?.focus({ preventScroll: true });
              }
            : undefined
        }
      />
    </GuildPopover>
  );
}
