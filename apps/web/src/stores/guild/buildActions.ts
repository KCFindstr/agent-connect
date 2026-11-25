/** Build Mode: place / move / rotate, desk orphaning to Project Storage, and undo / redo. */
import type { TownObject } from "@agc/shared-types";

import { translateCurrent } from "../../i18n";
import type { BuildEditRequest } from "../../services";
import { DaemonClientError, randomId } from "../../services";
import { pushToast } from "../../ui";
import type { GuildGet, GuildSet } from "./support";
import { getClient, reportError } from "./support";
import type { GuildBuildActions } from "./types";

function lastIndexWhere<T>(items: readonly T[], predicate: (item: T) => boolean): number {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item !== undefined && predicate(item)) return index;
  }
  return -1;
}

export function createBuildActions(set: GuildSet, get: GuildGet): GuildBuildActions {
  const refreshSnapshot = async (): Promise<void> => {
    get().setSnapshot(await getClient().getCampusSnapshot());
  };

  const unsupported = (operationKey: "build.title" | "projectSetup.title"): false => {
    reportError(new DaemonClientError("SERVICE_UNAVAILABLE", translateCurrent("errors.unsupported", { operation: translateCurrent(operationKey) })));
    return false;
  };

  /** Apply an edit and record it; `keepRedo` preserves the redo stack while redoing. */
  const applyEdit = async (edit: BuildEditRequest, keepRedo = false): Promise<boolean> => {
    if (!get().capabilities.buildEdit) return unsupported("build.title");
    try {
      const undo = await getClient().applyBuildEdit(edit);
      set((state) => ({
        buildHistory: [...state.buildHistory, { edit, undo }],
        redoStack: keepRedo ? state.redoStack : [],
      }));
      await refreshSnapshot();
      return true;
    } catch (error) {
      reportError(error);
      return false;
    }
  };

  const findObject = (objectId: string): TownObject | null =>
    get().snapshot?.objects.find((object) => object.id === objectId) ?? null;

  return {
    placeOrMoveObject: async (preview) => {
      if (!preview.valid) return false;
      const edit: BuildEditRequest = preview.movingObjectId
        ? { kind: "move_object", objectId: preview.movingObjectId, gx: preview.gx, gz: preview.gz, rot: preview.rot }
        : {
            kind: "place_object",
            object: {
              id: randomId("obj"),
              kind: preview.stationKind,
              assetId: preview.assetId,
              gx: preview.gx,
              gz: preview.gz,
              rot: preview.rot,
              projectId: preview.snappedProjectId,
              metadata: {},
            },
          };
      return applyEdit(edit);
    },

    foundProjectPod: async (draft, preview) => {
      if (!preview.valid || preview.stationKind !== "coding_desk") return null;
      const { capabilities } = get();
      if (!capabilities.podCreation || !capabilities.buildEdit) {
        unsupported("projectSetup.title");
        return null;
      }
      try {
        const pod = await getClient().createProjectPod(draft);
        const placed = await applyEdit({
          kind: "place_object",
          object: {
            id: randomId("obj"),
            kind: "coding_desk",
            assetId: preview.assetId,
            gx: preview.gx,
            gz: preview.gz,
            rot: preview.rot,
            projectId: pod.id,
            metadata: { label: translateCurrent("projectSetup.deskLabel", { name: pod.name }) },
          },
        });
        if (!placed) {
          // The pod exists but has no desk: never report success — it waits in Project Storage.
          await refreshSnapshot().catch(() => undefined);
          pushToast({
            tone: "warning",
            title: translateCurrent("projectSetup.deskFailed", { name: pod.name }),
            message: translateCurrent("projectSetup.deskFailedHint"),
          });
          return null;
        }
        void get().refreshWhiteboard(pod.id);
        pushToast({ tone: "success", title: translateCurrent("projectSetup.founded", { name: pod.name }) });
        return pod;
      } catch (error) {
        reportError(error);
        return null;
      }
    },

    rotateObject: async (objectId) => {
      const object = findObject(objectId);
      if (!object) return;
      await applyEdit({ kind: "move_object", objectId, gx: object.gx, gz: object.gz, rot: (object.rot + 1) % 4 });
    },

    orphanDesk: async (objectId) => {
      const object = findObject(objectId);
      if (!object) return;
      const ok = await applyEdit({ kind: "remove_object", objectId });
      const pod = get().orphanedProjects.find((candidate) => candidate.id === object.projectId);
      if (ok && pod) {
        pushToast({ tone: "info", title: translateCurrent("build.storage.title"), message: translateCurrent("build.storage.moved", { name: pod.name }) });
      }
    },

    restoreProjectFromStorage: async (projectId, deskObjectId) => {
      await applyEdit({ kind: "restore_orphaned_project", projectId, deskObjectId });
    },

    undoBuild: async () => {
      if (!get().capabilities.buildEdit) {
        unsupported("build.title");
        return;
      }
      try {
        const undone = await getClient().undoBuildEdit();
        if (undone) {
          set((state) => {
            const index = lastIndexWhere(state.buildHistory, (entry) => entry.undo.undoId === undone.undoId);
            const entry = index >= 0 ? state.buildHistory[index] : undefined;
            return {
              buildHistory: index >= 0 ? state.buildHistory.filter((_, i) => i !== index) : state.buildHistory,
              redoStack: entry ? [...state.redoStack, entry.edit] : state.redoStack,
            };
          });
        }
        await refreshSnapshot();
      } catch (error) {
        reportError(error);
      }
    },

    redoBuild: async () => {
      const edit = get().redoStack.at(-1);
      if (!edit) return;
      set((state) => ({ redoStack: state.redoStack.slice(0, -1) }));
      const ok = await applyEdit(edit, true);
      if (!ok) set((state) => ({ redoStack: [...state.redoStack, edit] }));
    },
  };
}
