/** The last commands sent from the composer, newest first, kept in this browser. */
const STORAGE_KEY = "acr:recent-commands:v1";
const MAX_RECENT = 20;

export function getRecentCommands(): readonly string[] {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((name): name is string => typeof name === "string").slice(0, MAX_RECENT) : [];
  } catch {
    return [];
  }
}

export function recordRecentCommand(nativeSpelling: string): void {
  try {
    const next = [nativeSpelling, ...getRecentCommands().filter((name) => name !== nativeSpelling)].slice(0, MAX_RECENT);
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Storage may be unavailable; the order then just stays as it was.
  }
}
