/** Desktop notifications while the window is in the background, plus in-app alerts and sounds for incoming replies. */
import type { OperationRecord, SeatId, TurnRow } from "@acr/shared-types";
import { useEffect } from "react";

import { translateCurrent, useLocaleStore } from "../../i18n";
import {
  findPod,
  findSeat,
  findSubagent,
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
import { getClient } from "../../stores/guild/support";
import type { NoticeKind } from "../../stores/noticeChoices";
import { isNoticeOn } from "../../stores/noticeChoices";
import { dismissToastByKey, pushToast, type ToastAvatar } from "../../ui";
import { goToPocketTab } from "../companion/pocketStore";
import { longChain } from "../shared/chainsWire";
import { formatDuration } from "../shared/format";
import type { NoticeEvent } from "./noticeDiff";
import { noticeFromEvent, noticesBetween, rememberNotice, startedByUser, whiteboardMentionNotices } from "./noticeDiff";

import { mentionNoticeTitle } from "./mentionNoticeTitle";

const RECENT_TURNS = 10;
const INCOMING_TOAST_DEBOUNCE_MS = 900;
const SOUND_DEDUPE_WINDOW_MS = 3000;
const DESKTOP_NOTICE_DEDUPE_WINDOW_MS = 4000;
const INCOMING_TOAST_DURATION_MS = 6000;
const POCKET_PHONE_BREAKPOINT_PX = 640;

const currentLocale = () => useLocaleStore.getState().locale;

export function incomingToastKey(threadKey: string): string {
  return `incoming:${threadKey}`;
}

interface PendingIncoming {
  entryId: string;
  fallbackText: string;
  timer: ReturnType<typeof setTimeout>;
}

const pendingIncomingByThread = new Map<string, PendingIncoming>();
const lastSeatSoundAt = new Map<string, number>();
const lastSeatDesktopNoticeAt = new Map<string, number>();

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

function show(kind: NoticeKind, title: string, body: string): void {
  if (!isNoticeOn(kind) || !useGuildStore.getState().capabilities.desktopNotifications) return;
  void getClient()
    .showDesktopNotification({ kind, title, body })
    .catch(() => undefined);
}

function openIncomingThread(target: ParsedChatThreadKey): void {
  const ui = useUiStore.getState();
  const transportMode = useGuildStore.getState().transportMode;
  const isPocketPhone =
    !ui.workbenchHosted &&
    transportMode !== "tauri" &&
    typeof window !== "undefined" &&
    window.innerWidth < POCKET_PHONE_BREAKPOINT_PX;

  if (isPocketPhone) {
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

function clearPendingIncoming(threadKey: string): void {
  const pending = pendingIncomingByThread.get(threadKey);
  if (!pending) return;
  clearTimeout(pending.timer);
  pendingIncomingByThread.delete(threadKey);
}

function clearAllPendingIncoming(): void {
  for (const pending of pendingIncomingByThread.values()) {
    clearTimeout(pending.timer);
  }
  pendingIncomingByThread.clear();
}

function deliverIncomingNotice(threadKey: string, entryId: string, fallbackText: string): void {
  clearPendingIncoming(threadKey);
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
        family: coordinator.canonicalModelFamily,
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
        family: seat.canonicalModelFamily,
        name: child?.nickname ?? seat.displayName,
        seatRole: "worker",
      };
    }
  } else {
    const seat = findSeat(snapshot, parsed.seatId);
    senderName = seat?.displayName ?? null;
    if (seat) {
      avatar = {
        family: seat.canonicalModelFamily,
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
    show("turn_finished", title, preview);
  }
}

function scheduleIncomingNotice(threadKey: string, entryId: string, text: string): void {
  clearPendingIncoming(threadKey);
  const timer = setTimeout(() => {
    deliverIncomingNotice(threadKey, entryId, text);
  }, INCOMING_TOAST_DEBOUNCE_MS);
  pendingIncomingByThread.set(threadKey, { entryId, fallbackText: text, timer });
}

function flushPendingIncomingForSeat(seatId: SeatId): void {
  for (const [threadKey, pending] of [...pendingIncomingByThread.entries()]) {
    const parsed = parseChatThreadKey(threadKey);
    if (parsed && parsed.kind !== "pod" && parsed.seatId === seatId) {
      deliverIncomingNotice(threadKey, pending.entryId, pending.fallbackText);
    }
  }
}

/** How a turn ended, from the turn history where there is one. */
async function readEnd(seatId: SeatId, operation: OperationRecord): Promise<Pick<TurnRow, "state" | "durationMs"> | null> {
  if (operation.terminalAt !== null) return { state: operation.state, durationMs: null };
  if (useGuildStore.getState().capabilities.turnHistory) {
    try {
      const page = await getClient().listTurns({ seatId, limit: RECENT_TURNS });
      const row = page.items.find(({ opId }) => opId === operation.opId);
      if (row && row.terminalAt !== null) return row;
    } catch {
      return null;
    }
  }
  return operation.state === "cancelling" ? { state: "interrupted", durationMs: null } : null;
}

async function reportTurn(seatId: SeatId, operation: OperationRecord): Promise<void> {
  const { snapshot, transportMode } = useGuildStore.getState();
  const seat = findSeat(snapshot, seatId);
  const end = await readEnd(seatId, operation);
  const state = end?.state;
  if (!seat || (state !== "completed" && state !== "failed" && state !== "indeterminate")) return;
  const finished = state === "completed";
  if (finished && !startedByUser(operation)) {
    // Still flush any unread reply produced by an autonomous or peer-woken turn right away.
    flushPendingIncomingForSeat(seatId);
    return;
  }
  // The sandbox plays its own sound.
  if (finished && transportMode !== "demo") {
    recordRecent(lastSeatSoundAt, seatId);
    playSound("complete");
  }
  const project = findPod(snapshot, seat.projectId)?.name ?? "";
  const took = end?.durationMs == null ? "" : formatDuration(currentLocale(), end.durationMs);
  const kind = finished ? "turn_finished" : "turn_failed";
  if (finished) recordRecent(lastSeatDesktopNoticeAt, seatId);
  show(kind, translateCurrent(`notices.${kind}`, { agent: seat.displayName }), [project, took].filter((part) => part !== "").join(" · "));
  if (finished) flushPendingIncomingForSeat(seatId);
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
    show("mention", mentionNoticeTitle(event, currentLocale()), event.text);
    return;
  }
  const seat = findSeat(useGuildStore.getState().snapshot, event.seatId);
  if (event.kind === "turn_failed") {
    if (seat) show("turn_failed", translateCurrent("notices.turn_failed", { agent: seat.displayName }), launchRejectionText(event.rejection, seat.displayName));
    return;
  }
  if (seat) show(event.kind, translateCurrent(`notices.${event.kind}`, { agent: seat.displayName }), event.text);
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
      if (chain !== null && project !== null) show("long_chain", translateCurrent("chains.long", { project: project.name, count: chain.turns }), translateCurrent("chains.long.body"));
    });
  }, [connection]);
  useEffect(() => {
    const seen = new Set<string>();
    return useGuildStore.subscribe((state, previous) => {
      if (state.hydration !== "ready" || previous.hydration !== "ready") return;
      const snapshot = state.snapshot;
      if (!snapshot || snapshot.daemonEpoch !== previous.snapshot?.daemonEpoch || state.sessionGen !== previous.sessionGen) {
        seen.clear();
        clearAllPendingIncoming();
        return;
      }
      for (const event of noticesBetween(previous.snapshot, snapshot)) {
        if (rememberNotice(seen, event.key)) report(event);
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
    const unsubscribe = useChatUnreadStore.subscribe((state, previous) => {
      if (state.latestIncoming && state.latestIncoming !== previous.latestIncoming) {
        const { threadKey, entryId, text } = state.latestIncoming;
        scheduleIncomingNotice(threadKey, entryId, text);
      }
      if (
        state.desktopVisibleThreads !== previous.desktopVisibleThreads ||
        state.pocketVisibleThread !== previous.pocketVisibleThread
      ) {
        for (const threadKey of state.desktopVisibleThreads) {
          clearPendingIncoming(threadKey);
          dismissToastByKey(incomingToastKey(threadKey));
        }
        if (state.pocketVisibleThread !== null) {
          clearPendingIncoming(state.pocketVisibleThread);
          dismissToastByKey(incomingToastKey(state.pocketVisibleThread));
        }
      }
      if (state.latestIncoming === null && previous.latestIncoming !== null) {
        clearAllPendingIncoming();
      }
    });
    return () => {
      unsubscribe();
      clearAllPendingIncoming();
    };
  }, []);
}
