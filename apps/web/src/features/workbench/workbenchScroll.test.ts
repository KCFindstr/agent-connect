/** Unit tests for Guild Workbench scroll preservation and default-bottom behavior. */
import {
  clearWorkbenchScrollSnapshots,
  computeCapturedScrollPosition,
  getTabScrollSnapshot,
  pruneWorkbenchScrollSnapshots,
  resolveRestoreTargetTop,
  saveTabScrollPosition,
  shouldBypassSavedScrollForFocus,
  workbenchScrollTabKey,
} from "./workbenchScroll";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`workbenchScroll test failed: ${message}`);
}

export function runWorkbenchScrollTests(): { passed: number } {
  let passed = 0;

  // 1. Restoring a saved bottom position always tracks the latest maxTop (even after growth from 0).
  assert(
    resolveRestoreTargetTop({ scrollTop: 0, atBottom: true }, 1400) === 1400,
    "atBottom restores to latest maxTop when saved scrollTop was 0",
  );
  assert(
    resolveRestoreTargetTop({ scrollTop: 800, atBottom: true }, 2200) === 2200,
    "atBottom restores to latest maxTop after new messages increased scrollHeight",
  );
  assert(
    resolveRestoreTargetTop({ scrollTop: 420, atBottom: false }, 2200) === 420,
    "Non-bottom offset restores to the exact saved scrollTop",
  );
  assert(
    resolveRestoreTargetTop({ scrollTop: 900, atBottom: false }, 500) === 500,
    "Non-bottom offset clamps to current maxTop when content shrank",
  );
  passed += 1;

  // 2. Default-bottom panes never accidentally save scrollTop=0, atBottom=false before user interaction.
  const freshDefaultBottom = computeCapturedScrollPosition({
    scrollTop: 0,
    scrollLeft: 0,
    maxTop: 1200,
    defaultBottom: true,
    userInteracted: false,
    restoredMode: undefined,
  });
  assert(
    freshDefaultBottom.atBottom && freshDefaultBottom.scrollTop === 1200,
    "Uninteracted default-bottom pane captures as atBottom even if DOM sat at 0 before unmount",
  );

  const userScrolledUp = computeCapturedScrollPosition({
    scrollTop: 300,
    scrollLeft: 0,
    maxTop: 1200,
    defaultBottom: true,
    userInteracted: true,
    restoredMode: undefined,
  });
  assert(
    !userScrolledUp.atBottom && userScrolledUp.scrollTop === 300,
    "Default-bottom pane preserves manual scroll-up offset after user interaction",
  );

  const restoredOffsetStillKept = computeCapturedScrollPosition({
    scrollTop: 300,
    scrollLeft: 0,
    maxTop: 1200,
    defaultBottom: true,
    userInteracted: false,
    restoredMode: "offset",
  });
  assert(
    !restoredOffsetStillKept.atBottom && restoredOffsetStillKept.scrollTop === 300,
    "Restored manual offset is preserved across another tab switch without new interaction",
  );

  const topDefaultPane = computeCapturedScrollPosition({
    scrollTop: 0,
    scrollLeft: 0,
    maxTop: 1200,
    defaultBottom: false,
    userInteracted: false,
    restoredMode: undefined,
  });
  assert(
    !topDefaultPane.atBottom && topDefaultPane.scrollTop === 0,
    "Normal top-anchored panes still capture scrollTop=0 as non-bottom offset",
  );
  passed += 1;

  // 3. Registry save, prune, and focusNonce bypass behavior.
  clearWorkbenchScrollSnapshots();
  const chatKey = workbenchScrollTabKey("seat:gpt", "seat_chat");
  const boardKey = workbenchScrollTabKey("wb:proj-1", "whiteboard");
  saveTabScrollPosition(chatKey, "pane-body", { scrollTop: 450, scrollLeft: 0, atBottom: false });
  saveTabScrollPosition(boardKey, "wb-comms", { scrollTop: 900, scrollLeft: 0, atBottom: true });
  assert(getTabScrollSnapshot(chatKey)?.get("pane-body")?.scrollTop === 450, "Saved chat offset is retrievable");
  assert(getTabScrollSnapshot(boardKey)?.get("wb-comms")?.atBottom === true, "Saved whiteboard bottom state is retrievable");

  assert(shouldBypassSavedScrollForFocus(chatKey, 1), "First focusNonce bypasses saved scroll");
  assert(!shouldBypassSavedScrollForFocus(chatKey, 1), "Repeated identical focusNonce does not re-bypass");
  assert(shouldBypassSavedScrollForFocus(chatKey, 2), "Newer focusNonce bypasses saved scroll");

  pruneWorkbenchScrollSnapshots(new Set([chatKey]));
  assert(getTabScrollSnapshot(chatKey) !== undefined, "Live tab snapshot survives pruning");
  assert(getTabScrollSnapshot(boardKey) === undefined, "Closed tab snapshot is pruned");
  clearWorkbenchScrollSnapshots();
  passed += 1;

  return { passed };
}
