/** Unit tests for agent chat unread tracking, visibility syncing, and coalesced clickable toasts. */
import type { ChatEntry } from "../services/types";
import { childThreadKey, podThreadKey, seatThreadKey } from "../services/threadKeys";
import { createInitialWorkbenchState, openTab } from "../features/workbench/workbenchReducer";
import { dismissToastByKey, pushToast, useToastStore } from "../ui/primitives/toastStore";
import {
  isNotifiableAgentMessage,
  parseChatThreadKey,
  summarizeIncomingMessageText,
  useChatUnreadStore,
  visibleDesktopChatThreadKeys,
} from "./chatUnreadStore";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`chatUnreadStore test failed: ${message}`);
}

function agentMessage(id: string, text: string, seatId = "seat-gpt-lead"): ChatEntry {
  return {
    id,
    kind: "message",
    seatId,
    author: "agent",
    authorLabel: "GPT",
    text,
    createdAt: "2026-12-14T12:00:00Z",
  };
}

export function runChatUnreadStoreTests(): { passed: number } {
  let passed = 0;

  // 1. Thread key parsing and message eligibility filters.
  const seatParsed = parseChatThreadKey(seatThreadKey("seat-gpt-lead"));
  assert(seatParsed?.kind === "seat" && seatParsed.seatId === "seat-gpt-lead", "Parses lead seat thread key");
  const childParsed = parseChatThreadKey(childThreadKey("seat-gpt-lead", "child-42"));
  assert(
    childParsed?.kind === "child" && childParsed.seatId === "seat-gpt-lead" && childParsed.childId === "child-42",
    "Parses subagent thread key",
  );
  const podParsed = parseChatThreadKey(podThreadKey("proj-starter-guild"));
  assert(podParsed?.kind === "pod" && podParsed.projectId === "proj-starter-guild", "Parses project talk thread key");
  assert(parseChatThreadKey("") === null && parseChatThreadKey("child:bad") === null, "Rejects malformed keys");

  assert(isNotifiableAgentMessage(agentMessage("m1", "Ready for review!")), "Non-empty agent reply is notifiable");
  assert(!isNotifiableAgentMessage(agentMessage("m2", "   ")), "Empty streaming placeholder is not notifiable");
  assert(!isNotifiableAgentMessage(agentMessage("child-prompt-1", "Inspect files")), "Synthetic child prompt is excluded");
  assert(
    !isNotifiableAgentMessage({
      id: "h1",
      kind: "message",
      seatId: null,
      author: "human",
      authorLabel: "Guild Master",
      text: "Hello",
      createdAt: "2026-12-14T12:00:00Z",
    }),
    "Human messages are excluded",
  );
  assert(
    summarizeIncomingMessageText("```ts\nconst x = 1;\n```\nCheck [file.ts](acr://file/src/file.ts) **now**!") ===
      "Check file.ts now!",
    "Strips fenced code and markdown wrappers for preview",
  );
  passed += 1;

  // 2. Desktop visible chat thread resolution.
  let wb = createInitialWorkbenchState(520);
  wb = openTab(wb, { kind: "seat_chat", seatId: "seat-gemini-lead", title: "Gemini" }, { preview: false });
  const visible = visibleDesktopChatThreadKeys({
    workbenchHosted: true,
    workbench: wb,
    zenMode: false,
    buildModeEnabled: false,
    inspectorOpen: false,
    inspectorTab: "chat",
    selectedSeatId: null,
    selectedChildId: null,
    projectTalkPodId: null,
  });
  assert(visible.has(seatThreadKey("seat-gemini-lead")) && visible.size === 1, "Tracks active workbench chat tab");
  const hiddenInZen = visibleDesktopChatThreadKeys({
    workbenchHosted: true,
    workbench: wb,
    zenMode: true,
    buildModeEnabled: false,
    inspectorOpen: false,
    inspectorTab: "chat",
    selectedSeatId: null,
    selectedChildId: null,
    projectTalkPodId: null,
  });
  assert(hiddenInZen.size === 0, "Zen mode hides workbench chat threads from visibility");
  passed += 1;

  // 3. Unread counting, streaming dedupe, aggregation across subagents, and auto-clear on view.
  const store = useChatUnreadStore.getState();
  store.reset();
  store.setDesktopVisibleThreads(new Set([seatThreadKey("seat-gemini-lead")]));
  store.setPocketVisibleThread(null);

  // Visible thread does not accumulate unread.
  assert(
    !useChatUnreadStore.getState().recordIncomingMessage({
      threadKey: seatThreadKey("seat-gemini-lead"),
      entry: agentMessage("g1", "Hi from visible thread"),
      alreadyExistedWithText: false,
    }),
    "Visible thread ignores unread increment",
  );
  assert(useChatUnreadStore.getState().totalUnread === 0, "Total unread stays 0 for visible thread");

  // Streaming empty then non-empty then updated text counts once.
  const gptThread = seatThreadKey("seat-gpt-lead");
  assert(
    !useChatUnreadStore.getState().recordIncomingMessage({
      threadKey: gptThread,
      entry: agentMessage("gpt-1", ""),
      alreadyExistedWithText: false,
    }),
    "Empty streaming shell does not count yet",
  );
  assert(
    useChatUnreadStore.getState().recordIncomingMessage({
      threadKey: gptThread,
      entry: agentMessage("gpt-1", "First chunk"),
      alreadyExistedWithText: false,
    }),
    "First non-empty chunk records unread",
  );
  assert(
    !useChatUnreadStore.getState().recordIncomingMessage({
      threadKey: gptThread,
      entry: agentMessage("gpt-1", "First chunk + second chunk"),
      alreadyExistedWithText: false,
    }),
    "Subsequent streaming delta for same entry ID does not double count",
  );
  assert(
    !useChatUnreadStore.getState().recordIncomingMessage({
      threadKey: gptThread,
      entry: agentMessage("gpt-old", "Backfilled history"),
      alreadyExistedWithText: true,
    }),
    "Backfilled existing text entry does not increment unread",
  );

  // Subagent unread aggregates into parent seat unread.
  const gptChildThread = childThreadKey("seat-gpt-lead", "child-1");
  assert(
    useChatUnreadStore.getState().recordIncomingMessage({
      threadKey: gptChildThread,
      entry: agentMessage("child-msg-1", "Audit finished"),
      alreadyExistedWithText: false,
    }),
    "Hidden subagent message increments unread",
  );
  assert(useChatUnreadStore.getState().unreadBySeat["seat-gpt-lead"] === 2, "Seat unread sums lead + subagent");
  assert(useChatUnreadStore.getState().unreadByThread[gptThread] === 1, "Lead thread unread is 1");
  assert(useChatUnreadStore.getState().unreadByThread[gptChildThread] === 1, "Child thread unread is 1");
  assert(useChatUnreadStore.getState().totalUnread === 2, "Total unread is 2");

  // Focusing the lead thread clears lead unread while keeping subagent unread intact.
  useChatUnreadStore.getState().setDesktopVisibleThreads(new Set([gptThread]));
  assert(useChatUnreadStore.getState().unreadByThread[gptThread] === undefined, "Lead thread unread clears on focus");
  assert(useChatUnreadStore.getState().unreadBySeat["seat-gpt-lead"] === 1, "Subagent unread remains until opened");

  // Pocket visibility clears the subagent thread too.
  useChatUnreadStore.getState().setPocketVisibleThread(gptChildThread);
  assert(useChatUnreadStore.getState().totalUnread === 0, "Pocket chat focus clears subagent unread");

  // Pruning removes vanished seats and pods.
  useChatUnreadStore.getState().setDesktopVisibleThreads(new Set());
  useChatUnreadStore.getState().setPocketVisibleThread(null);
  useChatUnreadStore.getState().recordIncomingMessage({
    threadKey: podThreadKey("proj-gone"),
    entry: agentMessage("pod-1", "Pod update"),
    alreadyExistedWithText: false,
  });
  assert(useChatUnreadStore.getState().unreadByPod["proj-gone"] === 1, "Pod unread recorded");
  useChatUnreadStore.getState().pruneMissingTargets(new Set(["seat-gpt-lead"]), new Set(["proj-live"]));
  assert(useChatUnreadStore.getState().totalUnread === 0, "Pruned missing pod clears unread");
  useChatUnreadStore.getState().reset();
  passed += 1;

  // 4. Toast coalescing via replaceKey, clickable handler, and dismissToastByKey.
  useToastStore.getState().clearToasts();
  let clicked = false;
  pushToast({
    title: "GPT sent a message",
    message: "First",
    replaceKey: "incoming:seat-gpt-lead",
    actionLabel: "Open chat",
    onClick: () => {
      clicked = true;
    },
  });
  pushToast({
    title: "GPT sent a message",
    message: "Updated",
    replaceKey: "incoming:seat-gpt-lead",
    actionLabel: "Open chat",
    onClick: () => {
      clicked = true;
    },
  });
  const toasts = useToastStore.getState().toasts;
  assert(toasts.length === 1 && toasts[0]?.message === "Updated", "replaceKey coalesces repeated toasts for the same thread");
  toasts[0]?.onClick?.();
  assert(clicked, "Toast onClick callback is preserved and invokable");
  dismissToastByKey("incoming:seat-gpt-lead");
  assert(useToastStore.getState().toasts.length === 0, "dismissToastByKey removes matching toast");
  passed += 1;

  // 5. Background/unfocused window never suppresses visible threads, and focus return reconciles unread.
  {
    const prevDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
    const mockDocument = { hidden: false, hasFocus: () => true };
    Object.defineProperty(globalThis, "document", {
      value: mockDocument,
      configurable: true,
      writable: true,
    });
    try {
      const storeState = useChatUnreadStore.getState();
      storeState.reset();
      const seatKey = seatThreadKey("seat-gpt-lead");
      storeState.setDesktopVisibleThreads(new Set([seatKey]));
      storeState.setPocketVisibleThread(null);
      assert(useChatUnreadStore.getState().isThreadVisible(seatKey), "Visible thread is active while window is focused");

      // Unfocused window: visible thread must NOT be considered actively viewed.
      mockDocument.hasFocus = () => false;
      assert(!useChatUnreadStore.getState().isThreadVisible(seatKey), "Unfocused window treats visible thread as not actively viewed");
      assert(
        useChatUnreadStore.getState().recordIncomingMessage({
          threadKey: seatKey,
          entry: agentMessage("bg-unfocused-1", "Autonomous turn done while unfocused"),
          alreadyExistedWithText: false,
        }),
        "Autonomous reply in visible thread records unread & fires notice while unfocused",
      );
      assert(useChatUnreadStore.getState().unreadByThread[seatKey] === 1, "Unfocused reply increments unread");

      // Hidden/minimized window also allows notifications for visible threads.
      mockDocument.hasFocus = () => true;
      mockDocument.hidden = true;
      assert(!useChatUnreadStore.getState().isThreadVisible(seatKey), "Hidden window treats visible thread as not actively viewed");
      assert(
        useChatUnreadStore.getState().recordIncomingMessage({
          threadKey: seatKey,
          entry: agentMessage("bg-hidden-1", "Subagent completed while minimized"),
          alreadyExistedWithText: false,
        }),
        "Hidden window still records incoming notice for visible thread",
      );
      assert(useChatUnreadStore.getState().unreadByThread[seatKey] === 2, "Hidden reply increments unread");

      // Returning focus & visibility reconciles and clears unread for threads currently on screen.
      mockDocument.hidden = false;
      mockDocument.hasFocus = () => true;
      useChatUnreadStore.getState().reconcileWindowFocus();
      assert(useChatUnreadStore.getState().totalUnread === 0, "Focusing window clears unread for visible thread");

      useChatUnreadStore.getState().setDesktopVisibleThreads(new Set());
      useChatUnreadStore.getState().reset();
    } finally {
      if (prevDocument) {
        Object.defineProperty(globalThis, "document", prevDocument);
      } else {
        delete (globalThis as { document?: unknown }).document;
      }
    }
    passed += 1;
  }

  return { passed };
}
