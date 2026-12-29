/** `/btw` store: several side chats per seat, the daemon's list, streaming, retries, stops, reconnects, closing, mentions and tabs. */
import type { BtwChat, BtwStartRequest, BtwStartResult, BtwSummary, ChatWireEntry } from "@acr/shared-types";

import { addDraftBtwMention, btwDraftKey, draftKey, readDraft, writeDraft } from "../features/inspector/composer/drafts";
import { createInitialWorkbenchState } from "../features/workbench/workbenchReducer";
import type { ChatMessageEntry, DaemonClient } from "../services";
import { DaemonClientError } from "../services";
import { translateCurrent } from "../i18n";
import { useToastStore } from "../ui/primitives/toastStore";
import type { BtwUpdatedEvent } from "./btwStore";
import { openBtwMentions, seatBtws, useBtwStore } from "./btwStore";
import { installBtwTabSync, openBtw } from "./btwTabSync";
import { getClient, installClient } from "./guild/support";
import { usePocketStore } from "./pocketChatStore";
import { useUiStore } from "./uiStore";

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`btwStore: ${message}`);
}

const SEAT = "seat-btw";
const AT = "2026-12-27T00:00:00.000Z";

interface Pending extends BtwStartRequest {
  resolve: (result: BtwStartResult) => void;
  reject: (error: unknown) => void;
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
const closedError = (): DaemonClientError => new DaemonClientError("NOT_FOUND", "Side chat is closed", true);

type EntryBody = Partial<ChatWireEntry> & { kind: ChatWireEntry["kind"] };
/** Entry `seq` of question `turn`, as the daemon keeps it. */
const wire = (btwId: string, turn: number, seq: number, body: EntryBody): ChatWireEntry =>
  ({ id: `${btwId}-${seq}`, seq, seatId: SEAT, projectId: "pod", threadKey: SEAT, turnId: turn === 1 ? btwId : `${btwId}-t${turn}`, createdAt: AT, updatedAt: AT, turnStatus: "streaming", truncated: false, ...body }) as ChatWireEntry;
const asks = (btwId: string, turn: number, seq: number, text: string): ChatWireEntry => wire(btwId, turn, seq, { kind: "user", text, clientRequestId: null });
const says = (btwId: string, turn: number, seq: number, text: string): ChatWireEntry => wire(btwId, turn, seq, { kind: "assistant", text, authorLabel: "Grok" });

function event(btwId: string, phase: BtwUpdatedEvent["phase"], turn: number, entries: ChatWireEntry[] = [], extra: Partial<BtwUpdatedEvent> = {}): BtwUpdatedEvent {
  return { kind: "btw_updated", daemonEpoch: 1 as BtwUpdatedEvent["daemonEpoch"], btwId, seatId: SEAT, phase, turn, forkedFromSession: true, entries, ...extra };
}

export async function runBtwStoreTests(): Promise<{ passed: number }> {
  let passed = 0;
  const starts: Pending[] = [];
  const cancels: string[] = [];
  const closes: string[] = [];
  const reads: string[] = [];
  let list: BtwSummary[] = [];
  let chats: Record<string, BtwChat> = {};
  let closeReply: () => Promise<void> = () => Promise.resolve();
  let readReply: ((btwId: string) => Promise<BtwChat>) | null = null;
  const summary = (btwId: string, extra: Partial<BtwSummary> = {}): BtwSummary => ({ btwId, seatId: SEAT, title: `About ${btwId}`, phase: "completed", turn: 1, forkedFromSession: true, createdAt: AT, updatedAt: AT, ...extra });
  const client = {
    subscribe: () => () => undefined,
    dispose: () => undefined,
    startBtwQuestion: (_seatId: string, request: BtwStartRequest) => new Promise<BtwStartResult>((resolve, reject) => starts.push({ ...request, resolve, reject })),
    cancelBtwQuestion: (btwId: string, turn?: number) => {
      cancels.push(`${btwId}:${turn ?? "-"}`);
      return Promise.resolve({ cancelled: true });
    },
    listBtws: () => Promise.resolve(list),
    readBtw: (btwId: string) => {
      reads.push(btwId);
      if (readReply) return readReply(btwId);
      const chat = chats[btwId];
      return chat ? Promise.resolve(chat) : Promise.reject(closedError());
    },
    closeBtw: (btwId: string) => {
      closes.push(btwId);
      return closeReply();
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
  const entry = (btwId: string) => btw().byId[btwId];
  const messages = (btwId: string, author: "human" | "agent" | "system"): ChatMessageEntry[] =>
    (entry(btwId)?.entries ?? []).flatMap((item) => (item.kind === "message" && item.author === author ? [item] : []));
  const text = (btwId: string, author: "human" | "agent" | "system"): string => messages(btwId, author).map((item) => item.text).join("|");
  const kinds = (btwId: string): string => (entry(btwId)?.entries ?? []).map((item) => (item.kind === "message" ? item.author : item.kind)).join("|");
  const reset = (): void => {
    btw().resetAll();
    for (const calls of [starts, cancels, closes, reads]) calls.length = 0;
    list = [];
    chats = {};
    closeReply = () => Promise.resolve();
    readReply = null;
  };
  /** A side chat with one settled answer. */
  const answered = async (question = "why?"): Promise<string> => {
    const id = btw().startBtw(SEAT, question);
    await tick();
    starts.at(-1)!.resolve({ btwId: id, seatId: SEAT, forkedFromSession: true, turn: 1 });
    btw().applyBtwEvent(event(id, "starting", 1, [asks(id, 1, 1, question)]));
    btw().applyBtwEvent(event(id, "completed", 1, [says(id, 1, 2, "Because.")]));
    await tick();
    return id;
  };

  try {
    // A bare `/btw` opens one empty side chat that only this window knows.
    reset();
    const empty = btw().emptyBtw(SEAT);
    assert(btw().emptyBtw(SEAT) === empty && entry(empty)?.phase === "idle" && starts.length === 0, "a bare /btw reuses the empty side chat without a call");
    assert(seatBtws(btw().byId, SEAT).length === 0, "a side chat without questions is not in the list");
    passed += 1;

    // Several side chats of one seat stand next to each other.
    const first = btw().startBtw(SEAT, "  where is the retry limit?  ");
    const second = btw().startBtw(SEAT, "and the backoff?");
    await tick();
    assert(first !== second && starts.length === 2 && closes.length === 0 && cancels.length === 0, "a new /btw leaves the others open and running");
    assert(starts[0]!.prompt === "where is the retry limit?" && starts[0]!.btwId === first && starts[0]!.create === true, "the first question creates the side chat under the id picked here");
    assert(entry(first)?.phase === "starting" && entry(first)?.title === "where is the retry limit?" && messages(first, "human")[0]?.delivery === "sending", "the question shows before the call resolves");
    // Events that beat the reply find their side chat, and the daemon's copy of the question takes the place of ours.
    btw().applyBtwEvent(event(first, "starting", 1, [asks(first, 1, 1, "where is the retry limit?")]));
    btw().applyBtwEvent(event(first, "streaming", 1, [says(first, 1, 3, "It is 3.")]));
    btw().applyBtwEvent(event(first, "streaming", 1, [wire(first, 1, 2, { kind: "thinking", text: "Looking" }), says(first, 1, 3, "It is 3, always.")]));
    starts[0]!.resolve({ btwId: first, seatId: SEAT, forkedFromSession: true, turn: 1 });
    await tick();
    assert(kinds(first) === "human|thinking|agent" && text(first, "agent") === "It is 3, always.", "entries keep the daemon's order and change in place");
    assert(messages(first, "human")[0]?.id === `${first}-1` && messages(first, "human")[0]?.delivery === "delivered", "one question, the daemon's");
    btw().applyBtwEvent(event(first, "completed", 1, [says(first, 1, 3, "Done.")]));
    btw().applyBtwEvent(event(first, "streaming", 1, [says(first, 1, 3, "late")]));
    assert(entry(first)?.phase === "completed" && text(first, "agent") === "Done.", "a settled answer ignores late events");
    assert(entry(second)?.phase === "starting" && seatBtws(btw().byId, SEAT).length === 2, "the other side chat is untouched");
    passed += 1;

    // A follow-up goes to the same side chat; late events of the earlier question stay out.
    void btw().askBtw(first, "and in tests?", { extras: { mentions: [{ path: "a.ts" }] } });
    void btw().askBtw(first, "ignored while answering");
    await tick();
    assert(starts.length === 3 && starts[2]!.btwId === first && starts[2]!.create === undefined && starts[2]!.replaceNewest === undefined && starts[2]!.mentions?.length === 1, "a follow-up names its side chat and carries its files");
    btw().applyBtwEvent(event(first, "completed", 1));
    assert(entry(first)?.phase === "starting", "an end of question 1 does not end question 2");
    btw().applyBtwEvent(event(first, "failed", 2, [asks(first, 2, 11, "and in tests?")], { error: "The CLI stopped" }));
    starts[2]!.resolve({ btwId: first, seatId: SEAT, forkedFromSession: true, turn: 2 });
    await tick();
    assert(entry(first)?.phase === "failed" && text(first, "system") === "The CLI stopped" && kinds(first) === "human|thinking|agent|human|system", "a failed answer ends in one error card");
    passed += 1;

    // Retry puts the failed question back in its own place, with its files.
    void btw().retryBtw(first, messages(first, "human")[1]!);
    await tick();
    assert(starts[3]!.replaceNewest === true && starts[3]!.prompt === "and in tests?" && starts[3]!.mentions?.length === 1, "a retry replaces the newest question and sends its files again");
    assert(kinds(first) === "human|thinking|agent|human", "the failed one and its error card are gone at once");
    // Refused before the daemon took it: the next retry still has to replace the old one.
    starts[3]!.reject(new DaemonClientError("SERVICE_UNAVAILABLE", "offline"));
    await tick();
    assert(entry(first)?.phase === "failed" && entry(first)?.turn === 2 && messages(first, "system").length === 1, "a refused question shows why and does not count");
    void btw().retryBtw(first, messages(first, "human")[1]!);
    await tick();
    assert(starts[4]!.replaceNewest === true, "retrying a refused replacement replaces too");
    passed += 1;

    // A new side chat the daemon refused is created again on retry.
    reset();
    const refused = btw().startBtw(SEAT, "hello?");
    await tick();
    starts[0]!.reject(new DaemonClientError("SERVICE_UNAVAILABLE", "offline"));
    await tick();
    assert(entry(refused)?.phase === "failed" && entry(refused)?.saved === false, "a refused first question leaves a side chat to retry");
    void btw().retryBtw(refused, messages(refused, "human")[0]!);
    await tick();
    assert(starts[1]!.create === true && starts[1]!.btwId === refused && starts[1]!.replaceNewest === undefined && messages(refused, "human").length === 1, "the retry creates it");
    passed += 1;

    // Stop while the call is on its way: shown at once, sent with the reply, and the next question waits for it.
    reset();
    const stopped = btw().startBtw(SEAT, "slow one");
    await tick();
    void btw().cancelBtw(stopped);
    assert(entry(stopped)?.phase === "cancelled" && cancels.length === 0, "the stop shows at once");
    void btw().askBtw(stopped, "next one");
    await tick();
    assert(starts.length === 1, "the next question waits for the call before it");
    starts[0]!.resolve({ btwId: stopped, seatId: SEAT, forkedFromSession: true, turn: 1 });
    await tick();
    await tick();
    assert(cancels.join() === `${stopped}:1` && starts.length === 2 && starts[1]!.create === undefined, "the stop names its question, then the next one follows up");
    starts[1]!.resolve({ btwId: stopped, seatId: SEAT, forkedFromSession: true, turn: 2 });
    await tick();
    void btw().cancelBtw(stopped);
    await tick();
    assert(cancels.at(-1) === `${stopped}:2` && entry(stopped)?.phase === "cancelled", "a running answer stops");
    passed += 1;

    // The daemon's list: side chats from before are back, read when opened; those closed elsewhere go.
    reset();
    const gone = await answered();
    chats = { a: { ...summary("a", { turn: 2, phase: "failed" }), error: "It broke", entries: [asks("a", 1, 1, "one"), says("a", 1, 2, "1"), asks("a", 2, 11, "two")] } };
    list = [summary("a", { turn: 2, phase: "failed" }), summary("b", { phase: "streaming", createdAt: "2026-12-27T00:00:01.000Z" })];
    writeDraft(btwDraftKey(gone), { text: "unsent" });
    await btw().syncBtws();
    assert(btw().listed && seatBtws(btw().byId, SEAT).map((item) => item.btwId).join() === "a,b" && reads.length === 0, "the list comes back oldest first, without reading each");
    assert(entry(gone) === undefined && readDraft(btwDraftKey(gone)).text === "", "one that another device closed is gone with its unsent text");
    assert(entry("a")?.loaded === false && entry("a")?.title === "About a" && entry("b")?.phase === "streaming", "the list tells title and state");
    await btw().loadBtw("a");
    assert(entry("a")?.loaded === true && kinds("a") === "human|agent|human|system" && text("a", "system") === "It broke", "opening one reads everything said, and why it failed");
    passed += 1;

    // Questions from another device show too, also in a side chat that is not known here yet.
    btw().applyBtwEvent(event("a", "starting", 3, [asks("a", 3, 21, "from the phone")]));
    assert(entry("a")?.phase === "starting" && text("a", "human").endsWith("from the phone") && messages("a", "human").length === 3, "a newer question from elsewhere is added");
    btw().applyBtwEvent(event("a", "cancelled", 3));
    btw().applyBtwEvent(event("a", "starting", 4, [asks("a", 4, 31, "from the phone")], { removedEntryIds: ["a-21"] }));
    assert(messages("a", "human").length === 3 && entry("a")?.turn === 4, "a retry elsewhere takes the old question away");
    chats.c = { ...summary("c"), entries: [asks("c", 1, 1, "new"), says("c", 1, 2, "yes")] };
    btw().applyBtwEvent(event("c", "streaming", 1, [says("c", 1, 2, "ye")]));
    await tick();
    assert(entry("c")?.phase === "completed" && kinds("c") === "human|agent", "a side chat started elsewhere is read");
    btw().applyBtwEvent(event("c", "ended", 1));
    btw().applyBtwEvent(event("c", "streaming", 1));
    await tick();
    assert(entry("c") === undefined, "closing it elsewhere removes it, and late events do not bring it back");
    passed += 1;

    // A dropped connection: the answer goes on in the daemon and is read afterwards.
    reset();
    const cut = btw().startBtw(SEAT, "long one");
    await tick();
    starts[0]!.resolve({ btwId: cut, seatId: SEAT, forkedFromSession: true, turn: 1 });
    btw().applyBtwEvent(event(cut, "streaming", 1, [asks(cut, 1, 1, "long one"), says(cut, 1, 2, "Part")]));
    await tick();
    btw().interruptActive();
    list = [summary(cut)];
    chats = { [cut]: { ...summary(cut), entries: [asks(cut, 1, 1, "long one"), { ...says(cut, 1, 2, "Part two"), updatedAt: "2026-12-27T00:00:09.000Z", turnStatus: "completed" }] } };
    await btw().syncBtws();
    await tick();
    assert(entry(cut)?.phase === "completed" && entry(cut)?.interrupted === false && text(cut, "agent") === "Part two" && messages(cut, "human").length === 1, "the rest is fetched once connected again");
    // Without a reply the answer ends with a reason instead of running forever.
    void btw().askBtw(cut, "again");
    await tick();
    starts[1]!.resolve({ btwId: cut, seatId: SEAT, forkedFromSession: true, turn: 2 });
    await tick();
    btw().interruptActive();
    readReply = () => Promise.reject(new DaemonClientError("SERVICE_UNAVAILABLE", "offline"));
    await btw().syncBtws();
    await tick();
    assert(entry(cut)?.phase === "failed" && messages(cut, "system").length === 1, "an answer that cannot be fetched says so");
    readReply = null;
    void btw().askBtw(cut, "and now?");
    await tick();
    await tick();
    assert(cancels.at(-1) === `${cut}:-` && starts.length === 3, "asking on stops the answer that may still run");
    passed += 1;

    // Another device closed it while a question was on its way: the text stays, and asking again makes a new one.
    starts[2]!.reject(closedError());
    await tick();
    assert(entry(cut)?.phase === "failed" && entry(cut)?.saved === false, "a question to a closed side chat fails visibly");
    void btw().retryBtw(cut, messages(cut, "human").at(-1)!);
    await tick();
    assert(starts[3]!.create === true && entry(cut)?.turn === 1, "its retry starts a side chat again");
    passed += 1;

    // Closing asks first, then the side chat is gone everywhere: its tab, its unsent text, and drafts that mention it.
    reset();
    const uiBefore = useUiStore.getState();
    const pocketBefore = usePocketStore.getState();
    try {
      installBtwTabSync();
      useUiStore.setState({ workbenchHosted: true, pocketHosted: false, workbench: createInitialWorkbenchState() });
      const keep = await answered("keep me");
      const drop = await answered("drop me");
      list = [summary(keep), summary(drop)];
      chats = Object.fromEntries(list.map((item) => [item.btwId, { ...item, entries: [asks(item.btwId, 1, 1, item.btwId)] }]));
      await btw().syncBtws();
      const tabs = (): string => useUiStore.getState().workbench.groups.flatMap((group) => group.tabs.map((tab) => tab.id)).join();
      openBtw(keep);
      openBtw(drop);
      openBtw(drop);
      assert(tabs() === `btw:${keep},btw:${drop}`, "each side chat has one tab");
      const group = useUiStore.getState().workbench.groups[0]!.id;
      useUiStore.getState().closeWorkbenchTab(group, `btw:${keep}`);
      assert(entry(keep) !== undefined && closes.length === 0 && btw().closing === null, "closing the tab only puts the side chat away");

      const chat = draftKey("panel", { kind: "seat", seatId: SEAT });
      addDraftBtwMention(chat, { btwId: drop, title: "drop me" });
      addDraftBtwMention(chat, { btwId: keep, title: "keep me" });
      writeDraft(btwDraftKey(drop), { text: "unsent" });
      btw().confirmClose(drop);
      assert(btw().closing === drop && entry(drop) !== undefined, "closing a side chat with questions asks first");
      btw().answerClose(false);
      assert(entry(drop) !== undefined && closes.length === 0, "Cancel keeps it");

      closeReply = () => Promise.reject(new DaemonClientError("SERVICE_UNAVAILABLE", "offline"));
      btw().confirmClose(drop);
      btw().answerClose(true);
      assert(entry(drop) === undefined && tabs() === "", "it goes at once, with its tab");
      await tick();
      assert(entry(drop) !== undefined && readDraft(btwDraftKey(drop)).text === "unsent" && readDraft(chat).btwMentions.length === 2, "a refused close brings it back with everything");

      closeReply = () => Promise.resolve();
      await btw().closeBtw(drop);
      assert(closes.join() === `${drop},${drop}` && entry(drop) === undefined, "the daemon closes it");
      const sent = [{ btwId: keep, title: "keep me" }, { btwId: drop, title: "drop me" }];
      assert(openBtwMentions(sent).map((ref) => ref.btwId).join() === keep && openBtwMentions().length === 0, "only an open side chat can go along again");
      const before = tabs();
      openBtw(drop);
      assert(tabs() === before && useToastStore.getState().toasts.some((toast) => toast.title === translateCurrent("btw.error.closed")), "opening a closed one only says that it is closed");
      assert(readDraft(btwDraftKey(drop)).text === "" && readDraft(chat).btwMentions.map((ref) => ref.btwId).join() === keep, "its unsent text and its mentions go");
      btw().applyBtwEvent(event(drop, "ended", 1));
      writeDraft(chat, { btwMentions: [] });

      // An empty one closes without a question or a call.
      const idle = btw().emptyBtw(SEAT);
      btw().confirmClose(idle);
      await tick();
      assert(entry(idle) === undefined && closes.length === 2, "an empty side chat just goes");

      // Closed while its first question is on its way: the daemon is told once it has it.
      const early = btw().startBtw(SEAT, "never mind");
      await tick();
      void btw().closeBtw(early);
      await tick();
      assert(entry(early) === undefined && closes.length === 2, "it is gone here at once");
      starts.at(-1)!.resolve({ btwId: early, seatId: SEAT, forkedFromSession: true, turn: 1 });
      await tick();
      await tick();
      assert(closes.at(-1) === early && entry(early) === undefined, "and closed in the daemon after the call");

      // The phone shows it in place of the seat's chat.
      useUiStore.setState({ workbenchHosted: false, pocketHosted: true, workbench: createInitialWorkbenchState() });
      openBtw(keep);
      const { chatTarget, btwId } = usePocketStore.getState();
      assert(chatTarget?.kind === "seat" && chatTarget.seatId === SEAT && btwId === keep && useUiStore.getState().mobileTab === "chat" && tabs() === "", "the phone opens it in the Chat tab");
      usePocketStore.getState().setChatTarget({ kind: "seat", seatId: SEAT });
      assert(usePocketStore.getState().btwId === null, "going back shows the chat");
    } finally {
      useUiStore.setState({ workbenchHosted: uiBefore.workbenchHosted, pocketHosted: uiBefore.pocketHosted, workbench: uiBefore.workbench, mobileTab: uiBefore.mobileTab });
      usePocketStore.setState({ chatTarget: pocketBefore.chatTarget, btwId: pocketBefore.btwId });
    }
    passed += 1;

    // Another session: nothing of the old one stays, and its late replies change nothing.
    reset();
    const old = btw().startBtw(SEAT, "old session");
    await tick();
    const late = btw().syncBtws();
    list = [summary("old")];
    btw().resetAll();
    starts[0]!.resolve({ btwId: old, seatId: SEAT, forkedFromSession: true, turn: 1 });
    await late;
    await tick();
    assert(Object.keys(btw().byId).length === 0 && !btw().listed, "a reset forgets every side chat");
    passed += 1;
  } finally {
    btw().resetAll();
    if (previous) installClient(previous, () => undefined);
  }
  return { passed };
}
