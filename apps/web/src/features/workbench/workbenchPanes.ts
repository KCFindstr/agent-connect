import { workbenchScrollTabKey } from "./workbenchScroll";
import type { WorkbenchGroup, WorkbenchTab } from "./workbenchTypes";

export interface OpenPane {
  key: string;
  tab: WorkbenchTab;
  groupId: string;
  /** -1 means the view is parked. */
  column: number;
  wide: boolean;
}

/**
 * The reducer owns tab identity across all groups, including duplicates. Keep visited views in
 * first-mount order: moving an iframe in the DOM would reload it. A seat tab can own several views.
 * Restored, unvisited tabs are just descriptors. Closing or replacing one drops all its views.
 */
export function reconcilePanes(
  previous: readonly OpenPane[],
  groups: readonly WorkbenchGroup[],
  visible: readonly WorkbenchGroup[],
  wideColumns: readonly boolean[] = [],
): readonly OpenPane[] {
  const open = new Map(groups.flatMap((group) => group.tabs.map((tab) => [tab.id, tab] as const)));
  const active = new Map<string, OpenPane>();
  visible.forEach((group, column) => {
    const tab = group.tabs.find((item) => item.id === group.activeTabId) ?? group.tabs[0];
    if (!tab) return;
    const key = workbenchScrollTabKey(tab.childId ? `${tab.id}\u0000${tab.childId}` : tab.id, tab.kind);
    active.set(key, { key, tab, groupId: group.id, column, wide: wideColumns[column] ?? false });
  });

  const panes: OpenPane[] = [];
  for (const pane of previous) {
    const current = open.get(pane.tab.id);
    if (!current || current.childId !== pane.tab.childId) continue;
    const next = active.get(pane.key);
    if (next) {
      active.delete(pane.key);
      panes.push(next.tab === pane.tab && next.column === pane.column && next.wide === pane.wide && next.groupId === pane.groupId ? pane : next);
    } else {
      panes.push(pane.column === -1 ? pane : { ...pane, column: -1 });
    }
  }
  panes.push(...active.values());
  return previous.length === panes.length && previous.every((item, i) => item === panes[i]) ? previous : panes;
}
