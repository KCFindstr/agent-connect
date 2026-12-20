/** `/btw` store: early events, streaming, tool pills, stale ids, stop, dismiss, reset, and the tab that owns it. */
import type { BtwStartResult, CampusSnapshot } from "@acr/shared-types";

import { createInitialWorkbenchState } from "../features/workbench/workbenchReducer";
import type { DaemonClient } from "../services";
import { DaemonClientError } from "../services";
import type { BtwUpdatedEvent } from "./btwStore";
import { MAX_BTW_TOOL_ACTIVITIES, useBtwStore } from "./btwStore";
import { installBtwTabSync } from "./btwTabSync";
import { getClient, installClient } from "./guild/support";
import { useUiStore } from "./uiStore";

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`btwStore: ${message}`);
}

const SEAT = "seat-btw";

interface Pending {
  seatId: string;
  prompt: string;
  resolve: (result: BtwStartResult) => void;
  reject: (error: unknown) => void;
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

function event(btwId: string, phase: BtwUpdatedEvent["phase"], extra: Partial<BtwUpdatedEvent> = {}): BtwUpdatedEvent {
  return { kind: "btw_updated", daemonEpoch: 1 as BtwUpdatedEvent["daemonEpoch"], btwId, seatId: SEAT, phase, forkedFromSession: true, ...extra };
}

export async function runBtwStoreTests(): Promise<{ passed: number }> {
  let passed = 0;
  const starts: Pending[] = [];
  const cancels: string[] = [];
  let cancelReply: () => Promise<{ cancelled: boolean }> = () => Promise.resolve({ cancelled: true });
  const client = {
    subscribe: () => () => undefined,
    dispose: () => undefined,
    startBtwQuestion: (seatId: string, prompt: string) =>
      new Promise<BtwStartResult>((resolve, reject) => {
        starts.push({ seatId, prompt, resolve, reject });
      }),
    cancelBtwQuestion: (btwId: string) => {
      cancels.push(btwId);
      return cancelReply();
    },
  };
  let previous: DaemonClient | null = null;
  try {
    previous = getClient();
  } catch {
    previous = null;
  }
  installClient(client as unknown as DaemonClient, () => undefined);
  const btw = useBtwStore.getState;
  const entry = () => btw().bySeat[SEAT];
  const reset = (): void => {
    btw().resetAll();
    starts.length = 0;
    cancels.length = 0;
    cancelReply = () => Promise.resolve({ cancelled: true });
  };

  try {
    // Start: trimmed question, starting card at once; a blank question only opens the card.
    reset();
    void btw().startBtw(SEAT, "   ");
    assert(entry()?.phase === "idle" && entry()?.open === true && starts.length === 0, "a blank /btw opens an idle card without a call");
    void btw().startBtw(SEAT, "  where is the retry limit?  ");
    assert(starts.length === 1 && starts[0]!.prompt === "where is the retry limit?", "the question is trimmed and sent once");
    assert(entry()?.phase === "starting" && entry()?.question === "where is the retry limit?" && entry()?.btwId === null, "the card shows starting before the call resolves");
    passed += 1;

    // Early events: buffered until the call resolves, then replayed in order.
    btw().applyBtwEvent(event("b1", "starting"));
    btw().applyBtwEvent(event("b1", "streaming", { toolActivity: "Read src/config.ts" }));
    btw().applyBtwEvent(event("b1", "streaming", { deltaText: "Retries: " }));
    assert(entry()?.text === "" && entry()?.btwId === null, "early events wait for the id");
    starts[0]!.resolve({ btwId: "b1", seatId: SEAT, forkedFromSession: true });
    await tick();
    assert(entry()?.btwId === "b1" && entry()?.phase === "streaming", "the id lands and the buffered phase applies");
    assert(entry()?.text === "Retries: " && entry()?.toolActivities.join("|") === "Read src/config.ts", "no early delta or tool is dropped");
    assert(entry()?.forkedFromSession === true, "fork context comes from the start result");
    passed += 1;

    // Streaming deltas, then finalText reconciles the answer.
    btw().applyBtwEvent(event("b1", "streaming", { deltaText: "3" }));
    assert(entry()?.text === "Retries: 3", "deltas append");
    btw().applyBtwEvent(event("b1", "completed", { finalText: "Retries: **3** (1500ms)." }));
    assert(entry()?.phase === "completed" && entry()?.text === "Retries: **3** (1500ms).", "finalText replaces the streamed text");
    btw().applyBtwEvent(event("b1", "streaming", { deltaText: "late" }));
    assert(entry()?.phase === "completed" && !entry()!.text.includes("late"), "a settled answer ignores late events");
    passed += 1;

    // Tool activity: deduplicated and capped.
    reset();
    void btw().startBtw(SEAT, "tools");
    starts[0]!.resolve({ btwId: "b2", seatId: SEAT, forkedFromSession: false });
    await tick();
    btw().applyBtwEvent(event("b2", "streaming", { toolActivity: "Read a.ts", forkedFromSession: false }));
    btw().applyBtwEvent(event("b2", "streaming", { toolActivity: "Read a.ts", forkedFromSession: false }));
    for (let index = 0; index < MAX_BTW_TOOL_ACTIVITIES + 3; index += 1) {
      btw().applyBtwEvent(event("b2", "streaming", { toolActivity: `Grep ${index}`, forkedFromSession: false }));
    }
    const tools = entry()!.toolActivities;
    assert(tools.length === MAX_BTW_TOOL_ACTIVITIES && new Set(tools).size === tools.length, "tool pills are unique and capped");
    assert(tools[tools.length - 1] === `Grep ${MAX_BTW_TOOL_ACTIVITIES + 2}` && !tools.includes("Read a.ts"), "the oldest pills drop off first");
    assert(entry()?.forkedFromSession === false, "a fresh read-only session is reported as such");
    passed += 1;

    // Stale ids: another btwId, or a superseded call, never touches the current card.
    reset();
    void btw().startBtw(SEAT, "first");
    void btw().startBtw(SEAT, "second");
    btw().applyBtwEvent(event("old", "streaming", { deltaText: "from the first" }));
    btw().applyBtwEvent(event("new", "streaming", { deltaText: "from the second" }));
    starts[0]!.resolve({ btwId: "old", seatId: SEAT, forkedFromSession: true });
    await tick();
    assert(cancels.includes("old") && entry()?.question === "second" && entry()?.btwId === null, "a superseded call is cancelled and not adopted");
    starts[1]!.resolve({ btwId: "new", seatId: SEAT, forkedFromSession: true });
    await tick();
    assert(entry()?.btwId === "new" && entry()?.text === "from the second", "only the current id's early events replay");
    btw().applyBtwEvent(event("old", "streaming", { deltaText: "!!" }));
    btw().applyBtwEvent(event("other", "completed", { finalText: "nope" }));
    assert(entry()?.text === "from the second" && entry()?.phase === "streaming", "events for other ids are ignored");
    passed += 1;

    // Stop: cancels the fork and marks the card; failures stay readable.
    cancels.length = 0;
    await btw().cancelBtw(SEAT);
    assert(cancels.join() === "new" && entry()?.phase === "cancelled", "Stop cancels the running side question");
    btw().applyBtwEvent(event("new", "streaming", { deltaText: "more" }));
    assert(entry()?.phase === "cancelled" && entry()?.text === "from the second", "a stopped answer stays stopped");
    reset();
    void btw().startBtw(SEAT, "stop early");
    await btw().cancelBtw(SEAT);
    assert(entry()?.phase === "cancelled" && cancels.length === 0, "Stop before the id is known marks the card at once");
    starts[0]!.resolve({ btwId: "b3", seatId: SEAT, forkedFromSession: true });
    await tick();
    assert(cancels.join() === "b3" && entry()?.phase === "cancelled", "the fork is stopped once its id arrives");
    reset();
    void btw().startBtw(SEAT, "rejected");
    starts[0]!.reject(new DaemonClientError("INVALID_INPUT", "Side questions are off for this seat"));
    await tick();
    assert(entry()?.phase === "failed" && entry()?.error === "Side questions are off for this seat", "a rejected start fails with a readable error");
    passed += 1;

    // Dismiss: stops an active fork, removes the card, and never brings it back.
    reset();
    void btw().startBtw(SEAT, "dismiss me");
    starts[0]!.resolve({ btwId: "b4", seatId: SEAT, forkedFromSession: true });
    await tick();
    btw().dismissBtw(SEAT);
    assert(entry() === undefined && cancels.join() === "b4", "dismiss cancels the active fork and removes the card");
    btw().applyBtwEvent(event("b4", "completed", { finalText: "ghost" }));
    assert(entry() === undefined, "late events do not resurrect a dismissed card");
    cancels.length = 0;
    void btw().startBtw(SEAT, "dismiss while starting");
    btw().applyBtwEvent(event("b5", "starting"));
    btw().dismissBtw(SEAT);
    starts[1]!.resolve({ btwId: "b5", seatId: SEAT, forkedFromSession: true });
    await tick();
    btw().applyBtwEvent(event("b5", "streaming", { deltaText: "ghost" }));
    assert(entry() === undefined && cancels.join() === "b5", "a card dismissed mid-start stays gone and its fork is stopped");
    passed += 1;

    // Reset: every card and buffer goes.
    reset();
    void btw().startBtw(SEAT, "reset");
    btw().applyBtwEvent(event("b6", "streaming", { deltaText: "buffered" }));
    btw().resetAll();
    assert(Object.keys(btw().bySeat).length === 0, "resetAll clears every card");
    starts[0]!.resolve({ btwId: "b6", seatId: SEAT, forkedFromSession: true });
    await tick();
    assert(entry() === undefined && cancels.join() === "b6", "a call that outlives the reset is stopped, not shown");
    passed += 1;

    // Early buffer saturation: >512 early deltas AND >512 non-coalescable tool frames never drop a terminal event.
    reset();
    void btw().startBtw(SEAT, "many deltas");
    for (let i = 0; i < 600; i += 1) {
      btw().applyBtwEvent(event("b7", "streaming", { deltaText: "x" }));
    }
    btw().applyBtwEvent(event("b7", "completed", { finalText: "done-deltas" }));
    starts[0]!.resolve({ btwId: "b7", seatId: SEAT, forkedFromSession: true });
    await tick();
    assert(entry()?.phase === "completed" && entry()?.text === "done-deltas", "terminal event preserved past 512 early deltas");

    reset();
    void btw().startBtw(SEAT, "many tools");
    for (let i = 0; i < 550; i += 1) {
      btw().applyBtwEvent(event("b8", "streaming", { toolActivity: `Read file-${i}.ts` }));
    }
    btw().applyBtwEvent(event("b8", "failed", { error: "tool boom" }));
    starts[0]!.resolve({ btwId: "b8", seatId: SEAT, forkedFromSession: true });
    await tick();
    assert(entry()?.phase === "failed" && entry()?.error === "tool boom", "terminal failed event preserved even when 550 tool frames fill the buffer");
    passed += 1;

    // Transient disconnect settles active cards (keeping partial text), and `{ cancelled: false }` from Stop settles a stranded card.
    reset();
    void btw().startBtw(SEAT, "stream interrupted");
    starts[0]!.resolve({ btwId: "b9", seatId: SEAT, forkedFromSession: true });
    await tick();
    btw().applyBtwEvent(event("b9", "streaming", { deltaText: "partial answer" }));
    btw().interruptActive();
    assert(
      entry()?.phase === "failed" && entry()?.text === "partial answer" && Boolean(entry()?.error),
      "interruptActive settles streaming cards to failed while retaining partial text",
    );
    btw().applyBtwEvent(event("b9", "streaming", { deltaText: " ignored" }));
    assert(entry()?.text === "partial answer", "interrupted card ignores subsequent late deltas");

    reset();
    void btw().startBtw(SEAT, "stop already finished");
    starts[0]!.resolve({ btwId: "b10", seatId: SEAT, forkedFromSession: true });
    await tick();
    btw().applyBtwEvent(event("b10", "streaming", { deltaText: "still open" }));
    cancelReply = () => Promise.resolve({ cancelled: false });
    await btw().cancelBtw(SEAT);
    assert(entry()?.phase === "cancelled", "Stop returning { cancelled: false } settles a stranded streaming card");
    passed += 1;

    // Draft persistence across tab switches: stored in session memory, cleared on submit, dismiss, or resetAll.
    reset();
    btw().openBtw(SEAT);
    btw().setDraft(SEAT, "follow-up question");
    assert(btw().draftBySeat[SEAT] === "follow-up question", "unsent draft is preserved in btwStore");
    void btw().startBtw(SEAT, "follow-up question");
    assert(btw().draftBySeat[SEAT] === undefined, "submitting a side question clears the seat draft");
    starts[0]!.resolve({ btwId: "b11", seatId: SEAT, forkedFromSession: true });
    await tick();
    btw().setDraft(SEAT, "unsent before dismiss");
    btw().dismissBtw(SEAT);
    assert(btw().draftBySeat[SEAT] === undefined, "dismissBtw clears the seat draft");
    btw().setDraft(SEAT, "unsent before reset");
    btw().resetAll();
    assert(btw().draftBySeat[SEAT] === undefined, "resetAll clears all drafts");
    passed += 1;

    // The desktop `/btw` tab owns the side question: a tab dropped for any reason (here the seat retires) cancels it.
    reset();
    installBtwTabSync();
    const uiBefore = useUiStore.getState();
    try {
      useUiStore.setState({ workbench: createInitialWorkbenchState() });
      useUiStore.getState().openWorkbenchTab({ kind: "btw", seatId: SEAT, title: "Grok" }, { preview: false });
      useUiStore.getState().openWorkbenchTab({ kind: "btw", seatId: "seat-other", title: "Claude" }, { preview: false });
      void btw().startBtw(SEAT, "tab owned");
      starts[0]!.resolve({ btwId: "b11", seatId: SEAT, forkedFromSession: false });
      await tick();
      btw().applyBtwEvent(event("b11", "streaming", { deltaText: "half" }));
      useUiStore.getState().moveWorkbenchTab(useUiStore.getState().workbench.groups[0]!.id, `btw:${SEAT}`, useUiStore.getState().workbench.groups[0]!.id, 0);
      assert(entry()?.phase === "streaming" && cancels.length === 0, "moving the tab keeps the side question running");
      useUiStore.getState().pruneWorkbenchForSnapshot({ seats: [{ seatId: "seat-other", lifecycleState: "active" }], projects: [] } as unknown as CampusSnapshot);
      assert(cancels.join() === "b11" && entry() === undefined, "a retired seat's /btw tab closes and cancels its side question");
      btw().applyBtwEvent(event("b11", "completed", { finalText: "late" }));
      assert(entry() === undefined, "late events never bring a closed side question back");
    } finally {
      useUiStore.setState({ workbench: uiBefore.workbench });
    }
    passed += 1;
  } finally {
    btw().resetAll();
    if (previous) installClient(previous, () => undefined);
  }
  return { passed };
}
