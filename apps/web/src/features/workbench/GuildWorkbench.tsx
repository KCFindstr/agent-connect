/**
 * Guild Workbench: the unified, overlaid N-column surface that replaces the Inspector, Project Talk, and
 * Whiteboard drawers on the campus. Docked, it floats on the right over the full-size 3D Guildhouse
 * (which never resizes); dragging its left edge to within 75px of the window edge snaps it to full
 * screen, where 1 to 4 resizable columns sit side by side and the campus sleeps at 0 FPS.
 */
import { Columns2 } from "lucide-react";
import type { ReactElement } from "react";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useViewport } from "../../hooks";
import { useI18n } from "../../i18n";
import { useUiStore } from "../../stores";
import { PanelResizeHandle, cx, useResizableWidth } from "../../ui";
import { WorkbenchActivityRail } from "./WorkbenchActivityRail";
import { WorkbenchColumnGroup } from "./WorkbenchColumnGroup";
import type { WorkbenchHostActions } from "./WorkbenchPane";
import { WorkbenchHostContext } from "./WorkbenchPane";
import type { TabContextRequest } from "./WorkbenchTabBar";
import { WorkbenchTabContextMenu } from "./WorkbenchTabContextMenu";
import { useElementWidth } from "./useElementWidth";
import { useHudTopBandPx } from "./useHudTopBand";
import { useDividerDrag } from "./useWorkbenchDividerDrag";
import { columnsNeededWidthPx, dockedContentWidthPx, isWorkbenchVisible, WORKBENCH_PANEL_BORDER_PX } from "./workbenchChrome";
import { computePaneWidthsPx, selectVisibleGroups, shouldSnapToFullscreen, visibleGroupCountForWidth } from "./workbenchLayout";
import {
  WORKBENCH_DIVIDER_PX,
  WORKBENCH_MIN_DOCKED_WIDTH_PX,
  WORKBENCH_MIN_PANE_PX,
  WORKBENCH_RAIL_PX,
} from "./workbenchTypes";

interface DividerProps {
  leftWidthPx: number;
  rightWidthPx: number;
  getLeftWidth: () => number;
  onMoveTo: (leftWidthPx: number) => void;
  onDraggingChange: (dragging: boolean) => void;
}

function WorkbenchDivider({ leftWidthPx, rightWidthPx, getLeftWidth, onMoveTo, onDraggingChange }: DividerProps): ReactElement {
  const { t } = useI18n();
  const { handleProps } = useDividerDrag({ getLeftWidth, onMoveTo, onDraggingChange });
  return (
    <PanelResizeHandle
      variant="seam"
      label={t("common.resizePanel")}
      value={leftWidthPx}
      min={WORKBENCH_MIN_PANE_PX}
      max={Math.max(WORKBENCH_MIN_PANE_PX, leftWidthPx + rightWidthPx - WORKBENCH_MIN_PANE_PX)}
      handleProps={handleProps}
    />
  );
}

function WorkbenchColumns({ onContextMenu }: { onContextMenu: (request: TabContextRequest) => void }): ReactElement {
  const { t } = useI18n();
  const groups = useUiStore((state) => state.workbench.groups);
  const activeGroupId = useUiStore((state) => state.workbench.activeGroupId);
  const soloGroupId = useUiStore((state) => state.workbench.soloGroupId);
  const setActiveGroup = useUiStore((state) => state.setActiveWorkbenchGroup);
  const containerRef = useRef<HTMLDivElement>(null);
  const width = useElementWidth(containerRef);
  const [resizing, setResizing] = useState(false);

  const visibleCount = visibleGroupCountForWidth(width, groups.length);
  const visible = selectVisibleGroups(groups, activeGroupId, soloGroupId, visibleCount);
  const widths = computePaneWidthsPx(width, visible.map((group) => group.weight));
  const hiddenCount = soloGroupId === null ? groups.length - visible.length : 0;
  const activeIndex = Math.max(0, groups.findIndex((group) => group.id === activeGroupId));

  const layoutRef = useRef({ width, visibleCount });
  layoutRef.current = { width, visibleCount };

  /** Visible columns and their live pixel widths, read from the store so every drag frame starts from truth. */
  const readLayout = useCallback(() => {
    const { workbench } = useUiStore.getState();
    const { width: available, visibleCount: count } = layoutRef.current;
    const shown = selectVisibleGroups(workbench.groups, workbench.activeGroupId, workbench.soloGroupId, count);
    return { workbench, shown, available, pixels: computePaneWidthsPx(available, shown.map((group) => group.weight)) };
  }, []);

  const moveDivider = useCallback(
    (visibleLeftIndex: number, desiredLeftPx: number): void => {
      const { workbench, shown, available, pixels } = readLayout();
      const left = shown[visibleLeftIndex];
      if (!left || !shown[visibleLeftIndex + 1]) return;
      const delta = Math.round(desiredLeftPx - (pixels[visibleLeftIndex] ?? 0));
      if (delta === 0) return;
      // The resize reducer weighs every column: scale the budget so the visible subset keeps its share.
      const share = shown.reduce((sum, group) => sum + group.weight, 0);
      const budget = share > 0 ? available / share : available;
      const globalLeft = workbench.groups.findIndex((group) => group.id === left.id);
      useUiStore.getState().resizeWorkbenchGroups(globalLeft, delta, budget);
    },
    [readLayout],
  );

  return (
    <div ref={containerRef} className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex min-h-0 min-w-0 flex-1">
        {visible.map((group, index) => (
          <Fragment key={group.id}>
            {index > 0 ? (
              <WorkbenchDivider
                leftWidthPx={widths[index - 1] ?? 0}
                rightWidthPx={widths[index] ?? 0}
                getLeftWidth={() => readLayout().pixels[index - 1] ?? 0}
                onMoveTo={(next) => moveDivider(index - 1, next)}
                onDraggingChange={setResizing}
              />
            ) : null}
            <WorkbenchColumnGroup
              group={group}
              active={group.id === (activeGroupId ?? visible[0]?.id)}
              multi={visible.length > 1}
              widthPx={widths[index] ?? 0}
              fill={visible.length === 1}
              resizing={resizing}
              onContextMenu={onContextMenu}
            />
          </Fragment>
        ))}
      </div>
      {hiddenCount > 0 ? (
        <div className="flex flex-none items-center justify-end border-t border-gold/40 bg-vellum/60 px-2 py-1">
          <button
            type="button"
            aria-label={t("workbench.groups.switch", { current: activeIndex + 1, total: groups.length })}
            title={t("workbench.groups.switch", { current: activeIndex + 1, total: groups.length })}
            onClick={() => {
              const next = groups[(activeIndex + 1) % groups.length];
              if (next) setActiveGroup(next.id);
            }}
            className={cx(
              "inline-flex h-6 items-center gap-1 rounded-full border-2 border-gold bg-parchment-elevated px-2.5 text-[12px] font-extrabold text-ink shadow-xs",
              "hover:bg-vellum focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky",
            )}
          >
            <Columns2 size={13} strokeWidth={2.4} aria-hidden="true" />
            <span className="tabular-nums">{`${activeIndex + 1}/${groups.length}`}</span>
          </button>
        </div>
      ) : null}
    </div>
  );
}

function SnapOverlay(): ReactElement {
  const { t } = useI18n();
  return (
    <div role="status" className="pointer-events-none fixed inset-0 z-40 grid place-items-center border-4 border-sky/70 bg-sky/15">
      <span className="rounded-full border-2 border-sky bg-parchment-elevated px-4 py-2 font-display text-[14px] font-extrabold text-ink shadow-lg">
        {t("workbench.snapFullscreen")}
      </span>
    </div>
  );
}

function DockedShell({ onContextMenu }: { onContextMenu: (request: TabContextRequest) => void }): ReactElement {
  const { t } = useI18n();
  const { width: viewportWidth } = useViewport();
  const dockedWidthPx = useUiStore((state) => state.workbench.dockedWidthPx);
  const setDockedWidth = useUiStore((state) => state.setWorkbenchDockedWidth);
  const setMode = useUiStore((state) => state.setWorkbenchMode);
  const content = dockedContentWidthPx(dockedWidthPx, viewportWidth);
  const chromePx = WORKBENCH_RAIL_PX + WORKBENCH_PANEL_BORDER_PX;
  // A live drag may run to the window edge (that is the full-screen snap zone); a released one is re-clamped.
  const maxLive = Math.max(WORKBENCH_MIN_DOCKED_WIDTH_PX, viewportWidth - chromePx);
  const { width, dragging, handleProps } = useResizableWidth({
    initial: content,
    min: Math.min(WORKBENCH_MIN_DOCKED_WIDTH_PX, maxLive),
    max: maxLive,
    controlled: true,
    onCommit: (next) => {
      const windowWidth = window.innerWidth;
      if (shouldSnapToFullscreen(windowWidth - (next + chromePx))) setMode("fullscreen");
      else setDockedWidth(dockedContentWidthPx(next, windowWidth), windowWidth);
    },
  });
  const shownWidth = dragging ? width : content;
  const snapping = dragging && shouldSnapToFullscreen(viewportWidth - (shownWidth + chromePx));

  return (
    <>
      <aside
        aria-label={t("workbench.title")}
        style={{ width: shownWidth + chromePx }}
        className="pcr-panel pcr-panel--no-inner pcr-drawer pcr-drawer--right absolute inset-y-0 right-0 z-20 max-w-full"
      >
        <PanelResizeHandle variant="edge-seam" label={t("common.resizePanel")} value={shownWidth} min={Math.min(WORKBENCH_MIN_DOCKED_WIDTH_PX, maxLive)} max={maxLive} handleProps={handleProps} />
        <div className={cx("flex min-h-0 min-w-0 flex-1 overflow-clip rounded-[inherit]", dragging && "pointer-events-none select-none")}>
          <WorkbenchColumns onContextMenu={onContextMenu} />
          <WorkbenchActivityRail />
        </div>
      </aside>
      {snapping ? <SnapOverlay /> : null}
    </>
  );
}

function FullscreenShell({ onContextMenu }: { onContextMenu: (request: TabContextRequest) => void }): ReactElement {
  const { t } = useI18n();
  const bandPx = useHudTopBandPx();
  return (
    <section
      aria-label={t("workbench.title")}
      style={{ paddingTop: bandPx }}
      className="pcr-panel pcr-panel--no-inner absolute inset-0 z-20 flex flex-col overflow-clip rounded-none border-0 shadow-none"
    >
      {/* The HUD crest and orb row float over this band, so it stays free of workbench content. */}
      <div aria-hidden="true" className="absolute inset-x-0 top-0 border-b-2 border-gold/50 bg-vellum/60" style={{ height: bandPx }} />
      <div className="flex min-h-0 min-w-0 flex-1 overflow-clip">
        <WorkbenchColumns onContextMenu={onContextMenu} />
        <WorkbenchActivityRail />
      </div>
    </section>
  );
}

/** Splitting a docked workbench widens it to fit the new column, or expands to full screen when it cannot. */
function useDockedColumnFit(): void {
  const mode = useUiStore((state) => state.workbench.mode);
  const groupCount = useUiStore((state) => state.workbench.groups.length);
  const soloGroupId = useUiStore((state) => state.workbench.soloGroupId);
  const previousCount = useRef(groupCount);
  useEffect(() => {
    const grew = groupCount > previousCount.current;
    previousCount.current = groupCount;
    if (!grew || mode !== "docked" || soloGroupId !== null) return;
    const ui = useUiStore.getState();
    const windowWidth = window.innerWidth;
    const needed = columnsNeededWidthPx(groupCount, WORKBENCH_MIN_PANE_PX, WORKBENCH_DIVIDER_PX);
    if (needed > dockedContentWidthPx(Number.MAX_SAFE_INTEGER, windowWidth)) {
      ui.setWorkbenchMode("fullscreen");
    } else if (dockedContentWidthPx(ui.workbench.dockedWidthPx, windowWidth) < needed) {
      ui.setWorkbenchDockedWidth(needed, windowWidth);
    }
  }, [groupCount, mode, soloGroupId]);
}

export type GuildWorkbenchProps = WorkbenchHostActions;

export function GuildWorkbench({ onFocusSeat, onFocusProject }: GuildWorkbenchProps): ReactElement | null {
  const visible = useUiStore((state) => isWorkbenchVisible(state));
  const fullscreen = useUiStore((state) => state.workbench.mode === "fullscreen");
  const [menu, setMenu] = useState<TabContextRequest | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []);
  useEffect(() => {
    setMenu(null);
  }, [visible, fullscreen]);
  const host = useMemo<WorkbenchHostActions>(
    () => ({
      ...(onFocusSeat ? { onFocusSeat } : {}),
      ...(onFocusProject ? { onFocusProject } : {}),
    }),
    [onFocusSeat, onFocusProject],
  );
  useDockedColumnFit();

  if (!visible) return null;
  return (
    <WorkbenchHostContext.Provider value={host}>
      {fullscreen ? <FullscreenShell onContextMenu={setMenu} /> : <DockedShell onContextMenu={setMenu} />}
      <WorkbenchTabContextMenu request={menu} onClose={closeMenu} />
    </WorkbenchHostContext.Provider>
  );
}
