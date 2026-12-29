/** Unsent text, files, mentions, artifact and side chat refs, line comments, and image annotations per conversation. */
import { MAX_ARTIFACT_MENTIONS, MAX_BTW_MENTIONS } from "@acr/shared-types";
import type { ArtifactId, DispatchTarget, ProjectId, SeatId } from "@acr/shared-types";

import type { DraftFile } from "./attachmentModel";

export interface ArtifactDraftRef {
  artifactId: ArtifactId;
  projectId?: ProjectId;
  title: string;
  mimeType?: string;
  sourceRelPath?: string;
}

/** An open `/btw` side chat whose questions and answers go along with the message. */
export interface BtwDraftRef {
  btwId: string;
  title: string;
}

export type DraftCommentTargetKind = "artifact" | "file" | "diff";

export type DiffSide = "old" | "new";

export interface DraftLineComment {
  id: string;
  targetKind: DraftCommentTargetKind;
  artifactId?: ArtifactId;
  relPath?: string;
  seatId?: SeatId;
  title: string;
  startLine: number;
  endLine: number;
  diffSides?: { start: DiffSide; end: DiffSide };
  selectedText?: string;
  contextBefore?: string;
  contextAfter?: string;
  body: string;
}

export interface NormalizedImageRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface NormalizedImagePoint {
  x: number;
  y: number;
}

export type DraftImageAnnotationShape = "box" | "pin";

export interface DraftImageAnnotation {
  id: string;
  artifactId: ArtifactId;
  title: string;
  shape: DraftImageAnnotationShape;
  rect?: NormalizedImageRect;
  points?: readonly NormalizedImagePoint[];
  body: string;
}

export interface Draft {
  text: string;
  files: readonly DraftFile[];
  /** Project files picked, dropped or chosen from `@` for this draft; sent as mentions while the text still names them. */
  mentions: readonly string[];
  /** Pinned artifacts referenced via `#`, `@`, or "Mention in chat" for this draft. */
  artifactMentions: readonly ArtifactDraftRef[];
  /** Side chats mentioned with `@`, or from the side chat itself. */
  btwMentions: readonly BtwDraftRef[];
  /** Draft line or substring review comments attached to this conversation. */
  lineComments: readonly DraftLineComment[];
  /** Draft image region box/pin annotations attached to this conversation. */
  imageAnnotations: readonly DraftImageAnnotation[];
}

interface PersistedDraft {
  text: string;
  mentions: readonly string[];
  artifactMentions: readonly ArtifactDraftRef[];
  btwMentions: readonly BtwDraftRef[];
  lineComments: readonly DraftLineComment[];
  imageAnnotations: readonly DraftImageAnnotation[];
}

const STORAGE_PREFIX = "acr:composer-draft:v1:";

const EMPTY: Draft = Object.freeze({
  text: "",
  files: Object.freeze([]),
  mentions: Object.freeze([]),
  artifactMentions: Object.freeze([]),
  btwMentions: Object.freeze([]),
  lineComments: Object.freeze([]),
  imageAnnotations: Object.freeze([]),
});

const drafts = new Map<string, Draft>();
const sendingDrafts = new Set<string>();
const listeners = new Set<() => void>();

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

function isUnitNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

function isCommentTargetKind(value: unknown): value is DraftCommentTargetKind {
  return value === "artifact" || value === "file" || value === "diff";
}

function isImageAnnotationShape(value: unknown): value is DraftImageAnnotationShape {
  return value === "box" || value === "pin";
}

function isNormalizedRect(value: unknown): value is NormalizedImageRect {
  return (
    isRecord(value) &&
    isUnitNumber(value.x) &&
    isUnitNumber(value.y) &&
    isUnitNumber(value.width) &&
    isUnitNumber(value.height)
  );
}

function isNormalizedPoint(value: unknown): value is NormalizedImagePoint {
  return isRecord(value) && isUnitNumber(value.x) && isUnitNumber(value.y);
}

function parseArtifactDraftRef(value: unknown): ArtifactDraftRef | null {
  if (!isRecord(value) || !isNonEmptyString(value.artifactId) || !isString(value.title)) return null;
  return {
    artifactId: value.artifactId,
    title: value.title,
    ...(isNonEmptyString(value.projectId) ? { projectId: value.projectId } : {}),
    ...(isString(value.mimeType) ? { mimeType: value.mimeType } : {}),
    ...(isString(value.sourceRelPath) ? { sourceRelPath: value.sourceRelPath } : {}),
  };
}

function parseBtwDraftRef(value: unknown): BtwDraftRef | null {
  if (!isRecord(value) || !isNonEmptyString(value.btwId) || !isString(value.title)) return null;
  return { btwId: value.btwId, title: value.title };
}

function parseDraftLineComment(value: unknown): DraftLineComment | null {
  if (
    !isRecord(value) ||
    !isNonEmptyString(value.id) ||
    !isCommentTargetKind(value.targetKind) ||
    !isString(value.title) ||
    !isPositiveInt(value.startLine) ||
    !isPositiveInt(value.endLine) ||
    !isString(value.body)
  ) {
    return null;
  }
  const sides = value.diffSides;
  const diffSides = value.targetKind === "diff" && isRecord(sides) &&
    (sides.start === "old" || sides.start === "new") && (sides.end === "old" || sides.end === "new")
    ? { start: sides.start, end: sides.end } as const : undefined;
  const startLine = diffSides ? value.startLine : Math.min(value.startLine, value.endLine);
  const endLine = diffSides ? value.endLine : Math.max(value.startLine, value.endLine);
  return {
    id: value.id,
    targetKind: value.targetKind,
    ...(isNonEmptyString(value.artifactId) ? { artifactId: value.artifactId } : {}),
    ...(isNonEmptyString(value.relPath) ? { relPath: value.relPath } : {}),
    ...(isNonEmptyString(value.seatId) ? { seatId: value.seatId } : {}),
    title: value.title,
    startLine,
    endLine,
    ...(diffSides ? { diffSides } : {}),
    ...(isString(value.selectedText) ? { selectedText: value.selectedText } : {}),
    ...(isString(value.contextBefore) ? { contextBefore: value.contextBefore } : {}),
    ...(isString(value.contextAfter) ? { contextAfter: value.contextAfter } : {}),
    body: value.body,
  };
}

function parseDraftImageAnnotation(value: unknown): DraftImageAnnotation | null {
  if (
    !isRecord(value) ||
    !isNonEmptyString(value.id) ||
    !isNonEmptyString(value.artifactId) ||
    !isString(value.title) ||
    !isImageAnnotationShape(value.shape) ||
    !isString(value.body)
  ) {
    return null;
  }
  const rect = value.rect === undefined ? undefined : isNormalizedRect(value.rect) ? value.rect : null;
  if (rect === null) return null;
  let points: NormalizedImagePoint[] | undefined;
  if (value.points !== undefined) {
    if (!Array.isArray(value.points)) return null;
    const parsedPoints: NormalizedImagePoint[] = [];
    for (const point of value.points) {
      if (!isNormalizedPoint(point)) return null;
      parsedPoints.push({ x: point.x, y: point.y });
    }
    points = parsedPoints;
  }
  return {
    id: value.id,
    artifactId: value.artifactId,
    title: value.title,
    shape: value.shape,
    ...(rect !== undefined ? { rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height } } : {}),
    ...(points !== undefined ? { points } : {}),
    body: value.body,
  };
}

function getSessionStorage(): Storage | null {
  try {
    if (typeof globalThis === "undefined" || !("sessionStorage" in globalThis)) return null;
    const storage = globalThis.sessionStorage;
    return storage && typeof storage.getItem === "function" && typeof storage.setItem === "function" ? storage : null;
  } catch {
    return null;
  }
}

function storageKey(key: string): string {
  return `${STORAGE_PREFIX}${key}`;
}

function isEmptyDraft(draft: Draft): boolean {
  return (
    draft.text === "" &&
    draft.files.length === 0 &&
    draft.artifactMentions.length === 0 &&
    draft.btwMentions.length === 0 &&
    draft.lineComments.length === 0 &&
    draft.imageAnnotations.length === 0
  );
}

function loadPersistedDraft(key: string): Draft | null {
  const storage = getSessionStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(storageKey(key));
    if (raw === null) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !isString(parsed.text)) return null;
    const mentions = Array.isArray(parsed.mentions) ? parsed.mentions.filter(isNonEmptyString) : [];
    const artifactMentions: ArtifactDraftRef[] = [];
    if (Array.isArray(parsed.artifactMentions)) {
      const seen = new Set<string>();
      for (const item of parsed.artifactMentions) {
        const ref = parseArtifactDraftRef(item);
        if (ref && !seen.has(ref.artifactId) && artifactMentions.length < MAX_ARTIFACT_MENTIONS) {
          seen.add(ref.artifactId);
          artifactMentions.push(ref);
        }
      }
    }
    const btwMentions = (Array.isArray(parsed.btwMentions) ? parsed.btwMentions : []).flatMap((item) => parseBtwDraftRef(item) ?? []).slice(0, MAX_BTW_MENTIONS);
    const lineComments: DraftLineComment[] = [];
    if (Array.isArray(parsed.lineComments)) {
      for (const item of parsed.lineComments) {
        const comment = parseDraftLineComment(item);
        if (comment) lineComments.push(comment);
      }
    }
    const imageAnnotations: DraftImageAnnotation[] = [];
    if (Array.isArray(parsed.imageAnnotations)) {
      for (const item of parsed.imageAnnotations) {
        const annotation = parseDraftImageAnnotation(item);
        if (annotation) imageAnnotations.push(annotation);
      }
    }
    const hydrated: Draft = {
      text: parsed.text,
      files: [],
      mentions,
      artifactMentions,
      btwMentions,
      lineComments,
      imageAnnotations,
    };
    return isEmptyDraft(hydrated) ? null : hydrated;
  } catch {
    return null;
  }
}

function persistDraft(key: string, draft: Draft): void {
  const storage = getSessionStorage();
  if (!storage) return;
  try {
    const payload: PersistedDraft = {
      text: draft.text,
      mentions: draft.mentions,
      artifactMentions: draft.artifactMentions,
      btwMentions: draft.btwMentions,
      lineComments: draft.lineComments,
      imageAnnotations: draft.imageAnnotations,
    };
    const hasSerializable =
      payload.text !== "" ||
      payload.artifactMentions.length > 0 ||
      payload.btwMentions.length > 0 ||
      payload.lineComments.length > 0 ||
      payload.imageAnnotations.length > 0;
    if (!hasSerializable) storage.removeItem(storageKey(key));
    else storage.setItem(storageKey(key), JSON.stringify(payload));
  } catch {
    // Ignore quota or storage security errors; in-memory state stays authoritative for the session.
  }
}

function removePersistedDraft(key: string): void {
  const storage = getSessionStorage();
  if (!storage) return;
  try {
    storage.removeItem(storageKey(key));
  } catch {
    // Ignore storage removal errors.
  }
}

function emitDraftsChanged(): void {
  for (const listener of listeners) listener();
}

export type ComposerSurface = "panel" | "quick" | "btw";

/** `surface` keeps the quick prompt apart from the panel of the same agent. */
export function draftKey(surface: Exclude<ComposerSurface, "btw">, target: DispatchTarget): string {
  return `${surface}:${JSON.stringify(target)}`;
}

/** A side chat's own message box, the same in its tab and on the phone. */
export function btwDraftKey(btwId: string): string {
  return `btw:${btwId}`;
}

export function readDraft(key: string): Draft {
  const cached = drafts.get(key);
  if (cached !== undefined) return cached;
  const hydrated = loadPersistedDraft(key);
  if (hydrated !== null) {
    drafts.set(key, hydrated);
    return hydrated;
  }
  return EMPTY;
}

export function writeDraft(key: string, patch: Partial<Draft>): void {
  const next: Draft = { ...readDraft(key), ...patch };
  if (isEmptyDraft(next)) {
    drafts.delete(key);
    removePersistedDraft(key);
  } else {
    drafts.set(key, next);
    persistDraft(key, next);
  }
  emitDraftsChanged();
}

export function addDraftArtifactMention(key: string, ref: ArtifactDraftRef): boolean {
  const current = readDraft(key).artifactMentions;
  const existingIndex = current.findIndex((item) => item.artifactId === ref.artifactId);
  if (existingIndex !== -1) {
    const updated = current.map((item, idx) => (idx === existingIndex ? ref : item));
    writeDraft(key, { artifactMentions: updated });
    return true;
  }
  if (current.length >= MAX_ARTIFACT_MENTIONS) return false;
  writeDraft(key, { artifactMentions: [...current, ref] });
  return true;
}

export function removeDraftArtifactMention(key: string, artifactId: ArtifactId): void {
  const current = readDraft(key).artifactMentions;
  const next = current.filter((item) => item.artifactId !== artifactId);
  if (next.length !== current.length) writeDraft(key, { artifactMentions: next });
}

/** Returns false when the draft mentions as many side chats as it may. */
export function addDraftBtwMention(key: string, ref: BtwDraftRef): boolean {
  const current = readDraft(key).btwMentions;
  const known = current.some((item) => item.btwId === ref.btwId);
  if (!known && current.length >= MAX_BTW_MENTIONS) return false;
  writeDraft(key, { btwMentions: known ? current.map((item) => (item.btwId === ref.btwId ? ref : item)) : [...current, ref] });
  return true;
}

export function removeDraftBtwMention(key: string, btwId: string): void {
  const current = readDraft(key).btwMentions;
  const next = current.filter((item) => item.btwId !== btwId);
  if (next.length !== current.length) writeDraft(key, { btwMentions: next });
}

/** A closed side chat cannot be sent along any more. */
export function dropDraftBtwMention(btwId: string): void {
  for (const key of [...drafts.keys()]) removeDraftBtwMention(key, btwId);
}

export function addDraftLineComments(key: string, comments: readonly DraftLineComment[]): void {
  if (comments.length === 0) return;
  const byId = new Map<string, DraftLineComment>();
  for (const existing of readDraft(key).lineComments) byId.set(existing.id, existing);
  for (const incoming of comments) byId.set(incoming.id, incoming);
  writeDraft(key, { lineComments: [...byId.values()] });
}

export function removeDraftLineComment(key: string, commentId: string): void {
  const current = readDraft(key).lineComments;
  const next = current.filter((item) => item.id !== commentId);
  if (next.length !== current.length) writeDraft(key, { lineComments: next });
}

export function addDraftImageAnnotations(key: string, annotations: readonly DraftImageAnnotation[]): void {
  if (annotations.length === 0) return;
  const byId = new Map<string, DraftImageAnnotation>();
  for (const existing of readDraft(key).imageAnnotations) byId.set(existing.id, existing);
  for (const incoming of annotations) byId.set(incoming.id, incoming);
  writeDraft(key, { imageAnnotations: [...byId.values()] });
}

export function removeDraftImageAnnotation(key: string, annotationId: string): void {
  const current = readDraft(key).imageAnnotations;
  const next = current.filter((item) => item.id !== annotationId);
  if (next.length !== current.length) writeDraft(key, { imageAnnotations: next });
}

export interface ConsumedDraftContext {
  mentions?: readonly string[];
  artifactIds?: readonly ArtifactId[];
  btwIds?: readonly string[];
  lineCommentIds?: readonly string[];
  imageAnnotationIds?: readonly string[];
}

/** Remove only the exact context items captured for a completed send, preserving items added while in flight. */
export function consumeDraftContext(key: string, consumed: ConsumedDraftContext): void {
  const current = readDraft(key);
  const removedMentions = consumed.mentions && consumed.mentions.length > 0 ? new Set(consumed.mentions) : null;
  const removedArtifacts = consumed.artifactIds && consumed.artifactIds.length > 0 ? new Set(consumed.artifactIds) : null;
  const removedComments = consumed.lineCommentIds && consumed.lineCommentIds.length > 0 ? new Set(consumed.lineCommentIds) : null;
  const removedAnnotations = consumed.imageAnnotationIds && consumed.imageAnnotationIds.length > 0 ? new Set(consumed.imageAnnotationIds) : null;

  const mentions = removedMentions ? current.mentions.filter((path) => !removedMentions.has(path)) : current.mentions;
  const artifactMentions = removedArtifacts
    ? current.artifactMentions.filter((ref) => !removedArtifacts.has(ref.artifactId))
    : current.artifactMentions;
  const btwMentions = consumed.btwIds?.length ? current.btwMentions.filter((ref) => !consumed.btwIds?.includes(ref.btwId)) : current.btwMentions;
  const lineComments = removedComments
    ? current.lineComments.filter((comment) => !removedComments.has(comment.id))
    : current.lineComments;
  const imageAnnotations = removedAnnotations
    ? current.imageAnnotations.filter((annotation) => !removedAnnotations.has(annotation.id))
    : current.imageAnnotations;

  if (
    mentions.length === current.mentions.length &&
    artifactMentions.length === current.artifactMentions.length &&
    btwMentions.length === current.btwMentions.length &&
    lineComments.length === current.lineComments.length &&
    imageAnnotations.length === current.imageAnnotations.length
  ) {
    return;
  }
  writeDraft(key, { mentions, artifactMentions, btwMentions, lineComments, imageAnnotations });
}

export function clearDraft(key: string): void {
  writeDraft(key, EMPTY);
}

export function clearDraftContext(key: string): void {
  writeDraft(key, {
    mentions: [],
    artifactMentions: [],
    btwMentions: [],
    lineComments: [],
    imageAnnotations: [],
  });
}

/** Shared per-draft send lock so split composers bound to the same conversation never double-submit. */
export function isDraftSending(key: string): boolean {
  return sendingDrafts.has(key);
}

export function tryAcquireDraftSendLock(key: string): boolean {
  if (sendingDrafts.has(key)) return false;
  sendingDrafts.add(key);
  emitDraftsChanged();
  return true;
}

export function releaseDraftSendLock(key: string): void {
  if (!sendingDrafts.delete(key)) return;
  emitDraftsChanged();
}

/** Clears only the in-memory draft map so tests can verify `sessionStorage` rehydration cleanly. */
export function resetDraftMemoryCache(): void {
  drafts.clear();
  sendingDrafts.clear();
}

const restoreListeners = new Set<(key: string, text: string) => void>();

/** True when a draft holds any unsent text, files, mentions, artifacts, comments, or annotations. */
export function hasDraftContent(draft: Draft): boolean {
  return (
    draft.text.trim().length > 0 ||
    draft.files.length > 0 ||
    draft.mentions.length > 0 ||
    draft.artifactMentions.length > 0 ||
    draft.btwMentions.length > 0 ||
    draft.lineComments.length > 0 ||
    draft.imageAnnotations.length > 0
  );
}

/** Put text back into a composer, also one that is open now (the prompt of an undone turn). */
export function restoreDraftText(key: string, text: string): void {
  writeDraft(key, { text });
  for (const listener of restoreListeners) listener(key, text);
}

/** Atomically replace a draft's full text, files, mentions, and context without merging stale fields. */
export function replaceDraft(key: string, next: Draft): void {
  const cloned: Draft = {
    text: next.text,
    files: [...next.files],
    mentions: [...next.mentions],
    artifactMentions: [...next.artifactMentions],
    btwMentions: [...next.btwMentions],
    lineComments: [...next.lineComments],
    imageAnnotations: [...next.imageAnnotations],
  };
  if (isEmptyDraft(cloned)) {
    drafts.delete(key);
    removePersistedDraft(key);
  } else {
    drafts.set(key, cloned);
    persistDraft(key, cloned);
  }
  emitDraftsChanged();
  for (const listener of restoreListeners) listener(key, cloned.text);
}

export function subscribeDraftRestore(listener: (key: string, text: string) => void): () => void {
  restoreListeners.add(listener);
  return () => restoreListeners.delete(listener);
}

export function subscribeDrafts(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
