// Scripted Guild Whiteboard content, published through the demo sandbox's own event emitter so the
// real whiteboard UI renders it.
import type { ProjectId, SeatId, WhiteboardPost, WhiteboardTask, WhiteboardTaskStatus } from "@acr/shared-types";
import type { WhiteboardSnapshot } from "../../../../apps/web/src/services/types";
import { app } from "./app";

let seq = 1000;

export function board(projectId: ProjectId): WhiteboardSnapshot {
  const value = app.sandbox.world.whiteboards[projectId];
  if (!value) throw new Error(`no whiteboard for ${projectId}`);
  return value;
}

export function publish(projectId: ProjectId, next: WhiteboardSnapshot): void {
  app.sandbox.world.whiteboards[projectId] = next;
  app.sandbox.emitter.emit({ kind: "whiteboard", snapshot: structuredClone(next) });
}

export function post(projectId: ProjectId, author: SeatId | null, authorLabel: string, contentMd: string, mentions: SeatId[] = []): WhiteboardPost {
  seq += 1;
  const item: WhiteboardPost = {
    postId: `film-post-${seq}`,
    seq,
    projectId,
    channel: "guild",
    sourceInstanceId: null,
    nativeObjectId: null,
    nativeWatermark: null,
    authorSeatId: author,
    authorLabel,
    contentMd,
    mentionSeatIds: mentions,
    rootCausalId: null,
    createdAt: new Date().toISOString(),
  };
  const current = board(projectId);
  publish(projectId, { ...current, guildPosts: [...current.guildPosts, item] });
  return item;
}

export function quest(projectId: ProjectId, id: string, title: string, descriptionMd: string, status: WhiteboardTaskStatus, claimedBy: SeatId | null): WhiteboardTask {
  const now = new Date().toISOString();
  const current = board(projectId);
  const existing = current.tasks.find((task) => task.taskId === id);
  const version = (existing?.version ?? 0) + 1;
  const item: WhiteboardTask = {
    taskId: id,
    projectId,
    title,
    descriptionMd,
    status,
    version,
    claimedBySeatId: claimedBy,
    assigneeSeenVersion: claimedBy ? version : 0,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  const tasks = existing ? current.tasks.map((task) => (task.taskId === id ? item : task)) : [item, ...current.tasks];
  publish(projectId, { ...current, tasks });
  return item;
}

/** Read an image as base64 ahead of time (fetch resolves on the real clock, not the film's). */
export async function imageBase64(url: string): Promise<string> {
  const bytes = new Uint8Array(await (await fetch(url)).arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** Pin an image through the sandbox's real upload path, credited to `seatId` (fire and forget). */
export function pinImage(projectId: ProjectId, bytesBase64: string, fileName: string, title: string, seatId: SeatId): void {
  void app.guild
    .getState()
    .pinUploadedArtifact({ projectId, fileName, title, bytesBase64, mimeType: "image/png" })
    .then((artifact) => {
      if (!artifact) throw new Error("pin failed");
      const current = board(projectId);
      publish(projectId, {
        ...current,
        artifacts: current.artifacts.map((item) => (item.artifactId === artifact.artifactId ? { ...item, pinnedBySeatId: seatId } : item)),
      });
    })
    .catch((error: unknown) => console.error("[film] pin failed", error));
}
