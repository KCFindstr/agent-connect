import type { CampusSnapshot } from "@acr/shared-types";
import { seedProjects, seedSeats } from "../../services/demo/seedCampus";
import { useUiStore } from "../../stores/uiStore";
import { draftKey, readDraft, writeDraft } from "../inspector/composer/drafts";
import { createInitialWorkbenchState } from "../workbench/workbenchReducer";
import { buildPeerDiffReviewPrompt, buildPeerReviewRecipients, deliverPeerDiffReview } from "./peerDiffReview";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export function runPeerDiffReviewTests(): { passed: number } {
  const review = { authorName: "Gemini", relPath: "src/main.ts", unifiedDiff: "@@ -1 +1 @@\n-old\n+new" };
  const prompt = buildPeerDiffReviewPrompt(review);
  assert(prompt.includes("Gemini") && prompt.includes("src/main.ts") && prompt.includes(review.unifiedDiff), "Prompt context is complete");
  const excerpt = buildPeerDiffReviewPrompt({ ...review, unifiedDiff: "```\n0123456789", maxDiffChars: 6 });
  assert(excerpt.includes("````diff") && excerpt.includes("Diff truncated") && !excerpt.includes("6789"), "Excerpt is bounded and fenced");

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
  const [peer, second] = recipients;
  assert(recipients.length === 2 && peer?.seatId === "home-peer" && second?.seatId === "other-peer", "Live project peers come first");

  const state = useUiStore.getState();
  const key = draftKey("panel", peer.target);
  try {
    useUiStore.setState({ workbenchHosted: true, workbench: createInitialWorkbenchState() });
    writeDraft(key, { text: "Existing draft" });
    deliverPeerDiffReview(peer, review);
    const draft = readDraft(key);
    assert(draft.text.startsWith("Existing draft") && draft.text.includes(prompt) && draft.mentions.includes(review.relPath), "Delivery keeps the draft and adds the prompt and mention");
    deliverPeerDiffReview(peer, { ...review, relPath: "../outside.txt" });
    assert(!readDraft(key).mentions.includes("../outside.txt"), "Traversal never becomes a file mention");
    const active = useUiStore.getState().getActiveConversationTarget();
    assert(active?.kind === "seat" && active.seatId === peer.seatId, "Delivery activates the peer's conversation");
  } finally {
    useUiStore.setState(state);
    writeDraft(key, { text: "", mentions: [] });
  }
  return { passed: 3 };
}
