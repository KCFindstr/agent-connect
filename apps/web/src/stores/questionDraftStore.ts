/**
 * Reactive in-memory QuestionCard answer drafts (never persisted to storage so secrets never touch disk).
 *
 * Keyed strictly by the approval's binding `(approvalId, daemonEpoch, connGen, canonicalActionDigest)`
 * and subscribed via `useSyncExternalStore` as `QuestionCard`'s single source of truth so a confirmed
 * clear immediately updates every mounted card (R9 P2 #3) and credential loss wipes all secrets.
 */
import type { ApprovalRecord } from "@acr/shared-types";
import { useSyncExternalStore } from "react";

import { onCompanionCredentialChange, onCompanionUnauthorized } from "../services";

export type QuestionSelections = Record<string, string[]>;
export type QuestionFreeform = Record<string, string>;
export type QuestionFreeformEnabled = Record<string, boolean>;

export interface QuestionDraft {
  readonly selected: QuestionSelections;
  readonly freeform: QuestionFreeform;
  readonly freeformEnabled: QuestionFreeformEnabled;
}

export type QuestionDraftBinding = Pick<
  ApprovalRecord,
  "approvalId" | "daemonEpoch" | "connGen" | "canonicalActionDigest"
>;

export const EMPTY_QUESTION_DRAFT: QuestionDraft = Object.freeze({
  selected: Object.freeze({}),
  freeform: Object.freeze({}),
  freeformEnabled: Object.freeze({}),
});

/** Prototype-safe own-property lookup for a question's selected option IDs. */
export function readSelected(map: QuestionSelections, questionId: string): readonly string[] {
  return Object.hasOwn(map, questionId) ? (map[questionId] ?? []) : [];
}

/** Prototype-safe own-property lookup for a question's freeform text. */
export function readFreeform(map: QuestionFreeform, questionId: string): string {
  return Object.hasOwn(map, questionId) ? (map[questionId] ?? "") : "";
}

/** Prototype-safe own-property lookup for whether a question's freeform toggle is enabled. */
export function readFreeformEnabled(map: QuestionFreeformEnabled, questionId: string): boolean {
  return Object.hasOwn(map, questionId) ? Boolean(map[questionId]) : false;
}

const drafts = new Map<string, QuestionDraft>();
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch (error) {
      console.error("[questionDraftStore] subscriber failed", error);
    }
  }
}

export function subscribeQuestionDrafts(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function questionDraftKey(binding: QuestionDraftBinding): string {
  return JSON.stringify([
    binding.approvalId,
    binding.daemonEpoch,
    binding.connGen,
    binding.canonicalActionDigest,
  ]);
}

export function getQuestionDraft(binding: QuestionDraftBinding): QuestionDraft | undefined {
  return drafts.get(questionDraftKey(binding));
}

export function setQuestionDraft(binding: QuestionDraftBinding, draft: QuestionDraft): void {
  const hasContent =
    Object.values(draft.selected).some((ids) => ids.length > 0) ||
    Object.values(draft.freeform).some((text) => text.length > 0) ||
    Object.values(draft.freeformEnabled).some(Boolean);
  const key = questionDraftKey(binding);
  if (!hasContent) {
    if (drafts.delete(key)) notifyListeners();
    return;
  }
  drafts.set(key, draft);
  notifyListeners();
}

/** Bindings whose defaults were already placed, so an answer the user clears never comes back. */
const seeded = new Set<string>();
const MAX_SEEDED = 512;

/** Puts a request's default answers in place once, before the user has typed or picked anything. */
export function seedQuestionDraft(binding: QuestionDraftBinding, draft: QuestionDraft): void {
  const key = questionDraftKey(binding);
  if (seeded.has(key)) return;
  seeded.add(key);
  if (seeded.size > MAX_SEEDED) {
    const oldest = seeded.values().next().value;
    if (oldest !== undefined) seeded.delete(oldest);
  }
  if (drafts.has(key)) return;
  setQuestionDraft(binding, draft);
}

export function clearQuestionDraft(binding: QuestionDraftBinding): void {
  if (drafts.delete(questionDraftKey(binding))) notifyListeners();
}

export function clearAllQuestionDrafts(): void {
  seeded.clear();
  if (drafts.size === 0) return;
  drafts.clear();
  notifyListeners();
}

/** Reactive selector subscribing `QuestionCard` directly to this binding's draft (single source of truth). */
export function useQuestionDraft(binding: QuestionDraftBinding): QuestionDraft {
  const key = questionDraftKey(binding);
  return useSyncExternalStore(
    subscribeQuestionDrafts,
    () => drafts.get(key) ?? EMPTY_QUESTION_DRAFT,
    () => EMPTY_QUESTION_DRAFT,
  );
}

onCompanionUnauthorized(clearAllQuestionDrafts);
onCompanionCredentialChange(clearAllQuestionDrafts);
