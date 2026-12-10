import { MAX_INLINE_HTML_BYTES } from "@acr/shared-types";
import type { ActionRun, HistoryPage, ProjectAction } from "@acr/shared-types";
import { detectExternalHtmlUrls, isActionRun, isActionRunPage, isProjectActionList, isApprovalModeOutcome, isCompanionProjectApprovalModeOutcome, isCausalChain, isCausalChainPage, isStoppedChains } from "./wireGuards";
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
import { ClientEventEmitter } from "./emitter";
import { DaemonClientError, toDaemonClientError, unsupported } from "./errors";
import { hasDesktopProjectChanges, assertValidProjectPatch } from "./projectPatch";
import { newClientRequestId, randomId } from "./requestId";
import { nextResourceGen } from "./resourceGen";
import { createSnapshotRefresher } from "./snapshotRefresher";
import type { ApprovalDeliveryOutcome, ConnectionState, DaemonClient, ListActivityOptions, TransportCapabilities } from "./types";
import type { Guard } from "./wireGuards";
import {
  isActivityEntryList,
  isActivityPage,
  isArtifactMentionList,
  isPromptAttachment,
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
  isCompanionWsFrame,
  isDeviceGrantList,
  isFourLedgers,
  isGuildSettings,
  isInterruptResponse,
  isQuotaHistoryPage,
  isRecord,
  isNoContent,
  isRewardEvent,
  isSearchPage,
  isSendWhiteboardTasksResult,
  isUsagePage,
  isWhiteboardPostResult,
  isWhiteboardPostsPage,
  isWhiteboardSnapshot,
  isWhiteboardTask,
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
const TRANSPORT = "the Remote Companion";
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
  let policy: RemoteApprovalPolicy | null = null;
  let quotaHistoryAvailable = false;
  let seatModelAvailable = false;
  let projectApprovalModeAvailable = false;
  const capabilities = Object.freeze({
    ...CAPABILITIES,
    get quotaHistory() { return quotaHistoryAvailable; },
    get seatModel() { return seatModelAvailable; },
    get projectApprovalMode() { return projectApprovalModeAvailable; },
  });
  let needsActivityReconcile = false;
  /** Per-(scopeGen, projectId) FIFO serialization chains so old-scope POSTs never block fresh-scope edits (P1 #1). */
  const projectQueues = new Map<string, Promise<void>>();
  /** Highest confirmed `policyRevision` seen per project within `lastSnapshotEpoch`. */
  const highestProjectRevision = new Map<ProjectId, number>();

  const resetEpochCache = (): void => {
    highestProjectRevision.clear();
    lastSnapshot = null;
    lastSnapshotEpoch = null;
    policy = null;
    quotaHistoryAvailable = false;
    seatModelAvailable = false;
    projectApprovalModeAvailable = false;
  };

  /** Invalidate refresher + caches and clear scoped store state immediately (P1 #1). */
  const invalidateScope = (
    nextEpoch: number | null = null,
    clearEpochFloor = false,
    credentialChanged = false,
    transientDisconnect = false,
  ): void => {
    scopeGen += 1;
    chat.resetLive();
    if (clearEpochFloor) {
      chat.clear();
      acceptedEpochFloor = nextEpoch;
    } else if (nextEpoch !== null) {
      acceptedEpochFloor = Math.max(acceptedEpochFloor ?? 0, nextEpoch);
    }
    refresher.invalidate(acceptedEpochFloor);
    resetEpochCache();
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
    const method = route.startsWith("GET ") ? "GET" : "POST";
    const template = route.slice(method.length + 1);
    const { params, body, query } = args;
    const basePath = resolvePath(template, params);
    const queryString = query?.toString() ?? "";
    const path = queryString ? `${basePath}?${queryString}` : basePath;
    return companionRequest({ method, path, body, validate, expectedDaemonEpoch });
  }

  const queueEpoch = (): number => {
    if (disposed || unauthorized || lastSnapshotEpoch === null) {
      throw new DaemonClientError("CONFLICT", "A current daemon snapshot is required");
    }
    return lastSnapshotEpoch;
  };

  const send = async <R extends Route>(route: R, args: CallArgs<R>, validate: Guard<RouteResponse<R>>): Promise<RouteResponse<R>> =>
    (await call(route, args, validate)).body;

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
  const sinks = {
    shouldShowChat: chat.shouldPublish,
    refreshSnapshot: refresher.refresh,
    refreshWhiteboard: (projectId: string) => refreshWhiteboard(projectId),
    refreshLedgers: () => refreshLedgers("ledgers"),
  };

  const clearTimer = (): void => {
    if (reconnectTimer !== null) clearTimeout(reconnectTimer);
    reconnectTimer = null;
  };

  const retireSocket = (): void => {
    socketGen += 1;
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
        return;
      case "daemon_event":
        if (
          frame.event.kind === "harness_health_updated" ||
          frame.event.kind === "harness_sign_in_updated" ||
          frame.event.kind === "harness_launch_rejected"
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

  const scheduleReconnect = (): void => {
    if (disposed || unauthorized) return;
    setState(attempt >= WS_BACKOFF_MS.length ? "offline" : "reconnecting");
    const delay = WS_BACKOFF_MS[Math.min(attempt, WS_BACKOFF_MS.length - 1)] ?? 15000;
    attempt += 1;
    clearTimer();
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
    if (hasDesktopProjectChanges(request)) {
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
    ws.onmessage = (message: MessageEvent<unknown>) => {
      if (socket !== ws || mySocketGen !== socketGen || disposed || unauthorized) return;
      const rawFrame = typeof message.data === "string" ? safeJson(message.data) : undefined;
      if (!isCompanionWsFrame(rawFrame)) {
        console.warn("[companion] dropped a malformed WebSocket frame");
        return;
      }
      if (!greeted && rawFrame.kind !== "hello") return;
      handleFrame(rawFrame, () => {
        if (socket !== ws || mySocketGen !== socketGen || disposed || unauthorized) return;
        greeted = true;
        attempt = 0;
        setState("connected");
      });
    };
    ws.onclose = () => {
      if (socket !== ws || mySocketGen !== socketGen) return;
      socket = null;
      if (disposed || unauthorized) return;
      // Clear cached scoped policy until the reconnected session confirms a fresh snapshot, while preserving Activity baseline across same-epoch reconnects (P1-1).
      invalidateScope(null, false, false, true);
      needsActivityReconcile = true;
      if (!greeted) {
        // A handshake that never said hello may be an expired session: let an authenticated GET decide.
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
      scheduleReconnect();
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
    void readChatHistory(acceptedEpochFloor).then((page) => {
      for (const { threadKey, entries } of page.threads) {
        for (const entry of entries) {
          if (chat.shouldPublish(entry)) emitter.emit({ kind: "chat_upsert", threadKey, entry: chatEntryForUi(entry) });
        }
      }
    }).catch(() => undefined);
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
    const expectedDaemonEpoch = lastSnapshotEpoch ?? (await fetchGuardedSnapshot()).daemonEpoch;
    const generation = scopeGen;
    const { body } = await companionRequest({
      method, path, validate, attachment, attachmentResponse, expectedDaemonEpoch,
    });
    if (disposed || unauthorized || generation !== scopeGen) {
      throw new DaemonClientError("CONFLICT", "Attachment request was superseded by a newer session or epoch");
    }
    return body;
  };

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
      const snapshot = await fetchGuardedSnapshot();
      return snapshot.runtimes.find((runtime) => runtime.seatId === seatId) ?? null;
    },
    listCommands: (seatId) => send("GET /api/v1/seats/:seatId/commands", { params: { seatId } }, isCommandCatalog),
    completeCommand: () => unsupported(TRANSPORT, "Command argument completion"),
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
      if (remoteApprovalModeBlock(current, approvalMode) !== null) {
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
    setSeatAutonomyMode: () => unsupported(TRANSPORT, "Autonomy mode"),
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
    cancelQueuedPrompt: async (operationId) => send("POST /api/v1/prompt-queue/:operationId/cancel",
      { params: { operationId }, body: { expectedDaemonEpoch: queueEpoch() } }, isCancelQueuedPromptResult),
    steerQueuedPrompt: async (operationId) => send("POST /api/v1/prompt-queue/:operationId/steer",
      { params: { operationId }, body: { expectedDaemonEpoch: queueEpoch() } }, isSteerQueuedPromptResult),
    listRewindPoints: () => unsupported(TRANSPORT, "Seat rewind"),
    rewindSeat: () => unsupported(TRANSPORT, "Seat rewind"),
    listTurnChanges: () => unsupported(TRANSPORT, "File change review"),
    getTurnFileDiff: () => unsupported(TRANSPORT, "File change review"),
    getWorkingTreeChanges: () => unsupported(TRANSPORT, "File change review"),
    getWorkingTreeFileDiff: () => unsupported(TRANSPORT, "File change review"),
    listGitBranches: () => unsupported(TRANSPORT, "Git branch actions"),
    runGitAction: () => unsupported(TRANSPORT, "Git actions"),
    searchProjectFiles: () => unsupported(TRANSPORT, "Project file search"),
    setSeatAwake: () => unsupported(TRANSPORT, "Seat sleep / wake"),
    stopSeatBackgroundTasks: () => unsupported(TRANSPORT, "Stop background tasks"),
    interruptTurn: ({ seatId, threadScope, expectedTurnId, clientRequestId }) =>
      send(
        "POST /api/v1/seats/:seatId/interrupt",
        {
          params: { seatId },
          body: {
            ...(threadScope ? { threadScope } : {}),
            ...(expectedTurnId !== undefined ? { expectedTurnId } : {}),
            ...(clientRequestId ? { clientRequestId } : {}),
          },
        },
        isInterruptResponse,
      ),
    setPodCollaborationMode: (projectId, collaborationMode) => updateProject({ projectId, collaborationMode }).then(() => undefined),
    updateProject,
    createSeat: () => unsupported(TRANSPORT, "Seat creation"),
    forkSeat: () => unsupported(TRANSPORT, "Seat forking"),
    updateSeat: () => unsupported(TRANSPORT, "Seat configuration"),
    retireSeat: () => unsupported(TRANSPORT, "Seat retirement"),
    probeHarnesses: async () => {
      const health = await send("GET /api/v1/harnesses", {}, isCompanionHarnessHealthList);
      return health.map((item) => ({ ...item, displayPath: null, quota: [] }));
    },
    getSetupState: () => unsupported(TRANSPORT, "Setup state"),
    setSetupState: () => unsupported(TRANSPORT, "Setup state"),
    getHarnessSignInCommand: async () => null,
    inspectRepository: () => unsupported(TRANSPORT, "Repository inspection"),
    listProjectWorktrees: () => unsupported(TRANSPORT, "Worktrees"),
    setSeatPersona: () => unsupported(TRANSPORT, "Personas"),
    pickDirectory: () => unsupported(TRANSPORT, "Folder dialog"),
    removeWorktree: () => unsupported(TRANSPORT, "Worktrees"),
    pruneProjectWorktrees: () => remoteDesktopAction(),
    shelveProjectPod: () => remoteDesktopAction(),
    resolveWorkspaceFullPath: () => remoteDesktopAction(),
    openWorkspacePath: () => remoteDesktopAction(),
    listSeatPresets: () => unsupported(TRANSPORT, "Seat presets"),
    createSeatPreset: () => unsupported(TRANSPORT, "Seat presets"),
    updateSeatPreset: () => unsupported(TRANSPORT, "Seat presets"),
    deleteSeatPreset: () => unsupported(TRANSPORT, "Seat presets"),
    inspectProjectTrust: () => unsupported(TRANSPORT, "Workspace trust inspection"),
    setProjectTrust: () => unsupported(TRANSPORT, "Workspace trust"),
    acceptProjectSettingsChange: () => unsupported(TRANSPORT, "project settings acceptance"),
    getWhiteboardSnapshot: (projectId) => send("GET /api/v1/projects/:projectId/whiteboard", { params: { projectId } }, isWhiteboardSnapshot),
    getWhiteboardPostsPage: (projectId, options) => {
      const query = new URLSearchParams();
      if (options?.channel) query.set("channel", options.channel);
      if (options?.beforeSeq != null) query.set("beforeSeq", String(options.beforeSeq));
      if (options?.limit != null) query.set("limit", String(options.limit));
      return send("GET /api/v1/projects/:projectId/whiteboard/posts", { params: { projectId }, query }, isWhiteboardPostsPage);
    },
    readWhiteboardArtifact: () => unsupported(TRANSPORT, "Artifact preview"),
    readWorkspaceFile: () =>
      Promise.reject(new DaemonClientError("UNAVAILABLE_ON_REMOTE", "Workspace file reading is not available on the Remote Companion")),
    checkWorkspacePaths: () => Promise.resolve([]),
    pinGeneratedArtifact: () =>
      Promise.reject(new DaemonClientError("UNAVAILABLE_ON_REMOTE", "Pinning generated artifacts is not available on the Remote Companion")),
    registerInlineHtmlPreview: (request) => {
      if (UTF8_ENCODER.encode(request.html).length > MAX_INLINE_HTML_BYTES) {
        return Promise.reject(
          new DaemonClientError("INVALID_INPUT", `Inline HTML preview exceeds ${MAX_INLINE_HTML_BYTES} bytes`),
        );
      }
      const hasExternalUrls = detectExternalHtmlUrls(request.html);
      return Promise.resolve({
        previewId: randomId("inline"),
        url: "",
        hasExternalUrls,
        externalAllowed: Boolean(request.allowExternal),
      });
    },
    allowArtifactExternalAssets: () =>
      Promise.reject(
        new DaemonClientError("UNAVAILABLE_ON_REMOTE", "Artifact external asset consent is not available on the Remote Companion"),
      ),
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
    awardReward: (args) => send("POST /api/v1/rewards", { body: args }, isRewardEvent),
    getFourLedgers: () => send("GET /api/v1/ledgers", {}, isFourLedgers),
    listRewardEvents: () => Promise.resolve([]),
    pickPromptFiles: () => unsupported(TRANSPORT, "Native file selection"),
    takeDroppedPromptFiles: () => unsupported(TRANSPORT, "Native file drop paths"),
    addPromptAttachment: (file) => attachmentCall("POST", "/api/v1/attachments", isPromptAttachment, file),
    removePromptAttachment: (id) =>
      attachmentCall("POST", "/api/v1/attachments/" + encodeURIComponent(id) + "/remove", isNoContent),
    readPromptAttachment: (id) => attachmentCall(
      "GET", "/api/v1/attachments/" + encodeURIComponent(id),
      (item): item is { mime: string; bytes: Uint8Array } =>
        isRecord(item) && isAttachmentMime(item.mime) && item.bytes instanceof Uint8Array &&
        item.bytes.length <= 25 * 1024 * 1024, undefined, true,
    ),
    openPromptAttachment: () => unsupported(TRANSPORT, "Opening a local file"),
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
    saveProjectAction: () => unsupported(TRANSPORT, "Saving quests"),
    deleteProjectAction: () => unsupported(TRANSPORT, "Deleting quests"),
    reorderProjectActions: () => unsupported(TRANSPORT, "Reordering quests"),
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
    listRetiredSeats: () => unsupported(TRANSPORT, "Retired agents"),
    restoreSeat: () => unsupported(TRANSPORT, "Restoring agents"),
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
    listTurns: () => unsupported(TRANSPORT, "Turn history"),
    turnStats: () => unsupported(TRANSPORT, "Turn statistics"),
    listApprovalHistory: () => unsupported(TRANSPORT, "Approval history"),
    readProviderUsage: () => unsupported(TRANSPORT, "Provider usage"),
    getSeatBriefing: () => unsupported(TRANSPORT, "Seat briefing"),
    getDiagnostics: () => unsupported(TRANSPORT, "Diagnostics"),
    readTurnTranscript: () => unsupported(TRANSPORT, "Turn transcript"),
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
    applyBuildEdit: () => unsupported(TRANSPORT, "Build Mode"),
    undoBuildEdit: () => unsupported(TRANSPORT, "Build Mode"),
    createProjectPod: () => unsupported(TRANSPORT, "Project Pod creation"),
    abandonProjectPod: () => unsupported(TRANSPORT, "Project Pod abandonment"),
    relocateSeat: () => unsupported(TRANSPORT, "Seat relocation"),
    showDesktopNotification: () => unsupported(TRANSPORT, "Desktop notifications"),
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
    getWindowFullscreen: () => unsupported(TRANSPORT, "Native fullscreen"),
    setWindowFullscreen: () => unsupported(TRANSPORT, "Native fullscreen"),
    getSettings: () => send("GET /api/v1/settings", {}, isGuildSettings),
    updateSettings: () => unsupported(TRANSPORT, "Settings changes"),
    listDevices: () => send("GET /api/v1/devices", {}, isDeviceGrantList),
    revokeDevice: () => unsupported(TRANSPORT, "Device revocation"),
    setCompanionPassphrase: () => unsupported(TRANSPORT, "Companion passphrase administration"),
    createPairingChallenge: () => unsupported(TRANSPORT, "Device pairing challenges"),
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
      connect();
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
      stopUnauthorizedWatch();
      stopCredentialWatch();
      retireSocket();
      invalidateScope(null, true);
      refresher.dispose();
      emitter.clear();
    },
  };
}
