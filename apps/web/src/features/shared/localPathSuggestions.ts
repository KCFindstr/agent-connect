/** Local folder autocomplete and verbatim recent-path storage. */
const MAX_RECENT_PATHS = 12;
const MAX_SUGGESTIONS = 8;

function storageKey(demo: boolean): string {
  return demo ? "acr.ui.recentRepoPaths.demo" : "acr.ui.recentRepoPaths.live";
}

/** Normalize for matching only. Retain the double separator that identifies a UNC path. */
export function matchKeyOf(path: string): string {
  return path.trim().replace(/\\/g, "/").toLowerCase();
}

function parentDirOf(path: string): string | null {
  const trimmed = path.replace(/[\\/]+$/, "");
  const slash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (slash <= 0 || (/^[\\/]{2}/.test(path) && trimmed.slice(2).split(/[\\/]/).length < 3)) return null;
  return trimmed.slice(0, slash + 1);
}

export function readRecentRepoPaths(demo = false): string[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(storageKey(demo));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .slice(0, MAX_RECENT_PATHS);
  } catch {
    return [];
  }
}

export function recordRecentRepoPath(path: string, demo = false): void {
  if (typeof window === "undefined") return;
  const key = matchKeyOf(path);
  if (!key || key.endsWith("/")) return;
  try {
    const current = readRecentRepoPaths(demo);
    const deduped = [path, ...current.filter((entry) => matchKeyOf(entry) !== key)].slice(0, MAX_RECENT_PATHS);
    window.localStorage.setItem(storageKey(demo), JSON.stringify(deduped));
  } catch {
    // Storage quota or private mode.
  }
}

export function buildLocalPathSuggestions(
  query: string,
  knownPaths: readonly string[],
  liveMatches: readonly string[] = [],
  limit: number = MAX_SUGGESTIONS,
): string[] {
  const needle = matchKeyOf(query);
  const pool = new Map<string, string>();
  const add = (path: string): void => {
    const key = matchKeyOf(path);
    if (key && !pool.has(key)) pool.set(key, path);
  };

  for (const item of liveMatches) add(item);
  for (const item of knownPaths) {
    add(item);
    const parent = parentDirOf(item);
    if (parent) add(parent);
  }

  if (!needle) return [...pool.values()].slice(0, limit);

  const prefixHits: string[] = [];
  const segmentHits: string[] = [];
  for (const [key, candidate] of pool) {
    if (key === needle) continue;
    if (key.startsWith(needle)) {
      prefixHits.push(candidate);
    } else if (key.includes(needle)) {
      segmentHits.push(candidate);
    }
  }
  return [...prefixHits, ...segmentHits].slice(0, limit);
}
