import type { RefObject } from "react";
import { useEffect } from "react";

import type { FocusScope, RegisteredFocusScope } from "../../hooks";
import { isFocusScopeTopmost, isImeComposing, isTopmostScopeOfKind, useRegisterFocusScope } from "../../hooks";
import { useLatestRef } from "./useLatestRef";

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "area[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "iframe",
  "[contenteditable='true']",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (element) => !element.closest("[inert]") && element.getClientRects().length > 0,
  );
}

export interface OverlayOptions {
  scope: Extract<FocusScope, "modal" | "drawer">;
  open: boolean;
  onClose: () => void;
  containerRef: RefObject<HTMLElement | null>;
  /** Keep Tab / Shift+Tab cycling inside the container (modal semantics). */
  trapFocus: boolean;
  closeOnEscape?: boolean;
  initialFocusRef?: RefObject<HTMLElement | null>;
}

/**
 * Shared overlay behaviour for GuildModal / GuildDrawer:
 * focus-scope registration, topmost-only Escape (IME-safe), initial focus,
 * focus restoration, and optional Tab trapping.
 */
export function useOverlay({
  scope,
  open,
  onClose,
  containerRef,
  trapFocus,
  closeOnEscape = true,
  initialFocusRef,
}: OverlayOptions): RegisteredFocusScope {
  const registration = useRegisterFocusScope(scope, open);
  const { scopeId } = registration;
  const onCloseRef = useLatestRef(onClose);

  useEffect(() => {
    if (!open || !closeOnEscape) return undefined;
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.defaultPrevented || isImeComposing(event)) return;
      if (!isFocusScopeTopmost(scopeId)) return;
      event.preventDefault();
      onCloseRef.current();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [open, closeOnEscape, scopeId, onCloseRef]);

  useEffect(() => {
    if (!open) return undefined;
    const previouslyFocused =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const container = containerRef.current;
    const autofocusTarget = container?.querySelector<HTMLElement>("[data-autofocus]") ?? null;
    (initialFocusRef?.current ?? autofocusTarget ?? container)?.focus({ preventScroll: true });
    return () => {
      if (previouslyFocused?.isConnected) previouslyFocused.focus({ preventScroll: true });
    };
  }, [open, containerRef, initialFocusRef]);

  useEffect(() => {
    if (!open || !trapFocus) return undefined;
    // The trap belongs to the topmost *modal* overlay; a nested composer / terminal scope pushed on top
    // of it (focus inside the modal) must not switch the trap off.
    const trapKinds: readonly FocusScope[] = scope === "modal" ? ["modal"] : ["modal", "drawer"];
    const handleKeyDown = (event: KeyboardEvent): void => {
      const container = containerRef.current;
      if (event.key !== "Tab" || event.defaultPrevented || !container || !isTopmostScopeOfKind(scopeId, trapKinds)) return;
      const focusables = getFocusableElements(container);
      const first = focusables.at(0);
      const last = focusables.at(-1);
      const active = document.activeElement;
      if (!first || !last) {
        event.preventDefault();
        container.focus();
        return;
      }
      const outside = !container.contains(active);
      if (event.shiftKey && (active === first || active === container || outside)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (active === last || outside)) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [open, trapFocus, scope, scopeId, containerRef]);

  return registration;
}
