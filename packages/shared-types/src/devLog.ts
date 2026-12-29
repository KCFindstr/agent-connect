import type { IsoTimestamp } from "./ids";

export type DevLogLevel = "error" | "warn" | "info" | "debug";

/** `daemon`: backend log. `request`: one HTTP request the daemon answered. `client`: reported by a page. */
export type DevLogSource = "daemon" | "request" | "client";

/** One developer-mode log entry. It never holds message text, keys or cookies. */
export interface DevLogEntry {
  /** Grows by one per entry and starts over with each daemon start. */
  seq: number;
  at: IsoTimestamp;
  level: DevLogLevel;
  source: DevLogSource;
  /** Module, route or client area. */
  target: string;
  message: string;
  fields?: Record<string, string | number | boolean | null>;
}

export interface DevLogQuery {
  /** Only entries after this one; used while following the log. */
  afterSeq?: number;
  /** Only entries before this one; used to page back. */
  beforeSeq?: number;
  /** This level and the more severe ones. */
  level?: DevLogLevel;
  source?: DevLogSource;
  text?: string;
  limit?: number;
}

export interface DevLogPage {
  /** Oldest first. */
  entries: DevLogEntry[];
  /** Older entries exist. */
  hasMore: boolean;
}

/** An entry a page reports. The daemon adds `seq`, `at` and `source`, and redacts it again. */
export interface ClientLogEntry {
  /** When it happened on the device. */
  occurredAt: IsoTimestamp;
  level: DevLogLevel;
  target: string;
  message: string;
  fields?: Record<string, string | number | boolean | null>;
}

export const MAX_CLIENT_LOG_ENTRIES = 50;
