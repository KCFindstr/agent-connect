/** Developer log: what a page notes about a failed request, and how pages of entries join. */
import type { DevLogEntry, DevLogPage } from "@acr/shared-types";

import { dropClientLog, pendingClientLog, recordClientLog, traceRequest } from "../../services/clientLog";
import { MAX_SHOWN_ENTRIES, addNewerEntries, addOlderEntries, logFileName, readAllEntries, readEntriesAround, toJsonLines } from "./devLogModel";
import { addDevLogTerm, idFieldNames, matchesDevLogSearch, parseDevLogSearch } from "./devLogSearch";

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

  // 5. The search text holds `name=value` terms next to a phrase.
  const search = parseDevLogSearch('lost  connection seat_id=s-1 -target="a \\"b\\" \\\\c" x= "a=b"');
  assert(search.phrase === 'lost connection x= "a=b"', `the rest is one phrase: ${search.phrase}`);
  assert(JSON.stringify(search.terms) === JSON.stringify([{ name: "seat_id", value: "s-1", hide: false }, { name: "target", value: 'a "b" \\c', hide: true }]), "terms with and without quotes");
  for (const value of ["plain", "two words", 'C:\\a "b"', "a=b", "", "/api/v1/snapshot"]) {
    assert(parseDevLogSearch(addDevLogTerm("", { name: "k", value, hide: true })).terms[0]?.value === value, `the value comes back: ${value}`);
  }
  assert(parseDevLogSearch('message="Slow tu').terms.length === 0, "a quote still being typed is no term");
  passed += 1;

  // 6. A new term replaces what it contradicts and leaves the rest.
  const only = (value: string) => ({ name: "seat_id", value, hide: false });
  const hide = (value: string) => ({ name: "seat_id", value, hide: true });
  assert(addDevLogTerm("slow seat_id=a op_id=1", only("b")) === "slow op_id=1 seat_id=b", "one value to keep per name");
  assert(addDevLogTerm("-seat_id=a -seat_id=b", only("a")) === "-seat_id=b seat_id=a", "showing a hidden value");
  assert(addDevLogTerm("seat_id=a -seat_id=b", hide("a")) === "-seat_id=b -seat_id=a", "hiding a shown value");
  assert(addDevLogTerm("seat_id=a", only("a")) === "seat_id=a", "the same term once");
  passed += 1;

  // 7. Terms compare whole values of fields and of the entry's own columns.
  const seat: DevLogEntry = { ...entry(1), message: "Turn failed", fields: { seat_id: "s-1", status: 500, requestId: 7 } };
  const matches = (text: string): boolean => matchesDevLogSearch(seat, parseDevLogSearch(text));
  assert(matches("seat_id=s-1") && matches("status=500") && matches('message="turn failed"') && matches("level=info failed"), "kept");
  assert(!matches("seat_id=s") && !matches("-status=500") && !matches("missing=1") && !matches("seat_id=s-1 other"), "dropped");
  assert(matches("-missing=1") && matches("-seat_id=s-2"), "hiding what an entry does not have keeps it");
  assert(idFieldNames(seat).join() === "seat_id,requestId", "fields that name an agent, operation or request");
  passed += 1;

  // 8. A context has the entries on both sides, and the entry itself even when a filter drops it.
  const around = async (seq: number, limit: number) =>
    readEntriesAround(entry(seq), ({ beforeSeq, afterSeq }, count) => {
      const held = stored.filter((one) => one.seq !== seq && (beforeSeq === undefined || one.seq < beforeSeq) && (afterSeq === undefined || one.seq > afterSeq));
      return Promise.resolve({ entries: beforeSeq === undefined ? held.slice(0, count) : held.slice(-count), hasMore: held.length > count });
    }, limit);
  const middle = await around(12, 3);
  assert(middle.entries.map(({ seq }) => seq).join() === "9,10,11,12,13,14,15" && middle.hasMore && middle.hasNewer, "both sides");
  const last = await around(25, 3);
  assert(last.entries.at(-1)?.seq === 25 && !last.hasNewer, "nothing after the newest entry");
  passed += 1;

  return { passed };
}
