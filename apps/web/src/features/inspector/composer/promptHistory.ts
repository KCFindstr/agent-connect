/**
 * Per-thread sent prompt history (50 entries by default, consecutive duplicates collapsed) and
 * per-thread draft stash (`Ctrl/Cmd+S`). Safe in SSR and Node unit tests with `sessionStorage`
 * guarded behind `typeof window !== "undefined"` and `try/catch` over an in-memory fallback.
 */

import type { Draft } from "./drafts";

export const DEFAULT_HISTORY_ENTRIES = 50;
const HISTORY_STORAGE_PREFIX = "acr:prompt-history:v1:";
const STASH_STORAGE_PREFIX = "acr:prompt-stash:v1:";

const historyByThread = new Map<string, readonly string[]>();
const stashByThread = new Map<string, string>();
const fullStashByThread = new Map<string, Draft>();
const stashListeners = new Set<() => void>();

function getSessionStorage(): Storage | null {
  try {
    if (typeof window === "undefined") return null;
    const storage = window.sessionStorage;
    return storage && typeof storage.getItem === "function" && typeof storage.setItem === "function" ? storage : null;
  } catch {
    return null;
  }
}

function historyStorageKey(threadKey: string): string {
  return `${HISTORY_STORAGE_PREFIX}${threadKey}`;
}

function stashStorageKey(threadKey: string): string {
  return `${STASH_STORAGE_PREFIX}${threadKey}`;
}

function emitStashedDraftChanged(): void {
  for (const listener of stashListeners) listener();
}

function loadPersistedHistory(threadKey: string, limit: number): readonly string[] | null {
  const storage = getSessionStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(historyStorageKey(threadKey));
    if (raw === null) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    const entries = parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
    return entries.slice(-limit);
  } catch {
    return null;
  }
}

function persistHistory(threadKey: string, entries: readonly string[]): void {
  const storage = getSessionStorage();
  if (!storage) return;
  try {
    if (entries.length === 0) storage.removeItem(historyStorageKey(threadKey));
    else storage.setItem(historyStorageKey(threadKey), JSON.stringify(entries));
  } catch {
    // Ignore storage quota or security errors; in-memory state stays authoritative.
  }
}

function loadPersistedStash(threadKey: string): string | null {
  const storage = getSessionStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(stashStorageKey(threadKey));
    return typeof raw === "string" && raw.trim().length > 0 ? raw : null;
  } catch {
    return null;
  }
}

function persistStash(threadKey: string, text: string | null): void {
  const storage = getSessionStorage();
  if (!storage) return;
  try {
    if (text === null) storage.removeItem(stashStorageKey(threadKey));
    else storage.setItem(stashStorageKey(threadKey), text);
  } catch {
    // Ignore storage quota or security errors; in-memory state stays authoritative.
  }
}

/** Returns sent prompts for `threadKey` in oldest-to-newest order (up to `limit`). */
export function getPromptHistory(threadKey: string, limit = DEFAULT_HISTORY_ENTRIES): readonly string[] {
  const cached = historyByThread.get(threadKey);
  if (cached !== undefined) return cached.length > limit ? cached.slice(-limit) : cached;
  const loaded = loadPersistedHistory(threadKey, Math.max(limit, DEFAULT_HISTORY_ENTRIES));
  if (loaded !== null) {
    const frozen = Object.freeze([...loaded]);
    historyByThread.set(threadKey, frozen);
    return frozen.length > limit ? frozen.slice(-limit) : frozen;
  }
  return Object.freeze([]);
}

/** Records a non-blank sent prompt for `threadKey`, collapsing consecutive identical sends. */
export function recordPromptHistory(threadKey: string, text: string, limit = DEFAULT_HISTORY_ENTRIES): void {
  if (text.trim().length === 0) return;
  const current = getPromptHistory(threadKey, limit);
  if (current[current.length - 1] === text) return;
  const next = Object.freeze([...current, text].slice(-limit));
  historyByThread.set(threadKey, next);
  persistHistory(threadKey, next);
}

/** Stashes non-blank raw draft text for `threadKey` and notifies subscribers. */
export function stashDraft(threadKey: string, text: string): void {
  if (text.trim().length === 0) return;
  fullStashByThread.delete(threadKey);
  stashByThread.set(threadKey, text);
  persistStash(threadKey, text);
  emitStashedDraftChanged();
}

function summarizeFullDraftForPreview(draft: Draft): string {
  if (draft.text.trim().length > 0) return draft.text;
  if (draft.files.length > 0) return draft.files.map((file) => file.name).join(", ");
  if (draft.artifactMentions.length > 0) return draft.artifactMentions.map((ref) => ref.title).join(", ");
  if (draft.btwMentions.length > 0) return draft.btwMentions.map((ref) => ref.title).join(", ");
  if (draft.lineComments.length > 0) return draft.lineComments.map((comment) => comment.title).join(", ");
  if (draft.imageAnnotations.length > 0) return draft.imageAnnotations.map((annotation) => annotation.title).join(", ");
  if (draft.mentions.length > 0) return draft.mentions.join(" ");
  return "";
}

/** Stashes a complete draft (text, files, mentions, artifacts, comments, annotations) in memory. */
export function stashFullDraft(threadKey: string, draft: Draft): void {
  const preview = summarizeFullDraftForPreview(draft);
  if (preview.trim().length === 0) return;
  fullStashByThread.set(threadKey, {
    text: draft.text,
    files: [...draft.files],
    mentions: [...draft.mentions],
    artifactMentions: [...draft.artifactMentions],
    btwMentions: [...draft.btwMentions],
    lineComments: [...draft.lineComments],
    imageAnnotations: [...draft.imageAnnotations],
  });
  stashByThread.set(threadKey, preview);
  persistStash(threadKey, draft.text.trim().length > 0 ? draft.text : null);
  emitStashedDraftChanged();
}

/** Returns the stashed draft for `threadKey`, or `null` if none exists. */
export function getStashedDraft(threadKey: string): string | null {
  const cached = stashByThread.get(threadKey);
  if (cached !== undefined) return cached;
  const loaded = loadPersistedStash(threadKey);
  if (loaded !== null) {
    stashByThread.set(threadKey, loaded);
    return loaded;
  }
  return null;
}

/** Returns and clears a stashed full draft if one was saved for `threadKey`, or `null`. */
export function popStashedFullDraft(threadKey: string): Draft | null {
  const full = fullStashByThread.get(threadKey);
  if (full === undefined) return null;
  fullStashByThread.delete(threadKey);
  stashByThread.delete(threadKey);
  persistStash(threadKey, null);
  emitStashedDraftChanged();
  return full;
}

/**
 * Updates a file inside a stashed full draft (for example when an upload that was in flight
 * while the draft was stashed completes or fails). Returns `true` if the file key was found
 * in the stashed draft, `false` otherwise.
 */
export function updateStashedDraftFile(
  threadKey: string,
  fileKey: string,
  updater: (file: Draft["files"][number]) => Draft["files"][number],
): boolean {
  const full = fullStashByThread.get(threadKey);
  if (full === undefined) return false;
  if (!full.files.some((item) => item.key === fileKey)) return false;
  const nextFiles = full.files.map((item) => (item.key === fileKey ? updater(item) : item));
  const nextDraft: Draft = { ...full, files: nextFiles };
  fullStashByThread.set(threadKey, nextDraft);
  const preview = summarizeFullDraftForPreview(nextDraft);
  if (preview.trim().length > 0) {
    stashByThread.set(threadKey, preview);
  }
  emitStashedDraftChanged();
  return true;
}

/** Returns and clears the stashed draft for `threadKey`, notifying subscribers when cleared. */
export function popStashedDraft(threadKey: string): string | null {
  const current = getStashedDraft(threadKey);
  if (current === null) return null;
  fullStashByThread.delete(threadKey);
  stashByThread.delete(threadKey);
  persistStash(threadKey, null);
  emitStashedDraftChanged();
  return current;
}

/** Clears any stashed draft for `threadKey` and notifies subscribers if one existed. */
export function clearStashedDraft(threadKey: string): void {
  const existed = getStashedDraft(threadKey) !== null || fullStashByThread.has(threadKey);
  fullStashByThread.delete(threadKey);
  stashByThread.delete(threadKey);
  persistStash(threadKey, null);
  if (existed) emitStashedDraftChanged();
}

/** Subscribes to stashed-draft changes across threads. Returns an unsubscribe callback. */
export function subscribeStashedDraft(listener: () => void): () => void {
  stashListeners.add(listener);
  return () => {
    stashListeners.delete(listener);
  };
}
