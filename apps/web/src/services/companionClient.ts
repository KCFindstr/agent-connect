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
  extractCompanionPodFields,
  mergeCompanionProject,
  toCompanionPod,
} from "./companionSnapshot";
import { createKeyedCoalescer, dispatchDaemonEvent } from "./daemonEvents";
import { ClientEventEmitter } from "./emitter";
import { DaemonClientError, toDaemonClientError, unsupported } from "./errors";
import { assertValidProjectPatch } from "./projectPatch";
import { newClientRequestId } from "./requestId";
import { nextResourceGen } from "./resourceGen";
import { createSnapshotRefresher } from "./snapshotRefresher";
import type { ApprovalDeliveryOutcome, ConnectionState, DaemonClient, ListActivityOptions, TransportCapabilities } from "./types";
import type { Guard } from "./wireGuards";
import {
  cloneValidCompanionWsFrame,
  isActivityEntryList,
  isAdmissionAck,
  isApprovalFullPayloadView,
  isCommandCatalog,
  isCommandInvokeResponse,
  isCompanionProjectSummary,
  isCompanionSnapshot,
  isDeviceGrantList,
  isFourLedgers,
  isGuildSettings,
  isInterruptResponse,
  isNoContent,
  isRewardEvent,
  isWhiteboardPost,
  isWhiteboardSnapshot,
  isWhiteboardTask,
} from "./wireGuards";

// ── Compile-time route typing ───────────────────────────────────────────────

type Route = keyof CompanionHttpContract;
type MethodOf<R extends Route> = R extends `${infer M} ${string}` ? (M extends "GET" | "POST" ? M : never) : never;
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
type CallArgs<R extends Route> = RouteParams<R> & RouteBody<R> & { query?: URLSearchParams };

function resolvePath(template: string, params: Readonly<Record<string, string>> | undefined): string {
  return template.replace(/:(\w+)/g, (_match, name: string) => {
    const value = params?.[name];
    if (value === undefined || value === "") throw new DaemonClientError("INVALID_INPUT", `Missing path parameter :${name}`);
    return encodeURIComponent(value);
  });
}

const WS_BACKOFF_MS = [1000, 2000, 4000, 8000, 15000] as const;
const TRANSPORT = "the Remote Companion";

const CAPABILITIES: Readonly<TransportCapabilities> = Object.freeze({
  // Scoped, CSRF-protected `POST /api/v1/seats/:seatId/interrupt` (FE-P0-07).
  interruptTurn: true,
  seatLifecycle: false,
  podCreation: false,
  seatRelocation: false,
  whiteboardTaskTransition: false,
  companionAdmin: false,
  deviceRevocation: false,
  liveEvents: true,
  commandCompletion: false,
  buildEdit: false,
  // Scoped, CSRF-protected `POST /api/v1/projects/:projectId` (identity, collaboration, budget caps).
  podSettings: true,
  projectEdit: true,
  // The host repository folder is desktop authority only (P1-13).
  projectRepoPathEdit: false,
  workspaceTrust: false,
  artifactPreview: false,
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
    ...(request.allowMultipleSeatsPerFamily !== undefined ? { allowMultipleSeatsPerFamily: request.allowMultipleSeatsPerFamily } : {}),
    ...(request.maxTurnsPerHour !== undefined ? { maxTurnsPerHour: request.maxTurnsPerHour } : {}),
    ...(request.maxTokensPerHour !== undefined ? { maxTokensPerHour: request.maxTokensPerHour } : {}),
    ...(request.maxSpendUsdPerDay !== undefined ? { maxSpendUsdPerDay: request.maxSpendUsdPerDay } : {}),
    ...(expectedDaemonEpoch !== null ? { expectedDaemonEpoch } : {}),
  };
}

function wsUrl(origin: string): string {
  return `${origin.replace(/^https:/i, "wss:")}/api/v1/ws`;
}

export function createCompanionClient(): DaemonClient {
  const origin = pinnedCompanionOrigin();
  if (!origin) throw new DaemonClientError("FORBIDDEN", "Remote Companion requires an HTTPS same-origin page");
  const emitter = new ClientEventEmitter();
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
  };

  /** Invalidate refresher + caches and clear scoped store state immediately (P1 #1). */
  const invalidateScope = (
    nextEpoch: number | null = null,
    clearEpochFloor = false,
    credentialChanged = false,
    transientDisconnect = false,
  ): void => {
    scopeGen += 1;
    if (clearEpochFloor) {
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
  ): Promise<{ status: number; body: RouteResponse<R> }> {
    const [method, template] = route.split(" ") as [MethodOf<R>, PathOf<R>];
    const { params, body, query } = args as {
      params?: Readonly<Record<string, string>>;
      body?: unknown;
      query?: URLSearchParams;
    };
    const basePath = resolvePath(template, params);
    const queryString = query?.toString() ?? "";
    const path = queryString ? `${basePath}?${queryString}` : basePath;
    return companionRequest({ method, path, body, validate });
  }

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
      companionPodFields: extractCompanionPodFields(raw.projects),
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
        // Reject any `hello` below the highest accepted epoch floor so a late socket cannot rewind state (P1 #1).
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
        return;
      }
      case "snapshot_refresh":
        refresher.refresh();
        return;
      case "daemon_event":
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
    if (request.repoPath !== undefined) {
      return Promise.reject(
        new DaemonClientError("UNAVAILABLE_ON_REMOTE", "The Remote Companion cannot change a project's host repository folder"),
      );
    }
    try {
      assertValidProjectPatch(request);
    } catch (error) {
      return Promise.reject(error);
    }
    // Require a locally confirmed current-scope daemon epoch at ENQUEUE time and validate any supplied epoch (P1 #4).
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
      const frame = cloneValidCompanionWsFrame(rawFrame);
      if (!frame) {
        console.warn("[companion] dropped a malformed WebSocket frame");
        return;
      }
      if (!greeted && frame.kind !== "hello") return;
      handleFrame(frame, () => {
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

  return {
    mode: "companion",
    capabilities: CAPABILITIES,
    getCampusSnapshot: fetchGuardedSnapshot,
    getSeatRuntime: async (seatId) => {
      const snapshot = await fetchGuardedSnapshot();
      return snapshot.runtimes.find((runtime) => runtime.seatId === seatId) ?? null;
    },
    listCommands: (seatId) => send("GET /api/v1/seats/:seatId/commands", { params: { seatId } }, isCommandCatalog),
    completeCommand: () => unsupported(TRANSPORT, "Command argument completion"),
    invokeCommand: (request) =>
      send("POST /api/v1/seats/:seatId/commands/invoke", { params: { seatId: request.targetSeatId }, body: request }, isCommandInvokeResponse),
    admitOperation: (request) => send("POST /api/v1/operations", { body: request }, isAdmissionAck),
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
      if (remoteApprovalModeBlock(policy, current, approvalMode) !== null) {
        throw new DaemonClientError("POLICY_DENIED", "The remote approval policy only allows tightening this seat's approval mode");
      }
      await send(
        "POST /api/v1/seats/:seatId/approval-mode",
        { params: { seatId }, body: { clientRequestId: newClientRequestId(), approvalMode } },
        isNoContent,
      );
    },
    setSeatAutonomyMode: () => unsupported(TRANSPORT, "Autonomy mode"),
    setSeatPaused: () => unsupported(TRANSPORT, "Seat pause"),
    setSeatAwake: () => unsupported(TRANSPORT, "Seat sleep / wake"),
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
    setPodAllowMultipleSeats: (projectId, allow) =>
      updateProject({ projectId, allowMultipleSeatsPerFamily: allow }).then(() => undefined),
    updateProject,
    setProjectTrust: () => unsupported(TRANSPORT, "Workspace trust"),
    getWhiteboardSnapshot: (projectId) => send("GET /api/v1/projects/:projectId/whiteboard", { params: { projectId } }, isWhiteboardSnapshot),
    postWhiteboardMessage: ({ projectId, ...body }) =>
      send("POST /api/v1/projects/:projectId/whiteboard/posts", { params: { projectId }, body }, isWhiteboardPost),
    createWhiteboardTask: ({ projectId, ...body }) =>
      send("POST /api/v1/projects/:projectId/whiteboard/tasks", { params: { projectId }, body }, isWhiteboardTask),
    transitionWhiteboardTask: () => unsupported(TRANSPORT, "Quest transitions"),
    awardReward: (args) => send("POST /api/v1/rewards", { body: args }, isRewardEvent),
    getFourLedgers: () => send("GET /api/v1/ledgers", {}, isFourLedgers),
    listRewardEvents: () => Promise.resolve([]),
    listActivity: async (options?: ListActivityOptions) => {
      const query = new URLSearchParams();
      if (options?.limit !== undefined && Number.isFinite(options.limit) && options.limit > 0) {
        query.set("limit", String(Math.floor(options.limit)));
      }
      if (options?.projectId) {
        query.set("projectId", options.projectId);
      }
      try {
        return await send("GET /api/v1/activity", { query }, isActivityEntryList);
      } catch (error) {
        const typed = toDaemonClientError(error);
        if (
          typed.code === "NOT_FOUND" ||
          typed.code === "UNAVAILABLE_ON_REMOTE" ||
          (typed.code === "SERVICE_UNAVAILABLE" && /^HTTP (404|405|501)$/.test(typed.message))
        ) {
          return [];
        }
        throw error;
      }
    },
    applyBuildEdit: () => unsupported(TRANSPORT, "Build Mode"),
    undoBuildEdit: () => unsupported(TRANSPORT, "Build Mode"),
    createProjectPod: () => unsupported(TRANSPORT, "Project Pod creation"),
    relocateSeat: () => unsupported(TRANSPORT, "Seat relocation"),
    getSettings: () => send("GET /api/v1/settings", {}, isGuildSettings),
    updateSettings: () => unsupported(TRANSPORT, "Settings changes"),
    listDevices: () => send("GET /api/v1/devices", {}, isDeviceGrantList),
    revokeDevice: () => unsupported(TRANSPORT, "Device revocation"),
    listStandingGrants: () => Promise.resolve([]),
    revokeStandingGrant: () => unsupported(TRANSPORT, "Standing grant revocation"),
    setCompanionPassphrase: () => unsupported(TRANSPORT, "Companion passphrase administration"),
    createPairingChallenge: () => unsupported(TRANSPORT, "Device pairing challenges"),
    getChatThreads: () => Promise.resolve({}),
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
      // Retire any socket from the previous grant/cookie before opening a fresh connection (P1 #1).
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
