/**
 * Editor-style shortcuts (modelled on VS Code) and a block on the WebView's own accelerators, so
 * Ctrl+P opens the palette instead of printing and Ctrl+S, Ctrl+U and the like do nothing.
 * The terminal keeps every key; under a modal only the native accelerators are blocked.
 */
import { useEffect } from "react";

import { getActiveFocusScope, isImeComposing } from "../../hooks";
import { isTauriAvailable } from "../../services";
import { INTERFACE_SCALES, liveSeats, useGuildStore, useUiStore } from "../../stores";
import { useActivityStore } from "../../stores/activityStore";
import { useWindowFullscreenStore } from "../settings/windowFullscreen";

/** Desktop WebView accelerators with no meaning here: save, find next, history, view source, open, new window. */
const NATIVE_CHORDS = new Set(["s", "g", "h", "u", "o", "n", "shift+s", "shift+o", "shift+n"]);

/** Cmd on a Mac, where Ctrl keeps its text-editing keys (Ctrl+B, Ctrl+F); Ctrl elsewhere. */
const IS_MAC = typeof navigator !== "undefined" && /mac/i.test(navigator.userAgent);

/** The desktop window owns the scale; elsewhere the browser's own zoom keeps these keys. */
function stepScale(direction: 1 | -1 | 0): boolean {
  if (!useGuildStore.getState().capabilities.interfaceScale) return false;
  const ui = useUiStore.getState();
  if (direction === 0) {
    ui.setInterfaceScale(100);
    return true;
  }
  const next = direction > 0 ? INTERFACE_SCALES.find((scale) => scale > ui.interfaceScale) : [...INTERFACE_SCALES].reverse().find((scale) => scale < ui.interfaceScale);
  if (next !== undefined) ui.setInterfaceScale(next);
  return true;
}

function toggleInspector(): void {
  const ui = useUiStore.getState();
  if (ui.inspectorOpen) {
    ui.closeInspector();
    return;
  }
  const seatId = ui.selectedSeatId ?? liveSeats(useGuildStore.getState().snapshot)[0]?.seatId;
  if (seatId) ui.openInspector(seatId);
}

/** Runs the shortcut for `chord` ("shift+p", "1", "f1", ...) and says whether one matched. */
function runShortcut(chord: string): boolean {
  const ui = useUiStore.getState();
  switch (chord) {
    case "shift+p":
    case "p":
      ui.setPaletteOpen(!ui.paletteOpen);
      return true;
    case ",":
      ui.setSettingsOpen(true);
      return true;
    case "b":
      toggleInspector();
      return true;
    case "shift+b":
      ui.setBuildMode(!ui.buildModeEnabled);
      return true;
    case "j":
      useActivityStore.getState().toggleDrawer();
      return true;
    case "`":
      if (ui.zenMode || ui.buildModeEnabled) return false;
      ui.setQuickPromptExpanded(!ui.quickPromptExpanded);
      return true;
    case "f":
      if (!useGuildStore.getState().capabilities.historySearch) return false;
      ui.setSearchOpen(true);
      return true;
    case "=":
    case "shift++":
    case "+":
      return stepScale(1);
    case "-":
      return stepScale(-1);
    case "0":
      return stepScale(0);
    default: {
      if (!/^[1-9]$/.test(chord)) return false;
      const seat = liveSeats(useGuildStore.getState().snapshot)[Number(chord) - 1];
      if (seat) ui.openInspector(seat.seatId);
      return true;
    }
  }
}

export function useIdeShortcuts(): void {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || isImeComposing(event) || event.altKey) return;
      const scope = getActiveFocusScope();
      if (scope === "terminal") return;
      // Exactly one: Ctrl+Cmd+F is the Mac's full screen.
      const mod = IS_MAC ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      const isFullscreenKey = IS_MAC
        ? event.ctrlKey && event.metaKey && !event.shiftKey && event.key.toLowerCase() === "f"
        : !event.ctrlKey && !event.metaKey && !event.shiftKey && event.key === "F11";
      if (isFullscreenKey && useGuildStore.getState().capabilities.windowFullscreen) {
        event.preventDefault();
        if (!event.repeat) void useWindowFullscreenStore.getState().toggle();
        return;
      }
      if (event.key === "F1") {
        event.preventDefault();
        if (scope !== "modal") useUiStore.getState().setPaletteOpen(true);
        return;
      }
      // A reload drops the desktop window's state; in a browser tab it stays the user's call.
      if (event.key === "F5" || (mod && event.key.toLowerCase() === "r")) {
        if (isTauriAvailable() && !import.meta.env.DEV) event.preventDefault();
        return;
      }
      if (!mod) return;
      const chord = `${event.shiftKey ? "shift+" : ""}${event.key.toLowerCase()}`;
      if (NATIVE_CHORDS.has(chord)) {
        if (isTauriAvailable()) event.preventDefault();
        return;
      }
      // Ctrl+P must never reach the print dialog, nor Ctrl+F the WebView's find bar, even under a modal.
      if (chord === "p" || chord === "shift+p" || (chord === "f" && isTauriAvailable())) event.preventDefault();
      const paletteToggle = (chord === "p" || chord === "shift+p") && useUiStore.getState().paletteOpen;
      if (scope === "modal" && !paletteToggle) return;
      if (event.repeat && !/^[-=+0]$/.test(event.key)) return;
      if (runShortcut(chord)) event.preventDefault();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
}
