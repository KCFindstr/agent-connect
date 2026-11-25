import { useMemo, useSyncExternalStore } from "react";

export type Breakpoint = "phone" | "tablet" | "desktop";

/** `<640px` phone · `640–1023px` tablet · `>=1024px` desktop (matches Tailwind `sm` / `lg`). */
export const TABLET_MIN_WIDTH = 640;
export const DESKTOP_MIN_WIDTH = 1024;

export interface ViewportSize {
  readonly width: number;
  readonly height: number;
}

export interface ViewportState extends ViewportSize {
  breakpoint: Breakpoint;
  isPhone: boolean;
  isTablet: boolean;
  isDesktop: boolean;
}

export function getBreakpoint(width: number): Breakpoint {
  if (width < TABLET_MIN_WIDTH) return "phone";
  if (width < DESKTOP_MIN_WIDTH) return "tablet";
  return "desktop";
}

function readViewport(): ViewportSize {
  return { width: window.innerWidth, height: window.innerHeight };
}

// One shared resize listener for every subscriber; snapshot identity only changes on real resizes.
let snapshot: ViewportSize = readViewport();
const listeners = new Set<() => void>();

function handleResize(): void {
  const next = readViewport();
  if (next.width === snapshot.width && next.height === snapshot.height) return;
  snapshot = next;
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void): () => void {
  if (listeners.size === 0) {
    window.addEventListener("resize", handleResize);
    window.addEventListener("orientationchange", handleResize);
    handleResize();
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      window.removeEventListener("resize", handleResize);
      window.removeEventListener("orientationchange", handleResize);
    }
  };
}

function getSnapshot(): ViewportSize {
  return snapshot;
}

export function useViewport(): ViewportState {
  const size = useSyncExternalStore(subscribe, getSnapshot);
  return useMemo(() => {
    const breakpoint = getBreakpoint(size.width);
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
