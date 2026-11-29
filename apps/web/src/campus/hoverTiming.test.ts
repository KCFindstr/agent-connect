/**
 * Unit tests for `HoverCardController` configurable delay, instant focus, corridor grace, and
 * immediate dismissal on user actions (pointerdown / drag).
 */
import { HoverCardController, clampHoverTipDelayMs } from "./hoverTiming";

function assert(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(`hoverTiming test failed: ${message}`);
  }
}

export function runHoverTimingTests(): { passed: number } {
  let passed = 0;

  // 1. Clamping bounds & invalid inputs.
  assert(clampHoverTipDelayMs(-50) === 0, "negative delay clamps to 0");
  assert(clampHoverTipDelayMs(300) === 300, "valid delay stays unchanged");
  assert(clampHoverTipDelayMs(5000) === 1000, "excessive delay clamps to 1000");
  assert(clampHoverTipDelayMs(Number.NaN) === 300, "NaN falls back to default 300ms");
  passed += 1;

  // 2. Default 300ms delay: stays closed before 300ms, opens at >= 300ms.
  const seat = new HoverCardController<string>();
  assert(seat.sync("claude", null, 300, 250, 1000) === null, "must not open immediately at delay=300");
  assert(seat.pendingId === "claude", "pending target should be armed");
  assert(seat.tick("claude", null, 1080) === null, "must stay closed at 80ms");
  assert(seat.tick("claude", null, 1299) === null, "must stay closed at 299ms");
  assert(seat.tick("claude", null, 1300) === "claude", "must open once 300ms elapses");
  assert(seat.pendingId === null, "pending target clears once open");
  passed += 1;

  // 3. Moving off before delay cancels pending open timer.
  const cancelled = new HoverCardController<string>();
  cancelled.sync("gemini", null, 300, 250, 2000);
  assert(cancelled.sync(null, null, 300, 250, 2120) === null, "leaving before delay keeps closed");
  assert(cancelled.pendingId === null, "leaving before delay cancels pending timer");
  assert(cancelled.tick("gemini", null, 2500) === null, "cancelled hover must not open later");
  passed += 1;

  // 4. Crossing rig <-> nameplate keeps card open within 250ms grace without re-delaying.
  assert(seat.sync(null, null, 300, 250, 1400) === "claude", "leaving rig enters grace while staying open");
  assert(seat.tick(null, null, 1550) === "claude", "still open inside 250ms grace");
  assert(seat.sync("claude", null, 300, 250, 1600) === "claude", "entering nameplate keeps open with zero re-delay");
  assert(seat.tick("claude", null, 2000) === "claude", "remains open after grace timestamp passes");
  // Leaving both rig and nameplate closes after 250ms grace.
  seat.sync(null, null, 300, 250, 2100);
  assert(seat.tick(null, null, 2350) === null, "closes once grace elapses");
  passed += 1;

  // 5. Immediate hide on user action (pointerdown / drag) clears active AND pending timers.
  seat.sync("gpt", null, 0, 250, 3000);
  assert(seat.activeId === "gpt", "delay=0 opens immediately on hover");
  seat.clear();
  assert(seat.activeId === null && !seat.hasWork, "clear() hides active card immediately");
  seat.sync("gpt", null, 300, 250, 3100);
  seat.clear();
  assert(seat.pendingId === null && seat.tick("gpt", null, 4000) === null, "clear() cancels pending open timer");
  passed += 1;

  // 6. Keyboard focus (immediateId) opens at 0ms even when hoverTipDelayMs > 0.
  assert(seat.sync(null, "claude", 600, 250, 5000) === "claude", "keyboard focus opens immediately");
  assert(seat.activeId === "claude", "keyboard focus sets activeId");
  passed += 1;

  return { passed };
}
