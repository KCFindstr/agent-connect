import type { CampusSnapshot, PinGeneratedArtifactRequest, ProjectId, SeatId, WhiteboardArtifact } from "@acr/shared-types";

import { mentionHandle } from "../../services/mentions";
import { findPod, findSeat } from "../../stores/selectors";
import { useGuildStore } from "../../stores/guildStore";
import { getClient } from "../../stores/guild/support";
import { guildText } from "../../stores/settingSpecsStore";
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
  /** What to look for, from the settings. Blank uses the built-in text. */
  instructions?: string;
  omittedFiles?: number;
  failedFiles?: number;
  truncatedFiles?: number;
}

const REVIEW_INSTRUCTIONS =
  "Focus on concrete bugs, regressions, and missing tests. List findings by severity with file and line references when possible. If you find no issues, say so and note any testing gaps. Leave the files unchanged.";
/** Leave headroom below the daemon's 2 MiB UTF-8 generated-artifact cap. */
const MAX_DIFF_ARTIFACT_BYTES = 1_900_000;
/** Bound cached round artifact metadata to a small LRU window without retaining diff text. */
export const MAX_PINNED_ROUND_CACHE_ENTRIES = 32;
const utf8Encoder = new TextEncoder();

function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).length;
}

/** Slices `text` to at most `maxBytes` UTF-8 bytes without splitting a Unicode scalar value. */
function sliceUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (utf8ByteLength(text) <= maxBytes) return text;
  let bytes = 0;
  let end = 0;
  for (const ch of text) {
    const size = utf8Encoder.encode(ch).length;
    if (bytes + size > maxBytes) break;
    bytes += size;
    end += ch.length;
  }
  return text.slice(0, end);
}

function buildCompletenessNotes(input: PeerDiffReviewInput): string[] {
  const omitted = input.omittedFiles && input.omittedFiles > 0 ? input.omittedFiles : 0;
  const failed = input.failedFiles && input.failedFiles > 0 ? input.failedFiles : 0;
  const truncatedFiles = input.truncatedFiles && input.truncatedFiles > 0 ? input.truncatedFiles : 0;
  return [
    ...(omitted > 0 ? [`[${omitted} binary or pruned ${omitted === 1 ? "file" : "files"} omitted.]`] : []),
    ...(failed > 0 ? [`[${failed} ${failed === 1 ? "file" : "files"} failed to load and ${failed === 1 ? "is" : "are"} missing from this review.]`] : []),
    ...(truncatedFiles > 0 ? [`[${truncatedFiles} file ${truncatedFiles === 1 ? "diff was" : "diffs were"} truncated by the daemon.]`] : []),
  ];
}

interface PinnedRoundCacheEntry {
  contentFingerprint: string;
  artifact: WhiteboardArtifact;
}

interface CacheScope {
  transportMode: string;
  sessionGen: number;
  epoch: number | null;
  client: object | null;
}

function tryGetActiveClient(): object | null {
  try {
    return getClient();
  } catch {
    return null;
  }
}

function captureCacheScope(): CacheScope {
  const state = useGuildStore.getState();
  return {
    transportMode: state.transportMode,
    sessionGen: state.sessionGen,
    epoch: state.confirmedEpoch ?? state.snapshot?.daemonEpoch ?? null,
    client: tryGetActiveClient(),
  };
}

function isSameCacheScope(a: CacheScope, b: CacheScope): boolean {
  return (
    a.transportMode === b.transportMode &&
    a.sessionGen === b.sessionGen &&
    a.epoch === b.epoch &&
    a.client === b.client
  );
}

/** Deterministic 128-bit fallback fingerprint when WebCrypto is unavailable (e.g. insecure LAN HTTP). */
function fallbackFingerprint(bytes: Uint8Array): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  let h3 = 0x85ebca6b;
  let h4 = 0xc2b2ae35;
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i] ?? 0;
    h1 = Math.imul(h1 ^ b, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ ((b + i) & 0xff), 0x85ebca6b) >>> 0;
    h3 = Math.imul((h3 + b) ^ (h1 >>> 13), 0xc2b2ae35) >>> 0;
    h4 = Math.imul((h4 ^ b) + (h2 >>> 11), 0x27d4eb2d) >>> 0;
  }
  const hex = (n: number): string => n.toString(16).padStart(8, "0");
  return `fb:${bytes.length}:${hex(h1)}${hex(h2)}${hex(h3)}${hex(h4)}`;
}

async function fingerprintArtifactPayload(title: string, filename: string, content: string): Promise<string> {
  const payload = utf8Encoder.encode(`${title}\0${filename}\0${content}`);
  const subtle = globalThis.crypto?.subtle;
  if (subtle) {
    try {
      const digest = await subtle.digest("SHA-256", payload);
      const bytes = new Uint8Array(digest);
      let hex = "";
      for (const byte of bytes) {
        hex += byte.toString(16).padStart(2, "0");
      }
      return `sha256:${payload.byteLength}:${hex}`;
    } catch {
      // Fall back below if WebCrypto rejects in a restricted environment.
    }
  }
  return fallbackFingerprint(payload);
}

const pinnedRoundArtifacts = new Map<string, PinnedRoundCacheEntry>();
let pinnedCacheScope: CacheScope | null = null;

function syncPinnedCacheScope(scope: CacheScope): void {
  if (pinnedCacheScope === null || !isSameCacheScope(pinnedCacheScope, scope)) {
    pinnedRoundArtifacts.clear();
    pinnedCacheScope = scope;
  }
}

export function clearPeerDiffReviewCache(): void {
  pinnedRoundArtifacts.clear();
  pinnedCacheScope = null;
}

export function peerDiffReviewCacheStats(): { size: number; maxEntries: number } {
  syncPinnedCacheScope(captureCacheScope());
  return { size: pinnedRoundArtifacts.size, maxEntries: MAX_PINNED_ROUND_CACHE_ENTRIES };
}

useGuildStore.subscribe((state, previous) => {
  const prevEpoch = previous.confirmedEpoch ?? previous.snapshot?.daemonEpoch ?? null;
  const nextEpoch = state.confirmedEpoch ?? state.snapshot?.daemonEpoch ?? null;
  if (
    state.transportMode !== previous.transportMode ||
    state.sessionGen !== previous.sessionGen ||
    nextEpoch !== prevEpoch ||
    state.connectionState === "unauthorized"
  ) {
    clearPeerDiffReviewCache();
  }
});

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

/** Full unified diff text stored inside the generated review artifact (bounded safely under 2 MiB UTF-8, including footer). */
export function buildPeerDiffArtifactContent(
  input: PeerDiffReviewInput,
  maxBytes = MAX_DIFF_ARTIFACT_BYTES,
): { content: string; truncated: boolean } {
  const files = resolveReviewFiles(input);
  const combined = buildCombinedDiff(files);
  const baseFooter = buildCompletenessNotes(input).map((note) => `# ${note}`);
  const baseSuffix = baseFooter.length > 0 ? `\n\n${baseFooter.join("\n")}\n` : "";
  const full = `${combined}${baseSuffix}`;
  if (utf8ByteLength(full) <= maxBytes) {
    return { content: full, truncated: false };
  }
  const truncatedFooter = [...baseFooter, "# [Diff truncated at the 2 MiB artifact ceiling.]"];
  const truncatedSuffix = `\n\n${truncatedFooter.join("\n")}\n`;
  const bodyBudget = Math.max(0, maxBytes - utf8ByteLength(truncatedSuffix));
  const body = sliceUtf8Bytes(combined, bodyBudget);
  const content = body.length > 0 ? `${body}${truncatedSuffix}` : sliceUtf8Bytes(truncatedFooter.join("\n"), maxBytes);
  return { content, truncated: true };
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
  const notes = buildCompletenessNotes(input);

  return [
    heading,
    ...(promptLine ? [`Round prompt: ${promptLine}`] : []),
    input.instructions?.trim() || REVIEW_INSTRUCTIONS,
    ...notes,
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
  const notes = buildCompletenessNotes(input);

  return [
    heading,
    ...(promptLine ? [`Round prompt: ${promptLine}`] : []),
    input.instructions?.trim() || REVIEW_INSTRUCTIONS,
    `${fence}diff\n${diff}\n${fence}`,
    ...notes,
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

function readCachedArtifact(cacheKey: string, contentFingerprint: string): WhiteboardArtifact | null {
  const cached = pinnedRoundArtifacts.get(cacheKey);
  if (!cached || cached.contentFingerprint !== contentFingerprint) return null;
  pinnedRoundArtifacts.delete(cacheKey);
  pinnedRoundArtifacts.set(cacheKey, cached);
  return cached.artifact;
}

function writeCachedArtifact(cacheKey: string, entry: PinnedRoundCacheEntry): void {
  if (pinnedRoundArtifacts.has(cacheKey)) {
    pinnedRoundArtifacts.delete(cacheKey);
  }
  pinnedRoundArtifacts.set(cacheKey, entry);
  while (pinnedRoundArtifacts.size > MAX_PINNED_ROUND_CACHE_ENTRIES) {
    const oldestKey = pinnedRoundArtifacts.keys().next().value;
    if (oldestKey === undefined) break;
    pinnedRoundArtifacts.delete(oldestKey);
  }
}

async function pinRoundDiffArtifact(
  projectId: ProjectId,
  review: PeerDiffReviewInput,
  pinArtifact: (request: PinGeneratedArtifactRequest) => Promise<WhiteboardArtifact>,
): Promise<WhiteboardArtifact> {
  const scopeBefore = captureCacheScope();
  syncPinnedCacheScope(scopeBefore);
  const title = buildPeerDiffArtifactTitle(review);
  const filename = safeArtifactFilename(review.authorName, review.turnId);
  const { content } = buildPeerDiffArtifactContent(review);
  const cacheKey = review.turnId ? `${projectId}:${review.authorSeatId ?? ""}:${review.turnId}` : null;
  const contentFingerprint = cacheKey ? await fingerprintArtifactPayload(title, filename, content) : null;
  if (cacheKey && contentFingerprint) {
    const afterHashScope = captureCacheScope();
    syncPinnedCacheScope(afterHashScope);
    if (isSameCacheScope(scopeBefore, afterHashScope)) {
      const cached = readCachedArtifact(cacheKey, contentFingerprint);
      if (cached) return cached;
    }
  }
  const pinScope = captureCacheScope();
  const artifact = await pinArtifact({
    projectId,
    ...(review.authorSeatId ? { seatId: review.authorSeatId } : {}),
    title,
    filename,
    content,
    mimeType: "text/plain",
  });
  if (cacheKey && contentFingerprint) {
    const afterPinScope = captureCacheScope();
    syncPinnedCacheScope(afterPinScope);
    if (isSameCacheScope(pinScope, afterPinScope)) {
      writeCachedArtifact(cacheKey, { contentFingerprint, artifact });
    }
  }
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
  const resolvedReview: PeerDiffReviewInput = {
    ...review,
    ...(resolvedHandle ? { authorHandle: resolvedHandle } : {}),
    instructions: guildText(useGuildStore.getState().settings, "review.prompt", ""),
  };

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
