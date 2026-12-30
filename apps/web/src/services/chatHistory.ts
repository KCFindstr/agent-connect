import type { ChatHistoryPage, ChatMessageRefs, ChatWireEntry } from "@acr/shared-types";

import { translateCurrent } from "../i18n";
import type { ChatEntry, ChatThreads, DaemonClient } from "./types";

const MAX_LOCAL_REQUESTS = 4096;

/** Chrono emits UTC with zero, three, six or nine fractional digits. */
export function comparableChatTimestamp(time: string): string {
  const [second = "", fraction = ""] = time.replace(/Z$/, "").split(".");
  return `${second}.${fraction.padEnd(9, "0")}`;
}

function positiveSeq(entry: ChatEntry): number | null {
  return typeof entry.seq === "number" && Number.isFinite(entry.seq) && entry.seq > 0 ? entry.seq : null;
}

/** Queued prompts have not been received by the agent yet, so they stay anchored at the bottom until dispatched/steered. */
export function isQueuedUserEntry(entry: ChatEntry): boolean {
  return entry.kind === "message" && entry.author === "human" && entry.delivery === "queued";
}

/**
 * Human messages that never took over the running turn (still queued, canceled, rejected/failed,
 * or delivery unconfirmed), so they must not hide an active turn's live status, tool group,
 * overhead bubble, or unread counter.
 */
export function isNonActiveUserEntry(entry: ChatEntry): boolean {
  return (
    entry.kind === "message" &&
    entry.author === "human" &&
    (entry.delivery === "queued" ||
      entry.delivery === "canceled" ||
      entry.delivery === "failed" ||
      entry.delivery === "unknown")
  );
}

export function isQueuedTimelineEntry(entry: ChatEntry): boolean {
  return isQueuedUserEntry(entry) ||
    (entry.kind === "agent_exchange" && entry.direction === "from" && entry.delivery === "queued");
}

/** A receipt waiting for the recipient cannot replace the current turn as the live tail. */
export function isInactiveTimelineEntry(entry: ChatEntry): boolean {
  return entry.kind === "agent_exchange"
    ? entry.direction === "from" && (entry.delivery === "queued" || entry.delivery === "failed")
    : isNonActiveUserEntry(entry);
}

export function compareChatEntries(a: ChatEntry, b: ChatEntry): number {
  const aQueued = isQueuedTimelineEntry(a);
  const bQueued = isQueuedTimelineEntry(b);
  if (aQueued !== bQueued) {
    return aQueued ? 1 : -1;
  }
  const aSeq = positiveSeq(a);
  const bSeq = positiveSeq(b);
  if (aSeq !== null && bSeq !== null && aSeq !== bSeq) {
    return aSeq - bSeq;
  }
  const aMs = Date.parse(a.createdAt);
  const bMs = Date.parse(b.createdAt);
  if (Number.isFinite(aMs) && Number.isFinite(bMs) && aMs !== bMs) {
    return aMs - bMs;
  }
  const timeCmp = comparableChatTimestamp(a.createdAt).localeCompare(comparableChatTimestamp(b.createdAt));
  if (timeCmp !== 0) return timeCmp;
  if (aSeq !== null && bSeq === null) return -1;
  if (aSeq === null && bSeq !== null) return 1;
  return 0;
}

function enrichChatEntry(primary: ChatEntry, secondary: ChatEntry): ChatEntry {
  const seq = positiveSeq(primary) === null ? positiveSeq(secondary) : null;
  const attachments = primary.attachments === undefined ? secondary.attachments : undefined;
  const operationId =
    primary.kind === "message" &&
    secondary.kind === "message" &&
    primary.operationId === undefined &&
    secondary.operationId !== undefined
      ? secondary.operationId
      : undefined;
  if (seq === null && attachments === undefined && operationId === undefined) return primary;
  return {
    ...primary,
    ...(seq !== null ? { seq } : {}),
    ...(attachments !== undefined ? { attachments } : {}),
    ...(operationId !== undefined ? { operationId } : {}),
  };
}

export function reconcileChatEntry(existing: ChatEntry, incoming: ChatEntry): ChatEntry {
  if (existing.turnId !== undefined && incoming.turnId === undefined) {
    return enrichChatEntry(existing, incoming);
  }
  if (incoming.turnId !== undefined && existing.turnId === undefined) {
    return enrichChatEntry(incoming, existing);
  }
  const existingSeq = positiveSeq(existing);
  const incomingSeq = positiveSeq(incoming);
  if (existingSeq !== null && incomingSeq !== null && existingSeq !== incomingSeq) {
    return incomingSeq > existingSeq
      ? enrichChatEntry(incoming, existing)
      : enrichChatEntry(existing, incoming);
  }
  const existingTime = comparableChatTimestamp(existing.updatedAt ?? existing.createdAt);
  const incomingTime = comparableChatTimestamp(incoming.updatedAt ?? incoming.createdAt);
  if (incomingTime > existingTime) {
    return enrichChatEntry(incoming, existing);
  }
  if (existingTime > incomingTime) {
    return enrichChatEntry(existing, incoming);
  }
  if (existing.turnStatus === "streaming" && incoming.turnStatus !== "streaming") {
    return enrichChatEntry(incoming, existing);
  }
  if (incoming.turnStatus === "streaming" && existing.turnStatus !== "streaming") {
    return enrichChatEntry(existing, incoming);
  }
  if (isQueuedUserEntry(existing) && !isQueuedUserEntry(incoming)) {
    return enrichChatEntry(incoming, existing);
  }
  if (isQueuedUserEntry(incoming) && !isQueuedUserEntry(existing)) {
    return enrichChatEntry(existing, incoming);
  }
  return enrichChatEntry(incoming, existing);
}

/** Command echoes stay local; admitted prompts reconcile with the daemon by request id. */
export function createChatProjection() {
  const localRequests = new Set<string>();
  const live = new Map<string, ChatWireEntry>();
  const shouldShow = (entry: ChatWireEntry): boolean =>
    entry.kind !== "user" || entry.clientRequestId === null || !localRequests.has(entry.clientRequestId);

  return {
    rememberCommand(requestId: string): void {
      localRequests.add(requestId);
      if (localRequests.size > MAX_LOCAL_REQUESTS) {
        const oldest = localRequests.values().next().value;
        if (oldest !== undefined) localRequests.delete(oldest);
      }
    },
    clear(): void {
      localRequests.clear();
      live.clear();
    },
    resetLive(): void {
      live.clear();
    },
    shouldPublish(entry: ChatWireEntry): boolean {
      if (!shouldShow(entry)) return false;
      const previous = live.get(entry.id);
      if (previous) {
        if (entry.seq > previous.seq) {
          // A queued prompt repositioned onto a newer sequence on dispatch/steer always supersedes.
        } else if (entry.seq < previous.seq) {
          return false;
        } else {
          const oldTime = comparableChatTimestamp(previous.updatedAt);
          const newTime = comparableChatTimestamp(entry.updatedAt);
          const settledUserEntry = previous.kind === "user" && entry.kind === "user" &&
            ((previous.turnStatus === "streaming" && entry.turnStatus !== "streaming") || previous.delivery !== entry.delivery);
          const changedExchange = previous.kind === "agent_exchange" && entry.kind === "agent_exchange" &&
            previous.delivery !== entry.delivery;
          if (oldTime > newTime || (oldTime === newTime && !settledUserEntry && !changedExchange)) return false;
        }
      }
      live.delete(entry.id);
      live.set(entry.id, entry);
      if (live.size > MAX_LOCAL_REQUESTS) {
        const oldest = live.keys().next().value;
        if (oldest !== undefined) live.delete(oldest);
      }
      return true;
    },
    project(page: ChatHistoryPage): ChatThreads {
      return Object.fromEntries(page.threads.map(({ threadKey, entries }) => [
        threadKey,
        entries
          .filter(shouldShow)
          .map((entry) => {
            const known = live.get(entry.id);
            const useKnown =
              known !== undefined &&
              (known.seq > entry.seq ||
                (known.seq === entry.seq && comparableChatTimestamp(known.updatedAt) > comparableChatTimestamp(entry.updatedAt)));
            return chatEntryForUi(useKnown ? known : entry);
          })
          .sort(compareChatEntries),
      ]));
    },
    projectWithCursors(page: ChatHistoryPage): { threads: ChatThreads; cursors: Record<string, number | null> } {
      const threads: ChatThreads = {};
      const cursors: Record<string, number | null> = {};
      for (const { threadKey, entries, nextCursor } of page.threads) {
        threads[threadKey] = entries
          .filter(shouldShow)
          .map((entry) => {
            const known = live.get(entry.id);
            const useKnown =
              known !== undefined &&
              (known.seq > entry.seq ||
                (known.seq === entry.seq && comparableChatTimestamp(known.updatedAt) > comparableChatTimestamp(entry.updatedAt)));
            return chatEntryForUi(useKnown ? known : entry);
          })
          .sort(compareChatEntries);
        cursors[threadKey] = nextCursor;
      }
      return { threads, cursors };
    },
  };
}

function sentRefs({ isCommand, fileMentions, artifactMentions, comments, btwMentions }: ChatMessageRefs): ChatMessageRefs {
  return {
    ...(isCommand === undefined ? {} : { isCommand }),
    ...(fileMentions === undefined ? {} : { fileMentions }),
    ...(artifactMentions === undefined ? {} : { artifactMentions }),
    ...(comments === undefined ? {} : { comments }),
    ...(btwMentions === undefined ? {} : { btwMentions }),
  };
}

export function chatEntryForUi(entry: ChatWireEntry): ChatEntry {
  const { id, seq, createdAt, updatedAt, seatId, turnId, turnStatus, truncated } = entry;
  const base = {
    id,
    ...(Number.isFinite(seq) && seq > 0 ? { seq } : {}),
    createdAt,
    updatedAt,
    turnId,
    turnStatus,
    truncated,
    ...(entry.rewoundAt === undefined ? {} : { rewoundAt: entry.rewoundAt }),
    ...(entry.attachments === undefined ? {} : { attachments: entry.attachments }),
  };
  switch (entry.kind) {
    case "user":
      return {
        ...base, kind: "message", author: "human", authorLabel: "Guild Master", seatId: null, text: entry.text,
        operationId: id,
        ...(entry.clientRequestId === null ? {} : { clientRequestId: entry.clientRequestId }),
        ...sentRefs(entry),
        delivery: entry.delivery ?? (turnStatus === "failed" ? "failed" : turnStatus === "indeterminate" ? "unknown" : "delivered"),
      };
    case "assistant":
      if (id.startsWith("fork-handoff-") || id.startsWith("turn-error-")) {
        return {
          ...base,
          kind: "message",
          author: "system",
          authorLabel: entry.authorLabel,
          seatId: null,
          text: entry.text,
        };
      }
      // While the reply streams in, its final text can still fill a gap.
      const truncatedNote = truncated && turnStatus !== "streaming"
        ? translateCurrent(
            turnStatus === "indeterminate" || turnStatus === "failed"
              ? "chat.responseInterrupted"
              : "chat.responseTruncated",
          )
        : "";
      return {
        ...base, kind: "message", author: "agent", authorLabel: entry.authorLabel, seatId,
        text: truncatedNote ? `${entry.text}\n\n${truncatedNote}` : entry.text,
      };
    case "tool_call":
      return {
        ...base, kind: "tool_call", seatId, toolName: entry.toolName, title: entry.toolName,
        input: entry.input, output: entry.output,
        ...(entry.category ? { category: entry.category } : {}),
        ...(entry.parsedCommand ? { parsedCommand: entry.parsedCommand } : {}),
        ...(entry.parsedOutput ? { parsedOutput: entry.parsedOutput } : {}),
        status: entry.succeeded === true ? "succeeded" : entry.succeeded === false || turnStatus !== "streaming" ? "failed" : "running",
      };
    case "plan":
      return { ...base, kind: "plan", seatId, text: entry.text };
    case "thinking":
      return { ...base, kind: "thinking", seatId, text: entry.text, updatedAt: entry.updatedAt };
    case "activity":
      return { ...base, kind: "activity", seatId, activity: entry.activity, attempt: entry.attempt ?? null, maxAttempts: entry.maxAttempts ?? null };
    case "status":
      return { ...base, kind: "status", seatId, text: entry.text };
    case "scheduled_wake":
      return { ...base, kind: "scheduled_wake", seatId, promptKey: entry.promptKey ?? null };
    case "quota_resume":
      return { ...base, kind: "quota_resume", seatId };
    case "agent_exchange":
      return {
        ...base,
        kind: "agent_exchange",
        direction: entry.direction,
        fromSeatId: entry.fromSeatId,
        toSeatId: entry.toSeatId,
        peerLabel: entry.peerLabel,
        mode: entry.mode,
        text: entry.text,
        postId: entry.postId,
        delivery: entry.delivery,
      };
    case "diff":
      return { ...base, kind: "diff", seatId, filePath: "", unifiedDiff: entry.summary };
  }
}

/** Keep a prompt's UI identity when its local entry is replaced by the daemon entry. */
export function chatEntryKey(entry: ChatEntry): string {
  return entry.kind === "message" && entry.author === "human" && entry.clientRequestId !== undefined
    ? "request:" + entry.clientRequestId : entry.id;
}

/** Highest positive daemon sequence number present in a thread, or `0` when none are persisted yet. */
export function maxChatEntrySeq(entries: readonly ChatEntry[]): number {
  let maxSeq = 0;
  for (const entry of entries) {
    const seq = positiveSeq(entry);
    if (seq !== null && seq > maxSeq) maxSeq = seq;
  }
  return maxSeq;
}

function isPendingHumanEntry(entry: ChatEntry): boolean {
  return (
    entry.kind === "message" &&
    entry.author === "human" &&
    (entry.delivery === "sending" || entry.delivery === "queued")
  );
}

function isUnsyncedLocalPromptEntry(entry: ChatEntry): boolean {
  return (
    entry.kind === "message" &&
    entry.author === "human" &&
    (entry.delivery === "sending" || entry.delivery === "unknown" || entry.delivery === "failed")
  );
}

/**
 * Optimistically remove entries from the rewound turn onward while preserving any local
 * `"sending"` or newly `"queued"` human prompt submitted after the rewind began.
 */
export function pruneRewoundChatEntries(
  entries: readonly ChatEntry[],
  turnId: string,
  fallbackStartedAt?: string,
): ChatEntry[] {
  let cutIndex = entries.findIndex((entry) => entry.turnId === turnId);
  if (cutIndex < 0 && fallbackStartedAt) {
    const cutoff = comparableChatTimestamp(fallbackStartedAt);
    cutIndex = entries.findIndex(
      (entry) => !isPendingHumanEntry(entry) && comparableChatTimestamp(entry.createdAt) >= cutoff,
    );
  }
  if (cutIndex < 0) return [...entries];
  const kept = entries.slice(0, cutIndex);
  const pendingTail = entries.slice(cutIndex).filter(isPendingHumanEntry);
  return [...kept, ...pendingTail];
}

/**
 * Replace a thread's cached entries with an authoritative daemon page, while retaining
 * any genuinely newer entries created after the refresh began (and optionally unsynced
 * local failed/unknown/sending prompts during a reconnect reconciliation).
 */
export function reconcileRewoundThreadEntries(
  fetched: readonly ChatEntry[],
  current: readonly ChatEntry[],
  rewindStartedAtIso: string,
  maxPreRewindSeq: number,
  options?: { preserveUnsyncedLocalPrompts?: boolean },
): ChatEntry[] {
  const byKey = new Map<string, ChatEntry>();
  const fetchedIds = new Set<string>();
  let seqFloor = maxPreRewindSeq;
  for (const entry of fetched) {
    const seq = positiveSeq(entry);
    if (seq !== null && seq > seqFloor) seqFloor = seq;
    fetchedIds.add(entry.id);
    byKey.set(chatEntryKey(entry), entry);
  }
  const rewindCutoff = comparableChatTimestamp(rewindStartedAtIso);
  const preserveUnsynced = options?.preserveUnsyncedLocalPrompts === true;
  for (const entry of current) {
    const key = chatEntryKey(entry);
    const existing = byKey.get(key);
    if (existing !== undefined) {
      byKey.set(key, reconcileChatEntry(existing, entry));
      continue;
    }
    if (fetchedIds.has(entry.id)) continue;
    const seq = positiveSeq(entry);
    if (seq !== null) {
      if (seq > seqFloor) {
        byKey.set(key, entry);
      }
    } else if (
      comparableChatTimestamp(entry.createdAt) >= rewindCutoff ||
      (preserveUnsynced && isUnsyncedLocalPromptEntry(entry))
    ) {
      byKey.set(key, entry);
    }
  }
  return [...byKey.values()].sort(compareChatEntries);
}

function lastAgentMessageId(entries: readonly ChatEntry[]): string | null {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]!;
    if (entry.kind === "message" && entry.author === "agent" && !entry.id.startsWith("child-prompt-")) {
      return entry.id;
    }
  }
  return null;
}

const MAX_RECONNECT_CHAT_PAGES = 5;

/** A page is authoritative only back to its cursor. Join at an unchanged sequence
 * or page backwards across a gap (e.g. a long disconnect or an offline undo), bounded to avoid unbounded paging. */
export async function reconnectChatPage(
  client: DaemonClient,
  threadKey: string,
  fetched: ChatEntry[],
  cursor: number | null,
  cached: readonly ChatEntry[],
  cachedCursor: number | null,
  isCurrent: () => boolean,
): Promise<{ entries: ChatEntry[]; cursor: number | null }> {
  const oldest = cached.reduce((min, entry) => Math.min(min, positiveSeq(entry) ?? Infinity), Infinity);
  if (cursor === null || cursor <= oldest) return { entries: fetched, cursor };
  const cachedSeqs = new Set(cached.map(positiveSeq));
  const pages = [fetched];
  let before = cursor;
  let fetchedOlderPages = 0;
  while (!cachedSeqs.has(before) && fetchedOlderPages < MAX_RECONNECT_CHAT_PAGES) {
    if (!isCurrent()) break;
    const older = await client.getChatHistoryPage({ threadKey, beforeSeq: before, limit: 100 });
    fetchedOlderPages += 1;
    pages.push(older.threads[threadKey] ?? []);
    const next = older.cursors[threadKey] ?? null;
    if (next === null || next <= oldest) return { entries: pages.reverse().flat(), cursor: next };
    if (next >= before) throw new Error("Chat history cursor did not advance");
    before = next;
  }
  if (!cachedSeqs.has(before)) {
    // Reached page cap across a very large disconnect gap; replace cache cleanly from the fetched suffix.
    return { entries: pages.reverse().flat(), cursor: before };
  }
  const prefix = cached.filter((entry) => (positiveSeq(entry) ?? Infinity) < before);
  return { entries: prefix.concat(...pages.reverse()), cursor: cachedCursor };
}

/**
 * Reconcile all cached chat threads against an authoritative multi-thread daemon snapshot
 * (used on hydration, reconnect, and lag resync). Removes deleted/rewound messages and
 * drops threads that disappeared completely from the daemon, while preserving newer
 * live entries, unsynced local prompts, and threads skipped due to a newer targeted rewind.
 */
export function reconcileAuthoritativeChatThreads(
  fetchedThreads: ChatThreads,
  fetchedCursors: Record<string, number | null>,
  currentThreads: ChatThreads,
  currentCursors: Record<string, number | null>,
  preFetchSeqByThread: ReadonlyMap<string, number>,
  fetchStartedAtIso: string,
  skipThreads?: ReadonlySet<string>,
): {
  threads: ChatThreads;
  cursors: Record<string, number | null>;
  prunedThreads: string[];
} {
  const threads: ChatThreads = {};
  const cursors: Record<string, number | null> = {};
  const prunedThreads: string[] = [];
  const allKeys = new Set([...Object.keys(fetchedThreads), ...Object.keys(currentThreads)]);
  for (const threadKey of allKeys) {
    if (skipThreads?.has(threadKey)) {
      if (Object.hasOwn(currentThreads, threadKey)) {
        threads[threadKey] = currentThreads[threadKey]!;
      }
      if (Object.hasOwn(currentCursors, threadKey)) {
        cursors[threadKey] = currentCursors[threadKey]!;
      }
      continue;
    }
    const hasFetched = Object.hasOwn(fetchedThreads, threadKey);
    const fetched = hasFetched ? (fetchedThreads[threadKey] ?? []) : [];
    const current = currentThreads[threadKey] ?? [];
    const preFetchSeq = preFetchSeqByThread.get(threadKey) ?? 0;
    const reconciled = reconcileRewoundThreadEntries(
      fetched,
      current,
      fetchStartedAtIso,
      preFetchSeq,
      { preserveUnsyncedLocalPrompts: true },
    );
    if (current.length > 0) {
      if (reconciled.length === 0) {
        prunedThreads.push(threadKey);
      } else {
        const beforeTail = lastAgentMessageId(current);
        if (beforeTail !== null && !reconciled.some((entry) => entry.id === beforeTail)) {
          prunedThreads.push(threadKey);
        }
      }
    }
    if (reconciled.length > 0 || hasFetched) {
      threads[threadKey] = reconciled;
      cursors[threadKey] = Object.hasOwn(fetchedCursors, threadKey) ? fetchedCursors[threadKey]! : null;
    }
  }
  return { threads, cursors, prunedThreads };
}
