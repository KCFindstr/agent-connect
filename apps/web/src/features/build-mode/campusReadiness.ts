/**
 * Reactive readiness channel scoped strictly to the owning desktop Build campus (`GuildPlayground`).
 * Unrelated or view-only canvases (such as Pocket preview) never write here.
 */
import { useSyncExternalStore } from "react";

import type { RendererStatus } from "../../campus";

let desktopCampusStatus: RendererStatus = "booting";
const listeners = new Set<() => void>();

export function setDesktopCampusStatus(next: RendererStatus): void {
  if (next === desktopCampusStatus) return;
  desktopCampusStatus = next;
  for (const listener of listeners) listener();
}

export function isDesktopCampusReady(): boolean {
  return desktopCampusStatus === "ready";
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useDesktopCampusReady(): boolean {
  return useSyncExternalStore(subscribe, isDesktopCampusReady, isDesktopCampusReady);
}
