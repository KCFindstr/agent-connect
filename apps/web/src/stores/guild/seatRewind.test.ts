/** Store and demo behavioral tests for `seat_rewound` chat pruning and authoritative reconciliation. */
import type { ChatEntry, ChatThreads, DaemonClient, DaemonClientEvent } from "../../services";
import { agentMessage, humanMessage } from "../../services";
import { createDemoSandboxClient } from "../../services/demoSandbox";
import { SEAT_CLAUDE, SEAT_GPT } from "../../services/demo/constants";
import { createDemoHistory } from "../../services/demo/history";
import { createDemoReview } from "../../services/demo/review";
import { createDemoWorld } from "../../services/demo/world";
import { pushToast, useToastStore } from "../../ui";
import { incomingToastKey, useChatUnreadStore } from "../chatUnreadStore";
import { useGuildStore } from "../guildStore";
import { usePromptPredictionStore } from "../promptPredictionStore";
import { installClient } from "./support";

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`seatRewind: ${message}`);
}

async function waitUntil(
  predicate: () => boolean,
  label: string,
  timeoutMs = 2000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`seatRewind: timed out waiting for ${label}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export async function runSeatRewindTests(): Promise<{ passed: number }> {
  let passed = 0;
  const previousState = useGuildStore.getState();
  const previousToasts = useToastStore.getState().toasts;
  const baseDemo = createDemoSandboxClient();
  const demoSnapshot = await baseDemo.getCampusSnapshot();
  useToastStore.setState({ toasts: [] });
  useChatUnreadStore.getState().reset();

  try {
    // Isolate from any prior store suite's module-scoped hydration flags (e.g. `needsSecondaryHydration`).
    useGuildStore.getState().applyClientEvent({ kind: "scope_reset", credentialChanged: true });
    useToastStore.setState({ toasts: [] });
    useChatUnreadStore.getState().reset();

    // 1. Files-only rewind (`conversation: false`) leaves chat entries and unread counters intact.
    {
      const seatId = SEAT_CLAUDE;
      let fetchCalls = 0;
      const client: DaemonClient = {
        ...baseDemo,
        subscribe: () => () => undefined,
        dispose: () => undefined,
        getChatHistoryPage: async () => {
          fetchCalls += 1;
          return { threads: {}, cursors: {} };
        },
      };
      const entry1: ChatEntry = { ...humanMessage("First", "delivered", "2026-12-14T00:00:01Z"), id: "u-1", seq: 1, turnId: "t-1" };
      const entry2: ChatEntry = { ...agentMessage(seatId, "Claude", "Reply 1", "2026-12-14T00:00:02Z"), id: "a-1", seq: 2, turnId: "t-1" };
      const entry3: ChatEntry = { ...humanMessage("Second", "delivered", "2026-12-14T00:00:03Z"), id: "u-2", seq: 3, turnId: "t-2" };
      installClient(client, () => undefined);
      useGuildStore.setState({
        transportMode: "tauri",
        hydration: "ready",
        sessionGen: 40,
        confirmedEpoch: 3,
        snapshot: { ...demoSnapshot, daemonEpoch: 3 },
        chatByThread: { [seatId]: [entry1, entry2, entry3] },
        chatCursorByThread: { [seatId]: null },
        pendingSubmitByThread: {},
      });
      const suggested = { turnId: "t-2", text: "Run the tests", dismissed: false };
      usePromptPredictionStore.setState({ bySeat: { [seatId]: suggested, [SEAT_GPT]: suggested } });

      useGuildStore.getState().applyClientEvent({
        kind: "seat_rewound",
        daemonEpoch: 3,
        seatId,
        turnId: "t-2",
        conversation: false,
        files: true,
      });

      assert(
        (useGuildStore.getState().chatByThread[seatId] ?? []).map((e) => e.id).join(",") === "u-1,a-1,u-2",
        "files-only rewind must keep chat entries untouched",
      );
      assert(fetchCalls === 0, "files-only rewind must not trigger chat history refetch");
      assert(
        Object.keys(usePromptPredictionStore.getState().bySeat).join() === SEAT_GPT,
        "a rewind drops that seat's suggested prompt and no other",
      );
      passed += 1;
    }

    // 2. Conversation rewind prunes synchronously, clears unread/toast, reconciles child threads, preserves concurrent sends, and dedupes.
    {
      const seatId = SEAT_CLAUDE;
      const childKey = `child:${seatId}:sub-1`;
      const requestedThreads: string[] = [];
      let resolveLeadPage!: (value: { threads: ChatThreads; cursors: Record<string, number | null> }) => void;
      let resolveChildPage!: (value: { threads: ChatThreads; cursors: Record<string, number | null> }) => void;

      const entry1: ChatEntry = { ...humanMessage("First", "delivered", "2026-12-14T00:00:01Z"), id: "u-1", seq: 1, turnId: "t-1" };
      const entry2: ChatEntry = { ...agentMessage(seatId, "Claude", "Reply 1", "2026-12-14T00:00:02Z"), id: "a-1", seq: 2, turnId: "t-1" };
      const entry3: ChatEntry = { ...humanMessage("Second", "delivered", "2026-12-14T00:00:03Z"), id: "u-2", seq: 3, turnId: "t-2" };
      const entry4: ChatEntry = { ...agentMessage(seatId, "Claude", "Reply 2", "2026-12-14T00:00:04Z"), id: "a-2", seq: 4, turnId: "t-2" };
      const childEntry: ChatEntry = {
        ...agentMessage(seatId, "Scout", "Child output from rewound turn", "2026-12-14T00:00:03.500Z"),
        id: "c-2",
        seq: 5,
        turnId: "child-own-turn",
      };

      const client: DaemonClient = {
        ...baseDemo,
        subscribe: () => () => undefined,
        dispose: () => undefined,
        getChatHistoryPage: (query) => {
          const threadKey = query?.threadKey ?? "";
          requestedThreads.push(threadKey);
          if (threadKey === seatId) {
            return new Promise((resolve) => {
              resolveLeadPage = resolve;
            });
          }
          if (threadKey === childKey) {
            return new Promise((resolve) => {
              resolveChildPage = resolve;
            });
          }
          return Promise.resolve({ threads: {}, cursors: {} });
        },
      };

      installClient(client, () => undefined);
      useGuildStore.setState({
        transportMode: "tauri",
        hydration: "ready",
        sessionGen: 41,
        confirmedEpoch: 4,
        snapshot: { ...demoSnapshot, daemonEpoch: 4 },
        chatByThread: {
          [seatId]: [entry1, entry2, entry3, entry4],
          [childKey]: [childEntry],
        },
        chatCursorByThread: { [seatId]: 1, [childKey]: null },
        pendingSubmitByThread: {
          [seatId]: { startedAt: "2026-12-14T00:00:04Z", seatId, sawActiveOp: false },
        },
      });
      useChatUnreadStore.getState().recordIncomingMessage({
        threadKey: seatId,
        entry: entry4,
        alreadyExistedWithText: false,
      });
      pushToast({
        tone: "info",
        title: "Claude",
        message: "Reply 2",
        replaceKey: incomingToastKey(seatId),
      });
      assert((useChatUnreadStore.getState().unreadByThread[seatId] ?? 0) === 1, "setup unread count");

      useGuildStore.getState().applyClientEvent({
        kind: "seat_rewound",
        daemonEpoch: 4,
        seatId,
        turnId: "t-2",
        conversation: true,
        files: false,
      });
      // Duplicate event (e.g. fallback call + live event) should dedupe cleanly.
      useGuildStore.getState().applyClientEvent({
        kind: "seat_rewound",
        daemonEpoch: 4,
        seatId,
        turnId: "t-2",
        conversation: true,
        files: false,
      });

      assert(
        (useGuildStore.getState().chatByThread[seatId] ?? []).map((e) => e.id).join(",") === "u-1,a-1",
        "lead thread prunes immediately on seat_rewound",
      );
      assert(!(seatId in useGuildStore.getState().pendingSubmitByThread), "pending submit clears on rewind");
      assert((useChatUnreadStore.getState().unreadByThread[seatId] ?? 0) === 0, "unread count clears on rewind");
      assert(useToastStore.getState().toasts.length === 0, "incoming toast dismisses on rewind");
      assert(
        requestedThreads.length === 2 && requestedThreads.includes(seatId) && requestedThreads.includes(childKey),
        `deduped authoritative refresh requested lead + child once, got ${requestedThreads.join(",")}`,
      );

      // User sends a fresh optimistic prompt while the authoritative page fetch is still in flight.
      const freshPrompt: ChatEntry = {
        ...humanMessage("Fresh prompt", "sending", new Date(Date.now() + 1000).toISOString()),
        id: "opt-fresh",
        clientRequestId: "crq-opt-fresh",
      };
      useGuildStore.setState((state) => ({
        chatByThread: {
          ...state.chatByThread,
          [seatId]: [...(state.chatByThread[seatId] ?? []), freshPrompt],
        },
      }));

      resolveLeadPage({
        threads: { [seatId]: [entry1, entry2] },
        cursors: { [seatId]: null },
      });
      // Child thread had all entries rewound, so SQLite omits it from `page.threads`.
      resolveChildPage({ threads: {}, cursors: {} });
      await new Promise((resolve) => setTimeout(resolve, 0));

      assert(
        (useGuildStore.getState().chatByThread[seatId] ?? []).map((e) => e.id).join(",") === "u-1,a-1,opt-fresh",
        "authoritative lead reconciliation keeps fresh post-rewind prompt",
      );
      assert(
        (useGuildStore.getState().chatByThread[childKey] ?? []).length === 0,
        "authoritative child reconciliation clears rewound child entries even when turnId differed",
      );
      passed += 1;
    }

    // 3. Demo review `rewindSeat` prunes `world.chat` on conversation rewind and keeps it on files-only rewind.
    {
      const emitted: DaemonClientEvent[] = [];
      const worldFiles = createDemoWorld("en");
      const historyFiles = createDemoHistory(worldFiles);
      const reviewFiles = createDemoReview(worldFiles, historyFiles, { emit: (e) => emitted.push(e) }, () => false);
      const pointsFiles = reviewFiles.listRewindPoints(SEAT_CLAUDE);
      assert(pointsFiles.length > 0, "demo Claude has rewind points");
      const targetFiles = pointsFiles[0]!;
      const beforeFilesCount = (worldFiles.chat[SEAT_CLAUDE] ?? []).length;
      assert(beforeFilesCount > 0, "demo Claude has seeded chat");

      const filesOnly = reviewFiles.rewindSeat({
        seatId: SEAT_CLAUDE,
        turnId: targetFiles.turnId,
        conversation: false,
        files: true,
        expectedDaemonEpoch: worldFiles.snapshot.daemonEpoch,
      });
      assert(filesOnly.outcome === "rewound", `demo files-only rewind succeeds, got ${filesOnly.outcome}`);
      assert(
        (worldFiles.chat[SEAT_CLAUDE] ?? []).length === beforeFilesCount,
        "demo files-only rewind keeps seeded chat entries",
      );

      const worldConv = createDemoWorld("en");
      const historyConv = createDemoHistory(worldConv);
      const reviewConv = createDemoReview(worldConv, historyConv, { emit: (e) => emitted.push(e) }, () => false);
      const pointsConv = reviewConv.listRewindPoints(SEAT_CLAUDE);
      const oldestPoint = pointsConv[pointsConv.length - 1]!;
      const convBefore = (worldConv.chat[SEAT_CLAUDE] ?? []).length;
      const convResult = reviewConv.rewindSeat({
        seatId: SEAT_CLAUDE,
        turnId: oldestPoint.turnId,
        conversation: true,
        files: false,
        expectedDaemonEpoch: worldConv.snapshot.daemonEpoch,
      });
      assert(convResult.outcome === "rewound", `demo conversation rewind succeeds, got ${convResult.outcome}`);
      const convAfter = (worldConv.chat[SEAT_CLAUDE] ?? []).length;
      assert(
        convAfter < convBefore,
        `demo conversation rewind prunes world.chat (${convBefore} -> ${convAfter})`,
      );
      assert(
        emitted.some((e) => e.kind === "seat_rewound" && e.seatId === SEAT_CLAUDE && e.conversation === true),
        "demo conversation rewind emits seat_rewound event",
      );
      passed += 1;
    }

    // 4. Companion disconnect + reconnect reconciles deleted turns and removes vanished threads.
    {
      const claudeEntry1: ChatEntry = { ...humanMessage("Turn 1", "delivered", "2026-12-14T00:00:01Z"), id: "rc-u1", seq: 1, turnId: "rc-t1" };
      const claudeEntry2: ChatEntry = { ...agentMessage(SEAT_CLAUDE, "Claude", "Reply 1", "2026-12-14T00:00:02Z"), id: "rc-a1", seq: 2, turnId: "rc-t1" };
      const claudeEntry3: ChatEntry = { ...humanMessage("Turn 2", "delivered", "2026-12-14T00:00:03Z"), id: "rc-u2", seq: 3, turnId: "rc-t2" };
      const claudeEntry4: ChatEntry = { ...agentMessage(SEAT_CLAUDE, "Claude", "Reply 2", "2026-12-14T00:00:04Z"), id: "rc-a2", seq: 4, turnId: "rc-t2" };
      const gptEntry1: ChatEntry = { ...humanMessage("Only turn", "delivered", "2026-12-14T00:00:01Z"), id: "rc-g1", seq: 5, turnId: "rc-gt1" };
      const gptEntry2: ChatEntry = { ...agentMessage(SEAT_GPT, "GPT", "Only reply", "2026-12-14T00:00:02Z"), id: "rc-ga1", seq: 6, turnId: "rc-gt1" };

      const serverAfterUndo: { threads: ChatThreads; cursors: Record<string, number | null> } = {
        threads: {
          [SEAT_CLAUDE]: [claudeEntry1, claudeEntry2],
          [`child:${SEAT_CLAUDE}:scout`]: [{ ...claudeEntry4, seq: 7, id: "missed-child" }],
        },
        cursors: { [SEAT_CLAUDE]: null, [`child:${SEAT_CLAUDE}:scout`]: null },
      };
      const companionClient: DaemonClient = {
        ...baseDemo,
        mode: "companion",
        subscribe: () => () => undefined,
        dispose: () => undefined,
        getChatHistoryPage: async () => serverAfterUndo,
      };
      installClient(companionClient, () => undefined);
      useGuildStore.setState({
        transportMode: "companion",
        hydration: "ready",
        confirmedEpoch: 5,
        snapshot: { ...demoSnapshot, daemonEpoch: 5 },
        chatByThread: {
          [SEAT_CLAUDE]: [claudeEntry1, claudeEntry2, claudeEntry3, claudeEntry4],
          [SEAT_GPT]: [gptEntry1, gptEntry2],
        },
        chatCursorByThread: { [SEAT_CLAUDE]: 1, [SEAT_GPT]: 1 },
      });
      useChatUnreadStore.getState().recordIncomingMessage({ threadKey: SEAT_CLAUDE, entry: claudeEntry4, alreadyExistedWithText: false });
      useChatUnreadStore.getState().recordIncomingMessage({ threadKey: SEAT_GPT, entry: gptEntry2, alreadyExistedWithText: false });
      pushToast({ tone: "info", title: "Claude", message: "Reply 2", replaceKey: incomingToastKey(SEAT_CLAUDE) });
      pushToast({ tone: "info", title: "GPT", message: "Only reply", replaceKey: incomingToastKey(SEAT_GPT) });

      // Simulate Companion transient disconnect while Desktop performs undos, then reconnect snapshot.
      useGuildStore.getState().applyClientEvent({ kind: "scope_reset", transientDisconnect: true });
      assert(
        useGuildStore.getState().hydration === "ready" &&
          useGuildStore.getState().snapshot !== null &&
          useGuildStore.getState().confirmedEpoch === null,
        "transient disconnect keeps UI mounted without flashing while fail-closing confirmedEpoch",
      );
      useGuildStore.getState().applyClientEvent({
        kind: "snapshot",
        snapshot: { ...demoSnapshot, daemonEpoch: 5 },
        reconcileActivity: true,
      });
      await waitUntil(
        () =>
          useGuildStore.getState().confirmedEpoch === 5 &&
          useGuildStore.getState().confirmedSettings !== null &&
          Object.keys(useGuildStore.getState().whiteboardsByProject).length >= demoSnapshot.projects.length &&
          !(SEAT_GPT in useGuildStore.getState().chatByThread) &&
          (useGuildStore.getState().chatByThread[SEAT_CLAUDE] ?? []).length === 2,
        "Companion reconnect secondary hydration",
      );

      assert(
        (useGuildStore.getState().chatByThread[SEAT_CLAUDE] ?? []).map((e) => e.id).join(",") === "rc-u1,rc-a1",
        "Companion reconnect removes messages undone while disconnected",
      );
      assert(
        !(SEAT_GPT in useGuildStore.getState().chatByThread) && !(SEAT_GPT in useGuildStore.getState().chatCursorByThread),
        "Companion reconnect drops threads that disappeared completely after undo",
      );
      assert(
        (useChatUnreadStore.getState().unreadByThread[SEAT_CLAUDE] ?? 0) === 0 &&
          (useChatUnreadStore.getState().unreadByThread[SEAT_GPT] ?? 0) === 0,
        "Companion reconnect clears unread counters for pruned/vanished threads",
      );
      assert(useToastStore.getState().toasts.length === 0, "Companion reconnect dismisses stale incoming toasts");
      assert(
        useChatUnreadStore.getState().totalUnread === 1 &&
          useChatUnreadStore.getState().latestIncoming?.entryId === "missed-child",
        "a new thread received while disconnected raises one unread reply and notice",
      );
      passed += 1;
    }

    // 5. `chat_resync_needed` reconciles lag without wiping cache on a transient fetch failure.
    {
      const claudeEntry1: ChatEntry = { ...humanMessage("Turn 1", "delivered", "2026-12-14T00:00:01Z"), id: "lag-u1", seq: 1, turnId: "lag-t1" };
      const claudeEntry2: ChatEntry = { ...agentMessage(SEAT_CLAUDE, "Claude", "Reply 1", "2026-12-14T00:00:02Z"), id: "lag-a1", seq: 2, turnId: "lag-t1" };
      const claudeEntry3: ChatEntry = { ...humanMessage("Turn 2", "delivered", "2026-12-14T00:00:03Z"), id: "lag-u2", seq: 3, turnId: "lag-t2" };
      let shouldFail = true;
      let fetchAttempts = 0;
      const lagClient: DaemonClient = {
        ...baseDemo,
        mode: "companion",
        subscribe: () => () => undefined,
        dispose: () => undefined,
        getChatHistoryPage: async () => {
          fetchAttempts += 1;
          if (shouldFail) throw new Error("transient network error");
          return { threads: { [SEAT_CLAUDE]: [claudeEntry1, claudeEntry2] }, cursors: { [SEAT_CLAUDE]: null } };
        },
      };
      installClient(lagClient, () => undefined);
      useGuildStore.setState({
        transportMode: "companion",
        hydration: "ready",
        confirmedEpoch: 6,
        snapshot: { ...demoSnapshot, daemonEpoch: 6 },
        chatByThread: {
          [SEAT_CLAUDE]: [claudeEntry1, claudeEntry2, claudeEntry3],
          [SEAT_GPT]: [claudeEntry1],
        },
        chatCursorByThread: { [SEAT_CLAUDE]: null, [SEAT_GPT]: null },
      });

      useGuildStore.getState().applyClientEvent({ kind: "chat_resync_needed", daemonEpoch: 6 });
      await waitUntil(() => fetchAttempts === 1, "failed resync fetch attempt");
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert(
        (useGuildStore.getState().chatByThread[SEAT_CLAUDE] ?? []).length === 3 && SEAT_GPT in useGuildStore.getState().chatByThread,
        "failed resync fetch must never wipe cached chat threads",
      );

      shouldFail = false;
      useGuildStore.getState().applyClientEvent({ kind: "chat_resync_needed", daemonEpoch: 6 });
      await waitUntil(
        () =>
          fetchAttempts === 2 &&
          (useGuildStore.getState().chatByThread[SEAT_CLAUDE] ?? []).map((e) => e.id).join(",") === "lag-u1,lag-a1",
        "successful chat_resync_needed reconciliation",
      );
      assert(
        (useGuildStore.getState().chatByThread[SEAT_CLAUDE] ?? []).map((e) => e.id).join(",") === "lag-u1,lag-a1" &&
          !(SEAT_GPT in useGuildStore.getState().chatByThread),
        "successful chat_resync_needed removes deleted turns and disappeared threads",
      );
      passed += 1;
    }

    // 6. Lag recovery joins the newest page to loaded history, including a gap longer than one page.
    {
      const seat = SEAT_CLAUDE;
      const history = Array.from({ length: 64 }, (_, i): ChatEntry => ({
        ...humanMessage("Earlier prompt", "delivered"), id: `old-${i}`, seq: i + 11,
      }));
      const reply: ChatEntry = { ...agentMessage(seat, "Claude", "Missed"), id: "missed", seq: 75 };
      let server = [...history, reply];
      const requests: Array<number | undefined> = [];
      let inFlight = 0;
      installClient({
        ...baseDemo,
        mode: "companion",
        getChatHistoryPage: async (query) => {
          inFlight += 1;
          try {
            requests.push(query?.beforeSeq);
            const entries = server.filter((entry) => entry.seq! < (query?.beforeSeq ?? Infinity)).slice(-(query?.limit ?? 32));
            return { threads: { [seat]: entries }, cursors: { [seat]: entries[0]?.seq ?? null } };
          } finally {
            inFlight -= 1;
          }
        },
      }, () => undefined);
      useChatUnreadStore.getState().reset();
      useGuildStore.setState({
        hydration: "ready", confirmedEpoch: 6, chatByThread: { [seat]: history }, chatCursorByThread: { [seat]: 11 },
      });
      const sync = async () => {
        const beforeCount = requests.length;
        useGuildStore.getState().applyClientEvent({ kind: "chat_resync_needed", daemonEpoch: 6 });
        await waitUntil(() => requests.length > beforeCount && inFlight === 0, "lag recovery chat history fetch");
        await new Promise((resolve) => setTimeout(resolve, 0));
      };
      await sync();
      const state = useGuildStore.getState();
      assert(state.chatByThread[seat]?.length === 65 && state.chatCursorByThread[seat] === 11,
        "overlap preserves the loaded prefix and original cursor");
      assert(requests.length === 1, "overlapping pages need no extra query");
      assert(useChatUnreadStore.getState().unreadByThread[seat] === 1 &&
        useChatUnreadStore.getState().latestIncoming?.entryId === reply.id, "lagged reply raises a notice");
      state.applyClientEvent({ kind: "chat_upsert", threadKey: seat, entry: reply });
      await sync();
      assert(useChatUnreadStore.getState().totalUnread === 1, "replaying the same reply cannot double count");

      // Undo the tail and send 40 new entries before reconnect. The first page no longer overlaps.
      server = [...history.slice(0, 60), ...Array.from({ length: 40 }, (_, i) => ({
        ...history[0]!, id: `replacement-${i}`, seq: 76 + i,
      }))];
      await sync();
      assert(requests.at(-1) === 84, "recovery requests the gap before the first returned sequence");
      assert(useGuildStore.getState().chatByThread[seat]?.map((e) => e.id).join() === server.map((e) => e.id).join(),
        "an offline rewind plus a long gap retains earlier history and removes the undone tail");
      assert(useChatUnreadStore.getState().totalUnread === 0, "undone reply no longer counts as unread");
      passed += 1;
    }

    // A failed turn (for example at the usage limit) settles its subagents' rows and sends them again.
    // Rows from before the loaded part must not count as new messages.
    {
      const childThread = `child:${SEAT_CLAUDE}:helper`;
      const at = "2026-12-28T00:00:00Z";
      const row = (seq: number, text: string): ChatEntry => ({
        kind: "message", author: "agent", authorLabel: "helper", id: `child-row-${seq}`, seq, text, seatId: SEAT_CLAUDE, turnId: "child-turn",
        turnStatus: "streaming", createdAt: at, updatedAt: at,
      });
      useChatUnreadStore.getState().reset();
      useGuildStore.setState({
        hydration: "ready", confirmedEpoch: 6,
        chatByThread: { [childThread]: Array.from({ length: 32 }, (_, i) => row(41 + i, `Step ${41 + i}`)) },
        chatCursorByThread: { [childThread]: 41 },
      });
      const settle = (entry: ChatEntry): void => useGuildStore.getState().applyClientEvent({
        kind: "chat_upsert", threadKey: childThread, entry: { ...entry, turnStatus: "indeterminate" } as ChatEntry,
      });
      settle(row(12, "Edit types.ts."));
      settle(row(50, "Step 50"));
      assert(useChatUnreadStore.getState().totalUnread === 0, "settled old rows raise no notice");
      settle(row(73, "Done."));
      assert(useChatUnreadStore.getState().latestIncoming?.text === "Done.", "a really new reply still raises one");
      passed += 1;
    }

    // Older pages containing only collapsed work should not strand the user in one turn.
    {
      const seat = SEAT_CLAUDE;
      const at = "2026-12-14T00:00:00Z";
      const history: ChatEntry[] = [
        { ...humanMessage("Earlier prompt", "delivered", at), id: "prompt", seq: 1 },
        ...Array.from({ length: 600 }, (_, i): ChatEntry => ({
          kind: "thinking", id: `work-${i}`, seq: i + 2, text: "working", turnId: "turn",
          seatId: seat, createdAt: at, updatedAt: at,
        })),
      ];
      let calls = 0;
      installClient({
        ...baseDemo,
        getChatHistoryPage: async ({ beforeSeq = Infinity, limit = 32 } = {}) => {
          calls += 1;
          const entries = history.filter((entry) => entry.seq! < beforeSeq).slice(-limit);
          return { threads: { [seat]: entries }, cursors: { [seat]: entries[0]?.seq === 1 ? null : entries[0]?.seq ?? null } };
        },
      }, () => undefined);
      useGuildStore.setState({
        chatByThread: { [seat]: history.slice(-1) }, chatCursorByThread: { [seat]: 601 },
        loadingOlderByThread: {},
      });
      let growth = 0;
      let lastLength = useGuildStore.getState().chatByThread[seat]?.length ?? 0;
      const unsubscribe = useGuildStore.subscribe((next) => {
        const length = next.chatByThread[seat]?.length ?? 0;
        if (length > lastLength) growth += 1;
        lastLength = length;
      });
      await useGuildStore.getState().loadOlderChatHistory(seat);
      unsubscribe();
      assert(calls === 7, `one click pages back to the prompt (${calls} calls)`);
      assert(growth === 7, `each page shows as it arrives (${growth} updates)`);
      const state = useGuildStore.getState();
      assert(state.chatByThread[seat]?.map((entry) => entry.id).join() === history.map((entry) => entry.id).join(),
        "loading through long work retains every entry in order");
      assert(state.chatCursorByThread[seat] === null && !state.loadingOlderByThread[seat], "paging stops at the oldest prompt");
      passed += 1;
    }

    // A turn longer than one click's budget still moves back on every click.
    {
      const seat = SEAT_CLAUDE;
      const at = "2026-12-14T00:00:00Z";
      const total = 5_000;
      const history: ChatEntry[] = [
        { ...humanMessage("Earlier prompt", "delivered", at), id: "prompt", seq: 1 },
        ...Array.from({ length: total }, (_, i): ChatEntry => ({
          kind: "thinking", id: `long-${i}`, seq: i + 2, text: "working", turnId: "turn",
          seatId: seat, createdAt: at, updatedAt: at,
        })),
      ];
      let calls = 0;
      installClient({
        ...baseDemo,
        getChatHistoryPage: async ({ beforeSeq = Infinity, limit = 32 } = {}) => {
          calls += 1;
          const entries = history.filter((entry) => entry.seq! < beforeSeq).slice(-limit);
          return { threads: { [seat]: entries }, cursors: { [seat]: entries[0]?.seq === 1 ? null : entries[0]?.seq ?? null } };
        },
      }, () => undefined);
      useGuildStore.setState({
        chatByThread: { [seat]: history.slice(-1) }, chatCursorByThread: { [seat]: total + 1 },
        loadingOlderByThread: {},
      });
      await useGuildStore.getState().loadOlderChatHistory(seat);
      const first = useGuildStore.getState();
      assert(calls === 40 && first.chatCursorByThread[seat] !== null && !first.loadingOlderByThread[seat], "one click stops at its page budget");
      await useGuildStore.getState().loadOlderChatHistory(seat);
      const second = useGuildStore.getState();
      assert(second.chatCursorByThread[seat] === null && second.chatByThread[seat]?.[0]?.id === "prompt", "the next click reaches the prompt");
      passed += 1;
    }
  } finally {
    useGuildStore.getState().applyClientEvent({ kind: "scope_reset", credentialChanged: true });
    baseDemo.dispose();
    useChatUnreadStore.getState().reset();
    useToastStore.setState({ toasts: previousToasts });
    useGuildStore.setState(
      { ...previousState, sessionGen: useGuildStore.getState().sessionGen },
      true,
    );
  }

  return { passed };
}
