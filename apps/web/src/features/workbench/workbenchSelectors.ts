/** Pure read helpers over `WorkbenchState`: which group and tab are active, and seat-scoped tab cleanup. */
import type { SeatId } from "@acr/shared-types";

import { closeTab } from "./workbenchReducer";
import type { WorkbenchGroup, WorkbenchState, WorkbenchTab } from "./workbenchTypes";

/** The soloed group, else the active group, else the first group. */
export function activeWorkbenchGroup(state: WorkbenchState): WorkbenchGroup | null {
  const solo = state.soloGroupId !== null ? state.groups.find((group) => group.id === state.soloGroupId) : undefined;
  return solo ?? state.groups.find((group) => group.id === state.activeGroupId) ?? state.groups[0] ?? null;
}

/** The focused tab of the active group, or `null` when nothing is open. */
export function activeWorkbenchTab(state: WorkbenchState): WorkbenchTab | null {
  const group = activeWorkbenchGroup(state);
  if (!group) return null;
  return group.tabs.find((tab) => tab.id === group.activeTabId) ?? group.tabs[0] ?? null;
}

/** The seat behind the focused tab, when that tab is seat-scoped. */
export function activeWorkbenchSeatId(state: WorkbenchState): SeatId | null {
  return activeWorkbenchTab(state)?.seatId ?? null;
}

/** Close every tab bound to `seatId` (a retired seat leaves nothing to show). */
export function closeSeatTabs(state: WorkbenchState, seatId: SeatId): WorkbenchState {
  let next = state;
  for (const group of state.groups) {
    for (const tab of group.tabs) {
      if (tab.seatId === seatId) next = closeTab(next, group.id, tab.id);
    }
  }
  return next;
}

/** The group holding `tabId`, if any. */
export function findWorkbenchTabGroup(state: WorkbenchState, tabId: string): WorkbenchGroup | null {
  return state.groups.find((group) => group.tabs.some((tab) => tab.id === tabId)) ?? null;
}
