/** Build Mode: place / move / rotate, anchor orphaning to Project Storage, and undo / redo. */
import type { AxialRotation, TownObject } from "@acr/shared-types";

import type { BuildPlacementPreview } from "../../campus";
import { nextRot } from "../../campus/IsoMath";
import { translateCurrent } from "../../i18n";
import type { BuildEditRequest } from "../../services";
import { DaemonClientError, assertValidProjectName, isProjectAnchorKind, randomId } from "../../services";
import { pushToast } from "../../ui";
import type { GuildGet, GuildSet } from "./support";
import { getClient, reportError } from "./support";
import type { GuildBuildActions } from "./types";

function assertAxialRot(rot: number): AxialRotation {
  if (!Number.isInteger(rot) || rot < 0 || rot > 3) {
    throw new DaemonClientError("INVALID_INPUT", `rotation must be an integer in 0..=3, got ${String(rot)}`);
  }
  return rot as AxialRotation;
}

function rugSpanMetadata(preview: BuildPlacementPreview): Record<string, unknown> {
  if (preview.stationKind !== "rug_pod" || preview.cells.length === 0) return {};
  let minGx = Infinity;
  let maxGx = -Infinity;
  let minGz = Infinity;
  let maxGz = -Infinity;
  for (const cell of preview.cells) {
    if (cell.gx < minGx) minGx = cell.gx;
    if (cell.gx > maxGx) maxGx = cell.gx;
    if (cell.gz < minGz) minGz = cell.gz;
    if (cell.gz > maxGz) maxGz = cell.gz;
  }
  const spanX = maxGx - minGx + 1;
  const spanZ = maxGz - minGz + 1;
  // Store rot-0 (w, h) so quarter-turn swaps (rot 1 / 3) reproduce the exact placed footprint.
  const quarterTurn = preview.rot % 2 === 1;
  return { w: quarterTurn ? spanZ : spanX, h: quarterTurn ? spanX : spanZ };
}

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

  /** Apply an edit and record it; post-commit snapshot refresh errors never report the committed edit as failed (P2 #7). */
  const applyEdit = async (edit: BuildEditRequest, keepRedo = false): Promise<boolean> => {
    if (!get().capabilities.buildEdit) return unsupported("build.title");
    try {
      if (edit.kind === "place_object") assertAxialRot(edit.object.rot);
      else if (edit.kind === "move_object") assertAxialRot(edit.rot);
      const undo = await getClient().applyBuildEdit(edit);
      set((state) => ({
        buildHistory: [...state.buildHistory, { edit, undo }],
        redoStack: keepRedo ? state.redoStack : [],
      }));
    } catch (error) {
      reportError(error);
      return false;
    }
    try {
      await refreshSnapshot();
    } catch (error) {
      // Edit is already committed on the daemon; surface refresh warning without rolling back success.
      reportError(error);
    }
    return true;
  };

  const findObject = (objectId: string): TownObject | null =>
    get().snapshot?.objects.find((object) => object.id === objectId) ?? null;

  return {
    placeOrMoveObject: async (preview) => {
      if (!preview.valid) return false;
      const rot = assertAxialRot(preview.rot);
      const edit: BuildEditRequest = preview.movingObjectId
        ? { kind: "move_object", objectId: preview.movingObjectId, gx: preview.gx, gz: preview.gz, rot }
        : {
            kind: "place_object",
            object: {
              id: randomId("obj"),
              kind: preview.stationKind,
              assetId: preview.assetId,
              gx: preview.gx,
              gz: preview.gz,
              rot,
              projectId: preview.snappedProjectId,
              metadata: rugSpanMetadata(preview),
            },
          };
      return applyEdit(edit);
    },

    foundProjectPod: async (draft, preview, draftId?: string | null) => {
      if (!preview.valid || !isProjectAnchorKind(preview.stationKind)) return null;
      const { capabilities } = get();
      if (!capabilities.podCreation || !capabilities.buildEdit) {
        unsupported("projectSetup.title");
        return null;
      }
      const stableDraftId = draftId ?? randomId("found");
      try {
        const rot = assertAxialRot(preview.rot);
        const retryEntry = get().pendingFoundedPod;
        // Key retries by the stable founding draft ID so repositioning to another tile reuses the created pod (P2 #4).
        let pod = retryEntry && retryEntry.draftId === stableDraftId ? retryEntry.pod : null;
        if (!pod) {
          assertValidProjectName(draft.name);
          pod = await getClient().createProjectPod(draft);
          set({ pendingFoundedPod: { draftId: stableDraftId, pod } });
        }
        const placed = await applyEdit({
          kind: "place_object",
          object: {
            id: randomId("obj"),
            kind: preview.stationKind,
            assetId: preview.assetId,
            gx: preview.gx,
            gz: preview.gz,
            rot,
            projectId: pod.id,
            metadata: {
              ...rugSpanMetadata(preview),
              label: translateCurrent(preview.stationKind === "rug_pod" ? "projectSetup.carpetLabel" : "projectSetup.deskLabel", { name: pod.name }),
            },
          },
        });
        if (!placed) {
          // The pod exists but has no anchor: retain `pendingFoundedPod` so retrying (even at a new tile) reuses it.
          await refreshSnapshot().catch(() => undefined);
          pushToast({
            tone: "warning",
            title: translateCurrent("projectSetup.deskFailed", { name: pod.name }),
            message: translateCurrent("projectSetup.deskFailedHint"),
          });
          return { pod, placed: false };
        }
        set({ pendingFoundedPod: null });
        void get().refreshWhiteboard(pod.id);
        pushToast({ tone: "success", title: translateCurrent("projectSetup.founded", { name: pod.name }) });
        return { pod, placed: true };
      } catch (error) {
        reportError(error);
        return null;
      }
    },

    abandonPendingFounding: () => set({ pendingFoundedPod: null }),

    rotateObject: async (objectId) => {
      const object = findObject(objectId);
      if (!object) return;
      await applyEdit({ kind: "move_object", objectId, gx: object.gx, gz: object.gz, rot: nextRot(object.rot) });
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
