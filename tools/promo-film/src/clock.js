// Virtual clock for frame-exact capture. Injected before any page script (CDP
// Page.addScriptToEvaluateOnNewDocument). Time only moves when the renderer calls
// `__filmClock.advance(ms)`: timers, requestAnimationFrame, performance.now, Date and every CSS
// animation / transition follow that one clock, so each captured frame is exactly 1/60 s apart.
(() => {
  "use strict";
  if (window.__filmClock) return;
  const realRaf = window.requestAnimationFrame.bind(window);
  const realSetTimeout = window.setTimeout.bind(window);
  const RealDate = window.Date;
  const channel = new MessageChannel();
  const waiters = [];
  channel.port1.onmessage = () => {
    const fn = waiters.shift();
    if (fn) fn();
  };
  /** Resolve after one real macrotask, so promise chains and React's scheduler can run. */
  const macrotask = () => new Promise((ok) => {
    waiters.push(ok);
    channel.port2.postMessage(0);
  });
  // A fixed wall clock: Saturday 2026-12-12 15:20 local time.
  const EPOCH = new RealDate(2026, 11, 12, 15, 20, 0).getTime();
  let now = 0;
  let nextTimerId = 1;
  const timers = new Map();
  let nextRafId = 1;
  let rafs = new Map();

  window.setTimeout = (fn, ms, ...args) => {
    const id = nextTimerId++;
    timers.set(id, { at: now + Math.max(0, Number(ms) || 0), fn, args, every: 0 });
    return id;
  };
  window.setInterval = (fn, ms, ...args) => {
    const id = nextTimerId++;
    const every = Math.max(1, Number(ms) || 0);
    timers.set(id, { at: now + every, fn, args, every });
    return id;
  };
  window.clearTimeout = (id) => {
    timers.delete(id);
  };
  window.clearInterval = window.clearTimeout;
  window.requestAnimationFrame = (cb) => {
    const id = nextRafId++;
    rafs.set(id, cb);
    return id;
  };
  window.cancelAnimationFrame = (id) => {
    rafs.delete(id);
  };
  // Seeded randomness: stills and the full render see the same "random" choices.
  let seed = 0x5eed1234;
  Math.random = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
  window.requestIdleCallback = (cb) => window.setTimeout(() => cb({ didTimeout: false, timeRemaining: () => 12 }), 1);
  window.cancelIdleCallback = window.clearTimeout;
  performance.now = () => now;

  class FilmDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(EPOCH + now);
      else super(...args);
    }
    static now() {
      return EPOCH + now;
    }
  }
  window.Date = FilmDate;

  // CSS animations and transitions: pause each one when first seen and drive its currentTime.
  const starts = new WeakMap();
  const external = new WeakSet();
  function syncAnimations() {
    for (const anim of document.getAnimations()) {
      if (external.has(anim)) continue;
      let start = starts.get(anim);
      if (start === undefined) {
        if (anim.playState === "paused") {
          // Paused by the page itself (animation-play-state): leave it alone.
          external.add(anim);
          continue;
        }
        start = now;
        starts.set(anim, start);
      }
      if (anim.playState !== "paused") anim.pause();
      const timing = anim.effect ? anim.effect.getComputedTiming() : null;
      const t = (now - start) * (anim.playbackRate || 1);
      const end = timing && Number.isFinite(timing.endTime) ? timing.endTime : Infinity;
      if (t >= end) {
        try {
          anim.finish();
        } catch {
          anim.currentTime = end;
        }
        external.add(anim);
      } else {
        anim.currentTime = t;
      }
    }
  }

  function runDue(target) {
    let best = null;
    let bestId = 0;
    for (const [id, timer] of timers) {
      if (timer.at > target) continue;
      if (!best || timer.at < best.at || (timer.at === best.at && id < bestId)) {
        best = timer;
        bestId = id;
      }
    }
    if (!best) return false;
    now = Math.max(now, best.at);
    if (best.every) best.at += best.every;
    else timers.delete(bestId);
    try {
      if (typeof best.fn === "function") best.fn(...best.args);
    } catch (error) {
      console.error("[film clock] timer failed", error);
    }
    return true;
  }

  let busy = false;
  window.__filmClock = {
    get now() {
      return now;
    },
    epoch: EPOCH,
    /** Move time forward by `ms`, firing timers in order, then one animation frame. */
    async advance(ms) {
      if (busy) throw new Error("advance re-entered");
      busy = true;
      try {
        const target = now + ms;
        for (let guard = 0; guard < 2000; guard += 1) {
          if (!runDue(target)) break;
          await macrotask();
        }
        now = target;
        syncAnimations();
        if (typeof window.__filmClock.onFrame === "function") {
          try {
            window.__filmClock.onFrame();
          } catch (error) {
            console.error("[film clock] film frame failed", error);
          }
          await macrotask();
        }
        const due = rafs;
        rafs = new Map();
        for (const cb of due.values()) {
          try {
            cb(now);
          } catch (error) {
            console.error("[film clock] frame callback failed", error);
          }
        }
        await macrotask();
        await macrotask();
        // Animations started by this frame's work begin at this frame's time.
        syncAnimations();
      } finally {
        busy = false;
      }
    },
    /** Wait for the browser to present what the last advance drew. */
    presented() {
      return new Promise((ok) => realRaf(() => realRaf(() => ok())));
    },
    realSleep(ms) {
      return new Promise((ok) => realSetTimeout(ok, ms));
    },
  };
})();
