/** Shared ticking clock for countdowns (one interval per cadence, paused while the tab is hidden). */
import { useSyncExternalStore } from "react";

interface Ticker {
  now: number;
  listeners: Set<() => void>;
  /** Stops the interval and the visibility listener; `null` while nobody is watching. */
  stop: (() => void) | null;
}

const tickers = new Map<number, Ticker>();

function tickerFor(intervalMs: number): Ticker {
  let ticker = tickers.get(intervalMs);
  if (!ticker) {
    ticker = { now: Date.now(), listeners: new Set(), stop: null };
    tickers.set(intervalMs, ticker);
  }
  return ticker;
}

function startTicker(ticker: Ticker, intervalMs: number): () => void {
  const tick = (): void => {
    if (document.visibilityState === "hidden") return;
    ticker.now = Date.now();
    ticker.listeners.forEach((notify) => notify());
  };
  const timer = window.setInterval(tick, intervalMs);
  // Ticks are skipped while the tab is hidden, so catch up the moment it shows again.
  document.addEventListener("visibilitychange", tick);
  return () => {
    window.clearInterval(timer);
    document.removeEventListener("visibilitychange", tick);
  };
}

/** Subscribes to the shared clock of one cadence; the clock runs only while somebody listens. */
export function subscribeToNow(intervalMs: number) {
  return (listener: () => void): (() => void) => {
    const ticker = tickerFor(intervalMs);
    // React subscribes a revealed `<Activity>` again before it reads the clock, so refresh a stopped one first.
    readNow(intervalMs);
    ticker.listeners.add(listener);
    ticker.stop ??= startTicker(ticker, intervalMs);
    return () => {
      ticker.listeners.delete(listener);
      if (ticker.listeners.size > 0) return;
      ticker.stop?.();
      ticker.stop = null;
    };
  };
}

/**
 * The clock's current reading. A stopped clock keeps the time of its last tick, so a view that opens later
 * (a hover card, a reopened tab) reads the real time here instead of that old one. The value stays put within
 * one interval, as `useSyncExternalStore` needs.
 */
export function readNow(intervalMs: number): number {
  const ticker = tickerFor(intervalMs);
  if (ticker.stop === null && Math.abs(Date.now() - ticker.now) >= intervalMs) ticker.now = Date.now();
  return ticker.now;
}

const subscribers = new Map<number, (listener: () => void) => () => void>();

/** Current epoch milliseconds, re-rendering every `intervalMs` (default 1s). */
export function useNow(intervalMs = 1000): number {
  let subscribe = subscribers.get(intervalMs);
  if (!subscribe) {
    subscribe = subscribeToNow(intervalMs);
    subscribers.set(intervalMs, subscribe);
  }
  const now = (): number => readNow(intervalMs);
  return useSyncExternalStore(subscribe, now, now);
}

/** `mm:ss` (or `h:mm:ss`) until `target`; `0:00` once passed. */
export function formatCountdown(targetMs: number, now: number): string {
  const total = Math.max(0, Math.round((targetMs - now) / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, "0");
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}` : `${minutes}:${seconds}`;
}

/** Splits `>= 24h` countdowns into `{ days, hours }` for compact multi-day display; `null` under 24h or on non-finite input. */
export function splitCountdownDays(targetMs: number, now: number): { days: number; hours: number } | null {
  const deltaMs = targetMs - now;
  if (!Number.isFinite(deltaMs) || deltaMs < 86_400_000) return null;
  const totalHours = Math.floor(deltaMs / 3_600_000);
  return { days: Math.floor(totalHours / 24), hours: totalHours % 24 };
}
