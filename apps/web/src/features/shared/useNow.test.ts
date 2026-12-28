/** The shared clock: a view that opens after a quiet spell reads the real time, not the last tick. */
import { readNow, subscribeToNow } from "./useNow";

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`useNow: ${message}`);
}

export function runUseNowTests(): { passed: number } {
  const realNow = Date.now;
  const realWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const realDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  let clock = 1_000_000;
  let tick: (() => void) | null = null;
  const onVisible = new Set<() => void>();
  const page = {
    visibilityState: "visible",
    addEventListener: (_type: string, handler: () => void) => onVisible.add(handler),
    removeEventListener: (_type: string, handler: () => void) => onVisible.delete(handler),
  };
  const timers = {
    setInterval: (handler: () => void) => {
      tick = handler;
      return 1;
    },
    clearInterval: () => {
      tick = null;
    },
  };
  Date.now = () => clock;
  Object.defineProperty(globalThis, "window", { configurable: true, value: timers });
  Object.defineProperty(globalThis, "document", { configurable: true, value: page });
  try {
    const interval = 15_017; // A cadence no component uses, so this clock belongs to the test.
    const start = readNow(interval);
    clock += 5_000;
    assert(start === 1_000_000 && readNow(interval) === start, "the reading holds still within one interval");

    let notified = 0;
    const close = subscribeToNow(interval)(() => {
      notified += 1;
    });
    close();
    assert(tick === null && onVisible.size === 0, "a clock nobody watches stops");

    clock += 300_000;
    assert(readNow(interval) === clock, "a card opened minutes later reads the real time");

    clock += 300_000;
    const reopen = subscribeToNow(interval)(() => {
      notified += 1;
    });
    assert(readNow(interval) === clock, "a hidden view shown again subscribes first and still reads the real time");
    page.visibilityState = "hidden";
    clock += 60_000;
    (tick as (() => void) | null)?.();
    assert(notified === 0 && readNow(interval) === clock - 60_000, "a hidden tab does not tick");
    page.visibilityState = "visible";
    onVisible.forEach((handler) => handler());
    assert(notified === 1 && readNow(interval) === clock, "the clock catches up as soon as the tab shows again");
    reopen();
  } finally {
    Date.now = realNow;
    if (realWindow) Object.defineProperty(globalThis, "window", realWindow);
    else Reflect.deleteProperty(globalThis, "window");
    if (realDocument) Object.defineProperty(globalThis, "document", realDocument);
    else Reflect.deleteProperty(globalThis, "document");
  }
  return { passed: 1 };
}
