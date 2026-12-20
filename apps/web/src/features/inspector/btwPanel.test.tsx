/** `/btw` composer route, side-question card, and desktop `/btw` workbench tab: runs beside a turn, never enters the chat or the queue. */
import type { BtwStartResult, CampusSnapshot, CommandEntry, SeatInstance } from "@acr/shared-types";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { DaemonClient } from "../../services";
import type { BtwEntry, BtwUpdatedEvent } from "../../stores";
import { askBtw, openBtwWorkbenchTab, useBtwStore, useGuildStore, useUiStore } from "../../stores";
import { getClient, installClient } from "../../stores/guild/support";
import { BtwTabView } from "../workbench/BtwTabPane";
import { useWorkbenchTabMeta } from "../workbench/WorkbenchTabIcon";
import { createInitialWorkbenchState } from "../workbench/workbenchReducer";
import { activeWorkbenchTab } from "../workbench/workbenchSelectors";
import type { WorkbenchTab } from "../workbench/workbenchTypes";
import { BtwCard } from "./BtwPanel";
import type { CommandMatch } from "./composer/composerModel";
import { btwQuestionFor, seatSupportsBtw } from "./composer/composerModel";

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`btwPanel: ${message}`);
}

const SEAT = "seat-btw-ui";
const noop = (): void => undefined;
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
const command = (commandId: string): CommandEntry => ({ commandId, nativeSpelling: "/btw", displayName: "/btw" }) as CommandEntry;
const match = (commandId: string, args: string): CommandMatch => ({ kind: "match", entry: command(commandId), args, catalogRevision: 1 });

const entry = (patch: Partial<BtwEntry>): BtwEntry => ({
  btwId: "b1",
  seatId: SEAT,
  question: "Where is the retry limit set?",
  phase: "streaming",
  text: "",
  toolActivities: [],
  error: null,
  forkedFromSession: true,
  open: true,
  requestSeq: 1,
  ...patch,
});

const render = (value: BtwEntry): string =>
  renderToStaticMarkup(<BtwCard entry={value} seatName="Grok" onAsk={noop} onStop={noop} onDismiss={noop} />);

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
      !seatSupportsBtw("grok") && !seatSupportsBtw("byok") && !seatSupportsBtw(null),
    "only Codex, Claude Code, and ACP seats support /btw",
  );
  assert(
    btwQuestionFor("/btw why", null, { ...on, harness: "grok" }) === null &&
      btwQuestionFor("/btw why", match("btw", "why"), { ...on, harness: "byok" }) === null &&
      btwQuestionFor("/btw why", null, { ...on, harness: "codex" }) === "why",
    "btwQuestionFor rejects Grok and BYOK harnesses",
  );
  passed += 1;

  // The card: header pills, tool activity, streamed Markdown, and the right controls per phase.
  const streaming = render(entry({ text: "Default retries: **3**", toolActivities: ["Read src/config.ts"] }));
  assert(streaming.includes("/btw") && streaming.includes("Read-only fork") && streaming.includes("Answering"), "streaming header shows the badge, fork context, and status");
  assert(streaming.includes("Read src/config.ts") && streaming.includes("<strong") && streaming.includes("max-h-56"), "tool pills and a bounded Markdown answer render");
  assert(streaming.includes("Stop") && streaming.includes("Copy answer") && streaming.includes("Dismiss side question"), "Stop, Copy, and Dismiss are offered while streaming");
  assert(!streaming.includes("Ask a read-only side question"), "no follow-up field while the answer streams");
  assert(
    streaming.includes('role="log"') && streaming.includes("rounded-br-md border-2 border-sky/60 bg-sky/10") && streaming.includes("rounded-bl-md border-2 border-gold/50 bg-parchment-elevated"),
    "the card reuses the regular chat bubbles inside a log, so every theme styles them like the conversation",
  );
  assert(!streaming.includes("italic") && !streaming.includes("line-clamp-2") && streaming.includes("Guild Master") && streaming.includes(">Grok<"), "the question is a plain user bubble under the user's name, the answer under the seat's");
  const starting = render(entry({ phase: "starting", text: "" }));
  assert(starting.includes("rounded-bl-md") && starting.includes('role="status"') && starting.includes("Starting"), "the assistant bubble waits with a loader before the first token");
  const done = render(entry({ phase: "completed", text: "Done.", forkedFromSession: false }));
  assert(done.includes("Fresh read-only") && done.includes("Ask a read-only side question") && !done.includes(">Stop<"), "a settled answer offers a follow-up and no Stop");
  const idle = render(entry({ btwId: null, phase: "idle", question: "", forkedFromSession: null }));
  assert(idle.includes("Ask a read-only side question") && !idle.includes("Copy answer") && !idle.includes("Read-only fork"), "an idle card is just the ask field");
  const failed = render(entry({ phase: "failed", error: "Seat is offline" }));
  assert(failed.includes("role=\"alert\"") && failed.includes("Seat is offline") && failed.includes(">Error<"), "a failed side question shows its error");
  const cancelled = render(entry({ phase: "cancelled", text: "Partial" }));
  assert(cancelled.includes("Cancelled") && cancelled.includes("Copy answer"), "a stopped answer keeps its partial text");
  passed += 1;

  // Sending `/btw` while the seat's turn runs: an immediate side question, no turn, no chat entry.
  const calls = { starts: [] as string[], submits: 0, invokes: 0 };
  const client = {
    subscribe: () => () => undefined,
    dispose: () => undefined,
    startBtwQuestion: (_seatId: string, prompt: string): Promise<BtwStartResult> => {
      calls.starts.push(prompt);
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
    assert(card?.phase === "completed" && card.text === "It retries three times.", "the daemon event reaches the card through the client event switch");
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
  };
  const guildBefore = useGuildStore.getState();
  const uiBefore = useUiStore.getState();
  installClient(tabClient as unknown as DaemonClient, () => undefined);
  const seat = { seatId: SEAT, projectId: "pod-btw", displayName: "Grok", canonicalModelFamily: "grok", seatRole: "lead", lifecycleState: "active" } as unknown as SeatInstance;
  useGuildStore.setState({
    capabilities: { ...guildBefore.capabilities, btwQuestion: true },
    snapshot: { seats: [seat], runtimes: [], projects: [] } as unknown as CampusSnapshot,
  });
  const tabState = (): WorkbenchTab[] => useUiStore.getState().workbench.groups.flatMap((group) => group.tabs);
  try {
    useUiStore.setState({ workbenchHosted: false, workbench: createInitialWorkbenchState() });
    assert(!openBtwWorkbenchTab(SEAT) && tabState().length === 0, "the Pocket Companion keeps its card: no workbench tab");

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
    assert(live?.phase === "streaming" && live.text === "Retries: **3**", "the answer streams into the seat's entry");
    const pane = renderToStaticMarkup(
      <BtwTabView seat={seat} entry={live} canAsk onAsk={noop} onStop={noop} onOpenConversation={noop} onClose={noop} />,
    );
    assert(pane.includes("/btw") && pane.includes("Grok") && pane.includes("Read-only fork") && pane.includes("Answering"), "the tab header shows the seat, badge, context, and status");
    assert(pane.includes("Open conversation") && pane.includes(">Stop<") && pane.includes("Copy answer") && pane.includes("Dismiss side question"), "Open conversation, Stop, Copy, and Close sit in the header");
    assert(!pane.includes("<blockquote") && !pane.includes("italic") && pane.includes('role="log"'), "no quote styling: the tab renders a regular conversation log");
    const userBubble = pane.indexOf("rounded-br-md border-2 border-sky/60 bg-sky/10");
    const questionAt = pane.indexOf("Where is the retry limit set?");
    const toolsAt = pane.indexOf("Read src/config.ts");
    const answerBubble = pane.indexOf("rounded-bl-md border-2 border-gold/50 bg-parchment-elevated");
    assert(userBubble >= 0 && questionAt > userBubble && pane.includes("items-end gap-1 self-end"), "the question sits in the right-aligned user bubble");
    assert(toolsAt > questionAt && answerBubble > toolsAt && pane.indexOf("<strong") > answerBubble && pane.includes("items-start gap-1 self-start"), "the seat's turn shows its tool chips, then the Markdown answer in the left-aligned bubble");
    assert(!pane.includes("max-h-56") && !pane.includes("line-clamp-2"), "the tab answer is not squeezed into the card's bounded column");
    assert(pane.includes("Ask a read-only side question"), "a follow-up field is docked at the bottom");
    const empty = renderToStaticMarkup(<BtwTabView seat={seat} entry={null} canAsk onAsk={noop} onStop={noop} onOpenConversation={noop} onClose={noop} />);
    assert(empty.includes("Ask Grok a side question") && !empty.includes(">Stop<") && !empty.includes("Copy answer"), "a fresh tab invites the first side question");
    const failedPane = renderToStaticMarkup(
      <BtwTabView seat={seat} entry={entry({ phase: "failed", error: "Seat is offline", text: "" })} canAsk onAsk={noop} onStop={noop} onOpenConversation={noop} onClose={noop} />,
    );
    assert(failedPane.includes("role=\"alert\"") && failedPane.includes("Seat is offline") && failedPane.includes(">Error<"), "a failed side question shows its error callout");
    const label = renderToStaticMarkup(<TabLabel tab={btwTab} />);
    assert(label.includes("/btw · Grok"), "the tab reads /btw · <seat>");

    const chatBefore = useGuildStore.getState().chatByThread;
    const group = useUiStore.getState().workbench.groups[0]!;
    useUiStore.getState().closeWorkbenchTab(group.id, btwTab.id);
    assert(tabCalls.cancels.join() === "tab-1", "closing the tab stops the running side question");
    assert(useBtwStore.getState().bySeat[SEAT] === undefined, "closing the tab clears the side question");
    assert(tabState().map((tab) => tab.kind).join() === "seat_chat", "the conversation tab stays");
    assert(useGuildStore.getState().chatByThread === chatBefore, "the chat history is never touched");

    askBtw(SEAT, "And the backoff?");
    openBtwWorkbenchTab(SEAT);
    await tick();
    useUiStore.getState().closeOtherWorkbenchTabs(useUiStore.getState().workbench.groups[0]!.id, `seat:${SEAT}`);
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
