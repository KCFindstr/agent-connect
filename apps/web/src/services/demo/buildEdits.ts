/**
 * Sandbox Build-Mode reducer mirroring `acr_core::sqlite::world`: every edit returns its inverse.
 * Coding desks and Project Carpets (`rug_pod`) both anchor a pod: removing its last anchor orphans the
 * project to Project Storage (never deletes it); restoring attaches it onto an existing anchor.
 */
import type { AxialRotation, CampusSnapshot, ObjectId, ProjectId, TownObject, TownTile } from "@acr/shared-types";

import { DaemonClientError } from "../errors";
import { isProjectAnchorKind } from "../projectWorkspaces";
import { randomId } from "../requestId";
import type { BuildEditRequest, BuildUndoEntry } from "../types";
import { nowIso } from "./constants";
import type { DemoWorld } from "./world";

const MAX_BATCH_EDITS = 256;
const MAX_BATCH_LABEL_LEN = 120;
/** Matches Rust `world.rs::is_forbidden_line_or_control_char` (Unicode Cc controls + U+2028/U+2029). */
const FORBIDDEN_LABEL_CHAR_RE = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/;
/** Matches Rust `char::is_whitespace` (Unicode `White_Space` property, excluding U+FEFF). */
const RUST_WHITESPACE_TRIM_RE = /^\p{White_Space}+|\p{White_Space}+$/gu;

function hasIsolatedSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      } else {
        return true;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function rustTrim(value: string): string {
  return value.replace(RUST_WHITESPACE_TRIM_RE, "");
}

function assertBatchLabel(label: string): string {
  if (hasIsolatedSurrogate(label) || FORBIDDEN_LABEL_CHAR_RE.test(label)) {
    throw new DaemonClientError(
      "INVALID_INPUT",
      `batch label must be 1..=${MAX_BATCH_LABEL_LEN} single-line non-control characters`,
    );
  }
  const trimmed = rustTrim(label);
  const scalarCount = Array.from(trimmed).length;
  if (scalarCount === 0 || scalarCount > MAX_BATCH_LABEL_LEN) {
    throw new DaemonClientError(
      "INVALID_INPUT",
      `batch label must be 1..=${MAX_BATCH_LABEL_LEN} single-line non-control characters`,
    );
  }
  return trimmed;
}

function undoBatchLabel(label: string): string {
  const scalars = Array.from(`Undo ${label}`);
  return scalars.length <= MAX_BATCH_LABEL_LEN
    ? scalars.join("")
    : scalars.slice(0, MAX_BATCH_LABEL_LEN).join("");
}

function assertAxialRotation(rot: number): AxialRotation {
  if (!Number.isInteger(rot) || rot < 0 || rot > 3) {
    throw new DaemonClientError("INVALID_INPUT", `rotation must be an integer in 0..=3, got ${String(rot)}`);
  }
  return rot as AxialRotation;
}

function reconcileProjectAnchors(snapshot: CampusSnapshot, projectIds: readonly ProjectId[]): CampusSnapshot {
  const affected = new Set(projectIds);
  if (affected.size === 0) return snapshot;
  return {
    ...snapshot,
    projects: snapshot.projects.map((pod) => {
      if (!affected.has(pod.id)) return pod;
      const hasAnchor = snapshot.objects.some((object) => object.projectId === pod.id && isProjectAnchorKind(object.kind));
      if (hasAnchor) return pod.orphanedAt === null ? pod : { ...pod, orphanedAt: null };
      return pod.orphanedAt !== null ? pod : { ...pod, orphanedAt: nowIso() };
    }),
  };
}

function entry(description: string, inverse: BuildEditRequest): BuildUndoEntry {
  return { undoId: randomId("undo"), description, inverse, createdAt: nowIso() };
}

function requireObject(snapshot: CampusSnapshot, objectId: ObjectId): TownObject {
  const object = snapshot.objects.find((candidate) => candidate.id === objectId);
  if (!object) throw new DaemonClientError("NOT_FOUND", `town_object \`${objectId}\``);
  return object;
}

function requireProjectAnchor(snapshot: CampusSnapshot, objectId: ObjectId): TownObject {
  const anchor = requireObject(snapshot, objectId);
  if (!isProjectAnchorKind(anchor.kind)) {
    throw new DaemonClientError("INVALID_INPUT", `object \`${objectId}\` is \`${anchor.kind}\`, not \`coding_desk\` or \`rug_pod\``);
  }
  return anchor;
}

function tileAt(snapshot: CampusSnapshot, gx: number, gz: number): TownTile | undefined {
  return snapshot.tiles.find((tile) => tile.gx === gx && tile.gz === gz);
}

function setOrphaned(snapshot: CampusSnapshot, projectId: ProjectId, orphaned: boolean): CampusSnapshot {
  return {
    ...snapshot,
    projects: snapshot.projects.map((pod) => (pod.id === projectId ? { ...pod, orphanedAt: orphaned ? nowIso() : null } : pod)),
  };
}

/** Point an anchor at a project; a coding desk also seats the first desk-less seat of that project. */
function assignAnchor(snapshot: CampusSnapshot, anchorId: ObjectId, projectId: ProjectId | null): CampusSnapshot {
  const seatable = snapshot.objects.some((object) => object.id === anchorId && object.kind === "coding_desk");
  let seated = false;
  return {
    ...snapshot,
    objects: snapshot.objects.map((object) => (object.id === anchorId ? { ...object, projectId } : object)),
    seats: snapshot.seats.map((seat) => {
      if (seat.seatObjectId === anchorId && seat.projectId !== projectId) return { ...seat, seatObjectId: null };
      if (seatable && !seated && projectId !== null && seat.projectId === projectId && seat.seatObjectId === null) {
        seated = true;
        return { ...seat, seatObjectId: anchorId };
      }
      return seat;
    }),
  };
}

function removeObject(snapshot: CampusSnapshot, objectId: ObjectId): { snapshot: CampusSnapshot; undo: BuildUndoEntry } {
  const removed = requireObject(snapshot, objectId);
  let next: CampusSnapshot = {
    ...snapshot,
    objects: snapshot.objects.filter((object) => object.id !== objectId),
    seats: snapshot.seats.map((seat) => (seat.seatObjectId === objectId ? { ...seat, seatObjectId: null } : seat)),
    projects: snapshot.projects.map((pod) =>
      removed.kind === "guild_whiteboard" && pod.whiteboardObjectId === objectId ? { ...pod, whiteboardObjectId: null } : pod,
    ),
  };
  const projectId = removed.projectId;
  if (isProjectAnchorKind(removed.kind) && projectId !== null) {
    const remaining = next.objects.some((object) => object.projectId === projectId && isProjectAnchorKind(object.kind));
    if (!remaining) next = setOrphaned(next, projectId, true);
  }
  return { snapshot: next, undo: entry(`Remove ${removed.assetId} (${removed.id})`, { kind: "place_object", object: removed }) };
}

function applyEdit(snapshot: CampusSnapshot, edit: BuildEditRequest): { snapshot: CampusSnapshot; undo: BuildUndoEntry } {
  switch (edit.kind) {
    case "place_object": {
      const rot = assertAxialRotation(edit.object.rot);
      if (snapshot.objects.some((object) => object.id === edit.object.id)) {
        throw new DaemonClientError("CONFLICT", `Object ${edit.object.id} already exists`);
      }
      const placedObject: TownObject = { ...edit.object, rot };
      let next: CampusSnapshot = { ...snapshot, objects: [...snapshot.objects, placedObject] };
      // Placing a pod's anchor (a restore, or undoing its removal) brings the project back from storage.
      if (isProjectAnchorKind(placedObject.kind) && placedObject.projectId !== null) {
        next = assignAnchor(setOrphaned(next, placedObject.projectId, false), placedObject.id, placedObject.projectId);
      }
      const boardPodId = placedObject.kind === "guild_whiteboard" ? placedObject.projectId : null;
      if (boardPodId !== null) {
        next = {
          ...next,
          projects: next.projects.map((pod) =>
            pod.id === boardPodId && pod.whiteboardObjectId === null ? { ...pod, whiteboardObjectId: placedObject.id } : pod,
          ),
        };
      }
      return { snapshot: next, undo: entry(`Place ${placedObject.assetId}`, { kind: "remove_object", objectId: placedObject.id }) };
    }
    case "move_object": {
      const rot = assertAxialRotation(edit.rot);
      if (edit.clearProjectId === true && edit.projectId !== undefined && edit.projectId !== null) {
        throw new DaemonClientError("INVALID_INPUT", "move_object cannot set both projectId and clearProjectId");
      }
      const previous = requireObject(snapshot, edit.objectId);
      // Mirror Rust `world.rs`: `projectId: null` behaves as omission; only `clearProjectId: true` detaches.
      const nextProjectId =
        edit.clearProjectId === true
          ? null
          : edit.projectId !== undefined && edit.projectId !== null
            ? edit.projectId
            : previous.projectId;
      if (nextProjectId !== null && !snapshot.projects.some((pod) => pod.id === nextProjectId)) {
        throw new DaemonClientError("NOT_FOUND", `project \`${nextProjectId}\``);
      }
      const projectChanged = nextProjectId !== previous.projectId;
      let next: CampusSnapshot = {
        ...snapshot,
        objects: snapshot.objects.map((object) =>
          object.id === edit.objectId ? { ...object, gx: edit.gx, gz: edit.gz, rot, projectId: nextProjectId } : object,
        ),
      };
      if (projectChanged && isProjectAnchorKind(previous.kind)) {
        next = assignAnchor(next, previous.id, nextProjectId);
        const affected = [previous.projectId, nextProjectId].filter((id): id is ProjectId => id !== null);
        next = reconcileProjectAnchors(next, affected);
      }
      const inverse: BuildEditRequest = {
        kind: "move_object",
        objectId: previous.id,
        gx: previous.gx,
        gz: previous.gz,
        rot: previous.rot,
        ...(projectChanged
          ? previous.projectId === null
            ? { clearProjectId: true }
            : { projectId: previous.projectId }
          : {}),
      };
      return { snapshot: next, undo: entry(`Move ${edit.objectId} to (${edit.gx}, ${edit.gz})`, inverse) };
    }
    case "remove_object":
      return removeObject(snapshot, edit.objectId);
    case "set_tile": {
      const previousIndex = snapshot.tiles.findIndex((tile) => tile.gx === edit.tile.gx && tile.gz === edit.tile.gz);
      const previous = previousIndex >= 0 ? snapshot.tiles[previousIndex] : undefined;
      const tiles =
        previousIndex >= 0
          ? snapshot.tiles.map((tile, idx) => (idx === previousIndex ? edit.tile : tile))
          : [...snapshot.tiles, edit.tile].sort((a, b) => a.gz - b.gz || a.gx - b.gx);
      return {
        snapshot: { ...snapshot, tiles },
        undo: entry(
          `Paint ${edit.tile.tileKind}`,
          previous ? { kind: "set_tile", tile: previous } : { kind: "remove_tile", gx: edit.tile.gx, gz: edit.tile.gz },
        ),
      };
    }
    case "remove_tile": {
      const previous = tileAt(snapshot, edit.gx, edit.gz);
      if (!previous) throw new DaemonClientError("NOT_FOUND", `No tile at ${edit.gx},${edit.gz}`);
      return {
        snapshot: { ...snapshot, tiles: snapshot.tiles.filter((tile) => tile !== previous) },
        undo: entry("Remove tile", { kind: "set_tile", tile: previous }),
      };
    }
    case "restore_orphaned_project": {
      const desk = requireProjectAnchor(snapshot, edit.deskObjectId);
      const wasOrphaned = snapshot.projects.some((pod) => pod.id === edit.projectId && pod.orphanedAt !== null);
      const next = assignAnchor(setOrphaned(snapshot, edit.projectId, false), desk.id, edit.projectId);
      return {
        snapshot: next,
        undo: entry(`Restore project ${edit.projectId}`, {
          kind: "unassign_desk_project",
          deskObjectId: desk.id,
          previousProjectId: desk.projectId,
          reorphanProjectId: wasOrphaned ? edit.projectId : null,
        }),
      };
    }
    case "unassign_desk_project": {
      const desk = requireObject(snapshot, edit.deskObjectId);
      let next = assignAnchor(snapshot, desk.id, edit.previousProjectId);
      if (edit.reorphanProjectId !== null) next = setOrphaned(next, edit.reorphanProjectId, true);
      const inverse: BuildEditRequest =
        desk.projectId !== null
          ? { kind: "restore_orphaned_project", projectId: desk.projectId, deskObjectId: desk.id }
          : { kind: "unassign_desk_project", deskObjectId: desk.id, previousProjectId: null, reorphanProjectId: null };
      return { snapshot: next, undo: entry("Undo restore orphaned project", inverse) };
    }
    case "batch": {
      const label = assertBatchLabel(edit.label);
      if (!Array.isArray(edit.edits) || edit.edits.length === 0) {
        throw new DaemonClientError("INVALID_INPUT", "batch edits must be non-empty");
      }
      if (edit.edits.length > MAX_BATCH_EDITS) {
        throw new DaemonClientError("INVALID_INPUT", `batch edits cannot exceed ${MAX_BATCH_EDITS} items`);
      }
      let working = snapshot;
      const inverses: BuildEditRequest[] = [];
      for (const child of edit.edits) {
        if (child.kind === "batch") {
          throw new DaemonClientError("INVALID_INPUT", "batch edits cannot be nested");
        }
        const step = applyEdit(working, child);
        working = step.snapshot;
        inverses.push(step.undo.inverse);
      }
      const inverseBatch: BuildEditRequest = {
        kind: "batch",
        label: undoBatchLabel(label),
        edits: inverses.reverse(),
      };
      return { snapshot: working, undo: entry(label, inverseBatch) };
    }
  }
}

export function applyDemoBuildEdit(
  world: DemoWorld,
  edit: BuildEditRequest,
  restoreOrphanedAt?: Readonly<Record<ProjectId, string | null>>,
): BuildUndoEntry {
  const beforeOrphaned: Record<ProjectId, string | null> = {};
  for (const pod of world.snapshot.projects) beforeOrphaned[pod.id] = pod.orphanedAt;
  const { snapshot, undo } = applyEdit(world.snapshot, edit);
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
