/** Auto-follow resize rules for `ChatTimeline`: streaming growth, user scroll-away, focused approvals, and older-page anchoring. */
import { shouldAutoFollowOnResize, type ResizeAutoFollowInput } from "./ChatTimeline";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`ChatTimeline test failed: ${message}`);
}

function baseInput(overrides: Partial<ResizeAutoFollowInput> = {}): ResizeAutoFollowInput {
  return {
    prevMaxScrollTop: 500,
    scrollHeight: 1180,
    clientHeight: 500,
    scrollTop: 500,
    hasContent: true,
    holdScroll: false,
    loadingOlder: false,
    nearBottom: true,
    jumpingToBottom: false,
    ...overrides,
  };
}

export function runChatTimelineTests(): { passed: number } {
  let passed = 0;

  // 1. Same-ID message growth via resize auto-follows when pinned near bottom (including large chunks and first overflow).
  assert(shouldAutoFollowOnResize(baseInput()), "Follows same-ID growth while near bottom");
  assert(
    shouldAutoFollowOnResize(
      baseInput({ prevMaxScrollTop: 0, scrollHeight: 580, clientHeight: 500, scrollTop: 0 }),
    ),
    "Follows when same-ID message crosses from non-overflowing to overflowing",
  );
  assert(
    shouldAutoFollowOnResize(
      baseInput({ prevMaxScrollTop: 500, scrollHeight: 1000, clientHeight: 420, scrollTop: 500 }),
    ),
    "Follows when scroller shrinks vertically while near bottom",
  );
  passed += 1;

  // 2. Respects user scrolling away while still allowing active smooth follow/jump until user scrolls up.
  assert(
    !shouldAutoFollowOnResize(baseInput({ nearBottom: false, scrollTop: 320 })),
    "Does not pull viewport down after user scrolled away",
  );
  assert(
    shouldAutoFollowOnResize(baseInput({ nearBottom: false, jumpingToBottom: true, scrollTop: 540 })),
    "Continues following while an uninterrupted smooth follow/jump is descending",
  );
  passed += 1;

  assert(
    shouldAutoFollowOnResize(baseInput({ nearBottom: false, scrollTop: 320, autoScroll: "always" })),
    "Always follows even after the user scrolled away",
  );
  assert(
    !shouldAutoFollowOnResize(baseInput({ autoScroll: "never" })),
    "Never follows by itself, even near the bottom",
  );
  assert(
    shouldAutoFollowOnResize(baseInput({ autoScroll: "never", jumpingToBottom: true })),
    "A jump to the newest still carries on when following is off",
  );
  assert(
    !shouldAutoFollowOnResize(baseInput({ autoScroll: "always", holdScroll: true })),
    "Always still yields to a focused approval",
  );
  passed += 1;

  // 3. Respects focused inline approvals (`holdScroll`) and older-page loading/anchoring.
  assert(
    !shouldAutoFollowOnResize(baseInput({ holdScroll: true })),
    "Suspends resize auto-follow while a focused approval holds scroll",
  );
  assert(
    !shouldAutoFollowOnResize(baseInput({ loadingOlder: true })),
    "Suspends resize auto-follow while loading an older page",
  );
  assert(
    !shouldAutoFollowOnResize(
      baseInput({ prevMaxScrollTop: 960, scrollHeight: 1460, clientHeight: 500, scrollTop: 900 }),
    ),
    "Preserves older-page prepend anchor when maxScrollTop was already reconciled",
  );
  passed += 1;

  // 4. Ignores shrink, empty timeline, and already-at-bottom resizes.
  assert(!shouldAutoFollowOnResize(baseInput({ scrollHeight: 960 })), "Ignores height shrink");
  assert(!shouldAutoFollowOnResize(baseInput({ hasContent: false })), "Ignores resize with no timeline content");
  assert(
    !shouldAutoFollowOnResize(baseInput({ scrollTop: 680 })),
    "Skips redundant scroll when already at the new bottom",
  );
  passed += 1;

  return { passed };
}
