/** `/btw` store: early events, streaming, chat entries, stale ids, follow-ups, stop, restart, dismiss, reset, and the tab that owns it. */
import type { BtwStartRequest, BtwStartResult, CampusSnapshot, ChatWireEntry } from "@acr/shared-types";

import { readDraft, writeDraft } from "../features/inspector/composer/drafts";
import { createInitialWorkbenchState } from "../features/workbench/workbenchReducer";
import type { DaemonClient } from "../services";
import { DaemonClientError } from "../services";
import type { BtwUpdatedEvent } from "./btwStore";
import { btwDraftKey, useBtwStore } from "./btwStore";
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
  btwId?: string;
  mentions: number;
  artifacts: number;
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
  const cancelTurns: (number | undefined)[] = [];
  const closes: string[] = [];
  const reads: string[] = [];
  let readReply: () => Promise<BtwUpdatedEvent> = () => Promise.reject(new DaemonClientError("NOT_FOUND", "Side chat has ended", true));
  let cancelReply: () => Promise<{ cancelled: boolean }> = () => Promise.resolve({ cancelled: true });
  const client = {
    subscribe: () => () => undefined,
    dispose: () => undefined,
    startBtwQuestion: (seatId: string, request: BtwStartRequest) =>
      new Promise<BtwStartResult>((resolve, reject) => {
        starts.push({ seatId, prompt: request.prompt, btwId: request.btwId, mentions: request.mentions?.length ?? 0, artifacts: request.artifactMentions?.length ?? 0, resolve, reject });
      }),
    cancelBtwQuestion: (btwId: string, turn?: number) => {
      cancels.push(btwId);
      cancelTurns.push(turn);
      return cancelReply();
    },
    readBtw: (btwId: string) => {
      reads.push(btwId);
      return readReply();
    },
    closeBtw: (btwId: string) => {
      closes.push(btwId);
      return Promise.resolve();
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
  const messages = (author: "human" | "agent" | "system"): string[] =>
    (entry()?.entries ?? []).flatMap((item) => (item.kind === "message" && item.author === author ? [item.text] : []));
  const question = (): string => messages("human").join();
  const text = (): string => messages("agent").join("|");
  const error = (): string | null => messages("system")[0] ?? null;
  const kinds = (): string => (entry()?.entries ?? []).map((item) => (item.kind === "tool_call" ? `${item.toolName}:${item.status}` : item.kind === "message" ? item.author : item.kind)).join("|");
  const reset = (): void => {
    btw().resetAll();
    starts.length = 0;
    reads.length = 0;
    cancels.length = 0;
    cancelTurns.length = 0;
    closes.length = 0;
    cancelReply = () => Promise.resolve({ cancelled: true });
  };

  try {
    // Start: trimmed question, starting card at once; a blank question only opens the card.
    reset();
    void btw().startBtw(SEAT, "   ");
    assert(entry()?.phase === "idle" && entry()?.open === true && starts.length === 0, "a blank /btw opens an idle card without a call");
    void btw().startBtw(SEAT, "  where is the retry limit?  ");
    assert(starts.length === 1 && starts[0]!.prompt === "where is the retry limit?", "the question is trimmed and sent once");
    assert(entry()?.phase === "starting" && question() === "where is the retry limit?" && entry()?.btwId === null, "the card shows starting before the call resolves");
    passed += 1;

    // Early events: buffered until the call resolves, then replayed in order.
    btw().applyBtwEvent(event("b1", "starting"));
    btw().applyBtwEvent(event("b1", "streaming", { toolActivity: "Read src/config.ts" }));
    btw().applyBtwEvent(event("b1", "streaming", { deltaText: "Retries: " }));
    assert(text() === "" && entry()?.btwId === null, "early events wait for the id");
    starts[0]!.resolve({ btwId: "b1", seatId: SEAT, forkedFromSession: true });
    await tick();
    assert(entry()?.btwId === "b1" && entry()?.phase === "streaming", "the id lands and the buffered phase applies");
    assert(kinds() === "human|Read src/config.ts:succeeded|agent" && text() === "Retries: ", "no early delta or tool is dropped, and they keep their order");
    assert(entry()?.forkedFromSession === true, "fork context comes from the start result");
    passed += 1;

    // Streaming deltas, then finalText reconciles the answer.
    btw().applyBtwEvent(event("b1", "streaming", { deltaText: "3" }));
    assert(text() === "Retries: 3", "deltas append");
    btw().applyBtwEvent(event("b1", "completed", { finalText: "Retries: **3** (1500ms)." }));
    assert(entry()?.phase === "completed" && text() === "Retries: **3** (1500ms).", "finalText replaces the streamed text");
    btw().applyBtwEvent(event("b1", "streaming", { deltaText: "late" }));
    assert(entry()?.phase === "completed" && !text().includes("late"), "a settled answer ignores late events");
    passed += 1;

    // An older daemon's tool names become tool calls in the order they ran, and the last one runs until something follows.
    reset();
    void btw().startBtw(SEAT, "tools");
    starts[0]!.resolve({ btwId: "b2", seatId: SEAT, forkedFromSession: false });
    await tick();
    for (const toolActivity of ["Read a.ts", "Read a.ts", "Grep retry"]) {
      btw().applyBtwEvent(event("b2", "streaming", { toolActivity, forkedFromSession: false }));
    }
    assert(kinds() === "human|Read a.ts:succeeded|Grep retry:running", "tool calls line up without repeats");
    btw().applyBtwEvent(event("b2", "streaming", { deltaText: "Found it.", forkedFromSession: false }));
    btw().applyBtwEvent(event("b2", "streaming", { toolActivity: "Read b.ts", forkedFromSession: false }));
    btw().applyBtwEvent(event("b2", "streaming", { deltaText: "Done.", forkedFromSession: false }));
    btw().applyBtwEvent(event("b2", "completed", { finalText: "Found it.Done.", forkedFromSession: false }));
    assert(kinds() === "human|Read a.ts:succeeded|Grep retry:succeeded|agent|Read b.ts:succeeded|agent" && text() === "Found it.|Done.", "replies stay where they were said");
    assert(entry()!.entries.every((item) => item.turnStatus === "completed"), "the settled answer is a settled turn");
    assert(entry()?.forkedFromSession === false, "a fresh read-only session is reported as such");
    passed += 1;

    // Ready-made entries: updated in place by id, and they replace what plain text already laid out.
    const wire = (id: string, patch: Partial<ChatWireEntry> & Pick<ChatWireEntry, "kind">): ChatWireEntry =>
      ({ id, seq: 0, seatId: SEAT, projectId: "pod", threadKey: SEAT, turnId: "b2b", createdAt: "2026-12-27T00:00:00Z", updatedAt: "2026-12-27T00:00:00Z", turnStatus: "streaming", truncated: false, ...patch }) as ChatWireEntry;
    const call = (succeeded: boolean | null): ChatWireEntry => wire("t1", { kind: "tool_call", toolName: "Read", input: "{}", output: null, succeeded } as Partial<ChatWireEntry> & { kind: "tool_call" });
    reset();
    void btw().startBtw(SEAT, "ready made");
    btw().applyBtwEvent(event("b2b", "streaming", { deltaText: "plain" }));
    btw().applyBtwEvent(event("b2b", "streaming", { entries: [wire("q", { kind: "user", text: "ready made", clientRequestId: null }), call(null)] }));
    btw().applyBtwEvent(event("b2b", "streaming", { entries: [call(true), wire("a1", { kind: "assistant", text: "Three", authorLabel: "Grok" })] }));
    starts[0]!.resolve({ btwId: "b2b", seatId: SEAT, forkedFromSession: true });
    await tick();
    assert(kinds() === "human|Read:succeeded|agent" && text() === "Three", "ready-made entries land once, in order, beside the one question");
    btw().applyBtwEvent(event("b2b", "streaming", { deltaText: " ignored", toolActivity: "Ignored" }));
    btw().applyBtwEvent(event("b2b", "completed", { finalText: "ignored", entries: [wire("a1", { kind: "assistant", text: "Three times.", authorLabel: "Grok", turnStatus: "completed" })] }));
    assert(kinds() === "human|Read:succeeded|agent" && text() === "Three times." && entry()?.phase === "completed", "plain text never doubles a ready-made answer");
    passed += 1;

    // Stale ids: another btwId, or a superseded call, never touches the current card.
    reset();
    void btw().startBtw(SEAT, "first");
    void btw().startBtw(SEAT, "second");
    btw().applyBtwEvent(event("old", "streaming", { deltaText: "from the first" }));
    btw().applyBtwEvent(event("new", "streaming", { deltaText: "from the second" }));
    starts[0]!.resolve({ btwId: "old", seatId: SEAT, forkedFromSession: true });
    await tick();
    assert(cancels.includes("old") && question() === "second" && entry()?.btwId === null, "a superseded call is cancelled and not adopted");
    starts[1]!.resolve({ btwId: "new", seatId: SEAT, forkedFromSession: true });
    await tick();
    assert(entry()?.btwId === "new" && text() === "from the second", "only the current id's early events replay");
    btw().applyBtwEvent(event("old", "streaming", { deltaText: "!!" }));
    btw().applyBtwEvent(event("other", "completed", { finalText: "nope" }));
    assert(text() === "from the second" && entry()?.phase === "streaming", "events for other ids are ignored");
    passed += 1;

    // Stop: cancels the fork and marks the card; failures stay readable.
    cancels.length = 0;
    await btw().cancelBtw(SEAT);
    assert(cancels.join() === "new" && entry()?.phase === "cancelled", "Stop cancels the running side question");
    btw().applyBtwEvent(event("new", "streaming", { deltaText: "more" }));
    assert(entry()?.phase === "cancelled" && text() === "from the second", "a stopped answer stays stopped");
    assert(entry()!.entries.every((item) => item.turnStatus === "interrupted"), "a stopped answer is an interrupted turn");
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
    assert(entry()?.phase === "failed" && error() === "Side questions are off for this seat", "a rejected start fails with a readable error");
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
    assert(entry()?.phase === "completed" && text() === "done-deltas", "terminal event preserved past 512 early deltas");

    reset();
    void btw().startBtw(SEAT, "many tools");
    for (let i = 0; i < 550; i += 1) {
      btw().applyBtwEvent(event("b8", "streaming", { toolActivity: `Read file-${i}.ts` }));
    }
    btw().applyBtwEvent(event("b8", "failed", { error: "tool boom" }));
    starts[0]!.resolve({ btwId: "b8", seatId: SEAT, forkedFromSession: true });
    await tick();
    assert(entry()?.phase === "failed" && error() === "tool boom", "terminal failed event preserved even when 550 tool frames fill the buffer");
    passed += 1;

    // A dropped connection keeps the answer running: what was missed is read once connected again, and nothing shows twice.
    reset();
    void btw().startBtw(SEAT, "stream interrupted");
    starts[0]!.resolve({ btwId: "b9", seatId: SEAT, forkedFromSession: true });
    await tick();
    btw().applyBtwEvent(event("b9", "streaming", { deltaText: "partial answer" }));
    btw().interruptActive();
    assert(entry()?.phase === "streaming" && text() === "partial answer" && error() === null, "a dropped connection alone does not fail the answer");
    readReply = () => Promise.reject(new DaemonClientError("SERVICE_UNAVAILABLE", "offline"));
    await btw().resumeActive();
    assert(reads.join() === "b9" && entry()?.phase === "failed" && text() === "partial answer" && Boolean(error()), "an answer whose rest cannot be read fails and keeps its text");
    btw().applyBtwEvent(event("b9", "streaming", { deltaText: " ignored" }));
    assert(text() === "partial answer", "a failed answer ignores later deltas");

    const said = (id: string, seq: number, reply: string, turnStatus: "streaming" | "completed" = "streaming"): ChatWireEntry => ({ ...wire(id, { kind: "assistant", text: reply, authorLabel: "Grok" }), seq, turnStatus });
    const beginAnswer = async (btwId: string): Promise<void> => {
      reset();
      void btw().startBtw(SEAT, "long answer");
      starts[0]!.resolve({ btwId, seatId: SEAT, forkedFromSession: true, turn: 1 });
      await tick();
      btw().applyBtwEvent(event(btwId, "streaming", { turn: 1, entries: [said("r-1", 1, "one")] }));
      btw().interruptActive();
    };
    await beginAnswer("r1");
    btw().applyBtwEvent(event("r1", "streaming", { turn: 1, entries: [said("r-3", 3, "three")] }));
    readReply = () => Promise.resolve(event("r1", "streaming", { turn: 1, entries: [said("r-1", 1, "one, done"), said("r-2", 2, "two"), said("r-3", 3, "three")] }));
    await btw().resumeActive();
    assert(entry()?.phase === "streaming" && !entry()?.interrupted && text() === "one, done|two|three", "missed entries take their place in order");
    btw().applyBtwEvent(event("r1", "completed", { turn: 1, entries: [said("r-3", 3, "three, done", "completed")] }));
    assert(entry()?.phase === "completed" && text() === "one, done|two|three, done", "the answer goes on to its end");

    await beginAnswer("r2");
    readReply = () => Promise.resolve(event("r2", "completed", { turn: 1, entries: [said("r-1", 1, "one", "completed"), said("r-2", 2, "two", "completed")] }));
    await btw().resumeActive();
    assert(entry()?.phase === "completed" && text() === "one|two" && error() === null, "an answer that finished meanwhile shows whole");

    await beginAnswer("r3");
    let finishRead: (event: BtwUpdatedEvent) => void = () => undefined;
    readReply = () => new Promise((resolve) => (finishRead = resolve));
    const resumed = btw().resumeActive();
    btw().applyBtwEvent(event("r3", "completed", { turn: 1, entries: [said("r-3", 3, "three", "completed")] }));
    finishRead(event("r3", "streaming", { turn: 1, entries: [said("r-1", 1, "one"), said("r-2", 2, "two")] }));
    await resumed;
    assert(entry()?.phase === "completed" && text() === "one|two|three" && entry()!.entries.every((item) => item.turnStatus === "completed"), "an end that arrives before the reply stays, and the gap is filled");

    await beginAnswer("r4");
    readReply = () => Promise.reject(new DaemonClientError("NOT_FOUND", "Side chat has ended", true));
    await btw().resumeActive();
    assert(entry()?.phase === "ended" && text() === "one" && Boolean(error()), "a side chat that ended meanwhile says so and keeps what was read");
    void btw().askFollowUp(SEAT, "again");
    assert(starts[1]!.btwId === undefined, "the next question takes a new fork");

    // The connection drops while the question is on its way: its first events are read once the call resolves.
    reset();
    void btw().startBtw(SEAT, "dropped at the start");
    btw().interruptActive();
    await btw().resumeActive();
    assert(reads.length === 0 && entry()?.phase === "starting", "a question on its way has nothing to read yet");
    readReply = () => Promise.resolve(event("r5", "streaming", { turn: 1, entries: [said("r-1", 1, "one")] }));
    starts[0]!.resolve({ btwId: "r5", seatId: SEAT, forkedFromSession: true, turn: 1 });
    await tick();
    assert(reads.join() === "r5" && entry()?.phase === "streaming" && text() === "one", "the first events are not lost");

    // Without a drop (events were skipped), a failed read leaves the running answer alone.
    readReply = () => Promise.reject(new DaemonClientError("SERVICE_UNAVAILABLE", "busy"));
    await btw().resumeActive();
    assert(entry()?.phase === "streaming" && error() === null, "a failed read does not end an answer that still streams");
    passed += 1;

    // `{ cancelled: false }` from Stop settles a card whose end was missed.

    reset();
    void btw().startBtw(SEAT, "stop already finished");
    starts[0]!.resolve({ btwId: "b10", seatId: SEAT, forkedFromSession: true });
    await tick();
    btw().applyBtwEvent(event("b10", "streaming", { deltaText: "still open" }));
    cancelReply = () => Promise.resolve({ cancelled: false });
    await btw().cancelBtw(SEAT);
    assert(entry()?.phase === "cancelled", "Stop returning { cancelled: false } settles a stranded streaming card");
    passed += 1;

    // A follow-up asks the same fork again: earlier answers stay, and late events of the first question change nothing.
    reset();
    const answerOf = (id: string, turn: number, said: string): Partial<BtwUpdatedEvent> => ({ turn, entries: [wire(id, { kind: "assistant", text: said, authorLabel: "Grok" })] });
    void btw().startBtw(SEAT, "first question");
    starts[0]!.resolve({ btwId: "c1", seatId: SEAT, forkedFromSession: true, turn: 1 });
    await tick();
    const chat = entry()!.chatSeq;
    btw().applyBtwEvent(event("c1", "completed", answerOf("c1-1", 1, "First answer.")));
    void btw().askFollowUp(SEAT, " second question ", { extras: { mentions: [{ path: "a.ts" }], artifactMentions: [{ artifactId: "art-1" }] } });
    assert(starts[1]!.btwId === "c1" && starts[1]!.prompt === "second question" && starts[1]!.mentions === 1, "a follow-up names the same side chat and carries its files");
    assert(entry()?.phase === "starting" && entry()?.turn === 2 && entry()?.chatSeq === chat && question() === "first question,second question", "both questions show in one side chat");
    void btw().askFollowUp(SEAT, "too early");
    assert(starts.length === 2, "one question at a time");
    btw().applyBtwEvent(event("c1", "completed", answerOf("c1-1", 1, "Rewritten.")));
    assert(entry()?.phase === "starting" && text() === "First answer.", "an event of the first question cannot end the second");
    btw().applyBtwEvent(event("c1", "streaming", answerOf("c1-2", 2, "Second")));
    starts[1]!.resolve({ btwId: "c1", seatId: SEAT, forkedFromSession: true, turn: 2 });
    await tick();
    btw().applyBtwEvent(event("c1", "failed", { turn: 2, error: "second boom" }));
    assert(text() === "First answer.|Second" && error() === "second boom", "the second answer lands under the second question");
    assert(entry()!.entries[0]?.turnStatus === "completed" && entry()!.entries[2]?.turnStatus === "failed", "a failed follow-up leaves the first question settled");
    passed += 1;

    // Retry puts the newest question in its own place again; a stopped answer keeps the fork.
    const failedQuestion = entry()!.entries[2]!;
    if (failedQuestion.kind !== "message") throw new Error("btwStore: the third entry is the second question");
    void btw().retryBtw(SEAT, failedQuestion);
    assert(starts[2]!.btwId === "c1" && question() === "first question,second question" && error() === null, "Retry replaces the failed question instead of repeating it");
    assert(starts[2]!.mentions === 1 && starts[2]!.artifacts === 1, "Retry sends the files and artifacts of the question again");
    starts[2]!.resolve({ btwId: "c1", seatId: SEAT, forkedFromSession: true, turn: 3 });
    await tick();
    await btw().cancelBtw(SEAT);
    assert(cancels.join() === "c1" && closes.length === 0 && entry()?.btwId === "c1", "Stop keeps the side chat open");
    passed += 1;

    // An ended side chat: the next question takes a new fork and a note marks the place.
    btw().applyBtwEvent(event("c1", "ended"));
    assert(entry()?.phase === "ended", "the daemon can end a side chat");
    void btw().askFollowUp(SEAT, "after the end");
    assert(starts[3]!.btwId === undefined && kinds().endsWith("|human|system|human") && entry()?.turn === 1, "a question after the end forks anew under a note");
    starts[3]!.resolve({ btwId: "c2", seatId: SEAT, forkedFromSession: true, turn: 1 });
    await tick();
    btw().applyBtwEvent(event("c2", "completed", answerOf("c2-1", 1, "Fresh.")));
    void btw().askFollowUp(SEAT, "ended unseen");
    starts[4]!.reject(new DaemonClientError("NOT_FOUND", "This side chat has ended"));
    await tick();
    assert(starts[4]!.btwId === "c2" && starts[5]!.btwId === undefined && starts[5]!.prompt === "ended unseen", "a side chat that ended unseen is asked again in a new fork");
    assert(kinds().endsWith("|agent|system|human") && entry()?.phase === "starting", "the question shows once, under the note");
    passed += 1;

    // An answer whose rest could not be read keeps its fork, and is stopped before the next question.
    starts[5]!.resolve({ btwId: "c3", seatId: SEAT, forkedFromSession: true, turn: 1 });
    await tick();
    btw().interruptActive();
    readReply = () => Promise.reject(new DaemonClientError("SERVICE_UNAVAILABLE", "offline"));
    await btw().resumeActive();
    cancels.length = 0;
    void btw().askFollowUp(SEAT, "after the drop");
    await tick();
    assert(cancels.join() === "c3" && starts[6]!.btwId === "c3", "the interrupted answer is stopped, then the same fork is asked on");
    passed += 1;

    // Stop while a follow-up is on its way: the daemon hears it once it has the question, and only for that question.
    starts[6]!.resolve({ btwId: "c3", seatId: SEAT, forkedFromSession: true, turn: 2 });
    await tick();
    btw().applyBtwEvent(event("c3", "completed", answerOf("c3-2", 2, "Back.")));
    void btw().askFollowUp(SEAT, "stopped on its way");
    cancels.length = 0;
    cancelTurns.length = 0;
    await btw().cancelBtw(SEAT);
    assert(entry()?.phase === "cancelled" && cancels.length === 0, "Stop shows at once and waits for the daemon to have the question");
    void btw().askFollowUp(SEAT, "asked right after");
    await tick();
    assert(starts.length === 8 && entry()?.phase === "starting", "the next question waits for the stop");
    starts[7]!.resolve({ btwId: "c3", seatId: SEAT, forkedFromSession: true, turn: 3 });
    await tick();
    assert(cancels.join() === "c3" && cancelTurns.join() === "3", "the stop names the question it is for");
    assert(starts[8]?.prompt === "asked right after" && starts[8].btwId === "c3", "then the next question goes to the same fork");
    starts[8]!.resolve({ btwId: "c3", seatId: SEAT, forkedFromSession: true, turn: 4 });
    await tick();
    await btw().cancelBtw(SEAT);
    assert(cancelTurns.join() === "3,4", "a stop of a running answer names its question too");
    passed += 1;

    // A question stopped while it waited is never sent, and a refused one is not counted.
    void btw().askFollowUp(SEAT, "refused");
    starts[9]!.reject(new DaemonClientError("INVALID_INPUT", "The file is gone"));
    await tick();
    assert(entry()?.phase === "failed" && entry()?.turn === 4, "a refused question leaves the count as it was");
    void btw().askFollowUp(SEAT, "one");
    await btw().cancelBtw(SEAT);
    void btw().askFollowUp(SEAT, "two");
    await btw().cancelBtw(SEAT);
    starts[10]!.resolve({ btwId: "c3", seatId: SEAT, forkedFromSession: true, turn: 5 });
    await tick();
    assert(starts.length === 11 && entry()?.phase === "cancelled" && cancelTurns.at(-1) === 5, "a question stopped before it was sent stays unsent");
    passed += 1;

    // The first question stopped before its id is known: the next one still goes to its fork.
    reset();
    void btw().startBtw(SEAT, "first, stopped");
    await btw().cancelBtw(SEAT);
    void btw().askFollowUp(SEAT, "go on");
    starts[0]!.resolve({ btwId: "c3", seatId: SEAT, forkedFromSession: true, turn: 1 });
    await tick();
    assert(cancelTurns.join() === "1" && starts[1]?.btwId === "c3" && closes.length === 0, "the fork is kept for the next question");
    starts[1]!.resolve({ btwId: "c3", seatId: SEAT, forkedFromSession: true, turn: 2 });
    await tick();
    passed += 1;

    // Start over and dismiss end the fork; an unsent draft goes with the side chat.
    btw().restartBtw(SEAT);
    await tick();
    assert(closes.join() === "c3" && entry()?.phase === "idle" && kinds() === "", "Start over ends the fork and clears the side chat");
    writeDraft(btwDraftKey(SEAT), { text: "unsent" });
    btw().hideBtw(SEAT);
    assert(entry()?.open === false, "a phone can put the side chat away");
    btw().openBtw(SEAT);
    assert(entry()?.open === true && readDraft(btwDraftKey(SEAT)).text === "unsent", "opening it again keeps the draft");
    btw().dismissBtw(SEAT);
    assert(entry() === undefined && readDraft(btwDraftKey(SEAT)).text === "", "dismiss clears the draft");
    passed += 1;

    // Closing asks first when there are questions, because a closed side chat cannot be opened again.
    reset();
    let closed = 0;
    const close = (): void => void (closed += 1);
    btw().openBtw(SEAT);
    btw().confirmClose([SEAT], close);
    assert(closed === 1 && btw().closing === null, "an empty side chat closes at once");
    void btw().startBtw(SEAT, "keep me?");
    btw().confirmClose(["seat-other", SEAT], close);
    assert(closed === 1 && btw().closing !== null, "one with a question asks");
    btw().answerClose(false);
    assert(closed === 1 && btw().closing === null, "Cancel keeps it");
    btw().confirmClose([SEAT], close);
    btw().answerClose(true);
    assert(closed === 2 && btw().closing === null, "agreeing closes it");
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
