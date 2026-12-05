/** Ctrl+Shift+F / ⌘⇧F opens the history search, also from a prompt field; not over another window or in the terminal. */
import { useEffect } from "react";

import { getActiveFocusScope, isImeComposing } from "../../hooks";
import { useGuildStore, useUiStore } from "../../stores";

export function useSearchHotkey(): void {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      const chord = (event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey && event.key.toLowerCase() === "f";
      if (!chord || event.defaultPrevented || event.repeat || isImeComposing(event)) return;
      const { searchOpen, setSearchOpen } = useUiStore.getState();
      const scope = getActiveFocusScope();
      if (!searchOpen && (scope === "modal" || scope === "terminal")) return;
      if (!useGuildStore.getState().capabilities.historySearch) return;
      event.preventDefault();
      setSearchOpen(!searchOpen);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
}
