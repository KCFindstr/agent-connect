import type { ReactElement } from "react";
import { memo, useLayoutEffect, useRef, useState } from "react";

import { usePauseMedia } from "../../hooks/usePauseMedia";
import { useUiStore } from "../../stores";
import { cx } from "../../ui";
import { RetainedView } from "../../ui/lib/RetainedView";
import { WHITEBOARD_COLUMNS_MIN_PX, WorkbenchPane } from "./WorkbenchPane";
import { reconcilePanes, type OpenPane } from "./workbenchPanes";
import { clearWorkbenchScrollSnapshots, pruneWorkbenchScrollSnapshots, useWorkbenchScrollPreservation } from "./workbenchScroll";
import type { TabContextRequest } from "./WorkbenchTabBar";
import { WorkbenchTabBar, dropWorkbenchTabDragOnGroup, hasWorkbenchTabDrag, tabDomIdOf } from "./WorkbenchTabBar";
import type { WorkbenchGroup } from "./workbenchTypes";

const INTERACTIVE_SELECTOR = "button, a[href], input, textarea, select, summary, [contenteditable], [role='button'], [role='tab']";

function activateGroup(id: string): void {
  const ui = useUiStore.getState();
  if (ui.workbench.activeGroupId !== id) ui.setActiveWorkbenchGroup(id);
}

interface ColumnProps {
  group: WorkbenchGroup;
  idBase: string;
  index: number;
}

/** Tab strips occupy the first row. Panels share a single parent so splitting never reparents a view. */
export function WorkbenchColumnGroup({ group, idBase, index, active, multi, shown, onContextMenu }: ColumnProps & {
  active: boolean;
  multi: boolean;
  shown: boolean;
  onContextMenu: (request: TabContextRequest) => void;
}): ReactElement {
  const gridColumn = 2 * index + 1;
  return (
    <>
      <div
        data-workbench-group={group.id}
        data-active={active ? "true" : undefined}
        style={{ gridColumn, gridRow: 1 }}
        className="min-w-0"
        onPointerDownCapture={() => activateGroup(group.id)}
        onFocusCapture={() => activateGroup(group.id)}
      >
        <WorkbenchTabBar shown={shown} group={group} groupActive={active} idBase={idBase} onContextMenu={onContextMenu} />
      </div>
      {multi && active ? (
        <span aria-hidden="true" style={{ gridColumn, gridRow: "1 / -1" }} className="pointer-events-none z-10 ring-2 ring-inset ring-gold-deep/70" />
      ) : null}
    </>
  );
}

const TabPanel = memo(function TabPanel({ pane, idBase, wide, resizing }: {
  idBase: string;
  pane: OpenPane;
  wide: boolean;
  resizing: boolean;
}): ReactElement {
  const ref = useRef<HTMLDivElement>(null);
  const { tab, key, groupId, column: index } = pane;
  useWorkbenchScrollPreservation(ref, key, tab.focusNonce);
  usePauseMedia(ref);
  const pinIfPreview = (): void => {
    if (tab.preview) useUiStore.getState().pinWorkbenchTab(groupId, tab.id);
  };
  return (
    <div
      ref={ref}
      role="tabpanel"
      id={index >= 0 ? `${idBase}-panel-${groupId}` : undefined}
      aria-labelledby={tabDomIdOf(idBase, tab.id)}
      style={{ gridColumn: Math.max(1, 2 * index + 1), gridRow: 2 }}
      onFocusCapture={() => activateGroup(groupId)}
      onPointerDownCapture={(event) => {
        activateGroup(groupId);
        if (event.target instanceof Element && event.target.closest(INTERACTIVE_SELECTOR)) pinIfPreview();
      }}
      onKeyDownCapture={pinIfPreview}
      onDragOver={(event) => {
        if (!hasWorkbenchTabDrag()) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
      }}
      onDrop={(event) => {
        if (!hasWorkbenchTabDrag()) return;
        event.preventDefault();
        dropWorkbenchTabDragOnGroup(groupId);
      }}
      className={cx("flex min-h-0 min-w-0 flex-col", resizing && "pointer-events-none select-none")}
    >
      <WorkbenchPane groupId={groupId} tab={tab} wide={wide} />
    </div>
  );
});

export function WorkbenchPanels({ groups, visible, widths, idBase, resizing }: {
  groups: readonly WorkbenchGroup[];
  visible: readonly WorkbenchGroup[];
  widths: readonly number[];
  idBase: string;
  resizing: boolean;
}): ReactElement {
  const [previous, setPrevious] = useState<readonly OpenPane[]>([]);
  const panes = reconcilePanes(previous, groups, visible, widths.map((width) => width >= WHITEBOARD_COLUMNS_MIN_PX));
  if (panes !== previous) setPrevious(panes);

  // A seat tab can own both a hidden conversation and its profile. Prune by open view,
  // after layout cleanup has captured the last scroll position, not by the current tab kind.
  useLayoutEffect(() => {
    pruneWorkbenchScrollSnapshots(new Set(panes.map((pane) => pane.key)));
  }, [panes]);
  useLayoutEffect(() => clearWorkbenchScrollSnapshots, []);

  return (
    <>
      {panes.map((pane) => (
        <RetainedView key={pane.key} visible={pane.column >= 0}>
          <TabPanel
            pane={pane}
            idBase={idBase}
            wide={pane.wide}
            resizing={pane.column >= 0 && resizing}
          />
        </RetainedView>
      ))}
    </>
  );
}
