/**
 * Right-click menus for files, folders, artifacts, attachments and links, and the `⋯` menu of the
 * preview panes, both built from `richMenuActions`. One host (mounted once by the app shell) shows
 * the menu at the pointer, clamps it inside the window, and dismisses it on Escape, an outside
 * press, scroll, resize, blur or a modal opening, like the seat and workbench tab menus.
 */
import { Maximize2 } from "lucide-react";
import type { MouseEvent as ReactMouseEvent, ReactElement } from "react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { create } from "zustand";

import { isImeComposing, useFocusScopeStore, useRegisterFocusScope } from "../../hooks";
import type { TranslateFn } from "../../i18n";
import { useI18n } from "../../i18n";
import { useGuildStore, useUiStore } from "../../stores";
import { getClient } from "../../stores/guild/support";
import type { GuildMenuEntry, GuildMenuItem } from "../../ui";
import { GuildMenuList, GuildOverflowMenu, cx } from "../../ui";
import { normalizeAbsoluteLocalPath } from "./markdownParser";
import type { RichMenuActionId, RichMenuCapabilities, RichMenuTarget } from "./richMenu";
import { RICH_MENU_ACTIONS, currentRichMenuCapabilities, resolveMenuArtifact, richMenuActions, richMenuCapabilitiesFor, runRichMenuAction } from "./richMenu";
import { workspacePathCache } from "./workspacePathCache";

const MARGIN_PX = 8;

interface RichContextMenuRequest {
  id: number;
  x: number;
  y: number;
  /** `null` when `items` is the whole menu. */
  target: RichMenuTarget | null;
  items?: readonly GuildMenuEntry[];
  /** Open dialogs when the menu opened: one more or one less dismisses it. */
  modals: number;
  opener: HTMLElement | null;
  /** Caller-specific entries before the shared ones (full screen). */
  lead?: readonly GuildMenuItem[];
  /** Caller-specific entries after the shared ones (for example "Open in Diff Viewer"). */
  extra?: readonly GuildMenuItem[];
}

interface RichContextMenuState {
  request: RichContextMenuRequest | null;
  open: (request: Omit<RichContextMenuRequest, "id">) => void;
  close: () => void;
}

let nextRequestId = 1;

export const useRichContextMenuStore = create<RichContextMenuState>()((set) => ({
  request: null,
  open: (request) => set({ request: { ...request, id: nextRequestId++ } }),
  close: () => set({ request: null }),
}));

export interface RichMenuEntryOptions {
  omit?: readonly RichMenuActionId[];
  /** Pane actions shown first (for example full screen). */
  lead?: readonly GuildMenuItem[];
  /** Pane-specific entries appended after the shared ones (for example "Copy contents"). */
  extra?: readonly GuildMenuItem[];
}

/** The one "Open in full screen" entry, shown first wherever a preview can be enlarged. */
export function fullscreenMenuItem(t: TranslateFn, onSelect: () => void): GuildMenuItem {
  return { id: "fullscreen", label: t("whiteboard.artifacts.openFullscreen"), icon: <Maximize2 size={13} className="text-oak" />, onSelect };
}

/** Menu entries for a target, grouped (open / OS / copy / chat) with separators between groups. */
export function buildRichMenuEntries(
  t: TranslateFn,
  target: RichMenuTarget,
  caps: RichMenuCapabilities,
  options: RichMenuEntryOptions = {},
): GuildMenuEntry[] {
  const artifact = target.kind === "artifact" ? resolveMenuArtifact(target) : undefined;
  const ids = richMenuActions(target, caps, { ...(artifact ? { artifact } : {}), ...(options.omit ? { omit: options.omit } : {}) });
  const entries: GuildMenuEntry[] = [...(options.lead ?? [])];
  if (entries.length > 0 && ids.length > 0) entries.push({ kind: "separator", id: "sep-lead" });
  let lastGroup: number | null = null;
  for (const id of ids) {
    const { icon: Icon, labelKey, group } = RICH_MENU_ACTIONS[id];
    if (lastGroup !== null && group !== lastGroup) entries.push({ kind: "separator", id: `sep-${id}` });
    lastGroup = group;
    entries.push({
      id,
      label: t(labelKey),
      icon: <Icon size={13} className="text-oak" />,
      onSelect: () => void runRichMenuAction(id, target, caps),
    });
  }
  if (options.extra && options.extra.length > 0) {
    if (entries.length > 0) entries.push({ kind: "separator", id: "sep-extra" });
    entries.push(...options.extra);
  }
  return entries;
}

function useRichMenuCapabilities(): RichMenuCapabilities {
  const workbenchHosted = useUiStore((state) => state.workbenchHosted);
  const pocketHosted = useUiStore((state) => state.pocketHosted);
  const workspacePathActions = useGuildStore((state) => state.capabilities.workspacePathActions);
  const workspaceFileRead = useGuildStore((state) => state.capabilities.workspaceFileRead);
  const artifactPreview = useGuildStore((state) => state.capabilities.artifactPreview);
  const desktopAuthority = useGuildStore((state) => state.capabilities.desktopAuthority);
  const transportMode = useGuildStore((state) => state.transportMode);
  return useMemo(
    () =>
      richMenuCapabilitiesFor({
        workbenchHosted,
        pocketHosted,
        transportMode,
        capabilities: { workspacePathActions, workspaceFileRead, artifactPreview, desktopAuthority },
      }),
    [workbenchHosted, pocketHosted, transportMode, workspacePathActions, workspaceFileRead, artifactPreview, desktopAuthority],
  );
}

function countOpenModals(): number {
  return useFocusScopeStore.getState().stack.filter((entry) => entry.scope === "modal").length;
}

/** True while a dialog covers the page. The phone's viewer sheet is a page of its own, not such a dialog. */
function dialogOpen(): boolean {
  return countOpenModals() > (useUiStore.getState().pocketViewers.length > 0 ? 1 : 0);
}

/** Text the user selected inside `element`: right-clicking it keeps the native Copy menu. */
function hasSelectionWithin(element: HTMLElement): boolean {
  const selection = typeof window !== "undefined" ? window.getSelection() : null;
  if (!selection || selection.isCollapsed || selection.toString().trim() === "") return false;
  return (selection.anchorNode !== null && element.contains(selection.anchorNode)) || (selection.focusNode !== null && element.contains(selection.focusNode));
}

function isEditableTarget(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (target.isContentEditable || target.closest("input, textarea, select, [contenteditable='true']") !== null);
}

/**
 * `onContextMenu` handler: shows the rich menu for `target` instead of the browser's. Falls back to
 * the native menu when an inner element already took the event, text is selected, the target is
 * editable, a dialog is open, or the target offers nothing on this host.
 */
export function openRichContextMenu(event: ReactMouseEvent<HTMLElement>, target: RichMenuTarget, options: Pick<RichMenuEntryOptions, "lead" | "extra"> = {}): void {
  if (event.defaultPrevented || dialogOpen() || isEditableTarget(event.target) || hasSelectionWithin(event.currentTarget)) return;
  const caps = currentRichMenuCapabilities();
  const artifact = target.kind === "artifact" ? resolveMenuArtifact(target) : undefined;
  const extra = options.extra && options.extra.length > 0 ? options.extra : undefined;
  const lead = options.lead && options.lead.length > 0 ? options.lead : undefined;
  if (!lead && !extra && richMenuActions(target, caps, artifact ? { artifact } : {}).length === 0) return;
  openAtPointer(event, { target, ...(lead ? { lead } : {}), ...(extra ? { extra } : {}) });
}

/** `onContextMenu` handler for a menu of the caller's own entries. Also works on a row inside a dialog. */
export function openItemsContextMenu(event: ReactMouseEvent<HTMLElement>, items: readonly GuildMenuEntry[]): void {
  if (event.defaultPrevented || items.length === 0 || hasSelectionWithin(event.currentTarget)) return;
  openAtPointer(event, { target: null, items });
}

function openAtPointer(event: ReactMouseEvent<HTMLElement>, request: Pick<RichContextMenuRequest, "target" | "items" | "lead" | "extra">): void {
  event.preventDefault();
  const opener = event.currentTarget;
  // The context-menu key and Shift+F10 report (0, 0): anchor under the element instead.
  const fromKeyboard = event.clientX === 0 && event.clientY === 0;
  const rect = opener.getBoundingClientRect();
  useRichContextMenuStore.getState().open({
    x: fromKeyboard ? rect.left : event.clientX,
    y: fromKeyboard ? rect.bottom : event.clientY,
    modals: countOpenModals(),
    opener,
    ...request,
  });
}

/** App-level host; mount once. */
export function RichContextMenuHost(): ReactElement | null {
  const request = useRichContextMenuStore((state) => state.request);
  return request ? <RichContextMenuBody key={request.id} request={request} /> : null;
}

function RichContextMenuBody({ request }: { request: RichContextMenuRequest }): ReactElement | null {
  const { t } = useI18n();
  const caps = useRichMenuCapabilities();
  const close = useRichContextMenuStore((state) => state.close);
  const menuRef = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<{ left: number; top: number } | null>(null);
  const [probedDir, setProbedDir] = useState<{ requestId: number; directory: boolean } | null>(null);
  const modalChanged = useFocusScopeStore((state) => state.stack.filter((entry) => entry.scope === "modal").length !== request.modals);
  useRegisterFocusScope("composer", true);

  const absProbeTarget =
    request.target?.kind === "file" &&
    request.target.directory === undefined &&
    request.target.projectId !== undefined &&
    caps.workspaceFileRead &&
    normalizeAbsoluteLocalPath(request.target.path) !== null
      ? request.target
      : null;

  useEffect(() => {
    if (!absProbeTarget || absProbeTarget.projectId === undefined) return undefined;
    const cachedKind = workspacePathCache.getCachedKind(absProbeTarget.projectId, absProbeTarget.path, absProbeTarget.seatId);
    if (cachedKind !== undefined) {
      if (cachedKind === "directory" || cachedKind === "file") {
        setProbedDir({ requestId: request.id, directory: cachedKind === "directory" });
      }
      return undefined;
    }
    let alive = true;
    try {
      void workspacePathCache
        .probeAbsoluteKind(getClient(), absProbeTarget.projectId, absProbeTarget.path, absProbeTarget.seatId)
        .then((kind) => {
          if (alive && (kind === "directory" || kind === "file")) {
            setProbedDir({ requestId: request.id, directory: kind === "directory" });
          }
        });
    } catch {
      // Client unavailable: keep initial target classification.
    }
    return () => {
      alive = false;
    };
  }, [absProbeTarget, request.id]);

  const effectiveTarget = useMemo<RichMenuTarget | null>(() => {
    if (request.target?.kind === "file" && probedDir !== null && probedDir.requestId === request.id) {
      return { ...request.target, directory: probedDir.directory };
    }
    return request.target;
  }, [request.target, request.id, probedDir]);

  const entries = useMemo(
    () =>
      effectiveTarget
        ? buildRichMenuEntries(t, effectiveTarget, caps, { ...(request.lead ? { lead: request.lead } : {}), ...(request.extra ? { extra: request.extra } : {}) })
        : (request.items ?? []),
    [t, effectiveTarget, caps, request.items, request.lead, request.extra],
  );
  const empty = entries.length === 0;

  useEffect(() => {
    if (modalChanged || empty) close();
  }, [modalChanged, empty, close]);

  // Measure, then clamp inside the window so a right-click near an edge never clips the menu.
  useLayoutEffect(() => {
    const menu = menuRef.current;
    const viewport = document.documentElement;
    const width = menu?.offsetWidth ?? 0;
    const height = menu?.offsetHeight ?? 0;
    setPlace({
      left: Math.max(MARGIN_PX, Math.min(request.x, viewport.clientWidth - width - MARGIN_PX)),
      top: Math.max(MARGIN_PX, Math.min(request.y, viewport.clientHeight - height - MARGIN_PX)),
    });
  }, [request]);

  useEffect(() => {
    menuRef.current?.querySelector<HTMLElement>("[role='menuitem']:not(:disabled)")?.focus({ preventScroll: true });
    const dismissOutside = (event: Event): void => {
      if (event.target instanceof Node && menuRef.current?.contains(event.target)) return;
      close();
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || isImeComposing(event)) return;
      event.preventDefault();
      event.stopPropagation();
      close();
      if (request.opener?.isConnected) request.opener.focus({ preventScroll: true });
    };
    // Scrolling or resizing moves the anchor away from what was right-clicked.
    document.addEventListener("pointerdown", dismissOutside, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", dismissOutside, true);
    window.addEventListener("resize", close);
    window.addEventListener("blur", close);
    return () => {
      document.removeEventListener("pointerdown", dismissOutside, true);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", dismissOutside, true);
      window.removeEventListener("resize", close);
      window.removeEventListener("blur", close);
    };
  }, [close, request.opener]);

  if (empty) return null;
  return createPortal(
    <div
      ref={menuRef}
      onContextMenu={(event) => event.preventDefault()}
      className={cx("pcr-menu", place === null && "invisible")}
      style={{ left: place?.left ?? request.x, top: place?.top ?? request.y }}
    >
      <GuildMenuList label={t("richMenu.label")} items={entries} onAfterSelect={close} />
    </div>,
    document.body,
  );
}

/** The `⋯` button for a preview pane header: the shared actions for its target plus pane extras. */
export function RichMenuButton({ target, omit, lead, extra }: { target: RichMenuTarget } & RichMenuEntryOptions): ReactElement | null {
  const { t } = useI18n();
  const caps = useRichMenuCapabilities();
  // Re-read the board so an artifact target picks up its provenance once the whiteboard loads.
  useGuildStore((state) => (target.kind === "artifact" && target.projectId ? state.whiteboardsByProject[target.projectId] : undefined));
  const entries = buildRichMenuEntries(t, target, caps, { ...(omit ? { omit } : {}), ...(lead ? { lead } : {}), ...(extra ? { extra } : {}) });
  return <GuildOverflowMenu label={t("richMenu.more")} items={entries} />;
}
