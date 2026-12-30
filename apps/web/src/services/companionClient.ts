import { MAX_CLIENT_LOG_ENTRIES, MAX_INLINE_HTML_BYTES } from "@acr/shared-types";
import type { ActionRun, FileSource, HistoryPage, ProjectAction } from "@acr/shared-types";
import { detectExternalHtmlUrls, isActionRun, isActionRunPage, isProjectActionList, isApprovalModeOutcome, isCompanionProjectApprovalModeOutcome, isCausalChain, isCausalChainPage, isStoppedChains, isWakePromptTemplateList } from "./wireGuards";
/**
 * Remote Companion `DaemonClient`: every call goes through the typed `CompanionHttpContract` (path
 * parameters and body presence are enforced at compile time, every response is validated at run time);
 * live updates arrive over the read-only `/api/v1/ws` socket.
 *
 * Connection model (P1-15): the socket is "connected" only after an authenticated `hello`; backoff
 * resets only then. `hello.daemonEpoch` fences snapshot refreshes; a `401` anywhere moves the client to
 * `unauthorized` (distinct from `reconnecting` / `offline`) and stops reconnecting until `resume()`.
 */
import type {
  ApprovalMode,
  CampusSnapshot,
  CompanionHttpContract,
  CompanionUpdateProjectRequest,
  CompanionWsEvent,
  ProjectId,
  ProjectPod,
  RemoteApprovalPolicy,
  UpdateProjectRequest,
} from "@acr/shared-types";

import { APP_INFO } from "../app/appInfo";
import { remoteApprovalModeBlock } from "./approvalModePolicy";
import {
  companionRequest,
  isTriggeringUnauthorizedError,
  onCompanionCredentialChange,
  onCompanionUnauthorized,
  pinnedCompanionOrigin,
  safeJson,
} from "./companionBridge";
import {
  adaptCompanionSnapshot,
  mergeCompanionProject,
  toCompanionPod,
} from "./companionSnapshot";
import { createChatProjection, chatEntryForUi } from "./chatHistory";
import { createKeyedCoalescer, dispatchDaemonEvent, fencedEventEpoch } from "./daemonEvents";
import { clickDownloadLink } from "./downloadLink";
import { ClientEventEmitter } from "./emitter";
import { DaemonClientError, toDaemonClientError, unsupported } from "./errors";
import { deliverBrowserNotification, getBrowserNotificationAvailability } from "./noticeEvents";
import { hasDesktopProjectChanges, assertValidProjectName, assertValidProjectPatch } from "./projectPatch";
import { newClientRequestId, randomId } from "./requestId";
import { nextResourceGen } from "./resourceGen";
import { createSnapshotRefresher } from "./snapshotRefresher";
import { getSnapshotFetchStartedSeq, tagSnapshotFetchStartedSeq } from "./snapshotOrder";
import type { ApprovalDeliveryOutcome, ConnectionState, DaemonClient, ListActivityOptions, TransportCapabilities } from "./types";
import type { Guard } from "./wireGuards";
import {
  isActivityEntryList,
  isActivityPage,
  isAppDiagnostics,
  isApprovalHistoryPage,
  isArtifactMentionList,
  isBuildUndoEntry,
  isArtifactVersionList,
  isBtwCancelResult,
  isBtwChat,
  isBtwSummaryList,
  isCliEnvList,
  isDevLogPage,
  isQuotaResetsList,
  isSettingSpecList,
  isUseQuotaResetResult,
  isBtwStartResult,
  isCompletionCandidateList,
  isCustomPersona,
  isCustomPersonaList,
  isDeleteCustomPersonaResponse,
  isDiffFileContents,
  isFileDiff,
  isGitActionResult,
  isGitBranchList,
  isGitCommitDetail,
  isGitCommitHistory,
  isHarnessSignInResult,
  isHostPathCompletion,
  isInlineHtmlPreviewHandle,
  isOptBuildUndoEntry,
  isOptHarnessSignInCommand,
  isOptSeatRuntimeSnapshot,
  isPlainString,
  isPromptPredictionCapabilityList,
  isPromptPredictionReply,
  isProjectAction,
  isProjectFiles,
  isProjectPod,
  isProjectTrustInspection,
  isProjectWorktreeList,
  isPromptAttachment,
  isProviderUsage,
  isPruneWorktreesResult,
  isAttachmentMime,
  isAdmissionAck,
  isQueuedPromptList, isUpdateQueuedPromptResult, isCancelQueuedPromptResult, isSteerQueuedPromptResult,
  isApprovalFullPayloadView,
  isChatHistory,
  isChatHistoryAround,
  isCommandCatalog,
  isCommandInvokeResponse,
  isCompanionProjectSummary,
  isCompanionSnapshot,
  isCompanionHarnessHealthList,
  isFullHarnessHealthList,
  isCompanionWsFrame,
  isDeviceGrantList,
  isFourLedgers,
  isCoinState,
  isCollectMintResult,
  isDownloadInfo,
  isFileBytes,
  isTreatRecord,
  isTreatRecordList,
  isGuildSettings,
  isInterruptResponse,
  isSetQuotaResumeResponse,
  isQuotaHistoryPage,
  isRemoveWorktreeOutcome,
  isRepositoryInspection,
  isRewindPointList,
  isRewindResult,
  isNoContent,
  isSearchPage,
  isSeatBriefing,
  isSeatInstance,
  isSeatInstanceList,
  isSeatPersonaRecord,
  isSeatPreset,
  isSeatPresetList,
  isSendWhiteboardTasksResult,
  isSetupState,
  isTurnChangeSetList,
  isTurnPage,
  isTurnStats,
  isTurnTranscript,
  isUsagePage,
  isWhiteboardArtifact,
  isWhiteboardPostResult,
  isWhiteboardPostsPage,
  isWhiteboardSnapshot,
  isWhiteboardTask,
  isWorkingTreeChanges,
  isWorkspaceFileView,
  isWorkspacePathList,
} from "./wireGuards";

// ── Compile-time route typing ───────────────────────────────────────────────

type Route = keyof CompanionHttpContract;
type PathOf<R extends Route> = R extends `${string} ${infer P}` ? P : never;
type ParamNames<P extends string> = P extends `${string}:${infer Name}/${infer Rest}`
  ? Name | ParamNames<`/${Rest}`>
  : P extends `${string}:${infer Name}`
    ? Name
    : never;
type RouteParams<R extends Route> = [ParamNames<PathOf<R>>] extends [never]
  ? { params?: undefined }
  : { params: Readonly<Record<ParamNames<PathOf<R>>, string>> };
type RouteBody<R extends Route> = CompanionHttpContract[R] extends { request: infer Q } ? { body: Q } : { body?: undefined };
/** Wire shape of a response: `void` routes carry no JSON body. */
type Wire<T> = [T] extends [void] ? undefined : T;
type RouteResponse<R extends Route> = Wire<CompanionHttpContract[R]["response"]>;
type CallArgs<R extends Route> = RouteParams<R> & RouteBody<R> & {
  params?: Readonly<Record<string, string>>;
  body?: unknown;
  query?: URLSearchParams;
};

function historySearch(values: Record<string, string | number | boolean | readonly string[] | undefined>): URLSearchParams {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) search.set(key, typeof value === "object" ? value.join(",") : String(value));
  }
  return search;
}

function resolvePath(template: string, params: Readonly<Record<string, string>> | undefined): string {
  return template.replace(/:(\w+)/g, (_match, name: string) => {
    const value = params?.[name];
    if (value === undefined || value === "") throw new DaemonClientError("INVALID_INPUT", `Missing path parameter :${name}`);
    return encodeURIComponent(value);
  });
}

const WS_BACKOFF_MS = [1000, 2000, 4000, 8000, 15000] as const;
/** A socket that held this long and then dropped (a proxy's idle limit, a network change) is tried again at once. */
const WS_STEADY_MS = 10_000;
const WS_STEADY_RETRY_MS = 250;
const WS_SESSION_CHECK_MS = 15_000;
const TRANSPORT = "the Remote Companion";

function downloadPath(source: FileSource): string {
  return `/api/v1/downloads?${new URLSearchParams({ source: JSON.stringify(source) }).toString()}`;
}

const UTF8_ENCODER = new TextEncoder();

const CAPABILITIES: Readonly<TransportCapabilities> = Object.freeze({
  // Scoped, CSRF-protected `POST /api/v1/seats/:seatId/interrupt` (FE-P0-07).
  interruptTurn: true,
  agentChains: true,
  projectActions: true,
  projectApprovalMode: false,
  projectActionEdits: false,
  seatRestore: false,
  seatLifecycle: false,
  seatModel: false,
  promptQueue: true,
  fileMentions: false,
  seatRewind: false,
  diffReview: false,
  podCreation: false,
  chatHistory: true,
  historySearch: true,
  promptAttachments: true,
  promptDropPaths: false,
  directoryCompletion: false,
  seatRelocation: false,
  whiteboardTaskTransition: true,
  companionAdmin: false,
  deviceRevocation: false,
  liveEvents: true,
  commandCompletion: false,
  buildEdit: false,
  // Scoped, CSRF-protected `POST /api/v1/projects/:projectId` (identity and collaboration).
  podSettings: true,
  projectEdit: true,
  // The host repository folder is desktop authority only (P1-13).
  projectRepoPathEdit: false,
  workspaceTrust: false,  acceptProjectSettingsChange: false,
  harnessHealth: true,
  setupState: false,
  repositoryInspection: false,
  projectWorktrees: false,
  seatPersona: false,
  folderPicker: false,
  artifactPreview: false,
  workspaceFileRead: false,
  workspacePathActions: false,
  inlineHtmlProtocol: false,
  usageQuery: true,
  turnHistory: false,
  approvalHistory: false,
  quotaHistory: false,
  providerUsage: false,
  desktopNotifications: false,
  interfaceScale: false,
  appUpdates: false,
  windowFullscreen: false,
  keepAwake: false,
  turnTranscript: false,
  seatBriefing: false,
  diagnostics: false,
  approvalModeOutcome: true,
  desktopAuthority: false,
  settingsEdit: false,
  harnessSignIn: false,
  harnessExecutablePath: false,
  btwQuestion: false,
  devLog: false,
  quotaResets: false,
  artifactPinning: false,
  runtimeDetail: "summary",
});

/**
 * Explicit allowlist for the remote body: it can never carry `projectId` (bound by the path) or the
 * host `repoPath` (P1-13), even if `UpdateProjectRequest` grows new host-side fields later.
 */
function companionUpdateBody(
  request: UpdateProjectRequest,
  expectedDaemonEpoch: number | null = request.expectedDaemonEpoch ?? null,
): CompanionUpdateProjectRequest {
  return {
    ...(request.name !== undefined ? { name: request.name } : {}),
    ...(request.accentColor !== undefined ? { accentColor: request.accentColor } : {}),
    ...(request.shapeGlyph !== undefined ? { shapeGlyph: request.shapeGlyph } : {}),
    ...(request.collaborationMode !== undefined ? { collaborationMode: request.collaborationMode } : {}),
    ...(request.agentWakes !== undefined ? { agentWakes: request.agentWakes } : {}),
    ...(request.agentTurnsPerMinute !== undefined ? { agentTurnsPerMinute: request.agentTurnsPerMinute } : {}),
    ...(request.useWorktrees !== undefined ? { useWorktrees: request.useWorktrees } : {}),
    ...(request.defaultAutonomyMode !== undefined ? { defaultAutonomyMode: request.defaultAutonomyMode } : {}),
    ...(request.wakeDebounceSeconds !== undefined ? { wakeDebounceSeconds: request.wakeDebounceSeconds } : {}),
    ...(request.maxConcurrentTurns !== undefined ? { maxConcurrentTurns: request.maxConcurrentTurns } : {}),
    ...(request.coordinatorSeatId !== undefined ? { coordinatorSeatId: request.coordinatorSeatId } : {}),
    ...(expectedDaemonEpoch !== null ? { expectedDaemonEpoch } : {}),
  };
}

function remoteDesktopAction(): Promise<never> {
  return Promise.reject(new DaemonClientError("UNAVAILABLE_ON_REMOTE", "This action requires the desktop app"));
}

function wsUrl(origin: string): string {
  return `${origin.replace(/^http/, "ws")}/api/v1/ws`;
}

export function createCompanionClient(): DaemonClient {
  const origin = pinnedCompanionOrigin();
  if (!origin) throw new DaemonClientError("FORBIDDEN", "Open Remote Companion using its LAN or HTTPS address");
  const emitter = new ClientEventEmitter();
  const chat = createChatProjection();
  let socket: WebSocket | null = null;
  /** Monotonic socket generation: callbacks from retired sockets are strictly ignored (P1 #1). */
  let socketGen = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  let lastWebAssetHash: string | null = null;
  let attempt = 0;
  let disposed = false;
  let unauthorized = false;
  let shouldMaintainSocket = false;
  let lastState: ConnectionState | null = null;
  let lastSnapshot: CampusSnapshot | null = null;
  /** Daemon epoch confirmed by `lastSnapshot` in the current scope (cleared on reset until a snapshot confirms it). */
  let lastSnapshotEpoch: number | null = null;
  /** Highest daemon epoch accepted in the current authenticated session (never lowered by a late `hello`, P1 #1). */
  let acceptedEpochFloor: number | null = null;
  /** Monotonic scope generation bumped on 401/unauthorized, reconnect, dispose, and epoch rollover (P1 #1). */
  let scopeGen = 0;
  /** Moves with every scope change except a dropped socket, which leaves stored files as they are. */
  let contentScope = 0;
  /** The next socket is already planned, or waits for the check that decides it. */
  let retryPlanned = false;
  let policy: RemoteApprovalPolicy | null = null;
  let quotaHistoryAvailable = false;
  let seatModelAvailable = false;
  let projectApprovalModeAvailable = false;
  let desktopAccessAvailable = false;
  let keepAwakeAvailable = false;
  const browserFullscreenSupported = (): boolean =>
    typeof document !== "undefined" && typeof document.documentElement?.requestFullscreen === "function";
  const browserNotificationsSupported = (): boolean =>
    getBrowserNotificationAvailability() === "available";
  const capabilities = Object.freeze({
    ...CAPABILITIES,
    get quotaHistory() { return quotaHistoryAvailable; },
    get seatModel() { return seatModelAvailable; },
    get btwQuestion() { return seatModelAvailable; },
    get projectApprovalMode() { return projectApprovalModeAvailable; },
    get desktopAuthority() { return desktopAccessAvailable; },
    get directoryCompletion() { return desktopAccessAvailable; },
    get podCreation() { return desktopAccessAvailable; },
    get buildEdit() { return desktopAccessAvailable; },
    get projectRepoPathEdit() { return desktopAccessAvailable; },
    get workspaceTrust() { return desktopAccessAvailable; },
    get acceptProjectSettingsChange() { return desktopAccessAvailable; },
    get repositoryInspection() { return desktopAccessAvailable; },
    get projectWorktrees() { return desktopAccessAvailable; },
    get seatLifecycle() { return desktopAccessAvailable; },
    get seatRestore() { return desktopAccessAvailable; },
    get seatRelocation() { return desktopAccessAvailable; },
    get seatPersona() { return desktopAccessAvailable; },
    get seatBriefing() { return desktopAccessAvailable; },
    get fileMentions() { return desktopAccessAvailable; },
    get workspaceFileRead() { return desktopAccessAvailable; },
    get commandCompletion() { return desktopAccessAvailable; },
    get seatRewind() { return desktopAccessAvailable; },
    get diffReview() { return desktopAccessAvailable; },
    get artifactPreview() { return desktopAccessAvailable; },
    get inlineHtmlProtocol() { return desktopAccessAvailable; },
    get projectActionEdits() { return desktopAccessAvailable; },
    get turnHistory() { return desktopAccessAvailable; },
    get turnTranscript() { return desktopAccessAvailable; },
    get approvalHistory() { return desktopAccessAvailable; },
    get providerUsage() { return desktopAccessAvailable; },
    get diagnostics() { return desktopAccessAvailable; },
    get setupState() { return desktopAccessAvailable; },
    get settingsEdit() { return desktopAccessAvailable; },
    get harnessSignIn() { return desktopAccessAvailable; },
    get harnessExecutablePath() { return desktopAccessAvailable; },
    get devLog() { return desktopAccessAvailable; },
    get quotaResets() { return desktopAccessAvailable; },
    get artifactPinning() { return desktopAccessAvailable; },
    get windowFullscreen() { return desktopAccessAvailable && browserFullscreenSupported(); },
    get desktopNotifications() { return browserNotificationsSupported(); },
    get keepAwake() { return desktopAccessAvailable && keepAwakeAvailable; },
    get runtimeDetail(): "full" | "summary" { return desktopAccessAvailable ? "full" : "summary"; },
  });
  let needsActivityReconcile = false;
  /** Per-(scopeGen, projectId) FIFO serialization chains so old-scope POSTs never block fresh-scope edits (P1 #1). */
  const projectQueues = new Map<string, Promise<void>>();
  /** Highest confirmed `policyRevision` seen per project within `lastSnapshotEpoch`. */
  const highestProjectRevision = new Map<ProjectId, number>();

  const resetEpochCache = (preserveCapabilities = false): void => {
    highestProjectRevision.clear();
    lastSnapshot = null;
    lastSnapshotEpoch = null;
    policy = null;
    if (!preserveCapabilities) {
      quotaHistoryAvailable = false;
      seatModelAvailable = false;
      projectApprovalModeAvailable = false;
      desktopAccessAvailable = false;
      keepAwakeAvailable = false;
    }
  };

  /** Invalidate refresher + caches and clear scoped store state immediately (P1 #1). */
  const invalidateScope = (
    nextEpoch: number | null = null,
    clearEpochFloor = false,
    credentialChanged = false,
    transientDisconnect = false,
  ): void => {
    scopeGen += 1;
    if (!transientDisconnect || credentialChanged) contentScope += 1;
    chat.resetLive();
    if (clearEpochFloor) {
      chat.clear();
      acceptedEpochFloor = nextEpoch;
    } else if (nextEpoch !== null) {
      acceptedEpochFloor = Math.max(acceptedEpochFloor ?? 0, nextEpoch);
    }
    refresher.invalidate(acceptedEpochFloor);
    resetEpochCache(transientDisconnect && !credentialChanged);
    emitter.emit(
      credentialChanged
        ? { kind: "scope_reset", credentialChanged: true }
        : transientDisconnect
          ? { kind: "scope_reset", transientDisconnect: true }
          : { kind: "scope_reset" },
    );
  };

  const setState = (state: ConnectionState): void => {
    if (state === lastState) return;
    lastState = state;
    emitter.emit({ kind: "connection", state });
  };

  async function call<R extends Route>(
    route: R,
    args: CallArgs<R>,
    validate: Guard<RouteResponse<R>>,
    expectedDaemonEpoch?: number,
  ): Promise<{ status: number; body: RouteResponse<R> }> {
    const method: "GET" | "POST" | "PUT" | "DELETE" = route.startsWith("GET ")
      ? "GET"
      : route.startsWith("PUT ")
        ? "PUT"
        : route.startsWith("DELETE ")
          ? "DELETE"
          : "POST";
    const template = route.slice(method.length + 1);
    const { params, body, query } = args;
    const basePath = resolvePath(template, params);
    const queryString = query?.toString() ?? "";
    const path = queryString ? `${basePath}?${queryString}` : basePath;
    return companionRequest({ method, path, route: template, body, validate, expectedDaemonEpoch });
  }

  const queueEpoch = (): number => {
    if (disposed || unauthorized || lastSnapshotEpoch === null) {
      throw new DaemonClientError("CONFLICT", "A current daemon snapshot is required");
    }
    return lastSnapshotEpoch;
  };

  const send = async <R extends Route>(route: R, args: CallArgs<R>, validate: Guard<RouteResponse<R>>): Promise<RouteResponse<R>> =>
    (await call(route, args, validate)).body;

  /** Coin replies that land after a credential or scope change never reach the store. */
  const sendInScope = async <R extends Route>(route: R, args: CallArgs<R>, validate: Guard<RouteResponse<R>>): Promise<RouteResponse<R>> => {
    const originScope = scopeGen;
    const body = await send(route, args, validate);
    if (disposed || originScope !== scopeGen) {
      throw new DaemonClientError("CONFLICT", "Coin reply arrived after the session or scope changed");
    }
    return body;
  };

  /** Pure fetch stamped with `originScope`: zero side effects before `refresher` accepts the response. */
  const fetchRawSnapshot = async () => {
    const originScope = scopeGen;
    try {
      const raw = await send("GET /api/v1/snapshot", {}, isCompanionSnapshot);
      return { daemonEpoch: raw.daemonEpoch, originScope, publishedScope: -1, raw };
    } catch (error) {
      if (originScope !== scopeGen || disposed) {
        if (isTriggeringUnauthorizedError(error)) throw error;
        throw new DaemonClientError("CONFLICT", "Snapshot request failed after session/scope was superseded");
      }
      throw error;
    }
  };

  const acceptAndPublishSnapshot = (accepted: {
    daemonEpoch: number;
    originScope: number;
    publishedScope: number;
    raw: Awaited<ReturnType<typeof fetchRawSnapshot>>["raw"];
  }): CampusSnapshot | null => {
    if (disposed || unauthorized || accepted.originScope !== scopeGen) return null;
    const { raw } = accepted;
    if (acceptedEpochFloor !== null && raw.daemonEpoch < acceptedEpochFloor) return null;

    const epochRollover =
      (acceptedEpochFloor !== null && raw.daemonEpoch > acceptedEpochFloor) ||
      (lastSnapshotEpoch !== null && raw.daemonEpoch > lastSnapshotEpoch);

    let reconnectAfterPublish = false;
    if (epochRollover) {
      // Advance client & store scope and retire the older-epoch socket BEFORE publishing the higher-epoch snapshot (P1 #1).
      const hadSocket = socket !== null || reconnectTimer !== null;
      scopeGen += 1;
      contentScope += 1;
      acceptedEpochFloor = raw.daemonEpoch;
      resetEpochCache();
      clearTimer();
      retireSocket();
      emitter.emit({ kind: "scope_reset" });
      if (disposed || unauthorized) return null;
      reconnectAfterPublish = shouldMaintainSocket || hadSocket;
    } else if (acceptedEpochFloor === null) {
      acceptedEpochFloor = raw.daemonEpoch;
    }

    lastSnapshotEpoch = raw.daemonEpoch;
    quotaHistoryAvailable = raw.quotaHistoryAvailable === true;
    seatModelAvailable = raw.seatModel === true;
    projectApprovalModeAvailable = raw.projectApprovalMode === true;
    desktopAccessAvailable = raw.desktopAccess === true;
    keepAwakeAvailable = raw.keepAwakeAvailable === true;
    const adapted = adaptCompanionSnapshot(raw);
    const prev = lastSnapshot;
    const incomingIds = new Set(adapted.projects.map((pod) => pod.id));
    for (const id of [...highestProjectRevision.keys()]) {
      if (!incomingIds.has(id)) highestProjectRevision.delete(id);
    }
    const mergedProjects = adapted.projects.map((incoming) => {
      const seen = highestProjectRevision.get(incoming.id) ?? -1;
      const existing = prev?.projects.find((pod) => pod.id === incoming.id);
      if (existing && incoming.policyRevision < seen) return existing;
      if (incoming.policyRevision > seen) highestProjectRevision.set(incoming.id, incoming.policyRevision);
      return incoming;
    });
    const fenced: CampusSnapshot = { ...adapted, projects: mergedProjects };
    const fetchSeq = getSnapshotFetchStartedSeq(accepted);
    if (fetchSeq !== undefined) {
      tagSnapshotFetchStartedSeq(fenced, fetchSeq);
      if (Array.isArray(fenced.customPersonas)) {
        tagSnapshotFetchStartedSeq(fenced.customPersonas, fetchSeq);
      }
    }
    lastSnapshot = fenced;
    policy = raw.remoteApprovalPolicy ?? null;
    accepted.publishedScope = scopeGen;
    const reconcileActivity = needsActivityReconcile;
    needsActivityReconcile = false;
    emitter.emit({
      kind: "snapshot",
      snapshot: fenced,
      remotePolicy: {
        remoteApprovalPolicy: policy,
        requireStepUpForHighRisk: raw.requireStepUpForHighRisk ?? null,
      },
      ...(reconcileActivity ? { reconcileActivity: true } : {}),
    });
    if (reconnectAfterPublish && !disposed && !unauthorized) {
      attempt = 0;
      setState("reconnecting");
      connect();
    }
    return fenced;
  };

  const refresher = createSnapshotRefresher({
    fetch: fetchRawSnapshot,
    publish: (accepted) => {
      acceptAndPublishSnapshot(accepted);
    },
    onError: (error) => {
      const code = toDaemonClientError(error).code;
      if (code !== "UNAUTHORIZED" && code !== "CONFLICT") setState("reconnecting");
    },
    shouldPreserveInvalidatedError: isTriggeringUnauthorizedError,
  });

  const refreshWhiteboard = createKeyedCoalescer((projectId) => {
    const originScope = scopeGen;
    // Stamp dispatch generation and let the shared store apply fence order successful responses (R10 P2 #1).
    const dispatchGen = nextResourceGen();
    send("GET /api/v1/projects/:projectId/whiteboard", { params: { projectId } }, isWhiteboardSnapshot)
      .then((snapshot) => {
        if (!disposed && !unauthorized && scopeGen === originScope) {
          emitter.emit({ kind: "whiteboard", snapshot, dispatchGen });
        }
      })
      .catch(() => undefined);
  });
  const refreshLedgers = createKeyedCoalescer(() => {
    const originScope = scopeGen;
    const dispatchGen = nextResourceGen();
    send("GET /api/v1/ledgers", {}, isFourLedgers)
      .then((ledgers) => {
        if (!disposed && !unauthorized && scopeGen === originScope) {
          emitter.emit({ kind: "ledgers", ledgers, dispatchGen });
        }
      })
      .catch(() => undefined);
  });
  const refreshSettings = createKeyedCoalescer(() => {
    const originScope = scopeGen;
    send("GET /api/v1/settings", {}, isGuildSettings)
      .then((settings) => {
        if (!disposed && !unauthorized && scopeGen === originScope) {
          emitter.emit({ kind: "settings", settings });
        }
      })
      .catch(() => undefined);
  });
  const refreshSetupState = createKeyedCoalescer(() => {
    if (!desktopAccessAvailable) return;
    const originScope = scopeGen;
    send("GET /api/v1/setup-state", {}, isSetupState)
      .then((setupState) => {
        if (!disposed && !unauthorized && scopeGen === originScope) {
          emitter.emit({ kind: "setup_state", setupState });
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
  };

  const WS_HEARTBEAT_TIMEOUT_MS = 70_000;

  const clearTimer = (): void => {
    if (reconnectTimer !== null) clearTimeout(reconnectTimer);
    reconnectTimer = null;
    retryPlanned = false;
  };

  const clearHeartbeatTimer = (): void => {
    if (heartbeatTimer !== null) clearTimeout(heartbeatTimer);
    heartbeatTimer = null;
  };

  const armHeartbeatWatchdog = (ws: WebSocket, mySocketGen: number): void => {
    clearHeartbeatTimer();
    heartbeatTimer = setTimeout(() => {
      if (socket !== ws || mySocketGen !== socketGen || disposed || unauthorized) return;
      console.warn("[companion] WebSocket heartbeat timed out; reconnecting");
      retireSocket();
      retryPlanned = true;
      invalidateScope(null, false, false, true);
      needsActivityReconcile = true;
      scheduleReconnect();
    }, WS_HEARTBEAT_TIMEOUT_MS);
  };

  const retireSocket = (): void => {
    socketGen += 1;
    clearHeartbeatTimer();
    const current = socket;
    socket = null;
    if (current) {
      current.onmessage = null;
      current.onclose = null;
      current.onerror = null;
      current.onopen = null;
      current.close();
    }
  };

  const goUnauthorized = (): void => {
    if (disposed) return;
    unauthorized = true;
    clearTimer();
    retireSocket();
    invalidateScope(null, true);
    setState("unauthorized");
  };
  const stopUnauthorizedWatch = onCompanionUnauthorized(goUnauthorized);
  const stopCredentialWatch = onCompanionCredentialChange(() => {
    if (disposed) return;
    clearTimer();
    retireSocket();
    invalidateScope(null, true, true);
  });

  const handleFrame = (frame: CompanionWsEvent, stable: () => void): void => {
    switch (frame.kind) {
      case "hello": {
        // Reject a `hello` below the highest accepted epoch floor so a late socket cannot rewind state (P1 #1).
        const floor = acceptedEpochFloor;
        if (floor !== null && frame.daemonEpoch < floor) {
          retireSocket();
          if (!disposed && !unauthorized) scheduleReconnect();
          return;
        }
        const epochStatus = refresher.noteEpoch(frame.daemonEpoch);
        if (epochStatus === "older") {
          retireSocket();
          if (!disposed && !unauthorized) scheduleReconnect();
          return;
        }
        stable();
        if (frame.webAssetHash) {
          if (lastWebAssetHash !== null && lastWebAssetHash !== frame.webAssetHash) {
            console.info("[companion] host web assets updated; reload when convenient", {
              previous: lastWebAssetHash,
              current: frame.webAssetHash,
            });
          }
          lastWebAssetHash = frame.webAssetHash;
        }
        if (epochStatus === "newer" || (floor !== null && frame.daemonEpoch > floor)) {
          invalidateScope(frame.daemonEpoch);
        } else if (floor === null) {
          acceptedEpochFloor = frame.daemonEpoch;
        }
        needsActivityReconcile = true;
        refresher.refresh();
        refreshChat("history");
        return;
      }
      case "snapshot_refresh":
        refresher.refresh();
        refreshChat("history");
        // Live events were skipped, so views that keep their own data (the coin state) reread it too.
        emitter.emit({ kind: "desktop_resynced" });
        return;
      case "daemon_event":
        if (
          !desktopAccessAvailable &&
          (frame.event.kind === "harness_health_updated" ||
            frame.event.kind === "harness_sign_in_updated" ||
            frame.event.kind === "harness_launch_rejected")
        ) return;
        {
          const fence = fencedEventEpoch(frame.event);
          if (fence !== null && fence !== acceptedEpochFloor) return;
        }
        dispatchDaemonEvent(frame.event, emitter, sinks);
        return;
      case "heartbeat":
        return;
    }
  };

  const scheduleReconnect = (afterSteadySocket = false): void => {
    if (disposed || unauthorized) return;
    setState(attempt >= WS_BACKOFF_MS.length ? "offline" : "reconnecting");
    const delay = afterSteadySocket ? WS_STEADY_RETRY_MS : (WS_BACKOFF_MS[Math.min(attempt, WS_BACKOFF_MS.length - 1)] ?? 15000);
    attempt += 1;
    clearTimer();
    retryPlanned = true;
    reconnectTimer = setTimeout(connect, delay);
  };

  const enqueueProjectUpdate = <T>(originScope: number, projectId: ProjectId, task: () => Promise<T>): Promise<T> => {
    const queueKey = `${originScope}:${projectId}`;
    const prior = projectQueues.get(queueKey) ?? Promise.resolve();
    const run = prior.then(task, task);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    projectQueues.set(queueKey, settled);
    void settled.finally(() => {
      if (projectQueues.get(queueKey) === settled) projectQueues.delete(queueKey);
    });
    return run;
  };

  const updateProject = (request: UpdateProjectRequest): Promise<ProjectPod> => {
    if (!desktopAccessAvailable && hasDesktopProjectChanges(request)) {
      return Promise.reject(
        new DaemonClientError("UNAVAILABLE_ON_REMOTE", "These project settings require the desktop app"),
      );
    }
    try {
      assertValidProjectPatch(request);
    } catch (error) {
      return Promise.reject(error);
    }
    // Require a locally confirmed current-scope daemon epoch at ENQUEUE time and validate the supplied epoch (P1 #4).
    const confirmedEpoch = lastSnapshotEpoch;
    if (disposed || unauthorized || confirmedEpoch === null) {
      return Promise.reject(
        new DaemonClientError("CONFLICT", "Cannot update project until an active Companion daemon epoch is confirmed"),
      );
    }
    if (request.expectedDaemonEpoch !== undefined && request.expectedDaemonEpoch !== confirmedEpoch) {
      return Promise.reject(
        new DaemonClientError(
          "CONFLICT",
          `Stale daemon epoch ${request.expectedDaemonEpoch} (confirmed ${confirmedEpoch})`,
        ),
      );
    }
    const originScope = scopeGen;
    const originEpoch = confirmedEpoch;
    const isOriginValid = (): boolean =>
      !disposed &&
      !unauthorized &&
      scopeGen === originScope &&
      lastSnapshotEpoch === originEpoch;

    return enqueueProjectUpdate(originScope, request.projectId, async () => {
      if (!isOriginValid()) {
        throw new DaemonClientError("CONFLICT", "Daemon epoch or session changed before project update could be sent");
      }
      if (desktopAccessAvailable) {
        const updated = await send(
          "POST /api/v1/projects/:projectId/desktop",
          { params: { projectId: request.projectId }, body: { ...request, expectedDaemonEpoch: originEpoch } },
          isProjectPod,
        );
        if (!isOriginValid()) {
          throw new DaemonClientError("CONFLICT", "Daemon epoch or session changed while project update was in flight");
        }
        const prevRev = highestProjectRevision.get(updated.id) ?? -1;
        if (updated.policyRevision >= prevRev) {
          highestProjectRevision.set(updated.id, updated.policyRevision);
          if (lastSnapshot) {
            lastSnapshot = {
              ...lastSnapshot,
              projects: lastSnapshot.projects.map((pod) => (pod.id === updated.id ? updated : pod)),
            };
          }
        }
        refresher.refresh();
        return updated;
      }
      const body = companionUpdateBody(request, originEpoch);
      let summary: RouteResponse<"POST /api/v1/projects/:projectId">;
      try {
        summary = await send(
          "POST /api/v1/projects/:projectId",
          { params: { projectId: request.projectId }, body },
          isCompanionProjectSummary,
        );
      } catch (error) {
        if (!isOriginValid()) {
          throw new DaemonClientError("CONFLICT", "Daemon epoch or session changed while project update was in flight");
        }
        throw error;
      }
      if (!isOriginValid()) {
        throw new DaemonClientError("CONFLICT", "Daemon epoch or session changed while project update was in flight");
      }
      if (summary.id !== request.projectId) {
        throw new DaemonClientError("SERVICE_UNAVAILABLE", "The Companion answered for a different project");
      }
      const cached = lastSnapshot?.projects.find((pod) => pod.id === summary.id);
      const prevRev = highestProjectRevision.get(summary.id) ?? -1;
      const merged = cached
        ? mergeCompanionProject(cached, summary)
        : toCompanionPod(summary, lastSnapshot?.generatedAt ?? new Date().toISOString());
      if (summary.policyRevision >= prevRev) {
        highestProjectRevision.set(summary.id, summary.policyRevision);
        if (lastSnapshot) {
          lastSnapshot = {
            ...lastSnapshot,
            projects: lastSnapshot.projects.map((pod) => (pod.id === merged.id ? merged : pod)),
          };
        }
      }
      refresher.refresh();
      return summary.policyRevision < prevRev && cached ? cached : merged;
    });
  };

  function connect(): void {
    if (disposed || unauthorized || socket) return;
    retryPlanned = false;
    const mySocketGen = ++socketGen;
    let ws: WebSocket;
    try {
      ws = new WebSocket(wsUrl(origin ?? ""));
    } catch {
      scheduleReconnect();
      return;
    }
    socket = ws;
    let greeted = false;
    let greetedAt = 0;
    armHeartbeatWatchdog(ws, mySocketGen);
    ws.onmessage = (message: MessageEvent<unknown>) => {
      if (socket !== ws || mySocketGen !== socketGen || disposed || unauthorized) return;
      armHeartbeatWatchdog(ws, mySocketGen);
      const rawFrame = typeof message.data === "string" ? safeJson(message.data) : undefined;
      if (!isCompanionWsFrame(rawFrame)) {
        console.warn("[companion] dropped a malformed WebSocket frame");
        return;
      }
      if (!greeted && rawFrame.kind !== "hello") return;
      handleFrame(rawFrame, () => {
        if (socket !== ws || mySocketGen !== socketGen || disposed || unauthorized) return;
        greeted = true;
        greetedAt = Date.now();
        attempt = 0;
        setState("connected");
      });
    };
    ws.onclose = () => {
      if (socket !== ws || mySocketGen !== socketGen) return;
      clearHeartbeatTimer();
      socket = null;
      if (disposed || unauthorized) return;
      retryPlanned = true;
      // Clear cached scoped policy until the reconnected session confirms a fresh snapshot, while preserving Activity baseline across same-epoch reconnects (P1-1).
      invalidateScope(null, false, false, true);
      needsActivityReconcile = true;
      if (!greeted) {
        // A handshake that never said hello may be an expired session: let an authenticated GET decide, but
        // not for longer than this when the network swallows it.
        reconnectTimer = setTimeout(scheduleReconnect, WS_SESSION_CHECK_MS);
        refresher
          .fetchNow()
          .then(() => {
            if (!disposed && !unauthorized && mySocketGen === socketGen) scheduleReconnect();
          })
          .catch((error: unknown) => {
            if (!disposed && !unauthorized && mySocketGen === socketGen && toDaemonClientError(error).code !== "UNAUTHORIZED") {
              scheduleReconnect();
            }
          });
        return;
      }
      scheduleReconnect(Date.now() - greetedAt >= WS_STEADY_MS);
    };
  }

  const readChatHistory = async (
    expectedDaemonEpoch: number,
    options?: { threadKey?: string; beforeSeq?: number; limit?: number },
  ) => {
    const generation = scopeGen;
    const query = new URLSearchParams({ expectedDaemonEpoch: String(expectedDaemonEpoch) });
    if (options?.threadKey !== undefined) query.set("threadKey", options.threadKey);
    if (options?.beforeSeq !== undefined) query.set("beforeSeq", String(options.beforeSeq));
    if (options?.limit !== undefined) query.set("limit", String(options.limit));
    const page = await send("GET /api/v1/chat/history", { query }, isChatHistory);
    if (disposed || unauthorized || generation !== scopeGen || expectedDaemonEpoch !== page.daemonEpoch) {
      throw new DaemonClientError("CONFLICT", "Chat history was superseded by a newer session or epoch");
    }
    return page;
  };

  const refreshChat = createKeyedCoalescer(() => {
    if (acceptedEpochFloor === null) return;
    chat.resetLive();
    emitter.emit({ kind: "chat_resync_needed", daemonEpoch: acceptedEpochFloor });
  });

  const fetchGuardedSnapshot = async (): Promise<CampusSnapshot> => {
    const accepted = await refresher.fetchNow();
    if (
      disposed ||
      unauthorized ||
      accepted.publishedScope !== scopeGen ||
      !lastSnapshot ||
      lastSnapshotEpoch !== accepted.daemonEpoch
    ) {
      throw new DaemonClientError("CONFLICT", "Companion snapshot was superseded by a newer session or epoch");
    }
    return lastSnapshot;
  };

  const attachmentCall = async <T>(
    method: "GET" | "POST", path: string, validate: Guard<T>,
    attachment?: { name: string; bytes: Uint8Array }, attachmentResponse = false,
  ): Promise<T> => {
    // A stored file cannot change within one daemon run (the response names its run), so a slow download or upload
    // goes on through a dropped socket instead of being thrown away. Other writes stay with their scope.
    const currentScope = (): number => (attachmentResponse || attachment ? contentScope : scopeGen);
    const expectedDaemonEpoch =
      lastSnapshotEpoch ?? (attachmentResponse ? acceptedEpochFloor : null) ?? (await fetchGuardedSnapshot()).daemonEpoch;
    const generation = currentScope();
    const { body } = await companionRequest({
      method, path, validate, attachment, attachmentResponse, expectedDaemonEpoch,
    });
    if (disposed || unauthorized || generation !== currentScope()) {
      throw new DaemonClientError("CONFLICT", "Attachment request was superseded by a newer session or epoch");
    }
    return body;
  };

  const wakeAndReconnect = (): void => {
    if (disposed || unauthorized || !shouldMaintainSocket) return;
    if (socket === null) {
      attempt = 0;
      clearTimer();
      connect();
    }
  };
  const onVisibilityChange = (): void => {
    if (typeof document !== "undefined" && document.visibilityState === "visible") {
      wakeAndReconnect();
    }
  };
  const onOnline = (): void => wakeAndReconnect();
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("online", onOnline);
  }

  const readHistory = async <R extends Route>(
    route: R, args: CallArgs<R>, guard: Guard<RouteResponse<R>>,
  ): Promise<RouteResponse<R>> => {
    const expectedEpoch = lastSnapshotEpoch ?? (await fetchGuardedSnapshot()).daemonEpoch;
    const generation = scopeGen;
    const { body: result } = await call(route, args, guard, expectedEpoch);
    if (disposed || unauthorized || generation !== scopeGen) {
      throw new DaemonClientError("CONFLICT", "Companion history was superseded by a newer session or epoch");
    }
    return result;
  };

  return {
    mode: "companion",
    capabilities,
    getCampusSnapshot: fetchGuardedSnapshot,
    getSeatRuntime: async (seatId) => {
      if (desktopAccessAvailable) {
        return send("GET /api/v1/seats/:seatId/runtime", { params: { seatId } }, isOptSeatRuntimeSnapshot);
      }
      const snapshot = await fetchGuardedSnapshot();
      return snapshot.runtimes.find((runtime) => runtime.seatId === seatId) ?? null;
    },
    listCommands: (seatId) => send("GET /api/v1/seats/:seatId/commands", { params: { seatId } }, isCommandCatalog),
    completeCommand: (args) =>
      desktopAccessAvailable
        ? send(
            "POST /api/v1/seats/:seatId/commands/complete",
            {
              params: { seatId: args.seatId },
              body: {
                catalogRevision: args.catalogRevision,
                commandId: args.commandId,
                argText: args.argText,
                cursor: args.cursor,
              },
            },
            isCompletionCandidateList,
          )
        : unsupported(TRANSPORT, "Command argument completion"),
    invokeCommand: (request) => {
      chat.rememberCommand(request.clientRequestId);
      return send("POST /api/v1/seats/:seatId/commands/invoke", { params: { seatId: request.targetSeatId }, body: request }, isCommandInvokeResponse);
    },
    admitOperation: (request) => {
      if (request.artifactMentions !== undefined && !isArtifactMentionList(request.artifactMentions)) {
        return Promise.reject(
          new DaemonClientError("INVALID_INPUT", "artifactMentions must contain up to 10 valid artifact references"),
        );
      }
      return send("POST /api/v1/operations", { body: request }, isAdmissionAck);
    },
    getApprovalPayload: (approvalId) =>
      send("GET /api/v1/approvals/:approvalId/payload", { params: { approvalId } }, isApprovalFullPayloadView),
    decideApproval: async (request): Promise<ApprovalDeliveryOutcome> => {
      const { status } = await call(
        "POST /api/v1/approvals/:approvalId/decide",
        { params: { approvalId: request.approvalId }, body: request },
        isNoContent,
      );
      return status === 202 ? "persisted_pending" : "delivered";
    },
    setSeatApprovalMode: async (seatId, approvalMode) => {
      const current: ApprovalMode | undefined = lastSnapshot?.seats.find((seat) => seat.seatId === seatId)?.approvalMode;
      if (current === undefined) throw new DaemonClientError("NOT_FOUND", `Unknown seat ${seatId}`);
      if (!desktopAccessAvailable && remoteApprovalModeBlock(current, approvalMode) !== null) {
        throw new DaemonClientError("POLICY_DENIED", "Only the desktop can raise an approval mode");
      }
      return send(
        "POST /api/v1/seats/:seatId/approval-mode",
        { params: { seatId }, body: { clientRequestId: newClientRequestId(), approvalMode } },
        isApprovalModeOutcome,
      );
    },
    setProjectApprovalMode: async (projectId, mode) => {
      const expectedDaemonEpoch = lastSnapshotEpoch ?? (await fetchGuardedSnapshot()).daemonEpoch;
      const generation = scopeGen;
      if (!projectApprovalModeAvailable) return unsupported(TRANSPORT, "Project approval mode");
      const { body: result } = await call(
        "POST /api/v1/projects/:projectId/approval-mode",
        { params: { projectId }, body: { mode, expectedDaemonEpoch } },
        isCompanionProjectApprovalModeOutcome,
        expectedDaemonEpoch,
      );
      if (disposed || unauthorized || generation !== scopeGen || lastSnapshotEpoch !== expectedDaemonEpoch) {
        throw new DaemonClientError("CONFLICT", "Project approval mode response was superseded by a newer session or epoch");
      }
      if (result.pod.id !== projectId || result.pod.defaultApprovalMode !== mode) {
        throw new DaemonClientError("SERVICE_UNAVAILABLE", "Companion answered for a different project or approval mode");
      }
      // As `updateProject` does: a snapshot fetched before this change must not show the old mode again.
      const cached = lastSnapshot?.projects.find((pod) => pod.id === projectId);
      const merged = cached ? mergeCompanionProject(cached, result.pod) : toCompanionPod(result.pod, lastSnapshot?.generatedAt ?? new Date().toISOString());
      if (result.pod.policyRevision >= (highestProjectRevision.get(projectId) ?? -1)) {
        highestProjectRevision.set(projectId, result.pod.policyRevision);
        if (lastSnapshot) lastSnapshot = { ...lastSnapshot, projects: lastSnapshot.projects.map((pod) => (pod.id === merged.id ? merged : pod)) };
      }
      refresher.refresh();
      return { ...result, pod: merged };
    },
    setSeatAutonomyMode: async (seatId, autonomyMode) => {
      if (!desktopAccessAvailable) return unsupported(TRANSPORT, "Autonomy mode");
      await send(
        "POST /api/v1/seats/:seatId/autonomy",
        { params: { seatId }, body: { autonomyMode, expectedDaemonEpoch: queueEpoch() } },
        isNoContent,
      );
    },
    setSeatModel: async (seatId, modelId, effort) => {
      const expectedDaemonEpoch = queueEpoch();
      await send("POST /api/v1/seats/:seatId/model", { params: { seatId },
        body: { expectedDaemonEpoch, modelId, effort } }, isNoContent);
    },
    listQueuedPrompts: async (seatId) => {
      const generation = scopeGen;
      const expectedDaemonEpoch = queueEpoch();
      const { body } = await call("GET /api/v1/seats/:seatId/prompt-queue", { params: { seatId } },
        isQueuedPromptList, expectedDaemonEpoch);
      if (generation !== scopeGen || expectedDaemonEpoch !== queueEpoch() || body.some((item) => item.seatId !== seatId)) {
        throw new DaemonClientError("CONFLICT", "The queue response does not match the current seat or daemon session");
      }
      return body;
    },
    updateQueuedPrompt: async (request) => send("POST /api/v1/prompt-queue/update",
      { body: { expectedDaemonEpoch: queueEpoch(), request } }, isUpdateQueuedPromptResult),
    cancelQueuedPrompt: async (operationId, expectedRevision) => send("POST /api/v1/prompt-queue/:operationId/cancel",
      {
        params: { operationId },
        body: {
          expectedDaemonEpoch: queueEpoch(),
          ...(expectedRevision !== undefined ? { expectedRevision } : {}),
        },
      }, isCancelQueuedPromptResult),
    steerQueuedPrompt: async (operationId) => send("POST /api/v1/prompt-queue/:operationId/steer",
      { params: { operationId }, body: { expectedDaemonEpoch: queueEpoch() } }, isSteerQueuedPromptResult),
    listRewindPoints: (seatId) =>
      desktopAccessAvailable
        ? send("GET /api/v1/seats/:seatId/rewind-points", { params: { seatId } }, isRewindPointList)
        : unsupported(TRANSPORT, "Seat rewind"),
    rewindSeat: (request) =>
      desktopAccessAvailable
        ? send("POST /api/v1/seats/:seatId/rewind", { params: { seatId: request.seatId }, body: request }, isRewindResult)
        : unsupported(TRANSPORT, "Seat rewind"),
    listTurnChanges: (query) =>
      desktopAccessAvailable
        ? send("POST /api/v1/turns/changes", { body: query }, isTurnChangeSetList)
        : unsupported(TRANSPORT, "File change review"),
    getTurnFileDiff: (query) =>
      desktopAccessAvailable
        ? send("POST /api/v1/turns/diff", { body: query }, isFileDiff)
        : unsupported(TRANSPORT, "File change review"),
    getWorkingTreeChanges: (query) =>
      desktopAccessAvailable
        ? send("POST /api/v1/projects/:projectId/git/changes", { params: { projectId: query.projectId }, body: query }, isWorkingTreeChanges)
        : unsupported(TRANSPORT, "File change review"),
    getWorkingTreeFileDiff: (query) =>
      desktopAccessAvailable
        ? send("POST /api/v1/projects/:projectId/git/diff", { params: { projectId: query.projectId }, body: query }, isFileDiff)
        : unsupported(TRANSPORT, "File change review"),
    listGitBranches: (query) =>
      desktopAccessAvailable
        ? send("POST /api/v1/projects/:projectId/git/branches", { params: { projectId: query.projectId }, body: query }, isGitBranchList)
        : unsupported(TRANSPORT, "Git branch actions"),
    listGitCommits: (query) =>
      desktopAccessAvailable
        ? send("POST /api/v1/projects/:projectId/git/commits", { params: { projectId: query.projectId }, body: query }, isGitCommitHistory)
        : unsupported(TRANSPORT, "Git commit history"),
    getGitCommitDetail: (query) =>
      desktopAccessAvailable
        ? send("POST /api/v1/projects/:projectId/git/commit", { params: { projectId: query.projectId }, body: query }, isGitCommitDetail)
        : unsupported(TRANSPORT, "Git commit history"),
    getGitCommitFileDiff: (query) =>
      desktopAccessAvailable
        ? send("POST /api/v1/projects/:projectId/git/commit/diff", { params: { projectId: query.projectId }, body: query }, isFileDiff)
        : unsupported(TRANSPORT, "Git commit history"),
    getDiffFileContents: (query) =>
      desktopAccessAvailable
        ? send("POST /api/v1/projects/:projectId/git/diff-contents", { params: { projectId: query.projectId }, body: query }, isDiffFileContents)
        : unsupported(TRANSPORT, "File change review"),
    runGitAction: (request) =>
      desktopAccessAvailable
        ? send(
            "POST /api/v1/projects/:projectId/git/action",
            { params: { projectId: request.projectId }, body: { ...request, expectedDaemonEpoch: queueEpoch() } },
            isGitActionResult,
          )
        : unsupported(TRANSPORT, "Git actions"),
    searchProjectFiles: (request) =>
      desktopAccessAvailable
        ? send("POST /api/v1/projects/:projectId/files/search", { params: { projectId: request.projectId }, body: request }, isProjectFiles)
        : unsupported(TRANSPORT, "Project file search"),
    setSeatAwake: async (seatId, awake) => {
      if (!desktopAccessAvailable) return unsupported(TRANSPORT, "Seat sleep / wake");
      await send(
        "POST /api/v1/seats/:seatId/awake",
        { params: { seatId }, body: { awake, expectedDaemonEpoch: queueEpoch() } },
        isNoContent,
      );
    },
    stopSeatBackgroundTasks: async (seatId, expectedConnectionId, idleOnly) => {
      if (!desktopAccessAvailable) return unsupported(TRANSPORT, "Stop background tasks");
      await send(
        "POST /api/v1/seats/:seatId/background-tasks/stop",
        { params: { seatId }, body: { expectedConnectionId, idleOnly, expectedDaemonEpoch: queueEpoch() } },
        isNoContent,
      );
    },
    interruptTurn: ({ seatId, threadScope, expectedOperationId, expectedTurnId, clientRequestId }) =>
      send(
        "POST /api/v1/seats/:seatId/interrupt",
        {
          params: { seatId },
          body: {
            ...(threadScope ? { threadScope } : {}),
            ...(expectedOperationId ? { expectedOperationId } : {}),
            ...(expectedTurnId !== undefined ? { expectedTurnId } : {}),
            ...(clientRequestId ? { clientRequestId } : {}),
          },
        },
        isInterruptResponse,
      ),
    setQuotaResume: (seatId, operationId, enabled) =>
      send(
        "POST /api/v1/seats/:seatId/quota-resume",
        { params: { seatId }, body: { operationId, enabled } },
        isSetQuotaResumeResponse,
      ),
    startBtwQuestion: (seatId, request) =>
      send(
        "POST /api/v1/seats/:seatId/btw",
        {
          params: { seatId },
          body: {
            ...request,
            expectedDaemonEpoch: lastSnapshotEpoch ?? undefined,
          },
        },
        isBtwStartResult,
      ),
    listBtws: () => send("GET /api/v1/btw", {}, isBtwSummaryList),
    readBtw: (btwId) => send("GET /api/v1/btw/:btwId", { params: { btwId } }, isBtwChat),
    closeBtw: (btwId) => send("POST /api/v1/btw/:btwId/close", { params: { btwId } }, isNoContent),
    cancelBtwQuestion: (btwId, turn) =>
      send("POST /api/v1/btw/:btwId/cancel", { params: { btwId }, body: turn === undefined ? {} : { turn } }, isBtwCancelResult),
    listPromptPredictionCapabilities: () => send("GET /api/v1/prompt-predictions", {}, isPromptPredictionCapabilityList),
    predictNextPrompt: (seatId, turnId) =>
      send(
        "POST /api/v1/seats/:seatId/prompt-prediction",
        { params: { seatId }, body: { turnId, expectedDaemonEpoch: lastSnapshotEpoch ?? undefined } },
        isPromptPredictionReply,
      ),
    setPodCollaborationMode: (projectId, collaborationMode) => updateProject({ projectId, collaborationMode }).then(() => undefined),
    updateProject,
    createSeat: (draft, clientRequestId) =>
      desktopAccessAvailable
        ? send("POST /api/v1/seats", { body: { draft, clientRequestId, expectedDaemonEpoch: queueEpoch() } }, isSeatInstance)
        : unsupported(TRANSPORT, "Seat creation"),
    forkSeat: (request) =>
      desktopAccessAvailable
        ? send(
            "POST /api/v1/seats/:seatId/fork",
            { params: { seatId: request.sourceSeatId }, body: { ...request, expectedDaemonEpoch: queueEpoch() } },
            isSeatInstance,
          )
        : unsupported(TRANSPORT, "Seat forking"),
    updateSeat: (seatId, patch) =>
      desktopAccessAvailable
        ? send(
            "POST /api/v1/seats/:seatId/update",
            { params: { seatId }, body: { ...patch, seatId, expectedDaemonEpoch: queueEpoch() } },
            isSeatInstance,
          )
        : unsupported(TRANSPORT, "Seat configuration"),
    retireSeat: (seatId) =>
      desktopAccessAvailable
        ? send("POST /api/v1/seats/:seatId/retire", { params: { seatId }, body: { expectedDaemonEpoch: queueEpoch() } }, isSeatInstance)
        : unsupported(TRANSPORT, "Seat retirement"),
    probeHarnesses: async (refresh = false) => {
      if (desktopAccessAvailable) {
        if (refresh) {
          return send(
            "POST /api/v1/harnesses/probe",
            { body: { refresh: true, expectedDaemonEpoch: queueEpoch() } },
            isFullHarnessHealthList,
          );
        }
        const health = await send("GET /api/v1/harnesses", {}, isFullHarnessHealthList);
        return health.map((item) => ("displayPath" in item && "quota" in item ? item : { ...item, displayPath: null, quota: [] }));
      }
      const health = await send("GET /api/v1/harnesses", {}, isCompanionHarnessHealthList);
      return health.map((item) => ({ ...item, displayPath: null, quota: [] }));
    },
    getSetupState: () =>
      desktopAccessAvailable ? send("GET /api/v1/setup-state", {}, isSetupState) : unsupported(TRANSPORT, "Setup state"),
    setSetupState: (patch) =>
      desktopAccessAvailable
        ? send("POST /api/v1/setup-state", { body: { patch, expectedDaemonEpoch: queueEpoch() } }, isSetupState)
        : unsupported(TRANSPORT, "Setup state"),
    getHarnessSignInCommand: (harness) =>
      desktopAccessAvailable
        ? send("GET /api/v1/harnesses/:harness/sign-in-command", { params: { harness } }, isOptHarnessSignInCommand)
        : Promise.resolve(null),
    startHarnessSignIn: (harness) =>
      desktopAccessAvailable
        ? send("POST /api/v1/harnesses/:harness/sign-in/start", { params: { harness }, body: { expectedDaemonEpoch: queueEpoch() } }, isHarnessSignInResult)
        : unsupported(TRANSPORT, "CLI sign-in"),
    cancelHarnessSignIn: (harness) =>
      desktopAccessAvailable
        ? send("POST /api/v1/harnesses/:harness/sign-in/cancel", { params: { harness }, body: { expectedDaemonEpoch: queueEpoch() } }, isNoContent)
        : unsupported(TRANSPORT, "CLI sign-in"),
    submitHarnessSignInInput: (harness, input) =>
      desktopAccessAvailable
        ? send("POST /api/v1/harnesses/:harness/sign-in/input", { params: { harness }, body: { input, expectedDaemonEpoch: queueEpoch() } }, isNoContent)
        : unsupported(TRANSPORT, "CLI sign-in"),
    setHarnessExecutablePath: (harness, path) =>
      desktopAccessAvailable
        ? send("POST /api/v1/harnesses/:harness/executable", { params: { harness }, body: { path, expectedDaemonEpoch: queueEpoch() } }, isFullHarnessHealthList)
        : unsupported(TRANSPORT, "CLI executable path"),
    inspectRepository: (path) =>
      desktopAccessAvailable
        ? send("POST /api/v1/repository/inspect", { body: { path } }, isRepositoryInspection)
        : unsupported(TRANSPORT, "Repository inspection"),
    listProjectWorktrees: (projectId) =>
      desktopAccessAvailable
        ? send("GET /api/v1/projects/:projectId/worktrees", { params: { projectId } }, isProjectWorktreeList)
        : unsupported(TRANSPORT, "Worktrees"),
    setSeatPersona: (seatId, expectedRevision, persona) =>
      desktopAccessAvailable
        ? send(
            "POST /api/v1/seats/:seatId/persona",
            { params: { seatId }, body: { expectedRevision, persona, expectedDaemonEpoch: queueEpoch() } },
            isSeatPersonaRecord,
          )
        : unsupported(TRANSPORT, "Personas"),
    listCustomPersonas: () =>
      desktopAccessAvailable
        ? send("GET /api/v1/custom-personas", {}, isCustomPersonaList)
        : unsupported(TRANSPORT, "Custom personas"),
    saveCustomPersona: (persona, expectedRevision) =>
      desktopAccessAvailable
        ? send(
            "PUT /api/v1/custom-personas",
            {
              body: {
                persona,
                expectedDaemonEpoch: queueEpoch(),
                ...(expectedRevision !== undefined ? { expectedRevision } : {}),
              },
            },
            isCustomPersona,
          )
        : unsupported(TRANSPORT, "Custom personas"),
    deleteCustomPersona: async (personaId, expectedRevision) => {
      if (!desktopAccessAvailable) return unsupported(TRANSPORT, "Custom personas");
      const res = await send(
        "DELETE /api/v1/custom-personas/:personaId",
        {
          params: { personaId },
          query: historySearch({
            expectedDaemonEpoch: queueEpoch(),
            ...(expectedRevision !== undefined ? { expectedRevision } : {}),
          }),
        },
        isDeleteCustomPersonaResponse,
      );
      return res.deleted;
    },
    pickHostPath: () => unsupported(TRANSPORT, "Path dialog"),
    removeWorktree: (request) =>
      desktopAccessAvailable
        ? send(
            "POST /api/v1/worktrees/remove",
            { body: { ...request, expectedDaemonEpoch: queueEpoch() } },
            isRemoveWorktreeOutcome,
          )
        : unsupported(TRANSPORT, "Worktrees"),
    pruneProjectWorktrees: (projectId) =>
      desktopAccessAvailable
        ? send("POST /api/v1/projects/:projectId/worktrees/prune", { params: { projectId } }, isPruneWorktreesResult)
        : remoteDesktopAction(),
    shelveProjectPod: (projectId, expectedDaemonEpoch) =>
      desktopAccessAvailable
        ? send(
            "POST /api/v1/projects/:projectId/shelve",
            { params: { projectId }, body: { expectedDaemonEpoch: expectedDaemonEpoch ?? queueEpoch() } },
            isProjectPod,
          )
        : remoteDesktopAction(),
    resolveWorkspaceFullPath: (projectId, relPath, seatId) => {
      if (!desktopAccessAvailable) return remoteDesktopAction();
      const query = new URLSearchParams({ relPath });
      if (seatId !== undefined) query.set("seatId", seatId);
      return send("GET /api/v1/projects/:projectId/files/resolve-path", { params: { projectId }, query }, isPlainString);
    },
    openWorkspacePath: () => remoteDesktopAction(),
    listSeatPresets: () =>
      desktopAccessAvailable
        ? send("GET /api/v1/seat-presets", {}, isSeatPresetList)
        : unsupported(TRANSPORT, "Seat presets"),
    createSeatPreset: (draft) =>
      desktopAccessAvailable
        ? send("POST /api/v1/seat-presets", { body: { draft, expectedDaemonEpoch: queueEpoch() } }, isSeatPreset)
        : unsupported(TRANSPORT, "Seat presets"),
    updateSeatPreset: (presetId, draft) =>
      desktopAccessAvailable
        ? send(
            "POST /api/v1/seat-presets/:presetId/update",
            { params: { presetId }, body: { draft, expectedDaemonEpoch: queueEpoch() } },
            isSeatPreset,
          )
        : unsupported(TRANSPORT, "Seat presets"),
    deleteSeatPreset: (presetId) =>
      desktopAccessAvailable
        ? send(
            "POST /api/v1/seat-presets/:presetId/delete",
            { params: { presetId }, body: { expectedDaemonEpoch: queueEpoch() } },
            isNoContent,
          )
        : unsupported(TRANSPORT, "Seat presets"),
    inspectProjectTrust: (projectId) =>
      desktopAccessAvailable
        ? send("GET /api/v1/projects/:projectId/trust", { params: { projectId } }, isProjectTrustInspection)
        : unsupported(TRANSPORT, "Workspace trust inspection"),
    setProjectTrust: (projectId, expectedHash, trusted) =>
      desktopAccessAvailable
        ? send(
            "POST /api/v1/projects/:projectId/trust",
            { params: { projectId }, body: { expectedHash, trusted, expectedDaemonEpoch: queueEpoch() } },
            isProjectPod,
          )
        : unsupported(TRANSPORT, "Workspace trust"),
    acceptProjectSettingsChange: ({ projectId, expectedHash }) =>
      desktopAccessAvailable
        ? send(
            "POST /api/v1/projects/:projectId/settings-change/accept",
            { params: { projectId }, body: { expectedHash } },
            isProjectPod,
          )
        : unsupported(TRANSPORT, "project settings acceptance"),
    getWhiteboardSnapshot: (projectId) => send("GET /api/v1/projects/:projectId/whiteboard", { params: { projectId } }, isWhiteboardSnapshot),
    getWhiteboardPostsPage: (projectId, options) => {
      const query = new URLSearchParams();
      if (options?.channel) query.set("channel", options.channel);
      if (options?.beforeSeq != null) query.set("beforeSeq", String(options.beforeSeq));
      if (options?.limit != null) query.set("limit", String(options.limit));
      return send("GET /api/v1/projects/:projectId/whiteboard/posts", { params: { projectId }, query }, isWhiteboardPostsPage);
    },
    readWhiteboardArtifact: (projectId, artifactId, version) => {
      if (!desktopAccessAvailable) return unsupported(TRANSPORT, "Artifact preview");
      return attachmentCall(
        "GET",
        `/api/v1/projects/${encodeURIComponent(projectId)}/artifacts/${encodeURIComponent(artifactId)}${version === undefined ? "" : `?version=${version}`}`,
        isFileBytes,
        undefined,
        true,
      );
    },
    readWorkspaceFile: (projectId, relPath, options) => {
      if (!desktopAccessAvailable) {
        return Promise.reject(new DaemonClientError("UNAVAILABLE_ON_REMOTE", "Workspace file reading is not available on the Remote Companion"));
      }
      const query = new URLSearchParams({ relPath });
      if (options?.seatId !== undefined) query.set("seatId", options.seatId);
      if (options?.maxBytes !== undefined) query.set("maxBytes", String(options.maxBytes));
      return send("GET /api/v1/projects/:projectId/files/read", { params: { projectId }, query }, isWorkspaceFileView);
    },
    readFileContent: (source) => {
      if (source.kind !== "attachment" && !desktopAccessAvailable) return unsupported(TRANSPORT, "Reading a file");
      return attachmentCall("GET", downloadPath(source), isFileBytes, undefined, true);
    },
    downloadFile: async (source) => {
      if (source.kind !== "attachment" && !desktopAccessAvailable) return unsupported(TRANSPORT, "Downloading a file");
      const { name, byteSize, limitBytes } = await send(
        "GET /api/v1/downloads",
        { query: new URLSearchParams({ source: JSON.stringify(source), check: "true" }) },
        isDownloadInfo,
      );
      if (byteSize > limitBytes) return { state: "too_large", byteSize, limitBytes };
      // The browser saves it as it arrives, so a file of any size stays out of the page's memory.
      clickDownloadLink(downloadPath(source), name);
      return { state: "started" };
    },
    checkWorkspacePaths: (projectId, relPaths, seatId) => {
      if (!desktopAccessAvailable || relPaths.length === 0) return Promise.resolve([]);
      return send(
        "POST /api/v1/projects/:projectId/files/check",
        { params: { projectId }, body: { relPaths: [...relPaths], ...(seatId !== undefined ? { seatId } : {}) } },
        isWorkspacePathList,
      );
    },
    pinGeneratedArtifact: async (request) => {
      if (!desktopAccessAvailable) {
        return Promise.reject(new DaemonClientError("UNAVAILABLE_ON_REMOTE", "Pinning generated artifacts is not available on the Remote Companion"));
      }
      const artifact = await send(
        "POST /api/v1/projects/:projectId/artifacts/pin",
        {
          params: { projectId: request.projectId },
          body: {
            ...(request.seatId !== undefined ? { seatId: request.seatId } : {}),
            title: request.title,
            content: request.content,
            filename: request.filename,
            ...(request.mimeType !== undefined ? { mimeType: request.mimeType } : {}),
          },
        },
        isWhiteboardArtifact,
      );
      refreshWhiteboard(request.projectId);
      return artifact;
    },
    pinUploadedArtifact: async (request) => {
      if (!desktopAccessAvailable) {
        return Promise.reject(new DaemonClientError("UNAVAILABLE_ON_REMOTE", "Uploading artifacts is not available on the Remote Companion"));
      }
      const artifact = await send(
        "POST /api/v1/projects/:projectId/artifacts/upload",
        {
          params: { projectId: request.projectId },
          body: {
            fileName: request.fileName,
            ...(request.mimeType !== undefined ? { mimeType: request.mimeType } : {}),
            bytesBase64: request.bytesBase64,
            ...(request.title !== undefined ? { title: request.title } : {}),
          },
        },
        isWhiteboardArtifact,
      );
      refreshWhiteboard(request.projectId);
      return artifact;
    },
    setArtifactPinned: async (projectId, artifactId, pinned) => {
      if (!desktopAccessAvailable) return unsupported(TRANSPORT, "Artifact pinning");
      const artifact = await send(
        "POST /api/v1/projects/:projectId/artifacts/:artifactId/pinned",
        { params: { projectId, artifactId }, body: { pinned } },
        isWhiteboardArtifact,
      );
      refreshWhiteboard(projectId);
      return artifact;
    },
    listArtifactVersions: (projectId, artifactId) =>
      desktopAccessAvailable
        ? send("GET /api/v1/projects/:projectId/artifacts/:artifactId/versions", { params: { projectId, artifactId } }, isArtifactVersionList)
        : unsupported(TRANSPORT, "Artifact versions"),
    registerInlineHtmlPreview: (request) => {
      if (UTF8_ENCODER.encode(request.html).length > MAX_INLINE_HTML_BYTES) {
        return Promise.reject(
          new DaemonClientError("INVALID_INPUT", `Inline HTML preview exceeds ${MAX_INLINE_HTML_BYTES} bytes`),
        );
      }
      if (desktopAccessAvailable) {
        return send(
          "POST /api/v1/inline-html-preview",
          {
            body: {
              projectId: request.projectId,
              ...(request.seatId !== undefined ? { seatId: request.seatId } : {}),
              html: request.html,
              ...(request.allowExternal !== undefined ? { allowExternal: request.allowExternal } : {}),
              ...(request.strictOffline !== undefined ? { strictOffline: request.strictOffline } : {}),
              ...(request.sourceRelPath !== undefined ? { sourceRelPath: request.sourceRelPath } : {}),
            },
          },
          isInlineHtmlPreviewHandle,
        );
      }
      const hasExternalUrls = detectExternalHtmlUrls(request.html);
      return Promise.resolve({
        previewId: randomId("inline"),
        url: "",
        hasExternalUrls,
        externalAllowed: request.strictOffline ? false : Boolean(request.allowExternal),
      });
    },
    allowArtifactExternalAssets: (projectId, artifactId) => {
      if (!desktopAccessAvailable) {
        return Promise.reject(
          new DaemonClientError("UNAVAILABLE_ON_REMOTE", "Artifact external asset consent is not available on the Remote Companion"),
        );
      }
      return send(
        "POST /api/v1/projects/:projectId/artifacts/:artifactId/allow-external",
        { params: { projectId, artifactId } },
        isNoContent,
      );
    },
    postWhiteboardMessage: ({ projectId, ...body }) =>
      send("POST /api/v1/projects/:projectId/whiteboard/posts", { params: { projectId }, body }, isWhiteboardPostResult),
    createWhiteboardTask: ({ projectId, ...body }) =>
      send("POST /api/v1/projects/:projectId/whiteboard/tasks", { params: { projectId }, body }, isWhiteboardTask),
    updateWhiteboardTask: ({ taskId, ...body }) =>
      send("POST /api/v1/whiteboard/tasks/:taskId/update", { params: { taskId }, body }, isWhiteboardTask),
    deleteWhiteboardTask: ({ taskId, expectedVersion }) =>
      send("POST /api/v1/whiteboard/tasks/:taskId/delete", { params: { taskId }, body: { expectedVersion } }, isNoContent),
    sendWhiteboardTasksToOwners: ({ projectId, taskIds }) =>
      send(
        "POST /api/v1/projects/:projectId/whiteboard/tasks/send",
        { params: { projectId }, body: { taskIds } },
        isSendWhiteboardTasksResult,
      ),
    transitionWhiteboardTask: ({ taskId, expectedVersion, status, claimSeatId }) =>
      send(
        "POST /api/v1/whiteboard/tasks/:taskId/update",
        { params: { taskId }, body: { expectedVersion, status, ...(claimSeatId !== null ? { claimedBySeatId: claimSeatId } : {}) } },
        isWhiteboardTask,
      ),
    getFourLedgers: () => send("GET /api/v1/ledgers", {}, isFourLedgers),
    getCoinState: () => sendInScope("GET /api/v1/coins", {}, isCoinState),
    collectMint: () => sendInScope("POST /api/v1/coins/collect", {}, isCollectMintResult),
    giveTreat: (request) =>
      sendInScope("POST /api/v1/coins/treats", { body: { seatId: request.seatId, treat: request.treat, note: request.note ?? null } }, isTreatRecord),
    undoTreat: (request) => sendInScope("POST /api/v1/coins/treats/undo", { body: request }, isCoinState),
    listTreats: (seatId, limit) =>
      sendInScope(
        "GET /api/v1/seats/:seatId/treats",
        { params: { seatId }, ...(limit !== undefined ? { query: new URLSearchParams({ limit: String(limit) }) } : {}) },
        isTreatRecordList,
      ),
    setCampusPresence: (visible) => send("POST /api/v1/campus/presence", { body: { visible } }, isNoContent),
    pickPromptFiles: () => unsupported(TRANSPORT, "Native file selection"),
    takeDroppedPromptFiles: () => unsupported(TRANSPORT, "Native file drop paths"),
    addPromptAttachment: (file) => attachmentCall("POST", "/api/v1/attachments", isPromptAttachment, file),
    removePromptAttachment: (id) =>
      attachmentCall("POST", "/api/v1/attachments/" + encodeURIComponent(id) + "/remove", isNoContent),
    readPromptAttachment: (id) => attachmentCall(
      "GET", "/api/v1/attachments/" + encodeURIComponent(id),
      (item): item is { mime: string; bytes: Uint8Array } =>
        isFileBytes(item) && isAttachmentMime(item.mime), undefined, true,
    ),
    openPromptAttachment: async (id) => {
      if (!desktopAccessAvailable) return unsupported(TRANSPORT, "Opening a local file");
      const { mime, bytes } = await attachmentCall(
        "GET",
        "/api/v1/attachments/" + encodeURIComponent(id),
        (item): item is { mime: string; bytes: Uint8Array } => isFileBytes(item) && isAttachmentMime(item.mime),
        undefined,
        true,
      );
      const safeMime = mime.toLowerCase() === "text/html" || mime.toLowerCase() === "image/svg+xml"
        ? "text/plain; charset=utf-8"
        : mime;
      const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: safeMime }));
      const opened = window.open(url, "_blank", "noopener,noreferrer");
      if (!opened) {
        const link = document.createElement("a");
        link.href = url;
        link.download = id;
        link.click();
      }
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    },
    searchHistory: (query) =>
      readHistory("GET /api/v1/history/search", { query: historySearch({ ...query }) }, isSearchPage),
    chatHistoryAround: async (query) => {
      const result = await readHistory("GET /api/v1/chat/history/around", { query: historySearch({ ...query }) }, isChatHistoryAround);
      if (result.entries.length && (!result.entries.some((entry) => entry.id === query.entryId) ||
          result.entries.some((entry) => entry.threadKey !== query.threadKey))) {
        throw new DaemonClientError("CONFLICT", "Chat history window did not match the requested entry");
      }
      return { entries: result.entries.map(chatEntryForUi) };
    },
    queryUsage: (query) =>
      readHistory("GET /api/v1/usage/query", { query: historySearch({ ...query }) }, isUsagePage),
    listProjectActions: (projectId) =>
      readHistory("GET /api/v1/projects/:projectId/actions", { params: { projectId } },
        (value): value is ProjectAction[] =>
          isProjectActionList(value) && value.every((action) => action.projectId === projectId)),
    saveProjectAction: (action) =>
      desktopAccessAvailable
        ? send("POST /api/v1/project-actions/save", { body: { action, expectedDaemonEpoch: queueEpoch() } }, isProjectAction)
        : unsupported(TRANSPORT, "Saving quests"),
    deleteProjectAction: (id) =>
      desktopAccessAvailable
        ? send("POST /api/v1/project-actions/:id/delete", { params: { id }, body: { expectedDaemonEpoch: queueEpoch() } }, isNoContent)
        : unsupported(TRANSPORT, "Deleting quests"),
    reorderProjectActions: (projectId, ids) =>
      desktopAccessAvailable
        ? send("POST /api/v1/projects/:projectId/actions/reorder", { params: { projectId }, body: { ids, expectedDaemonEpoch: queueEpoch() } }, isNoContent)
        : unsupported(TRANSPORT, "Reordering quests"),
    runProjectAction: async (run) =>
      readHistory("POST /api/v1/project-actions/run", { body: { run, expectedDaemonEpoch: queueEpoch() } },
        (value): value is ActionRun => isActionRun(value) && value.actionId === run.id),
    stopProjectActionRun: async (runId) =>
      readHistory("POST /api/v1/project-action-runs/:runId/stop",
        { params: { runId }, body: { expectedDaemonEpoch: queueEpoch() } }, isNoContent),
    listProjectActionRuns: (query) =>
      readHistory("GET /api/v1/project-actions/runs", { query: historySearch({ ...query }) },
        (value): value is HistoryPage<ActionRun> =>
          isActionRunPage(value) && value.items.every((run) => run.actionId === query.actionId)),
    listRetiredSeats: (projectId) =>
      desktopAccessAvailable
        ? readHistory("GET /api/v1/projects/:projectId/retired-seats", { params: { projectId } }, isSeatInstanceList)
        : unsupported(TRANSPORT, "Retired agents"),
    restoreSeat: (request) =>
      desktopAccessAvailable
        ? send(
            "POST /api/v1/seats/:seatId/restore",
            { params: { seatId: request.seatId }, body: { request, expectedDaemonEpoch: queueEpoch() } },
            isSeatInstance,
          )
        : unsupported(TRANSPORT, "Restoring agents"),
    listCausalChains: (query) =>
      readHistory("GET /api/v1/causal-chains", { query: historySearch({ ...query }) }, isCausalChainPage),
    stopCausalChain: (rootId) =>
      readHistory("POST /api/v1/causal-chains/:rootId/stop", { params: { rootId } }, isCausalChain),
    stopAllCausalChains: (projectId) =>
      readHistory("POST /api/v1/causal-chains/stop-all", { body: { projectId } }, isStoppedChains),
    listActivityPage: (query) =>
      readHistory("GET /api/v1/activity/page", { query: historySearch({ ...query }) }, isActivityPage),
    listQuotaHistory: (query) =>
      readHistory("GET /api/v1/quota/history", { query: historySearch({ ...query }) }, isQuotaHistoryPage),
    listTurns: (query) =>
      desktopAccessAvailable
        ? readHistory("POST /api/v1/turns", { body: query }, isTurnPage)
        : unsupported(TRANSPORT, "Turn history"),
    turnStats: (query) =>
      desktopAccessAvailable
        ? readHistory("POST /api/v1/turns/stats", { body: query }, isTurnStats)
        : unsupported(TRANSPORT, "Turn statistics"),
    listApprovalHistory: async (query) => {
      if (!desktopAccessAvailable) return unsupported(TRANSPORT, "Approval history");
      const page = await readHistory("POST /api/v1/approvals/history", { body: query }, isApprovalHistoryPage);
      return {
        ...page,
        items: page.items.map((row) =>
          row.decidedBy && row.decidedBy.kind === "cli_reviewer"
            ? { ...row, decidedBy: null, reviewedByCli: true as const }
            : { ...row, decidedBy: row.decidedBy },
        ),
      };
    },
    readProviderUsage: (query) =>
      desktopAccessAvailable
        ? readHistory("POST /api/v1/provider-usage", { body: query }, isProviderUsage)
        : unsupported(TRANSPORT, "Provider usage"),
    getSeatBriefing: (seatId) =>
      desktopAccessAvailable
        ? readHistory("GET /api/v1/seats/:seatId/briefing", { params: { seatId } }, isSeatBriefing)
        : unsupported(TRANSPORT, "Seat briefing"),
    getDiagnostics: () =>
      desktopAccessAvailable
        ? readHistory("GET /api/v1/diagnostics", {}, isAppDiagnostics)
        : unsupported(TRANSPORT, "Diagnostics"),
    readTurnTranscript: (query) =>
      desktopAccessAvailable
        ? readHistory("POST /api/v1/turns/transcript", { body: query }, isTurnTranscript)
        : unsupported(TRANSPORT, "Turn transcript"),
    listActivity: async (options?: ListActivityOptions) => {
      const query = new URLSearchParams();
      if (options?.limit !== undefined && Number.isFinite(options.limit) && options.limit > 0) {
        query.set("limit", String(Math.floor(options.limit)));
      }
      if (options?.projectId) {
        query.set("projectId", options.projectId);
      }
      return send("GET /api/v1/activity", { query }, isActivityEntryList);
    },
    applyBuildEdit: (edit) =>
      desktopAccessAvailable
        ? send("POST /api/v1/build/edit", { body: edit }, isBuildUndoEntry)
        : unsupported(TRANSPORT, "Build Mode"),
    importCampusLayout: (layout, maxCoins) =>
      desktopAccessAvailable
        ? send("POST /api/v1/build/import", { body: { layout, maxCoins } }, isBuildUndoEntry)
        : unsupported(TRANSPORT, "Build Mode"),
    undoBuildEdit: () =>
      desktopAccessAvailable
        ? send("POST /api/v1/build/undo", {}, isOptBuildUndoEntry)
        : unsupported(TRANSPORT, "Build Mode"),
    createProjectPod: (draft, clientRequestId) => {
      if (!desktopAccessAvailable) return unsupported(TRANSPORT, "Project Pod creation");
      assertValidProjectName(draft.name);
      if (!draft.repoPath) {
        return Promise.reject(new DaemonClientError("INVALID_INPUT", "project repoPath must be an existing absolute directory"));
      }
      return send(
        "POST /api/v1/projects",
        { body: { clientRequestId: clientRequestId ?? newClientRequestId(), expectedDaemonEpoch: queueEpoch(), draft: { ...draft, repoPath: draft.repoPath } } },
        isProjectPod,
      );
    },
    abandonProjectPod: (projectId) =>
      desktopAccessAvailable
        ? send(
            "POST /api/v1/projects/:projectId/abandon",
            { params: { projectId }, body: { expectedDaemonEpoch: queueEpoch() } },
            isNoContent,
          )
        : unsupported(TRANSPORT, "Project Pod abandonment"),
    completeHostPath: (prefix, mode) => {
      if (!desktopAccessAvailable) return Promise.resolve({ separator: "/", homeDir: null, entries: [] });
      const query = new URLSearchParams({ prefix, mode });
      return send("GET /api/v1/fs/complete", { query }, isHostPathCompletion);
    },
    relocateSeat: (request) =>
      desktopAccessAvailable
        ? send(
            "POST /api/v1/seats/:seatId/relocate",
            { params: { seatId: request.seatId }, body: { ...request, expectedDaemonEpoch: queueEpoch() } },
            isSeatInstance,
          )
        : unsupported(TRANSPORT, "Seat relocation"),
    showDesktopNotification: (request) => deliverBrowserNotification(request),
    setInterfaceScale: () => unsupported(TRANSPORT, "Native interface scale"),
    checkForUpdates: () =>
      Promise.resolve({
        status: "unavailable",
        currentVersion: APP_INFO.version,
        unavailableReason: "unsupported_transport",
        checkedAt: new Date().toISOString(),
      }),
    downloadUpdate: () => unsupported(TRANSPORT, "In-app updates"),
    installUpdate: () => unsupported(TRANSPORT, "In-app updates"),
    getWindowFullscreen: async () => {
      if (!desktopAccessAvailable || !browserFullscreenSupported()) return unsupported(TRANSPORT, "Native fullscreen");
      return document.fullscreenElement !== null;
    },
    setWindowFullscreen: async (fullscreen) => {
      if (!desktopAccessAvailable || !browserFullscreenSupported()) return unsupported(TRANSPORT, "Native fullscreen");
      if (fullscreen) {
        if (document.fullscreenElement === null) await document.documentElement.requestFullscreen();
      } else if (document.fullscreenElement !== null) {
        await document.exitFullscreen();
      }
      return document.fullscreenElement !== null;
    },
    getSettings: () => send("GET /api/v1/settings", {}, isGuildSettings),
    updateSettings: (settings) =>
      desktopAccessAvailable
        ? send("POST /api/v1/settings/desktop", { body: settings }, isGuildSettings)
        : unsupported(TRANSPORT, "Settings changes"),
    listSettingSpecs: () => send("GET /api/v1/setting-specs", {}, isSettingSpecList),
    patchSettings: (request) =>
      desktopAccessAvailable
        ? send("POST /api/v1/settings/patch", { body: request }, isGuildSettings)
        : unsupported(TRANSPORT, "Settings changes"),
    listCliEnv: (harness) =>
      desktopAccessAvailable
        ? send("GET /api/v1/harnesses/:harness/env", { params: { harness } }, isCliEnvList)
        : unsupported(TRANSPORT, "CLI environment variables"),
    setCliEnv: (harness, name, value) =>
      desktopAccessAvailable
        ? send("POST /api/v1/harnesses/:harness/env", { params: { harness }, body: { name, value } }, isCliEnvList)
        : unsupported(TRANSPORT, "CLI environment variables"),
    removeCliEnv: (harness, name) =>
      desktopAccessAvailable
        ? send("POST /api/v1/harnesses/:harness/env/remove", { params: { harness }, body: { name } }, isCliEnvList)
        : unsupported(TRANSPORT, "CLI environment variables"),
    listQuotaResets: (refresh) =>
      desktopAccessAvailable
        ? send("GET /api/v1/quota-resets", { query: historySearch({ refresh }) }, isQuotaResetsList)
        : unsupported(TRANSPORT, "Usage-limit resets"),
    consumeQuotaReset: (request) =>
      desktopAccessAvailable
        ? send("POST /api/v1/quota-resets/use", { body: request }, isUseQuotaResetResult)
        : unsupported(TRANSPORT, "Usage-limit resets"),
    readDevLog: (query) =>
      desktopAccessAvailable
        ? send("GET /api/v1/dev-log", { query: historySearch({ ...query }) }, isDevLogPage)
        : unsupported(TRANSPORT, "Developer log"),
    clearDevLog: () =>
      desktopAccessAvailable ? send("POST /api/v1/dev-log/clear", {}, isNoContent) : unsupported(TRANSPORT, "Developer log"),
    reportClientLog: (entries) =>
      send("POST /api/v1/dev-log/report", { body: { entries: entries.slice(0, MAX_CLIENT_LOG_ENTRIES) } }, isNoContent),
    listWakePrompts: (locale) =>
      send(
        "GET /api/v1/wake-prompts",
        { query: locale ? new URLSearchParams({ locale }) : undefined },
        isWakePromptTemplateList,
      ),
    listDevices: () => send("GET /api/v1/devices", {}, isDeviceGrantList),
    revokeDevice: () => unsupported(TRANSPORT, "Device revocation"),
    setCompanionPassphrase: () => unsupported(TRANSPORT, "Companion passphrase administration"),
    createPairingChallenge: () => unsupported(TRANSPORT, "Device pairing challenges"),
    cancelPairingChallenge: () => unsupported(TRANSPORT, "Device pairing challenges"),
    getChatThreads: async () => {
      const expectedDaemonEpoch = lastSnapshotEpoch ?? (await fetchGuardedSnapshot()).daemonEpoch;
      return chat.project(await readChatHistory(expectedDaemonEpoch));
    },
    getChatHistoryPage: async (query) => {
      const expectedDaemonEpoch = lastSnapshotEpoch ?? (await fetchGuardedSnapshot()).daemonEpoch;
      return chat.projectWithCursors(await readChatHistory(expectedDaemonEpoch, query));
    },
    openPreviewWebview: () => unsupported(TRANSPORT, "Preview webviews"),
    closePreviewWebview: () => unsupported(TRANSPORT, "Preview webviews"),
    subscribe: (listener) => {
      shouldMaintainSocket = true;
      const unsubscribe = emitter.subscribe(listener);
      // Views subscribe again whenever the session moves, which every refused socket does: connecting here
      // while a retry is planned would skip the backoff and flood the daemon.
      if (!retryPlanned) connect();
      return unsubscribe;
    },
    resume: () => {
      if (disposed) return;
      unauthorized = false;
      shouldMaintainSocket = true;
      attempt = 0;
      clearTimer();
      // Retire the socket from the previous grant/cookie before opening a fresh connection (P1 #1).
      retireSocket();
      invalidateScope(null, true);
      setState("reconnecting");
      connect();
    },
    dispose: () => {
      disposed = true;
      shouldMaintainSocket = false;
      clearTimer();
      clearHeartbeatTimer();
      if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
      if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
        window.removeEventListener("online", onOnline);
      }
      stopUnauthorizedWatch();
      stopCredentialWatch();
      retireSocket();
      invalidateScope(null, true);
      refresher.dispose();
      emitter.clear();
    },
  };
}
