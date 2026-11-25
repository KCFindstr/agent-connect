/**
 * Global Ctrl+K / ⌘K — the ONE owner of that chord: toggles the command palette (P1-05). Ignored when
 * another handler already claimed the event (`defaultPrevented`), mid-IME composition, and — unless
 * the palette itself is open — under a modal or inside the PTY terminal (which owns its keystrokes).
 * The Quick Prompt pill no longer listens for Ctrl+K; it opens on click or `/` on the canvas.
 */
import { useEffect } from "react";

import { getActiveFocusScope, isEditableElement, isImeComposing } from "../../hooks";
import { useUiStore } from "../../stores";

export function isPaletteChord(event: KeyboardEvent): boolean {
  return (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "k";
}

export function useCommandPaletteHotkey(): void {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!isPaletteChord(event) || event.defaultPrevented || event.repeat || isImeComposing(event)) return;
      const ui = useUiStore.getState();
      const scope = getActiveFocusScope();
      const target = event.target instanceof Element ? event.target : document.activeElement;
      if (!ui.paletteOpen && (scope === "modal" || scope === "terminal" || isEditableElement(target))) return;
      event.preventDefault();
      ui.setPaletteOpen(!ui.paletteOpen);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
}
