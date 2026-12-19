/**
 * Horizontally scrollable tab strip of one workbench column. Click focuses, double-click pins a preview
 * tab, middle-click closes, right-click opens the tab menu, and tabs drag to reorder or move between
 * columns. Layout controls (split, expand, close) live on the Activity Rail, never here.
 */
import { Plus, X } from "lucide-react";
import type { DragEvent, KeyboardEvent, MouseEvent, ReactElement } from "react";
import { useEffect, useId, useRef, useState } from "react";

import { useI18n } from "../../i18n";
import { childThreadKey, podThreadKey, seatThreadKey } from "../../services";
import { isBtwActive, liveSeats, useBtwStore, useChatUnreadStore, useGuildStore, useUiStore } from "../../stores";
import { CountBubble, GuildMenu, cx } from "../../ui";
import { WorkbenchTabIcon, useWorkbenchTabMeta } from "./WorkbenchTabIcon";
import { WORKBENCH_EXTRA_TAB_VIEWS, WORKBENCH_VIEW_META, isWorkbenchViewAvailable } from "./workbenchViews";
import { openWorkbenchView } from "./workbenchOpeners";
import type { WorkbenchGroup, WorkbenchTab } from "./workbenchTypes";

const DRAG_MIME = "application/x-acr-workbench-tab";

interface TabDrag {
  groupId: string;
  tabId: string;
}

/** The tab being dragged: `dataTransfer` payloads are unreadable during `dragover`, so it lives here. */
let activeDrag: TabDrag | null = null;

export interface TabContextRequest {
  x: number;
  y: number;
  groupId: string;
  tabId: string;
}

/** True while a workbench tab is mid-drag (panes accept it as a drop onto their column). */
export function hasWorkbenchTabDrag(): boolean {
  return activeDrag !== null;
}

/** Moves the dragged tab to the end of `group` (a drop on a column's pane rather than on its tab strip). */
export function dropWorkbenchTabDragOnGroup(group: WorkbenchGroup): void {
  const drag = activeDrag;
  activeDrag = null;
  if (!drag || drag.groupId === group.id) return;
  useUiStore.getState().moveWorkbenchTab(drag.groupId, drag.tabId, group.id);
}

interface DropMark {
  tabId: string;
  side: "before" | "after";
}

interface TabItemProps {
  group: WorkbenchGroup;
  tab: WorkbenchTab;
  index: number;
  active: boolean;
  groupActive: boolean;
  mark: DropMark | null;
  onMark: (mark: DropMark | null) => void;
  onDropAt: (index: number) => void;
  onContextMenu: (request: TabContextRequest) => void;
  tabDomId: string;
  panelDomId: string;
}

function tabUnreadThreadKey(tab: WorkbenchTab): string | null {
  if (tab.kind === "seat_chat" && tab.seatId) {
    return tab.childId ? childThreadKey(tab.seatId, tab.childId) : seatThreadKey(tab.seatId);
  }
  if (tab.kind === "project_talk" && tab.projectId) {
    return podThreadKey(tab.projectId);
  }
  return null;
}

function WorkbenchTabItem({ group, tab, index, active, groupActive, mark, onMark, onDropAt, onContextMenu, tabDomId, panelDomId }: TabItemProps): ReactElement {
  const { t } = useI18n();
  const focusTab = useUiStore((state) => state.focusWorkbenchTab);
  const pinTab = useUiStore((state) => state.pinWorkbenchTab);
  const closeTab = useUiStore((state) => state.closeWorkbenchTab);
  const { label, seat, pod } = useWorkbenchTabMeta(tab);
  const unreadThreadKey = tabUnreadThreadKey(tab);
  const unreadCount = useChatUnreadStore((state) => (unreadThreadKey ? (state.unreadByThread[unreadThreadKey] ?? 0) : 0));
  const showUnread = !active && unreadCount > 0;
  const btwRunning = useBtwStore((state) => tab.kind === "btw" && tab.seatId !== undefined && isBtwActive(state.bySeat[tab.seatId]));
  const preview = tab.preview === true;
  const markSide = mark?.tabId === tab.id ? mark.side : null;
  const itemRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (active) itemRef.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [active]);

  const onDragOver = (event: DragEvent<HTMLDivElement>): void => {
    if (!activeDrag) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = "move";
    const rect = event.currentTarget.getBoundingClientRect();
    onMark({ tabId: tab.id, side: event.clientX < rect.left + rect.width / 2 ? "before" : "after" });
  };

  return (
    <div
      ref={itemRef}
      role="presentation"
      draggable
      title={preview ? `${label} (${t("workbench.previewTab")})` : label}
      onDragStart={(event) => {
        activeDrag = { groupId: group.id, tabId: tab.id };
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData(DRAG_MIME, tab.id);
      }}
      onDragEnd={() => {
        activeDrag = null;
        onMark(null);
      }}
      onDragOver={onDragOver}
      onDrop={(event) => {
        if (!activeDrag) return;
        event.preventDefault();
        event.stopPropagation();
        onDropAt(markSide === "after" ? index + 1 : index);
      }}
      onMouseDown={(event) => {
        // Middle click would start the browser's autoscroll; it closes the tab instead.
        if (event.button === 1) event.preventDefault();
      }}
      onAuxClick={(event: MouseEvent<HTMLDivElement>) => {
        if (event.button !== 1) return;
        event.preventDefault();
        closeTab(group.id, tab.id);
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        onContextMenu({ x: event.clientX, y: event.clientY, groupId: group.id, tabId: tab.id });
      }}
      className={cx(
        "group relative flex h-full max-w-[12rem] min-w-[5.5rem] flex-none items-center border-e border-gold/30 text-[12.5px] transition-colors",
        active ? "bg-parchment-elevated text-ink" : "bg-vellum/45 text-ink-soft hover:bg-vellum/80 hover:text-ink",
        markSide === "before" && "shadow-[inset_3px_0_0_var(--color-sky)]",
        markSide === "after" && "shadow-[inset_-3px_0_0_var(--color-sky)]",
      )}
    >
      {active ? (
        <span aria-hidden="true" className={cx("absolute inset-x-0 top-0 h-[2.5px]", groupActive ? "bg-gold-deep" : "bg-ink-muted/50")} />
      ) : null}
      <button
        type="button"
        role="tab"
        id={tabDomId}
        aria-selected={active}
        aria-controls={active ? panelDomId : undefined}
        aria-label={showUnread ? `${label} · ${t("notices.new_message.unread", { count: unreadCount })}` : undefined}
        tabIndex={active ? 0 : -1}
        onClick={() => focusTab(group.id, tab.id)}
        onDoubleClick={() => pinTab(group.id, tab.id)}
        className="flex h-full min-w-0 flex-1 items-center gap-1.5 ps-2 pe-1 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-sky"
      >
        <WorkbenchTabIcon tab={tab} seat={seat} pod={pod} />
        <span className={cx("min-w-0 truncate", preview && "italic", (active || showUnread) && !preview && "font-bold")}>{label}</span>
        {btwRunning ? (
          <span title={t("btw.status.streaming")} className="relative flex size-2 flex-none">
            <span aria-hidden="true" className="animate-pcr-pulse-halo absolute -inset-0.5 rounded-full bg-sky/45" />
            <span aria-hidden="true" className="relative size-2 rounded-full bg-sky-deep" />
            <span className="sr-only">{t("btw.status.streaming")}</span>
          </span>
        ) : null}
        {showUnread ? (
          <CountBubble
            count={unreadCount}
            max={9}
            className="h-4 min-w-4 flex-none border-0 px-1 text-[9.5px] leading-none shadow-none"
          />
        ) : null}
      </button>
      <button
        type="button"
        tabIndex={-1}
        aria-label={`${t("common.close")}: ${label}`}
        onClick={() => closeTab(group.id, tab.id)}
        className={cx(
          "me-1 grid size-[18px] flex-none place-items-center rounded text-ink-muted transition-opacity hover:bg-rose/20 hover:text-rose-deep",
          active ? "opacity-100" : "opacity-0 group-hover:opacity-100 focus-visible:opacity-100",
        )}
      >
        <X size={12} strokeWidth={2.6} aria-hidden="true" />
      </button>
    </div>
  );
}

export interface WorkbenchTabBarProps {
  group: WorkbenchGroup;
  groupActive: boolean;
  /** Shared `id` base so the active pane can be tied to its tab for assistive tech. */
  idBase: string;
  onContextMenu: (request: TabContextRequest) => void;
}

export function tabDomIdOf(idBase: string, tabId: string): string {
  return `${idBase}-tab-${tabId}`;
}

export function WorkbenchTabBar({ group, groupActive, idBase, onContextMenu }: WorkbenchTabBarProps): ReactElement {
  const { t } = useI18n();
  const moveTab = useUiStore((state) => state.moveWorkbenchTab);
  const focusTab = useUiStore((state) => state.focusWorkbenchTab);
  const hasSeat = useGuildStore((state) => liveSeats(state.snapshot).length > 0);
  const hasPod = useGuildStore((state) => state.snapshot?.projects.some((pod) => pod.orphanedAt === null) ?? false);
  const availability = { hasSeat, hasPod };
  const [mark, setMark] = useState<DropMark | null>(null);
  const [plusOpen, setPlusOpen] = useState(false);
  const tabListRef = useRef<HTMLDivElement>(null);
  const plusRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const panelDomId = `${idBase}-panel-${group.id}`;

  // Convert vertical mouse-wheel scrolling into horizontal scrolling when workbench tabs overflow.
  useEffect(() => {
    const el = tabListRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent): void => {
      if (el.scrollWidth <= el.clientWidth) return;
      if (event.deltaY === 0 || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
      el.scrollLeft += event.deltaY;
      event.preventDefault();
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  const dropAt = (index: number): void => {
    const drag = activeDrag;
    activeDrag = null;
    setMark(null);
    if (!drag) return;
    let target = index;
    if (drag.groupId === group.id) {
      const from = group.tabs.findIndex((tab) => tab.id === drag.tabId);
      if (from < 0) return;
      if (target > from) target -= 1;
    }
    moveTab(drag.groupId, drag.tabId, group.id, target);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const count = group.tabs.length;
    if (count === 0) return;
    const current = Math.max(
      group.tabs.findIndex((tab) => tab.id === group.activeTabId),
      0,
    );
    const next =
      event.key === "ArrowRight" ? (current + 1) % count : event.key === "ArrowLeft" ? (current - 1 + count) % count : event.key === "Home" ? 0 : event.key === "End" ? count - 1 : null;
    if (next === null) return;
    const target = group.tabs[next];
    if (!target) return;
    event.preventDefault();
    focusTab(group.id, target.id);
    const button = event.currentTarget.querySelector<HTMLButtonElement>(`[id="${CSS.escape(tabDomIdOf(idBase, target.id))}"]`);
    button?.focus();
  };

  return (
    <div className={cx("flex h-8 min-w-0 flex-none items-stretch border-b-2 bg-vellum/55", groupActive ? "border-gold" : "border-gold/40")}>
      <div
        ref={tabListRef}
        role="tablist"
        aria-orientation="horizontal"
        aria-label={t("workbench.title")}
        onKeyDown={onKeyDown}
        onDragOver={(event) => {
          if (!activeDrag) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = "move";
          setMark(null);
        }}
        onDrop={(event) => {
          if (!activeDrag) return;
          event.preventDefault();
          dropAt(group.tabs.length);
        }}
        onDragLeave={(event) => {
          if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setMark(null);
        }}
        className="pcr-no-scrollbar flex min-w-0 flex-1 items-stretch overflow-x-auto overflow-y-hidden"
      >
        {group.tabs.map((tab, index) => (
          <WorkbenchTabItem
            key={tab.id}
            group={group}
            tab={tab}
            index={index}
            active={tab.id === group.activeTabId}
            groupActive={groupActive}
            mark={mark}
            onMark={setMark}
            onDropAt={dropAt}
            onContextMenu={onContextMenu}
            tabDomId={tabDomIdOf(idBase, tab.id)}
            panelDomId={panelDomId}
          />
        ))}
      </div>
      <button
        ref={plusRef}
        type="button"
        aria-label={t("workbench.newTab")}
        title={t("workbench.newTab")}
        aria-haspopup="menu"
        aria-expanded={plusOpen}
        aria-controls={plusOpen ? menuId : undefined}
        onClick={() => setPlusOpen((open) => !open)}
        className="grid w-8 flex-none place-items-center text-ink-muted transition-colors hover:bg-vellum hover:text-ink focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-sky"
      >
        <Plus size={15} strokeWidth={2.4} aria-hidden="true" />
      </button>
      <GuildMenu
        id={menuId}
        open={plusOpen}
        onClose={() => setPlusOpen(false)}
        anchorRef={plusRef}
        align="end"
        label={t("workbench.newTab")}
        items={[
          ...WORKBENCH_VIEW_META.map(({ view, labelKey, icon: Icon }) => ({
            id: view,
            label: t(labelKey),
            icon: <Icon size={14} />,
            disabled: !isWorkbenchViewAvailable(view, availability),
            onSelect: () => openWorkbenchView(view, { groupId: group.id }),
          })),
          { kind: "separator" as const, id: "sep-extra" },
          ...WORKBENCH_EXTRA_TAB_VIEWS.map(({ view, labelKey, icon: Icon }) => ({
            id: view,
            label: t(labelKey),
            icon: <Icon size={14} />,
            disabled: !isWorkbenchViewAvailable(view, availability),
            onSelect: () => openWorkbenchView(view, { groupId: group.id }),
          })),
        ]}
      />
    </div>
  );
}
