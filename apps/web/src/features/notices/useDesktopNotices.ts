/** Desktop notifications while the window is in the background, plus turn-end in-app reply alerts and sounds. */
import type {
  CampusSnapshot,
  CompanionSeatSummary,
  DesktopNoticeClickedPayload,
  OperationRecord,
  ProjectId,
  SeatId,
  TurnRow,
} from "@acr/shared-types";
import { useEffect } from "react";

import { isSubagentIdle } from "../../campus/CharacterLayer";
import { translateCurrent, useLocaleStore } from "../../i18n";
import {
  DESKTOP_NOTICE_CLICKED_EVENT,
  childThreadKey,
  isSummaryOperation,
  isTauriAvailable,
  listenTauriEvent,
  onDesktopNoticeClicked,
  podThreadKey,
  seatThreadKey,
} from "../../services";
import type { TransportCapabilities } from "../../services/types";
import {
  findPod,
  findRuntime,
  findSeat,
  findSubagent,
  incomingToastKey,
  isWindowActivelyFocused,
  launchRejectionText,
  parseChatThreadKey,
  playSound,
  projectCoordinator,
  summarizeIncomingMessageText,
  useChatUnreadStore,
  useGuildStore,
  useUiStore,
  type ParsedChatThreadKey,
} from "../../stores";
import { getDevicePref } from "../../stores/devicePrefs";
import { getClient } from "../../stores/guild/support";
import type { NoticeKind } from "../../stores/noticeChoices";
import { isNoticeOn, isReplyAlertOn } from "../../stores/noticeChoices";
import { dismissToastByKey, pushToast, seatVisualFamily, type ToastAvatar } from "../../ui";
import { goToPocketTab } from "../companion/pocketStore";
import { longChain } from "../shared/chainsWire";
import { formatDuration } from "../shared/format";
import type { NoticeEvent } from "./noticeDiff";
import { noticeFromEvent, noticesBetween, rememberNotice, startedByUser, whiteboardMentionNotices } from "./noticeDiff";

import { mentionNoticeTitle } from "./mentionNoticeTitle";

const RECENT_TURNS = 10;
/** Short coalesce delay only when an unread reply arrives while no turn is actively running (e.g. out-of-order after turn_ended). */
const IDLE_REPLY_COALESCE_MS = 450;
const SOUND_DEDUPE_WINDOW_MS = 3000;
const DESKTOP_NOTICE_DEDUPE_WINDOW_MS = 4000;
const INCOMING_TOAST_DURATION_MS = 6000;
const POCKET_PHONE_BREAKPOINT_PX = 640;

const currentLocale = () => useLocaleStore.getState().locale;

export { incomingToastKey };

/** True while a seat still has an active running turn and should defer unread reply alerts until turn end. */
export function isSeatTurnRunning(snapshot: CampusSnapshot | null, seatId: SeatId): boolean {
  const runtime = findRuntime(snapshot, seatId);
  if (!runtime) return false;
  if (runtime.activeOperation !== null && runtime.activeOperation.terminalAt === null) return true;
  return runtime.derivedAnimation === "running_turn";
}

/** True while the thread's owning lead, subagent, or project coordinator is actively mid-turn. */
export function isThreadTurnActive(snapshot: CampusSnapshot | null, threadKey: string): boolean {
  if (!snapshot) return false;
  const parsed = parseChatThreadKey(threadKey);
  if (!parsed) return false;
  if (parsed.kind === "seat") return isSeatTurnRunning(snapshot, parsed.seatId);
  if (parsed.kind === "pod") {
    const coordinator = projectCoordinator(snapshot, parsed.projectId);
    return coordinator ? isSeatTurnRunning(snapshot, coordinator.seatId) : false;
  }
  const child = findSubagent(snapshot, parsed.seatId, parsed.childId);
  return child !== null && !isSubagentIdle(child);
}

/** Subagent thread keys that just transitioned from running to idle or completed between two snapshots. */
export function finishedSubagentThreadKeys(previous: CampusSnapshot | null, current: CampusSnapshot | null): string[] {
  if (!previous || !current || previous === current || previous.daemonEpoch !== current.daemonEpoch) return [];
  const afterBySeat = new Map(current.runtimes.map((runtime) => [runtime.seatId, runtime] as const));
  const finished: string[] = [];
  for (const oldRuntime of previous.runtimes) {
    if (oldRuntime.subagents.length === 0) continue;
    const nextRuntime = afterBySeat.get(oldRuntime.seatId);
    const nextById = new Map((nextRuntime?.subagents ?? []).map((child) => [child.childId, child] as const));
    for (const oldChild of oldRuntime.subagents) {
      if (isSubagentIdle(oldChild)) continue;
      const nextChild = nextById.get(oldChild.childId);
      if (!nextChild || isSubagentIdle(nextChild)) {
        finished.push(childThreadKey(oldRuntime.seatId, oldChild.childId));
      }
    }
  }
  return finished;
}

interface PendingIncoming {
  entryId: string;
  fallbackText: string;
  turnId?: string;
  timer: ReturnType<typeof setTimeout> | null;
}

const pendingIncomingByThread = new Map<string, PendingIncoming>();
const lastSeatSoundAt = new Map<string, number>();
const lastSeatDesktopNoticeAt = new Map<string, number>();
let pendingNoticeClick: DesktopNoticeClickedPayload | null = null;

function recordRecent(map: Map<string, number>, key: string, now = Date.now()): void {
  map.set(key, now);
  if (map.size > 128) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

function wasRecent(map: Map<string, number>, key: string, windowMs: number, now = Date.now()): boolean {
  const prev = map.get(key);
  return prev !== undefined && now - prev < windowMs;
}

export interface NoticeTarget {
  seatId?: SeatId;
  approvalId?: string;
  threadKey?: string;
}

/** Derive the notification routing target for a completed or failed turn operation. */
export function turnNoticeTarget(
  seatId: SeatId,
  projectId: ProjectId | undefined,
  operation: Pick<OperationRecord, "kind" | "targetThread">,
): NoticeTarget {
  if (operation.kind === "project_talk" && projectId) {
    return { threadKey: podThreadKey(projectId) };
  }
  if (operation.targetThread?.kind === "child" && operation.targetThread.childId) {
    return { seatId, threadKey: childThreadKey(seatId, operation.targetThread.childId) };
  }
  return { seatId, threadKey: seatThreadKey(seatId) };
}

/** Shown over a focused window too when asked for. A browser still waiting for permission is not prompted by a notice. */
function showsInForeground(): boolean {
  if (!getDevicePref("notice.foreground")) return false;
  return isTauriAvailable() || (typeof Notification !== "undefined" && Notification.permission === "granted");
}

function show(kind: NoticeKind, title: string, body: string, target?: NoticeTarget): void {
  if (!isNoticeOn(kind) || !useGuildStore.getState().capabilities.desktopNotifications) return;
  void getClient()
    .showDesktopNotification({
      kind,
      title,
      body,
      ...(showsInForeground() ? { force: true } : {}),
      ...(target?.seatId ? { seatId: target.seatId } : {}),
      ...(target?.approvalId ? { approvalId: target.approvalId } : {}),
      ...(target?.threadKey ? { threadKey: target.threadKey } : {}),
    })
    .catch((error: unknown) => {
      console.warn(`[notices] failed to deliver ${kind} desktop notification`, error);
    });
}

function isPocketPhoneLayout(): boolean {
  const ui = useUiStore.getState();
  const transportMode = useGuildStore.getState().transportMode;
  return (
    !ui.workbenchHosted &&
    transportMode !== "tauri" &&
    typeof window !== "undefined" &&
    window.innerWidth < POCKET_PHONE_BREAKPOINT_PX
  );
}

/**
 * True when the app shell is unlocked, hydrated, and mounted to handle notification click
 * navigation (phone Pocket layout or hosted desktop/tablet workbench).
 */
export function isNoticeNavigationReady(): boolean {
  const guild = useGuildStore.getState();
  const ui = useUiStore.getState();
  if (guild.snapshot === null) return false;
  if (guild.transportMode === "companion" && (!ui.companionUnlocked || guild.connectionState === "unauthorized")) {
    return false;
  }
  const phoneViewport =
    guild.transportMode !== "tauri" &&
    typeof window !== "undefined" &&
    window.innerWidth < POCKET_PHONE_BREAKPOINT_PX;
  return phoneViewport || ui.workbenchHosted;
}

/**
 * Handles an incoming notification click: navigates immediately when the shell is unlocked and
 * ready, or queues the latest payload to flush once hydration/unlock/workbench mounting finishes.
 */
export function enqueueOrNavigateNoticeClick(payload: DesktopNoticeClickedPayload): boolean {
  if (!isNoticeNavigationReady()) {
    pendingNoticeClick = payload;
    return false;
  }
  pendingNoticeClick = null;
  return navigateToNoticeTarget(payload);
}

/** Flushes a deferred cold-start notification click once the shell becomes ready. */
export function flushPendingNoticeClick(): boolean {
  if (!pendingNoticeClick || !isNoticeNavigationReady()) return false;
  const payload = pendingNoticeClick;
  pendingNoticeClick = null;
  return navigateToNoticeTarget(payload);
}

/** Clears any queued cold-start notification click (used on unmount / test cleanup). */
export function clearPendingNoticeClick(): void {
  pendingNoticeClick = null;
}

function openIncomingThread(target: ParsedChatThreadKey): void {
  const ui = useUiStore.getState();
  if (isPocketPhoneLayout()) {
    if (target.kind === "pod") {
      goToPocketTab("chat", { kind: "pod", projectId: target.projectId });
    } else if (target.kind === "child") {
      goToPocketTab("chat", { kind: "child", seatId: target.seatId, childId: target.childId });
    } else {
      goToPocketTab("chat", { kind: "seat", seatId: target.seatId });
    }
    return;
  }

  if (target.kind === "pod") {
    ui.openProjectTalk(target.projectId);
  } else if (target.kind === "child") {
    ui.openInspector(target.seatId, { childId: target.childId, tab: "chat" });
  } else {
    ui.openInspector(target.seatId, { childId: null, tab: "chat" });
  }
}

/**
 * Jump to the triggering seat, approval, whiteboard, or chat thread when the user clicks a
 * native desktop or browser notification. Returns `true` when navigation occurred.
 */
export function navigateToNoticeTarget(payload: DesktopNoticeClickedPayload): boolean {
  const ui = useUiStore.getState();
  const isPocketPhone = isPocketPhoneLayout();

  if (payload.kind === "approval" || payload.kind === "question") {
    if (isPocketPhone) {
      goToPocketTab("approvals");
      return true;
    }
    if (payload.seatId) {
      ui.openInspector(payload.seatId, {
        childId: null,
        tab: "chat",
        approvalId: payload.approvalId ?? null,
      });
      return true;
    }
  }

  if (payload.threadKey?.startsWith("whiteboard:")) {
    const projectId = payload.threadKey.slice("whiteboard:".length);
    if (projectId) {
      ui.openWhiteboard(projectId);
      return true;
    }
  }

  if (payload.threadKey) {
    const parsed = parseChatThreadKey(payload.threadKey);
    if (parsed) {
      openIncomingThread(parsed);
      return true;
    }
  }

  if (payload.seatId) {
    openIncomingThread({ kind: "seat", seatId: payload.seatId });
    return true;
  }

  if (payload.kind === "cli_limit") {
    if (isPocketPhone) {
      goToPocketTab("stats");
    } else {
      ui.setStatsOpen(true, "quotas");
    }
    return true;
  }

  return false;
}

function cancelPendingTimer(pending: PendingIncoming): void {
  if (pending.timer !== null) {
    clearTimeout(pending.timer);
    pending.timer = null;
  }
}

function clearPendingIncoming(threadKey: string): void {
  const pending = pendingIncomingByThread.get(threadKey);
  if (!pending) return;
  cancelPendingTimer(pending);
  pendingIncomingByThread.delete(threadKey);
}

function clearAllPendingIncoming(): void {
  for (const pending of pendingIncomingByThread.values()) {
    cancelPendingTimer(pending);
  }
  pendingIncomingByThread.clear();
}

function deliverIncomingNotice(threadKey: string, entryId: string, fallbackText: string): void {
  clearPendingIncoming(threadKey);
  if (!isReplyAlertOn()) return;
  const unread = useChatUnreadStore.getState();
  if (unread.isThreadVisible(threadKey)) return;
  const parsed = parseChatThreadKey(threadKey);
  if (!parsed) return;

  const { snapshot, chatByThread, transportMode } = useGuildStore.getState();
  if (!snapshot) return;

  let senderName: string | null = null;
  let avatar: ToastAvatar | null = null;
  if (parsed.kind === "pod") {
    const pod = findPod(snapshot, parsed.projectId);
    const coordinator = projectCoordinator(snapshot, parsed.projectId);
    senderName = pod?.name ?? null;
    if (coordinator) {
      avatar = {
        family: seatVisualFamily(coordinator),
        name: coordinator.displayName,
        seatRole: coordinator.seatRole,
      };
    }
  } else if (parsed.kind === "child") {
    const child = findSubagent(snapshot, parsed.seatId, parsed.childId);
    const seat = findSeat(snapshot, parsed.seatId);
    senderName = child?.nickname ?? seat?.displayName ?? null;
    if (seat) {
      avatar = {
        family: seatVisualFamily(seat),
        name: child?.nickname ?? seat.displayName,
        seatRole: "worker",
      };
    }
  } else {
    const seat = findSeat(snapshot, parsed.seatId);
    senderName = seat?.displayName ?? null;
    if (seat) {
      avatar = {
        family: seatVisualFamily(seat),
        name: seat.displayName,
        seatRole: seat.seatRole,
      };
    }
  }
  if (!senderName) return;

  const threadEntries = chatByThread[threadKey] ?? [];
  const latestEntry = threadEntries.find((candidate) => candidate.id === entryId && candidate.kind === "message");
  const rawText = latestEntry && latestEntry.kind === "message" ? latestEntry.text : fallbackText;
  const preview = summarizeIncomingMessageText(rawText, 100);
  const title = translateCurrent("notices.new_message", { agent: senderName });
  const alertKey = parsed.kind === "pod" ? threadKey : parsed.seatId;

  pushToast({
    tone: "info",
    title,
    message: preview || undefined,
    durationMs: INCOMING_TOAST_DURATION_MS,
    replaceKey: incomingToastKey(threadKey),
    actionLabel: translateCurrent("notices.new_message.open"),
    avatar,
    onClick: () => openIncomingThread(parsed),
  });

  if (transportMode !== "demo" && !wasRecent(lastSeatSoundAt, alertKey, SOUND_DEDUPE_WINDOW_MS)) {
    recordRecent(lastSeatSoundAt, alertKey);
    playSound("mention");
  }

  // In demo mode `showDesktopNotification` itself pushes a plain toast, which would duplicate the clickable toast above.
  if (transportMode !== "demo" && !wasRecent(lastSeatDesktopNoticeAt, alertKey, DESKTOP_NOTICE_DEDUPE_WINDOW_MS)) {
    recordRecent(lastSeatDesktopNoticeAt, alertKey);
    show("turn_finished", title, preview, {
      threadKey,
      ...(parsed.kind !== "pod" ? { seatId: parsed.seatId } : {}),
    });
  }
}

function activeTurnIdForThread(snapshot: CampusSnapshot | null, threadKey: string): string | undefined {
  if (!snapshot) return undefined;
  const parsed = parseChatThreadKey(threadKey);
  if (!parsed) return undefined;
  if (parsed.kind === "child") {
    const activeOp = findRuntime(snapshot, parsed.seatId)?.activeOperation;
    if (
      activeOp &&
      activeOp.terminalAt === null &&
      activeOp.targetThread?.kind === "child" &&
      activeOp.targetThread.childId === parsed.childId
    ) {
      return activeOp.harnessTurnId?.trim() || activeOp.opId;
    }
    return undefined;
  }
  const seatId = parsed.kind === "pod" ? projectCoordinator(snapshot, parsed.projectId)?.seatId : parsed.seatId;
  if (!seatId) return undefined;
  const activeOp = findRuntime(snapshot, seatId)?.activeOperation;
  if (activeOp && activeOp.terminalAt === null) {
    return activeOp.harnessTurnId?.trim() || activeOp.opId;
  }
  const seatSummary = findSeat(snapshot, seatId) as CompanionSeatSummary | undefined;
  return seatSummary?.activeTurnId?.trim() || undefined;
}

function pendingMatchesTurn(pending: PendingIncoming, turnId?: string): boolean {
  return !turnId || !pending.turnId || pending.turnId === turnId;
}

/** True only when the thread is still active on the same turn that produced `pending` (not a newer turn). */
function isPendingTurnStillActive(snapshot: CampusSnapshot | null, threadKey: string, pending: PendingIncoming): boolean {
  if (!isThreadTurnActive(snapshot, threadKey)) return false;
  if (!pending.turnId) return true;
  const activeTurnId = activeTurnIdForThread(snapshot, threadKey);
  return !activeTurnId || activeTurnId === pending.turnId;
}

function queueIncomingNotice(threadKey: string, entryId: string, text: string): void {
  clearPendingIncoming(threadKey);
  if (!isReplyAlertOn()) return;
  const { snapshot, chatByThread } = useGuildStore.getState();
  const matched = (chatByThread[threadKey] ?? []).find((candidate) => candidate.id === entryId);
  const turnId =
    (matched && "turnId" in matched && typeof matched.turnId === "string" && matched.turnId.trim()) ||
    activeTurnIdForThread(snapshot, threadKey);
  // While the turn is actively running, park only the latest reply and wait for turn end.
  if (isThreadTurnActive(snapshot, threadKey)) {
    pendingIncomingByThread.set(threadKey, { entryId, fallbackText: text, ...(turnId ? { turnId } : {}), timer: null });
    return;
  }
  // If no turn is running (e.g. a final chat_upsert arrived right after turn_ended), coalesce briefly before alerting.
  const entry: PendingIncoming = {
    entryId,
    fallbackText: text,
    ...(turnId ? { turnId } : {}),
    timer: null,
  };
  entry.timer = setTimeout(() => {
    entry.timer = null;
    if (isPendingTurnStillActive(useGuildStore.getState().snapshot, threadKey, entry)) return;
    deliverIncomingNotice(threadKey, entry.entryId, entry.fallbackText);
  }, IDLE_REPLY_COALESCE_MS);
  pendingIncomingByThread.set(threadKey, entry);
}

function flushPendingIncomingForThread(threadKey: string): void {
  const pending = pendingIncomingByThread.get(threadKey);
  if (!pending) return;
  deliverIncomingNotice(threadKey, pending.entryId, pending.fallbackText);
}

function flushPendingIncomingForSeat(seatId: SeatId, turnId?: string): void {
  const snapshot = useGuildStore.getState().snapshot;
  for (const [threadKey, pending] of [...pendingIncomingByThread.entries()]) {
    if (!pendingMatchesTurn(pending, turnId)) continue;
    const parsed = parseChatThreadKey(threadKey);
    if (!parsed) continue;
    if (parsed.kind === "seat" && parsed.seatId === seatId) {
      deliverIncomingNotice(threadKey, pending.entryId, pending.fallbackText);
    } else if (parsed.kind === "pod" && projectCoordinator(snapshot, parsed.projectId)?.seatId === seatId) {
      deliverIncomingNotice(threadKey, pending.entryId, pending.fallbackText);
    }
  }
}

function clearPendingIncomingForSeat(seatId: SeatId, turnId?: string): void {
  const snapshot = useGuildStore.getState().snapshot;
  for (const [threadKey, pending] of [...pendingIncomingByThread.entries()]) {
    if (!pendingMatchesTurn(pending, turnId)) continue;
    const parsed = parseChatThreadKey(threadKey);
    if (!parsed) continue;
    if (parsed.kind === "seat" && parsed.seatId === seatId) {
      clearPendingIncoming(threadKey);
    } else if (parsed.kind === "pod" && projectCoordinator(snapshot, parsed.projectId)?.seatId === seatId) {
      clearPendingIncoming(threadKey);
    }
  }
}

/** How long to wait for `lastTurnId` to catch up on summary-only Companion snapshots before dropping a lost turn. */
export const PENDING_SUMMARY_TURN_TTL_MS = 30_000;

export interface PendingSummaryTurn {
  seatId: SeatId;
  turnId: string;
  operation: OperationRecord;
  seenAt: number;
}

const pendingSummaryTurns = new Map<SeatId, PendingSummaryTurn>();

function isSummaryOnlyMode(
  operation: Pick<OperationRecord, "opId">,
  capabilities: Pick<TransportCapabilities, "turnHistory" | "runtimeDetail">,
): boolean {
  return !capabilities.turnHistory && (capabilities.runtimeDetail === "summary" || isSummaryOperation(operation));
}

/** True when the seat has already moved on to a different active turn than `turnId`. */
export function seatHasNewerActiveTurn(snapshot: CampusSnapshot | null, seatId: SeatId, turnId: string): boolean {
  if (!snapshot) return false;
  const seatSummary = findSeat(snapshot, seatId) as CompanionSeatSummary | undefined;
  const activeSummaryTurn = seatSummary?.activeTurnId?.trim();
  if (activeSummaryTurn && activeSummaryTurn !== turnId) return true;
  const activeOp = snapshot.runtimes.find((rt) => rt.seatId === seatId)?.activeOperation;
  if (activeOp && activeOp.terminalAt === null) {
    const activeOpTurn = activeOp.harnessTurnId?.trim() || activeOp.opId;
    if (activeOpTurn !== turnId) return true;
  }
  return false;
}

/** Checks parked summary-only turns against a fresh snapshot, returning resolved outcomes and expired entries. */
export function pollPendingSummaryTurns(
  pending: Map<SeatId, PendingSummaryTurn>,
  snapshot: CampusSnapshot,
  capabilities: Pick<TransportCapabilities, "turnHistory" | "runtimeDetail">,
  now: number = Date.now(),
): {
  resolved: Array<{ seatId: SeatId; turnId: string; operation: OperationRecord; end: Pick<TurnRow, "state" | "durationMs"> }>;
  expired: Array<{ seatId: SeatId; turnId: string }>;
} {
  const resolved: Array<{ seatId: SeatId; turnId: string; operation: OperationRecord; end: Pick<TurnRow, "state" | "durationMs"> }> = [];
  const expired: Array<{ seatId: SeatId; turnId: string }> = [];
  for (const [seatId, entry] of [...pending.entries()]) {
    if (now - entry.seenAt >= PENDING_SUMMARY_TURN_TTL_MS) {
      pending.delete(seatId);
      expired.push({ seatId, turnId: entry.turnId });
      continue;
    }
    const seatSummary = findSeat(snapshot, seatId) as CompanionSeatSummary | undefined;
    const end = resolveTurnEndFallback(entry.operation, capabilities, seatSummary);
    if (end !== null) {
      pending.delete(seatId);
      resolved.push({ seatId, turnId: entry.turnId, operation: entry.operation, end });
    }
  }
  return { resolved, expired };
}

/** Fallback turn outcome when turn history is unavailable (e.g. summary-only Pocket Companion). */
export function resolveTurnEndFallback(
  operation: Pick<OperationRecord, "opId" | "state" | "terminalAt" | "harnessTurnId">,
  capabilities: Pick<TransportCapabilities, "turnHistory" | "runtimeDetail">,
  seatSummary?: Pick<CompanionSeatSummary, "lastTurnId" | "lastTurnOutcome"> | null,
): Pick<TurnRow, "state" | "durationMs"> | null {
  if (operation.terminalAt !== null) return { state: operation.state, durationMs: null };
  if (operation.state === "cancelling") return { state: "interrupted", durationMs: null };
  if (isSummaryOnlyMode(operation, capabilities)) {
    const turnId = operation.harnessTurnId?.trim();
    const lastTurnId = seatSummary?.lastTurnId?.trim();
    if (!turnId || !lastTurnId || turnId !== lastTurnId) return null;
    if (seatSummary?.lastTurnOutcome === "completed") return { state: "completed", durationMs: null };
    if (seatSummary?.lastTurnOutcome === "failed") return { state: "failed", durationMs: null };
    if (seatSummary?.lastTurnOutcome === "cancelled") return { state: "interrupted", durationMs: null };
    return null;
  }
  return null;
}

/** How a turn ended, from the turn history where there is one. */
async function readEnd(seatId: SeatId, operation: OperationRecord): Promise<Pick<TurnRow, "state" | "durationMs"> | null> {
  if (operation.terminalAt !== null) return { state: operation.state, durationMs: null };
  const { capabilities, snapshot } = useGuildStore.getState();
  if (capabilities.turnHistory) {
    try {
      const page = await getClient().listTurns({ seatId, limit: RECENT_TURNS });
      const row = page.items.find(({ opId }) => opId === operation.opId);
      if (row && row.terminalAt !== null) return row;
    } catch {
      return null;
    }
  }
  const seatSummary = findSeat(snapshot, seatId) as CompanionSeatSummary | undefined;
  return resolveTurnEndFallback(operation, capabilities, seatSummary);
}

function deliverTurnOutcome(
  seatId: SeatId,
  operation: OperationRecord,
  end: Pick<TurnRow, "state" | "durationMs"> | null,
  skipReplyActions = false,
): void {
  const { snapshot, transportMode } = useGuildStore.getState();
  const seat = findSeat(snapshot, seatId);
  const state = end?.state;
  const opTurnId = operation.harnessTurnId?.trim() || operation.opId;
  if (state !== "completed" && !skipReplyActions) {
    clearPendingIncomingForSeat(seatId, opTurnId);
  }
  if (!seat || (state !== "completed" && state !== "failed" && state !== "indeterminate")) return;
  const finished = state === "completed";
  if (finished && !startedByUser(operation)) {
    // Autonomous or peer-woken turn finished: deliver its unread reply alert once at turn end.
    if (!skipReplyActions) flushPendingIncomingForSeat(seatId, opTurnId);
    return;
  }
  const target = turnNoticeTarget(seatId, seat.projectId, operation);
  const alertKey = operation.kind === "project_talk" && target.threadKey ? target.threadKey : seatId;
  // The sandbox plays its own sound.
  if (finished && transportMode !== "demo") {
    recordRecent(lastSeatSoundAt, alertKey);
    playSound("complete");
  }
  const project = findPod(snapshot, seat.projectId)?.name ?? "";
  const took = end?.durationMs == null ? "" : formatDuration(currentLocale(), end.durationMs);
  const kind = finished ? "turn_finished" : "turn_failed";
  if (finished) {
    recordRecent(lastSeatDesktopNoticeAt, alertKey);
  }
  show(
    kind,
    translateCurrent(`notices.${kind}`, { agent: seat.displayName }),
    [project, took].filter((part) => part !== "").join(" · "),
    target,
  );
  if (finished && !skipReplyActions) flushPendingIncomingForSeat(seatId, opTurnId);
}

async function reportTurn(seatId: SeatId, operation: OperationRecord): Promise<void> {
  const { capabilities } = useGuildStore.getState();
  const end = await readEnd(seatId, operation);
  if (end === null && isSummaryOnlyMode(operation, capabilities)) {
    const turnId = operation.harnessTurnId?.trim();
    if (turnId) {
      // Wait for a subsequent Companion snapshot carrying `lastTurnId` before consuming or clearing parked replies.
      pendingSummaryTurns.set(seatId, { seatId, turnId, operation, seenAt: Date.now() });
      return;
    }
  }
  pendingSummaryTurns.delete(seatId);
  deliverTurnOutcome(seatId, operation, end);
}

function report(event: NoticeEvent): void {
  if (event.kind === "turn_ended") {
    void reportTurn(event.seatId, event.operation);
    return;
  }
  if (event.kind === "cli_limit") {
    const cli = translateCurrent(`settings.harness.name.${event.harness}`);
    const time = event.resetAt === null ? null : new Intl.DateTimeFormat(currentLocale(), { weekday: "short", hour: "numeric", minute: "2-digit" }).format(new Date(event.resetAt));
    show("cli_limit", translateCurrent("notices.cli_limit", { cli }), time === null ? translateCurrent("notices.cli_limit.unknown") : translateCurrent("notices.cli_limit.reset", { time }));
    return;
  }
  if (event.kind === "mention") {
    show(
      "mention",
      mentionNoticeTitle(event, currentLocale()),
      event.text,
      event.seatId
        ? { seatId: event.seatId, threadKey: seatThreadKey(event.seatId) }
        : event.projectId
          ? { threadKey: `whiteboard:${event.projectId}` }
          : undefined,
    );
    return;
  }
  const seat = findSeat(useGuildStore.getState().snapshot, event.seatId);
  if (event.kind === "turn_failed") {
    if (seat) {
      show(
        "turn_failed",
        translateCurrent("notices.turn_failed", { agent: seat.displayName }),
        launchRejectionText(event.rejection, seat.displayName),
        { seatId: event.seatId, threadKey: seatThreadKey(event.seatId) },
      );
    }
    return;
  }
  if (seat) {
    show(
      event.kind,
      translateCurrent(`notices.${event.kind}`, { agent: seat.displayName }),
      event.text,
      { seatId: event.seatId, approvalId: event.approvalId, threadKey: seatThreadKey(event.seatId) },
    );
  }
}

export function useDesktopNotices(): void {
  const connection = useGuildStore((state) => (state.hydration === "ready" && (state.capabilities.agentChains || state.capabilities.desktopNotifications) ? state.sessionGen : null));
  useEffect(() => {
    if (connection === null) return undefined;
    const seen = new Set<string>();
    return getClient().subscribe((event) => {
      const { snapshot } = useGuildStore.getState();
      if (snapshot !== null) {
        const notice = noticeFromEvent(event, snapshot);
        if (notice?.kind === "turn_failed" || (notice?.kind === "mention" && rememberNotice(seen, snapshot.daemonEpoch + ":" + notice.key))) report(notice);
      }
      const chain = longChain(event);
      const project = chain === null ? null : findPod(useGuildStore.getState().snapshot, chain.projectId);
      if (chain !== null && project !== null) {
        show(
          "long_chain",
          translateCurrent("chains.long", { project: project.name, count: chain.turns }),
          translateCurrent("chains.long.body"),
          { threadKey: podThreadKey(chain.projectId) },
        );
      }
    });
  }, [connection]);
  useEffect(() => {
    const seen = new Set<string>();
    return useGuildStore.subscribe((state, previous) => {
      const snapshot = state.snapshot;
      if (
        state.hydration !== "ready" ||
        !snapshot ||
        snapshot.daemonEpoch !== previous.snapshot?.daemonEpoch ||
        state.sessionGen !== previous.sessionGen
      ) {
        seen.clear();
        clearAllPendingIncoming();
        pendingSummaryTurns.clear();
        return;
      }
      if (previous.hydration !== "ready") return;
      if (pendingSummaryTurns.size > 0) {
        const { resolved, expired } = pollPendingSummaryTurns(pendingSummaryTurns, snapshot, state.capabilities);
        for (const item of resolved) {
          deliverTurnOutcome(item.seatId, item.operation, item.end, seatHasNewerActiveTurn(snapshot, item.seatId, item.turnId));
        }
        for (const item of expired) {
          if (!seatHasNewerActiveTurn(snapshot, item.seatId, item.turnId)) {
            clearPendingIncomingForSeat(item.seatId, item.turnId);
          }
        }
      }
      for (const event of noticesBetween(previous.snapshot, snapshot)) {
        if (rememberNotice(seen, event.key)) report(event);
      }
      // Flush parked subagent replies once the subagent transitions from running to idle/completed.
      for (const childKey of finishedSubagentThreadKeys(previous.snapshot, snapshot)) {
        flushPendingIncomingForThread(childKey);
      }
      // Pause a late-coalesce timer only if the same turn is still active; a newer turn must not orphan it.
      for (const [threadKey, pending] of pendingIncomingByThread.entries()) {
        if (pending.timer !== null && isPendingTurnStillActive(snapshot, threadKey, pending)) {
          cancelPendingTimer(pending);
        }
      }
      if (state.whiteboardsByProject !== previous.whiteboardsByProject && state.capabilities.desktopNotifications) {
        for (const board of Object.values(state.whiteboardsByProject)) {
          for (const notice of whiteboardMentionNotices(previous.whiteboardsByProject[board.projectId], board, snapshot)) {
            if (rememberNotice(seen, notice.key)) report(notice);
          }
        }
      }
    });
  }, []);
  useEffect(() => {
    const clearVisibleIncoming = (): void => {
      if (!isWindowActivelyFocused()) return;
      const unread = useChatUnreadStore.getState();
      unread.reconcileWindowFocus();
      for (const threadKey of unread.desktopVisibleThreads) {
        clearPendingIncoming(threadKey);
        dismissToastByKey(incomingToastKey(threadKey));
      }
      if (unread.pocketVisibleThread !== null) {
        clearPendingIncoming(unread.pocketVisibleThread);
        dismissToastByKey(incomingToastKey(unread.pocketVisibleThread));
      }
    };

    const unsubscribe = useChatUnreadStore.subscribe((state, previous) => {
      if (state.latestIncoming && state.latestIncoming !== previous.latestIncoming) {
        const { threadKey, entryId, text } = state.latestIncoming;
        queueIncomingNotice(threadKey, entryId, text);
      }
      if (
        state.desktopVisibleThreads !== previous.desktopVisibleThreads ||
        state.pocketVisibleThread !== previous.pocketVisibleThread
      ) {
        if (isWindowActivelyFocused()) {
          for (const threadKey of state.desktopVisibleThreads) {
            clearPendingIncoming(threadKey);
            dismissToastByKey(incomingToastKey(threadKey));
          }
          if (state.pocketVisibleThread !== null) {
            clearPendingIncoming(state.pocketVisibleThread);
            dismissToastByKey(incomingToastKey(state.pocketVisibleThread));
          }
        }
      }
      if (state.latestIncoming === null && previous.latestIncoming !== null) {
        clearAllPendingIncoming();
      }
    });

    const onWindowFocus = (): void => clearVisibleIncoming();
    const onVisibilityChange = (): void => clearVisibleIncoming();
    if (typeof window !== "undefined") {
      window.addEventListener("focus", onWindowFocus);
    }
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }

    const stopBrowserClick = onDesktopNoticeClicked((payload) => {
      enqueueOrNavigateNoticeClick(payload);
    });
    let disposed = false;
    let stopTauriClick: (() => void) | null = null;
    if (isTauriAvailable()) {
      void listenTauriEvent<DesktopNoticeClickedPayload>(DESKTOP_NOTICE_CLICKED_EVENT, (payload) => {
        enqueueOrNavigateNoticeClick(payload);
      }).then((unlisten) => {
        if (disposed) {
          unlisten?.();
        } else {
          stopTauriClick = unlisten;
        }
      });
    }

    return () => {
      disposed = true;
      unsubscribe();
      stopBrowserClick();
      stopTauriClick?.();
      if (typeof window !== "undefined") {
        window.removeEventListener("focus", onWindowFocus);
      }
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
      clearAllPendingIncoming();
      pendingSummaryTurns.clear();
      clearPendingNoticeClick();
    };
  }, []);

  const hasSnapshot = useGuildStore((state) => state.snapshot !== null);
  const transportMode = useGuildStore((state) => state.transportMode);
  const connectionState = useGuildStore((state) => state.connectionState);
  const companionUnlocked = useUiStore((state) => state.companionUnlocked);
  const workbenchHosted = useUiStore((state) => state.workbenchHosted);
  useEffect(() => {
    flushPendingNoticeClick();
  }, [hasSnapshot, transportMode, connectionState, companionUnlocked, workbenchHosted]);
}
