/** Developer log: what a page notes about a failed request, and how pages of entries join. */
import type { DevLogEntry, DevLogPage } from "@acr/shared-types";

import { dropClientLog, pendingClientLog, recordClientLog, traceRequest } from "../../services/clientLog";
import { MAX_SHOWN_ENTRIES, addNewerEntries, addOlderEntries, logFileName, readAllEntries, toJsonLines } from "./devLogModel";

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`devLog: ${message}`);
}

const entry = (seq: number): DevLogEntry => ({ seq, at: "2026-12-28T08:00:00.000Z", level: "info", source: "daemon", target: "t", message: `m${seq}` });
const range = (from: number, to: number): DevLogEntry[] => Array.from({ length: to - from + 1 }, (_, index) => entry(from + index));

export async function runDevLogTests(): Promise<{ passed: number }> {
  let passed = 0;

  // 1. A request the browser gave up on keeps the browser's own words, its time and the gap before it.
  dropClientLog(pendingClientLog());
  let now = 1_000;
  const clock = (): number => now;
  traceRequest("GET", "/api/v1/snapshot", clock);
  now = 181_000;
  const trace = traceRequest("GET", "/api/v1/projects/{projectId}/files/read", clock);
  now = 211_000;
  trace.failed(new TypeError("Load failed"), "send");
  const [noted] = pendingClientLog();
  assert(
    noted?.fields?.error === "TypeError: Load failed" && noted.fields.durationMs === 30_000 && noted.fields.sinceLastRequestMs === 180_000,
    "error, duration and gap are noted",
  );
  assert(noted?.fields?.route === "/api/v1/projects/{projectId}/files/read" && noted.fields.phase === "send", "the route template is noted, not the ids");
  trace.failed(new DOMException("Aborted", "AbortError"), "send");
  assert(pendingClientLog().length === 1, "a request the page cancelled is no failure");
  passed += 1;

  // 2. The buffer is bounded, and sending drops only what was sent.
  for (let index = 0; index < 80; index += 1) recordClientLog({ level: "warn", target: "web.test", message: `${index}` });
  const sent = pendingClientLog();
  assert(sent.length === 50 && sent.at(-1)?.message === "79", "the newest 50 are kept");
  recordClientLog({ level: "warn", target: "web.test", message: "late" });
  dropClientLog(sent);
  assert(pendingClientLog().map(({ message }) => message).join() === "late", "an entry noted while sending stays");
  dropClientLog(pendingClientLog());
  passed += 1;

  // 3. Newer and older pages join without repeats.
  const shown = range(10, 12);
  assert(addNewerEntries(shown, range(11, 14)).map(({ seq }) => seq).join() === "10,11,12,13,14", "newer entries once");
  assert(addNewerEntries(shown, range(9, 12)) === shown, "nothing new changes nothing");
  assert(addNewerEntries(range(1, MAX_SHOWN_ENTRIES), [entry(MAX_SHOWN_ENTRIES + 1)]).length === MAX_SHOWN_ENTRIES, "the list on screen is bounded");
  assert(addOlderEntries(shown, range(8, 10)).map(({ seq }) => seq).join() === "8,9,10,11,12", "older entries once");
  passed += 1;

  // 4. Export reads back to the start, or to the cap.
  const stored = range(1, 25);
  const read = (beforeSeq: number | undefined): Promise<DevLogPage> => {
    const older = stored.filter(({ seq }) => beforeSeq === undefined || seq < beforeSeq);
    return Promise.resolve({ entries: older.slice(-10), hasMore: older.length > 10 });
  };
  assert((await readAllEntries(read, 100)).map(({ seq }) => seq).join() === stored.map(({ seq }) => seq).join(), "every entry in order");
  assert((await readAllEntries(read, 15)).map(({ seq }) => seq).join() === range(11, 25).map(({ seq }) => seq).join(), "the newest up to the cap");
  assert(toJsonLines(range(1, 2)).split("\n").length === 3 && logFileName(new Date(2026, 0, 2, 3, 4)) === "acr-log-20260102-0304.jsonl", "one line per entry");
  passed += 1;

  return { passed };
}
