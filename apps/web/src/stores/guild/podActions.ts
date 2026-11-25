/** Project-Pod collaboration settings and Guild Whiteboard posts / quests. */
import type { ProjectId, ProjectPod, WhiteboardPost, WhiteboardTask } from "@agc/shared-types";

import { translateCurrent } from "../../i18n";
import type { WhiteboardSnapshot } from "../../services";
import { DaemonClientError, buildMentionDirectory, parseMentions, patchPod } from "../../services";
import { findPod } from "../selectors";
import type { GuildGet, GuildSet } from "./support";
import { getClient, reportError, upsertBy } from "./support";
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
  const updateBoard = (projectId: string, update: (board: WhiteboardSnapshot) => WhiteboardSnapshot): void =>
    set((state) => {
      const board = state.whiteboardsByProject[projectId];
      return board ? { whiteboardsByProject: { ...state.whiteboardsByProject, [projectId]: update(board) } } : {};
    });

  /** Field-scoped optimistic pod patch (restores only owned fields still holding the optimistic value). */
  const optimisticPod = async <K extends keyof ProjectPod>(
    projectId: ProjectId,
    fields: Pick<ProjectPod, K>,
    call: () => Promise<void>,
  ): Promise<void> => {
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
      await call();
    } catch (error) {
      const current = get().snapshot;
      const now = findPod(current, projectId);
      if (current && now) {
        const restore: Partial<ProjectPod> = {};
        for (const key of keys) if (Object.is(now[key], fields[key])) restore[key] = previous[key];
        if (Object.keys(restore).length > 0) set({ snapshot: patchPod(current, projectId, restore) });
      }
      reportError(error);
    }
  };

  /** Native Team pods are a read-only Native Board View: no Guild posts or Guild quests. */
  const guildBoardWritable = (projectId: ProjectId): boolean => {
    if (findPod(get().snapshot, projectId)?.collaborationMode !== "native_team") return true;
    reportError(new DaemonClientError("POLICY_DENIED", translateCurrent("whiteboard.nativeBanner.readOnly")));
    return false;
  };

  return {
    setPodCollaborationMode: (projectId, mode) =>
      optimisticPod(projectId, { collaborationMode: mode }, () => getClient().setPodCollaborationMode(projectId, mode)),

    setPodAllowMultipleWorkers: (projectId, allow) =>
      optimisticPod(projectId, { allowMultipleSeatsPerFamily: allow }, () => getClient().setPodAllowMultipleSeats(projectId, allow)),

    refreshWhiteboard: async (projectId) => {
      try {
        const board = await getClient().getWhiteboardSnapshot(projectId);
        set((state) => ({ whiteboardsByProject: { ...state.whiteboardsByProject, [projectId]: board } }));
      } catch (error) {
        reportError(error);
      }
    },

    postWhiteboardMessage: async (projectId, contentMd, mentionSeatIds) => {
      const trimmed = contentMd.trim();
      if (!trimmed || !guildBoardWritable(projectId)) return false;
      const { snapshot } = get();
      const mentions =
        mentionSeatIds ??
        parseMentions(trimmed, buildMentionDirectory(snapshot?.seats ?? [], snapshot?.projects ?? [])).map((seat) => seat.seatId);
      try {
        const post = await getClient().postWhiteboardMessage({
          projectId,
          authorLabel: translateCurrent("chat.guildMaster"),
          contentMd: trimmed,
          mentionSeatIds: mentions,
        });
        updateBoard(projectId, (board) => withPost(board, post));
        return true;
      } catch (error) {
        reportError(error);
        return false;
      }
    },

    createWhiteboardTask: async (projectId, title, descriptionMd = "") => {
      if (!title.trim() || !guildBoardWritable(projectId)) return false;
      try {
        const task = await getClient().createWhiteboardTask({ projectId, title: title.trim(), descriptionMd });
        updateBoard(projectId, (board) => withTask(board, task));
        return true;
      } catch (error) {
        reportError(error);
        return false;
      }
    },

    transitionWhiteboardTask: async (task, status, claimSeatId = null) => {
      if (!get().capabilities.whiteboardTaskTransition) {
        reportError(new DaemonClientError("SERVICE_UNAVAILABLE", translateCurrent("errors.unsupported", { operation: translateCurrent("whiteboard.pane.quests") })));
        return false;
      }
      try {
        const next = await getClient().transitionWhiteboardTask({
          taskId: task.taskId,
          expectedVersion: task.version,
          status,
          claimSeatId,
        });
        updateBoard(task.projectId, (board) => withTask(board, next));
        return true;
      } catch (error) {
        reportError(error);
        void get().refreshWhiteboard(task.projectId);
        return false;
      }
    },
  };
}
