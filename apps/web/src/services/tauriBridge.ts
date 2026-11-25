/**
 * Tauri v2 desktop IPC bridge without `@tauri-apps/api`: talks to `window.__TAURI_INTERNALS__`
 * directly. Command names and argument keys mirror `apps/desktop/src-tauri/src/ipc_commands.rs`
 * (Tauri maps camelCase argument keys onto the Rust snake_case parameters).
 *
 * Live updates (P1-03): the bridge subscribes to the daemon's `agc://event` stream through the core
 * event plugin (`plugin:event|listen`, allowed by `core:event:default`) and unlistens on teardown.
 * Polling remains only as a fallback when the listener cannot be registered, plus a slow safety net.
 * Every refresh goes through one coalesced, generation/epoch-fenced refresher (P1-15).
 */
import type { ApprovalMode, CollaborationMode, SeatId } from "@agc/shared-types";

import { createKeyedCoalescer, dispatchDaemonEvent } from "./daemonEvents";
import { ClientEventEmitter } from "./emitter";
import { toDaemonClientError, unsupported } from "./errors";
import { createSnapshotRefresher } from "./snapshotRefresher";
import type { ConnectionState, DaemonClient, TauriArgs, TauriCommandName, TauriResult, TransportCapabilities } from "./types";
import { isDaemonEvent, isRecord } from "./wireGuards";

interface TauriInternals {
  invoke: (command: string, args?: object) => Promise<unknown>;
  transformCallback?: (callback: (message: unknown) => void, once?: boolean) => number;
}

interface TauriEventPluginInternals {
  unregisterListener?: (event: string, eventId: number) => void;
}

const DAEMON_EVENT = "agc://event";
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
    console.warn("[tauri] agc://event listener unavailable — falling back to polling", error);
    return null;
  }
}

const NO_ARGS: Record<string, never> = {};

/** Desktop client: full IPC surface + `agc://event` push, with polling only as a fallback. */
export function createTauriClient(): DaemonClient {
  const emitter = new ClientEventEmitter();
  const canListen = typeof tauriInternals()?.transformCallback === "function";
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let unlisten: (() => void) | null = null;
  let listening = false;
  let subscribed = false;
  let disposed = false;
  let lastState: ConnectionState | null = null;

  const setState = (state: ConnectionState): void => {
    if (state === lastState) return;
    lastState = state;
    emitter.emit({ kind: "connection", state });
  };

  const refresher = createSnapshotRefresher({
    fetch: () => tauriInvoke("get_campus_snapshot", NO_ARGS),
    publish: (snapshot) => {
      setState("connected");
      emitter.emit({ kind: "snapshot", snapshot });
    },
    onError: () => setState("reconnecting"),
  });

  const refreshWhiteboard = createKeyedCoalescer((projectId) => {
    tauriInvoke("get_whiteboard_snapshot", { projectId })
      .then((snapshot) => emitter.emit({ kind: "whiteboard", snapshot }))
      .catch(() => undefined);
  });
  const refreshLedgers = createKeyedCoalescer(() => {
    tauriInvoke("get_four_ledgers", NO_ARGS)
      .then((ledgers) => emitter.emit({ kind: "ledgers", ledgers }))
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
    schedulePoll(FALLBACK_POLL_MS);
    void listenTauriEvent(DAEMON_EVENT, (payload) => {
      if (!isDaemonEvent(payload)) {
        console.warn("[tauri] dropped a malformed agc://event payload");
        return;
      }
      dispatchDaemonEvent(payload, emitter, sinks);
    }).then((stop) => {
      if (!stop) return;
      if (disposed || !subscribed) {
        stop();
        return;
      }
      unlisten = stop;
      listening = true;
      schedulePoll(SAFETY_POLL_MS);
      refresher.refresh();
    });
  };

  const stopLive = (): void => {
    subscribed = false;
    listening = false;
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
    setPodAllowMultipleSeats: () => unsupported(TRANSPORT, "Multiple seats per family"),
    getWhiteboardSnapshot: (projectId) => tauriInvoke("get_whiteboard_snapshot", { projectId }),
    postWhiteboardMessage: (args) => tauriInvoke("post_whiteboard_message", args),
    createWhiteboardTask: (args) => tauriInvoke("create_whiteboard_task", args),
    transitionWhiteboardTask: (args) => tauriInvoke("transition_whiteboard_task", args),
    awardReward: (args) => tauriInvoke("award_reward", args),
    getFourLedgers: () => tauriInvoke("get_four_ledgers", NO_ARGS),
    listRewardEvents: () => Promise.resolve([]),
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
      if (!listening && subscribed) refresher.refresh();
    },
    dispose: () => {
      disposed = true;
      stopLive();
      refresher.dispose();
      emitter.clear();
    },
  };
}
