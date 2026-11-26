/** Store plumbing: the active client handle, error reporting, and pure state helpers. */
import type { ProjectId, RewardEvent } from "@acr/shared-types";
import type { StoreApi } from "zustand";

import { translateCurrent } from "../../i18n";
import type { ChatEntry, ChatThreadKey, ChatThreads, DaemonClient, DaemonClientListener } from "../../services";
import { DaemonClientError, playChime, toDaemonClientError } from "../../services";
import { pushToast } from "../../ui";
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
export function reportError(error: unknown): void {
  const typed = toDaemonClientError(error);
  pushToast({
    tone: typed.code === "SERVICE_UNAVAILABLE" ? "warning" : "danger",
    title: translateCurrent("errors.title", { code: typed.code }),
    message: typed.message,
  });
  playChime("error");
}

/** Resolve to `fallback` instead of rejecting (optional hydrate surfaces). */
export function settle<T>(promise: Promise<T>, fallback: T): Promise<T> {
  return promise.catch(() => fallback);
}

/** Insert or replace (by `id`) a chat entry immutably. */
export function upsertThreadEntry(threads: ChatThreads, threadKey: ChatThreadKey, entry: ChatEntry): ChatThreads {
  const thread = threads[threadKey] ?? [];
  const index = thread.findIndex((existing) => existing.id === entry.id);
  const next = index >= 0 ? thread.map((existing, i) => (i === index ? entry : existing)) : [...thread, entry];
  return { ...threads, [threadKey]: next };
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
    const seen = new Set((merged[key] ?? []).map((entry) => entry.id));
    const combined = [...(merged[key] ?? []), ...entries.filter((entry) => !seen.has(entry.id))];
    merged[key] = combined.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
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
