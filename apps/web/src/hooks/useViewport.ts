import { useMemo, useSyncExternalStore } from "react";

export type Breakpoint = "phone" | "tablet" | "desktop";

/** `<40rem` (`640px`) phone · `40rem–<64rem` tablet · `>=64rem` (`1024px`) desktop (exact Tailwind `sm` / `lg` parity). */
export const TABLET_MIN_WIDTH = 640;
export const DESKTOP_MIN_WIDTH = 1024;
const TABLET_MEDIA_QUERY = "(min-width: 40rem)";
const DESKTOP_MEDIA_QUERY = "(min-width: 64rem)";

export interface ViewportSize {
  readonly width: number;
  readonly height: number;
  readonly breakpoint: Breakpoint;
}

export interface ViewportState {
  readonly width: number;
  readonly height: number;
  breakpoint: Breakpoint;
  isPhone: boolean;
  isTablet: boolean;
  isDesktop: boolean;
}

const SERVER_SNAPSHOT: ViewportSize = {
  width: DESKTOP_MIN_WIDTH,
  height: 800,
  breakpoint: "desktop",
};

export function getBreakpoint(width: number): Breakpoint {
  if (width < TABLET_MIN_WIDTH) return "phone";
  if (width < DESKTOP_MIN_WIDTH) return "tablet";
  return "desktop";
}

function readBreakpoint(width: number): Breakpoint {
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    if (window.matchMedia(DESKTOP_MEDIA_QUERY).matches) return "desktop";
    if (window.matchMedia(TABLET_MEDIA_QUERY).matches) return "tablet";
    return "phone";
  }
  return getBreakpoint(width);
}

/** Shared desktop predicate aligned with Tailwind `lg` (`64rem`) for imperative callers. */
export function isDesktopViewport(): boolean {
  if (typeof window === "undefined") return true;
  return readBreakpoint(window.innerWidth) === "desktop";
}

function readViewport(): ViewportSize {
  if (typeof window === "undefined") return SERVER_SNAPSHOT;
  const width = window.innerWidth;
  const height = window.innerHeight;
  return { width, height, breakpoint: readBreakpoint(width) };
}

function attachMediaListener(mq: MediaQueryList | null, handler: () => void): (() => void) | null {
  if (!mq) return null;
  if (typeof mq.addEventListener === "function") {
    mq.addEventListener("change", handler);
    return () => mq.removeEventListener("change", handler);
  }
  if (typeof mq.addListener === "function") {
    mq.addListener(handler);
    return () => mq.removeListener(handler);
  }
  return null;
}

// One shared resize + media-query listener for every subscriber; snapshot identity only changes on real changes.
let snapshot: ViewportSize = readViewport();
const listeners = new Set<() => void>();
let detachTabletMq: (() => void) | null = null;
let detachDesktopMq: (() => void) | null = null;

function handleResize(): void {
  const next = readViewport();
  if (next.width === snapshot.width && next.height === snapshot.height && next.breakpoint === snapshot.breakpoint) return;
  snapshot = next;
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void): () => void {
  if (listeners.size === 0 && typeof window !== "undefined") {
    window.addEventListener("resize", handleResize);
    window.addEventListener("orientationchange", handleResize);
    if (typeof window.matchMedia === "function") {
      detachTabletMq = attachMediaListener(window.matchMedia(TABLET_MEDIA_QUERY), handleResize);
      detachDesktopMq = attachMediaListener(window.matchMedia(DESKTOP_MEDIA_QUERY), handleResize);
    }
    handleResize();
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && typeof window !== "undefined") {
      window.removeEventListener("resize", handleResize);
      window.removeEventListener("orientationchange", handleResize);
      detachTabletMq?.();
      detachDesktopMq?.();
      detachTabletMq = null;
      detachDesktopMq = null;
    }
  };
}

function getSnapshot(): ViewportSize {
  return snapshot;
}

function getServerSnapshot(): ViewportSize {
  return SERVER_SNAPSHOT;
}

export function useViewport(): ViewportState {
  const size = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  return useMemo(() => {
    const { breakpoint } = size;
    return {
      width: size.width,
      height: size.height,
      breakpoint,
      isPhone: breakpoint === "phone",
      isTablet: breakpoint === "tablet",
      isDesktop: breakpoint === "desktop",
    };
  }, [size]);
}
