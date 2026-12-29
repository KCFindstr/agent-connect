import {
  MAX_ARTIFACT_MENTIONS,
  MAX_ATTRIBUTED_BLOCKS,
  MAX_ATTRIBUTED_BLOCK_BYTES,
  MAX_ATTRIBUTED_TOTAL_BYTES,
  MAX_BTW_MENTIONS,
} from "@acr/shared-types";
import type { WhiteboardArtifact } from "@acr/shared-types";

import { createDemoSandboxClient } from "../../../services/demoSandbox";
import { DaemonClientError } from "../../../services/errors";
import { assertValidProjectPatch, hasProjectChanges } from "../../../services/projectPatch";
import { isArtifactMentionList, isAttributedContextBlock } from "../../../services/wireGuards";
import {
  attributedContextBlockBytes,
  buildOperationAdmissionRequest,
  preparePromptSubmission,
  firstReviewBatch,
  reviewContextFits,
  detectToken,
  draftHighlights,
  filterArtifacts,
  filterBtws,
  filterCommands,
  matchCommandInvocation,
  insertArtifactChipReference,
  toArtifactDraftRef,
} from "./composerModel";
import type { ArtifactDraftRef, DraftImageAnnotation, DraftLineComment } from "./drafts";

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`composerModel: ${message}`);
}

function makeArtifact(overrides: Partial<WhiteboardArtifact> & { artifactId: string; title: string }): WhiteboardArtifact {
  return {
    projectId: "pod-core",
    sha256: "a".repeat(64),
    byteSize: 1024,
    mimeType: "text/markdown",
    sourceBranch: "main",
    sourceCommitSha: "abc1234",
    sourceRelPath: "docs/plan.md",
    pinnedBySeatId: "seat-claude",
    createdAt: "2026-12-01T10:00:00Z",
    ...overrides,
  };
}

export async function runComposerModelTests(): Promise<{ passed: number }> {
  let passed = 0;

  const draft = ' /plan @"a b.ts" [文档](https://example.org/a_(b))，https://example.org/a_(b)。\nhttp://localhost:8080/?q=1&x=2！ https://user:secret@example.org/ javascript:alert(1)';
  const tokens = draftHighlights(draft, [], null, ["a b.ts"], true).map(({ start, end }) => draft.slice(start, end));
  assert(tokens.join(" ") === '/plan @"a b.ts" https://example.org/a_(b) https://example.org/a_(b) http://localhost:8080/?q=1&x=2', "inline ranges preserve offsets, links and quoted paths");
  passed++;

  // 1. detectToken: #query vs # Heading, ## Heading, inline #, @query, /command.
  const bareHash = detectToken("#", 1);
  assert(bareHash.kind === "artifact" && bareHash.query === "" && bareHash.start === 0 && bareHash.end === 1, "bare # opens artifact picker");

  const startHash = detectToken("#Report", 7);
  assert(startHash.kind === "artifact" && startHash.query === "report" && startHash.start === 0 && startHash.end === 7, "leading #query lowercases query");

  const afterSpace = detectToken("review #arch", 12);
  assert(afterSpace.kind === "artifact" && afterSpace.query === "arch" && afterSpace.start === 7 && afterSpace.end === 12, "space-preceded #query triggers");

  const afterNewline = detectToken("line 1\n#spec", 12);
  assert(afterNewline.kind === "artifact" && afterNewline.query === "spec" && afterNewline.start === 7 && afterNewline.end === 12, "newline-preceded #query triggers");

  assert(detectToken("# ", 2).kind === "none", "# followed by space does not trigger");
  assert(detectToken("# Heading", 9).kind === "none", "markdown H1 heading never triggers");
  assert(detectToken("## Heading", 10).kind === "none", "markdown H2 heading never triggers");
  assert(detectToken("##", 2).kind === "none", "double ## never triggers");
  assert(detectToken("https://example.com#section", 27).kind === "none", "mid-word URL anchor never triggers");
  assert(detectToken("issue#42", 8).kind === "none", "mid-word issue#id never triggers");
  assert(detectToken("line 1\n# Heading", 16).kind === "none", "heading after newline never triggers");

  const mention = detectToken("ask @claude", 11);
  assert(mention.kind === "mention" && mention.query === "claude" && mention.start === 4 && mention.end === 11, "@query keeps working");
  // Scripts written without spaces don't need one before @ or #.
  const afterKanji = detectToken("请问@cla", 6);
  assert(afterKanji.kind === "mention" && afterKanji.query === "cla" && afterKanji.start === 2 && afterKanji.end === 6, "@ right after Chinese text triggers");
  const afterKana = detectToken("これを#spec", 8);
  assert(afterKana.kind === "artifact" && afterKana.query === "spec" && afterKana.start === 3 && afterKana.end === 8, "# right after kana triggers");
  const afterCjkComma = detectToken("好的，@claude", 11);
  assert(afterCjkComma.kind === "mention" && afterCjkComma.query === "claude" && afterCjkComma.start === 3, "@ right after a CJK comma triggers");
  assert(detectToken("mail me at name@example", 23).kind === "none", "email-like @ after Latin text never triggers");
  assert(detectToken("ขอบคุณ@claude", 13).kind === "mention", "@ right after Thai text triggers");
  assert(detectToken("ཀ་ཁ@claude", 10).kind === "mention", "@ right after Tibetan text triggers");
  assert(detectToken("サーバー@claude", 11).kind === "mention", "@ right after the Japanese long vowel mark triggers");
  assert(detectToken("「#spec", 6).kind === "artifact", "# right after a CJK bracket triggers");
  assert(detectToken("привет@claude", 13).kind === "none", "@ after Cyrillic, which uses spaces, still needs one");
  assert(detectToken("안녕@claude", 9).kind === "none", "@ after Korean, which uses spaces, still needs one");
  assert(detectToken("(@claude", 8).kind === "mention", "@ right after an opening bracket triggers");
  assert(detectToken("(#spec", 6).kind === "none", "# after ASCII punctuation still needs a space");
  const cmd = detectToken("/review", 7);
  assert(cmd.kind === "command" && cmd.query === "review", "/command keeps working");
  passed += 1;

  // 2. filterArtifacts: matching, ranking, and recency ordering.
  const artifacts: WhiteboardArtifact[] = [
    makeArtifact({
      artifactId: "art-1",
      title: "Architecture Spec",
      sourceRelPath: "docs/architecture.md",
      createdAt: "2026-12-01T10:00:00Z",
    }),
    makeArtifact({
      artifactId: "art-2",
      title: "Spec",
      sourceRelPath: "docs/spec.md",
      createdAt: "2026-12-02T10:00:00Z",
    }),
    makeArtifact({
      artifactId: "art-3",
      title: "Bench Chart",
      mimeType: "image/png",
      sourceRelPath: "reports/bench-chart.png",
      createdAt: "2026-12-03T10:00:00Z",
    }),
  ];

  const allByRecency = filterArtifacts(artifacts, "");
  assert(allByRecency.map((a) => a.artifactId).join(",") === "art-3,art-2,art-1", "empty query sorts newest first");

  const specMatches = filterArtifacts(artifacts, "spec");
  assert(specMatches[0]?.artifactId === "art-2" && specMatches[1]?.artifactId === "art-1", "exact title ranks ahead of substring match");

  const mimeMatches = filterArtifacts(artifacts, "image/png");
  assert(mimeMatches.length === 1 && mimeMatches[0]?.artifactId === "art-3", "matches by mimeType");

  const limited = filterArtifacts(artifacts, "", 2);
  assert(limited.length === 2, "limit cap is respected");
  passed += 1;

  // 3. insertArtifactChipReference: non-corrupting token removal, deduplication, and cap.
  const ref1 = toArtifactDraftRef(artifacts[0]!);
  const ref2 = toArtifactDraftRef(artifacts[1]!);

  const mid = insertArtifactChipReference("check #arch please", { start: 6, end: 11 }, [], ref1);
  assert(mid.value === "check please" && mid.caret === 6 && mid.added && mid.artifactMentions.length === 1, "middle #query collapses cleanly to one space");

  const start = insertArtifactChipReference("#arch check this", { start: 0, end: 5 }, [], ref1);
  assert(start.value === "check this" && start.caret === 0, "leading #query trims following space");

  const beforeNewline = insertArtifactChipReference("check #arch\nnext line", { start: 6, end: 11 }, [], ref1);
  assert(beforeNewline.value === "check\nnext line" && beforeNewline.caret === 5, "preserves newline after #query");

  const noToken = insertArtifactChipReference("keep my text", null, [ref1], ref2);
  assert(noToken.value === "keep my text" && noToken.artifactMentions.length === 2, "null token adds chip without mutating text");

  const dedup = insertArtifactChipReference("hello", null, [ref1], ref1);
  assert(dedup.artifactMentions.length === 1 && !dedup.added && !dedup.atLimit, "duplicate artifactId is deduplicated");

  const fullList: ArtifactDraftRef[] = Array.from({ length: MAX_ARTIFACT_MENTIONS }, (_, idx) => ({
    artifactId: `art-cap-${idx}`,
    title: `Artifact ${idx}`,
  }));
  const overCap = insertArtifactChipReference("hello #new", { start: 6, end: 10 }, fullList, ref2);
  assert(overCap.atLimit && !overCap.added && overCap.artifactMentions.length === MAX_ARTIFACT_MENTIONS, "enforces MAX_ARTIFACT_MENTIONS cap");
  passed += 1;

  // 4. buildOperationAdmissionRequest: artifactMentions + attributedContext blocks + byte/count caps.
  const comments: DraftLineComment[] = [
    {
      id: "c1",
      targetKind: "artifact",
      artifactId: "art-1",
      title: "Architecture Spec",
      startLine: 12,
      endLine: 18,
      selectedText: "ctx.setOccluded(true)",
      contextBefore: "// pause 3D canvas",
      contextAfter: "return;",
      body: "Ensure restore triggers immediate repaint.",
    },
    {
      id: "c2",
      targetKind: "diff",
      relPath: "src/main.ts",
      title: "src/main.ts",
      startLine: 40,
      endLine: 40,
      body: "Avoid non-null assertion here.",
    },
  ];
  const annotations: DraftImageAnnotation[] = [
    {
      id: "img-1",
      artifactId: "art-3",
      title: "Bench Chart",
      shape: "box",
      rect: { x: 0.1, y: 0.2, width: 0.3, height: 0.25 },
      body: "Spike on frame 120.",
    },
  ];

  const req = buildOperationAdmissionRequest({
    clientRequestId: "req-1",
    target: { kind: "seat", seatId: "seat-claude" },
    text: "  Please address these review notes  ",
    artifactMentions: [ref1, ref1, ref2],
    fileMentions: ["src/main.ts", "src/main.ts"],
    attachmentIds: ["att-1"],
    lineComments: comments,
    imageAnnotations: annotations,
  });

  assert(req.input.kind === "literal_prompt" && req.input.text === "Please address these review notes", "trims prompt text");
  if (req.input.kind !== "literal_prompt") throw new Error("expected literal_prompt");
  assert(req.artifactMentions?.length === 2 && req.artifactMentions[0]?.artifactId === "art-1", "deduplicates artifactMentions");
  assert(req.mentions?.length === 1 && req.mentions[0]?.path === "src/main.ts", "deduplicates file mentions");
  assert(req.attachmentIds?.length === 1 && req.attachmentIds[0] === "att-1", "carries attachmentIds");
  assert(req.input.attributedContext.length === 3, "includes both line comments and image annotation blocks");
  assert(
    req.input.attributedContext[0]?.sourceKind === "artifact_comment" &&
      req.input.attributedContext[0].content.includes("L12-L18") &&
      req.input.attributedContext[0].content.includes("Ensure restore triggers immediate repaint."),
    "formats artifact comment block with line range and body",
  );
  assert(
    req.input.attributedContext[1]?.sourceKind === "diff_comment" &&
      req.input.attributedContext[1].sourceLabel === "src/main.ts (L40)",
    "formats single-line diff comment cleanly",
  );
  assert(
    req.input.attributedContext[2]?.sourceKind === "image_annotation" &&
      req.input.attributedContext[2].content.includes("x=0.1000"),
    "formats image annotation with normalized coordinates",
  );
  assert(req.input.attributedContext.every(isAttributedContextBlock), "every block passes wire guard");

  // Enforce server-side MAX_ATTRIBUTED_BLOCKS, MAX_ATTRIBUTED_BLOCK_BYTES, and MAX_ATTRIBUTED_TOTAL_BYTES
  // including sourceKind + sourceLabel + content UTF-8 bytes and reserved artifactMention slots/bytes.
  const hugeComments: DraftLineComment[] = Array.from({ length: MAX_ATTRIBUTED_BLOCKS + 5 }, (_, idx) => ({
    id: `huge-${idx}`,
    targetKind: "file",
    relPath: `src/f${idx}.ts`,
    title: `f${idx}-${"标题".repeat(20)}.ts`,
    startLine: 1,
    endLine: 2,
    body: "x".repeat(MAX_ATTRIBUTED_BLOCK_BYTES + 2048),
  }));
  const { request: cappedReq, contextFits } = preparePromptSubmission({
    clientRequestId: "req-cap",
    target: { kind: "seat", seatId: "seat-claude" },
    text: "Check all",
    lineComments: hugeComments,
  });
  const blocks = cappedReq.input.kind === "literal_prompt" ? cappedReq.input.attributedContext : [];
  const totalBytes = blocks.reduce((sum, block) => sum + attributedContextBlockBytes(block), 0);
  assert(!contextFits, "oversized reviews are identified before dispatch");
  assert(blocks.length <= MAX_ATTRIBUTED_BLOCKS, "caps attributedContext block count");
  assert(
    blocks.every((block) => attributedContextBlockBytes(block) <= MAX_ATTRIBUTED_BLOCK_BYTES),
    "caps per-block UTF-8 bytes including sourceKind and sourceLabel",
  );
  assert(totalBytes <= MAX_ATTRIBUTED_TOTAL_BYTES, "caps total attributedContext UTF-8 bytes including headers");

  const repeatedReview = { artifactMentions: [], btwMentions: [], lineComments: Array.from({ length: MAX_ATTRIBUTED_BLOCKS + 2 }, (_, idx) => ({
    id: String(idx), targetKind: "file" as const, title: "review.txt", startLine: idx + 1, endLine: idx + 1, body: "Check this",
  })), imageAnnotations: [] };
  const firstBatch = firstReviewBatch(repeatedReview);
  assert(!reviewContextFits(repeatedReview) && firstBatch?.count === MAX_ATTRIBUTED_BLOCKS, "overflow offers a counted batch");
  assert(firstBatch !== null && firstBatch.lineComments.at(-1)?.id === String(MAX_ATTRIBUTED_BLOCKS - 1) && reviewContextFits(firstBatch), "only the first fitting comments are included");
  assert(firstReviewBatch({ ...repeatedReview, lineComments: hugeComments }) === null, "a single oversized item is never silently truncated");

  // Combined artifactMentions + attributedContext reservation.
  const manySmallComments: DraftLineComment[] = Array.from({ length: MAX_ATTRIBUTED_BLOCKS }, (_, idx) => ({
    id: `small-${idx}`,
    targetKind: "file",
    relPath: `src/s${idx}.ts`,
    title: `s${idx}.ts`,
    startLine: idx + 1,
    endLine: idx + 1,
    body: "ok",
  }));
  const combinedReq = buildOperationAdmissionRequest({
    clientRequestId: "req-combined",
    target: { kind: "seat", seatId: "seat-claude" },
    text: "Review with artifact mentions",
    artifactMentions: [ref1, ref2],
    lineComments: manySmallComments,
  });
  const combinedBlocks = combinedReq.input.kind === "literal_prompt" ? combinedReq.input.attributedContext : [];
  assert(
    combinedBlocks.length === MAX_ATTRIBUTED_BLOCKS - 2,
    `reserves 1 block slot per artifactMention (got ${combinedBlocks.length})`,
  );

  const combinedLargeReq = buildOperationAdmissionRequest({
    clientRequestId: "req-combined-bytes",
    target: { kind: "seat", seatId: "seat-claude" },
    text: "Review large comments with artifact mentions",
    artifactMentions: [ref1, ref2],
    lineComments: hugeComments,
  });
  const combinedLargeBlocks =
    combinedLargeReq.input.kind === "literal_prompt" ? combinedLargeReq.input.attributedContext : [];
  const combinedLargeBytes = combinedLargeBlocks.reduce((sum, block) => sum + attributedContextBlockBytes(block), 0);
  assert(
    combinedLargeBytes <= MAX_ATTRIBUTED_TOTAL_BYTES - 2 * 512,
    "reserves byte allowance for daemon-appended artifact_mention blocks",
  );
  passed += 1;

  // Side chats: `@btw` lists them all, other text searches their questions, and they go out by id with room kept.
  const btws = [{ btwId: "btw-1", title: "Where is the retry limit?" }, { btwId: "btw-2", title: "重试的上限在哪" }];
  assert([filterBtws(btws, ""), filterBtws(btws, "BT")].every((found) => found.length === 2), "@ and @btw offer every side chat");
  assert(filterBtws(btws, "retry").length === 1 && filterBtws(btws, "上限")[0]?.btwId === "btw-2" && filterBtws(btws, "nope").length === 0, "other text searches their questions");
  const withBtws = buildOperationAdmissionRequest({
    clientRequestId: "req-btw",
    target: { kind: "seat", seatId: "seat-claude" },
    text: "Go with that",
    btwMentions: [btws[0]!, btws[0]!, ...Array.from({ length: MAX_BTW_MENTIONS }, (_, idx) => ({ btwId: `more-${idx}`, title: "" }))],
    lineComments: hugeComments,
  });
  const besideBtws = withBtws.input.kind === "literal_prompt" ? withBtws.input.attributedContext : [];
  assert(withBtws.btwMentions?.length === MAX_BTW_MENTIONS && withBtws.btwMentions[0]?.btwId === "btw-1" && !("title" in withBtws.btwMentions[0]), "side chats go by id, once each, up to the cap");
  assert(besideBtws.reduce((sum, block) => sum + attributedContextBlockBytes(block), 0) <= MAX_ATTRIBUTED_TOTAL_BYTES - MAX_BTW_MENTIONS * 8 * 1024, "room is kept for what was said in them");
  assert(!("btwMentions" in combinedReq), "a prompt without side chats does not name any");
  passed += 1;

  // 5. Transport & demoSandbox wiring: wireGuards, projectPatch coordinatorSeatId, and cross-project artifact validation.
  assert(isArtifactMentionList([{ artifactId: "art-1" }]), "valid artifactMention passes guard");
  assert(!isArtifactMentionList([{ artifactId: "" }]), "empty artifactId fails guard");
  assert(!isArtifactMentionList([{ artifactId: "art-1", extra: true }]), "unknown field fails guard");
  assert(hasProjectChanges({ projectId: "pod-1", coordinatorSeatId: "seat-1" }), "hasProjectChanges detects coordinatorSeatId");
  assert(hasProjectChanges({ projectId: "pod-1", coordinatorSeatId: null }), "hasProjectChanges detects clearing coordinatorSeatId");
  let badCoordThrew = false;
  try {
    assertValidProjectPatch({ projectId: "pod-1", coordinatorSeatId: "   " });
  } catch (error) {
    badCoordThrew = error instanceof DaemonClientError && error.code === "INVALID_INPUT";
  }
  assert(badCoordThrew, "blank coordinatorSeatId rejected by assertValidProjectPatch");

  const demo = createDemoSandboxClient();
  try {
    const snap = await demo.getCampusSnapshot();
    const project = snap.projects[0];
    const seat = snap.seats.find((s) => s.projectId === project?.id && s.lifecycleState !== "retired");
    assert(project !== undefined && seat !== undefined, "demo has project and active seat");

    const updated = await demo.updateProject({
      projectId: project!.id,
      coordinatorSeatId: seat!.seatId,
      expectedDaemonEpoch: snap.daemonEpoch,
    });
    assert(updated.coordinatorSeatId === seat!.seatId, "demo updateProject sets coordinatorSeatId");

    const cleared = await demo.updateProject({
      projectId: project!.id,
      coordinatorSeatId: null,
      expectedDaemonEpoch: snap.daemonEpoch,
    });
    assert(cleared.coordinatorSeatId === null && cleared.policyRevision > updated.policyRevision, "demo updateProject clears coordinatorSeatId and bumps policyRevision");

    // Cross-project / missing artifact validation in demoSandbox.admitOperation.
    let missingCode: string | null = null;
    try {
      await demo.admitOperation(
        buildOperationAdmissionRequest({
          clientRequestId: "demo-art-missing",
          target: { kind: "seat", seatId: seat!.seatId },
          text: "Review missing artifact",
          artifactMentions: [{ artifactId: "art-does-not-exist", title: "Missing" }],
        }),
      );
    } catch (error) {
      missingCode = error instanceof DaemonClientError ? error.code : null;
    }
    assert(missingCode === "NOT_FOUND", `unknown artifactId rejected with NOT_FOUND (got ${missingCode})`);

    const board = await demo.getWhiteboardSnapshot(project!.id);
    const validArtifact = board.artifacts[0];
    if (validArtifact) {
      const ack = await demo.admitOperation(
        buildOperationAdmissionRequest({
          clientRequestId: "demo-art-valid",
          target: { kind: "seat", seatId: seat!.seatId },
          text: "Review pinned artifact",
          artifactMentions: [toArtifactDraftRef(validArtifact)],
          lineComments: hugeComments,
        }),
      );
      assert(ack.accepted, "builder request with artifactMention + max comments passes demoSandbox caps");

      // Header-byte overflow check in demoSandbox (content alone fits, sourceKind+sourceLabel+content exceeds cap).
      let headerOverflowCode: string | null = null;
      try {
        await demo.admitOperation({
          clientRequestId: "demo-header-overflow",
          target: { kind: "seat", seatId: seat!.seatId },
          input: {
            kind: "literal_prompt",
            text: "Header overflow",
            attributedContext: [
              {
                sourceKind: "file_comment",
                sourceLabel: "x".repeat(64),
                content: "a".repeat(MAX_ATTRIBUTED_BLOCK_BYTES - 16),
              },
            ],
          },
          expectedTurnId: null,
        });
      } catch (error) {
        headerOverflowCode = error instanceof DaemonClientError ? error.code : null;
      }
      assert(
        headerOverflowCode === "INVALID_INPUT",
        `demoSandbox counts sourceKind+sourceLabel+content bytes (got ${headerOverflowCode})`,
      );

      // Combined block count overflow in demoSandbox (32 client blocks + 1 artifactMention = 33 > 32).
      let combinedOverflowCode: string | null = null;
      try {
        await demo.admitOperation({
          clientRequestId: "demo-combined-overflow",
          target: { kind: "seat", seatId: seat!.seatId },
          input: {
            kind: "literal_prompt",
            text: "Combined block overflow",
            attributedContext: Array.from({ length: MAX_ATTRIBUTED_BLOCKS }, (_, idx) => ({
              sourceKind: "file_comment",
              sourceLabel: `f${idx}`,
              content: "ok",
            })),
          },
          expectedTurnId: null,
          artifactMentions: [{ artifactId: validArtifact.artifactId }],
        });
      } catch (error) {
        combinedOverflowCode = error instanceof DaemonClientError ? error.code : null;
      }
      assert(
        combinedOverflowCode === "INVALID_INPUT",
        `demoSandbox counts resolved artifactMentions in attributedContext block budget (got ${combinedOverflowCode})`,
      );

      const otherSeat = snap.seats.find((s) => s.projectId !== project!.id && s.lifecycleState !== "retired");
      if (otherSeat) {
        let crossCode: string | null = null;
        try {
          await demo.admitOperation(
            buildOperationAdmissionRequest({
              clientRequestId: "demo-art-cross",
              target: { kind: "seat", seatId: otherSeat.seatId },
              text: "Try cross-project artifact",
              artifactMentions: [toArtifactDraftRef(validArtifact)],
            }),
          );
        } catch (error) {
          crossCode = error instanceof DaemonClientError ? error.code : null;
        }
        assert(crossCode === "CROSS_PROJECT_DENIED", `cross-project artifactId rejected with CROSS_PROJECT_DENIED (got ${crossCode})`);
      }
    }
  } finally {
    demo.dispose();
  }
  passed += 1;

  // 5. filterCommands: prioritizes native CLI commands before long skill lists on empty query,
  // allows scrolling >8 commands, and ranks exact/prefix matches first.
  const manyEntries = [
    ...Array.from({ length: 12 }, (_, idx) => ({
      commandId: `skill:alpha-${idx}`,
      displayName: `/alpha-${idx}`,
      nativeSpelling: `/alpha-${idx}`,
      description: `Skill ${idx}`,
      source: "skill" as const,
      execClass: "passthrough" as const,
      availability: "available" as const,
      argHint: null,
      argSchema: { kind: "none" as const },
      hasShellPreExec: false,
      unverified: false,
      schedulingPolicy: "queue_on_turn_slot" as const,
    })),
    {
      commandId: "claude:compact",
      displayName: "/compact",
      nativeSpelling: "/compact",
      description: "Compact conversation history",
      source: "claude" as const,
      execClass: "passthrough" as const,
      availability: "available" as const,
      argHint: null,
      argSchema: { kind: "none" as const },
      hasShellPreExec: false,
      unverified: false,
      schedulingPolicy: "queue_on_turn_slot" as const,
    },
  ];
  const emptyCommandList = filterCommands(manyEntries, "");
  assert(emptyCommandList.length === 13, `expected all 13 commands visible in scrollable popover, got ${emptyCommandList.length}`);
  assert(emptyCommandList[0]?.commandId === "claude:compact", "native CLI commands rank ahead of skills on bare `/`");
  const misleadingEntry = { ...manyEntries[0]!, commandId: "skill:other", displayName: "/other", nativeSpelling: "/other", description: "Compact conversation history" };
  const compactMatch = filterCommands([...manyEntries, misleadingEntry], "comp");
  assert(compactMatch.length === 1 && compactMatch[0]?.commandId === "claude:compact", "prefix query matches /compact without unrelated description matches");
  assert(filterCommands([misleadingEntry], "compact").length === 0, "description text does not create command candidates");
  const short = { ...misleadingEntry, commandId: "ui", nativeSpelling: "/ui", displayName: "/ui" };
  const longer = { ...misleadingEntry, commandId: "ui-uitk", nativeSpelling: "/ui-uitk", displayName: "/ui-uitk" };
  const prefixItems = filterCommands([longer, short], "ui");
  assert(prefixItems.length === 2 && prefixItems[0]?.commandId === "ui", "exact command ranks before its longer prefix match");
  const exactInvocation = matchCommandInvocation("/ui", [short, longer]);
  assert(exactInvocation?.kind === "match" && exactInvocation.entry.commandId === "ui", "exact command remains invokable when a longer command shares its prefix");
  assert(filterCommands(manyEntries, "", "skills")[0]?.source === "skill", "skills first puts skills ahead of CLI commands");
  const byRecent = filterCommands(manyEntries, "", "recent", ["/alpha-5", "/compact"]);
  assert(byRecent[0]?.nativeSpelling === "/alpha-5" && byRecent[1]?.nativeSpelling === "/compact", "recently used commands come first, newest first");
  assert(byRecent[2]?.nativeSpelling === "/alpha-0", "unused commands keep their usual order after the recent ones");
  passed += 1;

  return { passed };
}
