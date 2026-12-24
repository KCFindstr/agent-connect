/**
 * Session-scoped store preserving Guild Whiteboard UI state, pending submit flags, draft
 * generations, and unsaved quest/comms drafts across Workbench tab switches.
 */
import type { ProjectId, SeatId, WhiteboardTask, WhiteboardTaskStatus } from "@acr/shared-types";
import { create } from "zustand";
import { ALL_TASK_STATUSES } from "./whiteboardMeta";

export type WhiteboardPaneTab = "comms" | "quests" | "artifacts";
/** Comms feed view: `notices` is the guild channel's notice posts, which `guild` leaves out. */
export type WhiteboardChannelFilter = "all" | "guild" | "notices" | "native";
export type QuestStatusFilterItem = "all" | WhiteboardTaskStatus;
/** Selected quest statuses (empty array means "all" active non-archived quests). */
export type QuestStatusSelection = readonly WhiteboardTaskStatus[];
export type QuestAssigneeFilter = "all" | "unassigned" | string;

/** Multi-select status pill toggle: "all" clears selection; toggling off the last item returns to "all". */
export function toggleQuestStatusSelection(
  current: QuestStatusSelection,
  clicked: QuestStatusFilterItem,
): WhiteboardTaskStatus[] {
  if (clicked === "all") return [];
  const next = new Set(current);
  if (next.has(clicked)) next.delete(clicked);
  else next.add(clicked);
  if (next.size === 0) return [];
  return ALL_TASK_STATUSES.filter((status) => next.has(status));
}

export interface ChecklistUiDraft {
  selectedStatuses: WhiteboardTaskStatus[];
  assigneeFilter: QuestAssigneeFilter;
  query: string;
  composing: boolean;
  selectedIds: string[];
}

export interface CommsDraft {
  text: string;
  revision: number;
  sending: boolean;
}

export interface NewQuestDraft {
  title: string;
  description: string;
  assignee: SeatId | null;
  revision: number;
  saving: boolean;
}

export interface TaskEditDraft {
  title: string;
  description: string;
  baseTitle: string;
  baseDescription: string;
  baseVersion: number;
  revision: number;
  saving: boolean;
}

export type TaskEditSavePlan =
  | { kind: "noop" }
  | { kind: "conflict"; remoteVersion: number; remoteTitleChanged: boolean; remoteDescChanged: boolean }
  | {
      kind: "save";
      expectedVersion: number;
      patch: { title?: string; descriptionMd?: string };
    };

/**
 * Compares an inline quest draft against both its captured edit baseline and the latest server task:
 * - Only submits fields actually edited by the user (so untouched fields never overwrite peer edits).
 * - Flags an explicit conflict if another actor edited a field that the user also modified.
 */
export function buildTaskEditSavePlan(
  task: Pick<WhiteboardTask, "title" | "descriptionMd" | "version">,
  draft: TaskEditDraft,
): TaskEditSavePlan {
  const nextTitle = draft.title.trim();
  const nextDesc = draft.description.trim();
  const titleDirty = nextTitle !== draft.baseTitle;
  const descDirty = nextDesc !== draft.baseDescription;
  if (!titleDirty && !descDirty) return { kind: "noop" };

  const remoteTitleChanged = task.title !== draft.baseTitle;
  const remoteDescChanged = task.descriptionMd !== draft.baseDescription;
  const titleConflict = remoteTitleChanged && titleDirty && task.title !== nextTitle;
  const descConflict = remoteDescChanged && descDirty && task.descriptionMd !== nextDesc;
  if (titleConflict || descConflict) {
    return {
      kind: "conflict",
      remoteVersion: task.version,
      remoteTitleChanged,
      remoteDescChanged,
    };
  }

  const patch: { title?: string; descriptionMd?: string } = {};
  if (titleDirty && nextTitle !== task.title) patch.title = nextTitle;
  if (descDirty && nextDesc !== task.descriptionMd) patch.descriptionMd = nextDesc;
  if (patch.title === undefined && patch.descriptionMd === undefined) {
    return { kind: "noop" };
  }

  // If the server stayed on the exact baseline version, lock against `baseVersion`; if the server
  // only moved because of a non-overlapping field (e.g. status/assignee or the untouched text field),
  // lock against `task.version` while submitting ONLY the non-overlapping dirty field(s).
  const expectedVersion = task.version === draft.baseVersion ? draft.baseVersion : task.version;
  return { kind: "save", expectedVersion, patch };
}

export const DEFAULT_CHECKLIST_UI: Readonly<ChecklistUiDraft> = Object.freeze({
  selectedStatuses: [],
  assigneeFilter: "all",
  query: "",
  composing: false,
  selectedIds: [],
});

export const DEFAULT_COMMS_DRAFT: Readonly<CommsDraft> = Object.freeze({
  text: "",
  revision: 0,
  sending: false,
});

export const DEFAULT_NEW_QUEST_DRAFT: Readonly<NewQuestDraft> = Object.freeze({
  title: "",
  description: "",
  assignee: null,
  revision: 0,
  saving: false,
});

interface WhiteboardDraftsState {
  paneByPod: Record<ProjectId, WhiteboardPaneTab>;
  commsFilterByPod: Record<ProjectId, WhiteboardChannelFilter>;
  commsByPod: Record<ProjectId, CommsDraft>;
  checklistByPod: Record<ProjectId, ChecklistUiDraft>;
  newQuestByPod: Record<ProjectId, NewQuestDraft>;
  taskEditById: Record<string, TaskEditDraft>;

  setPane: (podId: ProjectId, pane: WhiteboardPaneTab) => void;
  setCommsFilter: (podId: ProjectId, filter: WhiteboardChannelFilter) => void;
  setCommsDraft: (podId: ProjectId, text: string) => void;
  beginCommsSend: (podId: ProjectId) => number | null;
  finishCommsSend: (podId: ProjectId, submittedRevision: number, succeeded: boolean) => boolean;
  patchChecklist: (podId: ProjectId, patch: Partial<ChecklistUiDraft>) => void;
  setSelectedIds: (podId: ProjectId, updater: (prev: readonly string[]) => string[]) => void;
  patchNewQuest: (podId: ProjectId, patch: Partial<Pick<NewQuestDraft, "title" | "description" | "assignee">>) => void;
  beginNewQuestSave: (podId: ProjectId) => number | null;
  finishNewQuestSave: (podId: ProjectId, submittedRevision: number, succeeded: boolean) => boolean;
  clearNewQuest: (podId: ProjectId) => void;
  startTaskEdit: (task: Pick<WhiteboardTask, "taskId" | "title" | "descriptionMd" | "version">) => void;
  patchTaskEdit: (taskId: string, patch: Partial<Pick<TaskEditDraft, "title" | "description">>) => void;
  rebaseTaskEdit: (
    task: Pick<WhiteboardTask, "taskId" | "title" | "descriptionMd" | "version">,
    mode: "reload" | "keepDraft",
  ) => void;
  beginTaskEditSave: (taskId: string) => number | null;
  finishTaskEditSave: (
    taskId: string,
    submittedRevision: number,
    succeeded: boolean,
    savedBaseline?: { title?: string; description?: string; version?: number },
  ) => boolean;
  clearTaskEdit: (taskId: string) => void;
  resetAll: () => void;
}

const EMPTY_STATE = {
  paneByPod: {} as Record<ProjectId, WhiteboardPaneTab>,
  commsFilterByPod: {} as Record<ProjectId, WhiteboardChannelFilter>,
  commsByPod: {} as Record<ProjectId, CommsDraft>,
  checklistByPod: {} as Record<ProjectId, ChecklistUiDraft>,
  newQuestByPod: {} as Record<ProjectId, NewQuestDraft>,
  taskEditById: {} as Record<string, TaskEditDraft>,
};

export const useWhiteboardDraftStore = create<WhiteboardDraftsState>()((set, get) => ({
  ...EMPTY_STATE,

  setPane: (podId, pane) =>
    set((state) => (state.paneByPod[podId] === pane ? state : { paneByPod: { ...state.paneByPod, [podId]: pane } })),

  setCommsFilter: (podId, filter) =>
    set((state) =>
      state.commsFilterByPod[podId] === filter
        ? state
        : { commsFilterByPod: { ...state.commsFilterByPod, [podId]: filter } },
    ),

  setCommsDraft: (podId, text) =>
    set((state) => {
      const prev = state.commsByPod[podId] ?? DEFAULT_COMMS_DRAFT;
      if (prev.text === text) return state;
      return {
        commsByPod: {
          ...state.commsByPod,
          [podId]: { ...prev, text, revision: prev.revision + 1 },
        },
      };
    }),

  beginCommsSend: (podId) => {
    const prev = get().commsByPod[podId] ?? DEFAULT_COMMS_DRAFT;
    if (prev.sending) return null;
    set((state) => {
      const cur = state.commsByPod[podId] ?? DEFAULT_COMMS_DRAFT;
      return {
        commsByPod: {
          ...state.commsByPod,
          [podId]: { ...cur, sending: true },
        },
      };
    });
    return prev.revision;
  },

  finishCommsSend: (podId, submittedRevision, succeeded) => {
    let cleared = false;
    set((state) => {
      const cur = state.commsByPod[podId] ?? DEFAULT_COMMS_DRAFT;
      if (succeeded && cur.revision === submittedRevision) {
        cleared = true;
        return {
          commsByPod: {
            ...state.commsByPod,
            [podId]: { text: "", revision: cur.revision + 1, sending: false },
          },
        };
      }
      return {
        commsByPod: {
          ...state.commsByPod,
          [podId]: { ...cur, sending: false },
        },
      };
    });
    return cleared;
  },

  patchChecklist: (podId, patch) =>
    set((state) => {
      const prev = state.checklistByPod[podId] ?? DEFAULT_CHECKLIST_UI;
      return {
        checklistByPod: {
          ...state.checklistByPod,
          [podId]: { ...prev, ...patch },
        },
      };
    }),

  setSelectedIds: (podId, updater) =>
    set((state) => {
      const prev = state.checklistByPod[podId] ?? DEFAULT_CHECKLIST_UI;
      const nextIds = updater(prev.selectedIds);
      if (
        nextIds.length === prev.selectedIds.length &&
        nextIds.every((id, idx) => id === prev.selectedIds[idx])
      ) {
        return state;
      }
      return {
        checklistByPod: {
          ...state.checklistByPod,
          [podId]: { ...prev, selectedIds: nextIds },
        },
      };
    }),

  patchNewQuest: (podId, patch) =>
    set((state) => {
      const prev = state.newQuestByPod[podId] ?? DEFAULT_NEW_QUEST_DRAFT;
      return {
        newQuestByPod: {
          ...state.newQuestByPod,
          [podId]: { ...prev, ...patch, revision: prev.revision + 1 },
        },
      };
    }),

  beginNewQuestSave: (podId) => {
    const prev = get().newQuestByPod[podId] ?? DEFAULT_NEW_QUEST_DRAFT;
    if (prev.saving) return null;
    set((state) => {
      const cur = state.newQuestByPod[podId] ?? DEFAULT_NEW_QUEST_DRAFT;
      return {
        newQuestByPod: {
          ...state.newQuestByPod,
          [podId]: { ...cur, saving: true },
        },
      };
    });
    return prev.revision;
  },

  finishNewQuestSave: (podId, submittedRevision, succeeded) => {
    let cleared = false;
    set((state) => {
      const cur = state.newQuestByPod[podId];
      if (!cur) return state;
      if (succeeded && cur.revision === submittedRevision) {
        cleared = true;
        const next = { ...state.newQuestByPod };
        delete next[podId];
        return { newQuestByPod: next };
      }
      return {
        newQuestByPod: {
          ...state.newQuestByPod,
          [podId]: { ...cur, saving: false },
        },
      };
    });
    return cleared;
  },

  clearNewQuest: (podId) =>
    set((state) => {
      if (!(podId in state.newQuestByPod)) return state;
      const next = { ...state.newQuestByPod };
      delete next[podId];
      return { newQuestByPod: next };
    }),

  startTaskEdit: (task) =>
    set((state) => ({
      taskEditById: {
        ...state.taskEditById,
        [task.taskId]: {
          title: task.title,
          description: task.descriptionMd,
          baseTitle: task.title,
          baseDescription: task.descriptionMd,
          baseVersion: task.version,
          revision: 0,
          saving: false,
        },
      },
    })),

  patchTaskEdit: (taskId, patch) =>
    set((state) => {
      const prev = state.taskEditById[taskId];
      if (!prev) return state;
      return {
        taskEditById: {
          ...state.taskEditById,
          [taskId]: { ...prev, ...patch, revision: prev.revision + 1 },
        },
      };
    }),

  rebaseTaskEdit: (task, mode) =>
    set((state) => {
      const prev = state.taskEditById[task.taskId];
      if (!prev) return state;
      if (mode === "reload") {
        return {
          taskEditById: {
            ...state.taskEditById,
            [task.taskId]: {
              ...prev,
              title: task.title,
              description: task.descriptionMd,
              baseTitle: task.title,
              baseDescription: task.descriptionMd,
              baseVersion: task.version,
              revision: prev.revision + 1,
            },
          },
        };
      }
      const titleDirty = prev.title.trim() !== prev.baseTitle;
      const descDirty = prev.description.trim() !== prev.baseDescription;
      return {
        taskEditById: {
          ...state.taskEditById,
          [task.taskId]: {
            ...prev,
            // Preserve only locally edited fields; adopt the latest remote value for untouched fields
            // so updating the baseline never turns an untouched stale field into a dirty overwrite.
            title: titleDirty ? prev.title : task.title,
            description: descDirty ? prev.description : task.descriptionMd,
            baseTitle: task.title,
            baseDescription: task.descriptionMd,
            baseVersion: task.version,
            revision: prev.revision + 1,
          },
        },
      };
    }),

  beginTaskEditSave: (taskId) => {
    const prev = get().taskEditById[taskId];
    if (!prev || prev.saving) return null;
    set((state) => {
      const cur = state.taskEditById[taskId];
      if (!cur) return state;
      return {
        taskEditById: {
          ...state.taskEditById,
          [taskId]: { ...cur, saving: true },
        },
      };
    });
    return prev.revision;
  },

  finishTaskEditSave: (taskId, submittedRevision, succeeded, savedBaseline) => {
    let cleared = false;
    set((state) => {
      const cur = state.taskEditById[taskId];
      if (!cur) return state;
      if (succeeded && cur.revision === submittedRevision) {
        cleared = true;
        const next = { ...state.taskEditById };
        delete next[taskId];
        return { taskEditById: next };
      }
      return {
        taskEditById: {
          ...state.taskEditById,
          [taskId]: {
            ...cur,
            saving: false,
            ...(succeeded && savedBaseline
              ? {
                  baseTitle: savedBaseline.title ?? cur.baseTitle,
                  baseDescription: savedBaseline.description ?? cur.baseDescription,
                  baseVersion: savedBaseline.version ?? cur.baseVersion,
                }
              : {}),
          },
        },
      };
    });
    return cleared;
  },

  clearTaskEdit: (taskId) =>
    set((state) => {
      if (!(taskId in state.taskEditById)) return state;
      const next = { ...state.taskEditById };
      delete next[taskId];
      return { taskEditById: next };
    }),

  resetAll: () => set({ ...EMPTY_STATE }),
}));

export function whiteboardPostAuthorSeatId(post: {
  channel: "guild" | "native_projection";
  authorSeatId: string | null;
  sourceInstanceId?: string | null;
}): string | null {
  return post.authorSeatId ?? (post.channel === "native_projection" ? (post.sourceInstanceId ?? null) : null);
}

export function whiteboardPostAuthorDisplay(
  post: {
    channel: "guild" | "native_projection";
    authorSeatId: string | null;
    authorLabel: string;
  },
  preferredUserName: string,
): string {
  const customUser = preferredUserName.trim();
  if (post.channel !== "native_projection" && post.authorSeatId === null && customUser) {
    return customUser;
  }
  return post.authorLabel;
}
