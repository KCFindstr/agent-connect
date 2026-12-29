/**
 * Transport selection, hydration, and the push-event reducer.
 *
 * Snapshot ordering (P1-15): transports already coalesce and generation-fence their own refreshes;
 * the store additionally drops any snapshot from an older `daemonEpoch` and, on an epoch change,
 * forgets approval views from the previous daemon epoch.
 */
import type { CampusSnapshot, CommandCatalog, GuildSettings, ProjectId, SeatId } from "@acr/shared-types";

import { setDesktopBreakpointMode } from "../../hooks/useViewport";
import type { Locale } from "../../i18n";
import { isLocale, translateCurrent, useLocaleStore } from "../../i18n";
import type {
  DaemonClient,
  DaemonClientEvent,
  SnapshotRemotePolicy,
  TransportMode,
  WhiteboardSnapshot,
} from "../../services";
import {
  connectDaemonClient,
  exchangeEntry,
  nextResourceGen,
  podThreadKey,
  randomId,
  seatThreadKey,
  systemMessage,
  toDaemonClientError,
} from "../../services";
import {
  maxChatEntrySeq,
  pruneRewoundChatEntries,
  reconcileAuthoritativeChatThreads,
  reconcileRewoundThreadEntries,
  reconnectChatPage,
} from "../../services/chatHistory";
import { patchRuntime } from "../../services/snapshotPatch";
import { seatNoticeText } from "../../services/seatNotices";
import { noteServerTime } from "../../services/serverClock";
import { dismissToastByKey, pushToast } from "../../ui";
import { useActivityStore } from "../activityStore";
import { useAgentPresence } from "../agentPresenceStore";
import { incomingToastKey, isNotifiableAgentMessage, useChatUnreadStore } from "../chatUnreadStore";
import { useWhiteboardDraftStore } from "../../features/whiteboard/whiteboardDrafts";
import { dismissRemoteLocaleSync, flushPendingLocale } from "../localeSync";
import { autoOpenSignInUrl, launchRejectionText, useHarnessHealth } from "../harnessHealthStore";
import { useBtwStore } from "../btwStore";
import { usePromptPredictionStore } from "../promptPredictionStore";
import { useSettingSpecs } from "../settingSpecsStore";
import { bindCoinScope, useCoinStore } from "../coinStore";
import { getDevicePref } from "../devicePrefs";
import { clearAllQuestionDrafts } from "../questionDraftStore";
import { collectPendingApprovals, countPendingApprovals, findSeat, userNickname } from "../selectors";
import type { BuildOverlay } from "./buildOverlay";
import type { GuildGet, GuildSet, SettingsOverlay } from "./support";
import {
  captureScopeOrigin,
  getClient,
  installClient,
  isScopeOriginActive,
  markSendingAsUnknown,
  reportError,
  resetResourceApplyFences,
  retainWhiteboardDelivery,
  settle,
  tryClaimLedgerApply,
  tryClaimWhiteboardApply,
  upsertThreadEntry,
} from "./support";
import type { GuildConnectionActions } from "./types";
import { playSound } from "../soundChoices";

let inflightHydration: Promise<void> | null = null;

/**
 * First run on the local host desktop (nothing stored, nothing picked yet): adopt the live
 * daemon's saved language over the browser guess. Remote devices (`companion`) and the demo
 * sandbox keep their own per-device `localStorage` / browser language independently.
 */
function adoptDaemonLocale(
  mode: TransportMode,
  settings: GuildSettings | null,
  pushLocale: (locale: Locale) => void,
): void {
  const localeStore = useLocaleStore.getState();
  if (mode !== "tauri") return;
  if (localeStore.userChosen) {
    // Only seed a fresh daemon still on the default `"en"` locale; never revert a non-default choice set elsewhere.
    if (settings !== null && settings.locale === "en" && localeStore.locale !== "en") {
      pushLocale(localeStore.locale);
    }
    return;
  }
  // On a brand-new untouched daemon (`revision === 0`) still on default `"en"`, seed it with the detected OS locale.
  if (settings !== null && (settings.revision ?? 0) === 0 && settings.locale === "en" && localeStore.locale !== "en") {
    pushLocale(localeStore.locale);
    return;
  }
  if (!isLocale(settings?.locale)) return;
  localeStore.setLocale(settings.locale);
}

const SECONDARY_HYDRATION_CONCURRENCY = 4;

async function runBounded<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
  shouldContinue?: () => boolean,
): Promise<void> {
  if (items.length === 0) return;
  const limit = Math.max(1, Math.min(Math.floor(concurrency), items.length));
  let nextIndex = 0;
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (nextIndex < items.length) {
        if (shouldContinue && !shouldContinue()) return;
        const item = items[nextIndex];
        nextIndex += 1;
        if (item !== undefined) {
          await worker(item);
        }
      }
    }),
  );
}

async function settleEach<K extends string, V>(
  keys: readonly K[],
  load: (key: K) => Promise<V>,
  concurrency = SECONDARY_HYDRATION_CONCURRENCY,
  shouldContinue?: () => boolean,
): Promise<Record<K, V>> {
  const record = {} as Record<K, V>;
  await runBounded(
    keys,
    concurrency,
    async (key) => {
      const value = await settle<V | null>(load(key), null);
      if (value !== null) record[key] = value;
    },
    shouldContinue,
  );
  return record;
}

const WORK_ERRAND_MIN_GAP_MS = 4_000;
const WORK_ERRAND_DEDUP_MS = 12_000;

function classifyWorkToolTarget(toolName: string): string | null {
  const name = toolName.trim().toLowerCase().replace(/^mcp__acr_world__/, "");
  if (!name) return null;
  if (
    name === "world_message_agent" ||
    name === "world_move_to" ||
    name === "world_speak" ||
    name === "world_emote" ||
    name === "world_read_mailbox" ||
    name === "world_give_gift"
  ) {
    return null;
  }
  if (
    name.includes("image") ||
    name.includes("draw") ||
    name.includes("sketch") ||
    name.includes("diagram") ||
    name.includes("mermaid") ||
    name.includes("canvas") ||
    name.includes("chart") ||
    name.includes("paint")
  ) {
    return "drawing_corner";
  }
  if (name.startsWith("board_")) {
    return "whiteboard";
  }
  if (
    name.includes("browser") ||
    name.includes("search_web") ||
    name.includes("websearch") ||
    name.includes("web_search") ||
    name.includes("webfetch") ||
    name.includes("web_fetch") ||
    name.includes("fetch_url") ||
    name.includes("read_url") ||
    name.includes("playwright")
  ) {
    return "browser_bay";
  }
  if (
    name === "grep" ||
    name === "glob" ||
    name.includes("grep_search") ||
    name.includes("find_by_name") ||
    name.includes("codebase_search") ||
    name.includes("search_files")
  ) {
    return "research_nook";
  }
  if (
    name === "edit" ||
    name === "write" ||
    name === "bash" ||
    name.includes("edit_file") ||
    name.includes("write_file") ||
    name.includes("replace_file") ||
    name.includes("apply_patch") ||
    name.includes("run_command") ||
    name.includes("terminal") ||
    name.includes("shell")
  ) {
    return "desk";
  }
  return null;
}

export function createConnectionActions(
  set: GuildSet,
  get: GuildGet,
  buildOverlay: BuildOverlay,
  settingsOverlay: SettingsOverlay,
): GuildConnectionActions {
  bindCoinScope(get);
  /** Highest confirmed `policyRevision` per project for the active `(clientSession, transport, daemonEpoch)` (P1 #1). */
  const highestProjectRevision = new Map<ProjectId, number>();
  const recentRewindEvents = new Map<string, number>();
  const rewindRefreshGenByThread = new Map<string, number>();
  let allChatSyncGen = 0;
  /** Per-seat throttle/dedup for automatic work-driven campus walks. */
  const lastWorkErrandBySeat = new Map<SeatId, { target: string; at: number }>();
  const maybeTriggerWorkErrand = (seatId: SeatId, target: string, force = false): void => {
    const seat = findSeat(get().snapshot, seatId);
    if (!seat || seat.lifecycleState === "retired") return;
    const now = Date.now();
    const prev = lastWorkErrandBySeat.get(seatId);
    if (prev) {
      if (prev.target === target && now - prev.at < WORK_ERRAND_DEDUP_MS) return;
      if (!force && now - prev.at < WORK_ERRAND_MIN_GAP_MS) return;
    }
    lastWorkErrandBySeat.set(seatId, { target, at: now });
    useAgentPresence.getState().act({ kind: "move", seatId, target });
  };
  let activeSessionGen = 0;
  let trackedSessionGen = -1;
  let trackedTransport: TransportMode | null = null;
  let trackedEpoch: number | null = null;
  /** Preserved Activity baseline metadata across a transient same-credential Companion disconnect (P1-1). */
  let preservedActivityEpoch: number | null = null;
  let preservedActivityClient: DaemonClient | null = null;
  let countNewActivityUnreadKey: string | null = null;
  /** Tracks whether secondary hydration is still needed for the current `(sessionGen, daemonEpoch)` (P1 #3). */
  let needsSecondaryHydration = false;
  let startedSecondaryKey = "";
  /** Scope whose `desktop_resynced` arrived before hydration finished: its coin state is re-read once hydration is ready. */
  let pendingCoinRefreshKey: string | null = null;
  /** In-flight secondary hydration promises keyed by `${sessionGen}:${daemonEpoch}` so `loadAll` / `rehydrate` always await completion (P2 #2). */
  const secondaryPromises = new Map<string, Promise<void>>();
  /** Waiters notified whenever a replacement snapshot/secondary load/unauthorized/client-switch resolves (P1 #1). */
  const hydrationWaiters = new Set<() => void>();
  /** Monotonic hydration run owner so credential replacement or explicit restarts retire prior loops cleanly (R11 P2 #1). */
  let nextHydrationRunId = 0;
  let activeHydrationRunId: number | null = null;
  let activeHydrationClient: DaemonClient | null = null;

  const retireHydrationRuns = (): void => {
    nextHydrationRunId += 1;
    activeHydrationRunId = null;
    activeHydrationClient = null;
  };

  const scopeKeyOf = (sessionGen: number, epoch: number): string => `${sessionGen}:${epoch}`;

  /** Notify all waiters WITHOUT deleting them: every waiter owns its own removal (R10 P1 #1). */
  const wakeHydrationWaiters = (): void => {
    for (const wake of [...hydrationWaiters]) wake();
  };

  const waitForHydrationSignal = (): Promise<void> =>
    new Promise((resolve) => {
      const onWake = (): void => {
        hydrationWaiters.delete(onWake);
        resolve();
      };
      hydrationWaiters.add(onWake);
    });

  /** Leaving a scope also forgets the room edits shown ahead of its daemon. */
  const scopedCacheReset = () => {
    buildOverlay.clear();
    settingsOverlay.clear();
    dismissRemoteLocaleSync();
    useWhiteboardDraftStore.getState().resetAll();
    useBtwStore.getState().resetAll();
    usePromptPredictionStore.getState().reset();
    useSettingSpecs.getState().reset();
    useCoinStore.getState().reset();
    return {
      snapshot: null,
      confirmedEpoch: null,
      orphanedProjects: [],
      remoteApprovalPolicy: null,
      requireStepUpForHighRisk: null,
      approvalPayloads: {},
      whiteboardsByProject: {},
      ledgers: null,
      settings: null,
      confirmedSettings: null,
      setupState: null,
      commandCatalogsBySeat: {},
      companionDevices: [],
      buildHistory: [],
      redoStack: [],
      buildSfx: null,
      savingProjectCounts: {},
      pendingSubmitByThread: {},
    };
  };

  /** Credential-boundary clear: wipes cached prompts, terminal leases, and speech bubbles (R11 P2 #2). */
  const credentialBoundaryReset = () => ({
    ...scopedCacheReset(),
    chatByThread: {},
    chatCursorByThread: {},
    loadingOlderByThread: {},
    activityHints: {},
  });

  const resetScopeFences = (): void => {
    highestProjectRevision.clear();
    recentRewindEvents.clear();
    rewindRefreshGenByThread.clear();
    allChatSyncGen += 1;
    trackedEpoch = null;
    resetResourceApplyFences();
  };

  // Previously connected clients can receive replies while secondary data is still loading.
  const canNotifyForChat = (): boolean => {
    const { hydration, confirmedEpoch } = get();
    return (hydration === "ready" && !needsSecondaryHydration) ||
      (confirmedEpoch !== null && countNewActivityUnreadKey === scopeKeyOf(activeSessionGen, confirmedEpoch));
  };

  const reconcileAllChatThreads = async (
    client: DaemonClient,
    isCurrent: () => boolean,
  ): Promise<void> => {
    if (get().capabilities.btwQuestion) void useBtwStore.getState().syncBtws();
    const syncGen = (allChatSyncGen += 1);
    const notify = canNotifyForChat();
    const threadGenSnapshot = new Map(rewindRefreshGenByThread);
    const beforeThreads = get().chatByThread;
    const preFetchSeqByThread = new Map<string, number>();
    for (const [threadKey, entries] of Object.entries(beforeThreads)) {
      preFetchSeqByThread.set(threadKey, maxChatEntrySeq(entries));
    }
    const fetchStartedAtIso = new Date().toISOString();
    const chatPage =
      typeof client.getChatHistoryPage === "function"
        ? await settle(client.getChatHistoryPage(), null)
        : await settle(client.getChatThreads(), null).then((threads) =>
            threads === null ? null : { threads, cursors: {} as Record<string, number | null> },
          );
    const stillCurrent = () => isCurrent() && allChatSyncGen === syncGen;
    if (chatPage === null || !stillCurrent()) return;
    const skipThreads = new Set<string>();
    const threads = { ...chatPage.threads };
    const cursors = { ...chatPage.cursors };
    await runBounded(
      Object.keys(threads).filter((key) => cursors[key] != null && beforeThreads[key]?.length),
      SECONDARY_HYDRATION_CONCURRENCY,
      async (key) => {
        const state = get();
        const page = await settle(reconnectChatPage(
          client, key, threads[key]!, cursors[key]!, state.chatByThread[key] ?? [],
          state.chatCursorByThread[key] ?? null, stillCurrent,
        ), null);
        if (!page) {
          skipThreads.add(key);
          return;
        }
        threads[key] = page.entries;
        cursors[key] = page.cursor;
      },
      stillCurrent,
    );
    if (!stillCurrent()) return;
    for (const [threadKey, currentGen] of rewindRefreshGenByThread) {
      if (currentGen !== (threadGenSnapshot.get(threadKey) ?? 0)) {
        skipThreads.add(threadKey);
      }
    }
    let prunedThreads: string[] = [];
    set((state) => {
      const reconciled = reconcileAuthoritativeChatThreads(
        threads,
        cursors,
        state.chatByThread,
        state.chatCursorByThread,
        preFetchSeqByThread,
        fetchStartedAtIso,
        skipThreads,
      );
      prunedThreads = reconciled.prunedThreads;
      return {
        chatByThread: reconciled.threads,
        chatCursorByThread: reconciled.cursors,
      };
    });
    for (const threadKey of prunedThreads) {
      useChatUnreadStore.getState().markThreadRead(threadKey);
      dismissToastByKey(incomingToastKey(threadKey));
    }
    if (notify) {
      for (const [threadKey, entries] of Object.entries(threads)) {
        if (skipThreads.has(threadKey)) continue;
        const previous = beforeThreads[threadKey] ?? [];
        const lastSeq = preFetchSeqByThread.get(threadKey) ?? 0;
        const emptyReplies = new Set(previous.filter((entry) =>
          entry.kind === "message" && entry.author === "agent" && !entry.text.trim(),
        ).map((entry) => entry.id));
        for (const entry of entries) {
          if (!isNotifiableAgentMessage(entry)) continue;
          // Don't alert on older history revealed by undo. The unread store also
          // deduplicates replies already delivered live while this page was loading.
          if ((entry.seq ?? 0) <= lastSeq && !emptyReplies.has(entry.id)) continue;
          useChatUnreadStore.getState().recordIncomingMessage({ threadKey, entry, alreadyExistedWithText: false });
        }
      }
    }
  };

  const clearPreservedActivity = (): void => {
    preservedActivityEpoch = null;
    preservedActivityClient = null;
    countNewActivityUnreadKey = null;
  };

  const applySnapshot = (
    incoming: CampusSnapshot,
    meta?: { remotePolicy?: SnapshotRemotePolicy },
  ): void => {
    const current = get().snapshot;
    const transport = get().transportMode;
    const scopeChanged =
      trackedSessionGen !== activeSessionGen ||
      (trackedTransport !== null && trackedTransport !== transport);
    // Compare `daemonEpoch` ONLY within the same active client session & transport (P1 #1).
    if (!scopeChanged && current && incoming.daemonEpoch < current.daemonEpoch) return;
    const epochChanged = !scopeChanged && current !== null && incoming.daemonEpoch !== current.daemonEpoch;
    const hadPreservedActivity = preservedActivityEpoch !== null;
    const sameTransientReconnect =
      scopeChanged &&
      hadPreservedActivity &&
      preservedActivityClient === getClient() &&
      incoming.daemonEpoch === preservedActivityEpoch;
    preservedActivityEpoch = null;
    preservedActivityClient = null;
    noteServerTime(incoming.generatedAt);
    if (epochChanged) {
      // Advance `sessionGen` on EVERY accepted epoch rollover (including Tauri) so retired work & queues never carry over (P1 #1).
      activeSessionGen += 1;
      countNewActivityUnreadKey = null;
      useActivityStore.getState().reset();
      useChatUnreadStore.getState().reset();
      usePromptPredictionStore.getState().reset();
      useSettingSpecs.getState().reset();
    } else if (sameTransientReconnect) {
      countNewActivityUnreadKey = scopeKeyOf(activeSessionGen, incoming.daemonEpoch);
    } else if (hadPreservedActivity || (scopeChanged && current !== null)) {
      countNewActivityUnreadKey = null;
      useActivityStore.getState().reset();
      useChatUnreadStore.getState().reset();
      usePromptPredictionStore.getState().reset();
      useSettingSpecs.getState().reset();
    }
    if (scopeChanged || epochChanged || trackedEpoch === null || trackedEpoch !== incoming.daemonEpoch) {
      highestProjectRevision.clear();
      resetResourceApplyFences();
      trackedSessionGen = activeSessionGen;
      trackedTransport = transport;
      trackedEpoch = incoming.daemonEpoch;
    }

    // Record any higher revisions already confirmed on `current` within the SAME scope & epoch, then
    // fence incoming project rows while still honoring authoritative project removals.
    const existingById = new Map(
      !scopeChanged && !epochChanged ? (current?.projects ?? []).map((pod) => [pod.id, pod] as const) : [],
    );
    for (const [id, pod] of existingById) {
      const seen = highestProjectRevision.get(id) ?? -1;
      if (pod.policyRevision > seen) highestProjectRevision.set(id, pod.policyRevision);
    }

    const incomingIds = new Set(incoming.projects.map((pod) => pod.id));
    for (const id of [...highestProjectRevision.keys()]) {
      if (!incomingIds.has(id)) highestProjectRevision.delete(id);
    }

    const fencedProjects = incoming.projects.map((pod) => {
      const existing = existingById.get(pod.id);
      const floorRev = Math.max(highestProjectRevision.get(pod.id) ?? -1, existing?.policyRevision ?? -1);
      if (existing && pod.policyRevision < floorRev) return existing;
      highestProjectRevision.set(pod.id, Math.max(floorRev, pod.policyRevision));
      return pod;
    });
    const snapshot: CampusSnapshot = { ...incoming, projects: fencedProjects };
    // Room edits still on their way to the daemon stay shown on top of what it sent.
    if (scopeChanged || epochChanged) {
      buildOverlay.clear();
      settingsOverlay.clear();
    }
    const shown = buildOverlay.rebase(snapshot);

    const previousPending = countPendingApprovals(current);
    const pendingIds = new Set(collectPendingApprovals(snapshot).map((approval) => approval.approvalId));
    set((state) => {
      const approvalPayloads = scopeChanged || epochChanged ? {} : { ...state.approvalPayloads };
      for (const approvalId of Object.keys(approvalPayloads)) if (!pendingIds.has(approvalId)) delete approvalPayloads[approvalId];
      let pendingSubmitByThread = scopeChanged || epochChanged ? {} : state.pendingSubmitByThread;
      if (!scopeChanged && !epochChanged && Object.keys(pendingSubmitByThread).length > 0) {
        const nextPending: Record<string, (typeof pendingSubmitByThread)[string]> = {};
        let changed = false;
        for (const [threadKey, rec] of Object.entries(pendingSubmitByThread)) {
          const rt = rec.seatId ? snapshot.runtimes.find((r) => r.seatId === rec.seatId) : undefined;
          if (!rt || rt.pendingApprovals.length > 0) {
            changed = true;
            continue;
          }
          const opState = rt.activeOperation?.state ?? null;
          if (opState === "failed" || opState === "interrupted" || opState === "indeterminate") {
            changed = true;
            continue;
          }
          const isRunning = opState === "dispatching" || opState === "accepted" || rt.derivedAnimation === "running_turn";
          if (isRunning) {
            if (!rec.sawActiveOp) {
              changed = true;
              nextPending[threadKey] = { ...rec, sawActiveOp: true };
            } else {
              nextPending[threadKey] = rec;
            }
          } else if (rec.sawActiveOp) {
            changed = true;
          } else {
            nextPending[threadKey] = rec;
          }
        }
        if (changed) pendingSubmitByThread = nextPending;
      }
      // Publish remote policy atomically with the accepted snapshot (P1 #2).
      const policyPatch =
        meta?.remotePolicy !== undefined
          ? {
              remoteApprovalPolicy: meta.remotePolicy.remoteApprovalPolicy,
              requireStepUpForHighRisk: meta.remotePolicy.requireStepUpForHighRisk,
            }
          : scopeChanged || epochChanged
            ? { remoteApprovalPolicy: null, requireStepUpForHighRisk: null }
            : {};
      const nextCaps = Object.freeze({ ...getClient().capabilities });
      setDesktopBreakpointMode(nextCaps.desktopAuthority);
      return {
        ...(epochChanged ? { sessionGen: activeSessionGen, buildHistory: [], redoStack: [] } : {}),
        capabilities: nextCaps,
        snapshot: shown,
        confirmedEpoch: snapshot.daemonEpoch,
        approvalPayloads,
        pendingSubmitByThread,
        ...(epochChanged || (scopeChanged && !sameTransientReconnect)
          ? {
              contentGen: activeSessionGen,
              whiteboardsByProject: {},
              ledgers: null,
              settings: null,
              confirmedSettings: null,
              commandCatalogsBySeat: {},
              companionDevices: [],
              savingProjectCounts: {},
            }
          : sameTransientReconnect
            ? {
                confirmedSettings: null,
                savingProjectCounts: {},
              }
            : {}),
        orphanedProjects: shown.projects.filter((pod) => pod.orphanedAt !== null),
        ...policyPatch,
      };
    });
    if (epochChanged || (scopeChanged && current !== null)) {
      if (get().hydration === "ready" || get().hydration === "loading") {
        needsSecondaryHydration = true;
      }
      wakeHydrationWaiters();
    }
    if (get().hydration === "ready" && countPendingApprovals(snapshot) > previousPending) playSound("approval");
  };

  const refetchSnapshot = async (): Promise<void> => {
    const originClient = getClient();
    const originSessionGen = activeSessionGen;
    const originEpoch = get().confirmedEpoch;
    const snapshot = await originClient.getCampusSnapshot();
    if (
      getClient() === originClient &&
      activeSessionGen === originSessionGen &&
      (originEpoch === null || snapshot.daemonEpoch >= originEpoch) &&
      originClient.mode !== "companion"
    ) {
      applySnapshot(snapshot);
    }
  };

  const bumpSessionGen = (): number => {
    activeSessionGen += 1;
    resetScopeFences();
    return activeSessionGen;
  };

  const ensureSecondaryLoad = (
    client: DaemonClient,
    originSessionGen: number,
    snapshot: CampusSnapshot,
  ): Promise<void> => {
    const key = scopeKeyOf(originSessionGen, snapshot.daemonEpoch);
    const existing = secondaryPromises.get(key);
    if (existing) return existing;
    startedSecondaryKey = key;
    const promise = loadSecondary(client, originSessionGen, snapshot).finally(() => {
      if (secondaryPromises.get(key) === promise) {
        secondaryPromises.delete(key);
      }
      wakeHydrationWaiters();
    });
    secondaryPromises.set(key, promise);
    return promise;
  };

  const applyClientEvent = (event: DaemonClientEvent): void => {
    switch (event.kind) {
      case "snapshot": {
        applySnapshot(event.snapshot, {
          remotePolicy: event.remotePolicy,
        });
        // If a prior `loadAll` was superseded by `scope_reset` or an epoch rollover occurred, launch one secondary load (P1 #3).
        const key = scopeKeyOf(activeSessionGen, event.snapshot.daemonEpoch);
        if ((needsSecondaryHydration || get().hydration === "loading") && startedSecondaryKey !== key) {
          void ensureSecondaryLoad(getClient(), activeSessionGen, event.snapshot);
        } else if (event.reconcileActivity && (get().hydration === "ready" || startedSecondaryKey === key)) {
          void useActivityStore.getState().reconcile(getClient(), {
            scopeKey: key,
            countNewAsUnread: true,
          });
        }
        wakeHydrationWaiters();
        return;
      }
      case "scope_reset": {
        const client = getClient();
        const wasActive = get().hydration === "ready" || get().hydration === "loading" || needsSecondaryHydration;
        const previousEpoch = get().confirmedEpoch ?? trackedEpoch;
        const nextGen = bumpSessionGen();
        if (event.transientDisconnect && !event.credentialChanged) {
          preservedActivityEpoch = previousEpoch ?? preservedActivityEpoch;
          preservedActivityClient = client;
          countNewActivityUnreadKey = null;
          useActivityStore.getState().fenceScope();
        } else {
          clearPreservedActivity();
          useActivityStore.getState().reset();
          useChatUnreadStore.getState().reset();
        }
        if (event.credentialChanged) {
          retireHydrationRuns();
          needsSecondaryHydration = false;
          const nextCaps = Object.freeze({ ...client.capabilities });
          setDesktopBreakpointMode(nextCaps.desktopAuthority);
          set({
            sessionGen: nextGen,
            contentGen: nextGen,
            capabilities: nextCaps,
            ...credentialBoundaryReset(),
          });
          wakeHydrationWaiters();
          return;
        }
        if (wasActive) {
          needsSecondaryHydration = true;
        }
        const hasActiveRun = activeHydrationRunId !== null && activeHydrationClient === client;
        const nextCaps = Object.freeze({ ...client.capabilities });
        setDesktopBreakpointMode(nextCaps.desktopAuthority);
        // Transient same-credential disconnect (e.g. proxy idle timeout or brief network blip):
        // fail-closed on confirmed epoch & remote approval policy while keeping rendered snapshot,
        // whiteboards, drafts, open previews (`contentGen`), and hydration state mounted so the UI never
        // flashes/resets (#6, #30).
        if (event.transientDisconnect && !event.credentialChanged && get().snapshot !== null) {
          useBtwStore.getState().interruptActive();
          set((state) => ({
            sessionGen: nextGen,
            capabilities: nextCaps,
            confirmedEpoch: null,
            remoteApprovalPolicy: null,
            requireStepUpForHighRisk: null,
            confirmedSettings: null,
            pendingSubmitByThread: {},
            chatByThread: markSendingAsUnknown(state.chatByThread),
          }));
          wakeHydrationWaiters();
          return;
        }
        set((state) => ({
          sessionGen: nextGen,
          contentGen: nextGen,
          capabilities: nextCaps,
          ...(wasActive && !hasActiveRun ? { hydration: "loading" as const } : {}),
          // Reconcile surviving `"sending"` prompts on same-credential reset so none stay stuck (R10 P2 #4).
          chatByThread: markSendingAsUnknown(state.chatByThread),
          ...scopedCacheReset(),
        }));
        wakeHydrationWaiters();
        // If a ready/recovering client lost its confirmed scope with no active run, drive bounded recovery (R10 P1 #2, R11 P1).
        if (wasActive && !hasActiveRun) {
          queueMicrotask(() => {
            if (
              getClient() !== client ||
              get().connectionState === "unauthorized" ||
              (activeHydrationRunId !== null && activeHydrationClient === client) ||
              (get().confirmedEpoch !== null && !needsSecondaryHydration)
            ) {
              return;
            }
            // Keep `needsSecondaryHydration = true` on unattended recovery failure so a later reconnect snapshot recovers to `"ready"` (R11 P1).
            void runOwnedHydration(client, (error) => {
              set({ hydration: "error" });
              wakeHydrationWaiters();
              reportError(error);
            });
          });
        }
        return;
      }
      case "command_catalog_updated":
        if (event.daemonEpoch === get().confirmedEpoch) {
          const existing = get().commandCatalogsBySeat[event.seatId];
          if (!existing || event.catalogRevision > existing.catalogRevision) {
            void get().refreshCommandCatalog(event.seatId, { silent: true });
          }
        }
        return;
      case "seat_task_list_updated":
        set((state) => {
          if (!state.snapshot?.runtimes.some((runtime) => runtime.seatId === event.seatId)) return state;
          return { snapshot: patchRuntime(state.snapshot, event.seatId, (runtime) => ({
            ...runtime,
            activeTaskList: event.taskList,
          })) };
        });
        return;
      case "btw_updated":
        useBtwStore.getState().applyBtwEvent(event);
        return;
      case "settings_updated":
        // A device that may not read the settings still learns which CLIs suggest prompts.
        if (usePromptPredictionStore.getState().capabilities !== null) void usePromptPredictionStore.getState().loadCapabilities();
        return;
      case "seat_background_tasks_updated":
        set((state) => {
          if (!state.snapshot?.runtimes.some((runtime) => runtime.seatId === event.seatId)) return state;
          return { snapshot: patchRuntime(state.snapshot, event.seatId, (runtime) => ({
            ...runtime,
            backgroundTasks: event.tasks,
          })) };
        });
        return;
      case "snapshot_stale":
        void settle(get().hydration === "ready" ? refetchSnapshot() : Promise.resolve(), undefined);
        return;
      case "harness_health_updated":
        if (event.daemonEpoch === get().confirmedEpoch) {
          useHarnessHealth.getState().apply(event.health);
          const seats = get().snapshot?.seats ?? [];
          for (const item of event.health) {
            if (item.state === "ready" || item.state === "untested_version" || item.state === "outdated") {
              useHarnessHealth.getState().clearSignedOutRejections(item.harness, seats);
            }
          }
        }
        return;
      case "harness_sign_in_updated":
        if (event.daemonEpoch === get().confirmedEpoch) {
          const prev = useHarnessHealth.getState().signIns[event.harness];
          const authUrl = event.authUrl ?? prev?.authUrl ?? null;
          if (event.phase === "finished") {
            if (event.message) {
              useHarnessHealth.getState().updateSignIn(event.harness, {
                phase: "finished",
                authUrl,
                acceptsCodeInput: false,
                needsInput: false,
                inputPrompt: null,
                userCode: null,
                message: event.message,
              });
            }
          } else {
            const reprompted = Boolean(prev?.inputSubmitted && event.needsInput);
            useHarnessHealth.getState().updateSignIn(event.harness, {
              phase: event.phase,
              authUrl,
              acceptsCodeInput: event.acceptsCodeInput ?? prev?.acceptsCodeInput ?? false,
              needsInput: event.needsInput ?? prev?.needsInput ?? false,
              inputPrompt: event.inputPrompt ?? prev?.inputPrompt ?? null,
              userCode: event.userCode ?? prev?.userCode ?? null,
              message: event.message ?? null,
              submittingInput: prev?.submittingInput ?? false,
              inputSubmitted: reprompted ? false : (prev?.inputSubmitted ?? false),
              inputError: prev?.inputError ?? null,
            });
            if (event.authUrl && event.autoOpenUrl !== false) {
              autoOpenSignInUrl(event.harness, event.authUrl);
            }
          }
        }
        return;
      case "seat_notice":
        if (event.daemonEpoch !== get().confirmedEpoch) return;
        applyClientEvent({
          kind: "chat_upsert", threadKey: seatThreadKey(event.seatId),
          entry: systemMessage(seatNoticeText(translateCurrent, event.code, event.details)),
        });
        return;
      case "seat_rewound": {
        if (event.daemonEpoch !== get().confirmedEpoch) return;
        // Undoing only the files outdates the suggestion too.
        usePromptPredictionStore.getState().forgetPrediction(event.seatId);
        if (!event.conversation) return;
        const dedupeKey = `${event.daemonEpoch}:${event.seatId}:${event.turnId}`;
        const nowMs = Date.now();
        const priorMs = recentRewindEvents.get(dedupeKey);
        if (priorMs !== undefined && nowMs - priorMs < 15_000) return;
        recentRewindEvents.set(dedupeKey, nowMs);
        if (recentRewindEvents.size > 64) {
          for (const [key, recordedAt] of recentRewindEvents) {
            if (nowMs - recordedAt >= 60_000) recentRewindEvents.delete(key);
          }
        }
        const beforeState = get();
        const leadKey = seatThreadKey(event.seatId);
        const childPrefix = `child:${event.seatId}:`;
        const loadedChildKeys = Object.keys(beforeState.chatByThread).filter((key) =>
          key.startsWith(childPrefix),
        );
        const seat = findSeat(beforeState.snapshot, event.seatId);
        const podKey = seat ? podThreadKey(seat.projectId) : null;
        const refreshPod =
          podKey !== null &&
          (beforeState.chatByThread[podKey]?.some(
            (entry) => "seatId" in entry && entry.seatId === event.seatId,
          ) ?? false);
        const seatThreads = [leadKey, ...loadedChildKeys];
        const threadsToRefresh = refreshPod && podKey ? [...seatThreads, podKey] : seatThreads;
        const preRewindSeqByThread = new Map<string, number>();
        const preRewindCountByThread = new Map<string, number>();
        for (const threadKey of threadsToRefresh) {
          const existing = beforeState.chatByThread[threadKey] ?? [];
          preRewindSeqByThread.set(threadKey, maxChatEntrySeq(existing));
          preRewindCountByThread.set(threadKey, existing.length);
        }
        const rewindStartedAtIso = new Date().toISOString();
        set((state) => {
          const nextChat = { ...state.chatByThread };
          let chatChanged = false;
          for (const threadKey of seatThreads) {
            if (!(threadKey in nextChat)) continue;
            const existing = nextChat[threadKey] ?? [];
            const pruned = pruneRewoundChatEntries(existing, event.turnId);
            if (pruned.length !== existing.length) {
              nextChat[threadKey] = pruned;
              chatChanged = true;
            }
          }
          const nextPendingEntries = Object.entries(state.pendingSubmitByThread).filter(
            ([key, rec]) => rec.seatId !== event.seatId && !seatThreads.includes(key),
          );
          const pendingChanged =
            nextPendingEntries.length !== Object.keys(state.pendingSubmitByThread).length;
          if (!chatChanged && !pendingChanged) return state;
          return {
            ...(chatChanged ? { chatByThread: nextChat } : {}),
            ...(pendingChanged ? { pendingSubmitByThread: Object.fromEntries(nextPendingEntries) } : {}),
          };
        });
        for (const threadKey of seatThreads) {
          useChatUnreadStore.getState().markThreadRead(threadKey);
          dismissToastByKey(incomingToastKey(threadKey));
        }
        const origin = captureScopeOrigin(get);
        for (const threadKey of threadsToRefresh) {
          const refreshGen = (rewindRefreshGenByThread.get(threadKey) ?? 0) + 1;
          rewindRefreshGenByThread.set(threadKey, refreshGen);
          const preRewindSeq = preRewindSeqByThread.get(threadKey) ?? 0;
          const limit = Math.min(100, Math.max(32, preRewindCountByThread.get(threadKey) ?? 32));
          void origin.client
            .getChatHistoryPage({ threadKey, limit })
            .then(async (page) => {
              const stillCurrent = () => isScopeOriginActive(get, origin) &&
                rewindRefreshGenByThread.get(threadKey) === refreshGen;
              if (!stillCurrent()) return;
              const { entries: fetched, cursor: nextCursor } = await reconnectChatPage(
                origin.client, threadKey, page.threads[threadKey] ?? [], page.cursors[threadKey] ?? null,
                get().chatByThread[threadKey] ?? [], get().chatCursorByThread[threadKey] ?? null, stillCurrent,
              );
              if (!stillCurrent()) return;
              set((state) => {
                const current = state.chatByThread[threadKey] ?? [];
                const reconciled = reconcileRewoundThreadEntries(
                  fetched,
                  current,
                  rewindStartedAtIso,
                  preRewindSeq,
                );
                return {
                  chatByThread: { ...state.chatByThread, [threadKey]: reconciled },
                  chatCursorByThread: { ...state.chatCursorByThread, [threadKey]: nextCursor },
                };
              });
            })
            .catch(() => undefined);
        }
        return;
      }
      case "harness_launch_rejected": {
        if (event.daemonEpoch !== get().confirmedEpoch) return;
        set((state) => {
          const entries = Object.entries(state.pendingSubmitByThread).filter(([, rec]) => rec.seatId !== event.seatId);
          return entries.length === Object.keys(state.pendingSubmitByThread).length
            ? state
            : { pendingSubmitByThread: Object.fromEntries(entries) };
        });
        const agent = findSeat(get().snapshot, event.seatId)?.displayName ?? event.seatId;
        const message = launchRejectionText(event.rejection, agent);
        useHarnessHealth.getState().reject(event.seatId, event.rejection);
        if (event.rejection.code === "OWN_WRITER_LEASE_HELD") {
          applyClientEvent({ kind: "chat_upsert", threadKey: seatThreadKey(event.seatId), entry: systemMessage(message) });
        }
        pushToast({
          tone: "danger",
          title: translateCurrent("harness.launch.title", { name: agent }),
          message,
        });
        return;
      }
      case "turn_policy_interrupted":
        if (event.daemonEpoch !== get().confirmedEpoch) return;
        set((state) => {
          const entries = Object.entries(state.pendingSubmitByThread).filter(([, rec]) => rec.seatId !== event.seatId);
          return entries.length === Object.keys(state.pendingSubmitByThread).length
            ? state
            : { pendingSubmitByThread: Object.fromEntries(entries) };
        });
        pushToast({
          tone: "warning",
          title: translateCurrent("approvalMode.turnStopped", { name: findSeat(get().snapshot, event.seatId)?.displayName ?? event.seatId }),
          message: translateCurrent(event.reason === "UNTRUSTED_WORKSPACE" ? "approvalMode.turnStopped.untrusted" : "approvalMode.turnStopped.stricter"),
        });
        return;
      case "connection":
        if (event.state === "unauthorized") {
          retireHydrationRuns();
          const nextGen = bumpSessionGen();
          needsSecondaryHydration = false;
          clearPreservedActivity();
          useActivityStore.getState().reset();
          useChatUnreadStore.getState().reset();
          set({
            sessionGen: nextGen,
            contentGen: nextGen,
            hydration: "idle",
            connectionState: event.state,
            ...credentialBoundaryReset(),
          });
          wakeHydrationWaiters();
          return;
        }
        set({ connectionState: event.state });
        return;
      case "chat_resync_needed": {
        if (event.daemonEpoch !== get().confirmedEpoch) return;
        const origin = captureScopeOrigin(get);
        void reconcileAllChatThreads(origin.client, () => isScopeOriginActive(get, origin));
        return;
      }
      case "chat_upsert": {
        const beforeState = get();
        const readyForUnread = canNotifyForChat();
        const existingThread = beforeState.chatByThread[event.threadKey];
        const alreadyExistedWithText =
          existingThread?.some(
            (candidate) =>
              candidate.id === event.entry.id &&
              candidate.kind === "message" &&
              candidate.text.trim().length > 0,
          ) ?? false;
        // The daemon sends a row again when its turn ends, also one from before the loaded part of the chat.
        // That row is missing here because it is old, not because it is new.
        const loadedFrom = beforeState.chatCursorByThread[event.threadKey] ?? null;
        const beforeLoadedPart = loadedFrom !== null && (event.entry.seq ?? Infinity) < loadedFrom;
        const clearsPending =
          event.entry.kind !== "status" && !(event.entry.kind === "message" && event.entry.author === "human");
        set((state) => {
          const chatByThread = upsertThreadEntry(state.chatByThread, event.threadKey, event.entry);
          if (!clearsPending || !(event.threadKey in state.pendingSubmitByThread)) {
            return { chatByThread };
          }
          const next = { ...state.pendingSubmitByThread };
          delete next[event.threadKey];
          return { chatByThread, pendingSubmitByThread: next };
        });
        if (readyForUnread && !beforeLoadedPart) {
          useChatUnreadStore.getState().recordIncomingMessage({
            threadKey: event.threadKey,
            entry: event.entry,
            alreadyExistedWithText,
          });
        }
        if (event.entry.kind === "tool_call" && event.entry.status === "running" && event.threadKey === seatThreadKey(event.entry.seatId)) {
          const seatId = event.entry.seatId;
          const workTarget = classifyWorkToolTarget(event.entry.toolName);
          if (workTarget && getDevicePref("campus.toolWalk")) {
            maybeTriggerWorkErrand(seatId, workTarget);
          }
        }
        return;
      }
      case "whiteboard": {
        const dispatchGen = event.dispatchGen ?? nextResourceGen();
        if (!tryClaimWhiteboardApply(event.snapshot.projectId, dispatchGen)) return;
        set((state) => ({
          whiteboardsByProject: { ...state.whiteboardsByProject, [event.snapshot.projectId]: retainWhiteboardDelivery(event.snapshot, state.whiteboardsByProject[event.snapshot.projectId]) },
        }));
        return;
      }
      case "ledgers": {
        const dispatchGen = event.dispatchGen ?? nextResourceGen();
        if (!tryClaimLedgerApply(dispatchGen)) return;
        set({ ledgers: event.ledgers });
        return;
      }
      case "desktop_resynced":
        // Skipped live events can include coin changes: take a fresh coin state.
        if (get().hydration === "ready") void useCoinStore.getState().refresh().catch(() => undefined);
        else if (get().confirmedEpoch !== null) {
          // Hydration may already hold a coin read from before the skipped events: re-read when it finishes.
          pendingCoinRefreshKey = scopeKeyOf(activeSessionGen, get().confirmedEpoch as number);
        }
        return;
      case "coins_updated":
        if (event.daemonEpoch !== get().confirmedEpoch) return;
        useCoinStore.getState().applyState(event.state, event.daemonEpoch);
        return;
      case "coins_invalidated":
        if (event.daemonEpoch !== get().confirmedEpoch) return;
        useCoinStore.getState().invalidate(event.daemonEpoch, event.revision);
        return;
      case "agent_outing":
        if (event.daemonEpoch !== get().confirmedEpoch) return;
        useCoinStore.getState().applyOuting(event.outing);
        return;
      case "treat_given":
        if (event.daemonEpoch !== get().confirmedEpoch) return;
        useCoinStore.getState().noteTreat(event.treat);
        return;
      case "settings": {
        set((state) => {
          if (
            state.confirmedSettings &&
            event.settings.revision !== undefined &&
            state.confirmedSettings.revision !== undefined &&
            event.settings.revision < state.confirmedSettings.revision
          ) {
            return {};
          }
          const scopeKey =
            state.confirmedEpoch !== null ? scopeKeyOf(state.sessionGen, state.confirmedEpoch) : null;
          const shown = scopeKey ? settingsOverlay.fold(scopeKey, event.settings) : event.settings;
          return {
            confirmedSettings: event.settings,
            settings: shown ?? event.settings,
            ...(state.transportMode !== "companion" ? { remoteApprovalPolicy: event.settings.remoteApprovalPolicy } : {}),
          };
        });
        return;
      }
      case "setup_state": {
        set({ setupState: event.setupState });
        return;
      }
      case "devices": {
        set({ companionDevices: event.devices });
        return;
      }
      case "activity":
        set((state) => {
          const activityHints = { ...state.activityHints };
          if (event.hint) activityHints[event.seatId] = event.hint;
          else delete activityHints[event.seatId];
          return { activityHints };
        });
        return;
      case "agent_exchange":
        set((state) => ({
          pendingPaperAirplanes: [
            ...state.pendingPaperAirplanes,
            { id: randomId("plane"), fromSeatId: event.fromSeatId, toSeatId: event.toSeatId },
          ],
        }));
        return;
      case "agent_speech":
        useAgentPresence.getState().speak(event.seatId, event.text ?? "", event.emotion);
        return;
      case "agent_emote":
        useAgentPresence.getState().act({ kind: "emote", seatId: event.seatId, emote: event.emote });
        return;
      case "agent_move":
        lastWorkErrandBySeat.set(event.seatId, { target: event.target, at: Date.now() });
        useAgentPresence.getState().act({ kind: "move", seatId: event.seatId, target: event.target });
        return;
      case "agent_message": {
        if (event.inboxState !== undefined && event.inboxState !== "pending") return;
        const presence = useAgentPresence.getState();
        const snapshot = get().snapshot;
        const from = event.fromSeatId !== "human" ? findSeat(snapshot, event.fromSeatId) : null;
        const to = findSeat(snapshot, event.toSeatId);
        if (from && to && from.projectId === to.projectId) {
          maybeTriggerWorkErrand(from.seatId, `seat:${to.seatId}`, true);
        }
        if (event.preview && to && !presence.speech[event.fromSeatId]) presence.speak(event.fromSeatId, `@${to.displayName} ${event.preview}`, null);
        // The daemon sends the stored cards itself. Only older ones send the text, and no cards.
        if (event.text && to) {
          const mode = event.mode === "ask" || event.mode === "handoff" || event.mode === "answer" ? event.mode : "notify";
          const fullText = event.text;
          if (from) {
            applyClientEvent({
              kind: "chat_upsert",
              threadKey: seatThreadKey(from.seatId),
              entry: exchangeEntry(
                "to",
                from.seatId,
                to.seatId,
                to.displayName,
                mode,
                fullText,
                undefined,
                event.inboxId ? `xchg:${event.inboxId}:to` : undefined,
                event.postId,
              ),
            });
          }
          const senderLabel = from?.displayName ?? (userNickname(get().settings) || translateCurrent("chat.guildMaster"));
          applyClientEvent({
            kind: "chat_upsert",
            threadKey: seatThreadKey(to.seatId),
            entry: exchangeEntry(
              "from",
              event.fromSeatId,
              to.seatId,
              senderLabel,
              mode,
              fullText,
              undefined,
              event.inboxId ? `xchg:${event.inboxId}:from` : undefined,
              event.postId,
            ),
          });
        }
        applyClientEvent({ kind: "agent_exchange", fromSeatId: event.fromSeatId, toSeatId: event.toSeatId });
        return;
      }
      case "chime":
        playSound(event.chime);
        return;
      case "activity_logged": {
        const state = get();
        if (
          state.connectionState === "unauthorized" ||
          state.confirmedEpoch === null ||
          state.hydration !== "ready" ||
          needsSecondaryHydration
        ) {
          return;
        }
        if (event.daemonEpoch !== undefined && event.daemonEpoch !== state.confirmedEpoch) {
          return;
        }
        useActivityStore.getState().pushEntry(event.entry, { silent: event.silent });
        if (!event.silent && event.entry.kind === "agent_wake_waiting" && event.entry.detail === "project_untrusted") {
          const seat = event.entry.seatId ? findSeat(state.snapshot, event.entry.seatId) : null;
          const pod = event.entry.projectId ? state.snapshot?.projects.find((p) => p.id === event.entry.projectId) : null;
          pushToast({
            tone: "warning",
            title: translateCurrent("activity.wakeWaiting.projectUntrustedTitle", {
              name: seat?.displayName ?? pod?.name ?? "",
            }),
            message: translateCurrent("activity.wakeWaiting.projectUntrustedBody"),
          });
        }
        return;
      }
    }
  };

  const loadSecondary = async (
    client: DaemonClient,
    originSessionGen: number,
    snapshot: CampusSnapshot,
  ): Promise<void> => {
    const originEpoch = snapshot.daemonEpoch;
    const key = scopeKeyOf(originSessionGen, originEpoch);
    const isCurrent = (): boolean =>
      getClient() === client &&
      activeSessionGen === originSessionGen &&
      get().confirmedEpoch === originEpoch;
    startedSecondaryKey = key;
    const ledgerDispatchGen = nextResourceGen();
    const chatPromise = reconcileAllChatThreads(client, isCurrent);
    const [, settings, ledgers, coinState, companionDevices] = await Promise.all([
      chatPromise,
      settle(client.getSettings(), null),
      settle(client.getFourLedgers(), null),
      settle(client.getCoinState(), null),
      settle(client.listDevices(), []),
    ]);
    if (!isCurrent()) return;
    if (coinState) useCoinStore.getState().applyState(coinState, originEpoch);
    set((state) => {
      const staleSettings =
        settings !== null &&
        state.confirmedSettings !== null &&
        settings.revision !== undefined &&
        state.confirmedSettings.revision !== undefined &&
        settings.revision < state.confirmedSettings.revision;
      const shouldApplySettings = settings !== null && !staleSettings;
      const nextLedgers = ledgers && tryClaimLedgerApply(ledgerDispatchGen) ? ledgers : state.ledgers;
      return {
        ...(shouldApplySettings
          ? {
              settings: settingsOverlay.fold(key, settings),
              confirmedSettings: settings,
              // On Companion, authoritative remote policy comes ONLY from accepted snapshots; never overwritten by `/settings` (P1 #2).
              remoteApprovalPolicy:
                client.mode === "companion" ? state.remoteApprovalPolicy : settings.remoteApprovalPolicy,
            }
          : {}),
        ledgers: nextLedgers,
        companionDevices,
      };
    });
    if (!flushPendingLocale(get())) {
      adoptDaemonLocale(client.mode, settings, (locale) => {
        void get().updateSettings({ locale });
      });
    }
    // Reconcile Stage 2 against the latest same-epoch roster with bounded concurrency so removed IDs are discarded and added IDs are fetched.
    const fetchedCatalogs: Record<SeatId, CommandCatalog> = {};
    const fetchedBoards: Record<ProjectId, WhiteboardSnapshot> = {};
    const boardDispatchGen = new Map<ProjectId, number>();
    const fetchedSeatIds = new Set<SeatId>();
    const fetchedProjectIds = new Set<ProjectId>();
    for (let pass = 0; pass < 4; pass += 1) {
      const liveSnapshot = get().snapshot ?? snapshot;
      const missingSeats = liveSnapshot.seats
        .map((seat) => seat.seatId)
        .filter((seatId) => !fetchedSeatIds.has(seatId));
      const missingProjects = liveSnapshot.projects
        .map((pod) => pod.id)
        .filter((projectId) => !fetchedProjectIds.has(projectId));
      if (missingSeats.length === 0 && missingProjects.length === 0) break;
      for (const seatId of missingSeats) fetchedSeatIds.add(seatId);
      for (const projectId of missingProjects) fetchedProjectIds.add(projectId);
      const tasks: Array<{ kind: "catalog"; seatId: SeatId } | { kind: "board"; projectId: ProjectId }> = [
        ...missingSeats.map((seatId) => ({ kind: "catalog" as const, seatId })),
        ...missingProjects.map((projectId) => ({ kind: "board" as const, projectId })),
      ];
      await runBounded(
        tasks,
        SECONDARY_HYDRATION_CONCURRENCY,
        async (task) => {
          if (task.kind === "catalog") {
            const catalog = await settle<CommandCatalog | null>(client.listCommands(task.seatId), null);
            if (catalog !== null) fetchedCatalogs[task.seatId] = catalog;
            return;
          }
          boardDispatchGen.set(task.projectId, nextResourceGen());
          const board = await settle<WhiteboardSnapshot | null>(client.getWhiteboardSnapshot(task.projectId), null);
          if (board !== null) fetchedBoards[task.projectId] = board;
        },
        isCurrent,
      );
      if (!isCurrent()) return;
    }
    if (!isCurrent()) return;
    needsSecondaryHydration = false;
    set((state) => {
      // Merge against the CURRENT seat & project roster and enforce shared apply-generation ordering (R9 P2 #1, R12 P2 #2).
      const currentSeatIds = new Set((state.snapshot?.seats ?? []).map((seat) => seat.seatId));
      const currentProjectIds = new Set((state.snapshot?.projects ?? []).map((pod) => pod.id));
      const mergedCatalogs: Record<SeatId, CommandCatalog> = {};
      for (const [seatId, existing] of Object.entries(state.commandCatalogsBySeat)) {
        if (currentSeatIds.has(seatId)) mergedCatalogs[seatId] = existing;
      }
      for (const [seatId, catalog] of Object.entries(fetchedCatalogs)) {
        if (!currentSeatIds.has(seatId)) continue;
        const existing = mergedCatalogs[seatId];
        if (!existing || catalog.catalogRevision >= existing.catalogRevision) {
          mergedCatalogs[seatId] = catalog;
        }
      }
      const mergedWhiteboards: Record<ProjectId, WhiteboardSnapshot> = {};
      for (const [projectId, existingBoard] of Object.entries(state.whiteboardsByProject)) {
        if (currentProjectIds.has(projectId)) mergedWhiteboards[projectId] = existingBoard;
      }
      for (const [projectId, fetchedBoard] of Object.entries(fetchedBoards)) {
        if (!currentProjectIds.has(projectId)) continue;
        const dispatchGen = boardDispatchGen.get(projectId) ?? nextResourceGen();
        if (tryClaimWhiteboardApply(projectId, dispatchGen)) {
          mergedWhiteboards[projectId] = retainWhiteboardDelivery(fetchedBoard, mergedWhiteboards[projectId]);
        }
      }
      return {
        commandCatalogsBySeat: mergedCatalogs,
        whiteboardsByProject: mergedWhiteboards,
        hydration: "ready",
        // A Companion socket only reports `connected` after its authenticated `hello`.
        connectionState:
          state.connectionState === "unauthorized" ? (client.mode === "companion" ? "reconnecting" : "connected") : state.connectionState,
      };
    });
    if (pendingCoinRefreshKey !== null) {
      const pendingKey = pendingCoinRefreshKey;
      pendingCoinRefreshKey = null;
      if (pendingKey === key && isCurrent()) void useCoinStore.getState().refresh().catch(() => undefined);
    }
    const countNewAsUnread = countNewActivityUnreadKey === key;
    if (countNewAsUnread) countNewActivityUnreadKey = null;
    void useActivityStore.getState().reconcile(client, { scopeKey: key, countNewAsUnread });
  };

  /** Race any pending secondary promise against scope/snapshot/auth signals so a retired promise can never park the caller (P1 #3). */
  const raceWithHydrationSignal = (promise: Promise<void>): Promise<void> =>
    new Promise((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        hydrationWaiters.delete(done);
        resolve();
      };
      hydrationWaiters.add(done);
      void promise.then(done, done);
    });

  /**
   * Race `getCampusSnapshot()` against scope/run supersession (`scope_reset`, `unauthorized`, client swap, retired run)
   * so a hung prior-scope HTTP GET never stalls `rehydrate()` from exiting or following a replacement scope.
   */
  const fetchSnapshotOrScopeChange = (
    client: DaemonClient,
    originSessionGen: number,
    runId: number,
  ): Promise<{ kind: "snapshot"; snapshot: CampusSnapshot } | { kind: "superseded" }> => {
    const isCurrent = (): boolean =>
      activeHydrationRunId === runId &&
      getClient() === client &&
      get().connectionState !== "unauthorized" &&
      activeSessionGen === originSessionGen;
    const rawPromise = client.getCampusSnapshot();
    void rawPromise.catch(() => undefined);
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (action: () => void): void => {
        if (settled) return;
        settled = true;
        hydrationWaiters.delete(onSignal);
        action();
      };
      const onSignal = (): void => {
        if (!isCurrent()) finish(() => resolve({ kind: "superseded" }));
      };
      hydrationWaiters.add(onSignal);
      if (!isCurrent()) {
        finish(() => resolve({ kind: "superseded" }));
        return;
      }
      rawPromise.then(
        (snapshot) => finish(() => resolve({ kind: "snapshot", snapshot })),
        (error: unknown) => finish(() => reject(error)),
      );
    });
  };

  const MAX_SNAPSHOT_CONFLICT_RETRIES = 3;

  /**
   * Load every surface over `client` under exclusive `runId` ownership, following replacement generations
   * with a bounded per-generation below-floor `CONFLICT` retry budget (R9 P1 #1, R11 P2 #1).
   */
  const loadAll = async (client: DaemonClient, runId: number): Promise<void> => {
    const isRunActive = (): boolean =>
      activeHydrationRunId === runId &&
      getClient() === client &&
      get().connectionState !== "unauthorized";
    needsSecondaryHydration = true;
    let retryGen = -1;
    let conflictRetries = 0;

    while (isRunActive()) {
      const currentGen = activeSessionGen;
      if (retryGen !== currentGen) {
        retryGen = currentGen;
        conflictRetries = 0;
      }

      const epoch = get().confirmedEpoch;
      if (epoch === null) {
        if (!needsSecondaryHydration && get().hydration !== "loading") return;
        let outcome: { kind: "snapshot"; snapshot: CampusSnapshot } | { kind: "superseded" };
        try {
          outcome = await fetchSnapshotOrScopeChange(client, currentGen, runId);
        } catch (error) {
          if (!isRunActive()) return;
          if (activeSessionGen !== currentGen) continue;
          const code = toDaemonClientError(error).code;
          if (code === "UNAUTHORIZED") {
            retireHydrationRuns();
            const nextGen = bumpSessionGen();
            needsSecondaryHydration = false;
            clearPreservedActivity();
            useActivityStore.getState().reset();
            useChatUnreadStore.getState().reset();
            set({ sessionGen: nextGen, contentGen: nextGen, hydration: "idle", connectionState: "unauthorized", ...credentialBoundaryReset() });
            wakeHydrationWaiters();
            return;
          }
          // Bounded per-generation recovery for below-floor / superseded snapshot conflicts (R9 P1 #1).
          if (code === "CONFLICT" && conflictRetries < MAX_SNAPSHOT_CONFLICT_RETRIES) {
            conflictRetries += 1;
            continue;
          }
          throw error;
        }
        if (!isRunActive()) return;
        if (outcome.kind === "snapshot" && activeSessionGen === currentGen) {
          // Companion publishes snapshots + remotePolicy atomically inside `getCampusSnapshot` via `applyClientEvent`.
          if (client.mode !== "companion") applySnapshot(outcome.snapshot);
          const key = scopeKeyOf(currentGen, outcome.snapshot.daemonEpoch);
          if (!secondaryPromises.has(key) && startedSecondaryKey !== key) {
            void ensureSecondaryLoad(client, currentGen, outcome.snapshot);
          }
        }
        continue;
      }

      const snapshot = get().snapshot;
      const key = scopeKeyOf(currentGen, epoch);
      if (
        snapshot &&
        (needsSecondaryHydration || get().hydration === "loading") &&
        !secondaryPromises.has(key) &&
        startedSecondaryKey !== key
      ) {
        void ensureSecondaryLoad(client, currentGen, snapshot);
      }
      const inflight = secondaryPromises.get(key);
      if (inflight) {
        await raceWithHydrationSignal(inflight);
        continue;
      }
      if (!needsSecondaryHydration && get().hydration !== "loading") return;
      await waitForHydrationSignal();
    }
  };

  /** Claim a distinct monotonic run ID, retiring any previous run on the same client before executing `loadAll` (R11 P2 #1). */
  const runOwnedHydration = async (
    client: DaemonClient,
    onTerminalError: (error: unknown) => void,
  ): Promise<void> => {
    const runId = ++nextHydrationRunId;
    activeHydrationRunId = runId;
    activeHydrationClient = client;
    wakeHydrationWaiters();
    try {
      await loadAll(client, runId);
    } catch (error) {
      if (activeHydrationRunId === runId && getClient() === client && get().connectionState !== "unauthorized") {
        onTerminalError(error);
      }
    } finally {
      if (activeHydrationRunId === runId) {
        activeHydrationRunId = null;
        activeHydrationClient = null;
      }
    }
  };

  const runHydration = async (options?: Parameters<GuildConnectionActions["hydrate"]>[0]): Promise<void> => {
    set({ hydration: "loading" });
    try {
      const client = await connectDaemonClient(options);
      retireHydrationRuns();
      const originSessionGen = bumpSessionGen();
      clearAllQuestionDrafts();
      clearPreservedActivity();
      useActivityStore.getState().reset();
      useChatUnreadStore.getState().reset();
      installClient(client, (event) => {
        if (getClient() === client) get().applyClientEvent(event);
      });
      const initialCaps = Object.freeze({ ...client.capabilities });
      setDesktopBreakpointMode(initialCaps.desktopAuthority);
      set({
        sessionGen: originSessionGen,
        contentGen: originSessionGen,
        transportMode: client.mode,
        capabilities: initialCaps,
        connectionState: client.mode === "companion" ? "reconnecting" : "connected",
        ...credentialBoundaryReset(),
      });
      await runOwnedHydration(client, (error) => {
        // Keep `needsSecondaryHydration = true` on recoverable snapshot errors after client install so a later WS `hello` recovers (R12 P1).
        set({ hydration: "error", connectionState: "offline" });
        wakeHydrationWaiters();
        reportError(error);
      });
    } catch (error) {
      retireHydrationRuns();
      needsSecondaryHydration = false;
      set({ hydration: "error", connectionState: "offline" });
      wakeHydrationWaiters();
      reportError(error);
    }
  };

  useLocaleStore.subscribe((state, previous) => {
    if (state.locale === previous.locale) return;
    if (get().transportMode !== "demo" || get().hydration !== "ready") return;
    const origin = captureScopeOrigin(get);
    const seats = get().snapshot?.seats ?? [];
    void Promise.all([
      settleEach(seats.map((seat) => seat.seatId), (seatId) => origin.client.listCommands(seatId)),
      settle(origin.client.listDevices(), []),
    ]).then(([commandCatalogsBySeat, companionDevices]) => {
      if (!isScopeOriginActive(get, origin)) return;
      set({ commandCatalogsBySeat, companionDevices });
      void useActivityStore.getState().hydrate(
        origin.client,
        origin.epoch !== null ? { scopeKey: scopeKeyOf(origin.sessionGen, origin.epoch) } : undefined,
      );
    });
  });

  return {
    hydrate: (options) => {
      if (get().hydration === "ready") return Promise.resolve();
      inflightHydration ??= runHydration(options).finally(() => {
        inflightHydration = null;
      });
      return inflightHydration;
    },
    rehydrate: async () => {
      const client = getClient();
      retireHydrationRuns();
      // Invalidate EVERY transport's refresher BEFORE starting rehydration so it never joins a pre-reset GET (P1 #1).
      client.resume();
      const originSessionGen = bumpSessionGen();
      clearPreservedActivity();
      useActivityStore.getState().reset();
      useChatUnreadStore.getState().reset();
      set({
        sessionGen: originSessionGen,
        contentGen: originSessionGen,
        hydration: "loading",
        connectionState: client.mode === "companion" ? "reconnecting" : "connected",
        ...scopedCacheReset(),
      });
      await runOwnedHydration(client, (error) => {
        // Keep `needsSecondaryHydration = true` on recoverable snapshot errors so a later WS `hello` recovers to `"ready"` (R12 P1).
        set({ hydration: "error" });
        wakeHydrationWaiters();
        reportError(error);
      });
    },
    setSnapshot: applySnapshot,
    applyClientEvent,
  };
}
