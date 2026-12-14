/** Unit tests for Guild Workbench scroll preservation and default-bottom behavior. */
import {
  clearWorkbenchScrollSnapshots,
  collectOwningScrollers,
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

  // Non-conversation tabs never record atBottom=true even when empty/loading, short, or scrolled to the current end.
  const emptyNonChatPane = computeCapturedScrollPosition({
    scrollTop: 0,
    scrollLeft: 0,
    maxTop: 0,
    defaultBottom: false,
    userInteracted: false,
    restoredMode: undefined,
  });
  assert(
    !emptyNonChatPane.atBottom && emptyNonChatPane.scrollTop === 0,
    "Empty/unhydrated non-conversation tab stays top-anchored instead of pinning to bottom",
  );

  const shortNonChatPane = computeCapturedScrollPosition({
    scrollTop: 0,
    scrollLeft: 0,
    maxTop: 32,
    defaultBottom: false,
    userInteracted: false,
    restoredMode: undefined,
  });
  assert(
    !shortNonChatPane.atBottom && shortNonChatPane.scrollTop === 0,
    "Short non-conversation tab near bottom threshold never pins to bottom",
  );

  const scrolledEndNonChatPane = computeCapturedScrollPosition({
    scrollTop: 600,
    scrollLeft: 0,
    maxTop: 600,
    defaultBottom: false,
    userInteracted: true,
    restoredMode: undefined,
  });
  assert(
    !scrolledEndNonChatPane.atBottom && scrolledEndNonChatPane.scrollTop === 600,
    "Non-conversation tab scrolled to its current end keeps exact offset instead of tracking future bottom growth",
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

  // 4. Nested code blocks (`overflow-x: auto`) and SVG/Text nodes propagate scroll interaction to the outer pane.
  {
    const prevNode = globalThis.Node;
    const prevHtml = globalThis.HTMLElement;
    const prevWindow = globalThis.window;

    class MockNode {
      parentElement: MockHtmlElement | null = null;
      contains(target: unknown): boolean {
        let cur = target as MockNode | null;
        while (cur) {
          if (cur === this) return true;
          cur = cur.parentElement;
        }
        return false;
      }
    }
    class MockHtmlElement extends MockNode {
      attrs = new Map<string, string>();
      classes = new Set<string>();
      overflowX = "visible";
      overflowY = "visible";
      classList = { contains: (name: string) => this.classes.has(name) };
      hasAttribute(name: string): boolean {
        return this.attrs.has(name);
      }
      append<T extends MockNode>(child: T): T {
        child.parentElement = this;
        return child;
      }
    }
    class MockSvgNode extends MockNode {}

    (globalThis as Record<string, unknown>).Node = MockNode;
    (globalThis as Record<string, unknown>).HTMLElement = MockHtmlElement;
    (globalThis as Record<string, unknown>).window = {
      getComputedStyle: (el: MockHtmlElement) => ({ overflowX: el.overflowX, overflowY: el.overflowY }),
    };

    try {
      const root = new MockHtmlElement();
      const paneBody = root.append(new MockHtmlElement());
      paneBody.attrs.set("data-scroll-id", "pane-body");
      paneBody.classes.add("pcr-scroll");
      paneBody.overflowY = "auto";

      const codePre = paneBody.append(new MockHtmlElement());
      codePre.overflowX = "auto";
      const codeInner = codePre.append(new MockHtmlElement());
      const copyIconSvg = codePre.append(new MockSvgNode());
      const footerInput = root.append(new MockHtmlElement());

      const fromCode = collectOwningScrollers(root as unknown as HTMLElement, codeInner as unknown as EventTarget);
      assert(
        fromCode.length === 2 &&
          fromCode[0] === (codePre as unknown as HTMLElement) &&
          fromCode[1] === (paneBody as unknown as HTMLElement),
        "Wheel inside a horizontal code block marks both the code block and outer pane-body",
      );

      const fromSvg = collectOwningScrollers(root as unknown as HTMLElement, copyIconSvg as unknown as EventTarget);
      assert(
        fromSvg.length === 2 && fromSvg[1] === (paneBody as unknown as HTMLElement),
        "Wheel over an SVG node inside a code block still resolves outer pane-body",
      );

      const fromFooter = collectOwningScrollers(root as unknown as HTMLElement, footerInput as unknown as EventTarget);
      assert(fromFooter.length === 0, "Events in footer outside scrollers do not mark pane-body");
    } finally {
      (globalThis as Record<string, unknown>).Node = prevNode;
      (globalThis as Record<string, unknown>).HTMLElement = prevHtml;
      (globalThis as Record<string, unknown>).window = prevWindow;
    }
    passed += 1;
  }

  return { passed };
}
