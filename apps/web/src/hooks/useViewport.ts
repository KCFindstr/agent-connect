import { useMemo, useSyncExternalStore } from "react";

import { isTauriAvailable } from "../services/tauriBridge";

export type Breakpoint = "phone" | "tablet" | "desktop";

/**
 * Browser / Companion breakpoints: `<40rem` (`640px`) phone, `40rem-<64rem` tablet, `>=64rem` (`1024px`) desktop.
 * Inside Tauri desktop, right-side docked overlay mode stays active down to `740px` CSS width
 * (`960x600` safe at 100%-125% scale) without affecting phone Companion viewports.
 */
export const TABLET_MIN_WIDTH = 640;
export const DESKTOP_MIN_WIDTH = 1024;
export const TAURI_DESKTOP_MIN_WIDTH = 740;
const TABLET_MEDIA_QUERY = "(min-width: 40rem)";
const DESKTOP_MEDIA_QUERY = "(min-width: 64rem)";
const TAURI_DESKTOP_MEDIA_QUERY = `(min-width: ${TAURI_DESKTOP_MIN_WIDTH}px)`;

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

export function getBreakpoint(width: number, tauriDesktop = false): Breakpoint {
  if (width < TABLET_MIN_WIDTH) return "phone";
  const desktopMin = tauriDesktop ? TAURI_DESKTOP_MIN_WIDTH : DESKTOP_MIN_WIDTH;
  if (width < desktopMin) return "tablet";
  return "desktop";
}

let remoteDesktopBreakpoint = false;

/** Allows a Remote PC browser session (`companion:desktop`) to use the 740px desktop layout threshold. */
export function setDesktopBreakpointMode(enabled: boolean): void {
  if (remoteDesktopBreakpoint === enabled) return;
  remoteDesktopBreakpoint = enabled;
  handleResize();
}

function readBreakpoint(width: number): Breakpoint {
  const tauriDesktop = isTauriAvailable() || remoteDesktopBreakpoint;
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    const desktopQuery = tauriDesktop ? TAURI_DESKTOP_MEDIA_QUERY : DESKTOP_MEDIA_QUERY;
    if (window.matchMedia(desktopQuery).matches) return "desktop";
    if (window.matchMedia(TABLET_MEDIA_QUERY).matches) return "tablet";
    return "phone";
  }
  return getBreakpoint(width, tauriDesktop);
}

/** Shared desktop predicate (740px CSS width inside Tauri desktop, 64rem / 1024px in browser/Companion). */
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
let detachTauriDesktopMq: (() => void) | null = null;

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
      detachTauriDesktopMq = attachMediaListener(window.matchMedia(TAURI_DESKTOP_MEDIA_QUERY), handleResize);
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
      detachTauriDesktopMq?.();
      detachTabletMq = null;
      detachDesktopMq = null;
      detachTauriDesktopMq = null;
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
