/**
 * Unit tests for Live Guild Activity Timeline utilities and Zustand store:
 * - Deduplication by id (merge & live push, incoming refresh wins without false unread)
 * - Chronological newest-first sorting with deterministic tie-breakers
 * - 200-entry ring buffer cap (oldest entries evicted; stale entry beyond cap not counted new)
 * - Unread count increments only when drawer is closed and entry is genuinely new
 * - Filter group matching across all 9 ActivityKinds + Project Pod filter
 * - Relative timestamp formatting in English and Simplified Chinese
 * - Exact EN_ACTIVITY / ZH_CN_ACTIVITY key & placeholder parity (zero U+2014 em-dashes)
 */
import type { ActivityEntry, ActivityKind, CampusSnapshot } from "@acr/shared-types";

import { translate } from "../../i18n";
import { EN_ACTIVITY } from "../../i18n/en.activity";
import { ZH_CN_ACTIVITY } from "../../i18n/zh-CN.activity";
import type { DaemonClient } from "../../services/types";
import {
  ACTIVITY_LIST_MAX_ITEMS,
  cloneValidActivityEntry,
  cloneValidActivityEntryList,
  cloneValidDaemonEvent,
  isActivityEntry,
  isActivityEntryList,
  isDaemonEvent,
} from "../../services/wireGuards";
import { useActivityStore } from "../../stores/activityStore";
import { getClient, installClient } from "../../stores/guild/support";
import { useGuildStore } from "../../stores/guildStore";
import { useUiStore } from "../../stores/uiStore";
import { buildPaletteCatalog } from "../palette/paletteItems";
import {
  activityKindsOf,
  serverSearchWord,
  ACTIVITY_MAX_ENTRIES,
  activityFilterGroupOf,
  computeNextUnreadCount,
  filterActivityEntries,
  formatRelativeTimestamp,
  insertActivityEntry,
  matchesActivityFilter,
  mergeActivityEntries,
  sortActivityNewestFirst,
} from "./activityUtils";

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) {
    throw new Error(`activityUtils test failed: ${message}`);
  }
}

function makeEntry(
  id: string,
  kind: ActivityKind,
  createdAt: string,
  overrides: Partial<ActivityEntry> = {},
): ActivityEntry {
  return {
    id,
    kind,
    createdAt,
    projectId: "pod-acr-core",
    seatId: "seat-gemini",
    title: `Event ${id}`,
    detail: null,
    ...overrides,
  };
}

export async function runActivityUtilsTests(): Promise<{ passed: number }> {
  let passed = 0;

  // 1. Deduplication & newest-first chronological sorting.
  {
    const a = makeEntry("act-1", "turn_started", "2026-12-01T10:00:00.000Z");
    const b = makeEntry("act-2", "turn_completed", "2026-12-01T10:05:00.000Z");
    const c = makeEntry("act-3", "approval_requested", "2026-12-01T10:02:00.000Z");
    const sorted = sortActivityNewestFirst([a, b, c]);
    assert(
      sorted.map((item) => item.id).join(",") === "act-2,act-3,act-1",
      "entries sort strictly newest first",
    );

    const refreshedB = makeEntry("act-2", "turn_completed", "2026-12-01T10:05:00.000Z", {
      title: "Updated title",
    });
    const merged = mergeActivityEntries([a, b], [refreshedB, c]);
    assert(merged.entries.length === 3, "duplicate id is deduplicated");
    assert(merged.addedCount === 1, "only genuinely new ids count toward addedCount");
    assert(merged.entries[0]?.title === "Updated title", "incoming refresh updates existing entry");

    const dupPush = insertActivityEntry(merged.entries, refreshedB);
    assert(!dupPush.isNew, "re-pushing an existing id reports isNew=false");
    assert(dupPush.entries.length === 3, "re-pushing an existing id does not grow list");
    passed += 1;
  }

  // 2. Ring-buffer cap at 200 entries.
  {
    const baseMs = Date.parse("2026-12-01T12:00:00.000Z");
    const batch: ActivityEntry[] = [];
    for (let i = 0; i < 235; i += 1) {
      batch.push(
        makeEntry(`act-${String(i).padStart(3, "0")}`, "turn_completed", new Date(baseMs + i * 1000).toISOString()),
      );
    }
    const merged = mergeActivityEntries([], batch);
    assert(merged.entries.length === ACTIVITY_MAX_ENTRIES, "ring caps at exactly 200 entries");
    assert(merged.entries[0]?.id === "act-234", "newest entry sits at index 0");
    assert(merged.entries[199]?.id === "act-035", "oldest retained entry is the 200th newest");

    // Pushing an entry older than the 200th retained entry evicts it immediately and reports isNew=false.
    const ancient = makeEntry("act-ancient", "build_edited", new Date(baseMs - 60_000).toISOString());
    const ancientPush = insertActivityEntry(merged.entries, ancient);
    assert(ancientPush.entries.length === ACTIVITY_MAX_ENTRIES, "cap stays at 200");
    assert(!ancientPush.isNew, "evicted ancient entry does not count as new");

    // Pushing a newer entry evicts the oldest retained entry and reports isNew=true.
    const brandNew = makeEntry("act-brand-new", "reward_granted", new Date(baseMs + 500_000).toISOString());
    const freshPush = insertActivityEntry(merged.entries, brandNew);
    assert(freshPush.isNew, "brand new entry counts as new");
    assert(freshPush.entries.length === ACTIVITY_MAX_ENTRIES, "cap stays at 200 after live push");
    assert(freshPush.entries[0]?.id === "act-brand-new", "brand new entry is placed at head");
    passed += 1;
  }

  // 3. Unread counter increments only when closed and entry is genuinely new (pure + store).
  {
    assert(computeNextUnreadCount(0, false, true) === 1, "closed + new increments unread");
    assert(computeNextUnreadCount(3, false, false) === 3, "closed + duplicate leaves unread unchanged");
    assert(computeNextUnreadCount(3, true, true) === 0, "open drawer keeps unread at 0");

    useActivityStore.getState().reset();
    const e1 = makeEntry("store-1", "turn_started", "2026-12-01T10:01:00.000Z");
    const e2 = makeEntry("store-2", "approval_requested", "2026-12-01T10:02:00.000Z");
    const e3 = makeEntry("store-3", "reward_granted", "2026-12-01T10:03:00.000Z");

    useActivityStore.getState().pushEntry(e1);
    useActivityStore.getState().pushEntry(e1); // duplicate
    useActivityStore.getState().pushEntry(e2);
    assert(useActivityStore.getState().unreadCount === 2, "store counts 2 unique unread entries while closed");
    assert(useActivityStore.getState().entries[0]?.id === "store-2", "store keeps newest first");

    useActivityStore.getState().openDrawer();
    assert(useActivityStore.getState().open === true, "openDrawer opens drawer");
    assert(useActivityStore.getState().unreadCount === 0, "openDrawer clears unread count");

    useActivityStore.getState().pushEntry(e3);
    assert(useActivityStore.getState().unreadCount === 0, "pushEntry while open does not increment unread");

    useActivityStore.getState().closeDrawer();
    assert(useActivityStore.getState().open === false, "closeDrawer closes drawer");
    useActivityStore.getState().reset();
    assert(useActivityStore.getState().entries.length === 0, "reset clears store entries");
    passed += 1;
  }

  // 4. Filter group matching across all 9 ActivityKinds + Project Pod filtering.
  {
    assert(activityFilterGroupOf("turn_started") === "turns", "turn_started -> turns");
    assert(activityFilterGroupOf("turn_completed") === "turns", "turn_completed -> turns");
    assert(activityFilterGroupOf("approval_requested") === "approvals", "approval_requested -> approvals");
    assert(activityFilterGroupOf("approval_resolved") === "approvals", "approval_resolved -> approvals");
    assert(activityFilterGroupOf("subagent_spawned") === "subagents", "subagent_spawned -> subagents");
    assert(activityFilterGroupOf("subagent_finished") === "subagents", "subagent_finished -> subagents");
    assert(activityFilterGroupOf("whiteboard_updated") === "workspace", "whiteboard_updated -> workspace");
    assert(activityFilterGroupOf("reward_granted") === "workspace", "reward_granted -> workspace");
    assert(activityFilterGroupOf("build_edited") === "workspace", "build_edited -> workspace");

    const sample: ActivityEntry[] = [
      makeEntry("f-1", "turn_started", "2026-12-01T10:05:00.000Z", { projectId: "pod-a" }),
      makeEntry("f-2", "approval_resolved", "2026-12-01T10:04:00.000Z", { projectId: "pod-a" }),
      makeEntry("f-3", "subagent_finished", "2026-12-01T10:03:00.000Z", { projectId: "pod-b" }),
      makeEntry("f-4", "build_edited", "2026-12-01T10:02:00.000Z", { projectId: "pod-b" }),
    ];

    assert(filterActivityEntries(sample, "all", "all").length === 4, "all + all matches all entries");
    assert(filterActivityEntries(sample, "turns", "all").length === 1, "turns filter matches turns");
    assert(filterActivityEntries(sample, "approvals", "pod-a").length === 1, "approvals + pod-a matches");
    assert(filterActivityEntries(sample, "approvals", "pod-b").length === 0, "approvals + pod-b yields empty");
    assert(matchesActivityFilter(sample[3]!, "workspace", "pod-b"), "build_edited matches workspace + pod-b");
    passed += 1;
  }

  // 5. Relative timestamp formatting (en & zh-CN).
  {
    const now = Date.parse("2026-12-01T12:00:00.000Z");
    const ago = (ms: number): string => new Date(now - ms).toISOString();

    assert(formatRelativeTimestamp(ago(10_000), "en", now) === "just now", "10s ago -> just now");
    assert(formatRelativeTimestamp(ago(-15_000), "en", now) === "just now", "future timestamp -> just now");
    assert(formatRelativeTimestamp("not-a-date", "en", now) === "just now", "invalid timestamp -> just now");
    assert(formatRelativeTimestamp(ago(2 * 60_000), "en", now) === "2m ago", "2m ago in en");
    assert(formatRelativeTimestamp(ago(3 * 3600_000), "en", now) === "3h ago", "3h ago in en");
    assert(formatRelativeTimestamp(ago(2 * 86400_000), "en", now) === "2d ago", "2d ago in en");

    assert(formatRelativeTimestamp(ago(10_000), "zh-CN", now) === "刚刚", "10s ago in zh-CN");
    assert(formatRelativeTimestamp(ago(5 * 60_000), "zh-CN", now) === "5 分钟前", "5m ago in zh-CN");
    assert(formatRelativeTimestamp(ago(4 * 3600_000), "zh-CN", now) === "4 小时前", "4h ago in zh-CN");
    assert(formatRelativeTimestamp(ago(3 * 86400_000), "zh-CN", now) === "3 天前", "3d ago in zh-CN");
    passed += 1;
  }

  // 6. EN_ACTIVITY and ZH_CN_ACTIVITY key, placeholder, and em-dash parity.
  {
    const enKeys = Object.keys(EN_ACTIVITY).sort();
    const zhKeys = Object.keys(ZH_CN_ACTIVITY).sort();
    assert(enKeys.length === zhKeys.length, "EN_ACTIVITY and ZH_CN_ACTIVITY key counts match");
    const placeholders = (text: string): string =>
      [...text.matchAll(/\{(\w+)\}/g)]
        .map((match) => match[1])
        .sort()
        .join(",");
    const emDash = String.fromCharCode(0x2014);
    for (const key of enKeys as (keyof typeof EN_ACTIVITY)[]) {
      assert(key in ZH_CN_ACTIVITY, `missing zh-CN key ${key}`);
      assert(
        placeholders(EN_ACTIVITY[key]) === placeholders(ZH_CN_ACTIVITY[key]),
        `placeholder mismatch for ${key}`,
      );
      assert(!EN_ACTIVITY[key].includes(emDash), `em-dash forbidden in EN_ACTIVITY[${key}]`);
      assert(!ZH_CN_ACTIVITY[key].includes(emDash), `em-dash forbidden in ZH_CN_ACTIVITY[${key}]`);
    }
    passed += 1;
  }

  // 7. Strict bounded Activity ingress validation & store boundary enforcement (P1-2, P2-1).
  {
    const valid = makeEntry("valid-1", "turn_started", "2026-12-01T10:00:00.000Z");
    assert(isActivityEntry(valid), "valid RFC 3339 entry passes");
    assert(
      isActivityEntry(makeEntry("valid-offset", "build_edited", "2026-12-01T10:00:00+08:00", { projectId: null, seatId: null, detail: "" })),
      "valid RFC 3339 entry with timezone offset and nullable fields passes",
    );

    // Invalid timestamps + years 0000..0099 (must not remap to 1900..1999).
    assert(!isActivityEntry(makeEntry("bad-ts-1", "turn_started", "not-a-date")), "rejects garbage timestamp");
    assert(!isActivityEntry(makeEntry("bad-ts-2", "turn_started", "2026-02-30T10:00:00Z")), "rejects impossible calendar date");
    assert(!isActivityEntry(makeEntry("bad-ts-3", "turn_started", "2026-12-01")), "rejects date-only non-RFC3339 string");
    assert(isActivityEntry(makeEntry("yr-0050", "turn_started", "0050-03-15T10:00:00Z")), "accepts valid year 0050 timestamp");
    assert(!isActivityEntry(makeEntry("yr-0050-bad", "turn_started", "0050-02-29T10:00:00Z")), "rejects non-leap Feb 29 in year 0050");
    assert(isActivityEntry(makeEntry("yr-0000-leap", "turn_started", "0000-02-29T10:00:00Z")), "accepts ISO leap Feb 29 in year 0000 (not remapped to 1900)");

    // Rust-aligned Unicode scalar caps (detail <= 1000 scalars, title <= 240 scalars including supplementary-plane emoji).
    assert(!isActivityEntry(makeEntry("", "turn_started", "2026-12-01T10:00:00Z")), "rejects empty id");
    assert(!isActivityEntry(makeEntry("x".repeat(129), "turn_started", "2026-12-01T10:00:00Z")), "rejects id > 128 chars");
    assert(!isActivityEntry(makeEntry("ok", "turn_started", "2026-12-01T10:00:00Z", { title: "" })), "rejects empty title");
    assert(isActivityEntry(makeEntry("ok-emoji", "turn_started", "2026-12-01T10:00:00Z", { title: "🚀".repeat(240) })), "accepts 240 supplementary-plane scalars in title");
    assert(!isActivityEntry(makeEntry("bad-emoji", "turn_started", "2026-12-01T10:00:00Z", { title: "🚀".repeat(241) })), "rejects 241 supplementary-plane scalars in title");
    assert(isActivityEntry(makeEntry("ok-detail-1000", "turn_started", "2026-12-01T10:00:00Z", { detail: "d".repeat(1000) })), "accepts 1000-char daemon-valid detail");
    assert(!isActivityEntry(makeEntry("bad-detail-1001", "turn_started", "2026-12-01T10:00:00Z", { detail: "d".repeat(1001) })), "rejects detail > 1000 scalars");
    assert(!isActivityEntry(makeEntry("ok", "turn_started", "2026-12-01T10:00:00Z", { projectId: "" })), "rejects empty non-null projectId");
    assert(!isActivityEntry(makeEntry("ok", "turn_started", "2026-12-01T10:00:00Z", { seatId: "s".repeat(129) })), "rejects seatId > 128 chars");

    // Plain-object / getter TOCTOU / custom iterator / inherited key checks (P1-2).
    const inherited = Object.create(valid) as unknown;
    assert(!isActivityEntry(inherited), "rejects inherited prototype properties");
    class CustomActivity {
      id = valid.id;
      kind = valid.kind;
      createdAt = valid.createdAt;
      projectId = valid.projectId;
      seatId = valid.seatId;
      title = valid.title;
      detail = valid.detail;
    }
    assert(!isActivityEntry(new CustomActivity()), "rejects non-plain class instance");
    let getterReads = 0;
    const getterToctou: Record<string, unknown> = {
      id: valid.id,
      kind: valid.kind,
      createdAt: valid.createdAt,
      projectId: valid.projectId,
      seatId: valid.seatId,
      detail: valid.detail,
    };
    Object.defineProperty(getterToctou, "title", {
      enumerable: true,
      get() {
        getterReads += 1;
        return getterReads === 1 ? "safe" : 42;
      },
    });
    assert(!isActivityEntry(getterToctou), "rejects accessor/getter TOCTOU property");
    assert(cloneValidActivityEntry(getterToctou) === null, "cloneValidActivityEntry rejects getter TOCTOU");
    const extraKey = { ...valid, extra: 1 } as unknown;
    assert(!isActivityEntry(extraKey), "rejects unknown extra key");
    const withOwnProto = JSON.parse(
      `{"id":"p1","kind":"turn_started","createdAt":"2026-12-01T10:00:00Z","projectId":null,"seatId":null,"title":"ok","detail":null,"__proto__":{"polluted":true}}`,
    ) as unknown;
    assert(!isActivityEntry(withOwnProto), "rejects own __proto__ key");
    const withOwnConstructor = { ...valid, constructor: "evil" } as unknown;
    assert(!isActivityEntry(withOwnConstructor), "rejects own constructor key");

    // Custom [Symbol.iterator] cannot poison cloneValidActivityEntryList.
    const poisonedArray = [valid] as ActivityEntry[];
    Object.defineProperty(poisonedArray, Symbol.iterator, {
      value: function* () {
        yield { ...valid, title: 42 as unknown as string };
      },
    });
    const safeList = cloneValidActivityEntryList(poisonedArray);
    assert(safeList !== null && safeList.length === 1 && safeList[0]?.title === valid.title, "cloneValidActivityEntryList ignores poisoned Symbol.iterator and returns fresh array");

    // Sparse arrays & > 200 items rejected BEFORE merge.
    const sparse = new Array<ActivityEntry>(2);
    sparse[0] = valid;
    assert(!isActivityEntryList(sparse), "rejects sparse array");
    const overCap = Array.from({ length: ACTIVITY_LIST_MAX_ITEMS + 1 }, (_, i) =>
      makeEntry(`cap-${i}`, "turn_started", "2026-12-01T10:00:00.000Z"),
    );
    const atCap = overCap.slice(0, ACTIVITY_LIST_MAX_ITEMS);
    assert(isActivityEntryList(atCap), "accepts dense 200-item list");
    assert(!isActivityEntryList(overCap), "rejects list exceeding 200 items before merge");

    // Store boundary rejects malformed & getter pushEntry and supports silent push without unread bump.
    useActivityStore.getState().reset();
    useActivityStore.getState().pushEntry(extraKey as ActivityEntry);
    useActivityStore.getState().pushEntry(getterToctou as unknown as ActivityEntry);
    assert(useActivityStore.getState().entries.length === 0, "store boundary ignores malformed and getter pushEntry");
    useActivityStore.getState().pushEntry(valid, { silent: true });
    assert(useActivityStore.getState().entries.length === 1, "silent push inserts valid entry");
    assert(useActivityStore.getState().unreadCount === 0, "silent push does not bump unreadCount");
    useActivityStore.getState().reset();
    passed += 1;
  }

  // 8. Complete Zen / Activity / Modal mutual exclusion in uiStore (P1-5).
  {
    useActivityStore.getState().reset();
    useUiStore.getState().setZenMode(true);
    assert(useUiStore.getState().zenMode === true, "entered Zen Mode");

    useUiStore.getState().setSettingsOpen(true);
    assert(useUiStore.getState().settingsOpen === true && useUiStore.getState().zenMode === false, "setSettingsOpen(true) exits Zen");
    useUiStore.getState().setSettingsOpen(false);

    useUiStore.getState().setZenMode(true);
    useUiStore.getState().setStatsOpen(true);
    assert(useUiStore.getState().statsOpen === true && useUiStore.getState().zenMode === false, "setStatsOpen(true) exits Zen");
    useUiStore.getState().setStatsOpen(false);

    useUiStore.getState().setZenMode(true);
    useUiStore.getState().openProjectShowcase();
    assert(useUiStore.getState().projectShowcaseOpen === true && useUiStore.getState().zenMode === false, "openProjectShowcase() exits Zen");
    useUiStore.getState().closeProjectShowcase();

    useUiStore.getState().setZenMode(true);
    useUiStore.getState().openWhiteboard("pod-acr-core");
    assert(useUiStore.getState().whiteboardPodId === "pod-acr-core" && useUiStore.getState().zenMode === false, "openWhiteboard() exits Zen");
    useUiStore.getState().closeWhiteboard();

    useActivityStore.getState().openDrawer();
    assert(useActivityStore.getState().open === true, "Activity Drawer open");
    useUiStore.getState().setPaletteOpen(true);
    assert(useUiStore.getState().paletteOpen === true && useActivityStore.getState().open === false, "setPaletteOpen(true) closes Activity Drawer");
    useUiStore.getState().setPaletteOpen(false);

    useActivityStore.getState().openDrawer();
    useUiStore.getState().setSettingsOpen(true);
    assert(useUiStore.getState().settingsOpen === true && useActivityStore.getState().open === false, "setSettingsOpen(true) closes Activity Drawer");
    useUiStore.getState().setSettingsOpen(false);

    // openProjectSetup <-> openDrawer mutual exclusion (#341).
    const mockPreview = {
      assetId: "coding_desk",
      stationKind: "coding_desk" as const,
      gx: 2,
      gz: 2,
      rot: 0 as const,
      cells: [{ gx: 2, gz: 2 }],
      valid: true,
      blockedReason: null,
      snappedProjectId: null,
      movingObjectId: null,
    };
    useUiStore.getState().setZenMode(true);
    useUiStore.getState().openProjectSetup(mockPreview);
    assert(useUiStore.getState().projectSetupPreview !== null && useUiStore.getState().zenMode === false, "openProjectSetup exits Zen");
    useActivityStore.getState().openDrawer();
    assert(
      useActivityStore.getState().open === true && useUiStore.getState().projectSetupPreview === null,
      "openDrawer clears projectSetupPreview",
    );
    useUiStore.getState().openProjectSetup(mockPreview);
    assert(useActivityStore.getState().open === false && useUiStore.getState().projectSetupPreview !== null, "openProjectSetup closes Activity Drawer");
    useUiStore.getState().closeProjectSetup();
    useActivityStore.getState().reset();
    passed += 1;
  }

  // 9. Epoch-fenced `activity_logged` daemon event validation & stale-epoch push drop (#341).
  {
    const e7 = makeEntry("ep-7-late", "turn_started", "2026-12-01T10:07:00.000Z");
    const e8 = makeEntry("ep-8-live", "turn_started", "2026-12-01T10:08:00.000Z");

    assert(isDaemonEvent({ kind: "activity_logged", entry: e7 }), "activity_logged without daemonEpoch passes guard");
    assert(isDaemonEvent({ kind: "activity_logged", entry: e7, daemonEpoch: 7 }), "activity_logged with safe-int daemonEpoch passes guard");
    assert(!isDaemonEvent({ kind: "activity_logged", entry: e7, daemonEpoch: -1 }), "negative daemonEpoch rejected");
    assert(!isDaemonEvent({ kind: "activity_logged", entry: e7, daemonEpoch: "7" }), "string daemonEpoch rejected");

    useActivityStore.getState().reset();
    const prevGuild = useGuildStore.getState();
    useGuildStore.setState({
      hydration: "ready",
      connectionState: "connected",
      confirmedEpoch: 8,
    });
    useGuildStore.getState().applyClientEvent({ kind: "activity_logged", entry: e7, daemonEpoch: 7 });
    assert(
      useActivityStore.getState().entries.length === 0 && useActivityStore.getState().unreadCount === 0,
      "stale daemonEpoch=7 activity_logged push is strictly dropped when confirmedEpoch=8",
    );
    useGuildStore.getState().applyClientEvent({ kind: "activity_logged", entry: e8, daemonEpoch: 8 });
    assert(
      useActivityStore.getState().entries.length === 1 &&
        useActivityStore.getState().entries[0]?.id === "ep-8-live" &&
        useActivityStore.getState().unreadCount === 1,
      "matching daemonEpoch=8 activity_logged push is accepted",
    );
    useActivityStore.getState().reset();
    useGuildStore.setState({
      hydration: prevGuild.hydration,
      connectionState: prevGuild.connectionState,
      confirmedEpoch: prevGuild.confirmedEpoch,
    });
    passed += 1;
  }

  // 10. Unpaired UTF-16 surrogates, sub-millisecond timestamp sort, and getter-TOCTOU daemon event envelopes (P2-1, P2-2).
  {
    const loneHigh = makeEntry("sur-hi", "turn_started", "2026-12-01T10:00:00Z", { title: `bad \ud800 text` });
    const loneLow = makeEntry("sur-lo", "turn_started", "2026-12-01T10:00:00Z", { detail: `bad \udc00 detail` });
    const goodPair = makeEntry("sur-ok", "turn_started", "2026-12-01T10:00:00Z", { title: "valid \ud83c\udf89 emoji" });
    assert(!isActivityEntry(loneHigh), "rejects unpaired high surrogate in title");
    assert(!isActivityEntry(loneLow), "rejects unpaired low surrogate in detail");
    assert(isActivityEntry(goodPair), "accepts valid UTF-16 surrogate pair");

    // Sub-millisecond nanosecond ordering across timezone offsets and variable fractional lengths.
    const subA = makeEntry("sub-a", "turn_started", "2026-04-12T10:00:00.123000900Z");
    const subB = makeEntry("sub-b", "turn_started", "2026-04-12T12:00:00.123000100+02:00");
    const subC = makeEntry("sub-c", "turn_started", "2026-04-12T10:00:00.1234Z");
    const subD = makeEntry("sub-d", "turn_started", "2026-04-12T10:00:00.123400001Z");
    const sortedSub = sortActivityNewestFirst([subB, subA, subC, subD]);
    assert(
      sortedSub.map((e) => e.id).join(",") === "sub-d,sub-c,sub-a,sub-b",
      `sub-ms RFC 3339 timestamps preserve nanosecond precision across offsets (got ${sortedSub.map((e) => e.id).join(",")})`,
    );

    // Getter-based `daemonEpoch` envelope is rejected without invoking the getter (zero TOCTOU).
    let epochReads = 0;
    const trickyEvent: Record<string, unknown> = { kind: "activity_logged", entry: goodPair };
    Object.defineProperty(trickyEvent, "daemonEpoch", {
      enumerable: true,
      get() {
        epochReads += 1;
        return epochReads === 1 ? 8 : 7;
      },
    });
    assert(cloneValidDaemonEvent(trickyEvent) === null && !isDaemonEvent(trickyEvent), "rejects getter daemonEpoch envelope");
    assert(epochReads === 0, "cloneValidDaemonEvent never invokes accessor getters on event envelope");

    const clonedOk = cloneValidDaemonEvent({ kind: "activity_logged", entry: goodPair, daemonEpoch: 9 });
    assert(
      clonedOk !== null && clonedOk.kind === "activity_logged" && clonedOk.daemonEpoch === 9 && clonedOk.entry !== goodPair,
      "cloneValidDaemonEvent snapshots plain activity_logged envelope once into fresh object",
    );
    passed += 1;
  }

  // 11. Pairwise mutual exclusion across ALL competing shell modals & overlays in uiStore (P1-2).
  {
    const mockPreview = {
      assetId: "coding_desk",
      stationKind: "coding_desk" as const,
      gx: 1,
      gz: 1,
      rot: 0 as const,
      cells: [{ gx: 1, gz: 1 }],
      valid: true,
      blockedReason: null,
      snappedProjectId: null,
      movingObjectId: null,
    };
    const openers: ReadonlyArray<{
      name: string;
      open: () => void;
      isOpen: () => boolean;
    }> = [
      { name: "settings", open: () => useUiStore.getState().setSettingsOpen(true), isOpen: () => useUiStore.getState().settingsOpen },
      { name: "stats", open: () => useUiStore.getState().setStatsOpen(true), isOpen: () => useUiStore.getState().statsOpen },
      { name: "search", open: () => useUiStore.getState().setSearchOpen(true), isOpen: () => useUiStore.getState().searchOpen },
      { name: "projectActions", open: () => useUiStore.getState().openProjectActions("pod-1"), isOpen: () => useUiStore.getState().actionsPodId !== null },
      { name: "whiteboard", open: () => useUiStore.getState().openWhiteboard("pod-1"), isOpen: () => useUiStore.getState().whiteboardPodId !== null },
      { name: "showcase", open: () => useUiStore.getState().openProjectShowcase(), isOpen: () => useUiStore.getState().projectShowcaseOpen },
      { name: "palette", open: () => useUiStore.getState().setPaletteOpen(true), isOpen: () => useUiStore.getState().paletteOpen },
      { name: "roster", open: () => useUiStore.getState().setRosterOpen(true), isOpen: () => useUiStore.getState().rosterOpen },
      { name: "projectStorage", open: () => useUiStore.getState().setProjectStorageOpen(true), isOpen: () => useUiStore.getState().projectStorageOpen },
      { name: "projectSetup", open: () => useUiStore.getState().openProjectSetup(mockPreview), isOpen: () => useUiStore.getState().projectSetupPreview !== null },
      { name: "zen", open: () => useUiStore.getState().setZenMode(true), isOpen: () => useUiStore.getState().zenMode },
      { name: "activity", open: () => useActivityStore.getState().openDrawer(), isOpen: () => useActivityStore.getState().open },
    ];

    for (const first of openers) {
      for (const second of openers) {
        if (first.name === second.name) continue;
        first.open();
        assert(first.isOpen(), `${first.name} opened`);
        second.open();
        assert(second.isOpen(), `${second.name} opened after ${first.name}`);
        assert(!first.isOpen(), `${second.name} closed competing ${first.name}`);
      }
    }
    // Build Mode also excludes standalone modals (and vice versa).
    useUiStore.getState().setSettingsOpen(true);
    useUiStore.getState().setBuildMode(true);
    assert(useUiStore.getState().buildModeEnabled && !useUiStore.getState().settingsOpen, "setBuildMode(true) closes settings");
    useUiStore.getState().setStatsOpen(true);
    assert(useUiStore.getState().statsOpen && !useUiStore.getState().buildModeEnabled, "setStatsOpen(true) exits build mode");
    useUiStore.getState().setStatsOpen(false);
    useActivityStore.getState().reset();
    passed += 1;
  }

  // 12. Queued concurrent post-listen reconcile + Companion same-epoch reconnect reconcile (P1-1).
  {
    const e1 = makeEntry("rec-1", "turn_started", "2026-12-01T10:01:00.000Z");
    const e2 = makeEntry("rec-2", "approval_requested", "2026-12-01T10:02:00.000Z");
    let releaseFirst!: (entries: ActivityEntry[]) => void;
    let listCalls = 0;
    const mockClient = {
      listActivity: () => {
        listCalls += 1;
        if (listCalls === 1) {
          return new Promise<ActivityEntry[]>((resolve) => {
            releaseFirst = resolve;
          });
        }
        return Promise.resolve([e2, e1]);
      },
    } as unknown as DaemonClient;

    useActivityStore.getState().reset();
    // Initial hydrate starts and stays in-flight (loading === true).
    const firstHydrate = useActivityStore.getState().hydrate(mockClient, { scopeKey: "1:5" });
    assert(useActivityStore.getState().loading === true, "initial hydrate is loading");

    // Concurrent Tauri post-listen reconcile arrives WHILE loading === true.
    const queuedReconcile = useActivityStore.getState().reconcile(mockClient, {
      scopeKey: "1:5",
      countNewAsUnread: true,
    });
    const readListCalls = (): number => listCalls;
    assert(readListCalls() === 1, "reconcile queues behind in-flight hydrate without spawning duplicate parallel fetch");

    // Release first hydrate -> queued reconcile automatically drains and fetches [e2, e1].
    releaseFirst([e1]);
    await Promise.all([firstHydrate, queuedReconcile]);
    assert(readListCalls() === 2, "queued reconcile ran exactly once after in-flight hydrate settled");
    assert(
      useActivityStore.getState().entries.map((e) => e.id).join(",") === "rec-2,rec-1",
      "queued reconcile merged newly arrived entry with deduplication",
    );
    assert(
      useActivityStore.getState().unreadCount === 1,
      "queued reconcile incremented unreadCount for missed entry while drawer was closed",
    );

    // Same-epoch Companion reconnect snapshot carrying `reconcileActivity: true` refreshes missed entries.
    useActivityStore.getState().reset();
    const e3 = makeEntry("rec-3", "turn_completed", "2026-12-01T10:03:00.000Z");
    let reconnectListCalls = 0;
    const reconnectClient = {
      mode: "companion",
      subscribe: () => () => undefined,
      dispose: () => undefined,
      getChatThreads: () => Promise.resolve({}),
      getSettings: () => Promise.resolve(null),
      getFourLedgers: () => Promise.resolve(null),
      listRewardEvents: () => Promise.resolve([]),
      listDevices: () => Promise.resolve([]),
      listActivity: () => {
        reconnectListCalls += 1;
        return Promise.resolve(reconnectListCalls === 1 ? [e2, e1] : [e3, e2, e1]);
      },
    } as unknown as DaemonClient;
    const prevGuild = useGuildStore.getState();
    let prevClient: DaemonClient | null = null;
    try {
      prevClient = getClient();
    } catch {
      prevClient = null;
    }
    const fakeSnapshot: CampusSnapshot = {
      daemonEpoch: 5,
      schemaVersion: 1,
      tiles: [],
      objects: [],
      projects: [],
      seats: [],
      runtimes: [],
      generatedAt: "2026-12-01T10:03:00.000Z",
    };
    installClient(reconnectClient, useGuildStore.getState().applyClientEvent);
    useGuildStore.setState({
      transportMode: "companion",
      hydration: "loading",
      connectionState: "connected",
      confirmedEpoch: 5,
      snapshot: null,
    });
    // First snapshot establishes the active Companion scope (epoch 5) and finishes initial hydration ([e2, e1]).
    useGuildStore.getState().applyClientEvent({
      kind: "snapshot",
      snapshot: fakeSnapshot,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert(useGuildStore.getState().hydration === "ready", "initial Companion snapshot hydrated store");
    assert(useActivityStore.getState().entries.map((e) => e.id).join(",") === "rec-2,rec-1", "initial activity hydrated [e2, e1]");
    assert(useActivityStore.getState().unreadCount === 0, "initial activity hydrate leaves unreadCount=0");

    // Same-epoch Companion reconnect snapshot carrying `reconcileActivity: true` discovers missed entry e3.
    useGuildStore.getState().applyClientEvent({
      kind: "snapshot",
      snapshot: fakeSnapshot,
      reconcileActivity: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert(reconnectListCalls === 2, "same-epoch reconnect snapshot with reconcileActivity triggers follow-up listActivity");
    assert(
      useActivityStore.getState().entries.map((e) => e.id).join(",") === "rec-3,rec-2,rec-1" &&
        useActivityStore.getState().unreadCount === 1,
      "same-epoch reconnect reconcile adds missed entry e3 and increments unreadCount to 1",
    );

    useActivityStore.getState().reset();
    if (prevClient) {
      installClient(prevClient, useGuildStore.getState().applyClientEvent);
    }
    useGuildStore.setState({
      transportMode: prevGuild.transportMode,
      hydration: prevGuild.hydration,
      connectionState: prevGuild.connectionState,
      confirmedEpoch: prevGuild.confirmedEpoch,
      snapshot: prevGuild.snapshot,
    });
    passed += 1;
  }

  // 13. Transient same-epoch Companion disconnect preserves unread Activity; epoch rollover & credential change clear it (P1-1).
  {
    const e0 = makeEntry("gap-0", "turn_started", "2026-12-01T11:00:00.000Z");
    const e1 = makeEntry("gap-1", "approval_requested", "2026-12-01T11:01:00.000Z");
    const e2 = makeEntry("gap-2", "turn_completed", "2026-12-01T11:02:00.000Z");
    const e8 = makeEntry("gap-8", "turn_started", "2026-12-01T11:08:00.000Z");
    let serverEntries: ActivityEntry[] = [e0];
    let activeSnapEpoch = 7;
    const makeSnap = (daemonEpoch: number): CampusSnapshot => ({
      daemonEpoch,
      schemaVersion: 1,
      tiles: [],
      objects: [],
      projects: [],
      seats: [],
      runtimes: [],
      generatedAt: "2026-12-01T11:00:00.000Z",
    });
    const gapClient = {
      mode: "companion",
      subscribe: () => () => undefined,
      dispose: () => undefined,
      getCampusSnapshot: () => Promise.resolve(makeSnap(activeSnapEpoch)),
      getChatThreads: () => Promise.resolve({}),
      getSettings: () => Promise.resolve(null),
      getFourLedgers: () => Promise.resolve(null),
      listRewardEvents: () => Promise.resolve([]),
      listDevices: () => Promise.resolve([]),
      listActivity: () => Promise.resolve([...serverEntries]),
    } as unknown as DaemonClient;

    const prevGuild = useGuildStore.getState();
    let prevClient: DaemonClient | null = null;
    try {
      prevClient = getClient();
    } catch {
      prevClient = null;
    }

    useActivityStore.getState().reset();
    installClient(gapClient, useGuildStore.getState().applyClientEvent);
    useGuildStore.setState({
      transportMode: "companion",
      hydration: "loading",
      connectionState: "connected",
      confirmedEpoch: 7,
      snapshot: null,
    });
    // Connect at epoch 7 -> baseline [e0] (unreadCount = 0).
    useGuildStore.getState().applyClientEvent({ kind: "snapshot", snapshot: makeSnap(7) });
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert(useActivityStore.getState().entries.map((e) => e.id).join(",") === "gap-0", "epoch 7 baseline loaded");
    assert(useActivityStore.getState().unreadCount === 0, "epoch 7 baseline has unreadCount=0");

    // 1 live unread push at epoch 7 -> entries [e1, e0], unreadCount = 1.
    serverEntries = [e1, e0];
    useGuildStore.getState().applyClientEvent({ kind: "activity_logged", entry: e1, daemonEpoch: 7 });
    assert(useActivityStore.getState().unreadCount === 1, "live push increments unreadCount to 1");

    // Transient disconnect -> server adds e2 during gap -> reconnect at SAME epoch 7.
    serverEntries = [e2, e1, e0];
    useGuildStore.getState().applyClientEvent({ kind: "scope_reset", transientDisconnect: true });
    assert(
      useActivityStore.getState().entries.length === 2 && useActivityStore.getState().unreadCount === 1,
      "transient same-credential disconnect preserves Activity entries and unreadCount",
    );
    useGuildStore.getState().applyClientEvent({ kind: "snapshot", snapshot: makeSnap(7), reconcileActivity: true });
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert(
      useActivityStore.getState().entries.map((e) => e.id).join(",") === "gap-2,gap-1,gap-0",
      "same-epoch reconnect recovers all 3 unique entries",
    );
    assert(
      useActivityStore.getState().unreadCount === 2,
      `same-epoch reconnect preserves unread=1 and adds missed gap entry -> unreadCount=2 (got ${useActivityStore.getState().unreadCount})`,
    );

    // Transient disconnect followed by EPOCH ROLLOVER (7 -> 8) MUST completely clear epoch 7 Activity & unread!
    activeSnapEpoch = 8;
    serverEntries = [e8];
    useGuildStore.getState().applyClientEvent({ kind: "scope_reset", transientDisconnect: true });
    useGuildStore.getState().applyClientEvent({ kind: "snapshot", snapshot: makeSnap(8), reconcileActivity: true });
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert(
      useActivityStore.getState().entries.map((e) => e.id).join(",") === "gap-8" &&
        useActivityStore.getState().unreadCount === 0,
      "confirmed epoch rollover 7 -> 8 clears prior epoch entries and resets unreadCount to 0",
    );

    // Credential change MUST clear Activity immediately.
    useGuildStore.getState().applyClientEvent({ kind: "activity_logged", entry: e1, daemonEpoch: 8 });
    assert(useActivityStore.getState().unreadCount === 1, "unreadCount incremented before credential change");
    useGuildStore.getState().applyClientEvent({ kind: "scope_reset", credentialChanged: true });
    assert(
      useActivityStore.getState().entries.length === 0 && useActivityStore.getState().unreadCount === 0,
      "credentialChanged scope_reset clears Activity completely",
    );

    useActivityStore.getState().reset();
    if (prevClient) installClient(prevClient, useGuildStore.getState().applyClientEvent);
    useGuildStore.setState({
      transportMode: prevGuild.transportMode,
      hydration: prevGuild.hydration,
      connectionState: prevGuild.connectionState,
      confirmedEpoch: prevGuild.confirmedEpoch,
      snapshot: prevGuild.snapshot,
    });
    passed += 1;
  }

  // 14. Build Mode <-> Inspector / Project Talk exclusion (P1-2) & Zen -> Command Palette "Exit Zen Mode" (P2-1).
  {
    const mockPreview = {
      assetId: "coding_desk",
      stationKind: "coding_desk" as const,
      gx: 2,
      gz: 2,
      rot: 0 as const,
      cells: [{ gx: 2, gz: 2 }],
      valid: true,
      blockedReason: null,
      snappedProjectId: null,
      movingObjectId: null,
    };

    // setBuildMode(true) -> openInspector exits Build Mode cleanly.
    useUiStore.getState().setBuildMode(true);
    assert(useUiStore.getState().buildModeEnabled === true, "buildMode enabled before openInspector");
    useUiStore.getState().openInspector("seat-gemini");
    assert(
      useUiStore.getState().inspectorOpen === true &&
        useUiStore.getState().buildModeEnabled === false &&
        useUiStore.getState().buildDraft === null,
      "openInspector exits Build Mode",
    );

    // setBuildMode(true) -> openProjectTalk exits Build Mode cleanly.
    useUiStore.getState().setBuildMode(true);
    assert(useUiStore.getState().buildModeEnabled === true, "buildMode enabled before openProjectTalk");
    useUiStore.getState().openProjectTalk("pod-acr-core");
    assert(
      useUiStore.getState().projectTalkPodId === "pod-acr-core" &&
        useUiStore.getState().buildModeEnabled === false &&
        useUiStore.getState().buildDraft === null,
      "openProjectTalk exits Build Mode",
    );

    // Build-specific modals (`openProjectSetup`, `setProjectStorageOpen`) still preserve Build Mode.
    useUiStore.getState().setBuildMode(true);
    useUiStore.getState().openProjectSetup(mockPreview);
    assert(
      useUiStore.getState().buildModeEnabled === true && useUiStore.getState().projectSetupPreview !== null,
      "openProjectSetup preserves Build Mode",
    );
    useUiStore.getState().setProjectStorageOpen(true);
    assert(
      useUiStore.getState().buildModeEnabled === true &&
        useUiStore.getState().projectStorageOpen === true &&
        useUiStore.getState().projectSetupPreview === null,
      "setProjectStorageOpen preserves Build Mode while closing projectSetupPreview",
    );
    useUiStore.getState().setBuildMode(false);
    useUiStore.getState().setProjectStorageOpen(false);

    // Zen Mode -> Ctrl+K Palette preserves Zen intent so palette offers "Exit Zen Mode".
    const enT = (key: Parameters<typeof translate>[1], params?: Parameters<typeof translate>[2]): string =>
      translate("en", key, params);
    const dummyCanvas = { focusSeat: () => undefined, resetCamera: () => undefined };

    useUiStore.getState().setZenMode(true);
    assert(useUiStore.getState().zenMode === true, "entered Zen Mode");
    useUiStore.getState().setPaletteOpen(true);
    assert(
      useUiStore.getState().paletteOpen === true &&
        useUiStore.getState().zenMode === false &&
        useUiStore.getState().zenBeforePalette === true,
      "opening Palette from Zen keeps mutual exclusion while recording zenBeforePalette",
    );
    const zenItems = buildPaletteCatalog({ t: enT, locale: "en", snapshot: null, canvas: dummyCanvas });
    const exitZenAction = zenItems.find((item) => item.id === "action:zen");
    assert(
      exitZenAction !== undefined && exitZenAction.title === enT("cmdk.action.zen.exit"),
      `palette opened from Zen offers Exit Zen Mode (got ${exitZenAction?.title})`,
    );
    useUiStore.getState().setPaletteOpen(false);
    exitZenAction.run();
    assert(
      useUiStore.getState().zenMode === false && useUiStore.getState().zenBeforePalette === false,
      "running Exit Zen Mode from palette exits Zen cleanly",
    );

    // Opening Palette when NOT in Zen offers "Enter Zen Mode" and running it enters Zen.
    useUiStore.getState().setPaletteOpen(true);
    const enterZenAction = buildPaletteCatalog({ t: enT, locale: "en", snapshot: null, canvas: dummyCanvas }).find(
      (item) => item.id === "action:zen",
    );
    assert(
      enterZenAction !== undefined && enterZenAction.title === enT("cmdk.action.zen.enter"),
      "palette opened outside Zen offers Enter Zen Mode",
    );
    useUiStore.getState().setPaletteOpen(false);
    enterZenAction.run();
    assert(useUiStore.getState().zenMode === true, "running Enter Zen Mode from palette activates Zen");
    useUiStore.getState().setZenMode(false);
    passed += 1;
  }

  // Older activity: what is asked of the stored timeline for a filter and a search.
  {
    assert(activityKindsOf("all") === null, "no filter asks for every kind");
    assert(activityKindsOf("approvals")?.join() === "approval_requested,approval_resolved", "a filter asks for its own kinds");
    const names = ["Gemini Planner", "Agent Connect"];
    assert(serverSearchWord("gemini release", names) === "release", "a word that names an agent is not searched for in the stored text");
    assert(serverSearchWord("fix the Parser", names) === "parser", "the longest word is searched for");
    assert(serverSearchWord("  agent ", names) === null && serverSearchWord("", names) === null, "nothing left to search for");
    passed += 1;
  }

  return { passed };
}
