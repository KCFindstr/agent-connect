import type { CampusSnapshot, PinGeneratedArtifactRequest, WhiteboardArtifact } from "@acr/shared-types";
import { buildMentionDirectory, mentionHandle, parseMentions } from "../../services/mentions";
import { seedProjects, seedSeats } from "../../services/demo/seedCampus";
import { useGuildStore } from "../../stores/guildStore";
import { useUiStore } from "../../stores/uiStore";
import { draftKey, readDraft, writeDraft } from "../inspector/composer/drafts";
import { createInitialWorkbenchState } from "../workbench/workbenchReducer";
import {
  MAX_PINNED_ROUND_CACHE_ENTRIES,
  buildPeerDiffArtifactContent,
  buildPeerDiffReviewPrompt,
  buildPeerReviewArtifactPrompt,
  buildPeerReviewRecipients,
  clearPeerDiffReviewCache,
  deliverPeerDiffReview,
  peerDiffReviewCacheStats,
} from "./peerDiffReview";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export async function runPeerDiffReviewTests(): Promise<{ passed: number }> {
  const review = { authorName: "Gemini", relPath: "src/main.ts", unifiedDiff: "@@ -1 +1 @@\n-old\n+new" };
  const prompt = buildPeerDiffReviewPrompt(review);
  assert(prompt.includes("Gemini") && prompt.includes("src/main.ts") && prompt.includes(review.unifiedDiff), "Inline fallback prompt context is complete");
  const excerpt = buildPeerDiffReviewPrompt({ ...review, unifiedDiff: "```\n0123456789", maxDiffChars: 6 });
  assert(excerpt.includes("````diff") && excerpt.includes("Diff truncated") && !excerpt.includes("6789"), "Excerpt is bounded and fenced");

  const custom = buildPeerDiffReviewPrompt({ ...review, instructions: "  Check the wording only.  " });
  assert(custom.includes("\n\nCheck the wording only.\n\n") && !custom.includes("Focus on concrete bugs"), "The user's review instructions replace the built-in ones");
  assert(buildPeerDiffReviewPrompt({ ...review, instructions: "  " }) === prompt, "Blank instructions keep the built-in ones");

  const multiRound = {
    authorName: "Gemini",
    authorHandle: "Gemini·Core",
    turnId: "turn-42",
    roundPrompt: "Update retry configuration and smoke test",
    files: [
      { relPath: "src/config.ts", unifiedDiff: "diff --git a/src/config.ts b/src/config.ts\n-attempts: 1\n+attempts: 3" },
      { relPath: "tests/smoke.test.ts", unifiedDiff: "diff --git a/tests/smoke.test.ts b/tests/smoke.test.ts\n+expect(config.attempts).toBe(3)" },
    ],
    omittedFiles: 1,
  };
  const roundArtifactText = buildPeerDiffArtifactContent(multiRound).content;
  const roundPrompt = buildPeerReviewArtifactPrompt(multiRound, "Gemini · 2 files");
  assert(
    roundPrompt.includes("@Gemini·Core ") &&
      roundPrompt.includes("2 files: src/config.ts, tests/smoke.test.ts") &&
      roundPrompt.includes("attached diff artifact (Gemini · 2 files)") &&
      roundPrompt.includes("Round prompt: Update retry configuration and smoke test") &&
      !roundPrompt.includes("diff --git") &&
      roundArtifactText.includes("attempts: 3") &&
      roundArtifactText.includes("expect(config.attempts).toBe(3)") &&
      roundArtifactText.includes("1 binary or pruned file omitted"),
    "Artifact-backed round prompt uses real @mention handle while full combined diff lives in the artifact",
  );

  const partialRound = {
    ...multiRound,
    failedFiles: 1,
    truncatedFiles: 2,
  };
  const partialPrompt = buildPeerReviewArtifactPrompt(partialRound, "Gemini · 2 files");
  const partialArtifact = buildPeerDiffArtifactContent(partialRound).content;
  assert(
    partialPrompt.includes("1 file failed to load") &&
      partialPrompt.includes("2 file diffs were truncated by the daemon") &&
      partialArtifact.includes("# [1 file failed to load") &&
      partialArtifact.includes("# [2 file diffs were truncated by the daemon"),
    "Failed and daemon-truncated files are surfaced in both the prompt and artifact footer",
  );
  const cjkDiff = `+${"汉".repeat(120)}`;
  const bounded = buildPeerDiffArtifactContent({ authorName: "Gemini", relPath: "src/i18n.ts", unifiedDiff: cjkDiff }, 160);
  const byteLen = new TextEncoder().encode(bounded.content).length;
  assert(
    bounded.truncated && byteLen <= 160 && bounded.content.includes("Diff truncated at the 2 MiB artifact ceiling"),
    `UTF-8 byte ceiling must bound multi-byte content including footer (got ${byteLen} bytes)`,
  );

  const [home, other] = seedProjects();
  const [author] = seedSeats();
  assert(home && other && author, "Demo fixtures exist");
  const snapshot: CampusSnapshot = {
    daemonEpoch: 1, schemaVersion: 1, tiles: [], objects: [], runtimes: [], generatedAt: home.createdAt,
    projects: [home, other],
    seats: [
      { ...author, seatId: "other-peer", projectId: other.id },
      { ...author, projectId: home.id },
      { ...author, seatId: "home-peer", projectId: home.id },
      { ...author, seatId: "retired", projectId: home.id, lifecycleState: "retired" },
    ],
  };
  const recipients = buildPeerReviewRecipients(snapshot, author.seatId, home.id);
  const [peer] = recipients;
  assert(recipients.length === 1 && peer?.seatId === "home-peer", "Only live peers in the author’s project are offered");

  const state = useUiStore.getState();
  const guildState = useGuildStore.getState();
  const key = draftKey("panel", peer.target);
  const pinnedCalls: PinGeneratedArtifactRequest[] = [];
  const pinCount = (): number => pinnedCalls.length;
  const fakePin = async (req: PinGeneratedArtifactRequest): Promise<WhiteboardArtifact> => {
    pinnedCalls.push(req);
    return {
      artifactId: `art-diff-${pinnedCalls.length}`,
      projectId: req.projectId,
      title: req.title,
      sha256: "abc123",
      byteSize: req.content.length,
      mimeType: req.mimeType ?? "text/plain",
      provenance: { kind: "generated", producer: "guild", relPath: req.filename },
      sourceRelPath: req.filename,
      sourceBranch: "",
      sourceCommitSha: "",
      pinnedBySeatId: req.seatId ?? null,
      createdAt: home.createdAt,
    };
  };

  try {
    clearPeerDiffReviewCache();
    useGuildStore.setState({ transportMode: "tauri", sessionGen: 1, confirmedEpoch: 1, connectionState: "connected" });
    useUiStore.setState({ workbenchHosted: true, workbench: createInitialWorkbenchState() });
    writeDraft(key, { text: "Existing draft", mentions: [], artifactMentions: [] });

    const authorHandle = mentionHandle(author, home);
    const { attachedArtifact } = await deliverPeerDiffReview(
      peer,
      { ...multiRound, authorHandle, authorSeatId: author.seatId },
      { pinArtifact: fakePin },
    );
    assert(attachedArtifact !== null && pinCount() === 1, "Pins one generated diff artifact");
    assert(pinnedCalls[0]?.filename.endsWith(".diff") && pinnedCalls[0]?.content.includes("attempts: 3"), "Artifact carries full combined diff");
    const draft = readDraft(key);
    const mentioned = parseMentions(draft.text, buildMentionDirectory(snapshot.seats, snapshot.projects));
    assert(
      draft.text.startsWith("Existing draft") &&
        draft.text.includes(`@${authorHandle} `) &&
        mentioned.some((seat) => seat.seatId === author.seatId) &&
        draft.text.includes("attached diff artifact") &&
        !draft.text.includes("diff --git") &&
        draft.mentions.length === 0 &&
        draft.artifactMentions.length === 1 &&
        draft.artifactMentions[0]?.artifactId === attachedArtifact.artifactId,
      "Delivery attaches the diff as an artifact chip and references the author via canonical @mention",
    );

    await deliverPeerDiffReview(peer, { ...multiRound, authorHandle, authorSeatId: author.seatId }, { pinArtifact: fakePin });
    assert(pinCount() === 1, "Same round reuses its pinned diff artifact");

    await deliverPeerDiffReview(
      peer,
      { ...multiRound, authorHandle, authorSeatId: author.seatId, omittedFiles: 2 },
      { pinArtifact: fakePin },
    );
    assert(pinCount() === 2, "Changed diff content for the same turn re-pins a fresh artifact");

    useGuildStore.setState({ transportMode: "companion", sessionGen: 2, confirmedEpoch: 1 });
    assert(peerDiffReviewCacheStats().size === 0, "Host switch clears cached peer diff artifacts immediately");
    await deliverPeerDiffReview(
      peer,
      { ...multiRound, authorHandle, authorSeatId: author.seatId, omittedFiles: 2 },
      { pinArtifact: fakePin },
    );
    assert(pinCount() === 3, "Same round pins anew after switching hosts");

    let releaseStalePin: ((artifact: WhiteboardArtifact) => void) | null = null;
    let markPinStarted!: () => void;
    const pinStarted = new Promise<void>((resolve) => {
      markPinStarted = resolve;
    });
    const stalePinPromise = deliverPeerDiffReview(
      peer,
      { ...multiRound, turnId: "turn-inflight", authorHandle, authorSeatId: author.seatId },
      {
        pinArtifact: (req) =>
          new Promise<WhiteboardArtifact>((resolve) => {
            releaseStalePin = resolve;
            pinnedCalls.push(req);
            markPinStarted();
          }),
      },
    );
    await pinStarted;
    useGuildStore.setState({ sessionGen: 3, confirmedEpoch: 2 });
    const resolveStale = releaseStalePin as ((artifact: WhiteboardArtifact) => void) | null;
    assert(resolveStale !== null, "In-flight pin started before host switch");
    resolveStale({
      artifactId: "art-stale-host",
      projectId: home.id,
      title: "stale",
      sha256: "stale",
      byteSize: 10,
      mimeType: "text/plain",
      provenance: { kind: "generated", producer: "guild", relPath: "stale.diff" },
      sourceRelPath: "stale.diff",
      sourceBranch: "",
      sourceCommitSha: "",
      pinnedBySeatId: author.seatId,
      createdAt: home.createdAt,
    });
    await stalePinPromise;
    assert(peerDiffReviewCacheStats().size === 0, "Stale host pin does not poison the new host's cache");

    clearPeerDiffReviewCache();
    const callsBeforeBound = pinnedCalls.length;
    for (let i = 0; i < MAX_PINNED_ROUND_CACHE_ENTRIES; i += 1) {
      writeDraft(key, { text: "", mentions: [], artifactMentions: [] });
      await deliverPeerDiffReview(
        peer,
        { ...multiRound, turnId: `turn-bound-${i}`, authorHandle, authorSeatId: author.seatId },
        { pinArtifact: fakePin },
      );
    }
    assert(
      peerDiffReviewCacheStats().size === MAX_PINNED_ROUND_CACHE_ENTRIES &&
        pinCount() === callsBeforeBound + MAX_PINNED_ROUND_CACHE_ENTRIES,
      "Cache holds up to MAX_PINNED_ROUND_CACHE_ENTRIES distinct rounds",
    );
    writeDraft(key, { text: "", mentions: [], artifactMentions: [] });
    await deliverPeerDiffReview(
      peer,
      { ...multiRound, turnId: "turn-bound-0", authorHandle, authorSeatId: author.seatId },
      { pinArtifact: fakePin },
    );
    assert(pinCount() === callsBeforeBound + MAX_PINNED_ROUND_CACHE_ENTRIES, "Touching turn-bound-0 hits cache and refreshes LRU");
    writeDraft(key, { text: "", mentions: [], artifactMentions: [] });
    await deliverPeerDiffReview(
      peer,
      { ...multiRound, turnId: "turn-bound-overflow", authorHandle, authorSeatId: author.seatId },
      { pinArtifact: fakePin },
    );
    assert(peerDiffReviewCacheStats().size === MAX_PINNED_ROUND_CACHE_ENTRIES, "Cache size stays bounded at MAX_PINNED_ROUND_CACHE_ENTRIES");
    const callsAfterOverflow = pinnedCalls.length;
    writeDraft(key, { text: "", mentions: [], artifactMentions: [] });
    await deliverPeerDiffReview(
      peer,
      { ...multiRound, turnId: "turn-bound-0", authorHandle, authorSeatId: author.seatId },
      { pinArtifact: fakePin },
    );
    assert(pinCount() === callsAfterOverflow, "Recently used turn-bound-0 stayed cached");
    writeDraft(key, { text: "", mentions: [], artifactMentions: [] });
    await deliverPeerDiffReview(
      peer,
      { ...multiRound, turnId: "turn-bound-1", authorHandle, authorSeatId: author.seatId },
      { pinArtifact: fakePin },
    );
    assert(pinCount() === callsAfterOverflow + 1, "Least-recently-used turn-bound-1 was evicted");

    writeDraft(key, { text: "", mentions: [], artifactMentions: [] });
    const fallback = await deliverPeerDiffReview(
      peer,
      { ...review, relPath: "../outside.txt" },
      { pinArtifact: async () => { throw new Error("offline"); } },
    );
    assert(fallback.attachedArtifact === null, "Fallback reports no attached artifact");
    assert(readDraft(key).text.includes(review.unifiedDiff) && readDraft(key).mentions.length === 0, "Fallback uses inline excerpt without file mentions");

    const active = useUiStore.getState().getActiveConversationTarget();
    assert(active?.kind === "seat" && active.seatId === peer.seatId, "Delivery activates the peer's conversation");
  } finally {
    clearPeerDiffReviewCache();
    useGuildStore.setState(guildState);
    useUiStore.setState(state);
    writeDraft(key, { text: "", mentions: [], artifactMentions: [] });
  }
  return { passed: 6 };
}
