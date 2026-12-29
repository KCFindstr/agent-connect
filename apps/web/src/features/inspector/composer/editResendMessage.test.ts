import type { PromptAttachment, QueuedPrompt } from "@acr/shared-types";

import type { ChatMessageEntry, DaemonClient } from "../../../services";
import { DaemonClientError } from "../../../services";
import type { ScopeOrigin } from "../../../stores/guild/support";
import type { Draft } from "./drafts";
import { readDraft, replaceDraft, resetDraftMemoryCache, writeDraft } from "./drafts";
import { editResendChatMessage } from "./editResendMessage";
import { clearStashedDraft, popStashedFullDraft, stashFullDraft } from "./promptHistory";
import { settleDraftFileUpload } from "./useAttachments";

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

function makeAttachment(id: string, name: string, available = true): PromptAttachment {
  return {
    attachmentId: id,
    name,
    mime: "text/plain",
    kind: "text",
    sizeBytes: 128,
    width: null,
    height: null,
    available,
    createdAt: "2026-12-14T00:00:00Z",
  };
}

function makeQueuedPrompt(overrides: Partial<QueuedPrompt> = {}): QueuedPrompt {
  return {
    operationId: "op-queued-1",
    seatId: "seat-1",
    text: "Original queued prompt",
    attachments: [],
    mentions: [],
    origin: "user",
    position: 1,
    revision: 1,
    createdAt: "2026-12-14T00:00:00Z",
    held: null,
    isCommand: false,
    hasAttributedContext: false,
    attachmentsReattachable: true,
    ...overrides,
  };
}

function makeMessage(overrides: Partial<ChatMessageEntry> = {}): ChatMessageEntry {
  return {
    id: "op-queued-1",
    createdAt: "2026-12-14T00:00:00Z",
    kind: "message",
    author: "human",
    authorLabel: "Guild Master",
    seatId: null,
    text: "Original queued prompt",
    delivery: "queued",
    operationId: "op-queued-1",
    ...overrides,
  };
}

function fakeOrigin(sessionGen = 1, epoch: number | null = 1): ScopeOrigin {
  return { client: {} as DaemonClient, sessionGen, epoch };
}

export async function runEditResendMessageTests(): Promise<{ passed: number }> {
  // 1. Long (20 KiB) queued prompt whose chat entry was truncated to 16 KiB restores full 20 KiB text
  //    and passes `expectedRevision` to cancelQueuedPrompt.
  {
    resetDraftMemoryCache();
    const key = "panel:seat-long";
    clearStashedDraft(key);
    const fullText = "A".repeat(20 * 1024);
    const truncatedPreview = fullText.slice(0, 16 * 1024);
    const cancelled: Array<[string, number]> = [];
    const ok = await editResendChatMessage(
      makeMessage({ id: "op-long-1", operationId: "op-long-1", text: truncatedPreview, truncated: true }),
      key,
      "seat-1",
      {
        captureOrigin: () => fakeOrigin(),
        isOriginActive: () => true,
        listQueuedPrompts: async () => [makeQueuedPrompt({ operationId: "op-long-1", text: fullText, revision: 3 })],
        cancelQueuedPrompt: async (_origin, opId, expectedRevision) => {
          cancelled.push([opId, expectedRevision]);
          return { outcome: "cancelled" };
        },
        promptQueueSupported: () => true,
        promptAttachmentsSupported: () => true,
        isSummaryView: () => false,
        readDraft,
        stashFullDraft,
        replaceDraft,
        notify: () => undefined,
      },
    );
    assert(ok === true, "20 KiB queued edit should succeed");
    assert(
      cancelled.length === 1 && cancelled[0]?.[0] === "op-long-1" && cancelled[0]?.[1] === 3,
      "must cancel queued operationId with its expectedRevision",
    );
    assert(
      readDraft(key).text === fullText && readDraft(key).text.length === 20 * 1024,
      "must restore full 20 KiB text rather than truncated chat entry",
    );
  }

  // 2. Interleaved edit conflict (rev 1 read, another client updates to rev 2 before cancel):
  //    cancel fails with REVISION_CONFLICT, preserving both the newer queued edit and existing draft.
  {
    resetDraftMemoryCache();
    const key = "panel:seat-rev-conflict";
    clearStashedDraft(key);
    replaceDraft(key, {
      text: "Keep my current draft",
      files: [],
      mentions: [],
      artifactMentions: [],
      btwMentions: [],
      lineComments: [],
      imageAnnotations: [],
    });
    const toasts: Array<{ tone: string; title: string; message?: string }> = [];
    const ok = await editResendChatMessage(
      makeMessage({ id: "op-rev", operationId: "op-rev", text: "v1 text" }),
      key,
      "seat-1",
      {
        captureOrigin: () => fakeOrigin(),
        isOriginActive: () => true,
        listQueuedPrompts: async () => [makeQueuedPrompt({ operationId: "op-rev", text: "v1 text", revision: 1 })],
        cancelQueuedPrompt: async (_origin, _opId, expectedRevision) => {
          assert(expectedRevision === 1, "must send observed revision 1");
          throw new DaemonClientError("REVISION_CONFLICT", "The queued prompt has changed");
        },
        promptQueueSupported: () => true,
        promptAttachmentsSupported: () => true,
        isSummaryView: () => false,
        readDraft,
        stashFullDraft,
        replaceDraft,
        notify: (toast) => toasts.push(toast),
      },
    );
    assert(ok === false, "revision conflict must abort edit-resend");
    assert(readDraft(key).text === "Keep my current draft", "existing draft must remain untouched on revision conflict");
    assert(popStashedFullDraft(key) === null, "existing draft must not be stashed on conflict");
    assert(toasts.length === 1 && toasts[0]?.tone === "warning", "revision conflict must inform the user");
  }

  // 3. Queued prompt with file A + mentions A while composer draft has file B + line comment:
  //    stashes draft B intact and replaces composer with ONLY file A + mentions A (no file B leak).
  {
    resetDraftMemoryCache();
    const key = "panel:seat-ab";
    clearStashedDraft(key);
    const attA = makeAttachment("att-A", "file-a.txt");
    const attB = makeAttachment("att-B", "file-b.txt");
    const draftB: Draft = {
      text: "Unsent draft B",
      files: [{
        key: "draft-b-key",
        name: attB.name,
        kind: attB.kind,
        sizeBytes: attB.sizeBytes,
        state: "ready",
        attachment: attB,
        previewUrl: null,
        error: null,
      }],
      mentions: ["src/b.ts"],
      artifactMentions: [{ artifactId: "art-b", title: "Spec B" }],
      btwMentions: [{ btwId: "btw-b", title: "Why B?" }],
      lineComments: [{
        id: "lc-b",
        targetKind: "file",
        relPath: "src/b.ts",
        title: "b.ts",
        startLine: 1,
        endLine: 3,
        body: "Keep comment B",
      }],
      imageAnnotations: [],
    };
    replaceDraft(key, draftB);

    const ok = await editResendChatMessage(
      makeMessage({ id: "op-ab", operationId: "op-ab", text: "Check @src/a.ts", attachments: [attA] }),
      key,
      "seat-1",
      {
        captureOrigin: () => fakeOrigin(),
        isOriginActive: () => true,
        listQueuedPrompts: async () => [
          makeQueuedPrompt({
            operationId: "op-ab",
            text: "Check @src/a.ts",
            attachments: [attA],
            mentions: [{ path: "src/a.ts" }],
            attachmentsReattachable: true,
          }),
        ],
        cancelQueuedPrompt: async () => ({ outcome: "cancelled" }),
        promptQueueSupported: () => true,
        promptAttachmentsSupported: () => true,
        isSummaryView: () => false,
        readDraft,
        stashFullDraft,
        replaceDraft,
        notify: () => undefined,
      },
    );
    assert(ok === true, "queued prompt with attachment A and mention A should succeed");
    const active = readDraft(key);
    assert(active.text === "Check @src/a.ts", "active draft text matches queued prompt A");
    assert(active.files.length === 1 && active.files[0]?.attachment?.attachmentId === "att-A", "active draft carries ONLY file A, never file B");
    assert(active.mentions.length === 1 && active.mentions[0] === "src/a.ts", "active draft carries queued mention A");
    assert(active.artifactMentions.length === 0 && active.btwMentions.length === 0 && active.lineComments.length === 0, "unrelated review context from draft B is cleared from active draft");

    const stashed = popStashedFullDraft(key);
    if (stashed === null) throw new Error("draft B must be stashed intact");
    assert(stashed.text === "Unsent draft B", "stashed draft keeps text B");
    assert(stashed.files.length === 1 && stashed.files[0]?.attachment?.attachmentId === "att-B", "stashed draft keeps file B");
    assert(stashed.lineComments.length === 1 && stashed.lineComments[0]?.id === "lc-b", "stashed draft keeps independent review context B");
  }

  // 4. Non-lossless items (attributed context, commands, unavailable/non-owned/unconfirmed
  //    attachments across two Companion devices, or summary/redacted mismatch) MUST NOT cancel.
  {
    resetDraftMemoryCache();
    const key = "panel:seat-guard";
    const cases: Array<{ label: string; queued: QueuedPrompt; summaryView?: boolean }> = [
      { label: "attributedContext", queued: makeQueuedPrompt({ operationId: "op-g1", hasAttributedContext: true }) },
      { label: "slashCommand", queued: makeQueuedPrompt({ operationId: "op-g2", isCommand: true, text: "/plan ship" }) },
      { label: "unavailableAttachment", queued: makeQueuedPrompt({ operationId: "op-g3", attachments: [makeAttachment("att-gone", "gone.png", false)], attachmentsReattachable: false }) },
      { label: "otherCompanionDeviceAttachment", queued: makeQueuedPrompt({ operationId: "op-g4", origin: "companion", attachments: [makeAttachment("att-dev-a", "phone.png", true)], attachmentsReattachable: false }) },
      { label: "unconfirmedAttachmentOwnership", queued: makeQueuedPrompt({ operationId: "op-g5", origin: "companion", attachments: [makeAttachment("att-legacy", "legacy.png", true)], attachmentsReattachable: undefined }) },
      { label: "redactedSummaryView", queued: makeQueuedPrompt({ operationId: "op-g6", text: "secret=sk-live-real" }), summaryView: true },
    ];
    for (const testCase of cases) {
      let cancelCalls = 0;
      const toasts: Array<{ tone: string; title: string }> = [];
      const ok = await editResendChatMessage(
        makeMessage({ id: testCase.queued.operationId, operationId: testCase.queued.operationId, text: "redacted preview" }),
        key,
        "seat-1",
        {
          captureOrigin: () => fakeOrigin(),
          isOriginActive: () => true,
          listQueuedPrompts: async () => [testCase.queued],
          cancelQueuedPrompt: async () => {
            cancelCalls += 1;
            return { outcome: "cancelled" };
          },
          promptQueueSupported: () => true,
          promptAttachmentsSupported: () => true,
          isSummaryView: () => testCase.summaryView === true,
          readDraft,
          stashFullDraft,
          replaceDraft,
          notify: (toast) => toasts.push(toast),
        },
      );
      assert(ok === false, `${testCase.label}: must refuse destructive cancel`);
      assert(cancelCalls === 0, `${testCase.label}: must preserve original queued operation`);
      assert(toasts.length === 1 && toasts[0]?.tone === "info", `${testCase.label}: must explain in-place edit`);
      assert(readDraft(key).text === "", `${testCase.label}: must not populate composer`);
    }
  }

  // 5. Delayed upload in draft B (both started before edit and started mid-cancel) settles into
  //    the stashed draft without discarding, while truly removed uploads still discard.
  {
    resetDraftMemoryCache();
    const key = "panel:seat-upload-stash";
    clearStashedDraft(key);
    replaceDraft(key, {
      text: "Draft B uploading",
      files: [{
        key: "uploading-b",
        name: "photo-b.png",
        kind: "image",
        sizeBytes: 2048,
        state: "adding",
        attachment: null,
        previewUrl: null,
        error: null,
      }],
      mentions: [],
      artifactMentions: [],
      btwMentions: [],
      lineComments: [],
      imageAnnotations: [],
    });

    let resolveCancel!: (res: { outcome: "cancelled" }) => void;
    const cancelPromise = new Promise<{ outcome: "cancelled" }>((resolve) => {
      resolveCancel = resolve;
    });
    const editPromise = editResendChatMessage(
      makeMessage({ id: "op-up", operationId: "op-up", text: "Queued A" }),
      key,
      "seat-1",
      {
        captureOrigin: () => fakeOrigin(),
        isOriginActive: () => true,
        listQueuedPrompts: async () => [makeQueuedPrompt({ operationId: "op-up", text: "Queued A" })],
        cancelQueuedPrompt: () => cancelPromise,
        promptQueueSupported: () => true,
        promptAttachmentsSupported: () => true,
        isSummaryView: () => false,
        readDraft,
        stashFullDraft,
        replaceDraft,
        notify: () => undefined,
      },
    );

    await new Promise((resolve) => setTimeout(resolve, 0));
    // Simulate a second file C starting to upload while cancel is in flight.
    writeDraft(key, {
      files: [
        ...readDraft(key).files,
        {
          key: "uploading-c",
          name: "doc-c.txt",
          kind: "text",
          sizeBytes: 512,
          state: "adding",
          attachment: null,
          previewUrl: null,
          error: null,
        },
      ],
    });

    resolveCancel({ outcome: "cancelled" });
    const ok = await editPromise;
    assert(ok === true, "edit should complete and stash both in-flight uploads");

    // Now the delayed uploads finish after draft B+C was stashed.
    const discarded: string[] = [];
    const settledB = makeAttachment("att-b-ready", "photo-b.png");
    const settledC = makeAttachment("att-c-ready", "doc-c.txt");
    const removedX = makeAttachment("att-x-removed", "removed.txt");
    settleDraftFileUpload(key, "uploading-b", { ok: true, attachment: settledB }, (att) => discarded.push(att.attachmentId));
    settleDraftFileUpload(key, "uploading-c", { ok: true, attachment: settledC }, (att) => discarded.push(att.attachmentId));
    settleDraftFileUpload(key, "deleted-x", { ok: true, attachment: removedX }, (att) => discarded.push(att.attachmentId));

    assert(discarded.length === 1 && discarded[0] === "att-x-removed", "only genuinely deleted uploads may be discarded");
    const restoredB = popStashedFullDraft(key);
    if (restoredB === null) throw new Error("stashed draft B must remain restorable");
    assert(
      restoredB.files.length === 2 &&
        restoredB.files[0]?.state === "ready" &&
        restoredB.files[0]?.attachment?.attachmentId === "att-b-ready" &&
        restoredB.files[1]?.state === "ready" &&
        restoredB.files[1]?.attachment?.attachmentId === "att-c-ready",
      "delayed uploads for stashed draft must settle to ready rather than getting stuck in adding",
    );
  }

  // 6. Stale async cancel reply after scope switch MUST NOT overwrite the new scope's draft.
  {
    resetDraftMemoryCache();
    const key = "panel:seat-scope";
    clearStashedDraft(key);
    let activeGen = 1;
    let resolveCancel!: (res: { outcome: "cancelled" }) => void;
    const cancelPromise = new Promise<{ outcome: "cancelled" }>((resolve) => {
      resolveCancel = resolve;
    });

    const editPromise = editResendChatMessage(
      makeMessage({ id: "op-stale-scope", operationId: "op-stale-scope", text: "Old scope queued" }),
      key,
      "seat-1",
      {
        captureOrigin: () => fakeOrigin(activeGen, 1),
        isOriginActive: (origin) => origin.sessionGen === activeGen,
        listQueuedPrompts: async () => [makeQueuedPrompt({ operationId: "op-stale-scope", text: "Old scope queued" })],
        cancelQueuedPrompt: () => cancelPromise,
        promptQueueSupported: () => true,
        promptAttachmentsSupported: () => true,
        isSummaryView: () => false,
        readDraft,
        stashFullDraft,
        replaceDraft,
        notify: () => undefined,
      },
    );

    await new Promise((resolve) => setTimeout(resolve, 0));
    activeGen = 2;
    replaceDraft(key, {
      text: "New scope draft",
      files: [],
      mentions: [],
      artifactMentions: [],
      btwMentions: [],
      lineComments: [],
      imageAnnotations: [],
    });

    resolveCancel({ outcome: "cancelled" });
    const ok = await editPromise;
    assert(ok === false, "late cancel reply from retired scope must be ignored");
    assert(readDraft(key).text === "New scope draft", "new scope draft must never be overwritten by stale cancel");
    assert(popStashedFullDraft(key) === null, "stale cancel must not stash or alter new scope state");
  }

  // 7. Already started race & non-queued attachment-only / text history entries.
  {
    resetDraftMemoryCache();
    const key = "panel:seat-race";
    clearStashedDraft(key);
    const toasts: Array<{ tone: string; title: string }> = [];
    const raceOk = await editResendChatMessage(
      makeMessage({ id: "local-123", operationId: "op-race-2" }),
      key,
      "seat-1",
      {
        captureOrigin: () => fakeOrigin(),
        isOriginActive: () => true,
        listQueuedPrompts: async () => [makeQueuedPrompt({ operationId: "op-race-2" })],
        cancelQueuedPrompt: async () => ({ outcome: "already_started" }),
        promptQueueSupported: () => true,
        promptAttachmentsSupported: () => true,
        isSummaryView: () => false,
        readDraft,
        stashFullDraft,
        replaceDraft,
        notify: (toast) => toasts.push(toast),
      },
    );
    assert(raceOk === false && readDraft(key).text === "", "already_started must abort restoring text");
    assert(toasts.length === 1 && toasts[0]?.tone === "info", "already_started must inform user");

    // Non-queued attachment-only history message must NOT stash or clear the user's current draft.
    const attB = makeAttachment("att-hist-b", "unrelated.txt");
    replaceDraft(key, {
      text: "Draft with B",
      files: [{
        key: "b",
        name: attB.name,
        kind: attB.kind,
        sizeBytes: attB.sizeBytes,
        state: "ready",
        attachment: attB,
        previewUrl: null,
        error: null,
      }],
      mentions: ["src/b.ts"],
      artifactMentions: [],
      btwMentions: [],
      lineComments: [],
      imageAnnotations: [],
    });
    const attOnlyHistoryOk = await editResendChatMessage(
      makeMessage({ delivery: "delivered", text: "   ", attachments: [makeAttachment("att-old", "old.png")] }),
      key,
      "seat-1",
      { readDraft, stashFullDraft, replaceDraft },
    );
    assert(attOnlyHistoryOk === false, "non-queued attachment-only message must be rejected");
    assert(readDraft(key).text === "Draft with B" && readDraft(key).files.length === 1, "active draft must stay untouched");
    assert(popStashedFullDraft(key) === null, "active draft must not be stashed for attachment-only history");

    // Non-queued text edit stashes file B and replaces active draft cleanly without file B.
    let cancelCalls = 0;
    const deliveredOk = await editResendChatMessage(
      makeMessage({ delivery: "delivered", text: "Earlier delivered prompt" }),
      key,
      "seat-1",
      {
        cancelQueuedPrompt: async () => {
          cancelCalls += 1;
          return { outcome: "cancelled" };
        },
        readDraft,
        stashFullDraft,
        replaceDraft,
      },
    );
    assert(deliveredOk === true && cancelCalls === 0, "non-queued edit skips queue cancellation");
    assert(readDraft(key).text === "Earlier delivered prompt" && readDraft(key).files.length === 0, "non-queued edit clears unrelated file B from active draft");
    assert(popStashedFullDraft(key)?.files[0]?.attachment?.attachmentId === "att-hist-b", "non-queued edit stashes file B safely");
  }

  return { passed: 7 };
}
