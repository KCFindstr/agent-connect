/**
 * Rich interactive local sandbox — active when neither the Tauri daemon nor a Companion responds,
 * so the whole Guildhouse is playable in any browser. Nothing leaves the page.
 */
import type { DerivedAnimationState, SeatId, SeatRuntimeSnapshot } from "@agc/shared-types";

import { systemMessage } from "./chatFactory";
import { applyDemoBuildEdit } from "./demo/buildEdits";
import { awardDemoReward, createDemoTask, demoWhiteboard, postDemoWhiteboard, transitionDemoTask } from "./demo/boards";
import { SEAT_CLAUDE, SEAT_GPT, SEAT_HAGEMI, nowIso } from "./demo/constants";
import { requireSeat, wakeSeatIfSleeping, type SandboxContext } from "./demo/context";
import { createDemoPod, relocateDemoSeat } from "./demo/podEdits";
import { admitDemoOperation, completeDemoCommand, decideDemoApproval, invokeDemoCommand } from "./demo/operations";
import { DemoScheduler } from "./demo/scheduler";
import { toFullPayloadView } from "./demo/seedApprovals";
import { cloneOut, createDemoWorld } from "./demo/world";
import { ClientEventEmitter } from "./emitter";
import { DaemonClientError, toDaemonClientError } from "./errors";
import { randomId } from "./requestId";
import { findApproval, patchPod, patchRuntime, patchSeat } from "./snapshotPatch";
import { podThreadKey, seatThreadKey } from "./threadKeys";
import type { DaemonClient, TransportCapabilities } from "./types";

const LATENCY_MS = 120;
const PAIRING_TTL_SECS = 300;
const MIN_PASSPHRASE_LENGTH = 12;

/** The sandbox simulates every surface locally (clearly badged "Demo Sandbox" in the UI). */
const DEMO_CAPABILITIES: Readonly<TransportCapabilities> = Object.freeze({
  interruptTurn: true,
  seatLifecycle: true,
  podCreation: true,
  seatRelocation: true,
  whiteboardTaskTransition: true,
  companionAdmin: true,
  deviceRevocation: true,
  liveEvents: true,
  commandCompletion: true,
  buildEdit: true,
  podSettings: true,
  runtimeDetail: "full",
});

function randomSixDigits(): string {
  const value = globalThis.crypto?.getRandomValues(new Uint32Array(1))[0] ?? Math.floor(Math.random() * 1_000_000);
  return String(value % 1_000_000).padStart(6, "0");
}
const AMBIENT_INTERVAL_MS = 9000;
const AMBIENT_LINES: readonly string[] = ["Sipping honey tea ☕", "Humming a guild tune ♪", "Tidying the desk ✨", "Stretching 🙆"];

/** Animation a seat settles into once nothing is running. */
function restingAnimation(runtime: SeatRuntimeSnapshot): DerivedAnimationState {
  if (runtime.pendingApprovals.length > 0) return "awaiting_approval";
  return runtime.transport === "connected" ? "ready_hot" : "idle_sleeping";
}

/** Async wrapper with a touch of latency; sync throws become typed rejections. */
function respond<T>(task: () => T): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    setTimeout(() => {
      try {
        resolve(cloneOut(task()));
      } catch (error) {
        reject(toDaemonClientError(error));
      }
    }, LATENCY_MS);
  });
}

export function createDemoSandboxClient(): DaemonClient {
  const world = createDemoWorld();
  const emitter = new ClientEventEmitter();
  const scheduler = new DemoScheduler(world, emitter);
  const ctx: SandboxContext = { world, scheduler, emitter, seenRequests: new Set() };
  let ambientTimer: ReturnType<typeof setInterval> | null = null;
  let ambientTick = 0;

  const patchSeatAndRuntime = (seatId: SeatId, paused: boolean): void => {
    world.snapshot = patchSeat(world.snapshot, seatId, { userPaused: paused });
    world.snapshot = patchRuntime(world.snapshot, seatId, (runtime) => ({
      ...runtime,
      userPaused: paused,
      derivedAnimation: paused ? "idle_sleeping" : restingAnimation(runtime),
    }));
    scheduler.emitSnapshot();
  };

  const note = (seatId: SeatId, text: string): void => scheduler.upsertChat(seatThreadKey(seatId), systemMessage(text));

  const startAmbient = (): void => {
    scheduler.after(60, () => {
      scheduler.setHint(SEAT_HAGEMI, { text: "Polishing HUD pills…", toolLabel: "apply_patch" });
      scheduler.setHint(SEAT_CLAUDE, { text: "Waiting for your answers", toolLabel: "AskUserQuestion" });
      scheduler.setHint(SEAT_GPT, { text: "Needs approval to run tests", toolLabel: "shell" });
    });
    ambientTimer ??= setInterval(() => {
      ambientTick += 1;
      for (const seat of world.snapshot.seats) {
        const runtime = world.snapshot.runtimes.find((candidate) => candidate.seatId === seat.seatId);
        if (seat.autonomyMode !== "living" || runtime?.derivedAnimation !== "ready_hot") continue;
        const line = AMBIENT_LINES[(ambientTick + seat.seatId.length) % AMBIENT_LINES.length] ?? null;
        scheduler.setHint(seat.seatId, line ? { text: line, toolLabel: null } : null);
      }
    }, AMBIENT_INTERVAL_MS);
  };

  return {
    mode: "demo",
    capabilities: DEMO_CAPABILITIES,
    getCampusSnapshot: () => respond(() => world.snapshot),
    getSeatRuntime: (seatId) => respond(() => world.snapshot.runtimes.find((runtime) => runtime.seatId === seatId) ?? null),
    listCommands: (seatId) =>
      respond(() => {
        const catalog = world.catalogs[seatId];
        if (!catalog) throw new DaemonClientError("NOT_FOUND", `No catalog for ${seatId}`);
        return catalog;
      }),
    completeCommand: (args) => respond(() => completeDemoCommand(ctx, args)),
    invokeCommand: (request) => respond(() => invokeDemoCommand(ctx, request)),
    admitOperation: (request) => respond(() => admitDemoOperation(ctx, request)),
    getApprovalPayload: (approvalId) =>
      respond(() => {
        const approval = findApproval(world.snapshot, approvalId);
        if (!approval) throw new DaemonClientError("ALREADY_DECIDED", "This request was already resolved");
        return toFullPayloadView(approval);
      }),
    decideApproval: (request) =>
      respond(() => {
        decideDemoApproval(ctx, request);
        return "delivered" as const;
      }),
    setSeatApprovalMode: (seatId, approvalMode) =>
      respond(() => {
        world.snapshot = patchSeat(world.snapshot, requireSeat(ctx, seatId).seatId, { approvalMode });
        scheduler.emitSnapshot();
        note(seatId, `Approval mode → **${approvalMode.replace(/_/g, " ")}**`);
      }),
    setSeatAutonomyMode: (seatId, autonomyMode) =>
      respond(() => {
        world.snapshot = patchSeat(world.snapshot, requireSeat(ctx, seatId).seatId, { autonomyMode });
        if (autonomyMode !== "living") scheduler.setHint(seatId, null);
        scheduler.emitSnapshot();
      }),
    setSeatPaused: (seatId, request) => respond(() => patchSeatAndRuntime(requireSeat(ctx, seatId).seatId, request.paused)),
    setSeatAwake: (seatId, awake) =>
      respond(() => {
        requireSeat(ctx, seatId);
        if (awake) {
          wakeSeatIfSleeping(ctx, seatId);
          return;
        }
        scheduler.cancelSeat(seatId);
        world.snapshot = patchRuntime(world.snapshot, seatId, (runtime) => ({
          ...runtime,
          transport: "stopped",
          binding: "unbound",
          activeOperation: null,
          derivedAnimation: runtime.pendingApprovals.length > 0 ? "awaiting_approval" : "idle_sleeping",
        }));
        scheduler.setHint(seatId, null);
        scheduler.emitSnapshot();
      }),
    interruptTurn: ({ seatId }) =>
      respond(() => {
        requireSeat(ctx, seatId);
        const running = world.snapshot.runtimes.find((runtime) => runtime.seatId === seatId)?.activeOperation ?? null;
        scheduler.cancelSeat(seatId);
        scheduler.setHint(seatId, null);
        world.snapshot = patchRuntime(world.snapshot, seatId, (runtime) => ({
          ...runtime,
          activeOperation: null,
          derivedAnimation: restingAnimation(runtime),
        }));
        scheduler.emitSnapshot();
        if (running) note(seatId, "Turn interrupted by the Guild Master.");
        return { interrupted: running !== null };
      }),
    setPodCollaborationMode: (projectId, collaborationMode) =>
      respond(() => {
        world.snapshot = patchPod(world.snapshot, projectId, { collaborationMode, policyRevision: Date.now() % 100_000 });
        scheduler.emitSnapshot();
        scheduler.upsertChat(podThreadKey(projectId), systemMessage(`Collaboration mode → **${collaborationMode.replace(/_/g, " ")}**`));
      }),
    setPodAllowMultipleSeats: (projectId, allow) =>
      respond(() => {
        world.snapshot = patchPod(world.snapshot, projectId, { allowMultipleSeatsPerFamily: allow });
        scheduler.emitSnapshot();
      }),
    getWhiteboardSnapshot: (projectId) => respond(() => demoWhiteboard(ctx, projectId)),
    postWhiteboardMessage: (args) => respond(() => postDemoWhiteboard(ctx, args)),
    createWhiteboardTask: (args) => respond(() => createDemoTask(ctx, args)),
    transitionWhiteboardTask: (args) => respond(() => transitionDemoTask(ctx, args)),
    awardReward: (args) => respond(() => awardDemoReward(ctx, args)),
    getFourLedgers: () => respond(() => world.ledgers),
    listRewardEvents: () => respond(() => world.rewardEvents),
    applyBuildEdit: (edit) =>
      respond(() => {
        const undo = applyDemoBuildEdit(world, edit);
        world.undoStack.push(undo);
        scheduler.emitSnapshot();
        return undo;
      }),
    undoBuildEdit: () =>
      respond(() => {
        const last = world.undoStack.pop() ?? null;
        if (last) {
          applyDemoBuildEdit(world, last.inverse);
          scheduler.emitSnapshot();
        }
        return last;
      }),
    createProjectPod: (draft) =>
      respond(() => {
        const pod = createDemoPod(world, draft);
        scheduler.emitSnapshot();
        return pod;
      }),
    relocateSeat: (request) =>
      respond(() => {
        const seat = relocateDemoSeat(world, request);
        scheduler.emitSnapshot();
        return seat;
      }),
    getSettings: () => respond(() => world.settings),
    updateSettings: (settings) =>
      respond(() => {
        world.settings = { ...settings };
      }),
    listDevices: () => respond(() => world.devices),
    revokeDevice: (deviceId) =>
      respond(() => {
        world.devices = world.devices.map((device) => (device.deviceId === deviceId ? { ...device, revokedAt: nowIso() } : device));
      }),
    listStandingGrants: () => respond(() => world.grants),
    revokeStandingGrant: (grantId) =>
      respond(() => {
        world.grants = world.grants.map((grant) => (grant.grantId === grantId ? { ...grant, revokedAt: nowIso() } : grant));
      }),
    setCompanionPassphrase: (passphrase) =>
      respond(() => {
        // Simulated: the sandbox only records that a passphrase exists — the plaintext is dropped here.
        if (passphrase.length < MIN_PASSPHRASE_LENGTH) throw new DaemonClientError("INVALID_INPUT", "Passphrase too short");
        return { configured: true };
      }),
    createPairingChallenge: ({ scopes, ttlSecs }) =>
      respond(() => {
        const challengeId = randomId("pair").slice(0, 21);
        const origin = typeof window === "undefined" ? "https://guildhouse.invalid" : window.location.origin;
        return {
          challengeId,
          code: randomSixDigits(),
          expiresAtMs: Date.now() + (ttlSecs ?? PAIRING_TTL_SECS) * 1000,
          pairingUrl: `${origin}/?transport=demo&c=${encodeURIComponent(challengeId)}`,
          scopes: [...scopes],
        };
      }),
    getChatThreads: () => respond(() => world.chat),
    openPreviewWebview: (payload) => respond(() => void console.info("[demo] preview webview", payload.url)),
    closePreviewWebview: () => respond(() => undefined),
    subscribe: (listener) => {
      const unsubscribe = emitter.subscribe(listener);
      startAmbient();
      return unsubscribe;
    },
    resume: () => undefined,
    dispose: () => {
      if (ambientTimer !== null) clearInterval(ambientTimer);
      ambientTimer = null;
      scheduler.dispose();
      emitter.clear();
    },
  };
}
