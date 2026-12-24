/** Build Mode undo / redo: Ctrl/⌘+Z, Ctrl/⌘+Y or Ctrl/⌘+Shift+Z (canvas scope only, never mid-IME). */
import { useEffect } from "react";

import { isCanvasHotkeyAllowed } from "../../hooks";
import { useGuildStore } from "../../stores";
import { redoWithPriceConfirm } from "./layoutAffordability";

export function useBuildHotkeys(enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return undefined;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || !isCanvasHotkeyAllowed(event)) return;
      const key = event.key.toLowerCase();
      if (key !== "z" && key !== "y") return;
      event.preventDefault();
      const guild = useGuildStore.getState();
      void (key === "y" || event.shiftKey ? redoWithPriceConfirm() : guild.undoBuild());
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [enabled]);
}
