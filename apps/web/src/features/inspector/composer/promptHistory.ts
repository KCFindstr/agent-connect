/**
 * Per-thread sent prompt history (max 50 entries, consecutive duplicates collapsed) and
 * per-thread draft stash (`Ctrl/Cmd+S`). Safe in SSR and Node unit tests with `sessionStorage`
 * guarded behind `typeof window !== "undefined"` and `try/catch` over an in-memory fallback.
 */

const MAX_HISTORY_ENTRIES = 50;
const HISTORY_STORAGE_PREFIX = "acr:prompt-history:v1:";
const STASH_STORAGE_PREFIX = "acr:prompt-stash:v1:";

const historyByThread = new Map<string, readonly string[]>();
const stashByThread = new Map<string, string>();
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

function loadPersistedHistory(threadKey: string): readonly string[] | null {
  const storage = getSessionStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(historyStorageKey(threadKey));
    if (raw === null) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    const entries = parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
    return entries.slice(-MAX_HISTORY_ENTRIES);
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

/** Returns sent prompts for `threadKey` in oldest-to-newest order (up to 50). */
export function getPromptHistory(threadKey: string): readonly string[] {
  const cached = historyByThread.get(threadKey);
  if (cached !== undefined) return cached;
  const loaded = loadPersistedHistory(threadKey);
  if (loaded !== null) {
    const frozen = Object.freeze([...loaded]);
    historyByThread.set(threadKey, frozen);
    return frozen;
  }
  return Object.freeze([]);
}

/** Records a non-blank sent prompt for `threadKey`, collapsing consecutive identical sends. */
export function recordPromptHistory(threadKey: string, text: string): void {
  if (text.trim().length === 0) return;
  const current = getPromptHistory(threadKey);
  if (current[current.length - 1] === text) return;
  const next = Object.freeze([...current, text].slice(-MAX_HISTORY_ENTRIES));
  historyByThread.set(threadKey, next);
  persistHistory(threadKey, next);
}

/** Stashes non-blank raw draft text for `threadKey` and notifies subscribers. */
export function stashDraft(threadKey: string, text: string): void {
  if (text.trim().length === 0) return;
  stashByThread.set(threadKey, text);
  persistStash(threadKey, text);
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

/** Returns and clears the stashed draft for `threadKey`, notifying subscribers when cleared. */
export function popStashedDraft(threadKey: string): string | null {
  const current = getStashedDraft(threadKey);
  if (current === null) return null;
  stashByThread.delete(threadKey);
  persistStash(threadKey, null);
  emitStashedDraftChanged();
  return current;
}

/** Clears any stashed draft for `threadKey` and notifies subscribers if one existed. */
export function clearStashedDraft(threadKey: string): void {
  const existed = getStashedDraft(threadKey) !== null;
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
