/** Sandbox Build Mode: applies an edit to the demo world with the shared edit rules and keeps what undo needs. */
import type { ProjectId } from "@acr/shared-types";

import { projectBuildEdit } from "../buildProjection";
import type { BuildEditRequest, BuildUndoEntry } from "../types";
import type { DemoWorld } from "./world";

export function applyDemoBuildEdit(
  world: DemoWorld,
  edit: BuildEditRequest,
  restoreOrphanedAt?: Readonly<Record<ProjectId, string | null>>,
): BuildUndoEntry {
  const beforeOrphaned: Record<ProjectId, string | null> = {};
  for (const pod of world.snapshot.projects) beforeOrphaned[pod.id] = pod.orphanedAt;
  const { snapshot, undo } = projectBuildEdit(world.snapshot, edit);
  const nextSnapshot = restoreOrphanedAt
    ? {
        ...snapshot,
        projects: snapshot.projects.map((pod) =>
          Object.prototype.hasOwnProperty.call(restoreOrphanedAt, pod.id)
            ? { ...pod, orphanedAt: restoreOrphanedAt[pod.id] ?? null }
            : pod,
        ),
      }
    : snapshot;
  world.snapshot = nextSnapshot;
  if (!restoreOrphanedAt) {
    world.undoOrphanedSnapshots.set(undo.undoId, beforeOrphaned);
  }
  return undo;
}
