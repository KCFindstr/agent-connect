/**
 * Pure utilities for the Live Guild Activity Timeline: deduplication, newest-first sorting,
 * ring-buffer capping (200 entries), unread tracking, filter-group matching, tone mapping,
 * relative timestamp formatting, and localized message lookup.
 */
import type { ActivityWireEntry, ActivityWireKind, ProjectId } from "@acr/shared-types";

import type { Locale, TranslationParams } from "../../i18n/types";
import { EN_ACTIVITY, type ActivityTranslationKey } from "../../i18n/en.activity";
import { ZH_CN_ACTIVITY } from "../../i18n/zh-CN.activity";
import type { ToneName } from "../../ui/lib/tones";

export const ACTIVITY_MAX_ENTRIES = 200;

export type ActivityFilterKind = "all" | "turns" | "approvals" | "subagents" | "workspace";

export const ACTIVITY_FILTER_KINDS: readonly ActivityFilterKind[] = [
  "all",
  "turns",
  "approvals",
  "subagents",
  "workspace",
] as const;

const KIND_TO_FILTER_GROUP: Readonly<Record<ActivityWireKind, Exclude<ActivityFilterKind, "all">>> = {
  turn_started: "turns",
  turn_completed: "turns",
  agent_wake_started: "turns",
  agent_wake_waiting: "turns",
  approval_requested: "approvals",
  approval_resolved: "approvals",
  subagent_spawned: "subagents",
  subagent_finished: "subagents",
  whiteboard_updated: "workspace",
  reward_granted: "workspace",
  build_edited: "workspace",
  seat_notice: "workspace",
};

const KIND_TO_TONE: Readonly<Record<ActivityWireKind, ToneName>> = {
  turn_started: "sky",
  turn_completed: "mint",
  agent_wake_started: "sky",
  agent_wake_waiting: "neutral",
  approval_requested: "rose",
  approval_resolved: "mint",
  subagent_spawned: "lavender",
  subagent_finished: "lavender",
  whiteboard_updated: "sky",
  reward_granted: "gold",
  build_edited: "wood",
  seat_notice: "gold",
};

export function activityFilterGroupOf(kind: ActivityWireKind): Exclude<ActivityFilterKind, "all"> {
  return KIND_TO_FILTER_GROUP[kind];
}

export function activityToneOf(kind: ActivityWireKind): ToneName {
  return KIND_TO_TONE[kind];
}

export function activityKindLabelKey(kind: ActivityWireKind): ActivityTranslationKey {
  return `activity.kind.${kind}`;
}

export function activityFilterLabelKey(filter: ActivityFilterKind): ActivityTranslationKey {
  return `activity.filter.${filter}`;
}

export function matchesActivityFilter(
  entry: ActivityWireEntry,
  filterKind: ActivityFilterKind,
  filterProjectId: ProjectId | "all",
): boolean {
  if (filterProjectId !== "all" && entry.projectId !== filterProjectId) return false;
  if (filterKind === "all") return true;
  return activityFilterGroupOf(entry.kind) === filterKind;
}

export function filterActivityEntries(
  entries: readonly ActivityWireEntry[],
  filterKind: ActivityFilterKind,
  filterProjectId: ProjectId | "all",
): ActivityWireEntry[] {
  if (filterKind === "all" && filterProjectId === "all") return [...entries];
  return entries.filter((entry) => matchesActivityFilter(entry, filterKind, filterProjectId));
}

/** Every word must appear somewhere in the entry: its title, detail, agent or project name. */
export function searchActivityEntries(
  entries: readonly ActivityWireEntry[],
  query: string,
  namesOf: (entry: ActivityWireEntry) => readonly string[],
): ActivityWireEntry[] {
  const words = query.toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [...entries];
  return entries.filter((entry) => {
    const text = [entry.title, entry.detail ?? "", ...namesOf(entry)].join("\n").toLocaleLowerCase();
    return words.every((word) => text.includes(word));
  });
}

/** The kinds behind a filter, or null when it lets everything through. */
export function activityKindsOf(filter: ActivityFilterKind): readonly ActivityWireKind[] | null {
  return filter === "all" ? null : (Object.keys(KIND_TO_FILTER_GROUP) as ActivityWireKind[]).filter((kind) => KIND_TO_FILTER_GROUP[kind] === filter);
}

/** The longest search word that could stand in a stored title or detail; agent and project names are not stored there. */
export function serverSearchWord(query: string, names: readonly string[]): string | null {
  const known = names.map((name) => name.toLocaleLowerCase());
  const words = query.toLocaleLowerCase().split(/\s+/).filter((word) => word !== "" && !known.some((name) => name.includes(word)));
  return words.reduce<string | null>((best, word) => (best === null || word.length > best.length ? word : best), null);
}

const RFC3339_FRAC_RE =
  /^(\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?([Zz]|[+-]\d{2}:\d{2})$/;

interface ParsedTimestamp {
  wholeSecMs: number;
  nanos: number;
}

function parseTimestampPrecise(iso: string): ParsedTimestamp {
  const match = RFC3339_FRAC_RE.exec(iso);
  if (match) {
    const wholeSecMs = Date.parse(`${match[1]}${match[3]}`);
    if (!Number.isNaN(wholeSecMs)) {
      const frac = match[2] ?? "";
      const nanos = frac.length > 0 ? Number(frac.padEnd(9, "0")) : 0;
      return { wholeSecMs, nanos };
    }
  }
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed)
    ? { wholeSecMs: Number.NEGATIVE_INFINITY, nanos: 0 }
    : { wholeSecMs: parsed, nanos: 0 };
}

/** Deterministic newest-first ordering by nanosecond-accurate timestamp (with ISO string and id tie-breakers). */
export function compareActivityNewestFirst(a: ActivityWireEntry, b: ActivityWireEntry): number {
  const pa = parseTimestampPrecise(a.createdAt);
  const pb = parseTimestampPrecise(b.createdAt);
  const secDiff = pb.wholeSecMs - pa.wholeSecMs;
  if (secDiff !== 0) return secDiff;
  const nanoDiff = pb.nanos - pa.nanos;
  if (nanoDiff !== 0) return nanoDiff;
  const isoDiff = b.createdAt.localeCompare(a.createdAt);
  if (isoDiff !== 0) return isoDiff;
  return b.id.localeCompare(a.id);
}

export function sortActivityNewestFirst(entries: readonly ActivityWireEntry[]): ActivityWireEntry[] {
  return [...entries].sort(compareActivityNewestFirst);
}

export interface MergeActivityResult {
  entries: ActivityWireEntry[];
  addedCount: number;
}

/**
 * Merge `incoming` into `existing`, deduplicating by `id` (incoming wins so refreshed or
 * re-localized records stay current), sorting newest first, and capping at `maxEntries`.
 */
export function mergeActivityEntries(
  existing: readonly ActivityWireEntry[],
  incoming: readonly ActivityWireEntry[],
  maxEntries: number = ACTIVITY_MAX_ENTRIES,
): MergeActivityResult {
  const cap = Math.max(0, Math.floor(maxEntries));
  if (cap === 0) return { entries: [], addedCount: 0 };

  const existingIds = new Set<string>();
  const byId = new Map<string, ActivityWireEntry>();
  for (let i = 0; i < existing.length; i += 1) {
    const entry = existing[i];
    if (!entry) continue;
    existingIds.add(entry.id);
    byId.set(entry.id, entry);
  }
  for (let i = 0; i < incoming.length; i += 1) {
    const entry = incoming[i];
    if (!entry) continue;
    byId.set(entry.id, entry);
  }

  const entries = sortActivityNewestFirst([...byId.values()]).slice(0, cap);
  let addedCount = 0;
  for (const entry of entries) {
    if (!existingIds.has(entry.id)) addedCount += 1;
  }
  return { entries, addedCount };
}

export interface InsertActivityResult {
  entries: ActivityWireEntry[];
  isNew: boolean;
}

/** Insert or update one live entry while enforcing deduplication, sort order, and the 200-entry cap. */
export function insertActivityEntry(
  existing: readonly ActivityWireEntry[],
  entry: ActivityWireEntry,
  maxEntries: number = ACTIVITY_MAX_ENTRIES,
): InsertActivityResult {
  const { entries, addedCount } = mergeActivityEntries(existing, [entry], maxEntries);
  return { entries, isNew: addedCount > 0 };
}

/** Unread count increments only when the drawer is closed and the pushed entry is genuinely new. */
export function computeNextUnreadCount(currentUnread: number, isOpen: boolean, isNew: boolean): number {
  if (isOpen) return 0;
  return isNew ? currentUnread + 1 : currentUnread;
}

const TOKEN_PATTERN = /\{(\w+)\}/g;

/**
 * Format an activity i18n message directly against `EN_ACTIVITY` / `ZH_CN_ACTIVITY` so the
 * activity feature compiles standalone before and after the dictionaries are spread into `en.ts`.
 */
export function formatActivityMessage(
  locale: Locale,
  key: ActivityTranslationKey,
  params?: TranslationParams,
): string {
  const dict = locale === "zh-CN" ? ZH_CN_ACTIVITY : EN_ACTIVITY;
  const template = dict[key];
  if (!params) return template;
  return template.replace(TOKEN_PATTERN, (match: string, name: string) => {
    const value = params[name];
    if (value === undefined) return match;
    return typeof value === "number" ? String(value) : value;
  });
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const JUST_NOW_THRESHOLD_MS = 45_000;

/** Format an ISO timestamp as a compact relative time label (`just now`, `2m ago`, `3h ago`, `2d ago`). */
export function formatRelativeTimestamp(
  iso: string,
  locale: Locale = "en",
  nowMs: number = Date.now(),
): string {
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return formatActivityMessage(locale, "activity.time.justNow");
  const deltaMs = nowMs - parsed;
  if (deltaMs < JUST_NOW_THRESHOLD_MS) {
    return formatActivityMessage(locale, "activity.time.justNow");
  }
  if (deltaMs < HOUR_MS) {
    const minutes = Math.max(1, Math.floor(deltaMs / MINUTE_MS));
    return formatActivityMessage(locale, "activity.time.minutesAgo", { count: minutes });
  }
  if (deltaMs < DAY_MS) {
    const hours = Math.max(1, Math.floor(deltaMs / HOUR_MS));
    return formatActivityMessage(locale, "activity.time.hoursAgo", { count: hours });
  }
  const days = Math.max(1, Math.floor(deltaMs / DAY_MS));
  return formatActivityMessage(locale, "activity.time.daysAgo", { count: days });
}
