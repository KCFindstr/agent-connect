/**
 * Sandbox Build-Mode reducer mirroring `agc_core::sqlite::world`: every edit returns its inverse;
 * removing a pod's last coding desk orphans the project to Project Storage (never deletes it);
 * restoring attaches an orphaned project onto an existing desk.
 */
import type { CampusSnapshot, ObjectId, ProjectId, TownObject, TownTile } from "@agc/shared-types";

import { DaemonClientError } from "../errors";
import { randomId } from "../requestId";
import type { BuildEditRequest, BuildUndoEntry } from "../types";
import { nowIso } from "./constants";
import type { DemoWorld } from "./world";

function entry(description: string, inverse: BuildEditRequest): BuildUndoEntry {
  return { undoId: randomId("undo"), description, inverse, createdAt: nowIso() };
}

function requireObject(snapshot: CampusSnapshot, objectId: ObjectId): TownObject {
  const object = snapshot.objects.find((candidate) => candidate.id === objectId);
  if (!object) throw new DaemonClientError("NOT_FOUND", `town_object \`${objectId}\``);
  return object;
}

function requireCodingDesk(snapshot: CampusSnapshot, objectId: ObjectId): TownObject {
  const desk = requireObject(snapshot, objectId);
  if (desk.kind !== "coding_desk") {
    throw new DaemonClientError("INVALID_INPUT", `object \`${objectId}\` is \`${desk.kind}\`, not \`coding_desk\``);
  }
  return desk;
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

/** Point a desk at a project, seating the first desk-less seat of that project there. */
function assignDesk(snapshot: CampusSnapshot, deskId: ObjectId, projectId: ProjectId | null): CampusSnapshot {
  let seated = false;
  return {
    ...snapshot,
    objects: snapshot.objects.map((object) => (object.id === deskId ? { ...object, projectId } : object)),
    seats: snapshot.seats.map((seat) => {
      if (seat.seatObjectId === deskId && seat.projectId !== projectId) return { ...seat, seatObjectId: null };
      if (!seated && projectId !== null && seat.projectId === projectId && seat.seatObjectId === null) {
        seated = true;
        return { ...seat, seatObjectId: deskId };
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
  if (removed.kind === "coding_desk" && projectId !== null) {
    const remaining = next.objects.some((object) => object.projectId === projectId && object.kind === "coding_desk");
    if (!remaining) next = setOrphaned(next, projectId, true);
  }
  return { snapshot: next, undo: entry(`Remove ${removed.assetId} (${removed.id})`, { kind: "place_object", object: removed }) };
}

function applyEdit(snapshot: CampusSnapshot, edit: BuildEditRequest): { snapshot: CampusSnapshot; undo: BuildUndoEntry } {
  switch (edit.kind) {
    case "place_object": {
      if (snapshot.objects.some((object) => object.id === edit.object.id)) {
        throw new DaemonClientError("CONFLICT", `Object ${edit.object.id} already exists`);
      }
      let next: CampusSnapshot = { ...snapshot, objects: [...snapshot.objects, edit.object] };
      // Re-placing a pod's desk (e.g. undoing its removal) brings the project back from storage.
      if (edit.object.kind === "coding_desk" && edit.object.projectId !== null) {
        next = assignDesk(setOrphaned(next, edit.object.projectId, false), edit.object.id, edit.object.projectId);
      }
      const boardPodId = edit.object.kind === "guild_whiteboard" ? edit.object.projectId : null;
      if (boardPodId !== null) {
        next = {
          ...next,
          projects: next.projects.map((pod) =>
            pod.id === boardPodId && pod.whiteboardObjectId === null ? { ...pod, whiteboardObjectId: edit.object.id } : pod,
          ),
        };
      }
      return { snapshot: next, undo: entry(`Place ${edit.object.assetId}`, { kind: "remove_object", objectId: edit.object.id }) };
    }
    case "move_object": {
      const previous = requireObject(snapshot, edit.objectId);
      return {
        snapshot: {
          ...snapshot,
          objects: snapshot.objects.map((object) =>
            object.id === edit.objectId ? { ...object, gx: edit.gx, gz: edit.gz, rot: edit.rot } : object,
          ),
        },
        undo: entry(`Move ${edit.objectId} to (${edit.gx}, ${edit.gz})`, {
          kind: "move_object",
          objectId: previous.id,
          gx: previous.gx,
          gz: previous.gz,
          rot: previous.rot,
        }),
      };
    }
    case "remove_object":
      return removeObject(snapshot, edit.objectId);
    case "set_tile": {
      const previous = tileAt(snapshot, edit.tile.gx, edit.tile.gz);
      const tiles = snapshot.tiles.filter((tile) => tile.gx !== edit.tile.gx || tile.gz !== edit.tile.gz);
      return {
        snapshot: { ...snapshot, tiles: [...tiles, edit.tile] },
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
      const desk = requireCodingDesk(snapshot, edit.deskObjectId);
      const wasOrphaned = snapshot.projects.some((pod) => pod.id === edit.projectId && pod.orphanedAt !== null);
      const next = assignDesk(setOrphaned(snapshot, edit.projectId, false), desk.id, edit.projectId);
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
      let next = assignDesk(snapshot, desk.id, edit.previousProjectId);
      if (edit.reorphanProjectId !== null) next = setOrphaned(next, edit.reorphanProjectId, true);
      const inverse: BuildEditRequest =
        desk.projectId !== null
          ? { kind: "restore_orphaned_project", projectId: desk.projectId, deskObjectId: desk.id }
          : { kind: "unassign_desk_project", deskObjectId: desk.id, previousProjectId: null, reorphanProjectId: null };
      return { snapshot: next, undo: entry("Undo restore orphaned project", inverse) };
    }
  }
}

export function applyDemoBuildEdit(world: DemoWorld, edit: BuildEditRequest): BuildUndoEntry {
  const { snapshot, undo } = applyEdit(world.snapshot, edit);
  world.snapshot = snapshot;
  return undo;
}
