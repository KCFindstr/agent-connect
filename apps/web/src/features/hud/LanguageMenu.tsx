/**
 * Globe language picker: a HUD orb (desktop) or compact top-bar button (Pocket, unlock gate) opening a
 * parchment `menuitemradio` popover of every registry locale. The popover is portalled and fixed,
 * right-aligned under its trigger so it never overflows the right edge, and closes on selection,
 * Escape, Tab, or an outside pointer-down.
 */
import { Check, Globe } from "lucide-react";
import type { KeyboardEvent as ReactKeyboardEvent, ReactElement } from "react";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { isImeComposing } from "../../hooks";
import type { Locale } from "../../i18n";
import { LOCALE_REGISTRY, localeDescriptor, useI18n } from "../../i18n";
import { selectLocale } from "../../stores";
import { GuildButton, GuildTooltip } from "../../ui";
import { HudOrbButton } from "./HudOrbButton";

export type LanguageMenuVariant = "hud" | "compact";

export interface LanguageMenuProps {
  /** `hud`: flat parchment toolbar orb. `compact`: small ghost button for top bars. */
  variant?: LanguageMenuVariant;
}

const TRIGGER_GAP_PX = 8;
const VIEWPORT_MARGIN_PX = 8;

interface MenuPosition {
  top: number;
  left: number;
}

const FOCUSABLE_SELECTOR =
  'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

function isSequentiallyFocusable(el: HTMLElement): boolean {
  if (el.tabIndex < 0) return false;
  if (el.hasAttribute("disabled") || el.getAttribute("aria-disabled") === "true") return false;
  if (el.closest('[inert], [hidden], [aria-hidden="true"], [role="menu"]')) return false;
  const style = window.getComputedStyle(el);
  if (style.display === "none" || style.visibility === "hidden") return false;
  return el.getClientRects().length > 0;
}

function clampPosition(trigger: HTMLElement, menu: HTMLElement | null): MenuPosition {
  const rect = trigger.getBoundingClientRect();
  const vw = document.documentElement.clientWidth;
  const vh = document.documentElement.clientHeight;
  const menuW = menu?.offsetWidth || 180;
  const menuH = menu?.offsetHeight || 120;
  const maxLeft = Math.max(VIEWPORT_MARGIN_PX, vw - menuW - VIEWPORT_MARGIN_PX);
  const left = Math.min(maxLeft, Math.max(VIEWPORT_MARGIN_PX, rect.right - menuW));

  const belowTop = rect.bottom + TRIGGER_GAP_PX;
  const aboveTop = rect.top - menuH - TRIGGER_GAP_PX;
  const fitsBelow = belowTop + menuH <= vh - VIEWPORT_MARGIN_PX;
  const fitsAbove = aboveTop >= VIEWPORT_MARGIN_PX;
  const preferredTop = !fitsBelow && fitsAbove ? aboveTop : belowTop;
  const maxTop = Math.max(VIEWPORT_MARGIN_PX, vh - menuH - VIEWPORT_MARGIN_PX);
  const top = Math.min(maxTop, Math.max(VIEWPORT_MARGIN_PX, preferredTop));
  return { top, left };
}

/** Move sequential keyboard focus within the active dialog/lock scope, never escaping behind a modal (P2 #13). */
function focusAdjacentTo(trigger: HTMLElement | null, reverse: boolean): void {
  if (!trigger) return;
  const activeDialog = trigger.closest<HTMLElement>('[role="dialog"], [role="alertdialog"], [aria-modal="true"]');
  const scope: ParentNode = activeDialog ?? document;
  const all = Array.from(scope.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(isSequentiallyFocusable);
  const idx = all.indexOf(trigger);
  if (idx < 0 || all.length === 0) {
    trigger.focus({ preventScroll: true });
    return;
  }
  const nextIndex = reverse ? idx - 1 : idx + 1;
  const target =
    nextIndex >= 0 && nextIndex < all.length
      ? all[nextIndex]
      : activeDialog
        ? all[reverse ? all.length - 1 : 0]
        : trigger;
  (target ?? trigger).focus({ preventScroll: true });
}

function menuItems(menu: HTMLElement | null): HTMLElement[] {
  return menu ? Array.from(menu.querySelectorAll<HTMLElement>("[role='menuitemradio']")) : [];
}

export function LanguageMenu({ variant = "hud" }: LanguageMenuProps): ReactElement {
  const { t, locale } = useI18n();
  const menuId = useId();
  const titleId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<MenuPosition>({ top: VIEWPORT_MARGIN_PX, left: VIEWPORT_MARGIN_PX });
  const label = `${t("hud.language.choose")} · ${localeDescriptor(locale).nativeName}`;

  const close = useCallback((restoreFocus: boolean): void => {
    setOpen(false);
    if (restoreFocus) triggerRef.current?.focus({ preventScroll: true });
  }, []);

  const reposition = useCallback((): void => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    setPos(clampPosition(trigger, menuRef.current));
  }, []);

  const toggle = (): void => {
    if (open) {
      setOpen(false);
      return;
    }
    const trigger = triggerRef.current;
    if (trigger) setPos(clampPosition(trigger, null));
    setOpen(true);
  };

  const choose = (next: Locale): void => {
    selectLocale(next);
    close(true);
  };

  // Measure the mounted menu and clamp both X and Y (flipping upward near the bottom edge, P2 #13).
  useLayoutEffect(() => {
    if (!open) return;
    reposition();
  }, [open, locale, reposition]);

  // Land keyboard focus on the active locale as the menu opens.
  useEffect(() => {
    if (!open) return;
    const items = menuItems(menuRef.current);
    (items.find((item) => item.getAttribute("aria-checked") === "true") ?? items[0])?.focus({ preventScroll: true });
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target;
      if (target instanceof Node && (menuRef.current?.contains(target) || triggerRef.current?.contains(target))) return;
      close(false);
    };
    // Capture phase: while open, the menu owns Escape ahead of the canvas / overlay listeners on window.
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || isImeComposing(event)) return;
      event.preventDefault();
      event.stopPropagation();
      close(true);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", reposition, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", reposition);
      window.removeEventListener("scroll", reposition, true);
    };
  }, [open, close, reposition]);

  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key === "Tab") {
      event.preventDefault();
      close(false);
      focusAdjacentTo(triggerRef.current, event.shiftKey);
      return;
    }
    const items = menuItems(menuRef.current);
    if (items.length === 0) return;
    const current = items.findIndex((item) => item === document.activeElement);
    const last = items.length - 1;
    const nextIndex: Readonly<Record<string, number>> = {
      ArrowDown: current >= last ? 0 : current + 1,
      ArrowUp: current <= 0 ? last : current - 1,
      Home: 0,
      End: last,
    };
    const index = nextIndex[event.key];
    if (index === undefined) return;
    event.preventDefault();
    items[index]?.focus();
  };

  const triggerProps = {
    ref: triggerRef,
    "aria-haspopup": "menu" as const,
    "aria-expanded": open,
    "aria-controls": open ? menuId : undefined,
    onClick: toggle,
  };

  return (
    <>
      {variant === "hud" ? (
        <HudOrbButton label={label} icon={Globe} {...triggerProps} />
      ) : (
        <GuildTooltip content={label} side="bottom">
          <GuildButton size="sm" variant="ghost" iconOnly aria-label={label} {...triggerProps}>
            <Globe />
          </GuildButton>
        </GuildTooltip>
      )}
      {open
        ? createPortal(
            <div ref={menuRef} className="pcr-menu" style={{ top: pos.top, left: pos.left }}>
              <p id={titleId} className="pcr-menu-title">
                {t("settings.language")}
              </p>
              <div id={menuId} role="menu" aria-labelledby={titleId} onKeyDown={onMenuKeyDown} className="flex flex-col gap-0.5">
                {LOCALE_REGISTRY.map((descriptor) => {
                  const checked = descriptor.code === locale;
                  return (
                    <button
                      key={descriptor.code}
                      type="button"
                      role="menuitemradio"
                      aria-checked={checked}
                      tabIndex={-1}
                      onClick={() => choose(descriptor.code)}
                      className="pcr-menu-item"
                    >
                      <span lang={descriptor.code} className="pcr-menu-code" aria-hidden="true">
                        {descriptor.shortLabel}
                      </span>
                      <span lang={descriptor.code} dir={descriptor.dir} className="min-w-0 flex-1 truncate">
                        {descriptor.nativeName}
                      </span>
                      <span className="pcr-menu-check" aria-hidden="true">
                        {checked ? <Check size={16} strokeWidth={2.6} /> : null}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
