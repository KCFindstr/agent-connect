/**
 * One column of the Guild Workbench: its tab strip plus the active tab's pane. Only the active tab is
 * mounted. Acting inside a preview tab pins it, and the active column shows a focus ring when several
 * columns are open.
 */
import type { ReactElement, ReactNode } from "react";
import { useId, useRef } from "react";

import { useUiStore } from "../../stores";
import { cx } from "../../ui";
import { WHITEBOARD_COLUMNS_MIN_PX, WorkbenchPane } from "./WorkbenchPane";
import { useWorkbenchScrollPreservation, workbenchScrollTabKey } from "./workbenchScroll";
import type { TabContextRequest } from "./WorkbenchTabBar";
import { WorkbenchTabBar, dropWorkbenchTabDragOnGroup, hasWorkbenchTabDrag, tabDomIdOf } from "./WorkbenchTabBar";
import type { WorkbenchGroup } from "./workbenchTypes";

const INTERACTIVE_SELECTOR = "button, a[href], input, textarea, select, summary, [contenteditable], [role='button'], [role='tab']";

export interface WorkbenchColumnGroupProps {
  group: WorkbenchGroup;
  hidden?: boolean;
  active: boolean;
  /** More than one column is open: the active column is outlined. */
  multi: boolean;
  /** Measured pixel width of the column (0 before the first measurement). */
  widthPx: number;
  /** The only visible column: it fills the container instead of holding a fixed width. */
  fill: boolean;
  /** A divider is being dragged: panes ignore the pointer so iframes never steal the drag. */
  resizing: boolean;
  onContextMenu: (request: TabContextRequest) => void;
}

function WorkbenchTabScrollHost({
  tabKey,
  focusNonce,
  children,
}: {
  tabKey: string | null;
  focusNonce: number | undefined;
  children: ReactNode;
}): ReactElement {
  const hostRef = useRef<HTMLDivElement>(null);
  useWorkbenchScrollPreservation(hostRef, tabKey, focusNonce);
  return (
    <div ref={hostRef} className="flex min-h-0 min-w-0 flex-1 flex-col">
      {children}
    </div>
  );
}

export function WorkbenchColumnGroup({ group, hidden = false, active, multi, widthPx, fill, resizing, onContextMenu }: WorkbenchColumnGroupProps): ReactElement {
  const idBase = useId();
  const activeTab = group.tabs.find((tab) => tab.id === group.activeTabId) ?? group.tabs[0] ?? null;
  const paneKey = activeTab ? workbenchScrollTabKey(activeTab.id, activeTab.kind) : null;
  const scrollTabKey = !hidden ? paneKey : null;
  const pinIfPreview = (): void => {
    if (activeTab?.preview) useUiStore.getState().pinWorkbenchTab(group.id, activeTab.id);
  };
  const activateGroup = (): void => {
    const ui = useUiStore.getState();
    if (ui.workbench.activeGroupId !== group.id) ui.setActiveWorkbenchGroup(group.id);
  };

  return (
    <section
      hidden={hidden}
      data-workbench-group={group.id}
      data-active={active ? "true" : undefined}
      style={fill || widthPx <= 0 ? undefined : { width: widthPx }}
      onPointerDownCapture={activateGroup}
      onFocusCapture={activateGroup}
      className={cx("relative min-h-0 min-w-0 flex-col", hidden ? "hidden" : "flex", fill || widthPx <= 0 ? "flex-1" : "flex-none")}
    >
      <WorkbenchTabBar group={group} groupActive={active} idBase={idBase} onContextMenu={onContextMenu} />
      <div
        role="tabpanel"
        id={`${idBase}-panel-${group.id}`}
        aria-labelledby={activeTab ? tabDomIdOf(idBase, activeTab.id) : undefined}
        // Acting inside a preview tab (typing, pressing a control) keeps it open as a pinned tab.
        onPointerDownCapture={(event) => {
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
          dropWorkbenchTabDragOnGroup(group);
        }}
        className={cx("flex min-h-0 min-w-0 flex-1 flex-col", resizing && "pointer-events-none select-none")}
      >
        {activeTab && paneKey ? (
          <WorkbenchTabScrollHost key={paneKey} tabKey={scrollTabKey} focusNonce={activeTab.focusNonce}>
            <WorkbenchPane groupId={group.id} tab={activeTab} wide={widthPx >= WHITEBOARD_COLUMNS_MIN_PX} />
          </WorkbenchTabScrollHost>
        ) : null}
      </div>
      {multi && active ? <span aria-hidden="true" className="pointer-events-none absolute inset-0 z-10 ring-2 ring-inset ring-gold-deep/70" /> : null}
    </section>
  );
}
