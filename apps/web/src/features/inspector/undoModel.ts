/** What an undo can take back from one prompt, and what a conversation-only undo leaves as it is. */
import type { RewindPoint, RewindSupport, TurnChangeSet } from "@acr/shared-types";

/** How many turns of changes the undo dialog loads to count the files it leaves. */
export const CHANGES_LIMIT = 30;

/** Undo from this prompt takes back the conversation, and the CLI cannot put the files back. */
export function conversationOnly(support: RewindSupport, point: RewindPoint): boolean {
  return support.conversation && point.conversation && !(support.files && point.files);
}

export interface ChangedSince {
  /** Distinct files changed in this turn or later ones and not undone since; null when the loaded turns may not reach back to it. */
  count: number | null;
  /** The turn the review opens on: this prompt's turn when it changed files, else the oldest later one that did. */
  focusTurnId: string | null;
}

export function changedSince(turns: readonly TurnChangeSet[], point: Pick<RewindPoint, "turnId" | "startedAt">, limit: number): ChangedSince {
  const from = Date.parse(point.startedAt);
  const since = (turn: TurnChangeSet): boolean => turn.turnId === point.turnId || Date.parse(turn.startedAt) > from;
  const reached = turns.length < limit || turns.some((turn) => !since(turn) || turn.turnId === point.turnId);
  const kept = turns.filter((turn) => turn.rewoundAt === null && since(turn) && turn.files.length > 0);
  const oldest = [...kept].sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt))[0];
  const count = new Set(kept.flatMap((turn) => turn.files.map((file) => file.path))).size;
  return {
    count: count === 0 || reached ? count : null,
    focusTurnId: kept.some((turn) => turn.turnId === point.turnId) ? point.turnId : (oldest?.turnId ?? null),
  };
}
