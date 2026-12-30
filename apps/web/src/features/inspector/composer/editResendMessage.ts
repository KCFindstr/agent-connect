/**
 * Restores a previous human chat message into the composer draft for editing.
 * When the entry is still queued, verifies the authoritative queued payload can be restored
 * losslessly (full untruncated text, available owned attachments, file mentions, and no
 * unrecoverable attributed context) BEFORE cancelling the queued operation, guards async
 * replies with `ScopeOrigin`, stashes any existing composer draft (including attachments and
 * independent review context), and atomically replaces the draft so unrelated files never leak.
 */
import type { CancelQueuedPromptResult, PromptAttachment, QueuedPrompt, SeatId } from "@acr/shared-types";

import { translateCurrent } from "../../../i18n";
import type { ChatMessageEntry } from "../../../services";
import { rejectionMessage, toDaemonClientError } from "../../../services";
import { openBtwMentions, useGuildStore } from "../../../stores";
import type { ScopeOrigin } from "../../../stores/guild/support";
import { captureScopeOrigin, isScopeOriginActive } from "../../../stores/guild/support";
import { pushToast } from "../../../ui";
import type { DraftFile } from "./attachmentModel";
import type { Draft } from "./drafts";
import { hasDraftContent, readDraft, replaceDraft } from "./drafts";
import { stashFullDraft } from "./promptHistory";

export interface EditResendDeps {
  captureOrigin: () => ScopeOrigin;
  isOriginActive: (origin: ScopeOrigin) => boolean;
  listQueuedPrompts: (origin: ScopeOrigin, seatId: SeatId) => Promise<QueuedPrompt[]>;
  cancelQueuedPrompt: (
    origin: ScopeOrigin,
    operationId: string,
    expectedRevision: number,
  ) => Promise<CancelQueuedPromptResult>;
  promptQueueSupported: () => boolean;
  promptAttachmentsSupported: () => boolean;
  isSummaryView: () => boolean;
  readDraft: (key: string) => Draft;
  stashFullDraft: (key: string, draft: Draft) => void;
  replaceDraft: (key: string, draft: Draft) => void;
  notify: (toast: { tone: "info" | "warning"; title: string; message?: string }) => void;
  translate: typeof translateCurrent;
}

const DEFAULT_DEPS: EditResendDeps = {
  captureOrigin: () => captureScopeOrigin(useGuildStore.getState),
  isOriginActive: (origin) => isScopeOriginActive(useGuildStore.getState, origin),
  listQueuedPrompts: (origin, seatId) => origin.client.listQueuedPrompts(seatId),
  cancelQueuedPrompt: (origin, operationId, expectedRevision) =>
    origin.client.cancelQueuedPrompt(operationId, expectedRevision),
  promptQueueSupported: () => useGuildStore.getState().capabilities.promptQueue,
  promptAttachmentsSupported: () => useGuildStore.getState().capabilities.promptAttachments,
  isSummaryView: () => useGuildStore.getState().capabilities.runtimeDetail === "summary",
  readDraft,
  stashFullDraft,
  replaceDraft,
  notify: pushToast,
  translate: translateCurrent,
};

const inFlightQueuedEdits = new Set<string>();

function resolveQueuedOperationId(entry: ChatMessageEntry): string | null {
  if (entry.operationId && entry.operationId.trim() !== "") return entry.operationId;
  if (entry.id && !entry.id.startsWith("local-")) return entry.id;
  return null;
}

function draftFileFromAttachment(attachment: PromptAttachment): DraftFile {
  return {
    key: `restored:${attachment.attachmentId}`,
    name: attachment.name,
    kind: attachment.kind,
    sizeBytes: attachment.sizeBytes,
    state: "ready",
    attachment,
    previewUrl: null,
    error: null,
  };
}

function draftsMatch(a: Draft, b: Draft): boolean {
  if (a.text !== b.text) return false;
  if (a.files.length !== b.files.length) return false;
  if (a.mentions.length !== b.mentions.length) return false;
  if (a.artifactMentions.length !== b.artifactMentions.length) return false;
  if (a.btwMentions.length !== b.btwMentions.length) return false;
  if (a.lineComments.length !== b.lineComments.length) return false;
  if (a.imageAnnotations.length !== b.imageAnnotations.length) return false;
  for (let i = 0; i < a.files.length; i += 1) {
    if (a.files[i]?.attachment?.attachmentId !== b.files[i]?.attachment?.attachmentId) return false;
  }
  for (let i = 0; i < a.mentions.length; i += 1) {
    if (a.mentions[i] !== b.mentions[i]) return false;
  }
  return true;
}

function swapDraft(
  draftStorageKey: string,
  nextDraft: Draft,
  deps: Pick<EditResendDeps, "readDraft" | "stashFullDraft" | "replaceDraft">,
): void {
  const current = deps.readDraft(draftStorageKey);
  if (hasDraftContent(current) && !draftsMatch(current, nextDraft)) {
    deps.stashFullDraft(draftStorageKey, current);
  }
  deps.replaceDraft(draftStorageKey, nextDraft);
}

function canRestoreQueuedLosslessly(
  entry: ChatMessageEntry,
  queued: QueuedPrompt,
  deps: Pick<EditResendDeps, "promptAttachmentsSupported" | "isSummaryView">,
): boolean {
  if (queued.hasAttributedContext === true) return false;
  if (queued.isCommand === true) return false;
  // Never lift unredacted or divergent full queue text into a summary/redacted interface.
  if (deps.isSummaryView() && queued.text !== entry.text) return false;
  if (queued.attachments.length > 0) {
    if (!deps.promptAttachmentsSupported()) return false;
    if (queued.attachments.some((att) => att.available === false)) return false;
    // Require explicit backend per-principal confirmation that this caller owns every attachment
    // (distinguishes different Companion devices and rejects legacy responses that omit the flag).
    if (queued.attachmentsReattachable !== true) return false;
  }
  return true;
}

/**
 * Loads a previous human message into the composer draft at `draftStorageKey`.
 * If `entry.delivery === "queued"`, inspects the authoritative queued operation first, verifies
 * lossless restoration (including backend per-principal attachment ownership), cancels with
 * `expectedRevision` within the captured `ScopeOrigin`, stashes any existing composer draft
 * (preserving its files and review context), and replaces the draft with the queued item's
 * complete text, attachments, and mentions.
 * Returns `true` when the draft was updated, `false` when aborted or preserved in-queue.
 */
export async function editResendChatMessage(
  entry: ChatMessageEntry,
  draftStorageKey: string,
  targetSeatId: SeatId | null,
  overrides?: Partial<EditResendDeps>,
): Promise<boolean> {
  const deps: EditResendDeps = { ...DEFAULT_DEPS, ...overrides };

  if (entry.delivery !== "queued") {
    // Non-queued history entries restore the text and what it named; refuse attachment-only entries so we
    // never stash and clear the user's current draft into an empty composer.
    if (!entry.text.trim()) return false;
    const nextDraft: Draft = {
      text: entry.text,
      files: [],
      mentions: [...(entry.fileMentions ?? [])],
      artifactMentions: [...(entry.artifactMentions ?? [])],
      btwMentions: [...openBtwMentions(entry.btwMentions)],
      lineComments: [],
      imageAnnotations: [],
    };
    swapDraft(draftStorageKey, nextDraft, deps);
    return true;
  }

  if (!entry.text.trim() && (entry.attachments?.length ?? 0) === 0) return false;

  let origin: ScopeOrigin;
  try {
    origin = deps.captureOrigin();
  } catch (error) {
    deps.notify({
      tone: "warning",
      title: deps.translate("composer.queue.failed"),
      message: rejectionMessage(toDaemonClientError(error)),
    });
    return false;
  }

  const operationId = resolveQueuedOperationId(entry);
  if (!operationId || !targetSeatId || !deps.promptQueueSupported()) {
    deps.notify({
      tone: "info",
      title: deps.translate("composer.queue.editInPlaceOnly"),
    });
    return false;
  }

  if (inFlightQueuedEdits.has(operationId)) return false;
  inFlightQueuedEdits.add(operationId);
  try {
    const prompts = await deps.listQueuedPrompts(origin, targetSeatId);
    if (!deps.isOriginActive(origin)) return false;

    const queued = prompts.find((item) => item.operationId === operationId);
    if (!queued) {
      deps.notify({ tone: "info", title: deps.translate("composer.queue.alreadyStarted") });
      return false;
    }

    if (!canRestoreQueuedLosslessly(entry, queued, deps)) {
      deps.notify({ tone: "info", title: deps.translate("composer.queue.editInPlaceOnly") });
      return false;
    }

    const { outcome } = await deps.cancelQueuedPrompt(origin, operationId, queued.revision);
    if (!deps.isOriginActive(origin)) return false;

    if (outcome === "already_started") {
      deps.notify({ tone: "info", title: deps.translate("composer.queue.alreadyStarted") });
      return false;
    }
    if (outcome !== "cancelled") {
      return false;
    }

    const restoredDraft: Draft = {
      text: queued.text,
      files: queued.attachments.map(draftFileFromAttachment),
      mentions: queued.mentions.map((mention) => mention.path),
      artifactMentions: [],
      btwMentions: [],
      lineComments: [],
      imageAnnotations: [],
    };
    swapDraft(draftStorageKey, restoredDraft, deps);
    return true;
  } catch (error) {
    if (deps.isOriginActive(origin)) {
      deps.notify({
        tone: "warning",
        title: deps.translate("composer.queue.failed"),
        message: rejectionMessage(toDaemonClientError(error)),
      });
    }
    return false;
  } finally {
    inFlightQueuedEdits.delete(operationId);
  }
}
