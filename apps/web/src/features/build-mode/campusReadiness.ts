/**
 * Reactive readiness & live layout-context channel scoped strictly to the owning desktop Build
 * campus (`GuildPlayground`). Unrelated or view-only canvases (such as Pocket preview) never write
 * here. Also bridges the store's authoritative effective floor-tile state (snapshot + queued
 * floor-brush strokes) to `CampusEngine` without introducing module cycles.
 */
import { useSyncExternalStore } from "react";

import type { FurnitureManifest, GridPoint, RendererStatus } from "../../campus/types";

export interface DesktopCampusLayoutContext {
  manualFloorPoints: GridPoint[];
  furnitureManifest: FurnitureManifest | null;
}

const EMPTY_LAYOUT_CONTEXT: DesktopCampusLayoutContext = {
  manualFloorPoints: [],
  furnitureManifest: null,
};

let desktopCampusStatus: RendererStatus = "booting";
const listeners = new Set<() => void>();
let layoutContextProvider: (() => DesktopCampusLayoutContext) | null = null;
let effectiveFloorTileResolver: ((gx: number, gz: number) => string | null) | null = null;

export function setDesktopCampusStatus(next: RendererStatus): void {
  if (next === desktopCampusStatus) return;
  desktopCampusStatus = next;
  for (const listener of listeners) listener();
}

export function isDesktopCampusReady(): boolean {
  return desktopCampusStatus === "ready";
}

/** Register the owning desktop `CampusEngine` provider for live manual floor landings & active pack geometry. */
export function registerDesktopCampusLayoutProvider(
  provider: (() => DesktopCampusLayoutContext) | null,
): () => void {
  layoutContextProvider = provider;
  return () => {
    if (layoutContextProvider === provider) {
      layoutContextProvider = null;
    }
  };
}

/** Read the owning desktop campus's live manual floor landing points and active pack furniture manifest. */
export function getDesktopCampusLayoutContext(): DesktopCampusLayoutContext {
  if (!layoutContextProvider) return EMPTY_LAYOUT_CONTEXT;
  const live = layoutContextProvider();
  return {
    manualFloorPoints: live.manualFloorPoints.map((p) => ({ gx: p.gx, gz: p.gz })),
    furnitureManifest: live.furnitureManifest,
  };
}

/** Register the store's effective floor-tile resolver (snapshot + queued/in-flight brush writes). */
export function registerEffectiveFloorTileResolver(
  resolver: ((gx: number, gz: number) => string | null) | null,
): void {
  effectiveFloorTileResolver = resolver;
}

/** Authoritative pending/effective floor tileKind at `(gx, gz)`, or `null` if no pending write exists. */
export function getEffectiveFloorTileOverride(gx: number, gz: number): string | null {
  return effectiveFloorTileResolver ? effectiveFloorTileResolver(gx, gz) : null;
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
