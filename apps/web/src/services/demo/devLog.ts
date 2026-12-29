/** A seeded developer log for the demo: daemon, request and client entries of every level. */
import type { ClientLogEntry, DevLogEntry, DevLogLevel, DevLogPage, DevLogQuery } from "@acr/shared-types";

import { matchesDevLogSearch, parseDevLogSearch } from "../../features/dev-log/devLogSearch";
import { isoAgo, nowIso } from "./constants";

const LEVEL_RANK: Record<DevLogLevel, number> = { error: 0, warn: 1, info: 2, debug: 3 };
const DEFAULT_LIMIT = 100;
const SEED_COUNT = 40;
const STEP_MS = 7_000;

type Fields = NonNullable<DevLogEntry["fields"]>;
type Seed = Pick<DevLogEntry, "level" | "source" | "target" | "message"> & { fields?: Fields };

const ROUTES = ["/api/v1/snapshot", "/api/v1/settings", "/api/v1/whiteboard", "/api/v1/quota-resets", "/api/v1/projects/pod-acr-core/files/read"];

function seedAt(index: number): Seed {
  const kind = index % 5;
  if (index === 31) {
    return {
      level: "error",
      source: "client",
      target: "web.fetch",
      message: "Request failed",
      fields: { error: "TypeError: Load failed", durationMs: 30_014, sinceLastRequestMs: 187_220, lastProtocol: "h3" },
    };
  }
  if (kind === 0) {
    const level: DevLogLevel = index % 15 === 0 ? "warn" : "info";
    return { level, source: "daemon", target: ["acr_daemon::companion", "acr_daemon::scheduler", "acr_drivers::codex"][index % 3] ?? "acr_daemon", message: level === "warn" ? "Slow turn admission" : "Seat runtime updated", fields: { seat_id: index % 10 === 0 ? "seat-claude-lead" : "seat-codex-lead" } };
  }
  if (kind === 1) return { level: "debug", source: "daemon", target: "acr_core::sqlite", message: "Checkpointed the write-ahead log" };
  const status = index % 11 === 0 ? 500 : index % 7 === 0 ? 404 : 200;
  return {
    level: status >= 500 ? "error" : status >= 400 ? "warn" : "info",
    source: "request",
    target: ROUTES[index % ROUTES.length] ?? "/api/v1/snapshot",
    message: status === 200 ? "Request finished" : "Request failed",
    fields: { method: index % 4 === 0 ? "POST" : "GET", route: ROUTES[index % ROUTES.length] ?? "", status, durationMs: 4 + ((index * 37) % 240), protocol: index % 3 === 0 ? "h3" : "h2", finished: true },
  };
}

export class DemoDevLog {
  private entries: DevLogEntry[] = [];
  private seq = 0;

  constructor() {
    for (let index = 0; index < SEED_COUNT; index += 1) {
      this.push(seedAt(index), isoAgo((SEED_COUNT - index) * STEP_MS));
    }
  }

  read(query: DevLogQuery): DevLogPage {
    const search = parseDevLogSearch(query.text ?? "");
    const matches = this.entries.filter(
      (entry) =>
        (query.afterSeq === undefined || entry.seq > query.afterSeq) &&
        (query.beforeSeq === undefined || entry.seq < query.beforeSeq) &&
        (query.level === undefined || LEVEL_RANK[entry.level] <= LEVEL_RANK[query.level]) &&
        (query.source === undefined || entry.source === query.source) &&
        matchesDevLogSearch(entry, search),
    );
    const limit = Math.max(1, query.limit ?? DEFAULT_LIMIT);
    // Following the log reads forward from `afterSeq`; otherwise the newest entries come first in line.
    const page = query.afterSeq === undefined ? matches.slice(-limit) : matches.slice(0, limit);
    const oldest = page[0];
    const hasMore = oldest !== undefined && this.entries.some((entry) => entry.seq < oldest.seq && matches.includes(entry));
    return { entries: page.map((entry) => ({ ...entry })), hasMore };
  }

  clear(): void {
    this.entries = [];
  }

  report(entries: ClientLogEntry[]): void {
    for (const entry of entries) this.push({ source: "client", level: entry.level, target: entry.target, message: entry.message, ...(entry.fields ? { fields: entry.fields } : {}) }, entry.occurredAt);
  }

  private push(seed: Seed, at: string = nowIso()): void {
    this.entries.push({ seq: ++this.seq, at, level: seed.level, source: seed.source, target: seed.target, message: seed.message, ...(seed.fields ? { fields: seed.fields } : {}) });
  }
}
