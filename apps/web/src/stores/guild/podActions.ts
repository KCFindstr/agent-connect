/** Project-Pod settings (collaboration, identity, budget caps) and Guild Whiteboard posts / quests. */
import type { ProjectId, ProjectPod, WhiteboardPost, WhiteboardTask } from "@acr/shared-types";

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
  toDaemonClientError,
} from "../../services";
import { findPod } from "../selectors";
import type { GuildGet, GuildSet, ScopeOrigin } from "./support";
import { captureScopeOrigin, isScopeOriginActive, projectSavingKey, reportError, settle, tryClaimWhiteboardApply, upsertBy } from "./support";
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

  return {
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

    setPodAllowMultipleWorkers: (projectId, allow) => {
      const origin = captureScopeOrigin(get);
      if (origin.epoch === null || get().snapshot === null) {
        reportError(new DaemonClientError("CONFLICT", "Cannot update project until an active daemon epoch is confirmed"));
        return Promise.resolve();
      }
      const expectedDaemonEpoch = origin.epoch;
      return enqueueProject(origin, projectId, () =>
        optimisticPod(
          projectId,
          { allowMultipleSeatsPerFamily: allow },
          (client) =>
            client
              .updateProject({
                projectId,
                allowMultipleSeatsPerFamily: allow,
                expectedDaemonEpoch,
              })
              .then(() => undefined),
          origin,
        ),
      );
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
      if (request.repoPath !== undefined && !capabilities.projectRepoPathEdit) {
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

    setProjectTrust: async (projectId, trusted, expectedRepoPath) => {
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
            if (expectedRepoPath !== undefined &&
                get().snapshot?.projects.find(({ id }) => id === projectId)?.repoPath !== expectedRepoPath) {
              throw new DaemonClientError("CONFLICT", "Project repository changed before workspace trust was updated");
            }
            const pod = await origin.client.setProjectTrust(projectId, trusted);
            if (!isScopeOriginActive(get, origin)) return null;
            const latest = get().snapshot;
            if (latest) {
              get().setSnapshot(patchPod(latest, pod.id, pod));
            }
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
            if (isScopeOriginActive(get, origin)) reportError(error);
            return null;
          }
        });
      } finally {
        adjustSaving(origin, projectId, -1);
      }
    },

    completeLocalPath: async (prefix) => {
      const origin = captureScopeOrigin(get);
      if (!origin.client.completeLocalPath) return [];
      try {
        const matches = await origin.client.completeLocalPath(prefix);
        return isScopeOriginActive(get, origin) ? matches : [];
      } catch {
        return [];
      }
    },

    refreshWhiteboard: async (projectId) => {
      const origin = captureScopeOrigin(get);
      const dispatchGen = nextResourceGen();
      try {
        const board = await origin.client.getWhiteboardSnapshot(projectId);
        if (!isScopeOriginActive(get, origin) || !tryClaimWhiteboardApply(projectId, dispatchGen)) return;
        set((state) => ({ whiteboardsByProject: { ...state.whiteboardsByProject, [projectId]: board } }));
      } catch (error) {
        if (isScopeOriginActive(get, origin)) reportError(error);
      }
    },

    postWhiteboardMessage: async (projectId, contentMd, mentionSeatIds) => {
      const trimmed = contentMd.trim();
      if (!trimmed || !guildBoardWritable(projectId)) return false;
      const { snapshot } = get();
      const origin = captureScopeOrigin(get);
      const mentions =
        mentionSeatIds ??
        parseMentions(trimmed, buildMentionDirectory(snapshot?.seats ?? [], snapshot?.projects ?? [])).map((seat) => seat.seatId);
      try {
        const post = await origin.client.postWhiteboardMessage({
          projectId,
          authorLabel: translateCurrent("chat.guildMaster"),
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

    createWhiteboardTask: async (projectId, title, descriptionMd = "") => {
      if (!title.trim() || !guildBoardWritable(projectId)) return false;
      const origin = captureScopeOrigin(get);
      try {
        const task = await origin.client.createWhiteboardTask({ projectId, title: title.trim(), descriptionMd });
        if (!isScopeOriginActive(get, origin)) return false;
        updateBoard(projectId, (board) => withTask(board, task));
        return true;
      } catch (error) {
        if (isScopeOriginActive(get, origin)) reportError(error);
        return false;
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
  };
}
