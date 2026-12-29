/** Project-Pod settings (collaboration, identity, budget caps) and Guild Whiteboard posts / quests. */
import type { ApprovalMode, CampusSnapshot, ProjectId, ProjectPod, SeatId, WhiteboardPost, WhiteboardTask } from "@acr/shared-types";

import { hasDesktopProjectChanges } from "../../services/projectPatch";
import { translateCurrent } from "../../i18n";
import type { WhiteboardSnapshot } from "../../services";
import {
  DaemonClientError,
  assertValidProjectPatch,
  buildMentionDirectory,
  hasProjectChanges,
  nextResourceGen,
  parseMentions,
  patchPod,
  remoteApprovalModeBlock,
  seatModeFor,
  toDaemonClientError,
} from "../../services";
import { pushToast } from "../../ui";
import { healthFor, useHarnessHealth } from "../harnessHealthStore";
import { findPod, findSeat, userNickname } from "../selectors";
import type { GuildGet, GuildSet, ScopeOrigin } from "./support";
import { captureScopeOrigin, isScopeOriginActive, projectSavingKey, reportError, retainWhiteboardDelivery, settle, tryClaimWhiteboardApply, upsertBy } from "./support";
import type { GuildPodActions } from "./types";

function withPost(board: WhiteboardSnapshot, post: WhiteboardPost): WhiteboardSnapshot {
  const key = (item: WhiteboardPost): string => item.postId;
  return post.channel === "guild"
    ? { ...board, guildPosts: upsertBy(board.guildPosts, post, key) }
    : { ...board, nativeProjectionPosts: upsertBy(board.nativeProjectionPosts, post, key) };
}

function withTask(board: WhiteboardSnapshot, task: WhiteboardTask): WhiteboardSnapshot {
  return { ...board, tasks: upsertBy(board.tasks, task, (item) => item.taskId) };
}

export function createPodActions(set: GuildSet, get: GuildGet): GuildPodActions {
  /** Per-(sessionGen, confirmedEpoch, projectId) FIFO serialization chains so retired writes never block fresh edits (P1 #1). */
  const projectQueues = new Map<string, Promise<void>>();

  const enqueueProject = <T>(
    origin: ScopeOrigin,
    projectId: ProjectId,
    task: () => Promise<T>,
  ): Promise<T> => {
    const queueKey = projectSavingKey(origin.sessionGen, origin.epoch, projectId);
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

  const adjustSaving = (origin: ScopeOrigin, projectId: ProjectId, delta: 1 | -1): void => {
    const key = projectSavingKey(origin.sessionGen, origin.epoch, projectId);
    set((state) => {
      if (delta > 0 && !isScopeOriginActive(get, origin)) return {};
      if (delta < 0 && !(key in state.savingProjectCounts)) return {};
      const next = Math.max(0, (state.savingProjectCounts[key] ?? 0) + delta);
      if (next === 0) {
        const rest = { ...state.savingProjectCounts };
        delete rest[key];
        return { savingProjectCounts: rest };
      }
      return { savingProjectCounts: { ...state.savingProjectCounts, [key]: next } };
    });
  };

  const updateBoard = (projectId: string, update: (board: WhiteboardSnapshot) => WhiteboardSnapshot): void =>
    set((state) => {
      const board = state.whiteboardsByProject[projectId];
      return board ? { whiteboardsByProject: { ...state.whiteboardsByProject, [projectId]: update(board) } } : {};
    });

  /**
   * Field-scoped optimistic pod patch bound to the originating `(client, sessionGen, confirmedEpoch)` at
   * enqueue time so queued edits never cross an epoch/session boundary (P1 #1, P1 #2).
   */
  const optimisticPod = async <K extends keyof ProjectPod>(
    projectId: ProjectId,
    fields: Pick<ProjectPod, K>,
    call: (originClient: ScopeOrigin["client"]) => Promise<void>,
    origin: ScopeOrigin,
  ): Promise<void> => {
    if (origin.epoch === null) {
      reportError(new DaemonClientError("CONFLICT", "Cannot update project until an active daemon epoch is confirmed"));
      return;
    }
    if (!isScopeOriginActive(get, origin)) {
      reportError(new DaemonClientError("CONFLICT", "Daemon epoch or session changed before project update could be sent"));
      return;
    }
    const pod = findPod(get().snapshot, projectId);
    if (!pod) return;
    if (!get().capabilities.podSettings) {
      reportError(new DaemonClientError("SERVICE_UNAVAILABLE", translateCurrent("errors.unsupported", { operation: translateCurrent("collaborationMode.label") })));
      return;
    }
    const keys = Object.keys(fields) as K[];
    const previous: Partial<ProjectPod> = {};
    for (const key of keys) previous[key] = pod[key];
    const before = get().snapshot;
    if (before) set({ snapshot: patchPod(before, projectId, fields) });
    try {
      await call(origin.client);
      if (!isScopeOriginActive(get, origin)) {
        reportError(new DaemonClientError("CONFLICT", "Daemon epoch or session changed while project update was in flight"));
      }
    } catch (error) {
      if (isScopeOriginActive(get, origin)) {
        const current = get().snapshot;
        const now = findPod(current, projectId);
        if (current && now) {
          const restore: Partial<ProjectPod> = {};
          for (const key of keys) if (Object.is(now[key], fields[key])) restore[key] = previous[key];
          if (Object.keys(restore).length > 0) set({ snapshot: patchPod(current, projectId, restore) });
        }
        reportError(error);
      } else {
        // Keep rollback strictly restricted to the originating scope, but still surface `CONFLICT` (P1 #4).
        reportError(
          toDaemonClientError(error).code === "CONFLICT"
            ? error
            : new DaemonClientError("CONFLICT", "Daemon epoch or session changed while project update was in flight"),
        );
      }
    }
  };

  /** Native Team pods are a read-only Native Board View: no Guild posts or Guild quests. */
  const guildBoardWritable = (projectId: ProjectId): boolean => {
    if (findPod(get().snapshot, projectId)?.collaborationMode !== "native_team") return true;
    reportError(new DaemonClientError("POLICY_DENIED", translateCurrent("whiteboard.nativeBanner.readOnly")));
    return false;
  };

  const changeTrust = async (
    projectId: ProjectId,
    call: (client: ScopeOrigin["client"]) => Promise<ProjectPod>,
  ): Promise<ProjectPod | "stale" | null> => {
    const { capabilities, snapshot, confirmedEpoch } = get();
    if (confirmedEpoch === null || snapshot === null) {
      reportError(new DaemonClientError("CONFLICT", "Cannot update workspace trust until an active daemon epoch is confirmed"));
      return null;
    }
    if (!capabilities.workspaceTrust) {
      reportError(new DaemonClientError("SERVICE_UNAVAILABLE", translateCurrent("workspace.trust.unavailable")));
      return null;
    }
    const origin = captureScopeOrigin(get, confirmedEpoch);
    adjustSaving(origin, projectId, 1);
    try {
      return await enqueueProject(origin, projectId, async () => {
        if (!isScopeOriginActive(get, origin)) return null;
        try {
          const pod = await call(origin.client);
          if (!isScopeOriginActive(get, origin)) return null;
          const latest = get().snapshot;
          if (latest) get().setSnapshot(patchPod(latest, pod.id, pod));
          void settle(
            origin.client.getCampusSnapshot().then((fresh) => {
              if (isScopeOriginActive(get, origin) && origin.client.mode !== "companion") get().setSnapshot(fresh);
            }),
            undefined,
          );
          return pod;
        } catch (error) {
          if (!isScopeOriginActive(get, origin)) return null;
          if (toDaemonClientError(error).code === "STALE_TRUST_HASH") return "stale";
          reportError(error);
          return null;
        }
      });
    } finally {
      adjustSaving(origin, projectId, -1);
    }
  };

  return {
    acceptProjectSettings: async (projectId, expectedHash) => {
      const origin = captureScopeOrigin(get);
      if (origin.epoch === null || !get().capabilities.acceptProjectSettingsChange) return;
      await enqueueProject(origin, projectId, async () => {
        if (!isScopeOriginActive(get, origin)) return;
        try {
          const pod = await origin.client.acceptProjectSettingsChange({ projectId, expectedHash });
          const snapshot = get().snapshot;
          if (snapshot && isScopeOriginActive(get, origin) && findPod(snapshot, projectId)?.projectSettings?.currentHash === expectedHash) {
            get().setSnapshot(patchPod(snapshot, projectId, { projectSettings: pod.projectSettings }));
          }
        } catch (error) {
          if (!isScopeOriginActive(get, origin)) return;
          if (toDaemonClientError(error).code !== "STALE_TRUST_HASH") {
            reportError(error);
            return;
          }
          pushToast({ tone: "warning", title: translateCurrent("showcase.projectSettings.stale") });
          try {
            let fresh = await origin.client.getCampusSnapshot();
            if (!isScopeOriginActive(get, origin)) return;
            // An in-flight snapshot can predate the rejection. Read again if it still shows the rejected hash.
            if (findPod(fresh, projectId)?.projectSettings?.currentHash === expectedHash) {
              fresh = await origin.client.getCampusSnapshot();
            }
            if (isScopeOriginActive(get, origin)) get().setSnapshot(fresh);
          } catch (refreshError) {
            if (isScopeOriginActive(get, origin)) reportError(refreshError);
          }
        }
      });
    },

    setPodCollaborationMode: (projectId, mode) => {
      const origin = captureScopeOrigin(get);
      if (origin.epoch === null || get().snapshot === null) {
        reportError(new DaemonClientError("CONFLICT", "Cannot update project until an active daemon epoch is confirmed"));
        return Promise.resolve();
      }
      const expectedDaemonEpoch = origin.epoch;
      return enqueueProject(origin, projectId, () =>
        optimisticPod(
          projectId,
          { collaborationMode: mode },
          (client) =>
            // Route through epoch-fenced `updateProject` on every transport so `expectedDaemonEpoch` is always carried (P1 #1).
            client
              .updateProject({
                projectId,
                collaborationMode: mode,
                expectedDaemonEpoch,
              })
              .then(() => undefined),
          origin,
        ),
      );
    },

    setProjectApprovalMode: (projectId, mode) => {
      const { capabilities, snapshot } = get();
      const origin = captureScopeOrigin(get);
      if (origin.epoch === null || snapshot === null) {
        reportError(new DaemonClientError("CONFLICT", "Cannot update project until an active daemon epoch is confirmed"));
        return Promise.resolve();
      }
      if (!capabilities.projectApprovalMode) {
        reportError(new DaemonClientError("SERVICE_UNAVAILABLE", translateCurrent("errors.unsupported", { operation: translateCurrent("showcase.permissions.title") })));
        return Promise.resolve();
      }
      const remote = !capabilities.desktopAuthority;
      const saved = findPod(snapshot, projectId)?.defaultApprovalMode ?? "manual";
      if (remote && mode !== null && remoteApprovalModeBlock(saved, mode) !== null) {
        reportError(new DaemonClientError("POLICY_DENIED", translateCurrent("approvalMode.blocked.remote")));
        return Promise.resolve();
      }
      return enqueueProject(origin, projectId, async () => {
        const before = get().snapshot;
        const pod = findPod(before, projectId);
        if (!before || !pod || !isScopeOriginActive(get, origin)) return;
        // What the daemon will do, shown at once: Smart falls back per CLI, untrusted agents and remote raises stay put.
        const health = useHarnessHealth.getState().health;
        const targets = new Map<SeatId, ApprovalMode>();
        if (mode !== null) {
          for (const seat of before.seats) {
            if (seat.projectId !== projectId || seat.lifecycleState !== "active") continue;
            const target = seatModeFor(mode, seat.smartApproval ?? healthFor(health, seat.harness)?.smartApproval);
            if (target !== "manual" && seat.trustProfile !== "user_trusted") continue;
            if (remote && remoteApprovalModeBlock(seat.approvalMode, target) !== null) continue;
            if (target !== seat.approvalMode) targets.set(seat.seatId, target);
          }
        }
        const previous = new Map(before.seats.filter((seat) => seat.projectId === projectId).map((seat) => [seat.seatId, seat.approvalMode]));
        /** Whether a seat still shows this change or what came before it; anything else is a newer edit, left alone. */
        const untouched = (seatId: SeatId, shown: ApprovalMode | undefined): boolean => shown !== undefined && (shown === targets.get(seatId) || shown === previous.get(seatId));
        const withModes = (
          base: CampusSnapshot,
          podPatch: Partial<ProjectPod>,
          modes: ReadonlyMap<SeatId, ApprovalMode>,
        ): CampusSnapshot => ({
          ...patchPod(base, projectId, podPatch),
          seats: base.seats.map((seat) => {
            const approvalMode = modes.get(seat.seatId);
            return approvalMode === undefined || approvalMode === seat.approvalMode ? seat : { ...seat, approvalMode };
          }),
        });
        set({ snapshot: withModes(before, { defaultApprovalMode: mode }, targets) });
        try {
          const outcome = await origin.client.setProjectApprovalMode(projectId, mode);
          const current = get().snapshot;
          if (!current || !isScopeOriginActive(get, origin)) return;
          const currentPod = findPod(current, projectId);
          // Reject stale responses from an older policy revision (for example after another
          // client updated this project back to the previous mode at a higher policyRevision).
          if (currentPod && outcome.pod.policyRevision < currentPod.policyRevision) {
            return;
          }
          // Every seat in the answer, skipped ones included: they report the mode they kept.
          const answered = outcome.seats.filter((seat) => untouched(seat.seatId, findSeat(current, seat.seatId)?.approvalMode));
          const podShown = currentPod?.defaultApprovalMode ?? null;
          const adoptPod =
            (currentPod !== null && outcome.pod.policyRevision > currentPod.policyRevision) ||
            podShown === mode ||
            podShown === (pod.defaultApprovalMode ?? null);
          const podMode = adoptPod ? outcome.pod.defaultApprovalMode : podShown;
          const podPatch: Partial<ProjectPod> =
            adoptPod && currentPod
              ? { defaultApprovalMode: podMode, policyRevision: outcome.pod.policyRevision }
              : { defaultApprovalMode: podMode };
          set({ snapshot: withModes(current, podPatch, new Map(answered.map((seat) => [seat.seatId, seat.approvalMode]))) });
          const applied = outcome.seats.filter((seat) => seat.skipped === null);
          // A stopped turn is announced by `turn_policy_interrupted`; only the deferred switch needs a word here.
          const later = applied.filter((seat) => seat.appliesFrom === "next_turn");
          const first = later.length === 1 && later[0] ? findSeat(current, later[0].seatId) : null;
          if (first) {
            pushToast({ tone: "info", title: translateCurrent("approvalMode.nextTurn", { name: first.displayName }) });
          } else if (later.length > 1) {
            pushToast({ tone: "info", title: translateCurrent("approvalMode.nextTurn.many", { count: later.length }) });
          }
        } catch (error) {
          if (!isScopeOriginActive(get, origin)) return;
          const current = get().snapshot;
          if (current) {
            // Undo only what still shows this change and has not advanced to a newer server revision.
            const podNow = findPod(current, projectId);
            if (!podNow || podNow.policyRevision <= pod.policyRevision) {
              const restore = new Map([...previous].filter(([seatId]) => targets.has(seatId) && findSeat(current, seatId)?.approvalMode === targets.get(seatId)));
              const podMode = podNow?.defaultApprovalMode === mode ? pod.defaultApprovalMode : (podNow?.defaultApprovalMode ?? null);
              set({ snapshot: withModes(current, { defaultApprovalMode: podMode }, restore) });
            }
          }
          reportError(error);
          // A newer edit to the same value looks like this one, so the daemon's own state settles the screen.
          void origin.client.getCampusSnapshot().then(
            (fresh) => {
              if (isScopeOriginActive(get, origin)) get().setSnapshot(fresh);
            },
            () => undefined,
          );
        }
      });
    },

    updateProject: async (request) => {
      const { capabilities, snapshot, confirmedEpoch } = get();
      if (confirmedEpoch === null || snapshot === null) {
        reportError(new DaemonClientError("CONFLICT", "Cannot update project until an active daemon epoch is confirmed"));
        return null;
      }
      const current = findPod(snapshot, request.projectId);
      if (!current) return null;
      if (!capabilities.projectEdit) {
        reportError(new DaemonClientError("SERVICE_UNAVAILABLE", translateCurrent("errors.unsupported", { operation: translateCurrent("showcase.operation") })));
        return null;
      }
      // Reject the entire patch at the store boundary rather than silently stripping a forbidden repo edit (P2 #2).
      if (hasDesktopProjectChanges(request) && !capabilities.projectRepoPathEdit) {
        reportError(
          new DaemonClientError("UNAVAILABLE_ON_REMOTE", translateCurrent("showcase.identity.repoRemoteNote")),
        );
        return null;
      }
      if (!hasProjectChanges(request)) return current;
      try {
        assertValidProjectPatch(request);
      } catch (error) {
        reportError(error);
        return null;
      }
      if (
        request.expectedDaemonEpoch !== undefined &&
        request.expectedDaemonEpoch !== confirmedEpoch
      ) {
        reportError(
          new DaemonClientError(
            "CONFLICT",
            `Stale daemon epoch ${request.expectedDaemonEpoch} (confirmed ${confirmedEpoch})`,
          ),
        );
        return null;
      }
      // Capture originating `(client, sessionGen, confirmedEpoch)` at ENQUEUE time (P1 #1).
      const origin = captureScopeOrigin(get, confirmedEpoch);
      const fencedRequest =
        request.expectedDaemonEpoch === undefined
          ? { ...request, expectedDaemonEpoch: confirmedEpoch }
          : request;
      adjustSaving(origin, request.projectId, 1);
      try {
        return await enqueueProject(origin, request.projectId, async () => {
          // Recheck before dispatch so an edit queued in an older epoch/session never fires in a newer one.
          if (!isScopeOriginActive(get, origin)) {
            reportError(new DaemonClientError("CONFLICT", "Daemon epoch or session changed before project update could be sent"));
            return null;
          }
          try {
            const pod = await origin.client.updateProject(fencedRequest);
            // Recheck after completion: never patch a newer scope/epoch or return a stale success to the editor.
            if (!isScopeOriginActive(get, origin)) {
              reportError(new DaemonClientError("CONFLICT", "Daemon epoch or session changed while project update was in flight"));
              return null;
            }
            const latest = get().snapshot;
            const latestPod = findPod(latest, pod.id);
            if (latest && (!latestPod || pod.policyRevision >= latestPod.policyRevision)) {
              get().setSnapshot(patchPod(latest, pod.id, pod));
            }
            // Workspace summaries (and anything else the daemon re-derived) arrive with a fresh snapshot.
            void settle(
              origin.client.getCampusSnapshot().then((fresh) => {
                if (isScopeOriginActive(get, origin) && origin.client.mode !== "companion") {
                  get().setSnapshot(fresh);
                }
              }),
              undefined,
            );
            return pod;
          } catch (error) {
            if (isScopeOriginActive(get, origin)) {
              reportError(error);
            } else {
              reportError(
                toDaemonClientError(error).code === "CONFLICT"
                  ? error
                  : new DaemonClientError("CONFLICT", "Daemon epoch or session changed while project update was in flight"),
              );
            }
            return null;
          }
        });
      } finally {
        adjustSaving(origin, request.projectId, -1);
      }
    },

    pruneProjectWorktrees: async (projectId) => {
      const epoch = get().confirmedEpoch;
      if (epoch === null) return null;
      const origin = captureScopeOrigin(get, epoch);
      try {
        const result = await origin.client.pruneProjectWorktrees(projectId);
        return isScopeOriginActive(get, origin) ? result : null;
      } catch (error) {
        if (isScopeOriginActive(get, origin)) reportError(error);
        return null;
      }
    },

    shelveProjectPod: async (projectId) => {
      const epoch = get().confirmedEpoch;
      if (epoch === null) return null;
      const origin = captureScopeOrigin(get, epoch);
      return enqueueProject(origin, projectId, async () => {
        if (!isScopeOriginActive(get, origin)) return null;
        try {
          const project = await origin.client.shelveProjectPod(projectId, epoch);
          const snapshot = await origin.client.getCampusSnapshot();
          if (!isScopeOriginActive(get, origin)) return null;
          get().setSnapshot(snapshot);
          return project;
        } catch (error) {
          if (isScopeOriginActive(get, origin)) reportError(error);
          return null;
        }
      });
    },

    setProjectCoordinator: (projectId, coordinatorSeatId) =>
      get().updateProject({ projectId, coordinatorSeatId }),

    inspectProjectTrust: async (projectId) => {
      const origin = captureScopeOrigin(get);
      if (!get().capabilities.workspaceTrust) return { ok: false, message: translateCurrent("workspace.trust.unavailable") };
      try {
        const inspection = await origin.client.inspectProjectTrust(projectId);
        if (!isScopeOriginActive(get, origin)) return { ok: false, message: translateCurrent("trustReview.interrupted") };
        return { ok: true, inspection };
      } catch (error) {
        const typed = toDaemonClientError(error);
        return { ok: false, message: typed.code === "REVIEW_LIMIT_EXCEEDED" ? translateCurrent("trustReview.tooLarge") : typed.message };
      }
    },

    grantProjectTrust: async (inspection, expectedRepoPath) => {
      const pod = await changeTrust(inspection.projectId, (client) => {
        const current = get().snapshot?.projects.find(({ id }) => id === inspection.projectId);
        if (current?.repoPath !== expectedRepoPath) {
          throw new DaemonClientError("STALE_TRUST_HASH", "Project repository changed before workspace trust was updated");
        }
        return client.setProjectTrust(inspection.projectId, inspection.settingsHash, true);
      });
      return pod === "stale" ? "stale" : pod ? "granted" : "failed";
    },

    revokeProjectTrust: async (projectId) => {
      const pod = await changeTrust(projectId, (client) => client.setProjectTrust(projectId, null, false));
      if (pod !== "stale") return pod;
      reportError(new DaemonClientError("STALE_TRUST_HASH", translateCurrent("trustReview.interrupted")));
      return null;
    },

    refreshWhiteboard: async (projectId) => {
      const origin = captureScopeOrigin(get);
      const dispatchGen = nextResourceGen();
      try {
        const board = await origin.client.getWhiteboardSnapshot(projectId);
        if (!isScopeOriginActive(get, origin) || !tryClaimWhiteboardApply(projectId, dispatchGen)) return;
        set((state) => ({ whiteboardsByProject: { ...state.whiteboardsByProject, [projectId]: retainWhiteboardDelivery(board, state.whiteboardsByProject[projectId]) } }));
      } catch (error) {
        if (isScopeOriginActive(get, origin)) reportError(error);
      }
    },

    loadWhiteboardPostsPage: async (projectId, options) => {
      const origin = captureScopeOrigin(get);
      try {
        const page = await origin.client.getWhiteboardPostsPage(projectId, options);
        if (!isScopeOriginActive(get, origin)) return null;
        return page;
      } catch (error) {
        if (isScopeOriginActive(get, origin)) reportError(error);
        return null;
      }
    },

    postWhiteboardMessage: async (projectId, contentMd, mentionSeatIds) => {
      const trimmed = contentMd.trim();
      if (!trimmed || !guildBoardWritable(projectId)) return false;
      const { snapshot } = get();
      const origin = captureScopeOrigin(get);
      const mentions =
        mentionSeatIds ??
        parseMentions(trimmed, buildMentionDirectory(snapshot?.seats ?? [], snapshot?.projects ?? []), projectId).map((seat) => seat.seatId);
      try {
        const post = await origin.client.postWhiteboardMessage({
          projectId,
          authorLabel: userNickname(get().settings) || translateCurrent("chat.guildMaster"),
          contentMd: trimmed,
          mentionSeatIds: mentions,
        });
        if (!isScopeOriginActive(get, origin)) return false;
        updateBoard(projectId, (board) => withPost(board, post));
        return true;
      } catch (error) {
        if (isScopeOriginActive(get, origin)) reportError(error);
        return false;
      }
    },

    createWhiteboardTask: async (projectId, title, descriptionMd = "", claimedBySeatId = null) => {
      if (!title.trim() || !guildBoardWritable(projectId)) return false;
      const origin = captureScopeOrigin(get);
      try {
        const task = await origin.client.createWhiteboardTask({
          projectId,
          title: title.trim(),
          descriptionMd,
          ...(claimedBySeatId ? { claimedBySeatId } : {}),
        });
        if (!isScopeOriginActive(get, origin)) return false;
        updateBoard(projectId, (board) => withTask(board, task));
        return true;
      } catch (error) {
        if (isScopeOriginActive(get, origin)) reportError(error);
        return false;
      }
    },

    updateWhiteboardTask: async (task, patch) => {
      if (!get().capabilities.whiteboardTaskTransition) {
        reportError(new DaemonClientError("SERVICE_UNAVAILABLE", translateCurrent("errors.unsupported", { operation: translateCurrent("whiteboard.pane.quests") })));
        return false;
      }
      if (!guildBoardWritable(task.projectId)) return false;
      const origin = captureScopeOrigin(get);
      try {
        const { expectedVersion, ...rest } = patch;
        const next = await origin.client.updateWhiteboardTask({
          taskId: task.taskId,
          expectedVersion: expectedVersion ?? task.version,
          ...rest,
        });
        if (!isScopeOriginActive(get, origin)) return false;
        updateBoard(task.projectId, (board) => withTask(board, next));
        return true;
      } catch (error) {
        if (isScopeOriginActive(get, origin)) {
          reportError(error);
          void get().refreshWhiteboard(task.projectId);
        }
        return false;
      }
    },

    deleteWhiteboardTask: async (task) => {
      if (!get().capabilities.whiteboardTaskTransition) {
        reportError(new DaemonClientError("SERVICE_UNAVAILABLE", translateCurrent("errors.unsupported", { operation: translateCurrent("whiteboard.pane.quests") })));
        return false;
      }
      if (!guildBoardWritable(task.projectId)) return false;
      const origin = captureScopeOrigin(get);
      try {
        await origin.client.deleteWhiteboardTask({
          taskId: task.taskId,
          expectedVersion: task.version,
        });
        if (!isScopeOriginActive(get, origin)) return false;
        updateBoard(task.projectId, (board) => ({
          ...board,
          tasks: board.tasks.filter((candidate) => candidate.taskId !== task.taskId),
        }));
        return true;
      } catch (error) {
        if (isScopeOriginActive(get, origin)) {
          reportError(error);
          void get().refreshWhiteboard(task.projectId);
        }
        return false;
      }
    },

    setArtifactPinned: async ({ projectId, artifactId }, pinned) => {
      const origin = captureScopeOrigin(get);
      const apply = (value: boolean, onlyFrom?: boolean): void =>
        updateBoard(projectId, (board) => ({
          ...board,
          artifacts: board.artifacts.map((item) =>
            item.artifactId === artifactId && (onlyFrom === undefined || (item.pinned ?? true) === onlyFrom) ? { ...item, pinned: value } : item,
          ),
        }));
      apply(pinned);
      try {
        await origin.client.setArtifactPinned(projectId, artifactId, pinned);
        return true;
      } catch (error) {
        if (isScopeOriginActive(get, origin)) {
          apply(!pinned, pinned);
          reportError(error);
        }
        return false;
      }
    },

    sendWhiteboardTasksToOwners: async (projectId, taskIds) => {
      if (!taskIds.length || !guildBoardWritable(projectId)) return null;
      const origin = captureScopeOrigin(get);
      try {
        const result = await origin.client.sendWhiteboardTasksToOwners({
          projectId,
          taskIds: [...taskIds],
        });
        if (!isScopeOriginActive(get, origin)) return null;
        if (result.sentTaskCount > 0) {
          void get().refreshWhiteboard(projectId);
        }
        return result;
      } catch (error) {
        if (isScopeOriginActive(get, origin)) reportError(error);
        return null;
      }
    },

    transitionWhiteboardTask: async (task, status, claimSeatId = null) => {
      if (!get().capabilities.whiteboardTaskTransition) {
        reportError(new DaemonClientError("SERVICE_UNAVAILABLE", translateCurrent("errors.unsupported", { operation: translateCurrent("whiteboard.pane.quests") })));
        return false;
      }
      const origin = captureScopeOrigin(get);
      try {
        const next = await origin.client.transitionWhiteboardTask({
          taskId: task.taskId,
          expectedVersion: task.version,
          status,
          claimSeatId,
        });
        if (!isScopeOriginActive(get, origin)) return false;
        updateBoard(task.projectId, (board) => withTask(board, next));
        return true;
      } catch (error) {
        if (isScopeOriginActive(get, origin)) {
          reportError(error);
          void get().refreshWhiteboard(task.projectId);
        }
        return false;
      }
    },

    pinUploadedArtifact: async (input) => {
      if (!guildBoardWritable(input.projectId)) return null;
      const origin = captureScopeOrigin(get);
      try {
        const artifact = await origin.client.pinUploadedArtifact(input);
        if (!isScopeOriginActive(get, origin)) return null;
        updateBoard(input.projectId, (board) => ({
          ...board,
          artifacts: [artifact, ...board.artifacts.filter((candidate) => candidate.artifactId !== artifact.artifactId)],
        }));
        void get().refreshWhiteboard(input.projectId);
        return artifact;
      } catch (error) {
        if (isScopeOriginActive(get, origin)) reportError(error);
        return null;
      }
    },
  };
}
