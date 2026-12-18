import type { ArtifactId, ProjectId, SeatId } from "@acr/shared-types";
import { useSyncExternalStore } from "react";

import type { DraftImageAnnotation, DraftLineComment } from "../inspector/composer/drafts";

export interface ViewerReviewDraft {
  comments: readonly DraftLineComment[];
  regions: readonly DraftImageAnnotation[];
}

const EMPTY: ViewerReviewDraft = Object.freeze({ comments: Object.freeze([]), regions: Object.freeze([]) });
const reviews = new Map<string, ViewerReviewDraft>();
const listeners = new Set<() => void>();

export function artifactReviewKey(artifactId: ArtifactId): string {
  return `artifact:${artifactId}`;
}

export function fileReviewKey(projectId: ProjectId, seatId: SeatId | undefined, relPath: string): string {
  return `file:${projectId}:${seatId ?? "_root"}:${relPath}`;
}

export function diffReviewKey(seatId: SeatId, turnId: string, relPath: string): string {
  return `diff:${seatId}:${turnId}:${relPath}`;
}

export function projectDiffReviewKey(projectId: ProjectId, relPath: string, scope?: "staged" | "unstaged"): string {
  return scope ? `diff:project:${projectId}:uncommitted:${scope}:${relPath}` : `diff:project:${projectId}:uncommitted:${relPath}`;
}

/** A file's diff inside a commit, in a seat's worktree or the project's main checkout. */
export function commitDiffReviewKey(projectId: ProjectId, seatId: SeatId | undefined, sha: string, relPath: string): string {
  return seatId ? diffReviewKey(seatId, `commit:${sha}`, relPath) : `diff:project:${projectId}:commit:${sha}:${relPath}`;
}

export function readViewerReview(key: string): ViewerReviewDraft {
  return reviews.get(key) ?? EMPTY;
}

function writeReview(key: string, review: ViewerReviewDraft): void {
  const current = readViewerReview(key);
  if (current.comments === review.comments && current.regions === review.regions) return;
  if (review.comments.length === 0 && review.regions.length === 0) reviews.delete(key);
  else reviews.set(key, review);
  for (const listener of listeners) listener();
}

function editItem<T extends { id: string; body: string }>(items: readonly T[], id: string, body?: string): readonly T[] {
  const item = items.find((entry) => entry.id === id);
  if (!item || item.body === body) return items;
  if (body === undefined) return items.filter((entry) => entry.id !== id);
  return items.map((entry) => (entry.id === id ? { ...entry, body } : entry));
}

export function addViewerComment(key: string, comment: DraftLineComment): void {
  const current = readViewerReview(key);
  writeReview(key, { ...current, comments: [...current.comments, comment] });
}

export function updateViewerComment(key: string, id: string, body: string): void {
  const current = readViewerReview(key);
  writeReview(key, { ...current, comments: editItem(current.comments, id, body) });
}

export function removeViewerComment(key: string, id: string): void {
  const current = readViewerReview(key);
  writeReview(key, { ...current, comments: editItem(current.comments, id) });
}

export function addViewerImageRegion(key: string, region: DraftImageAnnotation): void {
  const current = readViewerReview(key);
  writeReview(key, { ...current, regions: [...current.regions, region] });
}

export function updateViewerImageRegion(key: string, id: string, body: string): void {
  const current = readViewerReview(key);
  writeReview(key, { ...current, regions: editItem(current.regions, id, body) });
}

export function removeViewerImageRegion(key: string, id: string): void {
  const current = readViewerReview(key);
  writeReview(key, { ...current, regions: editItem(current.regions, id) });
}

export function clearViewerReview(key: string): void {
  writeReview(key, EMPTY);
}

export function subscribeViewerReviews(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useViewerReview(key: string): ViewerReviewDraft {
  return useSyncExternalStore(subscribeViewerReviews, () => readViewerReview(key), () => EMPTY);
}
