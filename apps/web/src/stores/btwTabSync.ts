/**
 * Ties each seat's `/btw` side question to its workbench tab on the desktop: closing the last `/btw` tab
 * of a seat (the tab's ×, a middle click, the tab menu, a retired seat) cancels and clears that seat's
 * side question, after asking when it has any. Kept apart from both stores so neither imports the other.
 */
import type { SeatId } from "@acr/shared-types";

import { translateCurrent } from "../i18n";
import { btwTabSeatIds } from "../features/workbench/workbenchReducer";
import { useBtwStore } from "./btwStore";
import { findSeat } from "./selectors";
import { useGuildStore } from "./guildStore";
import { setBtwCloseGuard, useUiStore } from "./uiStore";

let installed = false;

/** Opens (or focuses) the seat's `/btw` tab when the campus hosts the workbench; returns whether it did. */
export function openBtwWorkbenchTab(seatId: SeatId): boolean {
  const ui = useUiStore.getState();
  if (!ui.workbenchHosted) return false;
  const seat = findSeat(useGuildStore.getState().snapshot, seatId);
  ui.openWorkbenchTab({ kind: "btw", seatId, title: seat?.displayName ?? translateCurrent("btw.title") }, { preview: false });
  return true;
}

export function installBtwTabSync(): void {
  if (installed) return;
  installed = true;
  setBtwCloseGuard((seatIds, close) => useBtwStore.getState().confirmClose(seatIds, close));
  useUiStore.subscribe((state, previous) => {
    if (state.workbench.groups === previous.workbench.groups) return;
    const before = btwTabSeatIds(previous.workbench);
    if (before.size === 0) return;
    const after = btwTabSeatIds(state.workbench);
    const btw = useBtwStore.getState();
    for (const seatId of before) {
      if (!after.has(seatId)) btw.dismissBtw(seatId);
    }
  });
}

installBtwTabSync();
