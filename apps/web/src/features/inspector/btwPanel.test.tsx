/** `/btw` composer route and side-question card: runs beside a turn, never enters the chat or the queue. */
import type { BtwStartResult, CommandEntry } from "@acr/shared-types";
import { renderToStaticMarkup } from "react-dom/server";

import type { DaemonClient } from "../../services";
import type { BtwEntry, BtwUpdatedEvent } from "../../stores";
import { askBtw, useBtwStore, useGuildStore } from "../../stores";
import { getClient, installClient } from "../../stores/guild/support";
import { BtwCard } from "./BtwPanel";
import type { CommandMatch } from "./composer/composerModel";
import { btwQuestionFor } from "./composer/composerModel";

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
  renderToStaticMarkup(<BtwCard entry={value} onAsk={noop} onStop={noop} onDismiss={noop} />);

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
  passed += 1;

  // The card: header pills, tool activity, streamed Markdown, and the right controls per phase.
  const streaming = render(entry({ text: "Default retries: **3**", toolActivities: ["Read src/config.ts"] }));
  assert(streaming.includes("/btw") && streaming.includes("Read-only fork") && streaming.includes("Answering"), "streaming header shows the badge, fork context, and status");
  assert(streaming.includes("Read src/config.ts") && streaming.includes("<strong") && streaming.includes("max-h-56"), "tool pills and a bounded Markdown answer render");
  assert(streaming.includes("Stop") && streaming.includes("Copy answer") && streaming.includes("Dismiss side question"), "Stop, Copy, and Dismiss are offered while streaming");
  assert(!streaming.includes("Ask a read-only side question"), "no follow-up field while the answer streams");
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
  return { passed };
}
