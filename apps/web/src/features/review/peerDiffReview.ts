import type { CampusSnapshot, ProjectId, SeatId } from "@acr/shared-types";

import { useUiStore } from "../../stores/uiStore";
import { withMentions } from "../inspector/composer/attachmentModel";
import { draftKey, readDraft, writeDraft } from "../inspector/composer/drafts";
import { normalizeSafeRelativePath } from "../shared/markdownParser";
import { requestComposerFocus } from "./composerFocus";
import { buildCommentRecipients, type CommentRecipient } from "./deliverComments";

export interface PeerDiffReviewInput {
  authorName: string;
  relPath: string;
  unifiedDiff: string;
}

function oneLine(value: string): string {
  return value.replace(/[\p{Cc}\u2028\u2029]+/gu, " ").trim();
}

export function buildPeerDiffReviewPrompt({
  authorName, relPath, unifiedDiff, maxDiffChars = 12_000,
}: PeerDiffReviewInput & { maxDiffChars?: number }): string {
  const truncated = unifiedDiff.length > maxDiffChars;
  const diff = unifiedDiff.slice(0, maxDiffChars).replace(/[\uD800-\uDBFF]$/u, "");
  const fence = "`".repeat(Math.max(3, ...(diff.match(/`+/g) ?? []).map((run) => run.length + 1)));
  return [
    `Please review ${oneLine(authorName)}'s changes to ${oneLine(relPath)}.`,
    "Focus on concrete bugs, regressions, and missing tests. List findings by severity with file and line references when possible. If you find no issues, say so and note any testing gaps. Leave the files unchanged.",
    `${fence}diff\n${diff}\n${fence}`,
    ...(truncated ? ["[Diff truncated. Review the excerpt above.]"] : []),
  ].join("\n\n");
}

export function buildPeerReviewRecipients(
  snapshot: CampusSnapshot | null, excludeSeatId: SeatId, projectId: ProjectId,
): CommentRecipient[] {
  return buildCommentRecipients(snapshot, null, projectId)
    .filter((recipient) => recipient.target.kind === "seat" && recipient.seatId !== excludeSeatId);
}

export function deliverPeerDiffReview(recipient: CommentRecipient, review: PeerDiffReviewInput): void {
  const { target, projectId, title } = recipient;
  if (target.kind !== "seat") return;

  const key = draftKey("panel", target);
  const current = readDraft(key);
  const prompt = buildPeerDiffReviewPrompt(review);
  const path = normalizeSafeRelativePath(review.relPath, { allowSpaces: true });
  const reviewText = path ? withMentions(prompt, 0, 0, [path]).value : prompt;
  writeDraft(key, {
    text: [current.text, reviewText].filter(Boolean).join("\n\n"),
    mentions: path ? [...new Set([...current.mentions, path])] : current.mentions,
  });

  const ui = useUiStore.getState();
  if (ui.workbenchHosted) {
    ui.openWorkbenchTab({ kind: "seat_chat", seatId: target.seatId, projectId, title }, { preview: false });
  } else {
    ui.openInspector(target.seatId, { tab: "chat" });
  }
  requestComposerFocus(key);
}
