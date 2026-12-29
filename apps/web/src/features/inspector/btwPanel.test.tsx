/** `/btw` composer route, side-question card, and desktop `/btw` workbench tab: runs beside a turn, never enters the chat or the queue. */
import type { BtwStartResult, CampusSnapshot, CommandEntry, SeatInstance } from "@acr/shared-types";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { DaemonClient } from "../../services";
import type { BtwEntry, BtwUpdatedEvent } from "../../stores";
import { appendPlainBtwUpdate, btwQuestionEntry, deliverBtwQuestion, settleBtwEntries } from "../../stores/btwConversation";
import { askBtw, openBtwWorkbenchTab, useBtwStore, useGuildStore, useUiStore } from "../../stores";
import { getClient, installClient } from "../../stores/guild/support";
import { useWorkbenchTabMeta } from "../workbench/WorkbenchTabIcon";
import { createInitialWorkbenchState } from "../workbench/workbenchReducer";
import { activeWorkbenchTab } from "../workbench/workbenchSelectors";
import type { WorkbenchTab } from "../workbench/workbenchTypes";
import { BtwChatView } from "./BtwPanel";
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
const entry = ({ phase = "streaming", text = "", tool, error, forkedFromSession = true }: EntryInput): BtwEntry => {
  const asked = [btwQuestionEntry(1, QUESTION, AT)];
  const answered = phase === "starting" ? asked : appendPlainBtwUpdate(deliverBtwQuestion(asked), { btwId: "b1", seatId: SEAT, deltaText: text, toolActivity: tool }, AT);
  const settled = phase === "completed" || phase === "cancelled" || phase === "failed" ? settleBtwEntries(answered, phase, error ?? null, 1, AT) : answered;
  return { btwId: "b1", seatId: SEAT, phase, entries: phase === "idle" ? [] : settled, asked: {}, readyMade: false, startedAt: AT, forkedFromSession, open: true, requestSeq: 1, chatSeq: 1, turn: 1, interrupted: false };
};

const answer = (value: BtwEntry | null | undefined): string => (value?.entries ?? []).flatMap((item) => (item.kind === "message" && item.author === "agent" ? [item.text] : [])).join("|");
const render = (value: BtwEntry): string =>
  renderToStaticMarkup(<BtwChatView seat={SEAT_VIEW} entry={value} canAsk lead={null} actions={null} />);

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
  assert(done.includes("Fresh read-only") && done.includes("Start over") && !done.includes('aria-label="Stop"') && !done.includes("Working…"), "a settled answer takes a follow-up or starts over");
  assert(!done.includes("Approval mode") && !done.includes("has ended"), "the seat's mode is not offered in the side chat");
  const idle = render(entry({ phase: "idle", forkedFromSession: null }));
  assert(idle.includes("Ask a read-only side question…") && idle.includes("Ask Grok a side question") && !idle.includes("Start over") && !idle.includes("Read-only fork"), "an empty side chat invites the first question");
  const failed = render(entry({ phase: "failed", error: "Seat is offline" }));
  assert(failed.includes("role=\"alert\"") && failed.includes("Seat is offline") && failed.includes('aria-label="Retry"'), "a failed side question shows the chat's error card and Retry");
  const cancelled = render(entry({ phase: "cancelled", text: "Partial" }));
  assert(cancelled.includes("Partial") && cancelled.includes('aria-label="Retry"'), "a stopped answer keeps its partial text and can be asked again");
  assert(render({ ...entry({ phase: "completed", text: "Done." }), phase: "ended" }).includes("This side chat has ended"), "an ended side chat says what the next question does");
  passed += 1;

  // Sending `/btw` while the seat's turn runs: an immediate side question, no turn, no chat entry.
  const calls = { starts: [] as string[], submits: 0, invokes: 0 };
  const client = {
    subscribe: () => () => undefined,
    dispose: () => undefined,
    startBtwQuestion: (_seatId: string, request: { prompt: string }): Promise<BtwStartResult> => {
      calls.starts.push(request.prompt);
      return Promise.resolve({ btwId: "ui-1", seatId: SEAT, forkedFromSession: true });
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
    askBtw(SEAT, question ?? "");
    await tick();
    const event: BtwUpdatedEvent = {
      kind: "btw_updated",
      daemonEpoch: 1 as BtwUpdatedEvent["daemonEpoch"],
      btwId: "ui-1",
      seatId: SEAT,
      phase: "completed",
      finalText: "It retries three times.",
      forkedFromSession: true,
    };
    useGuildStore.getState().applyClientEvent(event);
    const card = useBtwStore.getState().bySeat[SEAT];
    assert(calls.starts.join() === "what does the retry do?", "the side question starts at once");
    assert(calls.submits === 0 && calls.invokes === 0, "no prompt is submitted and no slash command is invoked");
    assert(card?.phase === "completed" && answer(card) === "It retries three times.", "the daemon event reaches the card through the client event switch");
    assert(useGuildStore.getState().chatByThread === chatBefore && useGuildStore.getState().pendingSubmitByThread === pendingBefore, "the chat threads and pending turns are untouched");
    askBtw(SEAT, "  ");
    assert(calls.starts.length === 1 && useBtwStore.getState().bySeat[SEAT]?.open === true, "a bare /btw keeps the open card without a new call");
    passed += 1;
  } finally {
    useBtwStore.getState().resetAll();
    useGuildStore.setState({ capabilities: before.capabilities, submitPrompt: before.submitPrompt, invokeSlashCommand: before.invokeSlashCommand });
    if (previous) installClient(previous, () => undefined);
  }

  // Desktop: `/btw` opens its own workbench tab, spacious and full height, and closing it cancels the answer.
  const tabCalls = { starts: 0, cancels: [] as string[] };
  const tabClient = {
    subscribe: () => () => undefined,
    dispose: () => undefined,
    startBtwQuestion: (): Promise<BtwStartResult> => {
      tabCalls.starts += 1;
      return Promise.resolve({ btwId: `tab-${tabCalls.starts}`, seatId: SEAT, forkedFromSession: true });
    },
    cancelBtwQuestion: (btwId: string) => {
      tabCalls.cancels.push(btwId);
      return Promise.resolve({ cancelled: true });
    },
    closeBtw: () => Promise.resolve(),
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
    useUiStore.setState({ workbenchHosted: false, workbench: createInitialWorkbenchState() });
    assert(!openBtwWorkbenchTab(SEAT) && tabState().length === 0, "the Pocket Companion shows it in place of the chat: no workbench tab");

    useUiStore.setState({ workbenchHosted: true });
    useUiStore.getState().openWorkbenchTab({ kind: "seat_chat", seatId: SEAT, title: "Grok" }, { preview: false });
    askBtw(SEAT, "Where is the retry limit set?");
    assert(openBtwWorkbenchTab(SEAT) && openBtwWorkbenchTab(SEAT), "the desktop opens the seat's /btw tab");
    await tick();
    assert(tabState().filter((tab) => tab.kind === "btw").length === 1, "asking again reuses the seat's one /btw tab");
    const btwTab = tabState().find((tab) => tab.kind === "btw");
    if (!btwTab) throw new Error("btwPanel: the /btw tab opened");
    assert(btwTab.id === `btw:${SEAT}` && activeWorkbenchTab(useUiStore.getState().workbench)?.id === btwTab.id, "the /btw tab is focused");

    useBtwStore.getState().applyBtwEvent({
      kind: "btw_updated",
      daemonEpoch: 1 as BtwUpdatedEvent["daemonEpoch"],
      btwId: "tab-1",
      seatId: SEAT,
      phase: "streaming",
      deltaText: "Retries: **3**",
      toolActivity: "Read src/config.ts",
      forkedFromSession: true,
    });
    const live = useBtwStore.getState().bySeat[SEAT] ?? null;
    assert(live?.phase === "streaming" && answer(live) === "Retries: **3**", "the answer streams into the seat's entry");
    const group = useUiStore.getState().workbench.groups[0]!;
    const pane = render(live!);
    const questionAt = pane.indexOf(QUESTION);
    const toolAt = pane.indexOf("Read src/config.ts");
    assert(questionAt > 0 && toolAt > questionAt && pane.indexOf("<strong") > toolAt && pane.includes("Working…"), "question, tool call, answer and the running row follow each other in the chat timeline");
    assert(pane.includes("Ask a follow-up…"), "the message box is docked at the bottom");
    const label = renderToStaticMarkup(<TabLabel tab={btwTab} />);
    assert(label.includes("/btw · Grok"), "the tab reads /btw · <seat>");

    const chatBefore = useGuildStore.getState().chatByThread;
    useUiStore.getState().closeWorkbenchTab(group.id, btwTab.id);
    assert(tabCalls.cancels.length === 0 && tabState().some((tab) => tab.id === btwTab.id), "closing a side chat with a question asks first");
    useBtwStore.getState().answerClose(false);
    assert(tabState().some((tab) => tab.id === btwTab.id) && useBtwStore.getState().bySeat[SEAT] !== undefined, "Cancel keeps the tab and its answer");
    useUiStore.getState().closeWorkbenchTab(group.id, btwTab.id);
    useBtwStore.getState().answerClose(true);
    assert(tabCalls.cancels.join() === "tab-1", "closing the tab stops the running side question");
    assert(useBtwStore.getState().bySeat[SEAT] === undefined, "closing the tab clears the side question");
    assert(tabState().map((tab) => tab.kind).join() === "seat_chat", "the conversation tab stays");
    assert(useGuildStore.getState().chatByThread === chatBefore, "the chat history is never touched");

    askBtw(SEAT, "And the backoff?");
    openBtwWorkbenchTab(SEAT);
    await tick();
    useUiStore.getState().closeOtherWorkbenchTabs(useUiStore.getState().workbench.groups[0]!.id, `seat:${SEAT}`);
    useBtwStore.getState().answerClose(true);
    assert(useBtwStore.getState().bySeat[SEAT] === undefined && tabCalls.cancels.join() === "tab-1,tab-2", "Close Others on the menu cancels it too");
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
