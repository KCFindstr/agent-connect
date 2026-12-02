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
import type { ActivityEntry, ApprovalMode, CampusSnapshot, CollaborationMode, ProjectPod, SeatId } from "@acr/shared-types";

import { createKeyedCoalescer, dispatchDaemonEvent } from "./daemonEvents";
import { ClientEventEmitter } from "./emitter";
import { DaemonClientError, toDaemonClientError, unsupported } from "./errors";
import { assertValidProjectPatch } from "./projectPatch";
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
import { cloneValidActivityEntryList, cloneValidDaemonEvent, isRecord } from "./wireGuards";

interface TauriInternals {
  invoke: (command: string, args?: object) => Promise<unknown>;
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
const TRANSPORT = "Tauri IPC";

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
export async function tauriInvoke<K extends TauriCommandName>(command: K, args: TauriArgs<K>): Promise<TauriResult<K>> {
  const internals = tauriInternals();
  if (!internals) throw toDaemonClientError(new Error("Tauri IPC is not available in this window"));
  try {
    return (await internals.invoke(command, args)) as TauriResult<K>;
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

/** Desktop responses are authoritative: an omitted nullable cap means explicitly uncapped (`null`, P2 #1). */
function normalizeDesktopPod(pod: ProjectPod): ProjectPod {
  return {
    ...pod,
    maxTurnsPerHour: pod.maxTurnsPerHour ?? null,
    maxTokensPerHour: pod.maxTokensPerHour ?? null,
    maxSpendUsdPerDay: pod.maxSpendUsdPerDay ?? null,
  };
}

function normalizeDesktopSnapshot(snapshot: CampusSnapshot): CampusSnapshot {
  return {
    ...snapshot,
    projects: snapshot.projects.map(normalizeDesktopPod),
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
      }
      lastTauriEpoch = snapshot.daemonEpoch;
      setState("connected");
      const reconcileActivity = unlisten === null || needsPostListenReconcile;
      needsPostListenReconcile = false;
      emitter.emit(reconcileActivity ? { kind: "snapshot", snapshot, reconcileActivity: true } : { kind: "snapshot", snapshot });
    },
    onError: () => setState("reconnecting"),
  });

  const refreshWhiteboard = createKeyedCoalescer((projectId) => {
    const originScope = tauriScopeGen;
    // Stamp dispatch generation and let the shared store apply fence order successful responses (R10 P2 #1).
    const dispatchGen = nextResourceGen();
    tauriInvoke("get_whiteboard_snapshot", { projectId })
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
  const sinks = {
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

  const capabilities: Readonly<TransportCapabilities> = Object.freeze({
    interruptTurn: true,
    seatLifecycle: false,
    podCreation: false,
    seatRelocation: false,
    whiteboardTaskTransition: true,
    companionAdmin: true,
    deviceRevocation: false,
    liveEvents: canListen,
    commandCompletion: true,
    buildEdit: true,
    podSettings: true,
    projectEdit: true,
    projectRepoPathEdit: true,
    workspaceTrust: false,
  artifactPreview: false,
    runtimeDetail: "full",
  });

  const setApprovalMode = (seatId: SeatId, approvalMode: ApprovalMode): Promise<void> =>
    tauriInvoke("set_seat_approval_mode", { seatId, approvalMode });
  const setCollaborationMode = (projectId: string, collaborationMode: CollaborationMode): Promise<void> =>
    tauriInvoke("set_pod_collaboration_mode", { projectId, collaborationMode });

  return {
    mode: "tauri",
    capabilities,
    getCampusSnapshot: () => refresher.fetchNow(),
    getSeatRuntime: (seatId) => tauriInvoke("get_seat_runtime", { seatId }),
    listCommands: (seatId) => tauriInvoke("list_commands", { seatId }),
    completeCommand: (args) => tauriInvoke("complete_command", args),
    invokeCommand: (request) => tauriInvoke("invoke_command", { request }),
    admitOperation: (request) => tauriInvoke("admit_operation", { request }),
    getApprovalPayload: () => unsupported(TRANSPORT, "Remote approval payload fetch"),
    // The desktop command resolves once the decision is persisted *and* handed to the driver.
    decideApproval: async (request) => {
      await tauriInvoke("decide_approval", { request });
      return "delivered";
    },
    setSeatApprovalMode: setApprovalMode,
    setSeatAutonomyMode: () => unsupported(TRANSPORT, "Autonomy mode"),
    setSeatPaused: () => unsupported(TRANSPORT, "Seat pause"),
    setSeatAwake: () => unsupported(TRANSPORT, "Seat sleep / wake"),
    interruptTurn: (payload) => tauriInvoke("interrupt_turn", payload),
    setPodCollaborationMode: setCollaborationMode,
    setPodAllowMultipleSeats: (projectId, allow) =>
      tauriInvoke("update_project", { request: { projectId, allowMultipleSeatsPerFamily: allow } }).then(() => undefined),
    updateProject: async (request) => {
      assertValidProjectPatch(request);
      return normalizeDesktopPod(await tauriInvoke("update_project", { request }));
    },
    setProjectTrust: () => unsupported(TRANSPORT, "Workspace trust"),
    getWhiteboardSnapshot: (projectId) => tauriInvoke("get_whiteboard_snapshot", { projectId }),
    postWhiteboardMessage: (args) => tauriInvoke("post_whiteboard_message", args),
    createWhiteboardTask: (args) => tauriInvoke("create_whiteboard_task", args),
    transitionWhiteboardTask: (args) => tauriInvoke("transition_whiteboard_task", args),
    awardReward: (args) => tauriInvoke("award_reward", args),
    getFourLedgers: () => tauriInvoke("get_four_ledgers", NO_ARGS),
    listRewardEvents: () => Promise.resolve([]),
    listActivity: async (options?: ListActivityOptions): Promise<ActivityEntry[]> => {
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
    createProjectPod: () => unsupported(TRANSPORT, "Project Pod creation"),
    relocateSeat: () => unsupported(TRANSPORT, "Seat relocation"),
    getSettings: () => tauriInvoke("get_settings", NO_ARGS),
    updateSettings: (settings) => tauriInvoke("update_settings", { settings }),
    listDevices: () => Promise.resolve([]),
    revokeDevice: () => unsupported(TRANSPORT, "Device revocation"),
    listStandingGrants: () => Promise.resolve([]),
    revokeStandingGrant: () => unsupported(TRANSPORT, "Standing grant revocation"),
    setCompanionPassphrase: (passphrase) => tauriInvoke("set_companion_passphrase", { passphrase }),
    createPairingChallenge: (payload) => tauriInvoke("create_pairing_challenge", payload),
    getChatThreads: () => Promise.resolve({}),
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
      // Invalidate any pre-reset in-flight snapshot GET before `rehydrate()` starts a fresh fetch (P1 #1).
      tauriScopeGen += 1;
      lastTauriEpoch = null;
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
