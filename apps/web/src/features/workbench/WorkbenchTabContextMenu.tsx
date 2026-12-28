/** VS Code-style right-click menu for a workbench tab; dismisses on Escape, outside press, scroll, or resize. */
import type { LucideIcon } from "lucide-react";
import { ArrowLeft, ArrowRight, Columns2, CopyPlus, Maximize2, Minimize2, Pin, X, XCircle } from "lucide-react";
import type { KeyboardEvent, ReactElement } from "react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { isImeComposing, useFocusScopeStore, useRegisterFocusScope } from "../../hooks";
import { useI18n } from "../../i18n";
import type { TranslationKey } from "../../i18n";
import { useGuildStore, useUiStore } from "../../stores";
import { cx } from "../../ui";
import { resolveArtifactProvenance } from "../shared/artifactProvenance";
import type { WorkspacePathTarget } from "../shared/workspacePathActions";
import { workspacePathActions, runWorkspacePathAction } from "../shared/workspacePathActions";
import type { TabContextRequest } from "./WorkbenchTabBar";
import { MAX_WORKBENCH_GROUPS } from "./workbenchTypes";

const MARGIN_PX = 8;

interface MenuEntry {
  key: string;
  labelKey: TranslationKey;
  icon: LucideIcon;
  disabled?: boolean;
  run: () => void;
}

export interface WorkbenchTabContextMenuProps {
  request: TabContextRequest | null;
  onClose: () => void;
}

export function WorkbenchTabContextMenu({ request, onClose }: WorkbenchTabContextMenuProps): ReactElement | null {
  return request ? <TabContextMenuBody request={request} onClose={onClose} /> : null;
}

function TabContextMenuBody({ request, onClose }: { request: TabContextRequest; onClose: () => void }): ReactElement | null {
  const { t } = useI18n();
  const workbench = useUiStore((state) => state.workbench);
  const pathActions = useGuildStore((state) => state.capabilities.workspacePathActions);
  const canCopyPath = useGuildStore((state) => state.capabilities.workspacePathActions || state.capabilities.workspaceFileRead);
  const boards = useGuildStore((state) => state.whiteboardsByProject);
  const menuRef = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<{ left: number; top: number } | null>(null);
  const modalOpen = useFocusScopeStore((state) => state.stack.some((entry) => entry.scope === "modal"));
  useRegisterFocusScope("composer", true);

  // Dismiss whenever a modal enters the focus stack so the menu never floats above it or steals Escape.
  useEffect(() => {
    if (modalOpen) onClose();
  }, [modalOpen, onClose]);

  // Measure, then clamp the menu inside the window so a right-click near an edge never clips it.
  useLayoutEffect(() => {
    const menu = menuRef.current;
    const vw = document.documentElement.clientWidth;
    const vh = document.documentElement.clientHeight;
    const width = menu?.offsetWidth ?? 0;
    const height = menu?.offsetHeight ?? 0;
    setPlace({
      left: Math.max(MARGIN_PX, Math.min(request.x, vw - width - MARGIN_PX)),
      top: Math.max(MARGIN_PX, Math.min(request.y, vh - height - MARGIN_PX)),
    });
  }, [request]);

  useEffect(() => {
    menuRef.current?.querySelector<HTMLElement>("[role='menuitem']:not([disabled])")?.focus({ preventScroll: true });
    const onPointerDown = (event: PointerEvent): void => {
      if (event.target instanceof Node && menuRef.current?.contains(event.target)) return;
      onClose();
    };
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== "Escape" || isImeComposing(event)) return;
      if (useFocusScopeStore.getState().stack.some((entry) => entry.scope === "modal")) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    // Scrolling or resizing moves the anchor point away from the tab it was opened on.
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", onClose, true);
    window.addEventListener("resize", onClose);
    window.addEventListener("blur", onClose);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", onClose, true);
      window.removeEventListener("resize", onClose);
      window.removeEventListener("blur", onClose);
    };
  }, [onClose]);

  const ui = useUiStore.getState();
  const groupIndex = workbench.groups.findIndex((group) => group.id === request.groupId);
  const group = workbench.groups[groupIndex];
  const tab = group?.tabs.find((candidate) => candidate.id === request.tabId);
  if (!group || !tab) return null;

  const tabIndex = group.tabs.findIndex((candidate) => candidate.id === tab.id);
  const multiGroup = workbench.groups.length > 1;
  const soloed = workbench.soloGroupId === group.id;
  const leftGroup = workbench.groups[groupIndex - 1];
  const rightGroup = workbench.groups[groupIndex + 1];

  const pathTarget = ((): WorkspacePathTarget | null => {
    if (!canCopyPath || tab.projectId === undefined) return null;
    if ((tab.kind === "file" || tab.kind === "diff") && tab.relPath !== undefined) return { projectId: tab.projectId, relPath: tab.relPath, seatId: tab.seatId };
    if (tab.kind !== "artifact" || tab.artifactId === undefined) return null;
    const artifact = boards[tab.projectId]?.artifacts.find((candidate) => candidate.artifactId === tab.artifactId);
    if (!artifact || artifact.provenance?.kind === "generated") return null;
    const relPath = resolveArtifactProvenance(artifact).relPath;
    if (!relPath) return null;
    return { projectId: artifact.projectId, relPath, seatId: artifact.pinnedBySeatId ?? undefined };
  })();
  const visiblePathActions = pathTarget
    ? workspacePathActions(pathTarget.relPath).filter(({ id }) => pathActions || id === "copyFullPath")
    : [];
  const pathEntries: (MenuEntry | "separator")[] =
    pathTarget && visiblePathActions.length > 0
      ? [
          ...visiblePathActions.map(({ id, icon, menuLabelKey }) => ({
            key: id,
            labelKey: menuLabelKey,
            icon,
            run: () => void runWorkspacePathAction(id, pathTarget),
          })),
          "separator" as const,
        ]
      : [];

  const entries: (MenuEntry | "separator")[] = [
    ...pathEntries,
    ...(tab.preview ? [{ key: "pin", labelKey: "workbench.tabMenu.pin" as const, icon: Pin, run: () => ui.pinWorkbenchTab(group.id, tab.id) }] : []),
    {
      key: "split",
      labelKey: "workbench.tabMenu.splitRight",
      icon: Columns2,
      disabled: workbench.groups.length >= MAX_WORKBENCH_GROUPS || (tab.kind === "btw" && group.tabs.length === 1),
      run: () => ui.splitWorkbenchTabRight(group.id, tab.id),
    },
    // A seat has one `/btw` side question, so a copy of its tab would only mirror it.
    ...(tab.kind === "btw"
      ? []
      : [{ key: "duplicate", labelKey: "workbench.tabMenu.duplicate" as const, icon: CopyPlus, run: () => ui.duplicateWorkbenchTab(group.id, tab.id) }]),
    ...(multiGroup
      ? [
          {
            key: "moveLeft",
            labelKey: "workbench.tabMenu.moveLeft" as const,
            icon: ArrowLeft,
            disabled: !leftGroup,
            run: () => leftGroup && ui.moveWorkbenchTab(group.id, tab.id, leftGroup.id),
          },
          {
            key: "moveRight",
            labelKey: "workbench.tabMenu.moveRight" as const,
            icon: ArrowRight,
            disabled: !rightGroup,
            run: () => rightGroup && ui.moveWorkbenchTab(group.id, tab.id, rightGroup.id),
          },
          {
            key: "solo",
            labelKey: soloed ? ("workbench.tabMenu.restoreGroup" as const) : ("workbench.tabMenu.maximizeGroup" as const),
            icon: soloed ? Minimize2 : Maximize2,
            run: () => ui.toggleWorkbenchSoloGroup(group.id),
          },
        ]
      : []),
    "separator",
    { key: "close", labelKey: "workbench.tabMenu.close", icon: X, run: () => ui.closeWorkbenchTab(group.id, tab.id) },
    { key: "closeOthers", labelKey: "workbench.tabMenu.closeOthers", icon: XCircle, disabled: group.tabs.length <= 1, run: () => ui.closeOtherWorkbenchTabs(group.id, tab.id) },
    { key: "closeRight", labelKey: "workbench.tabMenu.closeRight", icon: XCircle, disabled: tabIndex >= group.tabs.length - 1, run: () => ui.closeWorkbenchTabsToRight(group.id, tab.id) },
    { key: "closeAll", labelKey: "workbench.tabMenu.closeAll", icon: XCircle, run: () => ui.closeAllWorkbenchTabs() },
  ];

  const onMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("[role='menuitem']:not([disabled])"));
    if (items.length === 0) return;
    const index = items.indexOf(document.activeElement instanceof HTMLElement ? document.activeElement : items[0]!);
    const next =
      event.key === "ArrowDown" ? (index + 1) % items.length : event.key === "ArrowUp" ? (index - 1 + items.length) % items.length : event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : null;
    if (next === null) return;
    event.preventDefault();
    items[next]?.focus();
  };

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      aria-label={t("workbench.tabMenu.label")}
      onKeyDown={onMenuKeyDown}
      onContextMenu={(event) => event.preventDefault()}
      className={cx("pcr-menu", place === null && "invisible")}
      style={{ left: place?.left ?? request.x, top: place?.top ?? request.y }}
    >
      {entries.map((entry, index) =>
        entry === "separator" ? (
          <div key={`sep-${index}`} role="separator" className="pcr-menu-separator" />
        ) : (
          <button
            key={entry.key}
            type="button"
            role="menuitem"
            disabled={entry.disabled}
            className="pcr-menu-item disabled:cursor-not-allowed disabled:opacity-45"
            onClick={() => {
              entry.run();
              onClose();
            }}
          >
            <entry.icon size={13} aria-hidden="true" className="flex-none" />
            <span className="min-w-0 truncate">{t(entry.labelKey)}</span>
          </button>
        ),
      )}
    </div>,
    document.body,
  );
}
