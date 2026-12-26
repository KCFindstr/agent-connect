/**
 * Pure utilities for the Live Guild Activity Timeline: deduplication, newest-first sorting,
 * ring-buffer capping (200 entries), unread tracking, filter-group matching, tone mapping,
 * relative timestamp formatting, and localized message lookup.
 */
import type { ActivityWireEntry, ActivityWireKind, ProjectId, ProjectPod, TreatKind } from "@acr/shared-types";

import { translate, type Locale, type TranslateFn, type TranslationKey, type TranslationParams } from "../../i18n";
import { seatNoticeCode, seatNoticeText } from "../../services/seatNotices";
import type { ToneName } from "../../ui/lib/tones";

export type ActivityTranslationKey = Extract<TranslationKey, `activity.${string}`>;

export const ACTIVITY_MAX_ENTRIES = 200;

export type ActivityFilterKind = "all" | "turns" | "approvals" | "subagents" | "speech" | "workspace";

export const ACTIVITY_FILTER_KINDS: readonly ActivityFilterKind[] = [
  "all",
  "turns",
  "approvals",
  "subagents",
  "speech",
  "workspace",
] as const;

const KIND_TO_FILTER_GROUP: Readonly<Record<ActivityWireKind, Exclude<ActivityFilterKind, "all">>> = {
  turn_started: "turns",
  turn_completed: "turns",
  agent_wake_started: "turns",
  agent_wake_waiting: "turns",
  scheduled_wake_started: "turns",
  scheduled_wake_skipped: "turns",
  approval_requested: "approvals",
  approval_resolved: "approvals",
  subagent_spawned: "subagents",
  subagent_finished: "subagents",
  room_spoke: "speech",
  whiteboard_updated: "workspace",
  treat_given: "workspace",
  arcade_record: "workspace",
  build_edited: "workspace",
  seat_notice: "workspace",
};

const KIND_TO_TONE: Readonly<Record<ActivityWireKind, ToneName>> = {
  turn_started: "sky",
  turn_completed: "mint",
  agent_wake_started: "sky",
  agent_wake_waiting: "neutral",
  scheduled_wake_started: "sky",
  scheduled_wake_skipped: "neutral",
  approval_requested: "rose",
  approval_resolved: "mint",
  subagent_spawned: "lavender",
  subagent_finished: "lavender",
  room_spoke: "mint",
  whiteboard_updated: "sky",
  treat_given: "gold",
  arcade_record: "lavender",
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

/** Format an activity i18n message for the given locale. */
export function formatActivityMessage(
  locale: Locale,
  key: ActivityTranslationKey,
  params?: TranslationParams,
): string {
  return translate(locale, key, params);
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

const CANONICAL_ACTIVITY_TITLES: Readonly<Record<string, TranslationKey>> = {
  "turn started": "activity.event.turnStarted",
  "turn finished": "activity.event.turnFinished",
  "turn interrupted": "activity.event.turnInterrupted",
  "turn failed": "activity.event.turnFailed",
  "turn stopped unexpectedly": "activity.event.turnStoppedUnexpectedly",
  "agent wake started": "activity.event.agentWakeStarted",
  "agent wake waiting": "activity.event.agentWakeWaiting",
  "scheduled check-in started": "activity.event.scheduledWakeStarted",
  "scheduled check-in skipped": "activity.event.scheduledWakeSkipped",
  "subagent spawned": "activity.event.subagentSpawned",
  "subagent finished": "activity.event.subagentFinished",
  "approval requested": "activity.event.approvalRequested",
  "approval resolved by harness": "activity.event.approvalResolvedByHarness",
  "approval decision recorded": "activity.event.approvalDecisionRecorded",
  "codex approval review": "activity.event.codexApprovalReview",
  "whiteboard artifact pinned": "activity.event.whiteboardArtifactPinned",
  "whiteboard artifact uploaded": "activity.event.whiteboardArtifactUploaded",
  "whiteboard message posted": "activity.event.whiteboardMessagePosted",
  "created whiteboard task": "activity.event.whiteboardTaskCreated",
  "whiteboard task created": "activity.event.whiteboardTaskCreated",
  "whiteboard task updated": "activity.event.whiteboardTaskUpdated",
  "whiteboard task deleted": "activity.event.whiteboardTaskDeleted",
  "whiteboard tasks sent to owners": "activity.event.whiteboardTasksSentToOwners",
  "treat given": "activity.event.treatGiven",
  "arcade record": "activity.event.arcadeRecord",
  "build edit applied": "activity.event.buildEditApplied",
  "applied campus layout edit": "activity.event.buildEditApplied",
  "build edit undone": "activity.event.buildEditUndone",
  "campus layout imported": "activity.event.campusLayoutImported",
  "room speech": "activity.event.roomSpoke",
};

const WAKE_WAIT_DETAILS: Readonly<Record<string, TranslationKey>> = {
  project_untrusted: "activity.wakeDetail.project_untrusted",
  stopped: "activity.wakeDetail.stopped",
  asleep: "activity.wakeDetail.asleep",
  wakes_off: "activity.wakeDetail.wakes_off",
  busy: "activity.wakeDetail.busy",
  debounce: "activity.wakeDetail.debounce",
  rate: "activity.wakeDetail.rate",
  silent: "activity.wakeDetail.silent",
  retired: "activity.wakeDetail.retired",
  project_orphaned: "activity.wakeDetail.project_orphaned",
};

const SCHEDULED_WAKE_SKIP_DETAILS: Readonly<Record<string, TranslationKey>> = {
  quiet: "activity.scheduledSkipDetail.quiet",
  outside_active_hours: "activity.scheduledSkipDetail.outside_active_hours",
  busy: "activity.scheduledSkipDetail.busy",
  rate: "activity.scheduledSkipDetail.rate",
  cli_not_ready: "activity.scheduledSkipDetail.cli_not_ready",
  cli_limit: "activity.scheduledSkipDetail.cli_limit",
  cli_unavailable: "activity.scheduledSkipDetail.cli_unavailable",
  auth: "activity.scheduledSkipDetail.auth",
  quota: "activity.scheduledSkipDetail.quota",
  asleep: "activity.scheduledSkipDetail.asleep",
  stopped: "activity.scheduledSkipDetail.stopped",
  wakes_off: "activity.scheduledSkipDetail.wakes_off",
  project_untrusted: "activity.scheduledSkipDetail.project_untrusted",
  silent: "activity.scheduledSkipDetail.silent",
  work_focused_excluded: "activity.scheduledSkipDetail.work_focused_excluded",
  retired: "activity.scheduledSkipDetail.retired",
  project_orphaned: "activity.scheduledSkipDetail.project_orphaned",
};

const WAKE_PROMPT_DETAILS: Readonly<Record<string, TranslationKey>> = {
  look_around: "autoWake.prompt.builtin.look_around",
  board_triage: "autoWake.prompt.builtin.board_triage",
  status_note: "autoWake.prompt.builtin.status_note",
  social: "autoWake.prompt.builtin.social",
  custom: "autoWake.prompt.custom",
};

const TURN_OUTCOME_DETAILS: Readonly<Record<string, TranslationKey>> = {
  completed: "activity.turnOutcome.completed",
  interrupted: "activity.turnOutcome.interrupted",
  failed: "activity.turnOutcome.failed",
  rejected: "activity.turnOutcome.rejected",
  indeterminate: "activity.turnOutcome.indeterminate",
};

const TASK_STATUS_KEYS: Readonly<Record<string, TranslationKey>> = {
  todo: "whiteboard.task.todo",
  in_progress: "whiteboard.task.in_progress",
  review: "whiteboard.task.review",
  blocked: "whiteboard.task.blocked",
  done: "whiteboard.task.done",
  archived: "whiteboard.task.archived",
};

const TREAT_KEYS: Readonly<Record<TreatKind, TranslationKey>> = {
  headpat: "treat.kind.headpat",
  honey_scone: "treat.kind.honey_scone",
  mana_parfait: "treat.kind.mana_parfait",
  mvp_trophy: "treat.kind.mvp_trophy",
};

/** The English treat names the daemon writes into `treat_given` details. */
export const DAEMON_TREAT_LABELS: Readonly<Record<TreatKind, string>> = {
  headpat: "Headpat",
  honey_scone: "Honey Scone",
  mana_parfait: "Mana Parfait",
  mvp_trophy: "MVP Trophy",
};

const TREAT_BY_LABEL: ReadonlyMap<string, TreatKind> = new Map(
  (Object.entries(DAEMON_TREAT_LABELS) as Array<[TreatKind, string]>).map(([treat, label]) => [label.toLowerCase(), treat]),
);

/** The daemon's `treat_given` detail: `Honey Scone (+300 coins)`, or just `Headpat` for a free headpat. */
export function daemonTreatDetail(treat: TreatKind, coins: number): string {
  return coins > 0 ? `${DAEMON_TREAT_LABELS[treat]} (+${coins} coins)` : DAEMON_TREAT_LABELS[treat];
}

const STATION_KEYS: Readonly<Record<string, TranslationKey>> = {
  coding_desk: "campus.station.coding_desk",
  browser_bay: "campus.station.browser_bay",
  drawing_corner: "campus.station.drawing_corner",
  research_nook: "campus.station.research_nook",
  guild_whiteboard: "campus.station.guild_whiteboard",
  quest_bell: "campus.station.quest_bell",
  decor: "campus.station.decor",
  rug_pod: "campus.station.rug_pod",
};

const WB_STATUS_PAREN_RE = /^Updated whiteboard task \(([a-z_]+)\)$/i;
const WB_STATUS_COLON_RE = /^Updated whiteboard task status:\s*([a-z_]+)$/i;
const WB_SENT_RE = /^Sent (\d+) task\(s\) to (\d+) owner\(s\)$/i;
/** The daemon writes `<Treat> (+<coins> coins)` (or the bare treat name) and `New best score: <score>`. */
const TREAT_DETAIL_RE = /^(.+?)(?:\s*\(\+(\d+) coins\))?$/i;
const ARCADE_RECORD_DETAIL_RE = /^New best score:\s*(\d+)$/i;
const BUILD_BATCH_APPLIED_RE = /^Applied batch layout update \((\d+) edits\)$/i;
const BUILD_BATCH_REVERTED_RE = /^Reverted batch layout update \((\d+) edits\)$/i;
const BUILD_PLACED_RE = /^Placed ([a-z_]+) object$/i;
const BUILD_PAINTED_TILE_RE = /^Painted floor tile \((-?\d+),\s*(-?\d+)\)$/i;
const BUILD_REMOVED_TILE_RE = /^Removed floor tile \((-?\d+),\s*(-?\d+)\)$/i;

/** Localize daemon-emitted activity titles (including `seat_notice` codes) while keeping custom text intact. */
export function localizeActivityTitle(entry: ActivityWireEntry, t: TranslateFn): string {
  if (entry.kind === "seat_notice") {
    const notice = seatNoticeCode(entry.title);
    if (notice) return seatNoticeText(t, notice);
  }
  const normalized = entry.title.trim().toLowerCase();
  const key = CANONICAL_ACTIVITY_TITLES[normalized];
  return key ? t(key) : entry.title;
}

/** Localize structured or canonical daemon activity details into the active UI locale. */
export function localizeActivityDetail(
  entry: ActivityWireEntry,
  pod: Pick<ProjectPod, "trusted"> | null,
  t: TranslateFn,
): string | null {
  if (entry.kind === "seat_notice" && seatNoticeCode(entry.title) !== null) return null;
  const raw = entry.detail?.trim() ?? "";
  if (!raw) return null;

  if (entry.kind === "agent_wake_waiting") {
    if (raw === "project_untrusted" && pod?.trusted) {
      return t("activity.wakeDetail.project_untrusted_resolved");
    }
    const key = WAKE_WAIT_DETAILS[raw];
    if (key) return t(key);
  }
  if (entry.kind === "scheduled_wake_skipped") {
    const key = SCHEDULED_WAKE_SKIP_DETAILS[raw];
    if (key) return t(key);
  }
  if (entry.kind === "scheduled_wake_started") {
    const key = WAKE_PROMPT_DETAILS[raw];
    if (key) return t(key);
  }
  if (entry.kind === "turn_completed") {
    const directOutcome = TURN_OUTCOME_DETAILS[raw.toLowerCase()];
    if (directOutcome) return t(directOutcome);
  }
  if (entry.kind === "approval_resolved" && raw === "cli_reviewer") {
    return t("activity.detail.cliReviewer");
  }
  if (entry.kind === "whiteboard_updated") {
    const bareStatus = TASK_STATUS_KEYS[raw.toLowerCase()];
    if (bareStatus) return t(bareStatus);
    const statusMatch = WB_STATUS_PAREN_RE.exec(raw) ?? WB_STATUS_COLON_RE.exec(raw);
    if (statusMatch) {
      const code = statusMatch[1]!.toLowerCase();
      const statusKey = TASK_STATUS_KEYS[code];
      return t("activity.detail.whiteboardTaskStatus", { status: statusKey ? t(statusKey) : code });
    }
    const sentMatch = WB_SENT_RE.exec(raw);
    if (sentMatch) {
      return t("activity.detail.whiteboardTasksSent", {
        tasks: Number(sentMatch[1]),
        owners: Number(sentMatch[2]),
      });
    }
  }
  if (entry.kind === "treat_given") {
    const treatMatch = TREAT_DETAIL_RE.exec(raw);
    const treat = treatMatch ? TREAT_BY_LABEL.get(treatMatch[1]!.trim().toLowerCase()) : undefined;
    if (treatMatch && treat) {
      const coins = treatMatch[2] === undefined ? 0 : Number(treatMatch[2]);
      return coins > 0 ? t("activity.detail.treatGiven", { treat: t(TREAT_KEYS[treat]), coins }) : t(TREAT_KEYS[treat]);
    }
  }
  if (entry.kind === "arcade_record") {
    const recordMatch = ARCADE_RECORD_DETAIL_RE.exec(raw);
    if (recordMatch) return t("activity.detail.arcadeRecord", { score: Number(recordMatch[1]) });
  }
  if (entry.kind === "build_edited") {
    const batchApplied = BUILD_BATCH_APPLIED_RE.exec(raw);
    if (batchApplied) {
      return t("activity.detail.buildBatchApplied", { count: Number(batchApplied[1]) });
    }
    const batchReverted = BUILD_BATCH_REVERTED_RE.exec(raw);
    if (batchReverted) {
      return t("activity.detail.buildBatchReverted", { count: Number(batchReverted[1]) });
    }
    const placed = BUILD_PLACED_RE.exec(raw);
    if (placed) {
      const kindCode = placed[1]!.toLowerCase();
      const stationKey = STATION_KEYS[kindCode];
      return t("activity.detail.buildPlacedObject", { kind: stationKey ? t(stationKey) : kindCode });
    }
    const painted = BUILD_PAINTED_TILE_RE.exec(raw);
    if (painted) {
      return t("activity.detail.buildPaintedTile", { gx: Number(painted[1]), gz: Number(painted[2]) });
    }
    const removedTile = BUILD_REMOVED_TILE_RE.exec(raw);
    if (removedTile) {
      return t("activity.detail.buildRemovedTile", { gx: Number(removedTile[1]), gz: Number(removedTile[2]) });
    }
    switch (raw.toLowerCase()) {
      case "moved campus object":
        return t("activity.detail.buildMovedObject");
      case "removed campus object":
        return t("activity.detail.buildRemovedObject");
      case "restored orphaned project anchor":
        return t("activity.detail.buildRestoredProject");
      case "unassigned desk project anchor":
        return t("activity.detail.buildUnassignedDesk");
      case "reverted campus build edit":
        return t("activity.detail.buildReverted");
      default:
        break;
    }
  }
  return raw;
}
