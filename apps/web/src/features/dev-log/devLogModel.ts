/** Pure list handling of the developer log view. */
import type { DevLogEntry, DevLogPage, DevLogQuery } from "@acr/shared-types";

/** Rows kept on screen; older ones can be read again from the daemon. */
export const MAX_SHOWN_ENTRIES = 1_000;

/** Adds entries by `seq` (oldest first), dropping repeats and the oldest over the cap. */
export function addNewerEntries(shown: readonly DevLogEntry[], page: readonly DevLogEntry[], max = MAX_SHOWN_ENTRIES): readonly DevLogEntry[] {
  const last = shown.at(-1)?.seq ?? 0;
  const fresh = page.filter((entry) => entry.seq > last);
  return fresh.length === 0 ? shown : [...shown, ...fresh].slice(-max);
}

export function addOlderEntries(shown: readonly DevLogEntry[], page: readonly DevLogEntry[]): readonly DevLogEntry[] {
  const first = shown[0]?.seq ?? Infinity;
  return [...page.filter((entry) => entry.seq < first), ...shown];
}

/** Up to `limit` entries before and after `anchor`, and `anchor` itself even if a filter would drop it. */
export async function readEntriesAround(
  anchor: DevLogEntry,
  read: (range: Pick<DevLogQuery, "afterSeq" | "beforeSeq">, limit: number) => Promise<DevLogPage>,
  limit: number,
): Promise<DevLogPage & { hasNewer: boolean }> {
  const [older, newer] = await Promise.all([read({ beforeSeq: anchor.seq }, limit), read({ afterSeq: anchor.seq }, limit)]);
  return { entries: [...older.entries, anchor, ...newer.entries], hasMore: older.hasMore, hasNewer: newer.entries.length === limit };
}

/** Reads back page by page, newest page first, until there is nothing older or `max` entries are here. */
export async function readAllEntries(read: (beforeSeq: number | undefined) => Promise<DevLogPage>, max: number): Promise<DevLogEntry[]> {
  let all: DevLogEntry[] = [];
  let before: number | undefined;
  while (all.length < max) {
    const page = await read(before);
    all = [...page.entries, ...all];
    const oldest = page.entries[0]?.seq;
    if (!page.hasMore || oldest === undefined || oldest === before) break;
    before = oldest;
  }
  return all.slice(-max);
}

/** One JSON object per line, as log tools read it. */
export function toJsonLines(entries: readonly DevLogEntry[]): string {
  return entries.map((entry) => `${JSON.stringify(entry)}\n`).join("");
}

export function logFileName(now: Date): string {
  const two = (value: number): string => String(value).padStart(2, "0");
  return `acr-log-${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}-${two(now.getHours())}${two(now.getMinutes())}.jsonl`;
}
