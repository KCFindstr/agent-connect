/**
 * Editor-style shortcuts (modelled on VS Code) and a block on the WebView's own accelerators, so
 * Ctrl+P opens the palette instead of printing and Ctrl+S, Ctrl+U and the like do nothing.
 * The terminal keeps every key; under a modal only the native accelerators are blocked.
 */
import { useEffect } from "react";

import { getActiveFocusScope, isImeComposing } from "../../hooks";
import { isTauriAvailable } from "../../services";
import { INTERFACE_SCALES, liveSeats, useGuildStore, useUiStore } from "../../stores";
import { useWindowFullscreenStore } from "../settings/windowFullscreen";
import { isWorkbenchVisible } from "../workbench/workbenchChrome";
import { cycleActiveGroupTab } from "../workbench/workbenchReducer";
import { activeWorkbenchGroup, activeWorkbenchTab } from "../workbench/workbenchSelectors";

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
  if (ui.workbenchHosted) {
    // The workbench hides without losing its tabs; the same chord brings them back.
    if (ui.workbench.mode !== "closed") {
      ui.setWorkbenchMode("closed");
      return;
    }
    if (ui.workbench.groups.length > 0) {
      ui.setWorkbenchMode("docked");
      return;
    }
  } else if (ui.inspectorOpen) {
    ui.closeInspector();
    return;
  }
  const seatId = ui.selectedSeatId ?? liveSeats(useGuildStore.getState().snapshot)[0]?.seatId;
  if (seatId) ui.openInspector(seatId);
}

/** Normalize a modified key event into a canonical chord string (handling US Shift symbols via `event.code`). */
export function resolveShortcutChord(event: Pick<KeyboardEvent, "key" | "code" | "shiftKey">): string {
  if (event.shiftKey) {
    if (event.code === "Digit1" || event.key === "1" || event.key === "!") return "shift+1";
    if (event.code === "Digit2" || event.key === "2" || event.key === "@") return "shift+2";
    if (event.code === "Digit3" || event.key === "3" || event.key === "#") return "shift+3";
    if (event.code === "Digit4" || event.key === "4" || event.key === "$") return "shift+4";
    if (event.code === "BracketLeft" || event.key === "[" || event.key === "{") return "shift+[";
    if (event.code === "BracketRight" || event.key === "]" || event.key === "}") return "shift+]";
    return `shift+${event.key.toLowerCase()}`;
  }
  if (event.code === "Backslash" || event.key === "\\") return "\\";
  return event.key.toLowerCase();
}

/** Runs the shortcut for `chord` ("shift+p", "w", "\\", "shift+m", "1", ...) and says whether one matched. */
export function runIdeShortcut(chord: string): boolean {
  const ui = useUiStore.getState();
  switch (chord) {
    case "w": {
      const wb = ui.workbench;
      if (wb.mode === "closed") return false;
      const group = wb.groups.find((g) => g.id === wb.activeGroupId) ?? wb.groups[0];
      const tabId = group?.activeTabId ?? group?.tabs[0]?.id ?? null;
      if (!group || !tabId) return false;
      ui.closeWorkbenchTab(group.id, tabId);
      return true;
    }
    case "\\": {
      const wb = ui.workbench;
      if (wb.mode === "closed" || wb.groups.length === 0) return false;
      ui.splitWorkbenchTabRight();
      return true;
    }
    case "shift+m": {
      const wb = ui.workbench;
      if (wb.mode === "closed") return false;
      ui.setWorkbenchMode(wb.mode === "fullscreen" ? "docked" : "fullscreen");
      return true;
    }
    case "shift+e": {
      const wb = ui.workbench;
      if (wb.mode === "closed" || wb.groups.length <= 1) return false;
      ui.toggleWorkbenchSoloGroup();
      return true;
    }
    case "shift+[":
    case "shift+]": {
      const wb = ui.workbench;
      if (wb.mode === "closed" || wb.groups.length === 0) return false;
      const delta = chord === "shift+]" ? 1 : -1;
      const next = cycleActiveGroupTab(wb, delta);
      const nextGroup = next.groups.find((g) => g.id === next.activeGroupId);
      if (nextGroup && nextGroup.activeTabId) {
        ui.focusWorkbenchTab(nextGroup.id, nextGroup.activeTabId);
      }
      return true;
    }
    case "shift+1":
    case "shift+2":
    case "shift+3":
    case "shift+4": {
      const wb = ui.workbench;
      if (wb.mode === "closed") return false;
      const groupIndex = Number(chord.slice("shift+".length)) - 1;
      const target = wb.groups[groupIndex];
      if (!target) return false;
      ui.setActiveWorkbenchGroup(target.id);
      return true;
    }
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
    case "j": {
      const activeGroup = activeWorkbenchGroup(ui.workbench);
      const activeTab = activeWorkbenchTab(ui.workbench);
      if (isWorkbenchVisible(ui) && activeGroup && activeTab?.kind === "activity") {
        ui.closeWorkbenchTab(activeGroup.id, activeTab.id);
      } else {
        ui.openActivity();
      }
      return true;
    }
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
      const chord = resolveShortcutChord(event);
      if (NATIVE_CHORDS.has(chord)) {
        if (isTauriAvailable()) event.preventDefault();
        return;
      }
      // Ctrl+P must never reach the print dialog, nor Ctrl+F the WebView's find bar, even under a modal.
      if (chord === "p" || chord === "shift+p" || (chord === "f" && isTauriAvailable())) event.preventDefault();
      const paletteToggle = (chord === "p" || chord === "shift+p") && useUiStore.getState().paletteOpen;
      if (scope === "modal" && !paletteToggle) return;
      if (event.repeat && !/^[-=+0]$/.test(event.key)) return;
      if (runIdeShortcut(chord)) event.preventDefault();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
}
