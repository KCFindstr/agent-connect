import { composeQuestDescription, inferAttachmentKind, splitQuestAttachments } from "./questAttachments";
import {
  buildTaskEditSavePlan,
  toggleQuestStatusSelection,
  useWhiteboardDraftStore,
  whiteboardPostAuthorDisplay,
  whiteboardPostAuthorSeatId,
} from "./whiteboardDrafts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`questAttachments.test.ts: ${msg}`);
}

export function runQuestAttachmentsTests(): { passed: number } {
  let passed = 0;

  // 1. Standalone artifact lines (including trailing space and multiple links on one line) extract cleanly.
  {
    const raw = "[image.png](acr://artifact/270722e7-5f95-4910-8bdd-051d68c76e8f) \n这个应该显示5h和7d额度\n\n[spec.md](acr://artifact/spec-1) [log.txt](acr://artifact/log-2)";
    const split = splitQuestAttachments(raw);
    assert(split.bodyText === "这个应该显示5h和7d额度", `unexpected body: ${JSON.stringify(split.bodyText)}`);
    assert(split.attachments.length === 3, `expected 3 attachments, got ${split.attachments.length}`);
    assert(split.attachments[0]?.artifactId === "270722e7-5f95-4910-8bdd-051d68c76e8f" && split.attachments[0].label === "image.png", "first attachment parsed");
    assert(split.attachments[1]?.artifactId === "spec-1" && split.attachments[2]?.artifactId === "log-2", "multi-link line parsed");

    const composed = composeQuestDescription(split.bodyText, split.attachments);
    const roundTrip = splitQuestAttachments(composed);
    assert(roundTrip.bodyText === split.bodyText, "body round-trips cleanly");
    assert(roundTrip.attachments.length === 3 && roundTrip.attachments[0]?.artifactId === "270722e7-5f95-4910-8bdd-051d68c76e8f", "attachments round-trip cleanly");
    passed += 1;
  }

  // 2. Inline mid-sentence links and links inside fenced code blocks stay in prose.
  {
    const raw = "See [inline.png](acr://artifact/inline-1) for context.\n```md\n[code.png](acr://artifact/code-1)\n```\n[card.png](acr://artifact/card-1)";
    const split = splitQuestAttachments(raw);
    assert(split.attachments.length === 1 && split.attachments[0]?.artifactId === "card-1", "only standalone non-code attachment extracted");
    assert(split.bodyText.includes("[inline.png](acr://artifact/inline-1)"), "inline link preserved");
    assert(split.bodyText.includes("[code.png](acr://artifact/code-1)"), "fenced code block preserved");
    passed += 1;
  }

  // 3. MIME / filename kind inference matches chat preview icons.
  {
    assert(inferAttachmentKind("image/png", "shot.png") === "image", "image mime");
    assert(inferAttachmentKind("application/pdf", "doc.pdf") === "pdf", "pdf mime");
    assert(inferAttachmentKind("text/markdown", "notes.md") === "text", "markdown text");
    assert(inferAttachmentKind("application/octet-stream", "archive.zip") === "other", "binary other");
    passed += 1;
  }

  // 4. Draft baseline & conflict detection protects concurrent peer edits across tab switches.
  {
    useWhiteboardDraftStore.getState().resetAll();
    const baseTask = { taskId: "t-1", title: "Original", descriptionMd: "Original desc", version: 3 };
    useWhiteboardDraftStore.getState().startTaskEdit(baseTask);
    useWhiteboardDraftStore.getState().patchTaskEdit("t-1", { title: "Updated title" });
    const draft = useWhiteboardDraftStore.getState().taskEditById["t-1"]!;

    // Peer updated descriptionMd -> v4 while user only edited title: patch MUST omit stale descriptionMd!
    const nonOverlapping = buildTaskEditSavePlan(
      { title: "Original", descriptionMd: "Peer edited desc", version: 4 },
      draft,
    );
    assert(
      nonOverlapping.kind === "save" &&
        nonOverlapping.patch.title === "Updated title" &&
        nonOverlapping.patch.descriptionMd === undefined,
      "non-overlapping peer edit only sends dirty title and preserves peer description",
    );

    // Peer ALSO edited title -> v4: MUST report conflict instead of silently overwriting!
    const overlapping = buildTaskEditSavePlan(
      { title: "Peer title", descriptionMd: "Original desc", version: 4 },
      draft,
    );
    assert(overlapping.kind === "conflict" && overlapping.remoteTitleChanged, "overlapping edit flagged as conflict");

    // Rebase keepDraft when remote changed BOTH title and description while user only edited title:
    // MUST preserve only dirty title and adopt remote description so description is never overwritten!
    const remoteBoth1 = { taskId: "t-1", title: "Peer title", descriptionMd: "Peer desc", version: 4 };
    useWhiteboardDraftStore.getState().rebaseTaskEdit(remoteBoth1, "keepDraft");
    const rebasedTitleOnly = useWhiteboardDraftStore.getState().taskEditById["t-1"]!;
    assert(rebasedTitleOnly.title === "Updated title" && rebasedTitleOnly.description === "Peer desc", "keepDraft copies untouched remote description");
    const planTitleOnly = buildTaskEditSavePlan(remoteBoth1, rebasedTitleOnly);
    assert(
      planTitleOnly.kind === "save" &&
        planTitleOnly.expectedVersion === 4 &&
        planTitleOnly.patch.title === "Updated title" &&
        planTitleOnly.patch.descriptionMd === undefined,
      "rebased title-only overwrite sends ONLY title and never overwrites remote description",
    );

    // Reverse direction: user only edited description, remote changed BOTH title and description!
    useWhiteboardDraftStore.getState().startTaskEdit({ taskId: "t-2", title: "Old T", descriptionMd: "Old D", version: 1 });
    useWhiteboardDraftStore.getState().patchTaskEdit("t-2", { description: "Local D" });
    const remoteBoth2 = { taskId: "t-2", title: "Remote T", descriptionMd: "Remote D", version: 2 };
    const conflict2 = buildTaskEditSavePlan(remoteBoth2, useWhiteboardDraftStore.getState().taskEditById["t-2"]!);
    assert(conflict2.kind === "conflict" && conflict2.remoteDescChanged, "overlapping description flagged as conflict");
    useWhiteboardDraftStore.getState().rebaseTaskEdit(remoteBoth2, "keepDraft");
    const rebasedDescOnly = useWhiteboardDraftStore.getState().taskEditById["t-2"]!;
    assert(rebasedDescOnly.title === "Remote T" && rebasedDescOnly.description === "Local D", "keepDraft copies untouched remote title");
    const planDescOnly = buildTaskEditSavePlan(remoteBoth2, rebasedDescOnly);
    assert(
      planDescOnly.kind === "save" &&
        planDescOnly.expectedVersion === 2 &&
        planDescOnly.patch.title === undefined &&
        planDescOnly.patch.descriptionMd === "Local D",
      "rebased description-only overwrite sends ONLY descriptionMd and never overwrites remote title",
    );
    passed += 1;
  }

  // 5. Store-backed pending state & draft generation prevent duplicate submits and stale clears.
  {
    useWhiteboardDraftStore.getState().resetAll();
    const store = useWhiteboardDraftStore.getState();
    store.setCommsDraft("pod-1", "First message");
    const rev1 = useWhiteboardDraftStore.getState().beginCommsSend("pod-1");
    assert(rev1 !== null, "first send starts cleanly");
    assert(useWhiteboardDraftStore.getState().beginCommsSend("pod-1") === null, "concurrent duplicate send blocked");

    // Simulate user editing remounted draft while first send is still in flight:
    useWhiteboardDraftStore.getState().setCommsDraft("pod-1", "Second message typed during send");
    const cleared = useWhiteboardDraftStore.getState().finishCommsSend("pod-1", rev1!, true);
    assert(!cleared, "old send completion does not clear newer draft");
    assert(
      useWhiteboardDraftStore.getState().commsByPod["pod-1"]?.text === "Second message typed during send",
      "newer comms text preserved",
    );

    // NewQuestForm same generation guard:
    useWhiteboardDraftStore.getState().patchNewQuest("pod-1", { title: "Quest A" });
    const qRev = useWhiteboardDraftStore.getState().beginNewQuestSave("pod-1");
    assert(qRev !== null && useWhiteboardDraftStore.getState().beginNewQuestSave("pod-1") === null, "new quest blocks duplicate save");
    useWhiteboardDraftStore.getState().patchNewQuest("pod-1", { title: "Quest B" });
    assert(!useWhiteboardDraftStore.getState().finishNewQuestSave("pod-1", qRev!, true), "old quest save does not wipe newer draft");
    assert(useWhiteboardDraftStore.getState().newQuestByPod["pod-1"]?.title === "Quest B", "newer quest draft preserved");
    useWhiteboardDraftStore.getState().resetAll();
    passed += 1;
  }

  // 6. Quest status filters support multi-select with "all" reset and empty fallback.
  {
    let sel = toggleQuestStatusSelection([], "in_progress");
    assert(sel.join(",") === "in_progress", "selecting one status from all activates only that status");
    sel = toggleQuestStatusSelection(sel, "review");
    assert(sel.join(",") === "in_progress,review", "selecting a second status keeps both in canonical order");
    sel = toggleQuestStatusSelection(sel, "todo");
    assert(sel.join(",") === "todo,in_progress,review", "canonical lane order is preserved regardless of click order");
    sel = toggleQuestStatusSelection(sel, "in_progress");
    assert(sel.join(",") === "todo,review", "clicking an active status toggles it off");
    sel = toggleQuestStatusSelection(sel, "all");
    assert(sel.length === 0, "clicking all resets back to all");
    sel = toggleQuestStatusSelection(["blocked"], "blocked");
    assert(sel.length === 0, "deselecting the last active status falls back to all");
    passed += 1;
  }

  // 7. Native projection posts keep their CLI/source author label and resolve sourceInstanceId for avatars.
  {
    const nativePost = {
      channel: "native_projection" as const,
      authorSeatId: null,
      sourceInstanceId: "seat-gemini-lead",
      authorLabel: "Antigravity",
    };
    assert(
      whiteboardPostAuthorDisplay(nativePost, "岛风风") === "Antigravity",
      "native_projection post must never replace source_label with preferredUserName",
    );
    assert(
      whiteboardPostAuthorSeatId(nativePost) === "seat-gemini-lead",
      "native_projection post resolves sourceInstanceId for seat avatar",
    );
    const humanGuildPost = {
      channel: "guild" as const,
      authorSeatId: null,
      sourceInstanceId: null,
      authorLabel: "Guild Master",
    };
    assert(
      whiteboardPostAuthorDisplay(humanGuildPost, "岛风风") === "岛风风",
      "human guild post still displays preferredUserName",
    );
    assert(
      whiteboardPostAuthorDisplay(humanGuildPost, "   ") === "Guild Master",
      "blank preferredUserName falls back to authorLabel",
    );
    const agentGuildPost = {
      channel: "guild" as const,
      authorSeatId: "seat-claude-lead",
      sourceInstanceId: null,
      authorLabel: "Claude",
    };
    assert(
      whiteboardPostAuthorDisplay(agentGuildPost, "岛风风") === "Claude",
      "agent guild post keeps agent authorLabel",
    );
    passed += 1;
  }

  return { passed };
}
