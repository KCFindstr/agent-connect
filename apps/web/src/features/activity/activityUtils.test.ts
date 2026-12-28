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

import { en, translate, zhCN } from "../../i18n";
import type { DaemonClient } from "../../services/types";
import {
  isActivityEntry,
  isActivityEntryList,
  isDaemonEvent,
} from "../../services/wireGuards";
import { useActivityStore } from "../../stores/activityStore";
import { getClient, installClient } from "../../stores/guild/support";
import { useGuildStore } from "../../stores/guildStore";
import { usePromptPredictionStore } from "../../stores/promptPredictionStore";
import { useUiStore } from "../../stores/uiStore";
import { buildPaletteCatalog } from "../palette/paletteItems";
import { createInitialWorkbenchState } from "../workbench/workbenchReducer";
import { activeWorkbenchTab } from "../workbench/workbenchSelectors";
import {
  activityKindsOf,
  serverSearchWord,
  ACTIVITY_MAX_ENTRIES,
  activityFilterGroupOf,
  computeNextUnreadCount,
  filterActivityEntries,
  formatRelativeTimestamp,
  insertActivityEntry,
  daemonTreatDetail,
  localizeActivityDetail,
  localizeActivityTitle,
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
    const brandNew = makeEntry("act-brand-new", "treat_given", new Date(baseMs + 500_000).toISOString());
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
    const e3 = makeEntry("store-3", "treat_given", "2026-12-01T10:03:00.000Z");

    useActivityStore.getState().pushEntry(e1);
    useActivityStore.getState().pushEntry(e1); // duplicate
    useActivityStore.getState().pushEntry(e2);
    assert(useActivityStore.getState().unreadCount === 2, "store counts 2 unique unread entries while closed");
    assert(useActivityStore.getState().entries[0]?.id === "store-2", "store keeps newest first");

    useActivityStore.getState().setViewing(true);
    assert(useActivityStore.getState().viewing === true, "setViewing(true) marks activity visible");
    assert(useActivityStore.getState().unreadCount === 0, "setViewing(true) clears unread count");

    useActivityStore.getState().pushEntry(e3);
    assert(useActivityStore.getState().unreadCount === 0, "pushEntry while viewing does not increment unread");

    useActivityStore.getState().setViewing(false);
    assert(useActivityStore.getState().viewing === false, "setViewing(false) marks activity hidden");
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
    assert(activityFilterGroupOf("room_spoke") === "speech", "room_spoke -> speech");
    assert(activityFilterGroupOf("whiteboard_updated") === "workspace", "whiteboard_updated -> workspace");
    assert(activityFilterGroupOf("treat_given") === "workspace", "treat_given -> workspace");
    assert(activityFilterGroupOf("arcade_record") === "workspace", "arcade_record -> workspace");
    assert(activityFilterGroupOf("build_edited") === "workspace", "build_edited -> workspace");

    const sample: ActivityEntry[] = [
      makeEntry("f-1", "turn_started", "2026-12-01T10:05:00.000Z", { projectId: "pod-a" }),
      makeEntry("f-2", "approval_resolved", "2026-12-01T10:04:00.000Z", { projectId: "pod-a" }),
      makeEntry("f-3", "subagent_finished", "2026-12-01T10:03:00.000Z", { projectId: "pod-b" }),
      makeEntry("f-4", "build_edited", "2026-12-01T10:02:00.000Z", { projectId: "pod-b" }),
      makeEntry("f-5", "room_spoke", "2026-12-01T10:01:00.000Z", { projectId: "pod-a", title: "Room speech", detail: "Coffee break!" }),
    ];

    assert(filterActivityEntries(sample, "all", "all").length === 5, "all + all matches all entries");
    assert(filterActivityEntries(sample, "turns", "all").length === 1, "turns filter matches turns");
    assert(filterActivityEntries(sample, "speech", "all").length === 1, "speech filter matches room_spoke");
    assert(activityKindsOf("speech")?.join(",") === "room_spoke", "speech filter maps to room_spoke");
    assert(filterActivityEntries(sample, "approvals", "pod-a").length === 1, "approvals + pod-a matches");
    assert(filterActivityEntries(sample, "approvals", "pod-b").length === 0, "approvals + pod-b yields empty");
    assert(matchesActivityFilter(sample[3]!, "workspace", "pod-b"), "build_edited matches workspace + pod-b");
    assert(
      localizeActivityTitle(sample[4]!, (k, p) => translate("zh-CN", k, p)) === "在小屋发言",
      "canonical Room speech title localizes cleanly",
    );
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

  // 6. Activity i18n key, placeholder, and em-dash parity across en and zh-CN.
  {
    const enKeys = (Object.keys(en) as Array<keyof typeof en>).filter((k) => k.startsWith("activity.")).sort();
    const zhKeys = (Object.keys(zhCN) as Array<keyof typeof zhCN>).filter((k) => k.startsWith("activity.")).sort();
    assert(enKeys.length > 0 && enKeys.length === zhKeys.length, "en and zhCN activity key counts match");
    const placeholders = (text: string): string =>
      [...text.matchAll(/\{(\w+)\}/g)]
        .map((match) => match[1])
        .sort()
        .join(",");
    const emDash = String.fromCharCode(0x2014);
    for (const key of enKeys) {
      assert(key in zhCN, `missing zh-CN key ${key}`);
      assert(
        placeholders(en[key]) === placeholders(zhCN[key]),
        `placeholder mismatch for ${key}`,
      );
      assert(!en[key].includes(emDash), `em-dash forbidden in en[${key}]`);
      assert(!zhCN[key].includes(emDash), `em-dash forbidden in zhCN[${key}]`);
    }
    passed += 1;
  }

  // 7. Activity shape guard & silent store push behavior.
  {
    const valid = makeEntry("valid-1", "turn_started", "2026-12-01T10:00:00.000Z");
    assert(isActivityEntry(valid), "valid RFC 3339 entry passes");
    assert(
      isActivityEntry(makeEntry("valid-offset", "build_edited", "2026-12-01T10:00:00+08:00", { projectId: null, seatId: null, detail: "" })),
      "valid entry with timezone offset and nullable fields passes",
    );
    assert(!isActivityEntry(makeEntry("bad-ts-1", "turn_started", "not-a-date")), "rejects garbage timestamp");
    assert(!isActivityEntry(makeEntry("", "turn_started", "2026-12-01T10:00:00Z")), "rejects empty id");
    assert(!isActivityEntry(makeEntry("ok", "turn_started", "2026-12-01T10:00:00Z", { title: "" })), "rejects empty title");

    const overCap = Array.from({ length: ACTIVITY_MAX_ENTRIES + 1 }, (_, i) =>
      makeEntry(`cap-${i}`, "turn_started", "2026-12-01T10:00:00.000Z"),
    );
    const atCap = overCap.slice(0, ACTIVITY_MAX_ENTRIES);
    assert(isActivityEntryList(atCap), "accepts 200-item list");
    assert(!isActivityEntryList(overCap), "rejects list exceeding 200 items");

    useActivityStore.getState().reset();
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

    useUiStore.getState().openActivity();
    assert(
      activeWorkbenchTab(useUiStore.getState().workbench)?.kind === "activity" &&
        useActivityStore.getState().viewing === true &&
        useActivityStore.getState().unreadCount === 0,
      "openActivity opens the Activity workbench tab and marks it viewed",
    );
    useUiStore.getState().setZenMode(true);
    assert(useUiStore.getState().zenMode === true && useActivityStore.getState().viewing === false, "Zen Mode hides Activity tab and resumes unread tracking");
    useUiStore.getState().setZenMode(false);

    // openActivity exits competing modals and projectSetupPreview.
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
    useUiStore.getState().openActivity();
    assert(
      activeWorkbenchTab(useUiStore.getState().workbench)?.kind === "activity" && useUiStore.getState().projectSetupPreview === null,
      "openActivity clears projectSetupPreview",
    );
    useUiStore.getState().openProjectSetup(mockPreview);
    assert(useUiStore.getState().projectSetupPreview !== null, "openProjectSetup opens cleanly");
    useUiStore.getState().closeProjectSetup();
    useUiStore.setState({ workbench: createInitialWorkbenchState() });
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

  // 10. Sub-millisecond timestamp sort across timezone offsets and variable fractional lengths.
  {
    const subA = makeEntry("sub-a", "turn_started", "2026-04-12T10:00:00.123000900Z");
    const subB = makeEntry("sub-b", "turn_started", "2026-04-12T12:00:00.123000100+02:00");
    const subC = makeEntry("sub-c", "turn_started", "2026-04-12T10:00:00.1234Z");
    const subD = makeEntry("sub-d", "turn_started", "2026-04-12T10:00:00.123400001Z");
    const sortedSub = sortActivityNewestFirst([subB, subA, subC, subD]);
    assert(
      sortedSub.map((e) => e.id).join(",") === "sub-d,sub-c,sub-a,sub-b",
      `sub-ms RFC 3339 timestamps preserve nanosecond precision across offsets (got ${sortedSub.map((e) => e.id).join(",")})`,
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
      { name: "projectStorage", open: () => useUiStore.getState().setProjectStorageOpen(true), isOpen: () => useUiStore.getState().projectStorageOpen },
      { name: "projectSetup", open: () => useUiStore.getState().openProjectSetup(mockPreview), isOpen: () => useUiStore.getState().projectSetupPreview !== null },
      { name: "zen", open: () => useUiStore.getState().setZenMode(true), isOpen: () => useUiStore.getState().zenMode },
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
      getCoinState: () => Promise.reject(new Error("no coins in this test")),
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
      getCoinState: () => Promise.reject(new Error("no coins in this test")),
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

    // Suggested prompts belong to one daemon run, as Activity does.
    const suggest = (): void =>
      usePromptPredictionStore.setState({ capabilities: [], bySeat: { seat: { turnId: "t-1", text: "Run the tests", dismissed: false } } });
    const suggestionsCleared = (): boolean => {
      const { bySeat, capabilities } = usePromptPredictionStore.getState();
      return Object.keys(bySeat).length === 0 && capabilities === null;
    };
    suggest();

    // Transient disconnect -> server adds e2 during gap -> reconnect at SAME epoch 7.
    serverEntries = [e2, e1, e0];
    const shown = { session: useGuildStore.getState().sessionGen, content: useGuildStore.getState().contentGen };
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
    // Open previews key on `contentGen`: a blip on the same daemon must not reload them (#30).
    assert(useGuildStore.getState().sessionGen > shown.session, "a reconnect is a new session");
    assert(useGuildStore.getState().contentGen === shown.content, "a same-epoch reconnect keeps loaded content");
    assert(
      useActivityStore.getState().unreadCount === 2,
      `same-epoch reconnect preserves unread=1 and adds missed gap entry -> unreadCount=2 (got ${useActivityStore.getState().unreadCount})`,
    );
    assert(usePromptPredictionStore.getState().bySeat.seat?.text === "Run the tests", "a same-epoch reconnect keeps suggested prompts");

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
    assert(suggestionsCleared(), "a restarted daemon drops suggested prompts after a disconnect");
    suggest();
    activeSnapEpoch = 9;
    useGuildStore.getState().applyClientEvent({ kind: "snapshot", snapshot: makeSnap(9), reconcileActivity: true });
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert(suggestionsCleared(), "a new epoch without a disconnect drops them too");
    const restarted = useGuildStore.getState().contentGen;
    assert(restarted > shown.content, "a restarted daemon drops loaded content");

    // Credential change MUST clear Activity immediately.
    useGuildStore.getState().applyClientEvent({ kind: "activity_logged", entry: e1, daemonEpoch: 9 });
    assert(useActivityStore.getState().unreadCount === 1, "unreadCount incremented before credential change");
    useGuildStore.getState().applyClientEvent({ kind: "scope_reset", credentialChanged: true });
    assert(
      useActivityStore.getState().entries.length === 0 && useActivityStore.getState().unreadCount === 0,
      "credentialChanged scope_reset clears Activity completely",
    );
    assert(useGuildStore.getState().contentGen > restarted, "another credential drops loaded content");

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

  // Canonical daemon titles & details localize cleanly into zh-CN while preserving custom text.
  {
    const zhT = (key: Parameters<typeof translate>[1], params?: Parameters<typeof translate>[2]): string =>
      translate("zh-CN", key, params);
    const wbUpdate = makeEntry("act-loc-1", "whiteboard_updated", "2026-12-01T12:00:00.000Z", {
      title: "Whiteboard task updated",
      detail: "Updated whiteboard task status: review",
    });
    assert(localizeActivityTitle(wbUpdate, zhT) === "已更新白板任务", "whiteboard task updated title localizes");
    assert(
      localizeActivityDetail(wbUpdate, null, zhT) === "已更新白板任务状态：审核中",
      `whiteboard task status detail localizes (got ${localizeActivityDetail(wbUpdate, null, zhT)})`,
    );

    const wbSent = makeEntry("act-loc-2", "whiteboard_updated", "2026-12-01T12:00:01.000Z", {
      title: "Whiteboard tasks sent to owners",
      detail: "Sent 5 task(s) to 2 owner(s)",
    });
    assert(localizeActivityTitle(wbSent, zhT) === "已派发白板任务给负责人", "whiteboard tasks sent title localizes");
    assert(
      localizeActivityDetail(wbSent, null, zhT) === "已向 2 位负责人派发 5 项任务",
      `whiteboard tasks sent detail localizes (got ${localizeActivityDetail(wbSent, null, zhT)})`,
    );

    // The exact strings the daemon writes.
    const treatDetail = (detail: string) =>
      localizeActivityDetail(makeEntry("act-loc-3", "treat_given", "2026-12-01T12:00:02.000Z", { title: "Treat given", detail }), null, zhT);
    const treat = makeEntry("act-loc-3", "treat_given", "2026-12-01T12:00:02.000Z", { title: "Treat given", detail: "Mana Parfait (+1200 coins)" });
    assert(localizeActivityTitle(treat, zhT) === "已送出犒劳", "treat title localizes");
    assert(treatDetail("Mana Parfait (+1200 coins)") === "魔力芭菲（+1,200 金币）", `parfait detail localizes (got ${treatDetail("Mana Parfait (+1200 coins)")})`);
    assert(treatDetail("Honey Scone (+300 coins)") === "蜂蜜司康（+300 金币）", "scone detail localizes");
    assert(treatDetail("MVP Trophy (+3600 coins)") === "MVP 奖杯（+3,600 金币）", "trophy detail localizes");
    assert(treatDetail("Headpat") === "摸摸头", "a headpat is just its name");
    assert(daemonTreatDetail("honey_scone", 300) === "Honey Scone (+300 coins)" && daemonTreatDetail("headpat", 0) === "Headpat", "the demo writes the daemon's strings");
    assert(treatDetail("Mystery Cake (+5 coins)") === "Mystery Cake (+5 coins)", "unknown treat keeps the daemon text");
    const record = makeEntry("act-loc-3c", "arcade_record", "2026-12-01T12:00:02.000Z", {
      title: "Arcade record",
      detail: "New best score: 6800",
    });
    assert(localizeActivityTitle(record, zhT) === "街机新纪录", "arcade record title localizes");
    assert(
      localizeActivityDetail(record, null, zhT) === "新最高分：6,800",
      `arcade record detail localizes (got ${localizeActivityDetail(record, null, zhT)})`,
    );

    const build = makeEntry("act-loc-4", "build_edited", "2026-12-01T12:00:03.000Z", {
      title: "Build edit applied",
      detail: "Placed coding_desk object",
    });
    assert(localizeActivityTitle(build, zhT) === "已应用建造修改", "build title localizes");
    assert(
      localizeActivityDetail(build, null, zhT) === "已放置 编程书桌",
      `build detail localizes (got ${localizeActivityDetail(build, null, zhT)})`,
    );

    const custom = makeEntry("act-loc-5", "turn_started", "2026-12-01T12:00:04.000Z", {
      title: "Custom user note",
      detail: "Freeform summary text",
    });
    assert(localizeActivityTitle(custom, zhT) === "Custom user note", "custom title stays untouched");
    assert(localizeActivityDetail(custom, null, zhT) === "Freeform summary text", "custom detail stays untouched");
    passed += 1;
  }

  return { passed };
}
