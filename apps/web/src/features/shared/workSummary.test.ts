import { translate } from "../../i18n/translate";
import type { TranslationKey, TranslationParams } from "../../i18n";
import type { ChatEntry, ChatMessageEntry, ChatToolCallEntry } from "../../services";
import { chatEntryForUi } from "../../services/chatHistory";
import { countWork, describeWork, isSuppressedPeerMessageToolCall, liveBubble, liveStatus, liveStatusText, pendingTurnSince, seatLiveBubble, seatLiveStatus, shouldHideMessageHeader, suppressedPeerMessageToolIds, thinkingHeading, timelineItems, toolCategory, toolTarget } from "./workSummary";

const t = (key: TranslationKey, params?: TranslationParams): string => translate("en", key, params);
const zh = (key: TranslationKey, params?: TranslationParams): string => translate("zh-CN", key, params);

function at(second: number): string {
  return new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
}

let nextId = 0;
const base = (turnId: string, second: number, turnStatus: "streaming" | "completed" = "streaming") => ({
  id: `e${(nextId += 1)}`, createdAt: at(second), turnId, turnStatus, seatId: "seat",
});
const tool = (toolName: string, second: number, status: ChatToolCallEntry["status"] = "succeeded", input = "{}", turnId = "t1"): ChatToolCallEntry => ({
  ...base(turnId, second), kind: "tool_call", toolName, title: toolName, input, output: null, status,
});
const thinking = (text: string, second: number, turnId = "t1"): ChatEntry => ({
  ...base(turnId, second), kind: "thinking", text, updatedAt: at(second),
});
const status = (text: string, second: number, turnId = "t1"): ChatEntry => ({
  ...base(turnId, second), kind: "status", text,
});
const reply = (text: string, second: number, turnId = "t1"): ChatEntry => ({
  ...base(turnId, second), kind: "message", author: "agent", authorLabel: "Claude", text,
});

function expect(condition: boolean, message: string): void {
  if (!condition) throw new Error("workSummary: " + message);
}

export function runWorkSummaryTests(): { passed: number } {
  // Tool names from every harness land in the same few categories.
  const cases: [string, string, string][] = [
    ["Read", "{}", "read"], ["Grep", "{}", "search"], ["Edit", "{}", "edit"], ["Bash", "{}", "command"],
    ["WebSearch", "{}", "web"], ["Task", "{}", "agent"], ["TodoWrite", "{}", "plan"], ["fileChange", "{}", "edit"],
    ["commandExecution", "{\"command\":\"cat a\",\"actions\":[\"read\"]}", "read"],
    ["commandExecution", "{\"command\":\"rg a\",\"actions\":[\"search\",\"listFiles\"]}", "search"],
    ["commandExecution", "{\"command\":\"cargo test\",\"actions\":[\"unknown\"]}", "command"],
    ["webSearch", "{}", "web"], ["mcp__github__search", "{}", "search"], ["github.create_issue", "{}", "tool"],
    ["Read file C:/repo/a.ts", "{}", "read"], ["Run command ls", "{}", "command"], ["mcp__acr_world__world_speak", "{}", "tool"],
  ];
  for (const [toolName, input, expected] of cases) {
    expect(toolCategory({ toolName, input }) === expected, `${toolName} should be ${expected}`);
  }
  // ACP's own kind wins over the title ("File a.txt" is how agy titles a read).
  expect(toolCategory({ toolName: "File a.txt", input: "{}", category: "read" }) === "read", "ACP read kind");
  expect(toolCategory({ toolName: "Run tests", input: "{}", category: "execute" }) === "command", "ACP execute kind");
  expect(toolCategory({ toolName: "update_steps", input: "{}", category: "other" }) === "plan", "ACP other kind falls back to the name");

  // Summaries read like the CLIs' own status lines, with the active kind of work first.
  const counts = { read: 3, command: 2, edit: 1 };
  expect(describeWork(counts, false, t) === "Read 3 files, edited 1 file, ran 2 commands", "done summary");
  expect(describeWork(counts, true, t, "command") === "Running 2 commands, reading 3 files, editing 1 file", "live summary leads with the active work");
  expect(describeWork({ search: 1 }, true, zh) === "正在搜索 1 个模式", "zh-CN live summary");
  expect(thinkingHeading("**Inspecting the parser**\n\nIt reads...\n\n**Planning the fix**\nThen") === "Planning the fix", "latest bold heading");
  // Antigravity streams plain summary paragraphs: use the first sentence of the latest one.
  expect(thinkingHeading("plain words") === "plain words", "a plain paragraph is its own summary");
  expect(thinkingHeading("Evaluating the range. Then more.\n\nComputing the overlap via LCM. Subtracting it.") === "Computing the overlap via LCM.", "latest paragraph, first sentence");
  expect(thinkingHeading("") === null, "hidden thinking has no summary");

  // The live status follows the tail of a running turn.
  expect(liveStatus([thinking("**Reading code**", 1)])?.kind === "thinking", "thinking tail");
  expect(liveStatusText(liveStatus([thinking("**Reading code**", 1)])!, t) === "Thinking: Reading code", "thinking heading in status");
  const running = [reply("Let me look", 1), tool("Read", 2), tool("Read", 3), tool("Bash", 4, "running", '{"command":"cargo test"}')];
  expect(liveStatusText(liveStatus(running)!, t) === "Running 1 command, reading 2 files", "work since the last reply");
  const queuedFollowUp: ChatMessageEntry = {
    id: "q-follow", createdAt: at(5), turnId: "op-queued", turnStatus: "streaming",
    kind: "message", author: "human", authorLabel: "Guild Master", seatId: null, text: "also check B", delivery: "queued",
  };
  const waitingPeer: ChatEntry = {
    ...base("xchg:pending", 6, "completed"), kind: "agent_exchange", direction: "from", delivery: "queued",
    fromSeatId: "other", toSeatId: "seat", peerLabel: "Other", mode: "notify", text: "Later",
  };
  const withPeer = [...running, waitingPeer];
  const group = timelineItems(withPeer, (entry) => entry.id)[1];
  expect(group?.kind === "work" && group.live && liveBubble(withPeer, t)?.toolLabel === "Bash" && !!liveStatus(withPeer),
    "a queued incoming exchange keeps the running work group, status and bubble live");
  const runningWithQueued = [...running, queuedFollowUp];
  expect(liveStatusText(liveStatus(runningWithQueued)!, t) === "Running 1 command, reading 2 files", "trailing queued prompt does not hide live status");
  expect(liveBubble(runningWithQueued, t)?.toolLabel === "Bash", "trailing queued prompt does not hide overhead running tool bubble");
  const queuedTimeline = timelineItems(runningWithQueued, (entry) => entry.id);
  expect(
    queuedTimeline[1]?.kind === "work" && queuedTimeline[1].live && queuedTimeline[2]?.kind === "entry" && queuedTimeline[2].entry.id === "q-follow",
    "trailing queued prompt keeps the active work group live",
  );
  for (const delivery of ["canceled", "failed", "unknown"] as const) {
    const trailing: ChatMessageEntry = { ...queuedFollowUp, id: `q-${delivery}`, delivery, turnStatus: delivery === "unknown" ? "indeterminate" : delivery === "canceled" ? "interrupted" : "failed" };
    const withTrailing = [...running, trailing];
    expect(liveStatusText(liveStatus(withTrailing)!, t) === "Running 1 command, reading 2 files", `trailing ${delivery} follow-up does not hide live status`);
    expect(liveBubble(withTrailing, t)?.toolLabel === "Bash", `trailing ${delivery} follow-up does not hide overhead running tool bubble`);
    const itemsAfter = timelineItems(withTrailing, (entry) => entry.id);
    expect(itemsAfter[1]?.kind === "work" && itemsAfter[1].live, `trailing ${delivery} follow-up keeps the active work group live`);
  }
  expect(liveStatus([...running, reply("Done", 5)])?.kind === "writing", "reply tail");
  const settled = [{ ...tool("Read", 1), turnStatus: "completed" as const }];
  expect(liveStatus(settled) === null, "settled turn has no status");
  const compacting = chatEntryForUi({
    id: "c", seq: 1, seatId: "seat", projectId: "p", threadKey: "seat", turnId: "t1", createdAt: at(1), updatedAt: at(1),
    turnStatus: "streaming", truncated: false, kind: "activity", activity: "compacting",
  });
  expect(liveStatusText(liveStatus([compacting])!, t) === "Compacting context", "compaction status");

  // The CLI's own summary (Claude's task summary) wins while it is set; compaction still shows.
  const summarized = [status("Finding *.txt", 1), tool("Glob", 2), tool("Read", 3, "running")];
  expect(liveStatusText(liveStatus(summarized)!, t) === "Finding *.txt", "native summary wins");
  expect(liveStatus([status("Finding *.txt", 1), compacting])?.kind === "compacting", "compaction beats the summary");
  expect(liveStatus([status("", 1), tool("Read", 2, "running")])?.kind === "working", "a cleared summary falls back");
  expect(liveStatus([status("Old turn", 1, "t0"), tool("Read", 2, "running")])?.kind === "working", "summary of another turn is ignored");
  const summaryItems = timelineItems([...summarized, thinking("hmm", 4)], (entry) => entry.id);
  expect(summaryItems.length === 1 && summaryItems[0]?.kind === "work" && summaryItems[0].summary === "Finding *.txt"
    && summaryItems[0].entries.length === 3, "summary is not a row and rides on the live group");

  // Consecutive work in one turn collapses into one row; lone entries and other turns stay apart.
  const entries = [
    reply("start", 0), thinking("hmm", 1), tool("Read", 2), thinking("more", 3), tool("Edit", 4),
    reply("middle", 5), tool("Bash", 6), reply("end", 7),
    thinking("next turn", 8, "t2"), tool("Read", 9, "running", "{}", "t2"),
  ];
  const items = timelineItems(entries, (entry) => entry.id);
  expect(items.map((item) => item.kind).join(",") === "entry,work,entry,entry,entry,work", "grouping shape");
  const first = items[1];
  expect(first?.kind === "work" && first.entries.length === 4 && first.endedAt === at(5) && !first.live, "first group ends at the next reply");
  const lone = items[3];
  expect(lone?.kind === "entry" && lone.entry.kind === "tool_call" && lone.endedAt === at(7), "single tool stays a plain row");
  const tail = items[5];
  expect(tail?.kind === "work" && tail.live && tail.endedAt === null, "running tail is live");
  const thinkingOnly = timelineItems([thinking("a", 1), reply("b", 3)], (entry) => entry.id);
  expect(thinkingOnly[0]?.kind === "entry" && thinkingOnly[0].endedAt === at(3), "lone thinking keeps its own row and end time");

  // The overhead bubble: a running tool first, then the latest thinking summary, for every CLI.
  expect(toolTarget('{"command":"cargo test -p acr-drivers"}') === "cargo test -p acr-drivers", "command target");
  expect(toolTarget('{"file_path":"a.txt"}') === "a.txt" && toolTarget("{}") === null, "file target, none");
  const bubbleTurn = [
    thinking("**Listing the text files**", 1), tool("Glob", 2, "succeeded", '{"pattern":"*.txt"}'),
    tool("Read", 3, "running", '{"file_path":"a.txt"}'),
  ];
  const toolBubble = liveBubble(bubbleTurn, t);
  expect(toolBubble?.toolLabel === "Read" && toolBubble.text === "a.txt", "running tool wins");
  const thoughtBubble = liveBubble([...bubbleTurn.slice(0, 2), thinking("Checking which file has an o.", 4)], t);
  expect(thoughtBubble?.thinking === true && thoughtBubble.toolLabel === undefined && thoughtBubble.text === "Checking which file has an o.", "otherwise the latest thinking summary");
  const afterTools = liveBubble(bubbleTurn.slice(0, 2), t);
  expect(afterTools?.text === "Listing the text files", "the summary stays while no tool runs");
  expect(liveBubble([thinking("", 1), status("Finding *.txt", 1)], t)?.text === "Finding *.txt", "hidden thinking falls back to the native summary");
  const nativeOverThinking = liveBubble([thinking("**Listing the text files**", 1), status("Finding *.txt", 2), tool("Glob", 3, "succeeded")], t);
  expect(nativeOverThinking?.text === "Finding *.txt" && !nativeOverThinking.thinking, "native summary beats an older thinking heading");
  const writingAfterThinking = liveBubble([thinking("**Listing the text files**", 1), tool("Glob", 2, "succeeded"), reply("Here are the files", 3)], t);
  expect(writingAfterThinking?.text === "Writing a reply" && !writingAfterThinking.thinking, "writing a reply clears the old thinking bubble");
  const podExchange: ChatEntry = {
    id: "ex1", createdAt: at(4), kind: "agent_exchange", direction: "from",
    fromSeatId: "other", toSeatId: "seat", peerLabel: "GPT", mode: "notify", text: "hi",
  };
  expect(seatLiveStatus([], [tool("Read", 2, "running"), podExchange], "seat")?.kind === "working", "pod exchange without seatId does not hide seat live status");
  expect(seatLiveBubble([], [tool("Read", 2, "running", '{"file_path":"a.txt"}'), podExchange], "seat", t)?.toolLabel === "Read", "pod exchange does not hide seat bubble");
  expect(liveBubble([{ ...tool("Read", 1), turnStatus: "completed" as const }], t) === null, "no bubble once the turn ends");

  // Pending-turn indicator fills the quiet gap between delivery and first streaming output.
  const humanSent: ChatMessageEntry = {
    id: "h1", createdAt: at(10), kind: "message", author: "human", authorLabel: "You", seatId: "seat", text: "hi", delivery: "delivered",
  };
  const runningRuntime = {
    activeOperation: {
      opId: "op1", seatId: "seat", clientRequestId: "cr1", kind: "user_prompt" as const, state: "accepted" as const,
      harnessTurnId: null, daemonEpoch: 1, summary: null, createdAt: at(11), terminalAt: null,
    },
    derivedAnimation: "running_turn" as const,
    pendingApprovals: [],
    updatedAt: at(11),
    userPaused: false,
  };
  expect(pendingTurnSince([humanSent], runningRuntime) === at(11), "shows running dots right after delivery before first chunk");
  expect(
    pendingTurnSince([humanSent, { ...humanSent, id: "h-q", delivery: "queued", turnId: "op-q" }], runningRuntime) === at(11),
    "queuing a follow-up during initial response wait keeps running dots visible",
  );
  expect(
    pendingTurnSince([humanSent, { ...humanSent, id: "h-c", delivery: "canceled", turnId: "op-c" }], runningRuntime) === at(11),
    "canceling a queued follow-up during initial response wait keeps running dots visible",
  );
  expect(pendingTurnSince([humanSent, thinking("planning", 12), waitingPeer], runningRuntime) === null,
    "a queued exchange does not add a second live indicator after streaming thinking");
  expect(pendingTurnSince([humanSent, thinking("planning", 12)], runningRuntime) === null, "hides running dots once thinking streams");
  expect(pendingTurnSince([humanSent, thinking("", 12)], runningRuntime) === null, "hides running dots when opaque thinking row is live");
  expect(pendingTurnSince([humanSent, tool("Read", 12, "running")], runningRuntime) === null, "hides running dots while a standalone tool call is actively running");
  expect(pendingTurnSince([humanSent, thinking("", 12), tool("Read", 13, "succeeded")], runningRuntime) === null, "hides running dots when a live WorkGroupCard owns the tail");
  expect(pendingTurnSince([humanSent, tool("Read", 12, "succeeded")], runningRuntime) === at(11), "shows running dots after a standalone settled tool call while the turn keeps running");
  expect(pendingTurnSince([humanSent, reply("Working on it", 12)], runningRuntime) === at(11), "keeps running dots visible after an intermediate streaming reply until the turn completes");
  expect(
    pendingTurnSince(
      [humanSent, reply("Sending note", 12), tool("acr_world.world_message_agent", 13, "running")],
      runningRuntime,
    ) === at(11),
    "keeps running dots visible when a suppressed peer message tool call runs after an intermediate reply",
  );
  expect(
    pendingTurnSince(
      [humanSent, { ...reply("Done", 12), turnStatus: "completed" as const }],
      { ...runningRuntime, activeOperation: null, derivedAnimation: "ready_hot" as const },
    ) === null,
    "hides running dots once the reply and turn complete",
  );
  expect(
    pendingTurnSince(
      [humanSent, reply("Stale streaming reply", 12)],
      { ...runningRuntime, activeOperation: null, derivedAnimation: "ready_hot" as const },
      { kind: "seat" },
    ) === null,
    "hides running dots when runtime already settled to ready_hot before the message row settled",
  );
  expect(
    pendingTurnSince(
      [humanSent, reply("hi", 12)],
      {
        ...runningRuntime,
        activeOperation: { ...runningRuntime.activeOperation, kind: "project_talk" as const },
      },
      { kind: "seat" },
    ) === null,
    "unsettled streaming reply in seat thread does not show running dots when another thread owns the active op",
  );
  expect(
    pendingTurnSince(
      [humanSent, reply("Subagent interim", 12)],
      {
        ...runningRuntime,
        activeOperation: null,
        derivedAnimation: "ready_hot" as const,
        subagents: [{
          childId: "c-bg", parentSeatId: "seat", nativeThreadId: null, depth: 1,
          nickname: "Scout", roleLabel: "research", lifecycleState: "running",
          interactionTier: "direct_native_thread", statusLabel: "", activeTool: null,
          pendingApprovalCount: 0,
        }],
      },
      { kind: "child", childId: "c-bg" },
    ) === at(12),
    "running background subagent keeps running dots visible after an intermediate reply",
  );
  expect(
    pendingTurnSince(
      [humanSent, reply("Subagent done", 12)],
      {
        ...runningRuntime,
        activeOperation: null,
        derivedAnimation: "ready_hot" as const,
        subagents: [{
          childId: "c-bg", parentSeatId: "seat", nativeThreadId: null, depth: 1,
          nickname: "Scout", roleLabel: "research", lifecycleState: "idle",
          interactionTier: "direct_native_thread", statusLabel: "", activeTool: null,
          pendingApprovalCount: 0,
        }],
      },
      { kind: "child", childId: "c-bg" },
    ) === null,
    "idle subagent hides running dots even if its last reply has not yet flipped to completed",
  );
  expect(pendingTurnSince([humanSent], { ...runningRuntime, pendingApprovals: [{} as never] }) === null, "hides running dots while an approval card is pending");
  expect(pendingTurnSince([{ ...humanSent, delivery: "sending" }], null) === at(10), "shows running dots while sending before runtime arrives");
  expect(pendingTurnSince([{ ...humanSent, delivery: "sending" }], { ...runningRuntime, activeOperation: null, derivedAnimation: "idle_sleeping", userPaused: true }) === null, "does not flash running dots while sending to a paused/asleep seat");
  expect(pendingTurnSince([{ ...humanSent, delivery: "sending" }], runningRuntime) === null, "does not flash running dots while sending to a seat already busy with another turn");
  expect(pendingTurnSince([{ ...humanSent, delivery: "queued" }], runningRuntime) === null, "queued prompt never shows running dots");
  expect(pendingTurnSince([{ ...humanSent, delivery: "queued" }], null, { kind: "seat" }, at(10)) === null, "queued prompt ignores pendingSubmittedAt");
  expect(pendingTurnSince([humanSent], null, { kind: "seat" }, at(10)) === at(10), "shows running dots from deterministic pendingSubmittedAt after started ack");
  expect(pendingTurnSince([humanSent], { ...runningRuntime, activeOperation: { ...runningRuntime.activeOperation, state: "failed" as const }, derivedAnimation: "ready_hot" as const }, { kind: "seat" }, at(10)) === null, "hides running dots when active operation failed");
  expect(pendingTurnSince([humanSent], null) === null, "no running dots when idle");
  const projectTalkRuntime = {
    ...runningRuntime,
    activeOperation: { ...runningRuntime.activeOperation, kind: "project_talk" as const },
  };
  expect(pendingTurnSince([humanSent], projectTalkRuntime, { kind: "seat" }) === null, "project_talk op does not trigger pending dots in direct seat chat");
  expect(pendingTurnSince([humanSent], projectTalkRuntime, { kind: "pod", projectId: "pod-1" }) === at(11), "project_talk op triggers pending dots in project talk");
  const childRuntime = {
    ...runningRuntime,
    activeOperation: {
      ...runningRuntime.activeOperation,
      kind: "subagent_direct_turn" as const,
      targetThread: { kind: "child" as const, childId: "c1", nativeThreadId: null },
    },
  };
  expect(pendingTurnSince([humanSent], childRuntime, { kind: "seat" }) === null, "subagent op does not trigger pending dots in lead chat");
  expect(pendingTurnSince([humanSent], childRuntime, { kind: "child", childId: "c1" }) === at(11), "subagent op triggers pending dots in its own thread");
  const waiting = (childId: string | null) => [{ childId } as never];
  expect(pendingTurnSince([humanSent], { ...runningRuntime, pendingApprovals: waiting("c1") }, { kind: "seat" }) === at(11), "a subagent's approval keeps the lead's running dots");
  expect(pendingTurnSince([humanSent], { ...childRuntime, pendingApprovals: waiting(null) }, { kind: "child", childId: "c1" }) === at(11), "a lead approval keeps the subagent's running dots");
  expect(pendingTurnSince([humanSent], { ...projectTalkRuntime, pendingApprovals: waiting(null) }, { kind: "pod", projectId: "pod-1" }) === null, "Project Talk's own approval replaces its running dots");

  // Consecutive messages from the same speaker hide repeated author/timestamp headers even across work rows.
  const m1: ChatMessageEntry = { id: "m1", createdAt: at(10), turnId: "t1", kind: "message", author: "agent", authorLabel: "Gemini", seatId: "seat", text: "First part" };
  const w1 = tool("Read", 12, "succeeded", "{}", "t1");
  const w2 = thinking("checking", 13, "t1");
  const m2: ChatMessageEntry = { id: "m2", createdAt: at(15), turnId: "t1", kind: "message", author: "agent", authorLabel: "Gemini", seatId: "seat", text: "Second part" };
  const m3SameSoon: ChatMessageEntry = { id: "m3", createdAt: at(120), turnId: "t2", kind: "message", author: "agent", authorLabel: "Gemini", seatId: "seat", text: "Follow up" };
  const m4Later: ChatMessageEntry = { id: "m4", createdAt: at(600), turnId: "t3", kind: "message", author: "agent", authorLabel: "Gemini", seatId: "seat", text: "Much later" };
  const mOther: ChatMessageEntry = { id: "m5", createdAt: at(610), turnId: "t4", kind: "message", author: "agent", authorLabel: "Claude", seatId: "seat-c", text: "Hi" };
  const grouped = timelineItems([m1, w1, w2, m2, m3SameSoon, m4Later, mOther], (entry) => entry.id);
  expect(!shouldHideMessageHeader(grouped, 0), "first message shows author header");
  expect(shouldHideMessageHeader(grouped, 2), "same agent in same turn after own work hides repeated header");
  expect(shouldHideMessageHeader(grouped, 3), "same agent within 5 minutes hides repeated header");
  expect(!shouldHideMessageHeader(grouped, 4), "same agent after >5 minutes shows header again");
  expect(!shouldHideMessageHeader(grouped, 5), "different speaker shows header");

  // Delivered/running `world_message_agent` calls are suppressed strictly 1-to-1 when paired with
  // a matching outgoing `agent_exchange` card (preferring stable `inboxId`); failed or unmatched
  // historical calls stay visible.
  const peerMcpWithId: ChatToolCallEntry = {
    ...tool("mcp__acr_world__world_message_agent", 20, "succeeded", '{"to_seat_id":"seat-c","message":"first","mode":"ask"}', "t5"),
    id: "peer-with-id",
    output: '{"inboxId":"inbox-1","toSeatId":"seat-c","mode":"ask"}',
  };
  const peerMcpLegacyAgy: ChatToolCallEntry = {
    ...tool("call_mcp_tool", 21, "succeeded", '{"ServerName":"acr_world","ToolName":"world_message_agent","Arguments":{"to_seat_id":"seat-c","message":"second","mode":"notify"}}', "t5"),
    id: "peer-legacy-agy",
  };
  const peerMcpParsed: ChatToolCallEntry = {
    ...base("t5", 22),
    id: "peer-running",
    kind: "tool_call",
    toolName: "world_message_agent",
    title: "world_message_agent",
    input: "{}",
    output: null,
    status: "running",
    parsedCommand: { kind: "mcp", server: "acr_world", tool: "world_message_agent", isWorld: true, args: [] },
  };
  const peerMcpFailed = tool("acr_world.world_message_agent", 23, "failed", '{"to_seat_id":"missing"}', "t5");
  expect(isSuppressedPeerMessageToolCall(peerMcpWithId), "succeeded Claude MCP peer message is eligible for dedupe");
  expect(isSuppressedPeerMessageToolCall(peerMcpLegacyAgy), "legacy Antigravity call_mcp_tool peer message is eligible for dedupe");
  expect(isSuppressedPeerMessageToolCall(peerMcpParsed), "running world_message_agent call is suppressed");
  expect(!isSuppressedPeerMessageToolCall(peerMcpFailed), "failed peer message stays visible so errors are not hidden");
  const peerExchange1: ChatEntry = {
    id: "xchg:inbox-1:to", createdAt: at(20), kind: "agent_exchange", direction: "to",
    fromSeatId: "seat", toSeatId: "seat-c", peerLabel: "Claude", mode: "ask", text: "first",
  };
  const peerExchange2: ChatEntry = {
    id: "xchg-legacy-2", createdAt: at(21), kind: "agent_exchange", direction: "to",
    fromSeatId: "seat", toSeatId: "seat-c", peerLabel: "Claude", mode: "notify", text: "second",
  };
  const peerTimeline = timelineItems(
    [peerExchange1, peerMcpWithId, peerExchange2, peerMcpLegacyAgy, peerMcpParsed, peerMcpFailed],
    (entry) => entry.id,
  );
  expect(peerTimeline.length === 3, "matched peer MCP calls and running call do not render alongside their exchange cards");
  expect(peerTimeline[0]?.kind === "entry" && peerTimeline[0].entry.id === "xchg:inbox-1:to", "first exchange card stays visible");
  expect(peerTimeline[1]?.kind === "entry" && peerTimeline[1].entry.id === "xchg-legacy-2", "second exchange card stays visible");
  expect(peerTimeline[2]?.kind === "entry" && peerTimeline[2].entry.id === peerMcpFailed.id, "failed peer MCP call stays visible");

  // Regression for P2 #6: two succeeded calls to the SAME seat 60s apart with different bodies,
  // where only the second has an outgoing exchange card -> ONLY the second is suppressed!
  const earlierUnmatched: ChatToolCallEntry = {
    ...tool("mcp__acr_world__world_message_agent", 100, "succeeded", '{"to_seat_id":"seat-c","message":"older note A","mode":"notify"}', "t6"),
    id: "peer-earlier-a",
  };
  const laterMatched: ChatToolCallEntry = {
    ...tool("mcp__acr_world__world_message_agent", 160, "succeeded", '{"to_seat_id":"seat-c","message":"newer note B","mode":"notify"}', "t7"),
    id: "peer-later-b",
  };
  const laterExchange: ChatEntry = {
    id: "xchg-later-b", createdAt: at(160), kind: "agent_exchange", direction: "to",
    fromSeatId: "seat", toSeatId: "seat-c", peerLabel: "Claude", mode: "notify", text: "newer note B",
  };
  const suppressedSameSeat = suppressedPeerMessageToolIds([earlierUnmatched, laterMatched, laterExchange]);
  expect(!suppressedSameSeat.has("peer-earlier-a"), "earlier unmatched call to same seat MUST stay visible");
  expect(suppressedSameSeat.has("peer-later-b"), "matching later call is suppressed 1-to-1");

  // Unparseable target seat (no inboxId, empty input) MUST NOT match an arbitrary outgoing exchange card.
  const unknownTargetCall: ChatToolCallEntry = {
    ...tool("mcp__acr_world__world_message_agent", 160, "succeeded", "{}", "t8"),
    id: "peer-unknown-target",
  };
  expect(
    !suppressedPeerMessageToolIds([unknownTargetCall, laterExchange]).has("peer-unknown-target"),
    "call without resolvable target or inboxId must not be suppressed by an arbitrary exchange card",
  );

  // Explicit inboxId mismatch MUST NOT fall back to heuristic suppression.
  const wrongIdCall: ChatToolCallEntry = {
    ...tool("mcp__acr_world__world_message_agent", 160, "succeeded", '{"to_seat_id":"seat-c","message":"newer note B","mode":"notify"}', "t9"),
    id: "peer-wrong-id",
    output: '{"inboxId":"inbox-different"}',
  };
  expect(
    !suppressedPeerMessageToolIds([wrongIdCall, laterExchange]).has("peer-wrong-id"),
    "call whose inboxId does not match any exchange card stays visible",
  );

  // Ambiguous duplicate fallback (two identical no-ID calls competing for a single card) keeps history visible.
  const dupA: ChatToolCallEntry = {
    ...tool("mcp__acr_world__world_message_agent", 200, "succeeded", '{"to_seat_id":"seat-c","message":"ping","mode":"notify"}', "t10"),
    id: "peer-dup-a",
  };
  const dupB: ChatToolCallEntry = {
    ...tool("mcp__acr_world__world_message_agent", 202, "succeeded", '{"to_seat_id":"seat-c","message":"ping","mode":"notify"}', "t10"),
    id: "peer-dup-b",
  };
  const singlePingCard: ChatEntry = {
    id: "xchg-ping", createdAt: at(201), kind: "agent_exchange", direction: "to",
    fromSeatId: "seat", toSeatId: "seat-c", peerLabel: "Claude", mode: "notify", text: "ping",
  };
  const ambiguous = suppressedPeerMessageToolIds([dupA, dupB, singlePingCard]);
  expect(!ambiguous.has("peer-dup-a") && !ambiguous.has("peer-dup-b"), "ambiguous 2-to-1 fallback preserves history instead of guessing");

  // One Whiteboard post to two agents shows once with both; the same words sent twice stay two cards.
  const toAgent = (id: string, toSeatId: string, postId?: string): ChatEntry => ({
    id, createdAt: at(300), kind: "agent_exchange", direction: "to",
    fromSeatId: "seat", toSeatId, peerLabel: toSeatId, mode: "notify", text: "please read this", postId,
  });
  const between = tool("Read", 300);
  const postTimeline = timelineItems(
    [toAgent("p1-b", "seat-b", "p1"), between, toAgent("p1-c", "seat-c", "p1"), toAgent("p2-b", "seat-b", "p2"), toAgent("old-b", "seat-b"), toAgent("old-c", "seat-c")],
    (entry) => entry.id,
  );
  const cards = postTimeline.map((item) => (item.kind === "entry" ? [item.entry, ...item.copies].map((entry) => entry.id).join("+") : item.key));
  expect(cards.join() === ["p1-b+p1-c", between.id, "p2-b", "old-b", "old-c"].join(), "copies of one post join its first card, and other messages stay apart");
  const incoming = { ...toAgent("p1-in", "seat-b", "p1"), direction: "from" } as ChatEntry;
  expect(timelineItems([incoming, toAgent("p1-c", "seat-c", "p1")], (entry) => entry.id).length === 2, "a received card never joins a sent one");

  // Legacy history without persisted `agent_exchange` cards keeps settled `world_message_agent` visible.
  const legacyPeerTimeline = timelineItems([peerMcpWithId, peerMcpLegacyAgy], (entry) => entry.id);
  expect(legacyPeerTimeline.length === 1 && legacyPeerTimeline[0]?.kind === "work", "legacy peer MCP calls stay visible when no exchange card exists");
  expect(Object.keys(countWork([peerMcpWithId, peerMcpLegacyAgy])).length === 0, "suppressed peer MCP calls do not inflate tool counts");
  return { passed: 11 };
}
