/** `/btw` composer route, side-question card, and desktop `/btw` workbench tab: runs beside a turn, never enters the chat or the queue. */
import type { BtwStartResult, CampusSnapshot, ChatWireEntry, CommandEntry, SeatInstance } from "@acr/shared-types";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { DaemonClient } from "../../services";
import type { BtwEntry, BtwUpdatedEvent } from "../../stores";
import { btwQuestionEntry, mergeBtwEntries, settleBtwEntries } from "../../stores/btwConversation";
import { openBtw, useBtwStore, useGuildStore, useUiStore } from "../../stores";
import { getClient, installClient } from "../../stores/guild/support";
import { useWorkbenchTabMeta } from "../workbench/WorkbenchTabIcon";
import { createInitialWorkbenchState } from "../workbench/workbenchReducer";
import { activeWorkbenchTab } from "../workbench/workbenchSelectors";
import type { WorkbenchTab } from "../workbench/workbenchTypes";
import { BtwChatView } from "./BtwPanel";
import { BtwStrip } from "./BtwStrip";
import type { CommandMatch } from "./composer/composerModel";
import { btwQuestionFor, btwQuestionText, seatSupportsBtw } from "./composer/composerModel";

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`btwPanel: ${message}`);
}

const SEAT = "seat-btw-ui";
const SEAT_VIEW = { seatId: SEAT, projectId: "pod-btw", displayName: "Grok", canonicalModelFamily: "grok", harness: "codex", seatRole: "lead", lifecycleState: "active" } as unknown as SeatInstance;
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
const command = (commandId: string): CommandEntry => ({ commandId, nativeSpelling: "/btw", displayName: "/btw" }) as CommandEntry;
const match = (commandId: string, args: string): CommandMatch => ({ kind: "match", entry: command(commandId), args, catalogRevision: 1 });

const AT = "2026-12-27T00:00:00Z";
const QUESTION = "Where is the retry limit set?";
interface EntryInput {
  phase?: BtwEntry["phase"];
  text?: string;
  tool?: string;
  error?: string;
  forkedFromSession?: boolean | null;
}
const wire = (seq: number, body: Partial<ChatWireEntry> & { kind: ChatWireEntry["kind"] }): ChatWireEntry =>
  ({ id: `b1-${seq}`, seq, seatId: SEAT, projectId: "pod-btw", threadKey: SEAT, turnId: "b1", createdAt: AT, updatedAt: AT, turnStatus: "streaming", truncated: false, ...body }) as ChatWireEntry;
const said = (text: string, tool?: string): ChatWireEntry[] => [
  wire(1, { kind: "user", text: QUESTION, clientRequestId: null }),
  ...(tool ? [wire(2, { kind: "tool_call", toolName: tool, input: "", output: null, succeeded: null })] : []),
  ...(text ? [wire(3, { kind: "assistant", text, authorLabel: "Grok" })] : []),
];
const entry = ({ phase = "streaming", text = "", tool, error, forkedFromSession = true }: EntryInput): BtwEntry => {
  const asked = [btwQuestionEntry(1, QUESTION, AT)];
  const answered = phase === "starting" ? asked : mergeBtwEntries(asked, said(text, tool));
  const settled = phase === "completed" || phase === "cancelled" || phase === "failed" ? settleBtwEntries(answered, phase, error ?? null, AT) : answered;
  return { btwId: "b1", seatId: SEAT, title: QUESTION, createdAt: AT, phase, entries: phase === "idle" ? [] : settled, asked: {}, startedAt: AT, forkedFromSession, requestSeq: 1, turn: 1, saved: phase !== "idle", loaded: true, loadError: null, interrupted: false };
};

const answer = (value: BtwEntry | null | undefined): string => (value?.entries ?? []).flatMap((item) => (item.kind === "message" && item.author === "agent" ? [item.text] : [])).join("|");
/** The server render reads the store's first state, so the side chat is put there. */
const render = (value: BtwEntry, view: ReactElement = <BtwChatView btwId={value.btwId} seat={SEAT_VIEW} lead={null} />): string => {
  const initial = useBtwStore.getInitialState();
  const guild = useGuildStore.getInitialState();
  const before = { byId: initial.byId, capabilities: guild.capabilities };
  Object.assign(initial, { byId: { [value.btwId]: value } });
  Object.assign(guild, { capabilities: { ...before.capabilities, btwQuestion: true } });
  try {
    return renderToStaticMarkup(view);
  } finally {
    Object.assign(initial, { byId: before.byId });
    Object.assign(guild, { capabilities: before.capabilities });
  }
};

export async function runBtwPanelTests(): Promise<{ passed: number }> {
  let passed = 0;

  // Which drafts open a side question.
  const on = { commandSeatId: SEAT, plain: false, enabled: true };
  assert(btwQuestionFor("/btw  why? ", match("btw", " why? "), on) === "why?", "a picked /btw yields its trimmed question");
  assert(btwQuestionFor("/BTW what changed", null, on) === "what changed", "the plain spelling works before the catalog loads");
  assert(btwQuestionFor("/btw", null, on) === "", "a bare /btw opens an empty card");
  assert(btwQuestionFor("/btw why", match("skill:btw", "why"), on) === null, "another command spelled /btw is left alone");
  assert(btwQuestionFor("/btw why", { kind: "ambiguous", entries: [command("btw"), command("skill:btw")], args: "why" }, on) === null, "a duplicate spelling still asks the user to pick");
  assert(btwQuestionFor("/btwx", null, on) === null && btwQuestionFor("tell me /btw", null, on) === null, "only a leading /btw word counts");
  assert(btwQuestionFor("/btw why", null, { ...on, plain: true }) === null, "Send as plain text skips the side question");
  assert(btwQuestionFor("/btw why", null, { ...on, enabled: false }) === null, "a transport without /btw sends as usual");
  assert(btwQuestionFor("/btw why", null, { ...on, commandSeatId: null }) === null, "a child or project thread sends as usual");
  assert(
    seatSupportsBtw("codex") && seatSupportsBtw("claude_code") && seatSupportsBtw("acp") &&
      seatSupportsBtw("grok") && !seatSupportsBtw("byok") && !seatSupportsBtw(null),
    "only Codex, Claude Code, and ACP seats support /btw",
  );
  assert(
    btwQuestionFor("/btw why", null, { ...on, harness: "byok" }) === null &&
      btwQuestionFor("/btw why", match("btw", "why"), { ...on, harness: "byok" }) === null &&
      btwQuestionFor("/btw why", null, { ...on, harness: "codex" }) === "why",
    "btwQuestionFor rejects Grok and BYOK harnesses",
  );
  passed += 1;

  // The side chat draws the chat's own timeline and message box: same bubbles, tool card, running row, error card and retry.
  assert(btwQuestionText("/btw and the backoff?") === "and the backoff?" && btwQuestionText(" plain ") === "plain", "a /btw typed in the side chat itself is a plain follow-up");
  const streaming = render(entry({ text: "Default retries: **3**", tool: "Read src/config.ts" }));
  assert(streaming.includes("/btw") && streaming.includes("Read-only fork") && streaming.includes("Quest chat timeline"), "the header keeps the badge and fork context over a chat timeline");
  assert(streaming.includes("Read src/config.ts") && streaming.includes("<strong"), "the tool call and a Markdown answer render");
  assert(streaming.includes("Working…") && !streaming.includes("Answering"), "a running answer shows the chat's own running row");
  assert(streaming.includes('aria-label="Stop"') && streaming.includes("Ask a follow-up…"), "the message box stops the running answer and stays open for typing");
  assert(streaming.includes("Guild Master") && streaming.includes("Grok ·") && !streaming.includes('aria-label="Retry"'), "the question and answer sit under the user's and the seat's names");
  const starting = render(entry({ phase: "starting" }));
  assert(starting.includes("Sending…") && starting.includes("Working…"), "a question on its way reads like a prompt on its way");
  const done = render(entry({ phase: "completed", text: "Done.", forkedFromSession: false }));
  assert(done.includes("Fresh read-only") && done.includes("Adds these questions") && done.includes('aria-label="New side chat"') && !done.includes('aria-label="Stop"') && !done.includes("Working…"), "a settled answer takes a follow-up, can be mentioned in the chat, and leaves room for another side chat");
  assert(!done.includes("Approval mode"), "the seat's mode is not offered in the side chat");
  const idle = render(entry({ phase: "idle", forkedFromSession: null }));
  assert(idle.includes("Ask a read-only side question…") && idle.includes("Ask Grok a side question") && !idle.includes("Adds these questions") && !idle.includes("Read-only fork"), "an empty side chat invites the first question");
  const list = render(entry({ text: "Part" }), <BtwStrip seatId={SEAT} />);
  assert(list.includes('aria-label="Side chats"') && list.includes(QUESTION) && list.includes("Answering") && list.includes('aria-label="Close side chat"'), "the chat lists it with its question, says that it answers, and can close it");
  assert(render(entry({ phase: "idle" }), <BtwStrip seatId={SEAT} />) === "" && render(entry({}), <BtwStrip seatId="seat-other" />) === "", "an empty side chat and another agent's are not in the list");
  assert(render({ ...entry({ phase: "completed" }), entries: [], loaded: false }).includes("Loading"), "one known from the list only says that it loads");
  assert(render({ ...entry({ phase: "completed" }), entries: [], loaded: false, loadError: "Seat is offline" }).includes("Seat is offline"), "one that cannot be read says why");
  const failed = render(entry({ phase: "failed", error: "Seat is offline" }));
  assert(failed.includes("role=\"alert\"") && failed.includes("Seat is offline") && failed.includes('aria-label="Retry"'), "a failed side question shows the chat's error card and Retry");
  const cancelled = render(entry({ phase: "cancelled", text: "Partial" }));
  assert(cancelled.includes("Partial") && cancelled.includes('aria-label="Retry"'), "a stopped answer keeps its partial text and can be asked again");
  passed += 1;

  // Sending `/btw` while the seat's turn runs: an immediate side question, no turn, no chat entry.
  const calls = { starts: [] as string[], submits: 0, invokes: 0 };
  const client = {
    subscribe: () => () => undefined,
    dispose: () => undefined,
    startBtwQuestion: (_seatId: string, request: { prompt: string; btwId: string }): Promise<BtwStartResult> => {
      calls.starts.push(request.prompt);
      return Promise.resolve({ btwId: request.btwId, seatId: SEAT, forkedFromSession: true, turn: 1 });
    },
    cancelBtwQuestion: () => Promise.resolve({ cancelled: true }),
    submitPrompt: () => {
      calls.submits += 1;
      return Promise.reject(new Error("must not submit"));
    },
    invokeSlashCommand: () => {
      calls.invokes += 1;
      return Promise.reject(new Error("must not invoke"));
    },
  };
  let previous: DaemonClient | null = null;
  try {
    previous = getClient();
  } catch {
    previous = null;
  }
  const before = useGuildStore.getState();
  installClient(client as unknown as DaemonClient, () => undefined);
  useGuildStore.setState({
    capabilities: { ...before.capabilities, btwQuestion: true },
    submitPrompt: () => {
      calls.submits += 1;
      return Promise.resolve(null);
    },
    invokeSlashCommand: () => {
      calls.invokes += 1;
      return Promise.resolve(null);
    },
  });
  const chatBefore = useGuildStore.getState().chatByThread;
  const pendingBefore = useGuildStore.getState().pendingSubmitByThread;
  try {
    const question = btwQuestionFor("/btw what does the retry do?", match("btw", "what does the retry do?"), on);
    assert(question !== null, "the draft routes to /btw");
    const btwId = useBtwStore.getState().startBtw(SEAT, question ?? "");
    await tick();
    const event: BtwUpdatedEvent = {
      kind: "btw_updated",
      daemonEpoch: 1 as BtwUpdatedEvent["daemonEpoch"],
      btwId,
      seatId: SEAT,
      phase: "completed",
      turn: 1,
      entries: [wire(1, { kind: "user", text: "what does the retry do?", clientRequestId: null }), wire(3, { kind: "assistant", text: "It retries three times.", authorLabel: "Grok" })],
      forkedFromSession: true,
    };
    useGuildStore.getState().applyClientEvent(event);
    const card = useBtwStore.getState().byId[btwId];
    assert(calls.starts.join() === "what does the retry do?", "the side question starts at once");
    assert(calls.submits === 0 && calls.invokes === 0, "no prompt is submitted and no slash command is invoked");
    assert(card?.phase === "completed" && answer(card) === "It retries three times.", "the daemon event reaches the card through the client event switch");
    assert(useGuildStore.getState().chatByThread === chatBefore && useGuildStore.getState().pendingSubmitByThread === pendingBefore, "the chat threads and pending turns are untouched");
    passed += 1;
  } finally {
    useBtwStore.getState().resetAll();
    useGuildStore.setState({ capabilities: before.capabilities, submitPrompt: before.submitPrompt, invokeSlashCommand: before.invokeSlashCommand });
    if (previous) installClient(previous, () => undefined);
  }

  // Desktop: every side chat opens its own workbench tab, and closing the tab leaves the answer running.
  const tabCalls = { cancels: 0, closes: 0 };
  const tabClient = {
    subscribe: () => () => undefined,
    dispose: () => undefined,
    startBtwQuestion: (_seatId: string, request: { btwId: string }): Promise<BtwStartResult> => Promise.resolve({ btwId: request.btwId, seatId: SEAT, forkedFromSession: true, turn: 1 }),
    cancelBtwQuestion: () => {
      tabCalls.cancels += 1;
      return Promise.resolve({ cancelled: true });
    },
    closeBtw: () => {
      tabCalls.closes += 1;
      return Promise.resolve();
    },
  };
  const guildBefore = useGuildStore.getState();
  const uiBefore = useUiStore.getState();
  installClient(tabClient as unknown as DaemonClient, () => undefined);
  const seat = SEAT_VIEW;
  useGuildStore.setState({
    capabilities: { ...guildBefore.capabilities, btwQuestion: true },
    snapshot: { seats: [seat], runtimes: [], projects: [] } as unknown as CampusSnapshot,
  });
  const tabState = (): WorkbenchTab[] => useUiStore.getState().workbench.groups.flatMap((group) => group.tabs);
  try {
    useUiStore.setState({ workbenchHosted: true, workbench: createInitialWorkbenchState() });
    useUiStore.getState().openWorkbenchTab({ kind: "seat_chat", seatId: SEAT, title: "Grok" }, { preview: false });
    const first = useBtwStore.getState().startBtw(SEAT, QUESTION);
    openBtw(first);
    const second = useBtwStore.getState().startBtw(SEAT, "And the backoff?");
    openBtw(second);
    await tick();
    assert(tabState().map((tab) => tab.id).join() === `seat:${SEAT},btw:${first},btw:${second}`, "a second /btw opens beside the first one");
    const btwTab = tabState()[1]!;
    useUiStore.getState().focusWorkbenchTab(useUiStore.getState().workbench.groups[0]!.id, btwTab.id);
    assert(activeWorkbenchTab(useUiStore.getState().workbench)?.btwId === first, "both can be looked at");

    const live = entry({ text: "Retries: **3**", tool: "Read src/config.ts" });
    assert(answer(live) === "Retries: **3**", "the answer streams into the side chat");
    const pane = render(live);
    const questionAt = pane.indexOf(`>${QUESTION}`);
    const toolAt = pane.indexOf("Read src/config.ts");
    assert(questionAt > 0 && toolAt > questionAt && pane.indexOf("<strong") > toolAt && pane.includes("Working…"), "question, tool call, answer and the running row follow each other in the chat timeline");
    assert(pane.includes("Ask a follow-up…"), "the message box is docked at the bottom");
    const label = renderToStaticMarkup(<TabLabel tab={{ ...btwTab, title: "Grok" }} />);
    assert(label.includes("/btw · Grok"), "a tab without a question reads /btw · <seat>");

    const chatBefore = useGuildStore.getState().chatByThread;
    useUiStore.getState().closeOtherWorkbenchTabs(useUiStore.getState().workbench.groups[0]!.id, `seat:${SEAT}`);
    assert(tabState().map((tab) => tab.kind).join() === "seat_chat" && useBtwStore.getState().closing === null, "the tabs close without asking");
    const { byId } = useBtwStore.getState();
    assert(byId[first] !== undefined && byId[second] !== undefined && tabCalls.cancels + tabCalls.closes === 0, "the side chats stay, and so do their running answers");
    assert(useGuildStore.getState().chatByThread === chatBefore, "the chat history is never touched");
    passed += 1;
  } finally {
    useBtwStore.getState().resetAll();
    useUiStore.setState({ workbenchHosted: uiBefore.workbenchHosted, workbench: uiBefore.workbench });
    useGuildStore.setState({ capabilities: guildBefore.capabilities, snapshot: guildBefore.snapshot });
    if (previous) installClient(previous, () => undefined);
  }
  return { passed };
}

function TabLabel({ tab }: { tab: WorkbenchTab }): ReactElement {
  return <span>{useWorkbenchTabMeta(tab).label}</span>;
}
