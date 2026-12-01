/**
 * React-free bridge between `CampusEngine` and `DomOverlayBridge`.
 *
 * - The overlay *item list* changes rarely (snapshot / selection / mention) and is exposed as a
 *   `useSyncExternalStore` source so React re-renders only when its content signature changes.
 * - Per-frame *anchors* are pushed to a sink that writes `transform: translate3d()` directly on
 *   DOM refs (zero React work per frame).
 */
import type { OverlayAnchor, ProjectedOverlayItem } from "./types";

export type OverlayFrame = ReadonlyMap<string, OverlayAnchor>;
export type OverlayFrameSink = (frame: OverlayFrame) => void;

const EMPTY_ITEMS: readonly ProjectedOverlayItem[] = Object.freeze([]);

export class OverlayChannel {
  private items: readonly ProjectedOverlayItem[] = EMPTY_ITEMS;
  private signature = "";
  private readonly listeners = new Set<() => void>();
  private sink: OverlayFrameSink | null = null;
  private lastFrame: OverlayFrame = new Map();

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getItems = (): readonly ProjectedOverlayItem[] => this.items;

  setItems(items: readonly ProjectedOverlayItem[]): void {
    const signature = JSON.stringify(items);
    if (signature === this.signature) return;
    this.signature = signature;
    this.items = items.length === 0 ? EMPTY_ITEMS : Object.freeze([...items]);
    for (const listener of this.listeners) listener();
  }

  setFrameSink(sink: OverlayFrameSink | null): void {
    this.sink = sink;
    sink?.(this.lastFrame);
  }

  /** Re-apply the latest frame (after React mounts new overlay elements). */
  replayFrame(): void {
    this.sink?.(this.lastFrame);
  }

  pushFrame(frame: OverlayFrame): void {
    this.lastFrame = frame;
    this.sink?.(frame);
  }

  clear(): void {
    this.setItems(EMPTY_ITEMS);
    this.pushFrame(new Map());
  }
}
