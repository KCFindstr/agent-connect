/**
 * Unread chat message counter for agent threads (Lead seats, subagents, and Project Talk).
 * Counts only newly arrived non-empty agent messages after hydration is ready, deduplicated by
 * entry ID so streaming updates never inflate counts, and automatically clears when a thread
 * becomes visible in the Workbench, legacy Inspector/Project-Talk drawers, or Pocket Companion.
 */
import type { ProjectId, SeatId } from "@acr/shared-types";
import { create } from "zustand";

import { isWorkbenchVisible } from "../features/workbench/workbenchChrome";
import type { WorkbenchState } from "../features/workbench/workbenchTypes";
import { childThreadKey, podThreadKey, seatThreadKey } from "../services/threadKeys";
import type { ChatEntry, ChatMessageEntry } from "../services/types";

export type ParsedChatThreadKey =
  | { kind: "seat"; seatId: SeatId }
  | { kind: "child"; seatId: SeatId; childId: string }
  | { kind: "pod"; projectId: ProjectId };

export interface IncomingChatNotice {
  nonce: number;
  threadKey: string;
  entryId: string;
  text: string;
  createdAt: string;
}

export interface DesktopChatVisibilitySlice {
  workbenchHosted: boolean;
  workbench: WorkbenchState;
  zenMode: boolean;
  buildModeEnabled: boolean;
  inspectorOpen: boolean;
  inspectorTab: string;
  selectedSeatId: SeatId | null;
  selectedChildId: string | null;
  projectTalkPodId: ProjectId | null;
}

export interface ChatUnreadState {
  unreadByThread: Readonly<Record<string, number>>;
  unreadBySeat: Readonly<Record<SeatId, number>>;
  unreadByPod: Readonly<Record<ProjectId, number>>;
  totalUnread: number;
  desktopVisibleThreads: ReadonlySet<string>;
  pocketVisibleThread: string | null;
  latestIncoming: IncomingChatNotice | null;
}

export interface ChatUnreadActions {
  isThreadVisible: (threadKey: string) => boolean;
  setDesktopVisibleThreads: (threads: ReadonlySet<string>) => void;
  setPocketVisibleThread: (threadKey: string | null) => void;
  reconcileWindowFocus: () => void;
  markThreadRead: (threadKey: string) => void;
  recordIncomingMessage: (input: {
    threadKey: string;
    entry: ChatEntry;
    alreadyExistedWithText: boolean;
  }) => boolean;
  pruneMissingTargets: (liveSeatIds: ReadonlySet<SeatId>, liveProjectIds: ReadonlySet<ProjectId>) => void;
  reset: () => void;
}

export type ChatUnreadStore = ChatUnreadState & ChatUnreadActions;

const MAX_SEEN_ENTRY_KEYS = 800;

/** True when the browser/WebView window is visible and actively focused by the user. */
export function isWindowActivelyFocused(): boolean {
  if (typeof document === "undefined") return true;
  if (document.hidden === true) return false;
  if (typeof document.hasFocus === "function" && !document.hasFocus()) return false;
  return true;
}

export function incomingToastKey(threadKey: string): string {
  return `incoming:${threadKey}`;
}

/** Parse a `ChatThreadKey` back into its owning seat, subagent, or project pod. */
export function parseChatThreadKey(threadKey: string): ParsedChatThreadKey | null {
  if (!threadKey) return null;
  if (threadKey.startsWith("pod:")) {
    const projectId = threadKey.slice(4);
    return projectId ? { kind: "pod", projectId } : null;
  }
  if (threadKey.startsWith("child:")) {
    const rest = threadKey.slice(6);
    const sep = rest.indexOf(":");
    if (sep <= 0 || sep >= rest.length - 1) return null;
    return { kind: "child", seatId: rest.slice(0, sep), childId: rest.slice(sep + 1) };
  }
  return { kind: "seat", seatId: threadKey };
}

/** True when a chat entry is a human-facing agent reply eligible for unread badges and alerts. */
export function isNotifiableAgentMessage(entry: ChatEntry): entry is ChatMessageEntry {
  return (
    entry.kind === "message" &&
    entry.author === "agent" &&
    !entry.id.startsWith("child-prompt-") &&
    entry.text.trim().length > 0
  );
}

/** Compute every chat thread currently visible on screen in the desktop/tablet shell. */
export function visibleDesktopChatThreadKeys(state: DesktopChatVisibilitySlice): ReadonlySet<string> {
  const visible = new Set<string>();
  if (state.workbenchHosted) {
    if (!isWorkbenchVisible(state)) return visible;
    const { groups, soloGroupId } = state.workbench;
    const shown = soloGroupId !== null ? groups.filter((group) => group.id === soloGroupId) : groups;
    for (const group of shown) {
      const active = group.tabs.find((tab) => tab.id === group.activeTabId) ?? group.tabs[0];
      if (!active) continue;
      if (active.kind === "seat_chat" && active.seatId) {
        visible.add(active.childId ? childThreadKey(active.seatId, active.childId) : seatThreadKey(active.seatId));
      } else if (active.kind === "project_talk" && active.projectId) {
        visible.add(podThreadKey(active.projectId));
      }
    }
    return visible;
  }
  if (state.inspectorOpen && state.inspectorTab === "chat" && state.selectedSeatId) {
    visible.add(
      state.selectedChildId
        ? childThreadKey(state.selectedSeatId, state.selectedChildId)
        : seatThreadKey(state.selectedSeatId),
    );
  }
  if (state.projectTalkPodId) {
    visible.add(podThreadKey(state.projectTalkPodId));
  }
  return visible;
}

/** Condense markdown-rich agent text into a crisp single-line preview for toasts and desktop alerts. */
export function summarizeIncomingMessageText(text: string, maxChars = 100): string {
  const cleaned = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/\[([^\]]+)\]\((?:[^)]+)\)/g, "$1")
    .replace(/[`*_~]+/g, "")
    .replace(/[#>\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  const chars = Array.from(cleaned);
  return chars.length > maxChars ? chars.slice(0, maxChars - 1).join("") + "…" : cleaned;
}

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

function summarizeUnread(unreadByThread: Readonly<Record<string, number>>): Pick<ChatUnreadState, "unreadBySeat" | "unreadByPod" | "totalUnread"> {
  const unreadBySeat: Record<SeatId, number> = {};
  const unreadByPod: Record<ProjectId, number> = {};
  let totalUnread = 0;
  for (const [threadKey, count] of Object.entries(unreadByThread)) {
    if (count <= 0) continue;
    totalUnread += count;
    const parsed = parseChatThreadKey(threadKey);
    if (!parsed) continue;
    if (parsed.kind === "pod") {
      unreadByPod[parsed.projectId] = (unreadByPod[parsed.projectId] ?? 0) + count;
    } else {
      unreadBySeat[parsed.seatId] = (unreadBySeat[parsed.seatId] ?? 0) + count;
    }
  }
  return { unreadBySeat, unreadByPod, totalUnread };
}

function clearVisibleFromUnread(
  unreadByThread: Readonly<Record<string, number>>,
  visible: ReadonlySet<string>,
): Record<string, number> | null {
  let changed = false;
  const next: Record<string, number> = {};
  for (const [threadKey, count] of Object.entries(unreadByThread)) {
    if (visible.has(threadKey)) {
      changed = true;
      continue;
    }
    if (count > 0) next[threadKey] = count;
  }
  return changed ? next : null;
}

const seenEntryKeys = new Set<string>();
let incomingNonce = 0;

function rememberSeenEntryKey(key: string): boolean {
  if (seenEntryKeys.has(key)) return false;
  seenEntryKeys.add(key);
  if (seenEntryKeys.size > MAX_SEEN_ENTRY_KEYS) {
    const oldest = seenEntryKeys.values().next().value;
    if (oldest !== undefined) seenEntryKeys.delete(oldest);
  }
  return true;
}

export const INITIAL_CHAT_UNREAD_STATE: ChatUnreadState = {
  unreadByThread: {},
  unreadBySeat: {},
  unreadByPod: {},
  totalUnread: 0,
  desktopVisibleThreads: new Set<string>(),
  pocketVisibleThread: null,
  latestIncoming: null,
};

export const useChatUnreadStore = create<ChatUnreadStore>()((set, get) => ({
  ...INITIAL_CHAT_UNREAD_STATE,

  isThreadVisible: (threadKey) => {
    if (!isWindowActivelyFocused()) return false;
    const state = get();
    return state.desktopVisibleThreads.has(threadKey) || state.pocketVisibleThread === threadKey;
  },

  setDesktopVisibleThreads: (threads) => {
    set((state) => {
      const sameVisible = setsEqual(state.desktopVisibleThreads, threads);
      const cleared = isWindowActivelyFocused() ? clearVisibleFromUnread(state.unreadByThread, threads) : null;
      if (sameVisible && cleared === null) return state;
      const nextUnread = cleared ?? state.unreadByThread;
      return {
        desktopVisibleThreads: new Set(threads),
        ...(cleared !== null ? { unreadByThread: nextUnread, ...summarizeUnread(nextUnread) } : {}),
      };
    });
  },

  setPocketVisibleThread: (threadKey) => {
    set((state) => {
      const same = state.pocketVisibleThread === threadKey;
      const shouldClear =
        isWindowActivelyFocused() && threadKey !== null && (state.unreadByThread[threadKey] ?? 0) > 0;
      if (same && !shouldClear) return state;
      if (!shouldClear) return { pocketVisibleThread: threadKey };
      const nextUnread = { ...state.unreadByThread };
      delete nextUnread[threadKey];
      return {
        pocketVisibleThread: threadKey,
        unreadByThread: nextUnread,
        ...summarizeUnread(nextUnread),
      };
    });
  },

  reconcileWindowFocus: () => {
    if (!isWindowActivelyFocused()) return;
    set((state) => {
      const visible = new Set(state.desktopVisibleThreads);
      if (state.pocketVisibleThread !== null) visible.add(state.pocketVisibleThread);
      if (visible.size === 0) return state;
      const cleared = clearVisibleFromUnread(state.unreadByThread, visible);
      if (cleared === null) return state;
      return {
        unreadByThread: cleared,
        ...summarizeUnread(cleared),
      };
    });
  },

  markThreadRead: (threadKey) => {
    set((state) => {
      if (!(threadKey in state.unreadByThread)) return state;
      const nextUnread = { ...state.unreadByThread };
      delete nextUnread[threadKey];
      return {
        unreadByThread: nextUnread,
        ...summarizeUnread(nextUnread),
      };
    });
  },

  recordIncomingMessage: ({ threadKey, entry, alreadyExistedWithText }) => {
    if (!isNotifiableAgentMessage(entry)) return false;
    const dedupeKey = `${threadKey}\u0000${entry.id}`;
    if (alreadyExistedWithText) {
      rememberSeenEntryKey(dedupeKey);
      return false;
    }
    const isFresh = rememberSeenEntryKey(dedupeKey);
    if (!isFresh) return false;
    if (get().isThreadVisible(threadKey)) return false;

    incomingNonce += 1;
    const notice: IncomingChatNotice = {
      nonce: incomingNonce,
      threadKey,
      entryId: entry.id,
      text: entry.text,
      createdAt: entry.createdAt,
    };
    set((state) => {
      const nextUnread = {
        ...state.unreadByThread,
        [threadKey]: (state.unreadByThread[threadKey] ?? 0) + 1,
      };
      return {
        unreadByThread: nextUnread,
        ...summarizeUnread(nextUnread),
        latestIncoming: notice,
      };
    });
    return true;
  },

  pruneMissingTargets: (liveSeatIds, liveProjectIds) => {
    set((state) => {
      let changed = false;
      const nextUnread: Record<string, number> = {};
      for (const [threadKey, count] of Object.entries(state.unreadByThread)) {
        const parsed = parseChatThreadKey(threadKey);
        if (!parsed) {
          changed = true;
          continue;
        }
        const alive = parsed.kind === "pod" ? liveProjectIds.has(parsed.projectId) : liveSeatIds.has(parsed.seatId);
        if (!alive) {
          changed = true;
          continue;
        }
        nextUnread[threadKey] = count;
      }
      if (!changed) return state;
      return {
        unreadByThread: nextUnread,
        ...summarizeUnread(nextUnread),
      };
    });
  },

  reset: () => {
    seenEntryKeys.clear();
    set((state) => ({
      unreadByThread: {},
      unreadBySeat: {},
      unreadByPod: {},
      totalUnread: 0,
      desktopVisibleThreads: state.desktopVisibleThreads,
      pocketVisibleThread: state.pocketVisibleThread,
      latestIncoming: null,
    }));
  },
}));
