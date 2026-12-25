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

const SCROLLABLE_SELECTOR = "[data-scroll-id], .pcr-scroll";

interface Scrollable {
  id: string;
  el: HTMLElement;
}

function collectScrollables(root: HTMLElement): Scrollable[] {
  const result: Scrollable[] = [];
  let autoIndex = 0;
  // Fast path: collect explicitly marked or `.pcr-scroll` containers without triggering full-tree `getComputedStyle`.
  if (typeof root.querySelectorAll === "function") {
    const tagged = root.querySelectorAll(SCROLLABLE_SELECTOR);
    if (tagged.length > 0) {
      for (let i = 0; i < tagged.length; i += 1) {
        const el = tagged[i];
        if (!(el instanceof HTMLElement)) continue;
        const explicit = el.getAttribute("data-scroll-id");
        const id = explicit && explicit.length > 0 ? explicit : `auto:${autoIndex++}`;
        result.push({ id, el });
      }
      return result;
    }
  }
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

/** Whether an added or removed node changes the list of scrollers. */
function holdsScroller(node: Node): boolean {
  return node instanceof Element && (node.matches(SCROLLABLE_SELECTOR) || node.querySelector(SCROLLABLE_SELECTOR) !== null);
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

export function isDefaultBottomElement(el: HTMLElement): boolean {
  return el.dataset.scrollDefault === "bottom";
}

/** Resolve the vertical scroll offset to restore, keeping `atBottom` pinned to the latest bottom edge. */
export function resolveRestoreTargetTop(saved: Pick<SavedScrollPosition, "scrollTop" | "atBottom">, maxTop: number): number {
  const clampedMax = Math.max(0, maxTop);
  return saved.atBottom ? clampedMax : Math.min(Math.max(0, saved.scrollTop), clampedMax);
}

/** Decide what scroll position to record on capture, preventing default-bottom panes from saving an accidental top=0 offset before interaction and ensuring top-anchored panes never pin to the bottom. */
export function computeCapturedScrollPosition(input: {
  scrollTop: number;
  scrollLeft: number;
  maxTop: number;
  defaultBottom: boolean;
  userInteracted: boolean;
  restoredMode: string | undefined;
}): Omit<SavedScrollPosition, "updatedAt"> {
  const clampedMaxTop = Math.max(0, input.maxTop);
  if (!input.defaultBottom) {
    return {
      scrollTop: Math.max(0, input.scrollTop),
      scrollLeft: Math.max(0, input.scrollLeft),
      atBottom: false,
    };
  }
  if (!input.userInteracted && input.restoredMode !== "offset") {
    return {
      scrollTop: clampedMaxTop,
      scrollLeft: Math.max(0, input.scrollLeft),
      atBottom: true,
    };
  }
  const atBottom = clampedMaxTop <= 0 || clampedMaxTop - input.scrollTop <= BOTTOM_SNAP_PX;
  return {
    scrollTop: Math.max(0, input.scrollTop),
    scrollLeft: Math.max(0, input.scrollLeft),
    atBottom,
  };
}

function captureElementScroll(tabKey: string, scrollerId: string, el: HTMLElement, userInteracted: boolean): void {
  // Ignore detached or collapsed 0x0 containers (e.g. unmounting tab, hidden column, or inactive whiteboard sub-tab) so we never clobber a valid saved offset.
  if (!el.isConnected || (el.clientHeight <= 0 && el.clientWidth <= 0)) return;
  const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
  const maxLeft = Math.max(0, el.scrollWidth - el.clientWidth);
  const defaultBottom = isDefaultBottomElement(el);
  if (maxTop <= 0 && maxLeft <= 0) {
    // Only record zero if the tab didn't already have an unhydrated non-zero saved offset.
    const existing = tabScrollMap.get(tabKey)?.get(scrollerId);
    if (existing && (existing.scrollTop > 0 || existing.scrollLeft > 0)) return;
  }
  saveTabScrollPosition(
    tabKey,
    scrollerId,
    computeCapturedScrollPosition({
      scrollTop: el.scrollTop,
      scrollLeft: el.scrollLeft,
      maxTop,
      defaultBottom,
      userInteracted,
      restoredMode: el.dataset.scrollRestored,
    }),
  );
}

function applySavedToElement(el: HTMLElement, saved: SavedScrollPosition): boolean {
  if (!el.isConnected || (el.clientHeight <= 0 && el.clientWidth <= 0)) return false;
  const pinBottom = saved.atBottom && isDefaultBottomElement(el);
  if (pinBottom && el.dataset.scrollHold === "true") return true;
  const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
  const maxLeft = Math.max(0, el.scrollWidth - el.clientWidth);
  const targetTop = resolveRestoreTargetTop({ scrollTop: saved.scrollTop, atBottom: pinBottom }, maxTop);
  const targetLeft = Math.min(saved.scrollLeft, maxLeft);

  if (Math.abs(el.scrollTop - targetTop) > 0.5) el.scrollTop = targetTop;
  if (Math.abs(el.scrollLeft - targetLeft) > 0.5) el.scrollLeft = targetLeft;

  el.dataset.scrollRestored = pinBottom ? "bottom" : "offset";

  if (pinBottom) {
    // Keep following async hydration growth during the restore window unless the user interacts.
    return false;
  }
  const topSatisfied = saved.scrollTop <= SCROLL_EPSILON_PX || maxTop + SCROLL_EPSILON_PX >= saved.scrollTop;
  const leftSatisfied = saved.scrollLeft <= SCROLL_EPSILON_PX || maxLeft + SCROLL_EPSILON_PX >= saved.scrollLeft;
  return topSatisfied && leftSatisfied;
}

const DEFAULT_BOTTOM_SNAPSHOT: SavedScrollPosition = {
  scrollTop: 0,
  scrollLeft: 0,
  atBottom: true,
  updatedAt: 0,
};

/**
 * Collect every scrollable container along the ancestor chain from `target` up to (excluding) `root`.
 * Walking the full scroll chain ensures that wheel/touch/keyboard input inside nested horizontal
 * scrollers (such as Markdown `<pre>` code blocks, diff blocks, or SVG icons inside them) also marks
 * the outer vertical pane as user-interacted when scroll chaining moves the outer pane.
 */
export function collectOwningScrollers(root: HTMLElement, target: EventTarget | null): HTMLElement[] {
  if (!(target instanceof Node) || !root.contains(target)) return [];
  const scrollers: HTMLElement[] = [];
  let current: HTMLElement | null = target instanceof HTMLElement ? target : target.parentElement;
  while (current && current !== root) {
    if (isScrollableElement(current)) scrollers.push(current);
    current = current.parentElement;
  }
  return scrollers;
}

const NON_SCROLL_KEY_TARGET_SELECTOR = "input, textarea, select, [contenteditable='true'], [contenteditable='']";

/**
 * Capture and restore scroll offsets for every scrollable container inside a Workbench tab host.
 * Handles synchronous remounts, async data hydration (file/activity/artifact panes), default-bottom
 * chat/comms feeds, and inner sub-tab swaps (Whiteboard narrow mode) while immediately yielding to
 * any user scroll input.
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
    let windowExpired = false;
    const restoredElements = new WeakSet<HTMLElement>();
    const interactedScrollers = new WeakSet<HTMLElement>();
    const lastObservedScrollTop = new WeakMap<HTMLElement, number>();

    // Finding the scrollers walks the whole pane, so the list is kept until a marked one comes or goes.
    let known: Scrollable[] | null = null;
    const scrollables = (): Scrollable[] => {
      if (known !== null) return known;
      const found = collectScrollables(root);
      if (found[0]?.el.matches(SCROLLABLE_SELECTOR)) known = found;
      return found;
    };
    const scrollerIdOf = (target: HTMLElement): string | null =>
      target.getAttribute("data-scroll-id") || (scrollables().find((entry) => entry.el === target)?.id ?? null);

    const seedDefaultBottoms = (): void => {
      if (bypassForFocus) return;
      const savedBucket = tabScrollMap.get(tabKey);
      for (const { id, el } of scrollables()) {
        if (!isDefaultBottomElement(el) || interactedScrollers.has(el)) continue;
        if (pendingRestore.has(id)) continue;
        const saved = savedBucket?.get(id);
        if (saved) {
          pendingRestore.set(id, saved);
        } else {
          pendingRestore.set(id, DEFAULT_BOTTOM_SNAPSHOT);
        }
      }
    };

    const restoreVisible = (): void => {
      seedDefaultBottoms();
      if (pendingRestore.size === 0) return;
      restoring = true;
      try {
        for (const { id, el } of scrollables()) {
          if (interactedScrollers.has(el)) {
            pendingRestore.delete(id);
            continue;
          }
          const saved = pendingRestore.get(id);
          if (!saved) continue;
          if (el.clientHeight <= 0 && el.clientWidth <= 0) continue;
          const satisfied = applySavedToElement(el, saved);
          lastObservedScrollTop.set(el, el.scrollTop);
          restoredElements.add(el);
          if (windowExpired) {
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
    const ensureExpiryTimer = (): void => {
      if (expiryTimer !== null || windowExpired || pendingRestore.size === 0) return;
      expiryTimer = setTimeout(() => {
        expiryTimer = null;
        windowExpired = true;
        restoreVisible();
        pendingRestore.clear();
      }, ASYNC_RESTORE_WINDOW_MS);
    };
    ensureExpiryTimer();

    const markScrollersInteracted = (scrollers: readonly HTMLElement[]): void => {
      for (const scroller of scrollers) {
        interactedScrollers.add(scroller);
        const id = scrollerIdOf(scroller);
        if (id) pendingRestore.delete(id);
      }
    };

    const onWheelOrTouch = (event: Event): void => {
      markScrollersInteracted(collectOwningScrollers(root, event.target));
    };

    const onPointerDown = (event: PointerEvent): void => {
      // Only clicking directly on a scroller (e.g. dragging its scrollbar thumb) counts as scroll intent;
      // clicking inputs, buttons, or inner sub-tabs must not abort initial scroll-to-bottom.
      const target = event.target;
      if (target instanceof HTMLElement && root.contains(target) && isScrollableElement(target)) {
        markScrollersInteracted([target]);
      }
    };

    const onScrollCapture = (event: Event): void => {
      if (restoring) return;
      const target = event.target;
      if (!(target instanceof HTMLElement) || !root.contains(target)) return;
      if (!isScrollableElement(target)) return;
      const scrollerId = scrollerIdOf(target);
      if (!scrollerId) return;
      const prevTop = lastObservedScrollTop.get(target);
      const nextTop = target.scrollTop;
      lastObservedScrollTop.set(target, nextTop);
      // Programmatic bottom-pinning never scrolls upward; an upward scroll outside `restoring` proves user scroll.
      if (!interactedScrollers.has(target) && prevTop !== undefined && nextTop < prevTop - SCROLL_EPSILON_PX) {
        markScrollersInteracted([target]);
      }
      const interacted = interactedScrollers.has(target);
      // Clear restored marker once the user actively moves the scroller.
      if (interacted) delete target.dataset.scrollRestored;
      captureElementScroll(tabKey, scrollerId, target, interacted);
    };

    const onKeyDown = (event: KeyboardEvent): void => {
      if (
        event.key !== "ArrowUp" &&
        event.key !== "ArrowDown" &&
        event.key !== "PageUp" &&
        event.key !== "PageDown" &&
        event.key !== "Home" &&
        event.key !== "End" &&
        event.key !== " "
      ) {
        return;
      }
      if (event.target instanceof Element && event.target.closest(NON_SCROLL_KEY_TARGET_SELECTOR)) return;
      markScrollersInteracted(collectOwningScrollers(root, event.target));
    };

    root.addEventListener("scroll", onScrollCapture, { capture: true, passive: true });
    root.addEventListener("wheel", onWheelOrTouch, { capture: true, passive: true });
    root.addEventListener("pointerdown", onPointerDown, { capture: true, passive: true });
    root.addEventListener("touchstart", onWheelOrTouch, { capture: true, passive: true });
    root.addEventListener("keydown", onKeyDown, { capture: true });

    let mutationObserver: MutationObserver | null = null;
    let resizeObserver: ResizeObserver | null = null;
    const observedNodes = new WeakSet<Element>();

    const attachResizeObservers = (): void => {
      if (!resizeObserver) return;
      for (const { el } of scrollables()) {
        if (!observedNodes.has(el)) {
          observedNodes.add(el);
          resizeObserver.observe(el);
          if (el.firstElementChild) resizeObserver.observe(el.firstElementChild);
        }
      }
    };

    const restoreNewlyVisibleSubScrollers = (): void => {
      if (bypassForFocus) return;
      const savedBucket = tabScrollMap.get(tabKey);
      restoring = true;
      try {
        for (const { id, el } of scrollables()) {
          if (restoredElements.has(el) || interactedScrollers.has(el)) continue;
          const saved = savedBucket?.get(id) ?? (isDefaultBottomElement(el) ? DEFAULT_BOTTOM_SNAPSHOT : undefined);
          if (!saved) continue;
          if (el.clientHeight <= 0 && el.clientWidth <= 0) continue;
          restoredElements.add(el);
          applySavedToElement(el, saved);
        }
      } finally {
        restoring = false;
      }
    };

    let rafId: number | null = null;
    const refresh = (): void => {
      attachResizeObservers();
      restoreNewlyVisibleSubScrollers();
      restoreVisible();
      ensureExpiryTimer();
    };
    const scheduleObservedRefresh = (): void => {
      if (typeof requestAnimationFrame !== "function") {
        refresh();
        return;
      }
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        refresh();
      });
    };

    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(() => {
        scheduleObservedRefresh();
      });
      attachResizeObservers();
    }

    if (typeof MutationObserver !== "undefined") {
      mutationObserver = new MutationObserver((records) => {
        if (known !== null && records.some(({ addedNodes, removedNodes }) => [...addedNodes, ...removedNodes].some(holdsScroller))) known = null;
        scheduleObservedRefresh();
      });
      mutationObserver.observe(root, { childList: true, subtree: true });
    }

    return () => {
      if (rafId !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafId);
      if (expiryTimer !== null) clearTimeout(expiryTimer);
      mutationObserver?.disconnect();
      resizeObserver?.disconnect();
      root.removeEventListener("scroll", onScrollCapture, { capture: true });
      root.removeEventListener("wheel", onWheelOrTouch, { capture: true });
      root.removeEventListener("pointerdown", onPointerDown, { capture: true });
      root.removeEventListener("touchstart", onWheelOrTouch, { capture: true });
      root.removeEventListener("keydown", onKeyDown, { capture: true });
      // Final snapshot of every mounted scrollable container still connected to the live DOM.
      if (root.isConnected) {
        for (const { id, el } of collectScrollables(root)) {
          captureElementScroll(tabKey, id, el, interactedScrollers.has(el));
        }
      }
    };
  }, [hostRef, tabKey, focusNonce]);
}
