/** Store plumbing: the active client handle, error reporting, and pure state helpers. */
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
