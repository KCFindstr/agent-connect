/**
 * Tauri v2 desktop IPC bridge without `@tauri-apps/api`: talks to `window.__TAURI_INTERNALS__`
 * directly. Command names and argument keys mirror `apps/desktop/src-tauri/src/ipc_commands.rs`
 * (Tauri maps camelCase argument keys onto the Rust snake_case parameters).
 *
 * In-process Rust Tauri IPC is trusted via `TauriIpcContract` directly while all rejections are
 * decoded into typed `DaemonClientError`s. Live updates subscribe to `acr://event` through the
 * core event plugin (`plugin:event|listen`), with polling as a fallback / safety net.
 */
import { MAX_CHECK_WORKSPACE_PATHS, MAX_INLINE_HTML_BYTES } from "@acr/shared-types";
import type { ActivityWireEntry, DaemonEvent, SeatId } from "@acr/shared-types";

import { chatEntryForUi, createChatProjection } from "./chatHistory";
import { createKeyedCoalescer, dispatchDaemonEvent, fencedEventEpoch } from "./daemonEvents";
import { ClientEventEmitter } from "./emitter";
import { DaemonClientError, toDaemonClientError } from "./errors";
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
  isArtifactMentionList,
  isAttachmentMime,
  isInlineHtmlPreviewHandle,
  isRecord,
  isWhiteboardArtifact,
  isWorkspaceFileView,
  isWorkspacePathList,
} from "./wireGuards";

interface TauriEventMessage<T> {
  payload?: T;
}

interface TauriInternals {
  invoke: <R = unknown>(command: string, args?: object, options?: { headers: Record<string, string> }) => Promise<R>;
  transformCallback?: <M = unknown>(callback: (message: M) => void, once?: boolean) => number;
  convertFileSrc?: (filePath: string, protocol?: string) => string;
}

const ARTIFACT_ESCAPE_TOKEN_RE = /^[A-Za-z0-9_-]{8,64}$/;
const UTF8_ENCODER = new TextEncoder();

/**
 * Builds the dedicated read-only Tauri custom-protocol URL (`acr-artifact`) for rendering a
 * verified HTML artifact inside a sandboxed iframe without weakening the main window's CSP.
 * Returns `null` outside the Tauri desktop runtime so browser/demo falls back to `srcDoc`.
 */
export function buildTauriArtifactFrameUrl(
  projectId: string,
  artifactId: string,
  escapeToken?: string,
): string | null {
  if (typeof window === "undefined") return null;
  const convert = window.__TAURI_INTERNALS__?.convertFileSrc;
  if (typeof convert !== "function") return null;
  const base = convert(`${projectId}/${artifactId}`, "acr-artifact");
  if (!escapeToken || !ARTIFACT_ESCAPE_TOKEN_RE.test(escapeToken)) return base;
  return `${base}?escapeToken=${encodeURIComponent(escapeToken)}`;
}

interface TauriEventPluginInternals {
  unregisterListener?: (event: string, eventId: number) => void;
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: Partial<TauriInternals>;
    __TAURI_EVENT_PLUGIN_INTERNALS__?: TauriEventPluginInternals;
  }
}

const DAEMON_EVENT = "acr://event";
/** Poll cadence when push events are unavailable. */
const FALLBACK_POLL_MS = 4000;
/** Slow safety net while push events are live (missed frames, sleep/resume). */
const SAFETY_POLL_MS = 30_000;

function hasInvoke(internals: Partial<TauriInternals> | undefined): internals is TauriInternals {
  return Boolean(internals && typeof internals.invoke === "function");
}

function tauriInternals(): TauriInternals | null {
  if (typeof window === "undefined") return null;
  const internals = window.__TAURI_INTERNALS__;
  return hasInvoke(internals) ? internals : null;
}

function eventPluginInternals(): TauriEventPluginInternals | null {
  if (typeof window === "undefined") return null;
  return window.__TAURI_EVENT_PLUGIN_INTERNALS__ ?? null;
}

/** A binary reply: the MIME type's length as two big-endian bytes, the MIME type (may be empty), then the bytes. */
function splitMimePayload(buffer: Uint8Array): { mime: string; bytes: Uint8Array } {
  const end = 2 + ((buffer[0] ?? 0) << 8) + (buffer[1] ?? 0);
  if (end > buffer.length) throw new DaemonClientError("SERVICE_UNAVAILABLE", "Malformed binary response");
  return { mime: new TextDecoder().decode(buffer.subarray(2, end)), bytes: buffer.subarray(end) };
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
    return await internals.invoke<TauriResult<K>>(command, args, options);
  } catch (error) {
    throw toDaemonClientError(error);
  }
}

/**
 * Register a Tauri v2 event listener (`@tauri-apps/api/event#listen` equivalent). Resolves with an
 * unlisten function, or `null` when the event plugin is unavailable / not permitted.
 */
export async function listenTauriEvent<T>(event: string, handler: (payload: T) => void): Promise<(() => void) | null> {
  const internals = tauriInternals();
  if (!internals || typeof internals.transformCallback !== "function") return null;
  const callbackId = internals.transformCallback<TauriEventMessage<T>>((message) => {
    if (message && typeof message === "object" && !Array.isArray(message) && message.payload !== undefined) {
      handler(message.payload);
    }
  });
  try {
    const eventId = await internals.invoke("plugin:event|listen", { event, target: { kind: "Any" }, handler: callbackId });
    if (typeof eventId !== "number") return null;
    return () => {
      eventPluginInternals()?.unregisterListener?.(event, eventId);
      void internals.invoke("plugin:event|unlisten", { event, eventId }).catch(() => undefined);
    };
  } catch (error) {
    console.warn(`[tauri] ${event} listener unavailable`, error);
    return null;
  }
}

const NO_ARGS: Record<string, never> = {};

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
  let needsResourceReconcile = false;
  let snapshotStartedBeforeResync = false;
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
    fetch: () => {
      snapshotStartedBeforeResync = false;
      return tauriInvoke("get_campus_snapshot", NO_ARGS);
    },
    publish: (snapshot) => {
      if (lastTauriEpoch !== null && snapshot.daemonEpoch > lastTauriEpoch) {
        tauriScopeGen += 1;
        chat.resetLive();
      }
      lastTauriEpoch = snapshot.daemonEpoch;
      setState("connected");
      const reconcileResources = needsResourceReconcile && !snapshotStartedBeforeResync;
      const reconcileActivity = unlisten === null || needsPostListenReconcile || reconcileResources;
      needsPostListenReconcile = false;
      emitter.emit(reconcileActivity ? { kind: "snapshot", snapshot, reconcileActivity: true } : { kind: "snapshot", snapshot });
      if (reconcileActivity && subscribed) refreshChat("history");
      if (reconcileResources && subscribed) {
        needsResourceReconcile = false;
        refreshLedgers("ledgers");
        refreshSettings("settings");
        refreshDevices("devices");
        for (const { id } of snapshot.projects) refreshWhiteboard(id);
        emitter.emit({ kind: "desktop_resynced" });
      }
    },
    onError: () => setState("reconnecting"),
  });

  const readWhiteboard = (projectId: string) => tauriInvoke("get_whiteboard_snapshot", { projectId });

  const refreshWhiteboard = createKeyedCoalescer((projectId) => {
    const originScope = tauriScopeGen;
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
        if (!disposed && tauriScopeGen === originScope) {
          emitter.emit({ kind: "ledgers", ledgers, dispatchGen });
        }
      })
      .catch(() => undefined);
  });

  const refreshSettings = createKeyedCoalescer(() => {
    const originScope = tauriScopeGen;
    tauriInvoke("get_settings", NO_ARGS)
      .then((settings) => {
        if (!disposed && tauriScopeGen === originScope) {
          emitter.emit({ kind: "settings", settings });
        }
      })
      .catch(() => undefined);
  });

  const refreshSetupState = createKeyedCoalescer(() => {
    const originScope = tauriScopeGen;
    const expectedDaemonEpoch = lastTauriEpoch;
    if (expectedDaemonEpoch === null) return;
    invokeFenced("get_setup_state", { expectedDaemonEpoch }, expectedDaemonEpoch)
      .then((setupState) => {
        if (!disposed && tauriScopeGen === originScope) {
          emitter.emit({ kind: "setup_state", setupState });
        }
      })
      .catch(() => undefined);
  });

  const refreshDevices = createKeyedCoalescer(() => {
    const originScope = tauriScopeGen;
    invokeFenced("list_devices", NO_ARGS)
      .then((devices) => {
        if (!disposed && tauriScopeGen === originScope) {
          emitter.emit({ kind: "devices", devices });
        }
      })
      .catch(() => undefined);
  });

  const sinks = {
    shouldShowChat: chat.shouldPublish,
    refreshSnapshot: refresher.refresh,
    refreshWhiteboard: (projectId: string) => refreshWhiteboard(projectId),
    refreshLedgers: () => refreshLedgers("ledgers"),
    refreshSettings: () => refreshSettings("settings"),
    refreshSetupState: () => refreshSetupState("setup"),
    refreshDevices: () => refreshDevices("devices"),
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
    void listenTauriEvent<DaemonEvent | { kind: "desktop_resync" }>(DAEMON_EVENT, (event) => {
      if (disposed || !subscribed || myListenGen !== listenGen) return;
      if (!isRecord(event) || typeof event.kind !== "string") return;
      if (event.kind === "desktop_resync") {
        needsResourceReconcile = true;
        snapshotStartedBeforeResync = true;
        refresher.refresh();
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
    workspaceTrust: true,
    acceptProjectSettingsChange: true,
    harnessHealth: true,
    setupState: true,
    repositoryInspection: true,
    projectWorktrees: true,
    seatPersona: true,
    folderPicker: true,
    artifactPreview: true,
    workspaceFileRead: true,
    workspacePathActions: true,
    inlineHtmlProtocol: true,
    usageQuery: true,
    turnHistory: true,
    approvalHistory: true,
    quotaHistory: true,
    providerUsage: true,
    desktopNotifications: true,
    interfaceScale: true,
    appUpdates: true,
    windowFullscreen: true,
    keepAwake: isWindows,
    turnTranscript: true,
    seatBriefing: true,
    diagnostics: true,
    approvalModeOutcome: true,
    desktopAuthority: true,
    settingsEdit: true,
    harnessSignIn: true,
    harnessExecutablePath: true,
    btwQuestion: true,
    devLog: true,
    quotaResets: true,
    artifactPinning: true,
    runtimeDetail: "full",
  });

  const epoch = async () => lastTauriEpoch ?? (await refresher.fetchNow()).daemonEpoch;

  const invokeFenced = async <K extends TauriCommandName>(
    command: K, args: TauriArgs<K>, expectedDaemonEpoch?: number,
  ): Promise<TauriResult<K>> => {
    const response = await tauriInvoke(command, args);
    if (disposed || (expectedDaemonEpoch !== undefined && lastTauriEpoch !== expectedDaemonEpoch)) {
      throw new DaemonClientError("CONFLICT", "Desktop response was superseded by a newer daemon session");
    }
    return response;
  };

  const readHistory = async <K extends TauriCommandName>(
    command: K, args: TauriArgs<K>,
  ): Promise<TauriResult<K>> => {
    const expectedEpoch = await epoch();
    const generation = tauriScopeGen;
    const result = await invokeFenced(command, args, expectedEpoch);
    if (generation !== tauriScopeGen) {
      throw new DaemonClientError("CONFLICT", "Desktop history was superseded by a newer daemon session");
    }
    return result;
  };

  const readChatHistory = async (
    expectedDaemonEpoch: number,
    options?: { threadKey?: string; beforeSeq?: number; limit?: number },
  ) => {
    const generation = tauriScopeGen;
    const page = await tauriInvoke("get_chat_history", {
      request: {
        expectedDaemonEpoch,
        ...(options?.threadKey !== undefined ? { threadKey: options.threadKey } : {}),
        ...(options?.beforeSeq !== undefined ? { beforeSeq: options.beforeSeq } : {}),
        ...(options?.limit !== undefined ? { limit: options.limit } : {}),
      },
    });
    if (disposed || generation !== tauriScopeGen || expectedDaemonEpoch !== page.daemonEpoch) {
      throw new DaemonClientError("CONFLICT", "Chat history was superseded by a newer daemon session");
    }
    return page;
  };

  const refreshChat = createKeyedCoalescer(() => {
    if (lastTauriEpoch === null || !subscribed) return;
    chat.resetLive();
    emitter.emit({ kind: "chat_resync_needed", daemonEpoch: lastTauriEpoch });
  });

  const setProjectTrust: DaemonClient["setProjectTrust"] = async (projectId, expectedHash, trusted) => {
    const expectedDaemonEpoch = await epoch();
    return invokeFenced("set_project_trust", { projectId, expectedHash, trusted, expectedDaemonEpoch }, expectedDaemonEpoch);
  };

  return {
    mode: "tauri",
    capabilities,
    getCampusSnapshot: () => refresher.fetchNow(),
    getSeatRuntime: (seatId) => invokeFenced("get_seat_runtime", { seatId }),
    listCommands: (seatId) => invokeFenced("list_commands", { seatId }),
    completeCommand: (args) => tauriInvoke("complete_command", args),
    invokeCommand: (request) => {
      chat.rememberCommand(request.clientRequestId);
      return invokeFenced("invoke_command", { request });
    },
    admitOperation: (request) => {
      if (request.artifactMentions !== undefined && !isArtifactMentionList(request.artifactMentions)) {
        return Promise.reject(
          new DaemonClientError("INVALID_INPUT", "artifactMentions must contain up to 10 valid artifact references"),
        );
      }
      return invokeFenced("admit_operation", { request });
    },
    getApprovalPayload: (approvalId) => readHistory("get_approval_full_payload", { approvalId }),
    decideApproval: async (request) => {
      await tauriInvoke("decide_approval", { request });
      return "delivered";
    },
    setSeatApprovalMode: (seatId: SeatId, approvalMode) =>
      tauriInvoke("set_seat_approval_mode", { seatId, approvalMode }),
    setProjectApprovalMode: async (projectId, mode) => {
      const expectedDaemonEpoch = await epoch();
      const result = await invokeFenced("set_project_approval_mode", { projectId, mode, expectedDaemonEpoch }, expectedDaemonEpoch);
      refresher.refresh();
      return result;
    },
    setSeatAutonomyMode: async (seatId, autonomyMode) => {
      const expectedDaemonEpoch = await epoch();
      await invokeFenced("set_seat_autonomy_mode", { seatId, autonomyMode, expectedDaemonEpoch }, expectedDaemonEpoch);
    },
    setSeatModel: async (seatId, modelId, effort) => {
      const expectedDaemonEpoch = await epoch();
      await invokeFenced("update_seat", { request: { seatId, modelId, effort, expectedDaemonEpoch } }, expectedDaemonEpoch);
    },
    listQueuedPrompts: async (seatId) => {
      const expectedDaemonEpoch = await epoch();
      return invokeFenced("list_queued_prompts", { seatId }, expectedDaemonEpoch);
    },
    updateQueuedPrompt: async (request) => {
      const expectedDaemonEpoch = await epoch();
      return invokeFenced("update_queued_prompt", { request, expectedDaemonEpoch }, expectedDaemonEpoch);
    },
    cancelQueuedPrompt: async (operationId, expectedRevision) => {
      const expectedDaemonEpoch = await epoch();
      return invokeFenced(
        "cancel_queued_prompt",
        {
          operationId,
          expectedDaemonEpoch,
          ...(expectedRevision !== undefined ? { expectedRevision } : {}),
        },
        expectedDaemonEpoch,
      );
    },
    steerQueuedPrompt: async (operationId) => {
      const expectedDaemonEpoch = await epoch();
      return invokeFenced("steer_queued_prompt", { operationId, expectedDaemonEpoch }, expectedDaemonEpoch);
    },
    listRewindPoints: (seatId) => invokeFenced("list_rewind_points", { seatId }),
    rewindSeat: (request) => invokeFenced("rewind_seat", { request }),
    listTurnChanges: (query) => invokeFenced("list_turn_changes", { query }),
    getTurnFileDiff: (query) => invokeFenced("get_turn_file_diff", { query }),
    getWorkingTreeChanges: (query) => invokeFenced("get_working_tree_changes", { query }),
    getWorkingTreeFileDiff: (query) => invokeFenced("get_working_tree_file_diff", { query }),
    listGitBranches: (query) => invokeFenced("list_git_branches", { query }),
    listGitCommits: (query) => invokeFenced("list_git_commits", { query }),
    getGitCommitDetail: (query) => invokeFenced("get_git_commit_detail", { query }),
    getGitCommitFileDiff: (query) => invokeFenced("get_git_commit_file_diff", { query }),
    getDiffFileContents: (query) => invokeFenced("get_diff_file_contents", { query }),
    runGitAction: async (request) => {
      const expectedDaemonEpoch = await epoch();
      return invokeFenced("run_git_action", { request: { ...request, expectedDaemonEpoch } }, expectedDaemonEpoch);
    },
    searchProjectFiles: (request) => invokeFenced("search_project_files", { request }),
    setSeatAwake: async (seatId, awake) => {
      const expectedDaemonEpoch = await epoch();
      await invokeFenced("set_seat_awake", { seatId, awake, expectedDaemonEpoch }, expectedDaemonEpoch);
    },
    stopSeatBackgroundTasks: async (seatId, expectedConnectionId, idleOnly) => {
      const expectedDaemonEpoch = await epoch();
      await invokeFenced("stop_seat_background_tasks", { seatId, expectedConnectionId, idleOnly, expectedDaemonEpoch }, expectedDaemonEpoch);
    },
    createSeat: async (draft, clientRequestId) => {
      const expectedDaemonEpoch = await epoch();
      return invokeFenced("create_seat", { request: { draft, clientRequestId, expectedDaemonEpoch } }, expectedDaemonEpoch);
    },
    forkSeat: async (request) => {
      const expectedDaemonEpoch = await epoch();
      return invokeFenced("fork_seat", { request: { ...request, expectedDaemonEpoch } }, expectedDaemonEpoch);
    },
    updateSeat: async (seatId, patch) => {
      const expectedDaemonEpoch = await epoch();
      return invokeFenced("update_seat", { request: { ...patch, seatId, expectedDaemonEpoch } }, expectedDaemonEpoch);
    },
    retireSeat: async (seatId) => {
      const expectedDaemonEpoch = await epoch();
      return invokeFenced("retire_seat", { seatId, expectedDaemonEpoch }, expectedDaemonEpoch);
    },
    probeHarnesses: async (refresh = false) => {
      const expectedDaemonEpoch = await epoch();
      return invokeFenced("probe_harnesses", { refresh, expectedDaemonEpoch }, expectedDaemonEpoch);
    },
    getSetupState: async () => {
      const expectedDaemonEpoch = await epoch();
      return invokeFenced("get_setup_state", { expectedDaemonEpoch }, expectedDaemonEpoch);
    },
    setSetupState: async (patch) => {
      const expectedDaemonEpoch = await epoch();
      return invokeFenced("set_setup_state", { patch, expectedDaemonEpoch }, expectedDaemonEpoch);
    },
    getHarnessSignInCommand: (harness) => invokeFenced("get_harness_sign_in_command", { harness }),
    startHarnessSignIn: async (harness) => {
      const expectedDaemonEpoch = await epoch();
      return invokeFenced("start_harness_sign_in", { harness, expectedDaemonEpoch }, expectedDaemonEpoch);
    },
    cancelHarnessSignIn: async (harness) => {
      const expectedDaemonEpoch = await epoch();
      await invokeFenced("cancel_harness_sign_in", { harness, expectedDaemonEpoch }, expectedDaemonEpoch);
    },
    submitHarnessSignInInput: async (harness, input) => {
      const expectedDaemonEpoch = await epoch();
      await invokeFenced("submit_harness_sign_in_input", { harness, input, expectedDaemonEpoch }, expectedDaemonEpoch);
    },
    changeHarnessExecutable: async (harness, autoDetect) => {
      const expectedDaemonEpoch = await epoch();
      return invokeFenced("change_harness_executable", { harness, autoDetect, expectedDaemonEpoch }, expectedDaemonEpoch);
    },
    inspectRepository: (path) => invokeFenced("inspect_repository", { path }),
    listProjectWorktrees: (projectId) => invokeFenced("list_project_worktrees", { projectId }),
    removeWorktree: async (request) => {
      const expectedDaemonEpoch = await epoch();
      const { worktreeId, expectedHead, discard, expectedDirty, expectedContentsToken, expectedUnmergedCommits } = request;
      return invokeFenced("remove_worktree", {
        request: {
          worktreeId, expectedDaemonEpoch, expectedHead, discard, expectedDirty, expectedContentsToken, expectedUnmergedCommits,
        },
      }, expectedDaemonEpoch);
    },
    pruneProjectWorktrees: (projectId) => invokeFenced("prune_project_worktrees", { projectId }),
    shelveProjectPod: async (projectId, expectedDaemonEpoch) => {
      const expectedEpoch = expectedDaemonEpoch ?? await epoch();
      return invokeFenced("shelve_project_pod", { projectId, expectedDaemonEpoch: expectedEpoch }, expectedEpoch);
    },
    resolveWorkspaceFullPath: (projectId, relPath, seatId) =>
      invokeFenced("resolve_workspace_full_path", { projectId, relPath, ...(seatId === undefined ? {} : { seatId }) }),
    openWorkspacePath: (projectId, relPath, mode, seatId) =>
      invokeFenced("open_workspace_path", { projectId, relPath, mode, ...(seatId === undefined ? {} : { seatId }) }),
    setSeatPersona: async (seatId, expectedRevision, persona) => {
      const expectedDaemonEpoch = await epoch();
      return invokeFenced("set_seat_persona", { seatId, expectedRevision, persona, expectedDaemonEpoch }, expectedDaemonEpoch);
    },
    listCustomPersonas: () => invokeFenced("list_custom_personas", NO_ARGS),
    saveCustomPersona: async (persona, expectedRevision) => {
      const expectedDaemonEpoch = await epoch();
      return invokeFenced(
        "save_custom_persona",
        {
          persona,
          expectedDaemonEpoch,
          ...(expectedRevision !== undefined ? { expectedRevision } : {}),
        },
        expectedDaemonEpoch,
      );
    },
    deleteCustomPersona: async (personaId, expectedRevision) => {
      const expectedDaemonEpoch = await epoch();
      return invokeFenced(
        "delete_custom_persona",
        {
          personaId,
          expectedDaemonEpoch,
          ...(expectedRevision !== undefined ? { expectedRevision } : {}),
        },
        expectedDaemonEpoch,
      );
    },
    pickHostPath: (mode) => invokeFenced("pick_host_path", { mode }),
    listSeatPresets: () => invokeFenced("list_seat_presets", NO_ARGS),
    createSeatPreset: async (draft) => {
      const expectedDaemonEpoch = await epoch();
      return invokeFenced("create_seat_preset", { draft, expectedDaemonEpoch }, expectedDaemonEpoch);
    },
    updateSeatPreset: async (presetId, draft) => {
      const expectedDaemonEpoch = await epoch();
      return invokeFenced("update_seat_preset", { presetId, draft, expectedDaemonEpoch }, expectedDaemonEpoch);
    },
    deleteSeatPreset: async (presetId) => {
      const expectedDaemonEpoch = await epoch();
      await invokeFenced("delete_seat_preset", { presetId, expectedDaemonEpoch }, expectedDaemonEpoch);
    },
    interruptTurn: (payload) => tauriInvoke("interrupt_turn", payload),
    setQuotaResume: (seatId, operationId, enabled) => tauriInvoke("set_quota_resume", { seatId, operationId, enabled }),
    startBtwQuestion: async (seatId, request) => {
      const expectedDaemonEpoch = await epoch();
      return invokeFenced("start_btw_question", { seatId, ...request, expectedDaemonEpoch }, expectedDaemonEpoch);
    },
    cancelBtwQuestion: (btwId, turn) => tauriInvoke("cancel_btw_question", { btwId, ...(turn === undefined ? {} : { turn }) }),
    listBtws: () => tauriInvoke("list_btws", {}),
    readBtw: (btwId) => tauriInvoke("read_btw", { btwId }),
    closeBtw: (btwId) => tauriInvoke("close_btw", { btwId }),
    listPromptPredictionCapabilities: () => tauriInvoke("list_prompt_prediction_capabilities", NO_ARGS),
    predictNextPrompt: async (seatId, turnId) => {
      const expectedDaemonEpoch = await epoch();
      return invokeFenced("predict_next_prompt", { seatId, turnId, expectedDaemonEpoch }, expectedDaemonEpoch);
    },
    setPodCollaborationMode: (projectId, collaborationMode) =>
      tauriInvoke("set_pod_collaboration_mode", { projectId, collaborationMode }),
    updateProject: (request) => {
      assertValidProjectPatch(request);
      return tauriInvoke("update_project", { request });
    },
    inspectProjectTrust: (projectId) => invokeFenced("inspect_project_trust", { projectId }),
    setProjectTrust,
    acceptProjectSettingsChange: async (args) => {
      const expectedEpoch = await epoch();
      return invokeFenced("accept_project_settings_change", args, expectedEpoch);
    },
    getWhiteboardSnapshot: readWhiteboard,
    getWhiteboardPostsPage: (projectId, options) =>
      tauriInvoke("get_whiteboard_posts_page", {
        projectId,
        channel: options?.channel ?? null,
        beforeSeq: options?.beforeSeq ?? null,
        limit: options?.limit ?? null,
      }),
    readWhiteboardArtifact: async (projectId, artifactId, version) =>
      splitMimePayload(
        new Uint8Array(await tauriInvoke("read_whiteboard_artifact", { projectId, artifactId, ...(version !== undefined ? { version } : {}) })),
      ),
    setArtifactPinned: async (projectId, artifactId, pinned) => {
      const artifact = await invokeFenced("set_artifact_pinned", { projectId, artifactId, pinned });
      if (!isWhiteboardArtifact(artifact)) {
        throw new DaemonClientError("SERVICE_UNAVAILABLE", "Malformed artifact response");
      }
      refreshWhiteboard(projectId);
      return artifact;
    },
    listArtifactVersions: (projectId, artifactId) => invokeFenced("list_artifact_versions", { projectId, artifactId }),
    readWorkspaceFile: async (projectId, relPath, options) => {
      const view = await invokeFenced("read_workspace_file", {
        projectId,
        relPath,
        ...(options?.seatId !== undefined ? { seatId: options.seatId } : {}),
        ...(options?.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
      });
      if (!isWorkspaceFileView(view)) {
        throw new DaemonClientError("SERVICE_UNAVAILABLE", "Malformed workspace file response");
      }
      return view;
    },
    readFileContent: async (source) => splitMimePayload(new Uint8Array(await invokeFenced("read_file_content", { source }))),
    downloadFile: async (source) => {
      const expectedDaemonEpoch = await epoch();
      return invokeFenced("save_file", { expectedDaemonEpoch, source }, expectedDaemonEpoch);
    },
    checkWorkspacePaths: async (projectId, relPaths, seatId) => {
      if (relPaths.length === 0) return [];
      if (relPaths.length > MAX_CHECK_WORKSPACE_PATHS) {
        throw new DaemonClientError(
          "INVALID_INPUT",
          `checkWorkspacePaths supports at most ${MAX_CHECK_WORKSPACE_PATHS} paths per call`,
        );
      }
      const verified = await invokeFenced("check_workspace_paths", {
        projectId,
        relPaths: [...relPaths],
        ...(seatId !== undefined ? { seatId } : {}),
      });
      if (!isWorkspacePathList(verified)) {
        throw new DaemonClientError("SERVICE_UNAVAILABLE", "Malformed workspace path list response");
      }
      return verified;
    },
    pinGeneratedArtifact: async (request) => {
      const artifact = await invokeFenced("pin_generated_artifact", {
        projectId: request.projectId,
        ...(request.seatId !== undefined ? { seatId: request.seatId } : {}),
        title: request.title,
        content: request.content,
        filename: request.filename,
        ...(request.mimeType !== undefined ? { mimeType: request.mimeType } : {}),
      });
      if (!isWhiteboardArtifact(artifact)) {
        throw new DaemonClientError("SERVICE_UNAVAILABLE", "Malformed generated artifact response");
      }
      refreshWhiteboard(request.projectId);
      return artifact;
    },
    pinUploadedArtifact: async (request) => {
      const artifact = await invokeFenced("pin_uploaded_artifact", {
        projectId: request.projectId,
        fileName: request.fileName,
        ...(request.mimeType !== undefined ? { mimeType: request.mimeType } : {}),
        bytesBase64: request.bytesBase64,
        ...(request.title !== undefined ? { title: request.title } : {}),
      });
      if (!isWhiteboardArtifact(artifact)) {
        throw new DaemonClientError("SERVICE_UNAVAILABLE", "Malformed uploaded artifact response");
      }
      refreshWhiteboard(request.projectId);
      return artifact;
    },
    registerInlineHtmlPreview: async (request) => {
      if (UTF8_ENCODER.encode(request.html).length > MAX_INLINE_HTML_BYTES) {
        throw new DaemonClientError("INVALID_INPUT", `Inline HTML preview exceeds ${MAX_INLINE_HTML_BYTES} bytes`);
      }
      const handle = await invokeFenced("register_inline_html_preview", {
        projectId: request.projectId,
        html: request.html,
        ...(request.seatId !== undefined ? { seatId: request.seatId } : {}),
        ...(request.allowExternal !== undefined ? { allowExternal: request.allowExternal } : {}),
        ...(request.strictOffline !== undefined ? { strictOffline: request.strictOffline } : {}),
        ...(request.sourceRelPath !== undefined ? { sourceRelPath: request.sourceRelPath } : {}),
      });
      if (!isInlineHtmlPreviewHandle(handle)) {
        throw new DaemonClientError("SERVICE_UNAVAILABLE", "Malformed inline HTML preview handle");
      }
      return handle;
    },
    allowArtifactExternalAssets: (projectId, artifactId) =>
      invokeFenced("allow_artifact_external_assets", { projectId, artifactId }),
    postWhiteboardMessage: (args) => invokeFenced("post_whiteboard_message", args),
    createWhiteboardTask: (args) => tauriInvoke("create_whiteboard_task", args),
    updateWhiteboardTask: (request) => tauriInvoke("update_whiteboard_task", { request }),
    deleteWhiteboardTask: (args) => tauriInvoke("delete_whiteboard_task", args),
    sendWhiteboardTasksToOwners: (args) => invokeFenced("send_whiteboard_tasks_to_owners", args),
    transitionWhiteboardTask: (args) => tauriInvoke("transition_whiteboard_task", args),
    getFourLedgers: () => tauriInvoke("get_four_ledgers", NO_ARGS),
    getCoinState: () => tauriInvoke("get_coin_state", NO_ARGS),
    collectMint: () => tauriInvoke("collect_mint", NO_ARGS),
    giveTreat: (request) => tauriInvoke("give_treat", { seatId: request.seatId, treat: request.treat, note: request.note ?? null }),
    undoTreat: (request) => tauriInvoke("undo_treat", request),
    listTreats: (seatId, limit) => tauriInvoke("list_treats", { seatId, limit: limit ?? null }),
    setCampusPresence: (visible) => tauriInvoke("set_campus_presence", { visible }),
    pickPromptFiles: async (target) => {
      const expectedDaemonEpoch = await epoch();
      return invokeFenced("pick_prompt_files", { expectedDaemonEpoch, target }, expectedDaemonEpoch);
    },
    takeDroppedPromptFiles: async (dropId, target) => {
      const expectedDaemonEpoch = await epoch();
      return invokeFenced("take_dropped_prompt_files", { expectedDaemonEpoch, dropId, target }, expectedDaemonEpoch);
    },
    addPromptAttachment: async ({ name, bytes }) => {
      const expectedDaemonEpoch = await epoch();
      const file = await tauriInvoke("add_prompt_attachment", bytes, {
        headers: {
          "X-ACR-Daemon-Epoch": String(expectedDaemonEpoch),
          "X-ACR-Attachment-Name": encodeURIComponent(name),
        },
      });
      if (disposed || lastTauriEpoch !== expectedDaemonEpoch) {
        throw new DaemonClientError("CONFLICT", "Attachment request was superseded by a newer daemon session");
      }
      return file;
    },
    removePromptAttachment: async (attachmentId) => {
      const expectedDaemonEpoch = await epoch();
      await invokeFenced("remove_prompt_attachment", { expectedDaemonEpoch, attachmentId }, expectedDaemonEpoch);
    },
    readPromptAttachment: async (attachmentId) => {
      const expectedDaemonEpoch = await epoch();
      const raw = await invokeFenced("read_prompt_attachment", { expectedDaemonEpoch, attachmentId }, expectedDaemonEpoch);
      const { mime, bytes } = splitMimePayload(new Uint8Array(raw));
      if (!isAttachmentMime(mime)) {
        throw new DaemonClientError("SERVICE_UNAVAILABLE", "Malformed binary attachment response");
      }
      return { mime, bytes };
    },
    openPromptAttachment: async (attachmentId) => {
      const expectedDaemonEpoch = await epoch();
      await invokeFenced("open_prompt_attachment", { expectedDaemonEpoch, attachmentId }, expectedDaemonEpoch);
    },
    searchHistory: async (query) => {
      const expectedDaemonEpoch = await epoch();
      return readHistory("search_history", { expectedDaemonEpoch, query });
    },
    chatHistoryAround: async (query) => {
      const expectedDaemonEpoch = await epoch();
      const result = await readHistory("chat_history_around", { expectedDaemonEpoch, query });
      return { entries: result.entries.map(chatEntryForUi) };
    },
    queryUsage: (query) => readHistory("query_usage", { query }),
    listTurns: (query) => readHistory("list_turns", { query }),
    turnStats: (query) => readHistory("turn_stats", { query }),
    listApprovalHistory: async (query) => {
      const page = await readHistory("list_approval_history", { query });
      return {
        ...page,
        items: page.items.map((row) =>
          row.decidedBy && row.decidedBy.kind === "cli_reviewer"
            ? { ...row, decidedBy: null, reviewedByCli: true as const }
            : { ...row, decidedBy: row.decidedBy },
        ),
      };
    },
    listProjectActions: (projectId) => readHistory("list_project_actions", { projectId }),
    saveProjectAction: async (action) => {
      const expectedDaemonEpoch = await epoch();
      return invokeFenced("save_project_action", { action, expectedDaemonEpoch }, expectedDaemonEpoch);
    },
    deleteProjectAction: async (id) => {
      const expectedDaemonEpoch = await epoch();
      await invokeFenced("delete_project_action", { id, expectedDaemonEpoch }, expectedDaemonEpoch);
    },
    reorderProjectActions: async (projectId, ids) => {
      const expectedDaemonEpoch = await epoch();
      await invokeFenced("reorder_project_actions", { projectId, ids, expectedDaemonEpoch }, expectedDaemonEpoch);
    },
    runProjectAction: async (run) => {
      const expectedDaemonEpoch = await epoch();
      return invokeFenced("run_project_action", { run, expectedDaemonEpoch }, expectedDaemonEpoch);
    },
    stopProjectActionRun: async (runId) => {
      const expectedDaemonEpoch = await epoch();
      await invokeFenced("stop_project_action_run", { runId, expectedDaemonEpoch }, expectedDaemonEpoch);
    },
    listProjectActionRuns: (query) => readHistory("list_project_action_runs", { query }),
    listRetiredSeats: (projectId) => readHistory("list_retired_seats", { projectId }),
    restoreSeat: async (request) => {
      const expectedDaemonEpoch = await epoch();
      return invokeFenced("restore_seat", { request, expectedDaemonEpoch }, expectedDaemonEpoch);
    },
    listCausalChains: (query) => readHistory("list_causal_chains", { query }),
    stopCausalChain: (rootId) => readHistory("stop_causal_chain", { rootId }),
    stopAllCausalChains: (projectId) => readHistory("stop_all_causal_chains", { projectId }),
    listActivityPage: (query) => readHistory("list_activity_page", { query }),
    listQuotaHistory: (query) => readHistory("list_quota_history", { query }),
    readProviderUsage: (query) => readHistory("read_provider_usage", { query }),
    readTurnTranscript: (query) => readHistory("read_turn_transcript", { query }),
    getSeatBriefing: (seatId) => readHistory("get_seat_briefing", { seatId }),
    getDiagnostics: () => readHistory("get_diagnostics", NO_ARGS),
    listActivity: (options?: ListActivityOptions): Promise<ActivityWireEntry[]> =>
      tauriInvoke("list_activity", {
        ...(options?.limit !== undefined ? { limit: options.limit } : {}),
        ...(options?.projectId !== undefined ? { projectId: options.projectId } : {}),
      }),
    applyBuildEdit: (edit) => tauriInvoke("apply_build_edit", { edit }),
    importCampusLayout: (layout, maxCoins) => tauriInvoke("import_campus_layout", { layout, maxCoins }),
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
      if (lastTauriEpoch !== expectedDaemonEpoch || disposed) {
        throw new DaemonClientError("CONFLICT", "Project creation was superseded by a newer daemon session");
      }
      foundingRequests.delete(key);
      return pod;
    },
    abandonProjectPod: async (projectId) => {
      const expectedDaemonEpoch = lastTauriEpoch ?? (await refresher.fetchNow()).daemonEpoch;
      await tauriInvoke("abandon_project_pod", { projectId, expectedDaemonEpoch });
    },
    completeHostPath: (prefix, mode) => tauriInvoke("complete_host_path", { prefix, mode }),
    relocateSeat: async (request) => {
      const expectedDaemonEpoch = await epoch();
      return invokeFenced("relocate_seat", { request: { ...request, expectedDaemonEpoch } }, expectedDaemonEpoch);
    },
    showDesktopNotification: (request) => invokeFenced("show_desktop_notification", request),
    setInterfaceScale: async (percent) => {
      if (!Number.isInteger(percent) || percent < 80 || percent > 150) {
        throw new DaemonClientError("INVALID_INPUT", "Interface scale must be a whole number from 80 to 150");
      }
      await invokeFenced("set_interface_scale", { percent });
    },
    checkForUpdates: () => tauriInvoke("check_for_updates", NO_ARGS),
    downloadUpdate: () => tauriInvoke("download_update", NO_ARGS),
    installUpdate: () => tauriInvoke("install_update", NO_ARGS),
    getWindowFullscreen: () => invokeFenced("get_window_fullscreen", NO_ARGS),
    setWindowFullscreen: (fullscreen) => invokeFenced("set_window_fullscreen", { fullscreen }),
    getSettings: () => invokeFenced("get_settings", NO_ARGS),
    updateSettings: async (settings) => {
      if (!isWakeDebounceSeconds(settings.wakeDebounceSeconds)) {
        throw new DaemonClientError("INVALID_INPUT", "wakeDebounceSeconds must be from 0 to 120");
      }
      return tauriInvoke("update_settings", { settings });
    },
    listSettingSpecs: () => invokeFenced("list_setting_specs", NO_ARGS),
    patchSettings: (request) => tauriInvoke("patch_settings", { request }),
    listCliEnv: (harness) => invokeFenced("list_cli_env", { harness }),
    setCliEnv: (harness, name, value) => tauriInvoke("set_cli_env", { harness, name, value }),
    removeCliEnv: (harness, name) => tauriInvoke("remove_cli_env", { harness, name }),
    listQuotaResets: (refresh) => invokeFenced("list_quota_resets", { refresh }),
    consumeQuotaReset: (request) => tauriInvoke("use_quota_reset", { request }),
    readDevLog: (query) => invokeFenced("read_dev_log", { query }),
    clearDevLog: () => tauriInvoke("clear_dev_log", NO_ARGS),
    reportClientLog: (entries) => tauriInvoke("report_client_log", { entries }),
    listWakePrompts: (locale) => invokeFenced("list_wake_prompts", { locale: locale ?? null }),
    listDevices: () => invokeFenced("list_devices", NO_ARGS),
    revokeDevice: async (deviceId) => {
      const expectedDaemonEpoch = await epoch();
      await invokeFenced("revoke_device", { deviceId, expectedDaemonEpoch }, expectedDaemonEpoch);
    },
    setCompanionPassphrase: (passphrase) => tauriInvoke("set_companion_passphrase", { passphrase }),
    createPairingChallenge: (payload) => tauriInvoke("create_pairing_challenge", payload),
    cancelPairingChallenge: (challengeId) => tauriInvoke("cancel_pairing_challenge", { challengeId }),
    getChatThreads: async () => {
      const expectedDaemonEpoch = lastTauriEpoch ?? (await refresher.fetchNow()).daemonEpoch;
      return chat.project(await readChatHistory(expectedDaemonEpoch));
    },
    getChatHistoryPage: async (query) => {
      const expectedDaemonEpoch = lastTauriEpoch ?? (await refresher.fetchNow()).daemonEpoch;
      return chat.projectWithCursors(await readChatHistory(expectedDaemonEpoch, query));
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
