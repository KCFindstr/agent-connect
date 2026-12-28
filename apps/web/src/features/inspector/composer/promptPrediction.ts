/** Rules for the suggested next prompt: which turn it belongs to, and which finger movement accepts it. No React. */
import type { ChatEntry } from "../../../services";
import { isInactiveTimelineEntry } from "../../../services/chatHistory";

/** The turn a suggestion may follow: the newest one in the chat, once the agent's reply is complete. */
export function predictionTurnId(entries: readonly ChatEntry[]): string | null {
  let turnId: string | undefined;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (entry.kind === "status" || isInactiveTimelineEntry(entry)) continue;
    turnId ??= entry.turnId || undefined;
    if (turnId === undefined || entry.turnId !== turnId || entry.rewoundAt) return null;
    if (entry.kind === "message" && entry.author === "agent") return entry.turnStatus === "completed" ? turnId : null;
  }
  return null;
}

/** Starts this close to a screen edge belong to the system's own back gesture. */
export const SWIPE_EDGE_PX = 32;
/** A finger that moved this far has shown its direction. */
export const SWIPE_SLOP_PX = 10;
/** A finger that rests longer is a long press (caret, paste menu). */
export const SWIPE_LOCK_MS = 400;
export const SWIPE_ACCEPT_PX = 56;

export interface Swipe {
  readonly x: number;
  readonly y: number;
  readonly startedAt: number;
  /** Clearly a swipe to the right: the page no longer sees this touch. */
  readonly locked: boolean;
  /** 0 to 1 on the way to the accept distance. */
  readonly progress: number;
}

export function beginSwipe(x: number, y: number, at: number, viewportWidth: number): Swipe | null {
  if (x < SWIPE_EDGE_PX || x > viewportWidth - SWIPE_EDGE_PX) return null;
  return { x, y, startedAt: at, locked: false, progress: 0 };
}

/** `null` once the touch turns out to be something else (a scroll, a long press, a swipe to the left). */
export function moveSwipe(swipe: Swipe, x: number, y: number, at: number): Swipe | null {
  const dx = x - swipe.x;
  const dy = Math.abs(y - swipe.y);
  if (!swipe.locked) {
    if (at - swipe.startedAt > SWIPE_LOCK_MS) return null;
    if (Math.max(Math.abs(dx), dy) < SWIPE_SLOP_PX) return swipe;
    if (dx < SWIPE_SLOP_PX || dy > dx * 0.75) return null;
  }
  return { ...swipe, locked: true, progress: Math.min(1, Math.max(0, dx / SWIPE_ACCEPT_PX)) };
}

export function swipeAccepts(swipe: Swipe): boolean {
  return swipe.locked && swipe.progress >= 1;
}
