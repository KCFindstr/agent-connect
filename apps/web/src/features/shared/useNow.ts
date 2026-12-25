/** Shared ticking clock for countdowns (one interval per cadence, paused while the tab is hidden). */
import { useSyncExternalStore } from "react";

interface Ticker {
  now: number;
  listeners: Set<() => void>;
  timer: number | null;
}

const tickers = new Map<number, Ticker>();

function tickerFor(intervalMs: number): Ticker {
  let ticker = tickers.get(intervalMs);
  if (!ticker) {
    ticker = { now: Date.now(), listeners: new Set(), timer: null };
    tickers.set(intervalMs, ticker);
  }
  return ticker;
}

function subscribeTo(intervalMs: number) {
  return (listener: () => void): (() => void) => {
    const ticker = tickerFor(intervalMs);
    ticker.listeners.add(listener);
    if (ticker.timer === null) {
      ticker.timer = window.setInterval(() => {
        if (document.visibilityState === "hidden") return;
        ticker.now = Date.now();
        ticker.listeners.forEach((notify) => notify());
      }, intervalMs);
    }
    return () => {
      ticker.listeners.delete(listener);
      if (ticker.listeners.size === 0 && ticker.timer !== null) {
        window.clearInterval(ticker.timer);
        ticker.timer = null;
      }
    };
  };
}

const subscribers = new Map<number, (listener: () => void) => () => void>();

/** Current epoch milliseconds, re-rendering every `intervalMs` (default 1s). */
export function useNow(intervalMs = 1000): number {
  let subscribe = subscribers.get(intervalMs);
  if (!subscribe) {
    subscribe = subscribeTo(intervalMs);
    subscribers.set(intervalMs, subscribe);
  }
  const now = (): number => tickerFor(intervalMs).now;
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
