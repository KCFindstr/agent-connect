/**
 * Rich interactive local sandbox: active when neither the Tauri daemon nor a Companion responds,
 * so the whole Guildhouse is playable in any browser. Nothing leaves the page.
 */
import type {
  BuildEditRequest,
  DerivedAnimationState,
  OperationAdmissionRequest,
  ProjectId,
  ProjectPod,
  SeatId,
  SeatRuntimeSnapshot,
  UpdateProjectRequest,
} from "@acr/shared-types";

import { buildLocalPathSuggestions } from "../features/shared/localPathSuggestions";
import type { Locale, TranslationKey } from "../i18n";
import { translate, translateCurrent, useLocaleStore } from "../i18n";
import { systemMessage } from "./chatFactory";
import { queryDemoActivity, recordDemoActivity, type RecordDemoActivityInput } from "./demo/activity";
import { awardDemoReward, createDemoTask, demoWhiteboard, postDemoWhiteboard, transitionDemoTask } from "./demo/boards";
import { applyDemoBuildEdit } from "./demo/buildEdits";
import { SEAT_CLAUDE, SEAT_GEMINI, SEAT_GPT, nowIso } from "./demo/constants";
import { requireSeat, wakeSeatIfSleeping, type SandboxContext } from "./demo/context";
import { createDemoPod, relocateDemoSeat, setDemoProjectTrust, updateDemoProject } from "./demo/podEdits";
import { admitDemoOperation, completeDemoCommand, decideDemoApproval, invokeDemoCommand } from "./demo/operations";
import { DemoScheduler } from "./demo/scheduler";
import { toFullPayloadView } from "./demo/seedApprovals";
import { cloneOut, createDemoWorld, relocalizeDemoWorld, syncProjectWorkspaces } from "./demo/world";
import { ClientEventEmitter } from "./emitter";
import { DaemonClientError, toDaemonClientError } from "./errors";
import { randomId } from "./requestId";
import { findApproval, patchRuntime, patchSeat } from "./snapshotPatch";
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
  compoundUndo: true,
  podSettings: true,
  projectEdit: true,
  projectRepoPathEdit: true,
  workspaceTrust: true,
  artifactPreview: true,
  runtimeDetail: "full",
});

function randomSixDigits(): string {
  const value = globalThis.crypto?.getRandomValues(new Uint32Array(1))[0] ?? Math.floor(Math.random() * 1_000_000);
  return String(value % 1_000_000).padStart(6, "0");
}
const AMBIENT_INTERVAL_MS = 9000;
const AMBIENT_KEYS: readonly TranslationKey[] = ["demo.ambient.1", "demo.ambient.2", "demo.ambient.3", "demo.ambient.4"];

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

  const emitSeedHints = (locale: Locale): void => {
    const geminiRt = world.snapshot.runtimes.find((r) => r.seatId === SEAT_GEMINI);
    if (geminiRt?.activeOperation?.opId === "op-gemini-18") {
      scheduler.setHint(SEAT_GEMINI, { text: translate(locale, "demo.hint.gemini"), toolLabel: "apply_patch" });
    }
    const claudeRt = world.snapshot.runtimes.find((r) => r.seatId === SEAT_CLAUDE);
    if (claudeRt && claudeRt.pendingApprovals.length > 0) {
      scheduler.setHint(SEAT_CLAUDE, { text: translate(locale, "demo.hint.claude"), toolLabel: "AskUserQuestion" });
    }
    const gptRt = world.snapshot.runtimes.find((r) => r.seatId === SEAT_GPT);
    if (gptRt && gptRt.pendingApprovals.length > 0) {
      scheduler.setHint(SEAT_GPT, { text: translate(locale, "demo.hint.gpt"), toolLabel: "shell" });
    }
  };

  const unsubscribeLocale = useLocaleStore.subscribe((state, previous) => {
    if (state.locale === previous.locale) return;
    relocalizeDemoWorld(world, state.locale);
    scheduler.emitSnapshot();
    for (const board of Object.values(world.whiteboards)) {
      emitter.emit({ kind: "whiteboard", snapshot: cloneOut(board) });
    }
    for (const [threadKey, entries] of Object.entries(world.chat)) {
      for (const entry of entries) {
        if (entry.id.startsWith("seed-chat-")) {
          emitter.emit({ kind: "chat_upsert", threadKey, entry: cloneOut(entry) });
        }
      }
    }
    for (const entry of world.activity) {
      if (entry.id.startsWith("seed-act-")) {
        emitter.emit({ kind: "activity_logged", entry: cloneOut(entry), silent: true });
      }
    }
    emitSeedHints(state.locale);
  });

  const logActivity = (input: RecordDemoActivityInput): void => {
    const { next } = recordDemoActivity(world.activity, emitter, input);
    world.activity = next;
  };

  const resolveOperationSeat = (request: OperationAdmissionRequest): SeatId | null => {
    const target = request.target;
    if (target.kind === "seat") return target.seatId;
    if (target.kind === "project_talk") {
      const pod = world.snapshot.projects.find((candidate) => candidate.id === target.projectId);
      const coordinator = world.snapshot.seats.find(
        (seat) => seat.seatId === pod?.coordinatorSeatId || (seat.projectId === target.projectId && seat.seatRole === "lead"),
      );
      return coordinator?.seatId ?? null;
    }
    return target.parentSeatId;
  };

  const buildEditProjectId = (edit: BuildEditRequest): ProjectId | null => {
    switch (edit.kind) {
      case "place_object":
        return edit.object.projectId;
      case "move_object":
        return edit.projectId ?? world.snapshot.objects.find((item) => item.id === edit.objectId)?.projectId ?? null;
      case "remove_object":
        return world.snapshot.objects.find((item) => item.id === edit.objectId)?.projectId ?? null;
      case "restore_orphaned_project":
        return edit.projectId;
      case "unassign_desk_project":
        return edit.previousProjectId ?? edit.reorphanProjectId;
      case "batch":
        return edit.edits.map(buildEditProjectId).find((id) => id !== null) ?? null;
      case "set_tile":
      case "remove_tile":
        return null;
    }
  };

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

  /** Every pod edit (identity, caps, collaboration, multi-seat) funnels through one validated patch. */
  const applyProjectUpdate = (request: UpdateProjectRequest): ProjectPod => {
    const previousMode = world.snapshot.projects.find((pod) => pod.id === request.projectId)?.collaborationMode;
    const pod = updateDemoProject(world, request);
    scheduler.emitSnapshot();
    if (previousMode !== undefined && pod.collaborationMode !== previousMode) {
      scheduler.upsertChat(
        podThreadKey(pod.id),
        systemMessage(translateCurrent("demo.sys.collaborationMode", { mode: translateCurrent(`collaborationMode.${pod.collaborationMode}`) })),
      );
    }
    return pod;
  };

  const startAmbient = (): void => {
    scheduler.after(60, () => {
      emitSeedHints(useLocaleStore.getState().locale);
    });
    ambientTimer ??= setInterval(() => {
      ambientTick += 1;
      const locale = useLocaleStore.getState().locale;
      for (const seat of world.snapshot.seats) {
        const runtime = world.snapshot.runtimes.find((candidate) => candidate.seatId === seat.seatId);
        if (seat.autonomyMode !== "living" || runtime?.derivedAnimation !== "ready_hot") continue;
        const key = AMBIENT_KEYS[(ambientTick + seat.seatId.length) % AMBIENT_KEYS.length] ?? null;
        scheduler.setHint(seat.seatId, key ? { text: translate(locale, key), toolLabel: null } : null);
      }
    }, AMBIENT_INTERVAL_MS);
  };

  return {
    mode: "demo",
    capabilities: DEMO_CAPABILITIES,
    getCampusSnapshot: () =>
      respond(() => {
        syncProjectWorkspaces(world);
        return world.snapshot;
      }),
    getSeatRuntime: (seatId) => respond(() => world.snapshot.runtimes.find((runtime) => runtime.seatId === seatId) ?? null),
    listCommands: (seatId) =>
      respond(() => {
        const catalog = world.catalogs[seatId];
        if (!catalog) throw new DaemonClientError("NOT_FOUND", `No catalog for ${seatId}`);
        return catalog;
      }),
    completeCommand: (args) => respond(() => completeDemoCommand(ctx, args)),
    invokeCommand: (request) =>
      respond(() => {
        const result = invokeDemoCommand(ctx, request);
        if (result.kind === "dispatched") {
          const seat = world.snapshot.seats.find((candidate) => candidate.seatId === request.targetSeatId);
          const seatName = seat?.displayName ?? request.targetSeatId;
          const cmdText = `/${request.commandId}${request.args ? ` ${request.args}` : ""}`;
          const isZh = useLocaleStore.getState().locale === "zh-CN";
          logActivity({
            kind: "turn_started",
            projectId: seat?.projectId ?? null,
            seatId: request.targetSeatId,
            title: isZh ? `${seatName} 执行了命令 ${cmdText}` : `${seatName} invoked ${cmdText}`,
            detail: null,
          });
          scheduler.after(
            1900,
            () => {
              const zhNow = useLocaleStore.getState().locale === "zh-CN";
              logActivity({
                kind: "turn_completed",
                projectId: seat?.projectId ?? null,
                seatId: request.targetSeatId,
                title: zhNow ? `${seatName} 完成了命令 ${cmdText}` : `${seatName} completed ${cmdText}`,
                detail: null,
              });
            },
            request.targetSeatId,
          );
        }
        return result;
      }),
    admitOperation: (request) =>
      respond(() => {
        const ack = admitDemoOperation(ctx, request);
        if (!ack.deduplicated) {
          const seatId = resolveOperationSeat(request);
          const seat = seatId ? world.snapshot.seats.find((candidate) => candidate.seatId === seatId) : null;
          if (seat && !seat.userPaused) {
            const rawPrompt =
              request.input.kind === "literal_prompt"
                ? request.input.text
                : `/${request.input.request.commandId} ${request.input.request.args}`.trim();
            const excerpt = rawPrompt.trim().slice(0, 72) || null;
            const isZh = useLocaleStore.getState().locale === "zh-CN";
            logActivity({
              kind: "turn_started",
              projectId: seat.projectId,
              seatId: seat.seatId,
              title: isZh ? `${seat.displayName} 开始了新回合` : `${seat.displayName} started a turn`,
              detail: excerpt,
            });
            scheduler.after(
              5200,
              () => {
                const zhNow = useLocaleStore.getState().locale === "zh-CN";
                logActivity({
                  kind: "turn_completed",
                  projectId: seat.projectId,
                  seatId: seat.seatId,
                  title: zhNow ? `${seat.displayName} 完成了回合` : `${seat.displayName} finished a turn`,
                  detail: excerpt,
                });
              },
              seat.seatId,
            );
          }
        }
        return ack;
      }),
    getApprovalPayload: (approvalId) =>
      respond(() => {
        const approval = findApproval(world.snapshot, approvalId);
        if (!approval) throw new DaemonClientError("ALREADY_DECIDED", "This request was already resolved");
        const token = randomId(`chal-${approval.approvalId}`);
        world.issuedChallenges.set(token, {
          approvalId: approval.approvalId,
          canonicalActionDigest: approval.canonicalActionDigest,
          daemonEpoch: approval.daemonEpoch,
          connGen: approval.connGen,
        });
        return toFullPayloadView(approval, token);
      }),
    decideApproval: (request) =>
      respond(() => {
        const pending = findApproval(world.snapshot, request.approvalId);
        decideDemoApproval(ctx, request);
        const seat = world.snapshot.seats.find((candidate) => candidate.seatId === (pending?.seatId ?? request.seatId));
        const choiceLabel = translateCurrent(`approvals.choice.${request.choice}`);
        const isZh = useLocaleStore.getState().locale === "zh-CN";
        logActivity({
          kind: "approval_resolved",
          projectId: seat?.projectId ?? null,
          seatId: pending?.seatId ?? request.seatId,
          title: isZh
            ? `已处理审批：${pending?.title ?? request.approvalId}`
            : `Resolved approval: ${pending?.title ?? request.approvalId}`,
          detail: choiceLabel,
        });
        return "delivered" as const;
      }),
    setSeatApprovalMode: (seatId, approvalMode) =>
      respond(() => {
        world.snapshot = patchSeat(world.snapshot, requireSeat(ctx, seatId).seatId, { approvalMode });
        scheduler.emitSnapshot();
        note(seatId, translateCurrent("demo.sys.approvalMode", { mode: translateCurrent(`approvalMode.${approvalMode}`) }));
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
        if (running) {
          note(seatId, translateCurrent("demo.sys.interrupted"));
          const seat = world.snapshot.seats.find((candidate) => candidate.seatId === seatId);
          const isZh = useLocaleStore.getState().locale === "zh-CN";
          logActivity({
            kind: "turn_completed",
            projectId: seat?.projectId ?? null,
            seatId,
            title: isZh ? `${seat?.displayName ?? seatId} 的回合已中止` : `${seat?.displayName ?? seatId} turn interrupted`,
            detail: running.summary || null,
          });
        }
        return { interrupted: running !== null };
      }),
    setPodCollaborationMode: (projectId, collaborationMode) => respond(() => void applyProjectUpdate({ projectId, collaborationMode })),
    setPodAllowMultipleSeats: (projectId, allow) => respond(() => void applyProjectUpdate({ projectId, allowMultipleSeatsPerFamily: allow })),
    updateProject: (request) => respond(() => applyProjectUpdate(request)),
    setProjectTrust: (projectId, trusted) =>
      respond(() => {
        const updated = setDemoProjectTrust(world, projectId, trusted);
        scheduler.emitSnapshot();
        return updated;
      }),
    completeLocalPath: (prefix) =>
      respond(() => {
        const seeded = [
          ...world.snapshot.projects.map((pod) => pod.repoPath).filter((value): value is string => Boolean(value)),
          "D:/Project/agent-connect",
          "D:/Projects/guild-core",
          "D:/Projects/guild-web",
          "D:/Guild/agent-connect",
          "D:/Guild/art-and-research",
          "D:/Guild/companion-mobile",
          "C:/Projects/my-app",
          "~/Projects/agent-connect",
        ];
        return buildLocalPathSuggestions(prefix, seeded, [], 6);
      }),
    getWhiteboardSnapshot: (projectId) => respond(() => demoWhiteboard(ctx, projectId)),
    postWhiteboardMessage: (args) =>
      respond(() => {
        const post = postDemoWhiteboard(ctx, args);
        const isZh = useLocaleStore.getState().locale === "zh-CN";
        logActivity({
          kind: "whiteboard_updated",
          projectId: args.projectId,
          seatId: post.authorSeatId,
          title: isZh ? `${post.authorLabel} 在白板发布了留言` : `${post.authorLabel} posted to the whiteboard`,
          detail: post.contentMd.trim().slice(0, 72) || null,
        });
        return post;
      }),
    // Quest edits move each pod's open-quest count, so the workspace summaries are re-published too.
    createWhiteboardTask: (args) =>
      respond(() => {
        const task = createDemoTask(ctx, args);
        scheduler.emitSnapshot();
        const isZh = useLocaleStore.getState().locale === "zh-CN";
        logActivity({
          kind: "whiteboard_updated",
          projectId: args.projectId,
          seatId: null,
          title: isZh ? `新增白板任务：${task.title}` : `Created whiteboard quest: ${task.title}`,
          detail: task.descriptionMd.trim().slice(0, 72) || null,
        });
        return task;
      }),
    transitionWhiteboardTask: (args) =>
      respond(() => {
        const task = transitionDemoTask(ctx, args);
        scheduler.emitSnapshot();
        const isZh = useLocaleStore.getState().locale === "zh-CN";
        logActivity({
          kind: "whiteboard_updated",
          projectId: task.projectId,
          seatId: task.claimedBySeatId,
          title: isZh ? `任务状态更新：${task.title}` : `Updated quest: ${task.title}`,
          detail: task.status,
        });
        return task;
      }),
    awardReward: (args) =>
      respond(() => {
        const reward = awardDemoReward(ctx, args);
        const seat = world.snapshot.seats.find((candidate) => candidate.seatId === reward.seatId);
        const seatName = seat?.displayName ?? reward.seatId;
        const isZh = useLocaleStore.getState().locale === "zh-CN";
        logActivity({
          kind: "reward_granted",
          projectId: seat?.projectId ?? null,
          seatId: reward.seatId,
          title: isZh
            ? `向 ${seatName} 发放了 ${reward.amount} 枚公会金币`
            : `Awarded ${reward.amount} Guild Coins to ${seatName}`,
          detail: reward.note?.trim() || reward.snackType,
        });
        return reward;
      }),
    getFourLedgers: () => respond(() => world.ledgers),
    listRewardEvents: () => respond(() => world.rewardEvents),
    listActivity: (options) => respond(() => queryDemoActivity(world.activity, options)),
    applyBuildEdit: (edit) =>
      respond(() => {
        const projectId = buildEditProjectId(edit);
        const undo = applyDemoBuildEdit(world, edit);
        world.undoStack.push(undo);
        scheduler.emitSnapshot();
        const isZh = useLocaleStore.getState().locale === "zh-CN";
        logActivity({
          kind: "build_edited",
          projectId,
          seatId: null,
          title: isZh ? "调整了公会小屋布置" : "Updated Guildhouse layout",
          detail: undo.description || null,
        });
        return undo;
      }),
    undoBuildEdit: (expectedUndoId) =>
      respond(() => {
        const last = world.undoStack.at(-1) ?? null;
        if (expectedUndoId !== undefined && last?.undoId !== expectedUndoId) return null;
        if (last) {
          const projectId = buildEditProjectId(last.inverse);
          const priorOrphaned = world.undoOrphanedSnapshots.get(last.undoId);
          applyDemoBuildEdit(world, last.inverse, priorOrphaned);
          world.undoStack.pop();
          world.undoOrphanedSnapshots.delete(last.undoId);
          scheduler.emitSnapshot();
          const isZh = useLocaleStore.getState().locale === "zh-CN";
          logActivity({
            kind: "build_edited",
            projectId,
            seatId: null,
            title: isZh ? "撤销了建造修改" : "Undid layout edit",
            detail: last.description || null,
          });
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
        // Simulated: the sandbox only records that a passphrase exists; the plaintext is dropped here.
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
    openPreviewWebview: () => respond(() => undefined),
    closePreviewWebview: () => respond(() => undefined),
    subscribe: (listener) => {
      const unsubscribe = emitter.subscribe(listener);
      startAmbient();
      return unsubscribe;
    },
    resume: () => undefined,
    dispose: () => {
      unsubscribeLocale();
      if (ambientTimer !== null) clearInterval(ambientTimer);
      ambientTimer = null;
      scheduler.dispose();
      emitter.clear();
    },
  };
}
