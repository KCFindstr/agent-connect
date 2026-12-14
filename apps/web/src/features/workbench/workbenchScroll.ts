/**
 * Unified scroll-position registry for Guild Workbench tabs (and multi-pane tabs such as the
 * Whiteboard). Captures every scrollable container's offset before tab switches and restores it
 * across unmount/remount cycles without fighting user scroll or breaking chat auto-follow.
 */
import type { RefObject } from "react";
import { useLayoutEffect } from "react";

import type { WorkbenchTabKind } from "./workbenchTypes";

export interface SavedScrollPosition {
  scrollTop: number;
  scrollLeft: number;
  /** True when the container was scrolled to (or within `BOTTOM_SNAP_PX` of) its bottom edge. */
  atBottom: boolean;
  updatedAt: number;
}

const BOTTOM_SNAP_PX = 48;
const MAX_SAVED_TABS = 120;
const ASYNC_RESTORE_WINDOW_MS = 1600;
const SCROLL_EPSILON_PX = 2;

const tabScrollMap = new Map<string, Map<string, SavedScrollPosition>>();
const lastAppliedFocusNonce = new Map<string, number>();

export function workbenchScrollTabKey(tabId: string, kind: WorkbenchTabKind): string {
  return `${tabId}\u0000${kind}`;
}

export function isScrollableElement(el: HTMLElement): boolean {
  if (el.hasAttribute("data-scroll-id") || el.classList.contains("pcr-scroll")) return true;
  if (typeof window === "undefined" || typeof window.getComputedStyle !== "function") return false;
  const style = window.getComputedStyle(el);
  const oy = style.overflowY;
  const ox = style.overflowX;
  return oy === "auto" || oy === "scroll" || ox === "auto" || ox === "scroll";
}

function collectScrollables(root: HTMLElement): Array<{ id: string; el: HTMLElement }> {
  const result: Array<{ id: string; el: HTMLElement }> = [];
  let autoIndex = 0;
  const walk = (node: HTMLElement): void => {
    for (let i = 0; i < node.children.length; i += 1) {
      const child = node.children[i];
      if (!(child instanceof HTMLElement)) continue;
      if (isScrollableElement(child)) {
        const explicit = child.getAttribute("data-scroll-id");
        const id = explicit && explicit.length > 0 ? explicit : `auto:${autoIndex++}`;
        result.push({ id, el: child });
      }
      walk(child);
    }
  };
  walk(root);
  return result;
}

function resolveScrollerId(root: HTMLElement, target: HTMLElement): string | null {
  const explicit = target.getAttribute("data-scroll-id");
  if (explicit && explicit.length > 0) return explicit;
  const found = collectScrollables(root).find((entry) => entry.el === target);
  return found?.id ?? null;
}

function touchTabBucket(tabKey: string): Map<string, SavedScrollPosition> {
  let bucket = tabScrollMap.get(tabKey);
  if (bucket) {
    // Refresh LRU order.
    tabScrollMap.delete(tabKey);
    tabScrollMap.set(tabKey, bucket);
    return bucket;
  }
  if (tabScrollMap.size >= MAX_SAVED_TABS) {
    const oldest = tabScrollMap.keys().next().value;
    if (oldest !== undefined) {
      tabScrollMap.delete(oldest);
      lastAppliedFocusNonce.delete(oldest);
    }
  }
  bucket = new Map<string, SavedScrollPosition>();
  tabScrollMap.set(tabKey, bucket);
  return bucket;
}

export function saveTabScrollPosition(
  tabKey: string,
  scrollerId: string,
  position: Omit<SavedScrollPosition, "updatedAt">,
): void {
  const bucket = touchTabBucket(tabKey);
  bucket.set(scrollerId, {
    scrollTop: Math.max(0, Math.round(position.scrollTop)),
    scrollLeft: Math.max(0, Math.round(position.scrollLeft)),
    atBottom: position.atBottom,
    updatedAt: Date.now(),
  });
}

export function getTabScrollSnapshot(tabKey: string): ReadonlyMap<string, SavedScrollPosition> | undefined {
  return tabScrollMap.get(tabKey);
}

/** Check whether a new `focusNonce` supersedes any saved scroll offset for this tab. */
export function shouldBypassSavedScrollForFocus(tabKey: string, focusNonce: number | undefined): boolean {
  if (focusNonce === undefined) return false;
  const seen = lastAppliedFocusNonce.get(tabKey);
  if (seen === focusNonce) return false;
  lastAppliedFocusNonce.set(tabKey, focusNonce);
  return true;
}

/** Remove saved scroll positions for closed tabs so reopened tabs start clean and memory stays bounded. */
export function pruneWorkbenchScrollSnapshots(liveTabKeys: ReadonlySet<string>): void {
  for (const key of [...tabScrollMap.keys()]) {
    if (!liveTabKeys.has(key)) tabScrollMap.delete(key);
  }
  for (const key of [...lastAppliedFocusNonce.keys()]) {
    if (!liveTabKeys.has(key)) lastAppliedFocusNonce.delete(key);
  }
}

export function clearWorkbenchScrollSnapshots(): void {
  tabScrollMap.clear();
  lastAppliedFocusNonce.clear();
}

function captureElementScroll(tabKey: string, scrollerId: string, el: HTMLElement): void {
  const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
  const maxLeft = Math.max(0, el.scrollWidth - el.clientWidth);
  // Ignore detached or collapsed 0x0 containers (e.g. hidden column) so we never clobber a valid saved offset.
  if (el.clientHeight <= 0 && el.clientWidth <= 0) return;
  if (maxTop <= 0 && maxLeft <= 0) {
    // Only record zero if the tab didn't already have an unhydrated non-zero saved offset.
    const existing = tabScrollMap.get(tabKey)?.get(scrollerId);
    if (existing && (existing.scrollTop > 0 || existing.scrollLeft > 0)) return;
  }
  const atBottom = maxTop <= 0 || maxTop - el.scrollTop <= BOTTOM_SNAP_PX;
  saveTabScrollPosition(tabKey, scrollerId, {
    scrollTop: el.scrollTop,
    scrollLeft: el.scrollLeft,
    atBottom,
  });
}

function applySavedToElement(el: HTMLElement, saved: SavedScrollPosition): boolean {
  const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
  const maxLeft = Math.max(0, el.scrollWidth - el.clientWidth);
  const targetTop = Math.min(saved.scrollTop, maxTop);
  const targetLeft = Math.min(saved.scrollLeft, maxLeft);

  if (Math.abs(el.scrollTop - targetTop) > 0.5) el.scrollTop = targetTop;
  if (Math.abs(el.scrollLeft - targetLeft) > 0.5) el.scrollLeft = targetLeft;

  el.dataset.scrollRestored = saved.atBottom ? "bottom" : "offset";

  const topSatisfied = saved.scrollTop <= SCROLL_EPSILON_PX || maxTop + SCROLL_EPSILON_PX >= saved.scrollTop;
  const leftSatisfied = saved.scrollLeft <= SCROLL_EPSILON_PX || maxLeft + SCROLL_EPSILON_PX >= saved.scrollLeft;
  return topSatisfied && leftSatisfied;
}

/**
 * Capture and restore scroll offsets for every scrollable container inside a Workbench tab host.
 * Handles synchronous remounts, async data hydration (file/activity/artifact panes), and inner
 * sub-tab swaps (Whiteboard narrow mode) while immediately yielding to any user scroll input.
 */
export function useWorkbenchScrollPreservation(
  hostRef: RefObject<HTMLElement | null>,
  tabKey: string | null,
  focusNonce?: number,
): void {
  useLayoutEffect(() => {
    const root = hostRef.current;
    if (!root || !tabKey) return undefined;

    const bypassForFocus = shouldBypassSavedScrollForFocus(tabKey, focusNonce);
    const pendingRestore = new Map<string, SavedScrollPosition>();
    if (!bypassForFocus) {
      const savedBucket = tabScrollMap.get(tabKey);
      if (savedBucket) {
        for (const [id, pos] of savedBucket) {
          pendingRestore.set(id, pos);
        }
      }
    }

    let restoring = false;
    let userInteracted = false;
    let windowExpired = false;
    const restoredElements = new WeakSet<HTMLElement>();

    const restoreVisible = (): void => {
      if (userInteracted || pendingRestore.size === 0) return;
      const scrollables = collectScrollables(root);
      restoring = true;
      try {
        for (const { id, el } of scrollables) {
          const saved = pendingRestore.get(id);
          if (!saved) continue;
          const satisfied = applySavedToElement(el, saved);
          restoredElements.add(el);
          if (satisfied && windowExpired) {
            pendingRestore.delete(id);
          } else if (satisfied && (el.scrollHeight > el.clientHeight || el.scrollWidth > el.clientWidth)) {
            pendingRestore.delete(id);
          }
        }
      } finally {
        restoring = false;
      }
    };

    // Restore synchronously before paint when content is already present in the store.
    restoreVisible();

    let expiryTimer: ReturnType<typeof setTimeout> | null = null;
    if (pendingRestore.size > 0) {
      expiryTimer = setTimeout(() => {
        windowExpired = true;
        restoreVisible();
        pendingRestore.clear();
      }, ASYNC_RESTORE_WINDOW_MS);
    }

    const cancelRestore = (): void => {
      userInteracted = true;
      pendingRestore.clear();
    };

    const onScrollCapture = (event: Event): void => {
      if (restoring) return;
      const target = event.target;
      if (!(target instanceof HTMLElement) || !root.contains(target)) return;
      if (!isScrollableElement(target)) return;
      const scrollerId = resolveScrollerId(root, target);
      if (!scrollerId) return;
      // Clear restored marker once the user actively moves the scroller.
      if (userInteracted) delete target.dataset.scrollRestored;
      captureElementScroll(tabKey, scrollerId, target);
    };

    const onKeyDown = (event: KeyboardEvent): void => {
      if (
        event.key === "ArrowUp" ||
        event.key === "ArrowDown" ||
        event.key === "PageUp" ||
        event.key === "PageDown" ||
        event.key === "Home" ||
        event.key === "End" ||
        event.key === " "
      ) {
        cancelRestore();
      }
    };

    root.addEventListener("scroll", onScrollCapture, { capture: true, passive: true });
    root.addEventListener("wheel", cancelRestore, { capture: true, passive: true });
    root.addEventListener("pointerdown", cancelRestore, { capture: true, passive: true });
    root.addEventListener("touchstart", cancelRestore, { capture: true, passive: true });
    root.addEventListener("keydown", onKeyDown, { capture: true });

    let mutationObserver: MutationObserver | null = null;
    let resizeObserver: ResizeObserver | null = null;
    const observedNodes = new WeakSet<Element>();

    const attachResizeObservers = (): void => {
      if (!resizeObserver) return;
      for (const { el } of collectScrollables(root)) {
        if (!observedNodes.has(el)) {
          observedNodes.add(el);
          resizeObserver.observe(el);
          if (el.firstElementChild) resizeObserver.observe(el.firstElementChild);
        }
      }
    };

    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(() => {
        restoreVisible();
      });
      attachResizeObservers();
    }

    if (typeof MutationObserver !== "undefined") {
      mutationObserver = new MutationObserver(() => {
        attachResizeObservers();
        // Also restore freshly mounted inner sub-tab scrollers (e.g. Whiteboard narrow mode pane swaps).
        const savedBucket = tabScrollMap.get(tabKey);
        if (savedBucket && !bypassForFocus) {
          restoring = true;
          try {
            for (const { id, el } of collectScrollables(root)) {
              if (restoredElements.has(el)) continue;
              const saved = savedBucket.get(id);
              if (!saved) continue;
              restoredElements.add(el);
              applySavedToElement(el, saved);
            }
          } finally {
            restoring = false;
          }
        }
        restoreVisible();
      });
      mutationObserver.observe(root, { childList: true, subtree: true });
    }

    return () => {
      if (expiryTimer !== null) clearTimeout(expiryTimer);
      mutationObserver?.disconnect();
      resizeObserver?.disconnect();
      root.removeEventListener("scroll", onScrollCapture, { capture: true });
      root.removeEventListener("wheel", cancelRestore, { capture: true });
      root.removeEventListener("pointerdown", cancelRestore, { capture: true });
      root.removeEventListener("touchstart", cancelRestore, { capture: true });
      root.removeEventListener("keydown", onKeyDown, { capture: true });
      // Final snapshot of every mounted scrollable container right before unmount.
      for (const { id, el } of collectScrollables(root)) {
        captureElementScroll(tabKey, id, el);
      }
    };
  }, [hostRef, tabKey, focusNonce]);
}
