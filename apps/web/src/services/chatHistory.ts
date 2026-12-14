import type { ChatHistoryPage, ChatWireEntry } from "@acr/shared-types";

import type { ChatEntry, ChatThreads } from "./types";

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

export function compareChatEntries(a: ChatEntry, b: ChatEntry): number {
  const aQueued = isQueuedUserEntry(a);
  const bQueued = isQueuedUserEntry(b);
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
  if (seq === null && attachments === undefined) return primary;
  return {
    ...primary,
    ...(seq !== null ? { seq } : {}),
    ...(attachments !== undefined ? { attachments } : {}),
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
          if (oldTime > newTime || (oldTime === newTime && !settledUserEntry)) return false;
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
        ...(entry.clientRequestId === null ? {} : { clientRequestId: entry.clientRequestId }),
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
      return {
        ...base, kind: "message", author: "agent", authorLabel: entry.authorLabel, seatId,
        text: truncated ? entry.text + "\n\n[Response truncated]" : entry.text,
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
    case "diff":
      return { ...base, kind: "diff", seatId, filePath: "", unifiedDiff: entry.summary };
  }
}

/** Keep a prompt's UI identity when its local entry is replaced by the daemon entry. */
export function chatEntryKey(entry: ChatEntry): string {
  return entry.kind === "message" && entry.author === "human" && entry.clientRequestId !== undefined
    ? "request:" + entry.clientRequestId : entry.id;
}
