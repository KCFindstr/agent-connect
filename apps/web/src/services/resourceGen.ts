/**
 * Shared monotonic dispatch-generation counter for whiteboards and ledgers (R9 P2 #1).
 *
 * Every explicit refresh, Stage-2 hydration read, and push-triggered read claims a generation at
 * dispatch time so the store applies only non-regressing generations regardless of arrival order.
 */
let nextGen = 0;

export function nextResourceGen(): number {
  nextGen += 1;
  return nextGen;
}
