import type { CampusSnapshot, PinGeneratedArtifactRequest, ProjectId, SeatId, WhiteboardArtifact } from "@acr/shared-types";

import { mentionHandle } from "../../services/mentions";
import { findPod, findSeat } from "../../stores/selectors";
import { useGuildStore } from "../../stores/guildStore";
import { getClient } from "../../stores/guild/support";
import { useUiStore } from "../../stores/uiStore";
import { toArtifactDraftRef } from "../inspector/composer/composerModel";
import { addDraftArtifactMention, draftKey, readDraft, writeDraft } from "../inspector/composer/drafts";
import { requestComposerFocus } from "./composerFocus";
import { buildCommentRecipients, type CommentRecipient } from "./deliverComments";

export interface PeerDiffReviewFile {
  relPath: string;
  unifiedDiff: string;
}

export interface PeerDiffReviewInput {
  authorName: string;
  authorHandle?: string;
  authorSeatId?: SeatId;
  turnId?: string;
  relPath?: string;
  unifiedDiff?: string;
  files?: readonly PeerDiffReviewFile[];
  roundPrompt?: string | null;
  omittedFiles?: number;
}

/** Leave headroom below the daemon's 2 MiB generated-artifact cap. */
const MAX_DIFF_ARTIFACT_CHARS = 1_900_000;

/** Session cache so asking two peers to review the same round reuses one pinned diff artifact. */
const pinnedRoundArtifacts = new Map<string, { content: string; artifact: WhiteboardArtifact }>();

function oneLine(value: string): string {
  return value.replace(/[\p{Cc}\u2028\u2029]+/gu, " ").trim();
}

function resolveReviewFiles(input: PeerDiffReviewInput): PeerDiffReviewFile[] {
  if (input.files && input.files.length > 0) {
    return input.files.map((file) => ({ relPath: file.relPath, unifiedDiff: file.unifiedDiff }));
  }
  return [{ relPath: input.relPath ?? "this round", unifiedDiff: input.unifiedDiff ?? "" }];
}

function formatFileList(files: readonly PeerDiffReviewFile[]): string {
  const shown = files.slice(0, 6).map((file) => oneLine(file.relPath));
  const extra = files.length - shown.length;
  return extra > 0 ? `${shown.join(", ")}, and ${extra} more` : shown.join(", ");
}

function buildCombinedDiff(files: readonly PeerDiffReviewFile[]): string {
  if (files.length === 1) return files[0]!.unifiedDiff;
  return files
    .map((file) => {
      const body = file.unifiedDiff.trimEnd();
      return body.startsWith("diff --git ") ? body : `# ${oneLine(file.relPath)}\n${body}`;
    })
    .join("\n\n");
}

function safeArtifactFilename(authorName: string, turnId?: string): string {
  const slug = oneLine(authorName)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24) || "agent";
  const suffix = turnId
    ? turnId.replace(/[^a-zA-Z0-9_-]+/g, "").slice(-10) || "round"
    : "round";
  return `${slug}-${suffix}.diff`;
}

export function buildPeerDiffArtifactTitle(input: PeerDiffReviewInput): string {
  const files = resolveReviewFiles(input);
  const author = oneLine(input.authorName);
  return files.length === 1
    ? `${author} · ${oneLine(files[0]!.relPath)}`
    : `${author} · ${files.length} files`;
}

/** Full unified diff text stored inside the generated review artifact (bounded safely under 2 MiB). */
export function buildPeerDiffArtifactContent(
  input: PeerDiffReviewInput,
  maxChars = MAX_DIFF_ARTIFACT_CHARS,
): { content: string; truncated: boolean } {
  const files = resolveReviewFiles(input);
  const combined = buildCombinedDiff(files);
  const truncated = combined.length > maxChars;
  const body = combined.slice(0, maxChars).replace(/[\uD800-\uDBFF]$/u, "");
  const omitted = input.omittedFiles && input.omittedFiles > 0 ? input.omittedFiles : 0;
  const footer = [
    ...(omitted > 0 ? [`# [${omitted} binary or pruned ${omitted === 1 ? "file" : "files"} omitted.]`] : []),
    ...(truncated ? ["# [Diff truncated at the 2 MiB artifact ceiling.]"] : []),
  ];
  return {
    content: footer.length > 0 ? `${body}\n\n${footer.join("\n")}\n` : body,
    truncated,
  };
}

function formatAuthorRef(input: PeerDiffReviewInput): string {
  const handle = input.authorHandle ? oneLine(input.authorHandle).replace(/^@+/, "") : "";
  return handle ? `@${handle}` : oneLine(input.authorName);
}

/** Concise prompt text when the round diff is attached as a structured artifact chip. */
export function buildPeerReviewArtifactPrompt(input: PeerDiffReviewInput, artifactTitle?: string): string {
  const files = resolveReviewFiles(input);
  const author = formatAuthorRef(input);
  const heading =
    files.length === 1
      ? `Please review the changes from ${author} to ${oneLine(files[0]!.relPath)} in the attached diff artifact${artifactTitle ? ` (${oneLine(artifactTitle)})` : ""}.`
      : `Please review the changes from ${author} in this round (${files.length} files: ${formatFileList(files)}) using the attached diff artifact${artifactTitle ? ` (${oneLine(artifactTitle)})` : ""}.`;
  const promptLine = input.roundPrompt ? oneLine(input.roundPrompt).slice(0, 240) : "";
  const omitted = input.omittedFiles && input.omittedFiles > 0 ? input.omittedFiles : 0;

  return [
    heading,
    ...(promptLine ? [`Round prompt: ${promptLine}`] : []),
    "Focus on concrete bugs, regressions, and missing tests. List findings by severity with file and line references when possible. If you find no issues, say so and note any testing gaps. Leave the files unchanged.",
    ...(omitted > 0 ? [`[${omitted} binary or pruned ${omitted === 1 ? "file" : "files"} omitted.]`] : []),
  ].join("\n\n");
}

/** Inline fallback prompt used only when pinning a review artifact is unavailable or the draft is at its artifact cap. */
export function buildPeerDiffReviewPrompt({
  maxDiffChars = 12_000,
  ...input
}: PeerDiffReviewInput & { maxDiffChars?: number }): string {
  const files = resolveReviewFiles(input);
  const author = formatAuthorRef(input);
  const heading =
    files.length === 1
      ? `Please review the changes from ${author} to ${oneLine(files[0]!.relPath)}.`
      : `Please review the changes from ${author} in this round (${files.length} files: ${formatFileList(files)}).`;

  const combined = buildCombinedDiff(files);
  const truncated = combined.length > maxDiffChars;
  const diff = combined.slice(0, maxDiffChars).replace(/[\uD800-\uDBFF]$/u, "");
  const fence = "`".repeat(Math.max(3, ...(diff.match(/`+/g) ?? []).map((run) => run.length + 1)));
  const promptLine = input.roundPrompt ? oneLine(input.roundPrompt).slice(0, 240) : "";
  const omitted = input.omittedFiles && input.omittedFiles > 0 ? input.omittedFiles : 0;

  return [
    heading,
    ...(promptLine ? [`Round prompt: ${promptLine}`] : []),
    "Focus on concrete bugs, regressions, and missing tests. List findings by severity with file and line references when possible. If you find no issues, say so and note any testing gaps. Leave the files unchanged.",
    `${fence}diff\n${diff}\n${fence}`,
    ...(omitted > 0 ? [`[${omitted} binary or pruned ${omitted === 1 ? "file" : "files"} omitted.]`] : []),
    ...(truncated ? ["[Diff truncated. Review the excerpt above.]"] : []),
  ].join("\n\n");
}

export function buildPeerReviewRecipients(
  snapshot: CampusSnapshot | null, excludeSeatId: SeatId, projectId: ProjectId,
): CommentRecipient[] {
  return buildCommentRecipients(snapshot, null, projectId)
    .filter((recipient) => recipient.target.kind === "seat" && recipient.seatId !== excludeSeatId);
}

export interface DeliverPeerReviewOptions {
  pinArtifact?: (request: PinGeneratedArtifactRequest) => Promise<WhiteboardArtifact>;
}

async function pinRoundDiffArtifact(
  projectId: ProjectId,
  review: PeerDiffReviewInput,
  pinArtifact: (request: PinGeneratedArtifactRequest) => Promise<WhiteboardArtifact>,
): Promise<WhiteboardArtifact> {
  const title = buildPeerDiffArtifactTitle(review);
  const filename = safeArtifactFilename(review.authorName, review.turnId);
  const { content } = buildPeerDiffArtifactContent(review);
  const cacheKey = review.turnId ? `${projectId}:${review.authorSeatId ?? ""}:${review.turnId}` : null;
  if (cacheKey) {
    const cached = pinnedRoundArtifacts.get(cacheKey);
    if (cached && cached.content === content) return cached.artifact;
  }
  const artifact = await pinArtifact({
    projectId,
    ...(review.authorSeatId ? { seatId: review.authorSeatId } : {}),
    title,
    filename,
    content,
    mimeType: "text/plain",
  });
  if (cacheKey) pinnedRoundArtifacts.set(cacheKey, { content, artifact });
  return artifact;
}

export async function deliverPeerDiffReview(
  recipient: CommentRecipient,
  review: PeerDiffReviewInput,
  options: DeliverPeerReviewOptions = {},
): Promise<{ attachedArtifact: WhiteboardArtifact | null }> {
  const { target, projectId, title } = recipient;
  if (target.kind !== "seat") return { attachedArtifact: null };

  const key = draftKey("panel", target);
  const snapshot = useGuildStore.getState().snapshot;
  const resolvedSeat = review.authorSeatId ? findSeat(snapshot, review.authorSeatId) : null;
  const resolvedPod = findPod(snapshot, resolvedSeat?.projectId ?? projectId);
  const resolvedHandle = review.authorHandle ?? (resolvedSeat ? mentionHandle(resolvedSeat, resolvedPod) : undefined);
  const resolvedReview: PeerDiffReviewInput = resolvedHandle ? { ...review, authorHandle: resolvedHandle } : review;

  const pinArtifact = options.pinArtifact ?? ((req) => getClient().pinGeneratedArtifact(req));
  let attachedArtifact: WhiteboardArtifact | null = null;

  try {
    const artifact = await pinRoundDiffArtifact(projectId, resolvedReview, pinArtifact);
    if (addDraftArtifactMention(key, toArtifactDraftRef(artifact))) {
      attachedArtifact = artifact;
      void useGuildStore.getState().refreshWhiteboard(projectId);
    }
  } catch {
    // Fall back to inline excerpt if pinning is unavailable (e.g. offline or test without client).
  }

  const current = readDraft(key);
  const prompt = attachedArtifact
    ? buildPeerReviewArtifactPrompt(resolvedReview, attachedArtifact.title)
    : buildPeerDiffReviewPrompt(resolvedReview);
  writeDraft(key, {
    text: [current.text, prompt].filter(Boolean).join("\n\n"),
  });

  const ui = useUiStore.getState();
  if (ui.workbenchHosted) {
    ui.openWorkbenchTab({ kind: "seat_chat", seatId: target.seatId, projectId, title }, { preview: false });
  } else {
    ui.openInspector(target.seatId, { tab: "chat" });
  }
  requestComposerFocus(key);
  return { attachedArtifact };
}
