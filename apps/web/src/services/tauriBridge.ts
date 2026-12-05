import { isFileDiff, isRewindPoints, isRewindResult, isRewindSupport, isTurnChangeSets, isWorkingTreeChanges, isWorkingTreeFileDiff } from "./reviewGuards";
import type { ActionRun, HistoryPage, ProjectAction, SeatInstance } from "@acr/shared-types";
/**
 * Tauri v2 desktop IPC bridge without `@tauri-apps/api`: talks to `window.__TAURI_INTERNALS__`
 * directly. Command names and argument keys mirror `apps/desktop/src-tauri/src/ipc_commands.rs`
 * (Tauri maps camelCase argument keys onto the Rust snake_case parameters).
 *
 * Live updates (P1-03): the bridge subscribes to the daemon's `acr://event` stream through the core
 * event plugin (`plugin:event|listen`, allowed by `core:event:default`) and unlistens on teardown.
 * Polling remains only as a fallback when the listener cannot be registered, plus a slow safety net.
 * Every refresh goes through one coalesced, generation/epoch-fenced refresher (P1-15).
 */
import type { ActivityWireEntry, ApprovalMode, CampusSnapshot, CollaborationMode, SeatId } from "@acr/shared-types";

import { isActionRun, isActionRunPage, isProjectAction, isProjectActionList, isRestoredSeat, isRetiredSeatList } from "./wireGuards";
import { createChatProjection, chatEntryForUi } from "./chatHistory";
import { createKeyedCoalescer, dispatchDaemonEvent, fencedEventEpoch } from "./daemonEvents";
import { ClientEventEmitter } from "./emitter";
import { DaemonClientError, toDaemonClientError } from "./errors";
import {
  isUsagePage, isTurnPage, isTurnStats, isApprovalHistoryPage,
  isActivityPage, isQuotaHistoryPage, isProviderUsage, isTurnTranscript, isSeatBriefing, isDiagnostics,
  isChatHistoryAround, isSearchPage,
} from "./historyGuards";
import { assertValidProjectName, assertValidProjectPatch, isWakeDebounceSeconds } from "./projectPatch";
import { newClientRequestId } from "./requestId";
import { nextResourceGen } from "./resourceGen";
import { createSnapshotRefresher } from "./snapshotRefresher";
import type {
  ConnectionState,
  DaemonClient,
  ListActivityOptions,
  TauriArgs,
  TauriCommandName,
  TauriResult,
  TransportCapabilities,
} from "./types";
import {
  isAttachmentMime, isPickedPromptFiles, isPromptAttachment,
  isAdmissionAck, isQueuedPromptList, isUpdateQueuedPromptResult, isCancelQueuedPromptResult, isSteerQueuedPromptResult, isSearchProjectFilesResult, isModelChange, isPromptOptions,
  cloneHealthProblems, cloneSeatPersonas, cloneValidActivityEntryList, cloneValidChatHistory, cloneValidDaemonEvent,
  isDesktopApprovalPayload, isGuildSettings, isPickedDirectory, isSeatPersonaRecord,
  isHarnessHealthList, isHarnessSignInCommand, isProjectWorktreeList, isRemoveWorktreeOutcome, isRepositoryInspection, isSetupState,
  isWhiteboardPostResult, isWhiteboardSnapshot, isApprovalModeOutcome, isProjectApprovalModeOutcome, isCausalChain, isCausalChainPage, isStoppedChains, normalizeProjectPod,
  isCommandCatalog, isCommandInvokeResponse, isCompletedLocalPaths, isCreatedProjectPod, isDesktopNotificationResult, isFourLedgers, isRecord, isDeviceGrantList, isManagedProjectPod,
  isManagedSeat, isProjectSettings, isProjectTrustInspection, isSeatPreset, isSeatPresetList, isTauriUnit, type Guard,
} from "./wireGuards";

interface TauriInternals {
  invoke: (command: string, args?: object, options?: { headers: Record<string, string> }) => Promise<unknown>;
  transformCallback?: (callback: (message: unknown) => void, once?: boolean) => number;
}

interface TauriEventPluginInternals {
  unregisterListener?: (event: string, eventId: number) => void;
}

const DAEMON_EVENT = "acr://event";
/** Poll cadence when push events are unavailable. */
const FALLBACK_POLL_MS = 4000;
/** Slow safety net while push events are live (missed frames, sleep/resume). */
const SAFETY_POLL_MS = 30_000;

function tauriInternals(): TauriInternals | null {
  if (typeof window === "undefined") return null;
  const internals = (window as { __TAURI_INTERNALS__?: Partial<TauriInternals> }).__TAURI_INTERNALS__;
  return internals && typeof internals.invoke === "function" ? (internals as TauriInternals) : null;
}

function eventPluginInternals(): TauriEventPluginInternals | null {
  if (typeof window === "undefined") return null;
  return (window as { __TAURI_EVENT_PLUGIN_INTERNALS__?: TauriEventPluginInternals }).__TAURI_EVENT_PLUGIN_INTERNALS__ ?? null;
}

/** True when running inside the Agent Connect desktop shell. */
export function isTauriAvailable(): boolean {
  return tauriInternals() !== null;
}

/** Typed `invoke` over every registered desktop command; rejections become `DaemonClientError`s. */
export async function tauriInvoke<K extends TauriCommandName>(
  command: K, args: TauriArgs<K>, options?: { headers: Record<string, string> },
): Promise<TauriResult<K>> {
  const internals = tauriInternals();
  if (!internals) throw toDaemonClientError(new Error("Tauri IPC is not available in this window"));
  try {
    return (await internals.invoke(command, args, options)) as TauriResult<K>;
  } catch (error) {
    throw toDaemonClientError(error);
  }
}

/**
 * Register a Tauri v2 event listener (`@tauri-apps/api/event#listen` equivalent). Resolves with an
 * unlisten function, or `null` when the event plugin is unavailable / not permitted.
 */
async function listenTauriEvent(event: string, handler: (payload: unknown) => void): Promise<(() => void) | null> {
  const internals = tauriInternals();
  if (!internals || typeof internals.transformCallback !== "function") return null;
  const callbackId = internals.transformCallback((message: unknown) => {
    handler(isRecord(message) ? message.payload : undefined);
  });
  try {
    const eventId = await internals.invoke("plugin:event|listen", { event, target: { kind: "Any" }, handler: callbackId });
    if (typeof eventId !== "number") return null;
    return () => {
      eventPluginInternals()?.unregisterListener?.(event, eventId);
      void internals.invoke("plugin:event|unlisten", { event, eventId }).catch(() => undefined);
    };
  } catch (error) {
    console.warn("[tauri] acr://event listener unavailable; falling back to polling", error);
    return null;
  }
}

function normalizeDesktopSnapshot(snapshot: CampusSnapshot): CampusSnapshot {
  return {
    ...snapshot,
    projects: snapshot.projects.map((project) => {
      if (typeof project.trusted !== "boolean") {
        throw new DaemonClientError("SERVICE_UNAVAILABLE", "Malformed Project Pod trust state from Tauri IPC");
      }
      const normalized = normalizeProjectPod(project);
      return normalized.projectSettings === undefined || isProjectSettings(normalized.projectSettings)
        ? normalized
        : { ...normalized, projectSettings: undefined };
    }),
    seatPersonas: cloneSeatPersonas(snapshot.seatPersonas),
    healthProblems: cloneHealthProblems(snapshot.healthProblems),
    runtimes: snapshot.runtimes.map((runtime) => ({
      ...runtime,
      promptOptions: isPromptOptions(runtime.promptOptions) ? runtime.promptOptions : null,
      modelChange: isModelChange(runtime.modelChange) ? runtime.modelChange : "next_turn",
    })),
  };
}

const NO_ARGS: Record<string, never> = {};

function isUnboundTauriCommandError(error: unknown): boolean {
  // Never swallow structured daemon rejections carrying an explicit rejection `code`.
  if (error instanceof DaemonClientError) return false;
  if (isRecord(error) && typeof error.code === "string") return false;
  const message = (typeof error === "string" ? error : error instanceof Error ? error.message : "").trim();
  // Anchor strictly to Tauri's exact unregistered-command response (`Command list_activity not found`).
  return /^command\s+["'`]?list_activity["'`]?\s+not\s+found\.?$/i.test(message);
}

/** Desktop client: full IPC surface + `acr://event` push, with polling only as a fallback. */
export function createTauriClient(): DaemonClient {
  const emitter = new ClientEventEmitter();
  const chat = createChatProjection();
  const foundingRequests = new Map<string, string>();
  const canListen = typeof tauriInternals()?.transformCallback === "function";
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let unlisten: (() => void) | null = null;
  let listenGen = 0;
  let needsPostListenReconcile = false;
  let subscribed = false;
  let disposed = false;
  let lastState: ConnectionState | null = null;

  const setState = (state: ConnectionState): void => {
    if (state === lastState) return;
    lastState = state;
    emitter.emit({ kind: "connection", state });
  };

  let lastTauriEpoch: number | null = null;
  let tauriScopeGen = 0;
  const refresher = createSnapshotRefresher({
    fetch: async () => normalizeDesktopSnapshot(await tauriInvoke("get_campus_snapshot", NO_ARGS)),
    publish: (snapshot) => {
      if (lastTauriEpoch !== null && snapshot.daemonEpoch > lastTauriEpoch) {
        tauriScopeGen += 1;
        chat.resetLive();
      }
      lastTauriEpoch = snapshot.daemonEpoch;
      setState("connected");
      const reconcileActivity = unlisten === null || needsPostListenReconcile;
      needsPostListenReconcile = false;
      emitter.emit(reconcileActivity ? { kind: "snapshot", snapshot, reconcileActivity: true } : { kind: "snapshot", snapshot });
      if (reconcileActivity && subscribed) refreshChat("history");
    },
    onError: () => setState("reconnecting"),
  });

  const readWhiteboard = async (projectId: string) =>
    checked(await tauriInvoke("get_whiteboard_snapshot", { projectId }), isWhiteboardSnapshot, "get_whiteboard_snapshot");

  const refreshWhiteboard = createKeyedCoalescer((projectId) => {
    const originScope = tauriScopeGen;
    // Stamp dispatch generation and let the shared store apply fence order successful responses (R10 P2 #1).
    const dispatchGen = nextResourceGen();
    readWhiteboard(projectId)
      .then((snapshot) => {
        if (!disposed && tauriScopeGen === originScope) {
          emitter.emit({ kind: "whiteboard", snapshot, dispatchGen });
        }
      })
      .catch(() => undefined);
  });
  const refreshLedgers = createKeyedCoalescer(() => {
    const originScope = tauriScopeGen;
    const dispatchGen = nextResourceGen();
    tauriInvoke("get_four_ledgers", NO_ARGS)
      .then((ledgers) => {
        if (!disposed && tauriScopeGen === originScope && isFourLedgers(ledgers)) {
          emitter.emit({ kind: "ledgers", ledgers, dispatchGen });
        }
      })
      .catch(() => undefined);
  });
  const sinks = {
    shouldShowChat: chat.shouldPublish,
    refreshSnapshot: refresher.refresh,
    refreshWhiteboard: (projectId: string) => refreshWhiteboard(projectId),
    refreshLedgers: () => refreshLedgers("ledgers"),
  };

  const schedulePoll = (intervalMs: number): void => {
    if (pollTimer !== null) clearInterval(pollTimer);
    pollTimer = setInterval(refresher.refresh, intervalMs);
  };

  const startLive = (): void => {
    if (subscribed || disposed) return;
    subscribed = true;
    const myListenGen = ++listenGen;
    schedulePoll(FALLBACK_POLL_MS);
    void listenTauriEvent(DAEMON_EVENT, (payload) => {
      if (disposed || !subscribed || myListenGen !== listenGen) return;
      const event = cloneValidDaemonEvent(payload);
      if (!event) {
        console.warn("[tauri] dropped a malformed acr://event payload");
        return;
      }
      // Drop delayed `activity_logged` pushes arriving before a confirmed epoch or from a mismatched epoch.
      if (event.kind === "activity_logged") {
        if (lastTauriEpoch === null) return;
        if (event.daemonEpoch !== undefined && event.daemonEpoch !== lastTauriEpoch) return;
      }
      const fence = fencedEventEpoch(event);
      if (fence !== null && fence !== lastTauriEpoch) return;
      dispatchDaemonEvent(event, emitter, sinks);
    }).then((stop) => {
      if (!stop) return;
      if (disposed || !subscribed || myListenGen !== listenGen) {
        stop();
        return;
      }
      unlisten = stop;
      needsPostListenReconcile = true;
      schedulePoll(SAFETY_POLL_MS);
      refresher.refresh();
    });
  };

  const stopLive = (): void => {
    listenGen += 1;
    subscribed = false;
    unlisten?.();
    unlisten = null;
    if (pollTimer !== null) clearInterval(pollTimer);
    pollTimer = null;
  };

  const isWindows = typeof navigator !== "undefined" && /^Win/.test(navigator.platform);
  const capabilities: Readonly<TransportCapabilities> = Object.freeze({
    interruptTurn: true,
    agentChains: true,
    projectActions: true,
    projectApprovalMode: true,
    projectActionEdits: true,
    seatRestore: true,
    seatLifecycle: true,
    seatModel: true,
    promptQueue: true,
    fileMentions: true,
    seatRewind: true,
    diffReview: true,
    podCreation: true,
    chatHistory: true,
    historySearch: true,
    promptAttachments: true,
    promptDropPaths: isWindows,
    directoryCompletion: true,
    seatRelocation: true,
    whiteboardTaskTransition: true,
    companionAdmin: true,
    deviceRevocation: true,
    liveEvents: canListen,
    commandCompletion: true,
    buildEdit: true,
    podSettings: true,
    projectEdit: true,
    projectRepoPathEdit: true,
    workspaceTrust: true,    acceptProjectSettingsChange: true,
    harnessHealth: true,
    setupState: true,
    repositoryInspection: true,
    projectWorktrees: true,
    seatPersona: true,
    folderPicker: true,
    artifactPreview: false,
    usageQuery: true,
    turnHistory: true,
    approvalHistory: true,
    quotaHistory: true,
    providerUsage: true,
    desktopNotifications: true,
    interfaceScale: true,
    keepAwake: isWindows,
    turnTranscript: true,
    seatBriefing: true,
    diagnostics: true,
    approvalModeOutcome: true,
    runtimeDetail: "full",
  });

  const readChatHistory = async (expectedDaemonEpoch: number) => {
    const generation = tauriScopeGen;
    const page = cloneValidChatHistory(await tauriInvoke("get_chat_history", { request: { expectedDaemonEpoch } }));
    if (!page) throw new DaemonClientError("SERVICE_UNAVAILABLE", "Malformed chat history from Tauri IPC");
    if (disposed || generation !== tauriScopeGen || expectedDaemonEpoch !== page.daemonEpoch) {
      throw new DaemonClientError("CONFLICT", "Chat history was superseded by a newer daemon session");
    }
    return page;
  };

  const refreshChat = createKeyedCoalescer(() => {
    if (lastTauriEpoch === null) return;
    void readChatHistory(lastTauriEpoch).then((page) => {
      if (!subscribed) return;
      for (const { threadKey, entries } of page.threads) {
        for (const entry of entries) {
          if (chat.shouldPublish(entry)) emitter.emit({ kind: "chat_upsert", threadKey, entry: chatEntryForUi(entry) });
        }
      }
    }).catch(() => undefined);
  });

  const setApprovalMode = async (seatId: SeatId, approvalMode: ApprovalMode) =>
    checked(await tauriInvoke("set_seat_approval_mode", { seatId, approvalMode }), isApprovalModeOutcome, "set_seat_approval_mode");
  const setCollaborationMode = (projectId: string, collaborationMode: CollaborationMode): Promise<void> =>
    tauriInvoke("set_pod_collaboration_mode", { projectId, collaborationMode });

  const epoch = async () => lastTauriEpoch ?? (await refresher.fetchNow()).daemonEpoch;
  const checked = <T>(value: unknown, guard: Guard<T>, command: string): T => {
    if (!guard(value)) throw new DaemonClientError("SERVICE_UNAVAILABLE", "Malformed " + command + " response from Tauri IPC");
    return value;
  };
  const managed = async <K extends TauriCommandName, T>(
    command: K, args: TauriArgs<K>, guard: Guard<T>, expectedDaemonEpoch?: number,
  ): Promise<T> => {
    const response = checked(await tauriInvoke(command, args), guard, command);
    if (disposed || (expectedDaemonEpoch !== undefined && lastTauriEpoch !== expectedDaemonEpoch)) {
      throw new DaemonClientError("CONFLICT", "Desktop management response was superseded by a newer daemon session");
    }
    return response;
  };
  const readHistory = async <K extends TauriCommandName, T>(
    command: K, args: TauriArgs<K>, guard: Guard<T>,
  ): Promise<T> => {
    const expectedEpoch = await epoch();
    const generation = tauriScopeGen;
    const result = await managed(command, args, guard, expectedEpoch);
    if (generation !== tauriScopeGen) {
      throw new DaemonClientError("CONFLICT", "Desktop history was superseded by a newer daemon session");
    }
    return result;
  };

  const setProjectTrust: DaemonClient["setProjectTrust"] = async (projectId, hashOrTrusted: string | boolean | null, trusted?: boolean) => {
    if (hashOrTrusted === true) {
      throw new DaemonClientError("STALE_TRUST_HASH", "Review workspace settings before granting trust");
    }
    const expectedDaemonEpoch = await epoch();
    const expectedHash = typeof hashOrTrusted === "string" ? hashOrTrusted : null;
    const pod = await managed("set_project_trust", { projectId, expectedHash, trusted: trusted ?? false, expectedDaemonEpoch }, isManagedProjectPod, expectedDaemonEpoch);
    return normalizeProjectPod(pod);
  };

  const pickPromptFiles: DaemonClient["pickPromptFiles"] = async (target) => {
    const expectedDaemonEpoch = await epoch();
    return managed("pick_prompt_files", { expectedDaemonEpoch, target }, isPickedPromptFiles, expectedDaemonEpoch);
  };

  return {
    mode: "tauri",
    capabilities,
    getCampusSnapshot: () => refresher.fetchNow(),
    getSeatRuntime: (seatId) => managed("get_seat_runtime", { seatId }, (value): value is Awaited<ReturnType<DaemonClient["getSeatRuntime"]>> =>
      value === null || (isRecord(value) && (value.rewind == null || isRewindSupport(value.rewind)))),
    listCommands: (seatId) => managed("list_commands", { seatId }, isCommandCatalog),
    completeCommand: (args) => tauriInvoke("complete_command", args),
    invokeCommand: (request) => {
      chat.rememberCommand(request.clientRequestId);
      return managed("invoke_command", { request }, isCommandInvokeResponse);
    },
    admitOperation: (request) => {
      return managed("admit_operation", { request }, isAdmissionAck);
    },
    getApprovalPayload: (approvalId) => readHistory("get_approval_full_payload", { approvalId }, isDesktopApprovalPayload),
    // The desktop command resolves once the decision is persisted *and* handed to the driver.
    decideApproval: async (request) => {
      await tauriInvoke("decide_approval", { request });
      return "delivered";
    },
    setSeatApprovalMode: setApprovalMode,
    setProjectApprovalMode: async (projectId, mode) => {
      const expectedDaemonEpoch = await epoch();
      const result = await managed("set_project_approval_mode", { projectId, mode, expectedDaemonEpoch },
        isProjectApprovalModeOutcome, expectedDaemonEpoch);
      if (result.pod.id !== projectId || result.pod.defaultApprovalMode !== mode) {
        throw new DaemonClientError("SERVICE_UNAVAILABLE", "Tauri answered for a different project or approval mode");
      }
      refresher.refresh();
      return result;
    },
    setSeatAutonomyMode: async (seatId, autonomyMode) => {
      const expectedDaemonEpoch = await epoch();
      await managed("set_seat_autonomy_mode", { seatId, autonomyMode, expectedDaemonEpoch }, isTauriUnit, expectedDaemonEpoch);
    },
    setSeatModel: async (seatId, modelId, effort) => {
      const expectedDaemonEpoch = await epoch();
      await managed("update_seat", { request: { seatId, modelId, effort, expectedDaemonEpoch } }, isManagedSeat, expectedDaemonEpoch);
    },
    listQueuedPrompts: async (seatId) => {
      const expectedDaemonEpoch = await epoch();
      const prompts = await managed("list_queued_prompts", { seatId }, isQueuedPromptList, expectedDaemonEpoch);
      if (prompts.some((prompt) => prompt.seatId !== seatId)) {
        throw new DaemonClientError("SERVICE_UNAVAILABLE", "The queue response does not match the requested seat");
      }
      return prompts;
    },
    updateQueuedPrompt: async (request) => {
      const expectedDaemonEpoch = await epoch();
      return managed("update_queued_prompt", { request, expectedDaemonEpoch }, isUpdateQueuedPromptResult, expectedDaemonEpoch);
    },
    cancelQueuedPrompt: async (operationId) => {
      const expectedDaemonEpoch = await epoch();
      return managed("cancel_queued_prompt", { operationId, expectedDaemonEpoch }, isCancelQueuedPromptResult, expectedDaemonEpoch);
    },
    steerQueuedPrompt: async (operationId) => {
      const expectedDaemonEpoch = await epoch();
      return managed("steer_queued_prompt", { operationId, expectedDaemonEpoch }, isSteerQueuedPromptResult, expectedDaemonEpoch);
    },
    listRewindPoints: (seatId) => managed("list_rewind_points", { seatId }, isRewindPoints),
    rewindSeat: (request) => managed("rewind_seat", { request }, isRewindResult),
    listTurnChanges: (query) => managed("list_turn_changes", { query }, isTurnChangeSets),
    getTurnFileDiff: (query) => managed("get_turn_file_diff", { query }, isFileDiff),
    getWorkingTreeChanges: (query) => managed("get_working_tree_changes", { query }, isWorkingTreeChanges),
    getWorkingTreeFileDiff: (query) => managed("get_working_tree_file_diff", { query }, isWorkingTreeFileDiff),
    searchProjectFiles: (request) => managed("search_project_files", { request }, isSearchProjectFilesResult),
    setSeatAwake: async (seatId, awake) => {
      const expectedDaemonEpoch = await epoch();
      await managed("set_seat_awake", { seatId, awake, expectedDaemonEpoch }, isTauriUnit, expectedDaemonEpoch);
    },
    createSeat: async (draft, clientRequestId) => {
      const expectedDaemonEpoch = await epoch();
      return managed("create_seat", { request: { draft, clientRequestId, expectedDaemonEpoch } }, isManagedSeat, expectedDaemonEpoch);
    },
    updateSeat: async (seatId, patch) => {
      const expectedDaemonEpoch = await epoch();
      return managed("update_seat", { request: { ...patch, seatId, expectedDaemonEpoch } }, isManagedSeat, expectedDaemonEpoch);
    },
    retireSeat: async (seatId) => {
      const expectedDaemonEpoch = await epoch();
      return managed("retire_seat", { seatId, expectedDaemonEpoch }, isManagedSeat, expectedDaemonEpoch);
    },
    probeHarnesses: async (refresh = false) => {
      const expectedDaemonEpoch = await epoch();
      return managed("probe_harnesses", { refresh, expectedDaemonEpoch }, isHarnessHealthList, expectedDaemonEpoch);
    },
    getSetupState: async () => {
      const expectedDaemonEpoch = await epoch();
      return managed("get_setup_state", { expectedDaemonEpoch }, isSetupState, expectedDaemonEpoch);
    },
    setSetupState: async (patch) => {
      const expectedDaemonEpoch = await epoch();
      return managed("set_setup_state", { patch, expectedDaemonEpoch }, isSetupState, expectedDaemonEpoch);
    },
    getHarnessSignInCommand: (harness) => managed("get_harness_sign_in_command", { harness }, isHarnessSignInCommand),
    inspectRepository: (path) => managed("inspect_repository", { path }, isRepositoryInspection),
    listProjectWorktrees: (projectId) => managed("list_project_worktrees", { projectId }, isProjectWorktreeList),
    removeWorktree: async (request) => {
      const expectedDaemonEpoch = await epoch();
      const { worktreeId, expectedHead, discard, expectedDirty, expectedContentsToken, expectedUnmergedCommits } = request;
      return managed("remove_worktree", { request: {
        worktreeId, expectedDaemonEpoch, expectedHead, discard, expectedDirty, expectedContentsToken, expectedUnmergedCommits,
      } }, isRemoveWorktreeOutcome, expectedDaemonEpoch);
    },
    setSeatPersona: async (seatId, expectedRevision, persona) => {
      const expectedDaemonEpoch = await epoch();
      return managed("set_seat_persona", { seatId, expectedRevision, persona, expectedDaemonEpoch }, isSeatPersonaRecord, expectedDaemonEpoch);
    },
    pickDirectory: () => managed("pick_directory", NO_ARGS, isPickedDirectory),
    listSeatPresets: () => managed("list_seat_presets", NO_ARGS, isSeatPresetList),
    createSeatPreset: async (draft) => {
      const expectedDaemonEpoch = await epoch();
      return managed("create_seat_preset", { draft, expectedDaemonEpoch }, isSeatPreset, expectedDaemonEpoch);
    },
    updateSeatPreset: async (presetId, draft) => {
      const expectedDaemonEpoch = await epoch();
      return managed("update_seat_preset", { presetId, draft, expectedDaemonEpoch }, isSeatPreset, expectedDaemonEpoch);
    },
    deleteSeatPreset: async (presetId) => {
      const expectedDaemonEpoch = await epoch();
      await managed("delete_seat_preset", { presetId, expectedDaemonEpoch }, isTauriUnit, expectedDaemonEpoch);
    },
    interruptTurn: (payload) => tauriInvoke("interrupt_turn", payload),
    setPodCollaborationMode: setCollaborationMode,
    updateProject: async (request) => {
      assertValidProjectPatch(request);
      return normalizeProjectPod(checked(await tauriInvoke("update_project", { request }), isManagedProjectPod, "update_project"));
    },
    inspectProjectTrust: (projectId) => managed("inspect_project_trust", { projectId }, isProjectTrustInspection),
    setProjectTrust,
    acceptProjectSettingsChange: async (args) => {
      const expectedEpoch = await epoch();
      const updated = await managed("accept_project_settings_change", args, isManagedProjectPod, expectedEpoch);
      if (updated.id !== args.projectId || !updated.projectSettings) {
        throw new DaemonClientError("SERVICE_UNAVAILABLE", "Invalid project settings acceptance");
      }
      return normalizeProjectPod(updated);
    },
    getWhiteboardSnapshot: readWhiteboard,
    postWhiteboardMessage: (args) => managed("post_whiteboard_message", args, isWhiteboardPostResult),
    createWhiteboardTask: (args) => tauriInvoke("create_whiteboard_task", args),
    transitionWhiteboardTask: (args) => tauriInvoke("transition_whiteboard_task", args),
    awardReward: (args) => tauriInvoke("award_reward", args),
    getFourLedgers: async () => checked(await tauriInvoke("get_four_ledgers", NO_ARGS), isFourLedgers, "get_four_ledgers"),
    listRewardEvents: () => Promise.resolve([]),
    pickPromptFiles,
    takeDroppedPromptFiles: async (dropId, target) => {
      const expectedDaemonEpoch = await epoch();
      return managed("take_dropped_prompt_files", { expectedDaemonEpoch, dropId, target }, isPickedPromptFiles, expectedDaemonEpoch);
    },
    addPromptAttachment: async ({ name, bytes }) => {
      const expectedDaemonEpoch = await epoch();
      const file = checked(await tauriInvoke("add_prompt_attachment", bytes, { headers: {
        "X-ACR-Daemon-Epoch": String(expectedDaemonEpoch),
        "X-ACR-Attachment-Name": encodeURIComponent(name),
      } }), isPromptAttachment, "add_prompt_attachment");
      if (disposed || lastTauriEpoch !== expectedDaemonEpoch) {
        throw new DaemonClientError("CONFLICT", "Attachment request was superseded by a newer daemon session");
      }
      return file;
    },
    removePromptAttachment: async (attachmentId) => {
      const expectedDaemonEpoch = await epoch();
      await managed("remove_prompt_attachment", { expectedDaemonEpoch, attachmentId }, isTauriUnit, expectedDaemonEpoch);
    },
    readPromptAttachment: async (attachmentId) => {
      const expectedDaemonEpoch = await epoch();
      const raw = await managed("read_prompt_attachment", { expectedDaemonEpoch, attachmentId },
        (value): value is ArrayBuffer => value instanceof ArrayBuffer, expectedDaemonEpoch);
      const buffer = new Uint8Array(raw);
      const end = 2 + ((buffer[0] ?? 0) << 8) + (buffer[1] ?? 0);
      const mime = new TextDecoder().decode(buffer.subarray(2, end));
      if (!isAttachmentMime(mime) || end > buffer.length || buffer.length - end > 25 * 1024 * 1024) {
        throw new DaemonClientError("SERVICE_UNAVAILABLE", "Malformed binary attachment response");
      }
      return { mime, bytes: buffer.subarray(end) };
    },
    openPromptAttachment: async (attachmentId) => {
      const expectedDaemonEpoch = await epoch();
      await managed("open_prompt_attachment", { expectedDaemonEpoch, attachmentId }, isTauriUnit, expectedDaemonEpoch);
    },
    searchHistory: async (query) => {
      const expectedDaemonEpoch = await epoch();
      return readHistory("search_history", { expectedDaemonEpoch, query }, isSearchPage);
    },
    chatHistoryAround: async (query) => {
      const expectedDaemonEpoch = await epoch();
      const result = await readHistory("chat_history_around", { expectedDaemonEpoch, query }, isChatHistoryAround);
      if (result.entries.length && (!result.entries.some((entry) => entry.id === query.entryId) ||
          result.entries.some((entry) => entry.threadKey !== query.threadKey))) {
        throw new DaemonClientError("CONFLICT", "Chat history window did not match the requested entry");
      }
      return { entries: result.entries.map(chatEntryForUi) };
    },
    queryUsage: (query) => readHistory("query_usage", { query }, isUsagePage),
    listTurns: (query) => readHistory("list_turns", { query }, isTurnPage),
    turnStats: (query) => readHistory("turn_stats", { query }, isTurnStats),
    listApprovalHistory: async (query) => {
      const page = await readHistory("list_approval_history", { query }, isApprovalHistoryPage);
      return { ...page, items: page.items.map((row) => row.decidedBy === "cli_reviewer"
        ? { ...row, decidedBy: null, reviewedByCli: true as const }
        : { ...row, decidedBy: row.decidedBy }) };
    },
    listProjectActions: (projectId) => readHistory("list_project_actions", { projectId },
      (value): value is ProjectAction[] =>
        isProjectActionList(value) && value.every((action) => action.projectId === projectId)),
    saveProjectAction: async (action) => {
      const expectedDaemonEpoch = await epoch();
      return managed("save_project_action", { action, expectedDaemonEpoch },
        (value): value is ProjectAction => isProjectAction(value) &&
          value.projectId === action.projectId && (action.id === undefined || value.id === action.id), expectedDaemonEpoch);
    },
    deleteProjectAction: async (id) => {
      const expectedDaemonEpoch = await epoch();
      await managed("delete_project_action", { id, expectedDaemonEpoch }, isTauriUnit, expectedDaemonEpoch);
    },
    reorderProjectActions: async (projectId, ids) => {
      const expectedDaemonEpoch = await epoch();
      await managed("reorder_project_actions", { projectId, ids, expectedDaemonEpoch }, isTauriUnit, expectedDaemonEpoch);
    },
    runProjectAction: async (run) => {
      const expectedDaemonEpoch = await epoch();
      return managed("run_project_action", { run, expectedDaemonEpoch },
        (value): value is ActionRun => isActionRun(value) && value.actionId === run.id, expectedDaemonEpoch);
    },
    stopProjectActionRun: async (runId) => {
      const expectedDaemonEpoch = await epoch();
      await managed("stop_project_action_run", { runId, expectedDaemonEpoch }, isTauriUnit, expectedDaemonEpoch);
    },
    listProjectActionRuns: (query) => readHistory("list_project_action_runs", { query },
      (value): value is HistoryPage<ActionRun> =>
        isActionRunPage(value) && value.items.every((run) => run.actionId === query.actionId)),
    listRetiredSeats: (projectId) => readHistory("list_retired_seats", { projectId },
      (value): value is SeatInstance[] =>
        isRetiredSeatList(value) && value.every((seat) => seat.projectId === projectId)),
    restoreSeat: async (request) => {
      const expectedDaemonEpoch = await epoch();
      return managed("restore_seat", { request, expectedDaemonEpoch },
        (value): value is SeatInstance => isRestoredSeat(value) &&
          value.seatId === request.seatId && value.seatObjectId === (request.seatObjectId ?? null), expectedDaemonEpoch);
    },
    listCausalChains: (query) => readHistory("list_causal_chains", { query }, isCausalChainPage),
    stopCausalChain: (rootId) => readHistory("stop_causal_chain", { rootId }, isCausalChain),
    stopAllCausalChains: (projectId) => readHistory("stop_all_causal_chains", { projectId }, isStoppedChains),
    listActivityPage: (query) =>
      readHistory("list_activity_page", { query: query as TauriArgs<"list_activity_page">["query"] }, isActivityPage),
    listQuotaHistory: (query) => readHistory("list_quota_history", { query }, isQuotaHistoryPage),
    readProviderUsage: (query) => readHistory("read_provider_usage", { query }, isProviderUsage),
    readTurnTranscript: (query) => readHistory("read_turn_transcript", { query }, isTurnTranscript),
    getSeatBriefing: (seatId) => readHistory("get_seat_briefing", { seatId }, isSeatBriefing),
    getDiagnostics: () => readHistory("get_diagnostics", NO_ARGS, isDiagnostics),
    listActivity: async (options?: ListActivityOptions): Promise<ActivityWireEntry[]> => {
      const internals = tauriInternals();
      if (!internals) {
        throw new DaemonClientError("SERVICE_UNAVAILABLE", "Tauri IPC is not available in this window");
      }
      let payload: unknown;
      try {
        payload = await internals.invoke("list_activity", {
          limit: options?.limit ?? null,
          projectId: options?.projectId ?? null,
        });
      } catch (error) {
        if (isUnboundTauriCommandError(error)) return [];
        throw toDaemonClientError(error);
      }
      const validated = cloneValidActivityEntryList(payload);
      if (!validated) {
        throw new DaemonClientError("SERVICE_UNAVAILABLE", "Malformed list_activity payload from Tauri IPC");
      }
      return validated;
    },
    applyBuildEdit: (edit) => tauriInvoke("apply_build_edit", { edit }),
    undoBuildEdit: () => tauriInvoke("undo_build_edit", NO_ARGS),
    createProjectPod: async (draft, clientRequestId) => {
      assertValidProjectName(draft.name);
      if (!draft.repoPath) throw new DaemonClientError("INVALID_INPUT", "project repoPath must be an existing absolute directory");
      const expectedDaemonEpoch = lastTauriEpoch ?? (await refresher.fetchNow()).daemonEpoch;
      const key = JSON.stringify(draft);
      const requestId = clientRequestId ?? foundingRequests.get(key) ?? newClientRequestId();
      if (!clientRequestId) {
        if (foundingRequests.size >= 128 && !foundingRequests.has(key)) {
          const oldest = foundingRequests.keys().next().value;
          if (oldest !== undefined) foundingRequests.delete(oldest);
        }
        foundingRequests.set(key, requestId);
      }
      const pod = await tauriInvoke("create_project_pod", {
        request: { clientRequestId: requestId, expectedDaemonEpoch, draft: { ...draft, repoPath: draft.repoPath } },
      });
      if (!isCreatedProjectPod(pod)) throw new DaemonClientError("SERVICE_UNAVAILABLE", "Malformed Project Pod from Tauri IPC");
      if (lastTauriEpoch !== expectedDaemonEpoch || disposed) {
        throw new DaemonClientError("CONFLICT", "Project creation was superseded by a newer daemon session");
      }
      foundingRequests.delete(key);
      return normalizeProjectPod(pod);
    },
    abandonProjectPod: async (projectId) => {
      const expectedDaemonEpoch = lastTauriEpoch ?? (await refresher.fetchNow()).daemonEpoch;
      await tauriInvoke("abandon_project_pod", { projectId, expectedDaemonEpoch });
    },
    completeLocalPath: async (prefix) => {
      const paths = await tauriInvoke("complete_local_path", { prefix });
      if (!isCompletedLocalPaths(paths)) throw new DaemonClientError("SERVICE_UNAVAILABLE", "Malformed directory completions from Tauri IPC");
      return paths;
    },
    relocateSeat: async (request) => {
      const expectedDaemonEpoch = await epoch();
      return managed("relocate_seat", { request: { ...request, expectedDaemonEpoch } }, isManagedSeat, expectedDaemonEpoch);
    },
    showDesktopNotification: (request) => managed("show_desktop_notification", request, isDesktopNotificationResult),
    setInterfaceScale: async (percent) => {
      if (!Number.isInteger(percent) || percent < 80 || percent > 150) {
        throw new DaemonClientError("INVALID_INPUT", "Interface scale must be a whole number from 80 to 150");
      }
      await managed("set_interface_scale", { percent }, isTauriUnit);
    },
    getSettings: () => managed("get_settings", NO_ARGS, isGuildSettings),
    updateSettings: async (settings) => {
      if (!isWakeDebounceSeconds(settings.wakeDebounceSeconds)) {
        throw new DaemonClientError("INVALID_INPUT", "wakeDebounceSeconds must be from 0 to 120");
      }
      await tauriInvoke("update_settings", { settings });
    },
    listDevices: () => managed("list_devices", NO_ARGS, isDeviceGrantList),
    revokeDevice: async (deviceId) => {
      const expectedDaemonEpoch = await epoch();
      await managed("revoke_device", { deviceId, expectedDaemonEpoch }, isTauriUnit, expectedDaemonEpoch);
    },
    setCompanionPassphrase: (passphrase) => tauriInvoke("set_companion_passphrase", { passphrase }),
    createPairingChallenge: (payload) => tauriInvoke("create_pairing_challenge", payload),
    getChatThreads: async () => {
      const expectedDaemonEpoch = lastTauriEpoch ?? (await refresher.fetchNow()).daemonEpoch;
      return chat.project(await readChatHistory(expectedDaemonEpoch));
    },
    openPreviewWebview: (payload) => tauriInvoke("open_preview_webview", payload),
    closePreviewWebview: (previewId) => tauriInvoke("close_preview_webview", { previewId }),
    subscribe: (listener) => {
      const unsubscribe = emitter.subscribe(listener);
      startLive();
      return () => {
        unsubscribe();
        if (emitter.size === 0) stopLive();
      };
    },
    resume: () => {
      if (disposed) return;
      // Invalidate pre-reset in-flight snapshot GET before `rehydrate()` starts a fresh fetch (P1 #1).
      tauriScopeGen += 1;
      lastTauriEpoch = null;
      chat.resetLive();
      refresher.invalidate(null);
    },
    dispose: () => {
      disposed = true;
      stopLive();
      refresher.dispose();
      emitter.clear();
    },
  };
}
