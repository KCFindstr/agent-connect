/** Store plumbing: the active client handle, error reporting, and pure state helpers. */
import type { GuildSettings, ProjectId, RewardEvent } from "@acr/shared-types";
import type { StoreApi } from "zustand";

import type { WhiteboardSnapshot } from "../../services/types";
import { chatEntryKey, compareChatEntries, isQueuedUserEntry, reconcileChatEntry } from "../../services/chatHistory";
import { rejectionMessage } from "../../services/errors";
import { translateCurrent } from "../../i18n";
import type { ChatEntry, ChatThreadKey, ChatThreads, DaemonClient, DaemonClientListener } from "../../services";
import { DaemonClientError, toDaemonClientError } from "../../services";
import { pushToast } from "../../ui";
import { playSound } from "../soundChoices";
import type { GuildStore } from "./types";

export type GuildSet = StoreApi<GuildStore>["setState"];
export type GuildGet = StoreApi<GuildStore>["getState"];

let activeClient: DaemonClient | null = null;
let unsubscribeActive: (() => void) | null = null;

export function getClient(): DaemonClient {
  if (!activeClient) throw new DaemonClientError("SERVICE_UNAVAILABLE", translateCurrent("errors.notConnected"));
  return activeClient;
}

export function installClient(client: DaemonClient, listener: DaemonClientListener): void {
  unsubscribeActive?.();
  if (activeClient && activeClient !== client) activeClient.dispose();
  activeClient = client;
  unsubscribeActive = client.subscribe(listener);
}

export interface ScopeOrigin {
  readonly client: DaemonClient;
  readonly sessionGen: number;
  readonly epoch: number | null;
}

/** Capture the active `(client, sessionGen, confirmedEpoch)` tuple before dispatching async work. */
export function captureScopeOrigin(get: GuildGet, epochOverride?: number | null): ScopeOrigin {
  const state = get();
  return {
    client: getClient(),
    sessionGen: state.sessionGen,
    epoch: epochOverride !== undefined ? epochOverride : state.confirmedEpoch,
  };
}

/**
 * Exact `(client, sessionGen, confirmedEpoch)` equality check (P1 #2).
 * A captured `null` epoch matches ONLY `null` and never matches a later confirmed epoch.
 */
export function isScopeOriginActive(get: GuildGet, origin: ScopeOrigin): boolean {
  const state = get();
  return (
    activeClient === origin.client &&
    state.sessionGen === origin.sessionGen &&
    state.confirmedEpoch === origin.epoch
  );
}

/** Scope-qualified key for `savingProjectCounts` & editor busy state so retired writes never lock a new scope (P1 #1). */
export function projectSavingKey(
  sessionGen: number,
  confirmedEpoch: number | null,
  projectId: ProjectId,
): string {
  return `${sessionGen}:${confirmedEpoch ?? "none"}:${projectId}`;
}

// ── Shared per-resource apply-generation fences (R9 P2 #1) ──────────────────

const appliedWhiteboardGen = new Map<ProjectId, number>();
let appliedLedgerGen = 0;

/** Reset per-scope apply fences on scope reset, epoch rollover, unauthorized, or transport switch. */
export function resetResourceApplyFences(): void {
  appliedWhiteboardGen.clear();
  appliedLedgerGen = 0;
}

/** Claim apply authority for `projectId` ONLY if no higher dispatch generation has already applied in this scope. */
export function tryClaimWhiteboardApply(projectId: ProjectId, dispatchGen: number): boolean {
  const floor = appliedWhiteboardGen.get(projectId) ?? 0;
  if (dispatchGen < floor) return false;
  appliedWhiteboardGen.set(projectId, dispatchGen);
  return true;
}

/** Claim apply authority for `ledgers` ONLY if no higher dispatch generation has already applied in this scope. */
export function tryClaimLedgerApply(dispatchGen: number): boolean {
  if (dispatchGen < appliedLedgerGen) return false;
  appliedLedgerGen = dispatchGen;
  return true;
}

/** Toast + soft error chime for a failed daemon call. */
export function reportError(error: unknown, agent?: string): void {
  const typed = toDaemonClientError(error);
  pushToast({
    tone: typed.code === "SERVICE_UNAVAILABLE" ? "warning" : "danger",
    title: translateCurrent("errors.title"),
    message: rejectionMessage(typed, agent),
  });
  playSound("error");
}

/** Resolve to `fallback` instead of rejecting (optional hydrate surfaces). */
export function settle<T>(promise: Promise<T>, fallback: T): Promise<T> {
  return promise.catch(() => fallback);
}

function hasPositiveSeq(entry: ChatEntry): boolean {
  return typeof entry.seq === "number" && Number.isFinite(entry.seq) && entry.seq > 0;
}

function insertOrderedEntry(entries: readonly ChatEntry[], entry: ChatEntry): ChatEntry[] {
  const next = [...entries];
  if (!hasPositiveSeq(entry)) {
    // Keep unsynced local entries immune to host/client clock skew: queued entries append at the
    // end, while active local entries sit at the tail of non-queued entries.
    if (isQueuedUserEntry(entry)) {
      next.push(entry);
      return next;
    }
    const firstQueuedIdx = next.findIndex(isQueuedUserEntry);
    if (firstQueuedIdx >= 0) {
      next.splice(firstQueuedIdx, 0, entry);
      return next;
    }
    next.push(entry);
    return next;
  }
  const insertAt = next.findIndex((existing) => {
    if (isQueuedUserEntry(existing) && !isQueuedUserEntry(entry)) return true;
    if (!isQueuedUserEntry(existing) && isQueuedUserEntry(entry)) return false;
    if (hasPositiveSeq(existing)) return compareChatEntries(entry, existing) < 0;
    return false;
  });
  if (insertAt < 0) {
    next.push(entry);
  } else {
    next.splice(insertAt, 0, entry);
  }
  return next;
}

/** Insert or replace a chat entry, keeping queued prompts anchored at the tail and repositioning entries when their daemon `seq` advances. */
export function upsertThreadEntry(threads: ChatThreads, threadKey: ChatThreadKey, entry: ChatEntry): ChatThreads {
  const thread = threads[threadKey] ?? [];
  const key = chatEntryKey(entry);
  const index = thread.findIndex((existing) => existing.id === entry.id || chatEntryKey(existing) === key);
  if (index >= 0) {
    const existing = thread[index]!;
    const reconciled = reconcileChatEntry(existing, entry);
    const sameOrderSlot =
      reconciled.seq === existing.seq && isQueuedUserEntry(reconciled) === isQueuedUserEntry(existing);
    if (sameOrderSlot) {
      const next = thread.map((item, i) => (i === index ? reconciled : item));
      return { ...threads, [threadKey]: next };
    }
    const withoutExisting = thread.filter((_, i) => i !== index);
    return { ...threads, [threadKey]: insertOrderedEntry(withoutExisting, reconciled) };
  }
  return { ...threads, [threadKey]: insertOrderedEntry(thread, entry) };
}

/** Transition any surviving `"sending"` prompt entries to `"unknown"` on a same-credential reset (R10 P2 #4). */
export function markSendingAsUnknown(threads: ChatThreads): ChatThreads {
  let changed = false;
  const next: ChatThreads = {};
  for (const [key, entries] of Object.entries(threads)) {
    let threadChanged = false;
    const updated = entries.map((entry) => {
      if (entry.kind === "message" && entry.delivery === "sending") {
        threadChanged = true;
        return { ...entry, delivery: "unknown" as const };
      }
      return entry;
    });
    if (threadChanged) changed = true;
    next[key] = threadChanged ? updated : entries;
  }
  return changed ? next : threads;
}

/** Merge two thread maps, de-duplicating entries by id and keeping chronological order. */
export function mergeThreads(base: ChatThreads, extra: ChatThreads): ChatThreads {
  const merged: ChatThreads = { ...base };
  for (const [key, entries] of Object.entries(extra)) {
    // A page for one character must not re-sort or invalidate every other open chat.
    if (!Object.hasOwn(base, key)) {
      merged[key] = entries;
      continue;
    }
    const combined = new Map((merged[key] ?? []).map((entry) => [chatEntryKey(entry), entry]));
    for (const entry of entries) {
      const entryKey = chatEntryKey(entry);
      const current = combined.get(entryKey);
      combined.set(entryKey, current === undefined ? entry : reconcileChatEntry(entry, current));
    }
    merged[key] = [...combined.values()].sort(compareChatEntries);
  }
  return merged;
}

/** Replace-or-append by a key, preserving order. */
export function upsertBy<T>(items: readonly T[], item: T, key: (value: T) => string): T[] {
  const id = key(item);
  const index = items.findIndex((existing) => key(existing) === id);
  return index >= 0 ? items.map((existing, i) => (i === index ? item : existing)) : [...items, item];
}

/** Merge fetched and credential-scoped local reward events by `rewardId`, newest first without duplicates (R11 P2 #2). */
export function mergeRewardEvents(
  fetched: readonly RewardEvent[],
  local: readonly RewardEvent[],
): RewardEvent[] {
  if (local.length === 0) return [...fetched];
  if (fetched.length === 0) return [...local];
  const seen = new Set<string>();
  const merged: RewardEvent[] = [];
  for (const event of [...local, ...fetched]) {
    if (seen.has(event.rewardId)) continue;
    seen.add(event.rewardId);
    merged.push(event);
  }
  return merged.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** Post replies report delivery failures. Keep them on the post across board refreshes. */
export function retainWhiteboardDelivery(board: WhiteboardSnapshot, previous?: WhiteboardSnapshot): WhiteboardSnapshot {
  const failures = new Map(previous?.guildPosts.filter((post) => post.undelivered?.length).map((post) => [post.postId, post.undelivered]));
  if (failures.size === 0) return board;
  return {
    ...board,
    guildPosts: board.guildPosts.map((post) => {
      const undelivered = failures.get(post.postId);
      return post.undelivered === undefined && undelivered ? { ...post, undelivered } : post;
    }),
  };
}

/**
 * Scope-bound pending optimistic settings patches shared between `adminActions` and
 * `connectionActions` so incoming `settings` events fold queued edits on top of the fetched
 * confirmed base instead of briefly reverting them.
 */
export class SettingsOverlay {
  private nextPatchId = 1;
  private readonly pendingByScope = new Map<string, Array<{ id: number; patch: Partial<GuildSettings> }>>();

  add(scopeKey: string, patch: Partial<GuildSettings>): number {
    const id = this.nextPatchId;
    this.nextPatchId += 1;
    const list = this.pendingByScope.get(scopeKey) ?? [];
    list.push({ id, patch });
    this.pendingByScope.set(scopeKey, list);
    return id;
  }

  drop(scopeKey: string, id: number): void {
    const list = this.pendingByScope.get(scopeKey);
    if (!list) return;
    const idx = list.findIndex((entry) => entry.id === id);
    if (idx >= 0) list.splice(idx, 1);
    if (list.length === 0) this.pendingByScope.delete(scopeKey);
  }

  fold(scopeKey: string, confirmed: GuildSettings | null): GuildSettings | null {
    if (!confirmed) return null;
    const list = this.pendingByScope.get(scopeKey);
    if (!list || list.length === 0) return { ...confirmed };
    let merged: GuildSettings = { ...confirmed };
    for (const entry of list) merged = { ...merged, ...entry.patch };
    return merged;
  }

  clear(): void {
    this.pendingByScope.clear();
  }
}
