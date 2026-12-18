/** What counts as news between two snapshots, and which notices are switched off. */
import type { ApprovalRecord, AuthState, CampusSnapshot, CompanionCampusSnapshot, HarnessKind, OperationKind, OperationRecord, SeatRuntimeSnapshot, SubagentSummary } from "@acr/shared-types";

import { NOTICE_KINDS, isNoticeOn, isReplyAlertOn, parseNoticesOff, parseReplyAlertsOn, setReplyAlertOn } from "../../stores/noticeChoices";
import { useGuildStore, useUiStore } from "../../stores";
import { usePocketStore } from "../companion/pocketStore";
import { adaptCompanionSnapshot, isSummaryOperation } from "../../services/companionSnapshot";
import { createDemoWorld } from "../../services/demo/world";
import { POD_ART, POD_CORE, SEAT_CLAUDE, SEAT_GPT } from "../../services/demo/constants";
import { childThreadKey, podThreadKey, seatThreadKey } from "../../services/threadKeys";
import { mentionNoticeTitle } from "./mentionNoticeTitle";
import { noticeFromEvent, noticesBetween, rememberNotice, startedByUser, whiteboardMentionNotices } from "./noticeDiff";
import {
  clearPendingNoticeClick,
  enqueueOrNavigateNoticeClick,
  finishedSubagentThreadKeys,
  flushPendingNoticeClick,
  isNoticeNavigationReady,
  isSeatTurnRunning,
  isThreadTurnActive,
  navigateToNoticeTarget,
  resolveTurnEndFallback,
  turnNoticeTarget,
} from "./useDesktopNotices";

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`noticeDiff.test: ${message}`);
}

const op = (opId: string, kind: OperationKind = "user_prompt", patch: Partial<OperationRecord> = {}): OperationRecord => ({ opId, kind, state: "accepted", terminalAt: null, ...patch }) as OperationRecord;
const approval = (approvalId: string, patch: Partial<ApprovalRecord> = {}): ApprovalRecord => ({ approvalId, title: `Run ${approvalId}`, state: "pending", ...patch }) as ApprovalRecord;
const runtime = (seatId: string, patch: Partial<SeatRuntimeSnapshot> = {}): SeatRuntimeSnapshot =>
  ({ seatId, activeOperation: null, pendingApprovals: [], authState: { kind: "ok" }, ...patch }) as SeatRuntimeSnapshot;
const snapshot = (runtimes: SeatRuntimeSnapshot[], daemonEpoch = 1): CampusSnapshot =>
  ({ daemonEpoch, runtimes, seats: runtimes.map(({ seatId }) => ({ seatId, harness: (seatId.startsWith("c") ? "codex" : "claude_code") as HarnessKind })) }) as unknown as CampusSnapshot;

export function runNoticeDiffTests(): { passed: number } {
  let passed = 0;

  {
    const before = snapshot([runtime("a", { pendingApprovals: [approval("1")] })]);
    const after = snapshot([
      runtime("a", {
        pendingApprovals: [approval("1"), approval("2"), approval("3", { state: "decided" }), approval("4", { questions: [{ prompt: "Which branch?" }] as ApprovalRecord["questions"] })],
      }),
    ]);
    const events = noticesBetween(before, after);
    assert(events.map(({ key }) => key).join() === "approval:2,approval:4", "only new, open requests");
    assert(events[0]?.kind === "approval" && events[0].text === "Run 2" && events[0].approvalId === "2", "an approval carries its title and approvalId");
    assert(events[1]?.kind === "question" && events[1].text === "Which branch?" && events[1].approvalId === "4", "a question carries its words and approvalId");
    passed += 1;
  }

  {
    const before = snapshot([runtime("a", { activeOperation: op("x") }), runtime("b", { activeOperation: op("y", "agent_wake") }), runtime("c", { activeOperation: op("z") })]);
    const after = snapshot([runtime("a"), runtime("b", { activeOperation: op("y2") }), runtime("c", { activeOperation: op("z", "user_prompt", { state: "failed", terminalAt: "2026-01-01T00:00:00Z" }) })]);
    const ended = noticesBetween(before, after).flatMap((event) => (event.kind === "turn_ended" ? [event] : []));
    assert(ended.map(({ operation }) => operation.opId).join() === "x,y,z", "gone, replaced and terminal turns have ended");
    assert(ended[2]?.operation.state === "failed", "the terminal record wins over the running one");
    assert(noticesBetween(after, after).length === 0 && noticesBetween(after, snapshot([runtime("c", { activeOperation: null })])).length === 0, "an ended turn is not reported again");
    assert(startedByUser(op("x")) && !startedByUser(op("y", "agent_wake")), "agents' own turns are told apart");
    passed += 1;
  }

  {
    const limit: AuthState = { kind: "rate_limited", bucket: "5h", resetAt: "2026-01-01T05:00:00Z" };
    const before = snapshot([runtime("c1"), runtime("c2"), runtime("a1")]);
    const after = snapshot([runtime("c1", { authState: limit }), runtime("c2", { authState: limit }), runtime("a1", { authState: limit })]);
    const events = noticesBetween(before, after);
    assert(events.length === 2 && events.every((event) => event.kind === "cli_limit"), "one notice per CLI, not per agent");
    assert(noticesBetween(after, after).length === 0, "a limit that stays is not news");
    passed += 1;
  }

  {
    const before = snapshot([runtime("a", { activeOperation: op("x") })]);
    assert(noticesBetween(null, before).length === 0, "the first picture is where counting starts");
    assert(noticesBetween(before, snapshot([runtime("a", { pendingApprovals: [approval("1")] })], 2)).length === 0, "nothing is reported across a restart");
    assert(noticesBetween(before, snapshot([runtime("a", { activeOperation: op("x") }), runtime("new", { pendingApprovals: [approval("9")] })])).length === 0, "an agent seen for the first time brings no old news");
    passed += 1;
  }

  {
    assert(!isNoticeOn("mention") && isNoticeOn("approval"), "a fresh store defaults only mentions off");
    assert(parseNoticesOff(null).join() === "mention" && parseNoticesOff("{").join() === "mention", "missing or unreadable storage uses defaults");
    assert(parseNoticesOff("[]").length === 0, "a saved all-on choice is preserved");
    assert(parseNoticesOff('["mention"]').join() === "mention", "a saved mention opt-out is preserved");
    assert(parseNoticesOff('["turn_finished","unknown"]').join() === "turn_finished", "unknown names are dropped");
    assert(parseNoticesOff(JSON.stringify(NOTICE_KINDS)).length === NOTICE_KINDS.length, "all can be off");
    passed += 1;
  }

  {
    const { snapshot: campus, whiteboards } = createDemoWorld("en");
    const seen = new Set<string>();
    const message = { kind: "agent_message", fromSeatId: SEAT_CLAUDE, toSeatId: SEAT_GPT,
      mode: "mention", inboxId: "inbox-1", preview: "First line\nSecond line" } as const;
    const mention = noticeFromEvent(message, campus);
    assert(mention?.kind === "mention" && mention.seatId === SEAT_GPT && mentionNoticeTitle(mention, "en") === "Claude mentioned GPT" && mention.text === "First line", "agent mention names both sides, target seatId, and carries the first line");
    assert(noticeFromEvent({ ...message, fromSeatId: "human" }, campus) === null, "the person’s mention stays quiet");
    assert(rememberNotice(seen, "inbox:inbox-1") && !rememberNotice(seen, "inbox:inbox-1"), "inbox retries notify once");
    assert(noticeFromEvent({ ...message, mode: "notify" }, campus) === null, "other agent messages stay quiet");
    assert(noticeFromEvent({ ...message, preview: "a".repeat(150) }, campus)?.kind === "mention", "long mentions remain eligible");

    const board = whiteboards[POD_CORE]!;
    const post = { ...board.guildPosts[0]!, postId: "fresh", authorSeatId: SEAT_CLAUDE, authorLabel: "Claude", mentionSeatIds: [SEAT_GPT, SEAT_CLAUDE], contentMd: "Board line\nMore" };
    const current = { ...board, guildPosts: [...board.guildPosts, post, post] };
    const hits = whiteboardMentionNotices(board, current, campus);
    assert(hits.length === 1 && hits[0]?.text === "Board line" && hits[0]?.projectId === POD_CORE, "one board notice per post with projectId even with multiple recipients or copies");
    const boardHit = hits[0];
    assert(boardHit !== undefined && mentionNoticeTitle(boardHit, "zh-CN") === "Claude 提到了 GPT和Claude", "one localized title lists the recipients");
    assert(boardHit !== undefined && mentionNoticeTitle({ ...boardHit, targets: ["A", "B", "C", "D", "E"] }, "en").endsWith(" +2"), "long lists show three names and the rest as a count");
    assert(whiteboardMentionNotices(board, { ...board, guildPosts: [{ ...post, authorSeatId: null }] }, campus).length === 0, "a whiteboard post written by the person stays quiet");
    assert(whiteboardMentionNotices(current, { ...current }, campus).length === 0, "refresh does not replay a notice");
    assert(whiteboardMentionNotices(undefined, current, campus).length === 0, "old posts stay quiet during hydration");
    assert(whiteboardMentionNotices(board, { ...current, projectId: POD_ART }, campus).length === 0, "mentions require a seat in this project");
    passed += 1;
  }

  {
    const campus = snapshot([runtime("a")]);
    const launch = { kind: "harness_launch_rejected", daemonEpoch: campus.daemonEpoch, seatId: "a",
      rejection: { code: "OWN_WRITER_LEASE_HELD", message: "Previous writer" } } as const;
    const event = noticeFromEvent(launch, campus);
    assert(event?.kind === "turn_failed" && event.seatId === "a" && event.rejection.code === "OWN_WRITER_LEASE_HELD", "a launch rejection notifies even without an active turn");
    assert(noticeFromEvent({ ...launch, daemonEpoch: 99 }, campus) === null, "old daemon launches stay quiet");
    passed += 1;
  }

  {
    assert(parseReplyAlertsOn(null) === true && parseReplyAlertsOn("on") === true && parseReplyAlertsOn("other") === true, "reply alerts default on");
    assert(parseReplyAlertsOn("off") === false, "stored off disables reply alerts");
    const prior = isReplyAlertOn();
    assert(setReplyAlertOn(false) === false && !isReplyAlertOn(), "setReplyAlertOn(false) turns alerts off");
    assert(setReplyAlertOn(true) === true && isReplyAlertOn(), "setReplyAlertOn(true) turns alerts back on");
    setReplyAlertOn(prior);

    const { snapshot: demo } = createDemoWorld("en");
    const runningChild: SubagentSummary = {
      childId: "c-run",
      parentSeatId: SEAT_GPT,
      nativeThreadId: null,
      nickname: "Scout",
      roleLabel: "research",
      interactionTier: "steer_via_lead",
      depth: 1,
      statusLabel: "Running",
      activeTool: null,
      lifecycleState: "running",
      pendingApprovalCount: 0,
    };
    const idleChild: SubagentSummary = {
      ...runningChild,
      childId: "c-idle",
      statusLabel: "Idle",
      lifecycleState: "idle",
    };
    const midTurn: CampusSnapshot = {
      ...demo,
      projects: demo.projects.map((pod) => (pod.id === POD_CORE ? { ...pod, coordinatorSeatId: SEAT_GPT } : pod)),
      runtimes: demo.runtimes.map((rt) =>
        rt.seatId === SEAT_GPT
          ? { ...rt, activeOperation: op("op-1"), derivedAnimation: "running_turn", subagents: [runningChild, idleChild] }
          : { ...rt, activeOperation: null, derivedAnimation: "idle_sleeping", subagents: [] },
      ),
    };
    assert(isSeatTurnRunning(midTurn, SEAT_GPT), "running lead seat defers mid-turn reply alerts");
    assert(!isSeatTurnRunning(midTurn, SEAT_CLAUDE), "idle lead seat is not running");
    assert(isThreadTurnActive(midTurn, seatThreadKey(SEAT_GPT)), "lead thread active while turn runs");
    assert(isThreadTurnActive(midTurn, podThreadKey(POD_CORE)), "project talk active while coordinator runs");
    assert(isThreadTurnActive(midTurn, childThreadKey(SEAT_GPT, "c-run")), "running subagent thread is active");
    assert(!isThreadTurnActive(midTurn, childThreadKey(SEAT_GPT, "c-idle")), "idle subagent thread is inactive");

    const afterTurn: CampusSnapshot = {
      ...midTurn,
      runtimes: midTurn.runtimes.map((rt) =>
        rt.seatId === SEAT_GPT
          ? {
              ...rt,
              activeOperation: null,
              derivedAnimation: "idle_sleeping",
              subagents: [{ ...runningChild, lifecycleState: "idle", statusLabel: "Idle" }, idleChild],
            }
          : rt,
      ),
    };
    const finishedChildren = finishedSubagentThreadKeys(midTurn, afterTurn);
    assert(
      finishedChildren.length === 1 && finishedChildren[0] === childThreadKey(SEAT_GPT, "c-run"),
      "detects running-to-idle subagent completion without re-firing already idle children",
    );
    assert(!isThreadTurnActive(afterTurn, seatThreadKey(SEAT_GPT)), "lead thread inactive after turn ends");
    passed += 1;
  }

  // Click-to-jump routing across desktop and mobile Pocket Companion layouts.
  {
    const prevUi = useUiStore.getState();
    const prevGuildMode = useGuildStore.getState().transportMode;
    const prevPocketTarget = usePocketStore.getState().chatTarget;
    const prevWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    try {
      // Desktop mode
      useUiStore.setState({ workbenchHosted: false, inspectorOpen: false, selectedSeatId: null, selectedChildId: null, focusedApprovalId: null, projectTalkPodId: null, whiteboardPodId: null, statsOpen: false });
      useGuildStore.setState({ transportMode: "tauri" });

      assert(navigateToNoticeTarget({ kind: "approval", seatId: SEAT_GPT, approvalId: "apr-77", threadKey: seatThreadKey(SEAT_GPT) }), "desktop approval click navigates");
      assert(useUiStore.getState().inspectorOpen && useUiStore.getState().selectedSeatId === SEAT_GPT && useUiStore.getState().focusedApprovalId === "apr-77", "desktop approval opens inspector chat focused on approval");

      assert(navigateToNoticeTarget({ kind: "turn_finished", seatId: SEAT_GPT, threadKey: childThreadKey(SEAT_GPT, "child-9") }), "desktop subagent click navigates");
      assert(useUiStore.getState().selectedSeatId === SEAT_GPT && useUiStore.getState().selectedChildId === "child-9", "desktop subagent click focuses child thread");

      assert(navigateToNoticeTarget({ kind: "mention", threadKey: `whiteboard:${POD_CORE}` }), "desktop whiteboard mention navigates");
      assert(useUiStore.getState().whiteboardPodId === POD_CORE, "desktop whiteboard mention opens pod whiteboard");

      assert(navigateToNoticeTarget({ kind: "long_chain", threadKey: podThreadKey(POD_CORE) }), "desktop long_chain click navigates");
      assert(useUiStore.getState().projectTalkPodId === POD_CORE, "desktop long_chain opens project talk");

      assert(navigateToNoticeTarget({ kind: "cli_limit" }), "desktop cli_limit navigates");
      assert(useUiStore.getState().statsOpen && useUiStore.getState().statsTab === "quotas", "desktop cli_limit opens quotas stats");

      assert(!navigateToNoticeTarget({ kind: "turn_finished" }), "test notice without routing target is a safe no-op");

      // Pocket Companion mobile layout (<640px)
      Object.defineProperty(globalThis, "window", { value: { innerWidth: 390 }, configurable: true, writable: true });
      useGuildStore.setState({ transportMode: "companion" });
      useUiStore.setState({ workbenchHosted: false, mobileTab: "squad" });

      assert(navigateToNoticeTarget({ kind: "approval", seatId: SEAT_GPT, approvalId: "apr-88" }), "pocket phone approval navigates");
      assert(useUiStore.getState().mobileTab === "approvals", "pocket phone approval jumps to Approvals tab");

      assert(navigateToNoticeTarget({ kind: "turn_finished", seatId: SEAT_CLAUDE, threadKey: childThreadKey(SEAT_CLAUDE, "c-2") }), "pocket phone subagent navigates");
      const pocketTarget = usePocketStore.getState().chatTarget;
      assert(
        useUiStore.getState().mobileTab === "chat" &&
          pocketTarget?.kind === "child" &&
          pocketTarget.seatId === SEAT_CLAUDE &&
          pocketTarget.childId === "c-2",
        "pocket phone subagent jumps to Chat tab targeting child",
      );

      // Turn-operation routing: project_talk -> Project Talk, child targetThread -> child thread, lead -> seat thread.
      const podTarget = turnNoticeTarget(SEAT_GPT, POD_CORE, op("op-talk", "project_talk"));
      assert(
        podTarget.threadKey === podThreadKey(POD_CORE) && podTarget.seatId === undefined,
        "project_talk operation routes to podThreadKey",
      );
      const childDirectTarget = turnNoticeTarget(
        SEAT_GPT,
        POD_CORE,
        op("op-child-direct", "subagent_direct_turn", {
          targetThread: { kind: "child", childId: "child-42", nativeThreadId: null },
        }),
      );
      assert(
        childDirectTarget.seatId === SEAT_GPT && childDirectTarget.threadKey === childThreadKey(SEAT_GPT, "child-42"),
        "subagent_direct_turn routes to childThreadKey",
      );
      const childSteerTarget = turnNoticeTarget(
        SEAT_CLAUDE,
        POD_CORE,
        op("op-child-steer", "subagent_relay_steer", {
          targetThread: { kind: "child", childId: "child-7", nativeThreadId: "native-7" },
        }),
      );
      assert(
        childSteerTarget.seatId === SEAT_CLAUDE && childSteerTarget.threadKey === childThreadKey(SEAT_CLAUDE, "child-7"),
        "subagent_relay_steer routes to childThreadKey",
      );
      const leadTarget = turnNoticeTarget(SEAT_GPT, POD_CORE, op("op-lead", "user_prompt", { targetThread: { kind: "lead" } }));
      assert(
        leadTarget.seatId === SEAT_GPT && leadTarget.threadKey === seatThreadKey(SEAT_GPT),
        "lead turn falls back to seatThreadKey",
      );

      // Clicking notifications produced from turnNoticeTarget navigates to the originating conversation on desktop and mobile.
      useGuildStore.setState({ transportMode: "tauri" });
      useUiStore.setState({ projectTalkPodId: null, selectedSeatId: null, selectedChildId: null });
      assert(navigateToNoticeTarget({ kind: "turn_finished", ...podTarget }), "desktop project_talk turn notice navigates");
      assert(useUiStore.getState().projectTalkPodId === POD_CORE, "desktop project_talk turn click opens Project Talk");

      assert(navigateToNoticeTarget({ kind: "turn_finished", ...childDirectTarget }), "desktop child turn notice navigates");
      assert(
        useUiStore.getState().selectedSeatId === SEAT_GPT && useUiStore.getState().selectedChildId === "child-42",
        "desktop child turn click opens originating child conversation",
      );

      useGuildStore.setState({ transportMode: "companion" });
      useUiStore.setState({ workbenchHosted: false, mobileTab: "squad" });
      assert(navigateToNoticeTarget({ kind: "turn_finished", ...podTarget }), "pocket project_talk turn notice navigates");
      const pocketPodTarget = usePocketStore.getState().chatTarget;
      assert(
        useUiStore.getState().mobileTab === "chat" && pocketPodTarget?.kind === "pod" && pocketPodTarget.projectId === POD_CORE,
        "pocket project_talk turn click opens Project Talk in Chat tab",
      );

      assert(navigateToNoticeTarget({ kind: "turn_failed", ...childSteerTarget }), "pocket child turn failure navigates");
      const pocketChildTarget = usePocketStore.getState().chatTarget;
      assert(
        useUiStore.getState().mobileTab === "chat" &&
          pocketChildTarget?.kind === "child" &&
          pocketChildTarget.seatId === SEAT_CLAUDE &&
          pocketChildTarget.childId === "child-7",
        "pocket child turn failure opens originating child conversation",
      );
    } finally {
      if (prevWindow) {
        Object.defineProperty(globalThis, "window", prevWindow);
      } else {
        delete (globalThis as { window?: unknown }).window;
      }
      useGuildStore.setState({ transportMode: prevGuildMode });
      usePocketStore.getState().setChatTarget(prevPocketTarget);
      useUiStore.setState({
        workbenchHosted: prevUi.workbenchHosted,
        inspectorOpen: prevUi.inspectorOpen,
        selectedSeatId: prevUi.selectedSeatId,
        selectedChildId: prevUi.selectedChildId,
        focusedApprovalId: prevUi.focusedApprovalId,
        projectTalkPodId: prevUi.projectTalkPodId,
        whiteboardPodId: prevUi.whiteboardPodId,
        statsOpen: prevUi.statsOpen,
        statsTab: prevUi.statsTab,
        mobileTab: prevUi.mobileTab,
      });
    }
    passed += 1;
  }

  // Summary-only Pocket Companion sessions: unique summary opIds, explicit settled outcomes, and Project Talk routing.
  {
    const { snapshot: demo } = createDemoWorld("en");
    const seat = demo.seats.find((s) => s.seatId === SEAT_GPT)!;
    const project = demo.projects.find((p) => p.id === seat.projectId)!;
    const makeSummarySnapshot = (
      patch: Partial<
        Pick<
          CompanionCampusSnapshot["seats"][number],
          "activeTurnId" | "lastTurnId" | "lastTurnOutcome" | "liveTurnKind" | "liveTurnThreadKey"
        >
      >,
    ): CampusSnapshot => {
      const raw: CompanionCampusSnapshot = {
        daemonEpoch: 7,
        desktopAccess: false,
        projects: [
          {
            id: project.id,
            defaultApprovalMode: project.defaultApprovalMode,
            trusted: project.trusted,
            name: project.name,
            accentColor: project.accentColor,
            shapeGlyph: project.shapeGlyph,
            collaborationMode: project.collaborationMode,
            agentWakes: project.agentWakes,
            agentTurnsPerMinute: project.agentTurnsPerMinute,
            useWorktrees: project.useWorktrees,
            coordinatorSeatId: project.coordinatorSeatId,
            policyRevision: project.policyRevision,
          },
        ],
        seats: [{ ...seat, activeTurnId: null, ...patch }],
        pendingApprovals: [],
        generatedAt: "2026-12-18T00:00:00.000Z",
      };
      return adaptCompanionSnapshot(raw);
    };

    const running1 = makeSummarySnapshot({ activeTurnId: "turn-101" });
    const idle1 = makeSummarySnapshot({ activeTurnId: null, lastTurnId: "turn-101", lastTurnOutcome: "completed" });
    const running2 = makeSummarySnapshot({
      activeTurnId: "turn-102",
      liveTurnKind: "project_talk",
      liveTurnThreadKey: podThreadKey(project.id),
    });
    const idle2 = makeSummarySnapshot({ activeTurnId: null, lastTurnId: "turn-102", lastTurnOutcome: "completed" });

    const activeOp1 = running1.runtimes[0]?.activeOperation;
    if (!activeOp1) throw new Error("noticeDiff.test: expected summary activeOperation");
    assert(
      activeOp1.opId.length > 0 && isSummaryOperation(activeOp1),
      "summary operation carries a stable non-empty opId derived from activeTurnId",
    );

    const activeOp2 = running2.runtimes[0]?.activeOperation;
    if (!activeOp2) throw new Error("noticeDiff.test: expected project_talk summary activeOperation");
    assert(activeOp2.kind === "project_talk", "summary operation preserves liveTurnKind=project_talk");
    const talkTarget = turnNoticeTarget(seat.seatId, project.id, activeOp2);
    assert(
      talkTarget.threadKey === podThreadKey(project.id) && talkTarget.seatId === undefined,
      "Pocket project_talk turn completion routes to podThreadKey",
    );

    const seen = new Set<string>();
    const ended1 = noticesBetween(running1, idle1);
    assert(ended1.length === 1 && ended1[0]?.kind === "turn_ended", "first summary turn end detected");
    assert(rememberNotice(seen, ended1[0]!.key), "first summary turn end key is remembered");

    const ended2 = noticesBetween(running2, idle2);
    assert(ended2.length === 1 && ended2[0]?.kind === "turn_ended", "second summary turn end detected");
    assert(ended2[0]!.key !== ended1[0]!.key && rememberNotice(seen, ended2[0]!.key), "subsequent summary turn ends do not collide on `turn:`");

    // Back-to-back replacement without an idle frame between turns also emits the first turn ending.
    const replaced = noticesBetween(running1, running2);
    assert(
      replaced.length === 1 && replaced[0]?.kind === "turn_ended" && replaced[0].operation.opId === activeOp1.opId,
      "back-to-back summary turns with distinct activeTurnIds detect the prior turn ending",
    );

    // Summary-only Pocket Companion respects explicit settled outcome and NEVER assumes completed on failed/cancelled/unknown.
    const summaryCaps = { turnHistory: false, runtimeDetail: "summary" as const };
    const fullCaps = { turnHistory: true, runtimeDetail: "full" as const };
    assert(
      resolveTurnEndFallback(activeOp1, summaryCaps, { lastTurnId: "turn-101", lastTurnOutcome: "completed" })?.state === "completed",
      "matching completed lastTurnOutcome resolves as completed",
    );
    assert(
      resolveTurnEndFallback(activeOp1, summaryCaps, { lastTurnId: "turn-101", lastTurnOutcome: "failed" })?.state === "failed",
      "matching failed lastTurnOutcome resolves as failed, never completed",
    );
    assert(
      resolveTurnEndFallback(activeOp1, summaryCaps, { lastTurnId: "turn-101", lastTurnOutcome: "cancelled" })?.state === "interrupted",
      "matching cancelled lastTurnOutcome resolves as interrupted (silent), never completed",
    );
    assert(
      resolveTurnEndFallback(activeOp1, summaryCaps, { lastTurnId: "turn-other", lastTurnOutcome: "completed" }) === null,
      "mismatched lastTurnId stays unknown instead of misreporting completed",
    );
    assert(
      resolveTurnEndFallback(activeOp1, summaryCaps, null) === null,
      "missing lastTurnOutcome stays unknown instead of misreporting completed",
    );
    assert(
      resolveTurnEndFallback({ opId: "op-full-1", state: "accepted", terminalAt: null, harnessTurnId: "t1" }, fullCaps) === null,
      "full desktop transport without terminalAt still relies on turnHistory instead of guessing",
    );
    assert(
      resolveTurnEndFallback({ opId: activeOp1.opId, state: "cancelling", terminalAt: null, harnessTurnId: "turn-101" }, summaryCaps)?.state === "interrupted",
      "cancelling operation still resolves as interrupted",
    );
    passed += 1;
  }

  // Cold-start deferral until shell is unlocked & hosted, plus Pocket overlay dismissal on navigation.
  {
    const prevUi = useUiStore.getState();
    const prevGuild = useGuildStore.getState();
    const prevWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    const { snapshot: demo } = createDemoWorld("en");
    try {
      // Desktop cold start: Companion locked -> queued until unlocked AND workbenchHosted becomes true.
      Object.defineProperty(globalThis, "window", { value: { innerWidth: 1280 }, configurable: true, writable: true });
      useGuildStore.setState({ transportMode: "companion", connectionState: "connected", snapshot: demo });
      useUiStore.setState({
        companionUnlocked: false,
        workbenchHosted: false,
        inspectorOpen: false,
        selectedSeatId: null,
        projectTalkPodId: null,
      });
      assert(!isNoticeNavigationReady(), "locked Companion is not ready to navigate");
      assert(
        !enqueueOrNavigateNoticeClick({ kind: "turn_finished", threadKey: podThreadKey(POD_CORE) }),
        "click while locked is deferred",
      );
      assert(useUiStore.getState().projectTalkPodId === null, "deferred click does not navigate while locked");

      // Unlocked on desktop, but workbench not mounted yet -> still deferred.
      useUiStore.setState({ companionUnlocked: true, workbenchHosted: false });
      assert(!isNoticeNavigationReady() && !flushPendingNoticeClick(), "desktop click waits for workbenchHosted");
      assert(useUiStore.getState().projectTalkPodId === null, "still deferred until workbenchHosted");

      // Once workbench mounts -> deferred click flushes and opens a Project Talk workbench tab.
      useUiStore.setState({ workbenchHosted: true });
      assert(isNoticeNavigationReady() && flushPendingNoticeClick(), "flushes pending click once unlocked and hosted");
      const openedProjectTalkTab = Object.values(useUiStore.getState().workbench.groups).some((group) =>
        group.tabs.some((tab) => tab.kind === "project_talk" && tab.projectId === POD_CORE),
      );
      assert(openedProjectTalkTab, "flushed click navigates to Project Talk inside the hosted workbench");
      assert(!flushPendingNoticeClick(), "pending click is consumed once");

      // Pocket phone layout: following a notification dismisses conflicting overlays (Settings, Stats, Whiteboard, Search).
      Object.defineProperty(globalThis, "window", { value: { innerWidth: 390 }, configurable: true, writable: true });
      useUiStore.setState({
        companionUnlocked: true,
        workbenchHosted: false,
        mobileTab: "squad",
        settingsOpen: true,
        statsOpen: true,
        whiteboardPodId: POD_CORE,
        searchOpen: true,
      });
      assert(isNoticeNavigationReady(), "unlocked phone Pocket layout is ready even with workbenchHosted=false");
      assert(
        enqueueOrNavigateNoticeClick({ kind: "approval", seatId: SEAT_GPT, approvalId: "apr-pocket" }),
        "phone notification navigates immediately when unlocked",
      );
      const afterPocket = useUiStore.getState();
      assert(
        afterPocket.mobileTab === "approvals" &&
          !afterPocket.settingsOpen &&
          !afterPocket.statsOpen &&
          afterPocket.whiteboardPodId === null &&
          !afterPocket.searchOpen,
        "Pocket notification navigation dismisses open shell overlays before switching tab",
      );
    } finally {
      clearPendingNoticeClick();
      if (prevWindow) {
        Object.defineProperty(globalThis, "window", prevWindow);
      } else {
        delete (globalThis as { window?: unknown }).window;
      }
      useGuildStore.setState({
        transportMode: prevGuild.transportMode,
        connectionState: prevGuild.connectionState,
        snapshot: prevGuild.snapshot,
      });
      useUiStore.setState({
        companionUnlocked: prevUi.companionUnlocked,
        workbenchHosted: prevUi.workbenchHosted,
        workbench: prevUi.workbench,
        inspectorOpen: prevUi.inspectorOpen,
        selectedSeatId: prevUi.selectedSeatId,
        projectTalkPodId: prevUi.projectTalkPodId,
        mobileTab: prevUi.mobileTab,
        settingsOpen: prevUi.settingsOpen,
        statsOpen: prevUi.statsOpen,
        whiteboardPodId: prevUi.whiteboardPodId,
        searchOpen: prevUi.searchOpen,
      });
    }
    passed += 1;
  }

  return { passed };
}
