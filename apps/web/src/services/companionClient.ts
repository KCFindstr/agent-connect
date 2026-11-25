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
  CompanionWsEvent,
  RemoteApprovalPolicy,
} from "@agc/shared-types";

import { remoteApprovalModeBlock } from "./approvalModePolicy";
import { companionRequest, onCompanionUnauthorized, pinnedCompanionOrigin, safeJson } from "./companionBridge";
import { adaptCompanionSnapshot } from "./companionSnapshot";
import { createKeyedCoalescer, dispatchDaemonEvent } from "./daemonEvents";
import { ClientEventEmitter } from "./emitter";
import { DaemonClientError, toDaemonClientError, unsupported } from "./errors";
import { newClientRequestId } from "./requestId";
import { createSnapshotRefresher } from "./snapshotRefresher";
import type { ApprovalDeliveryOutcome, ConnectionState, DaemonClient, TransportCapabilities } from "./types";
import type { Guard } from "./wireGuards";
import {
  isAdmissionAck,
  isApprovalFullPayloadView,
  isCommandCatalog,
  isCommandInvokeResponse,
  isCompanionSnapshot,
  isCompanionWsFrame,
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
type CallArgs<R extends Route> = RouteParams<R> & RouteBody<R>;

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
  podSettings: false,
  runtimeDetail: "summary",
});

function wsUrl(origin: string): string {
  return `${origin.replace(/^https:/i, "wss:")}/api/v1/ws`;
}

export function createCompanionClient(): DaemonClient {
  const origin = pinnedCompanionOrigin();
  if (!origin) throw new DaemonClientError("FORBIDDEN", "Remote Companion requires an HTTPS same-origin page");
  const emitter = new ClientEventEmitter();
  let socket: WebSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;
  let disposed = false;
  let unauthorized = false;
  let lastState: ConnectionState | null = null;
  let lastSnapshot: CampusSnapshot | null = null;
  let policy: RemoteApprovalPolicy | null = null;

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
    const { params, body } = args as { params?: Readonly<Record<string, string>>; body?: unknown };
    return companionRequest({ method, path: resolvePath(template, params), body, validate });
  }

  const send = async <R extends Route>(route: R, args: CallArgs<R>, validate: Guard<RouteResponse<R>>): Promise<RouteResponse<R>> =>
    (await call(route, args, validate)).body;

  const fetchSnapshot = async (): Promise<CampusSnapshot> => {
    const snapshot = adaptCompanionSnapshot(await send("GET /api/v1/snapshot", {}, isCompanionSnapshot));
    lastSnapshot = snapshot;
    return snapshot;
  };

  const refresher = createSnapshotRefresher({
    fetch: fetchSnapshot,
    publish: (snapshot) => emitter.emit({ kind: "snapshot", snapshot }),
    onError: (error) => {
      if (toDaemonClientError(error).code !== "UNAUTHORIZED") setState("reconnecting");
    },
  });

  const refreshWhiteboard = createKeyedCoalescer((projectId) => {
    send("GET /api/v1/projects/:projectId/whiteboard", { params: { projectId } }, isWhiteboardSnapshot)
      .then((snapshot) => emitter.emit({ kind: "whiteboard", snapshot }))
      .catch(() => undefined);
  });
  const refreshLedgers = createKeyedCoalescer(() => {
    send("GET /api/v1/ledgers", {}, isFourLedgers)
      .then((ledgers) => emitter.emit({ kind: "ledgers", ledgers }))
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

  const goUnauthorized = (): void => {
    unauthorized = true;
    clearTimer();
    const current = socket;
    socket = null;
    current?.close();
    setState("unauthorized");
  };
  const stopUnauthorizedWatch = onCompanionUnauthorized(goUnauthorized);

  const handleFrame = (frame: CompanionWsEvent, stable: () => void): void => {
    switch (frame.kind) {
      case "hello":
        stable();
        refresher.noteEpoch(frame.daemonEpoch);
        refresher.refresh();
        return;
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

  function connect(): void {
    if (disposed || unauthorized || socket) return;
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
      if (socket !== ws) return;
      const frame = typeof message.data === "string" ? safeJson(message.data) : undefined;
      if (!isCompanionWsFrame(frame)) {
        console.warn("[companion] dropped a malformed WebSocket frame");
        return;
      }
      if (!greeted && frame.kind !== "hello") return;
      handleFrame(frame, () => {
        greeted = true;
        attempt = 0;
        setState("connected");
      });
    };
    ws.onclose = () => {
      if (socket === ws) socket = null;
      if (disposed || unauthorized) return;
      if (!greeted) {
        // A handshake that never said hello may be an expired session: let an authenticated GET decide.
        refresher
          .fetchNow()
          .then(() => scheduleReconnect())
          .catch((error: unknown) => {
            if (toDaemonClientError(error).code !== "UNAUTHORIZED") scheduleReconnect();
          });
        return;
      }
      scheduleReconnect();
    };
  }

  return {
    mode: "companion",
    capabilities: CAPABILITIES,
    getCampusSnapshot: () => refresher.fetchNow(),
    getSeatRuntime: async (seatId) => (await fetchSnapshot()).runtimes.find((runtime) => runtime.seatId === seatId) ?? null,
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
    setPodCollaborationMode: () => unsupported(TRANSPORT, "Collaboration mode"),
    setPodAllowMultipleSeats: () => unsupported(TRANSPORT, "Multiple seats per family"),
    getWhiteboardSnapshot: (projectId) => send("GET /api/v1/projects/:projectId/whiteboard", { params: { projectId } }, isWhiteboardSnapshot),
    postWhiteboardMessage: ({ projectId, ...body }) =>
      send("POST /api/v1/projects/:projectId/whiteboard/posts", { params: { projectId }, body }, isWhiteboardPost),
    createWhiteboardTask: ({ projectId, ...body }) =>
      send("POST /api/v1/projects/:projectId/whiteboard/tasks", { params: { projectId }, body }, isWhiteboardTask),
    transitionWhiteboardTask: () => unsupported(TRANSPORT, "Quest transitions"),
    awardReward: (args) => send("POST /api/v1/rewards", { body: args }, isRewardEvent),
    getFourLedgers: () => send("GET /api/v1/ledgers", {}, isFourLedgers),
    listRewardEvents: () => Promise.resolve([]),
    applyBuildEdit: () => unsupported(TRANSPORT, "Build Mode"),
    undoBuildEdit: () => unsupported(TRANSPORT, "Build Mode"),
    createProjectPod: () => unsupported(TRANSPORT, "Project Pod creation"),
    relocateSeat: () => unsupported(TRANSPORT, "Seat relocation"),
    getSettings: async () => {
      const settings = await send("GET /api/v1/settings", {}, isGuildSettings);
      policy = settings.remoteApprovalPolicy;
      return settings;
    },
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
      const unsubscribe = emitter.subscribe(listener);
      connect();
      return unsubscribe;
    },
    resume: () => {
      if (disposed) return;
      unauthorized = false;
      attempt = 0;
      clearTimer();
      setState("reconnecting");
      connect();
    },
    dispose: () => {
      disposed = true;
      clearTimer();
      stopUnauthorizedWatch();
      refresher.dispose();
      socket?.close();
      socket = null;
      emitter.clear();
    },
  };
}
