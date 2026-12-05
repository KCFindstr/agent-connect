/** Unsent text, files and picked mentions per conversation, kept while a panel is closed, switched or enlarged. */
import type { DispatchTarget } from "@acr/shared-types";

import type { DraftFile } from "./attachmentModel";

export interface Draft {
  text: string;
  files: readonly DraftFile[];
  /** Project files picked, dropped or chosen from `@` for this draft; sent as mentions while the text still names them. */
  mentions: readonly string[];
}

const EMPTY: Draft = { text: "", files: [], mentions: [] };
const drafts = new Map<string, Draft>();
const listeners = new Set<() => void>();

/** `surface` keeps the quick prompt apart from the panel of the same agent. */
export function draftKey(surface: "panel" | "quick", target: DispatchTarget): string {
  return `${surface}:${JSON.stringify(target)}`;
}

export function readDraft(key: string): Draft {
  return drafts.get(key) ?? EMPTY;
}

export function writeDraft(key: string, patch: Partial<Draft>): void {
  const next = { ...readDraft(key), ...patch };
  if (next.text === "" && next.files.length === 0) drafts.delete(key);
  else drafts.set(key, next);
  for (const listener of listeners) listener();
}

const restoreListeners = new Set<(key: string, text: string) => void>();

/** Put text back into a composer, also one that is open now (the prompt of an undone turn). */
export function restoreDraftText(key: string, text: string): void {
  writeDraft(key, { text });
  for (const listener of restoreListeners) listener(key, text);
}

export function subscribeDraftRestore(listener: (key: string, text: string) => void): () => void {
  restoreListeners.add(listener);
  return () => restoreListeners.delete(listener);
}

export function subscribeDrafts(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
