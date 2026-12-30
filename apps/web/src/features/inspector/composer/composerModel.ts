/** Pure composer parsing: `/` command, `@` mention, `#` artifact tokens, filtering, chip insertion, and admission payload building. */
import {
  MAX_ARTIFACT_MENTIONS,
  MAX_ATTRIBUTED_BLOCKS,
  MAX_ATTRIBUTED_BLOCK_BYTES,
  MAX_ATTRIBUTED_TOTAL_BYTES,
  MAX_BTW_MENTIONS,
} from "@acr/shared-types";
import type {
  ArtifactMention,
  AttributedContextBlock,
  BtwMention,
  ClientRequestId,
  CommandEntry,
  DispatchTarget,
  FileMention,
  HarnessKind,
  OperationAdmissionRequest,
  WhiteboardArtifact,
} from "@acr/shared-types";

import { ARTIFACT_LEAD, mentionStarts, mentionText, mentionToken, namesFileAt, resolveMention, webAddressAt, type MentionDirectoryEntry } from "../../../services/mentions";
import type { ArtifactDraftRef, BtwDraftRef, DraftImageAnnotation, DraftLineComment } from "./drafts";

export type DraftHighlight = { start: number; end: number; kind: "command" | "mention" | "file" | "link" };

/** All offsets are in the original textarea string, including repeated references. */
export function draftHighlights(
  text: string,
  directory: readonly MentionDirectoryEntry[],
  projectId: string | null,
  files: readonly string[],
  hasCommand: boolean,
): DraftHighlight[] {
  const spans: DraftHighlight[] = [];
  const command = hasCommand && leadingCommandToken(text);
  if (command) {
    const start = text.length - text.trimStart().length;
    spans.push({ start, end: start + command.length, kind: "command" });
  }
  const mentions = new Set(mentionStarts(text));
  const marks = /https?:\/\/|@/giu;
  for (let match = marks.exec(text); match; match = marks.exec(text)) {
    const start = match.index;
    let end = start;
    if (match[0] === "@") {
      const file = files.find((path) => namesFileAt(text, start, path));
      if (file !== undefined) {
        end = start + mentionText(file).length;
        spans.push({ start, end, kind: "file" });
      } else if (mentions.has(start)) {
        const token = mentionToken(text, start);
        if (!resolveMention(token, directory, projectId)) continue;
        end = start + 1 + token.length;
        spans.push({ start, end, kind: "mention" });
      }
    } else {
      const address = webAddressAt(text, start);
      if (address?.url) spans.push({ start, end: address.end, kind: "link" });
      end = address?.end ?? marks.lastIndex;
    }
    marks.lastIndex = Math.max(marks.lastIndex, end);
  }
  return spans;
}

export type ComposerToken =
  | { kind: "command"; query: string }
  | { kind: "mention"; query: string; start: number; end: number }
  | { kind: "artifact"; query: string; start: number; end: number }
  | { kind: "none" };

const MAX_COMMANDS = 60;
const MAX_MENTIONS = 6;
const MAX_ARTIFACTS = 8;
const MIN_ARTIFACT_MENTION_RESERVE_BYTES = 512;
/** Room kept for what was said in a mentioned side chat; the daemon gives it more when there is some left. */
const BTW_MENTION_RESERVE_BYTES = 8 * 1024;
const UTF8_ENCODER = new TextEncoder();

function utf8Bytes(text: string): number {
  return UTF8_ENCODER.encode(text).length;
}

/** Exact UTF-8 byte count matching daemon `validate_attributed_context_caps` (`sourceKind + sourceLabel + content`). */
export function attributedContextBlockBytes(block: AttributedContextBlock): number {
  return utf8Bytes(block.sourceKind) + utf8Bytes(block.sourceLabel) + utf8Bytes(block.content);
}

const ARTIFACT_TOKEN = new RegExp(`${ARTIFACT_LEAD}#([^\\s#]*)$`, "u");

/** Token under the caret: a leading `/command` (before the first space), an `@handle`, or a `#artifact` trigger. */
export function detectToken(value: string, caret: number): ComposerToken {
  const safeCaret = Math.min(Math.max(0, caret), value.length);
  const before = value.slice(0, safeCaret);
  if (/^\/\S*$/.test(before)) return { kind: "command", query: before.slice(1).toLowerCase() };
  const start = before.lastIndexOf("@");
  if (start !== -1 && !/\s/u.test(before.slice(start)) && mentionStarts(before).at(-1) === start) {
    return { kind: "mention", query: before.slice(start + 1).toLowerCase(), start, end: safeCaret };
  }
  const artifact = ARTIFACT_TOKEN.exec(before);
  if (artifact) {
    const query = artifact[1] ?? "";
    return { kind: "artifact", query: query.toLowerCase(), start: safeCaret - query.length - 1, end: safeCaret };
  }
  return { kind: "none" };
}

function commandRank(entry: CommandEntry, query: string): number {
  const spelling = entry.nativeSpelling.replace(/^\//, "").toLowerCase();
  if (spelling === query) return 0;
  if (spelling.startsWith(query)) return 1;
  return -1;
}

function commandSourcePriority(source: CommandEntry["source"]): number {
  switch (source) {
    case "claude":
    case "codex":
    case "acp":
      return 0;
    case "guild":
      return 1;
    case "skill":
      return 2;
    case "plugin":
      return 3;
    default:
      return 4;
  }
}

export type CommandOrder = "cli" | "skills" | "recent";

/** Lower sorts first. `cli` keeps the native commands first; `recent` follows the names in `recent`, newest first. */
function commandOrderKey(entry: CommandEntry, order: CommandOrder, recent: readonly string[]): number {
  if (order === "skills") return entry.source === "skill" ? 0 : 1;
  if (order === "recent") {
    const at = recent.indexOf(entry.nativeSpelling);
    return at === -1 ? recent.length : at;
  }
  return 0;
}

export function filterCommands(entries: readonly CommandEntry[], query: string, order: CommandOrder = "cli", recent: readonly string[] = []): CommandEntry[] {
  return entries
    .map((entry) => ({ entry, rank: query ? commandRank(entry, query) : 1 }))
    .filter((item) => item.rank >= 0)
    .sort(
      (a, b) =>
        a.rank - b.rank ||
        commandOrderKey(a.entry, order, recent) - commandOrderKey(b.entry, order, recent) ||
        (query ? 0 : commandSourcePriority(a.entry.source) - commandSourcePriority(b.entry.source)) ||
        a.entry.nativeSpelling.localeCompare(b.entry.nativeSpelling),
    )
    .slice(0, MAX_COMMANDS)
    .map((item) => item.entry);
}

export function filterMentions(directory: readonly MentionDirectoryEntry[], query: string): MentionDirectoryEntry[] {
  const normalized = query.trim().toLowerCase();
  return directory
    .filter(
      (entry) =>
        !normalized ||
        entry.handle.toLowerCase().startsWith(normalized) ||
        entry.seat.displayName.toLowerCase().includes(normalized) ||
        (entry.pod?.name.toLowerCase().includes(normalized) ?? false),
    )
    .slice(0, MAX_MENTIONS);
}

function artifactBasename(relPath: string): string {
  const normalized = relPath.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  return idx === -1 ? normalized : normalized.slice(idx + 1);
}

function artifactRank(artifact: WhiteboardArtifact, query: string): number {
  const title = artifact.title.toLowerCase();
  const relPath = artifact.sourceRelPath.toLowerCase();
  const base = artifactBasename(relPath);
  const id = artifact.artifactId.toLowerCase();
  if (title === query || base === query || id === query) return 0;
  if (title.startsWith(query) || base.startsWith(query) || id.startsWith(query)) return 1;
  if (title.includes(query) || base.includes(query)) return 2;
  if (relPath.includes(query) || artifact.mimeType.toLowerCase().includes(query) || id.includes(query)) return 3;
  return -1;
}

/** Match and rank pinned project artifacts for both `#query` and `@query` composer popovers. */
export function filterArtifacts(
  artifacts: readonly WhiteboardArtifact[],
  query: string,
  limit = MAX_ARTIFACTS,
): WhiteboardArtifact[] {
  const normalized = query.trim().toLowerCase();
  const cap = Math.max(0, limit);
  if (cap === 0) return [];
  return artifacts
    .map((artifact) => ({ artifact, rank: normalized ? artifactRank(artifact, normalized) : 1 }))
    .filter((item) => item.rank >= 0)
    .sort(
      (a, b) =>
        a.rank - b.rank ||
        b.artifact.createdAt.localeCompare(a.artifact.createdAt) ||
        a.artifact.title.localeCompare(b.artifact.title),
    )
    .slice(0, cap)
    .map((item) => item.artifact);
}

/** Open side chats for `@query`; `@btw` lists them all. */
export function filterBtws(btws: readonly BtwDraftRef[], query: string): BtwDraftRef[] {
  const needle = query.trim().toLowerCase();
  return btws.filter(({ title }) => "btw".startsWith(needle) || title.toLowerCase().includes(needle));
}

export function toArtifactDraftRef(artifact: WhiteboardArtifact): ArtifactDraftRef {
  return {
    artifactId: artifact.artifactId,
    projectId: artifact.projectId,
    title: artifact.title,
    mimeType: artifact.mimeType,
    sourceRelPath: artifact.sourceRelPath,
  };
}

export interface ArtifactChipInsertResult {
  value: string;
  caret: number;
  artifactMentions: ArtifactDraftRef[];
  added: boolean;
  atLimit: boolean;
}

/** Takes the `#query` or `@query` that led to a chip back out, without a doubled space around the gap. */
export function withoutToken(value: string, token: { start: number; end: number }): { value: string; caret: number } {
  const start = Math.min(Math.max(0, token.start), value.length);
  const before = value.slice(0, start);
  const after = value.slice(Math.max(start, Math.min(token.end, value.length)));
  if (before === "" && /^[ \t]+/.test(after)) return { value: after.replace(/^[ \t]+/, ""), caret: 0 };
  if (/[ \t]$/.test(before) && /^[ \t]/.test(after)) return { value: `${before}${after.replace(/^[ \t]+/, "")}`, caret: before.length };
  if (/[ \t]$/.test(before) && /^\r?\n/.test(after)) {
    const trimmed = before.replace(/[ \t]+$/, "");
    return { value: `${trimmed}${after}`, caret: trimmed.length };
  }
  return { value: `${before}${after}`, caret: before.length };
}

/**
 * Insert a structured artifact chip reference into `currentMentions` and cleanly remove any triggering
 * `#query` or `@query` token range from `value` without corrupting neighboring text or newlines.
 */
export function insertArtifactChipReference(
  value: string,
  token: { start: number; end: number } | null,
  currentMentions: readonly ArtifactDraftRef[],
  artifact: ArtifactDraftRef,
): ArtifactChipInsertResult {
  const existingIndex = currentMentions.findIndex((item) => item.artifactId === artifact.artifactId);
  let artifactMentions: ArtifactDraftRef[];
  let added = false;
  let atLimit = false;

  if (existingIndex !== -1) {
    artifactMentions = currentMentions.map((item, idx) => (idx === existingIndex ? artifact : item));
  } else if (currentMentions.length >= MAX_ARTIFACT_MENTIONS) {
    artifactMentions = [...currentMentions];
    atLimit = true;
  } else {
    artifactMentions = [...currentMentions, artifact];
    added = true;
  }

  if (token === null) {
    return { value, caret: value.length, artifactMentions, added, atLimit };
  }

  return { ...withoutToken(value, token), artifactMentions, added, atLimit };
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (UTF8_ENCODER.encode(text).length <= maxBytes) return text;
  const suffix = "...";
  const suffixBytes = UTF8_ENCODER.encode(suffix).length;
  const budget = Math.max(0, maxBytes - suffixBytes);
  let used = 0;
  let out = "";
  for (const char of text) {
    const size = UTF8_ENCODER.encode(char).length;
    if (used + size > budget) break;
    used += size;
    out += char;
  }
  return budget > 0 ? `${out}${suffix}` : out;
}

function formatLineRange(startLine: number, endLine: number): string {
  const start = Math.min(startLine, endLine);
  const end = Math.max(startLine, endLine);
  return start === end ? `L${start}` : `L${start}-L${end}`;
}

function fitAttributedBlock(
  sourceKind: string,
  sourceLabel: string,
  content: string,
  maxBytes: number,
): AttributedContextBlock | null {
  const kindBytes = utf8Bytes(sourceKind);
  if (kindBytes > maxBytes) return null;
  const label = truncateUtf8(sourceLabel, maxBytes - kindBytes);
  const headerBytes = kindBytes + utf8Bytes(label);
  const contentBudget = maxBytes - headerBytes;
  if (contentBudget === 0 && content.length > 0) return null;
  const cappedContent = truncateUtf8(content, contentBudget);
  return { sourceKind, sourceLabel: label, content: cappedContent };
}

export function formatLineCommentContextBlocks(comments: readonly DraftLineComment[]): AttributedContextBlock[] {
  const blocks: AttributedContextBlock[] = [];
  for (const comment of comments) {
    const sides = comment.diffSides;
    const range = sides
      ? sides.start === sides.end
        ? `${sides.start} ${formatLineRange(comment.startLine, comment.endLine)}`
        : `${sides.start} L${comment.startLine} to ${sides.end} L${comment.endLine}`
      : formatLineRange(comment.startLine, comment.endLine);
    const sourceKind =
      comment.targetKind === "artifact"
        ? "artifact_comment"
        : comment.targetKind === "diff"
          ? "diff_comment"
          : "file_comment";
    const sourceLabel = `${comment.title} (${range})`;
    const lines: string[] = [
      `Target: ${comment.targetKind} ${comment.title} (${range})`,
    ];
    if (comment.artifactId) lines.push(`Artifact ID: ${comment.artifactId}`);
    if (comment.relPath) lines.push(`Path: ${comment.relPath}`);
    if (comment.contextBefore) lines.push(`Context before:\n${comment.contextBefore}`);
    if (comment.selectedText) lines.push(`Selected text:\n${comment.selectedText}`);
    if (comment.contextAfter) lines.push(`Context after:\n${comment.contextAfter}`);
    lines.push(`Comment: ${comment.body}`);
    blocks.push({ sourceKind, sourceLabel, content: lines.join("\n") });
  }
  return blocks;
}

export function formatImageAnnotationContextBlocks(annotations: readonly DraftImageAnnotation[]): AttributedContextBlock[] {
  const blocks: AttributedContextBlock[] = [];
  const regionCounts = new Map<string, number>();
  for (const annotation of annotations) {
    const region = (regionCounts.get(annotation.artifactId) ?? 0) + 1;
    regionCounts.set(annotation.artifactId, region);
    const sourceLabel = `${annotation.title} (#${region})`;
    const lines: string[] = [
      `Target: image artifact ${annotation.title} (region #${region})`,
      `Artifact ID: ${annotation.artifactId}`,
      `Shape: ${annotation.shape}`,
    ];
    if (annotation.rect) {
      const { x, y, width, height } = annotation.rect;
      lines.push(
        `Normalized rect: x=${x.toFixed(4)}, y=${y.toFixed(4)}, w=${width.toFixed(4)}, h=${height.toFixed(4)}`,
      );
    }
    if (annotation.points && annotation.points.length > 0) {
      const coords = annotation.points.map((p) => `(${p.x.toFixed(4)}, ${p.y.toFixed(4)})`).join(", ");
      lines.push(`Normalized points: ${coords}`);
    }
    lines.push(`Comment: ${annotation.body}`);
    blocks.push({ sourceKind: "image_annotation", sourceLabel, content: lines.join("\n") });
  }
  return blocks;
}

function reservedArtifactMentionBytes(ref: ArtifactDraftRef): number {
  const sampleContent = JSON.stringify({
    artifactId: ref.artifactId,
    title: ref.title,
    relPath: ref.sourceRelPath ?? "",
    mimeType: ref.mimeType ?? "",
    byteSize: 9_007_199_254_740_991,
    readViaTool: "board_read_artifact",
  });
  const estimated = utf8Bytes("artifact_mention") + utf8Bytes(ref.title) + utf8Bytes(sampleContent) + 64;
  return Math.max(MIN_ARTIFACT_MENTION_RESERVE_BYTES, estimated);
}

function capAttributedContextBlocks(
  blocks: readonly AttributedContextBlock[],
  maxBlocks: number,
  maxTotalBytes: number,
): AttributedContextBlock[] {
  const result: AttributedContextBlock[] = [];
  let totalBytes = 0;
  for (const block of blocks) {
    if (result.length >= maxBlocks) break;
    const remaining = maxTotalBytes - totalBytes;
    if (remaining <= 0) break;
    const fitted = fitAttributedBlock(
      block.sourceKind,
      block.sourceLabel,
      block.content,
      Math.min(MAX_ATTRIBUTED_BLOCK_BYTES, remaining),
    );
    if (!fitted) break;
    const blockBytes = attributedContextBlockBytes(fitted);
    if (blockBytes === 0 && (block.sourceLabel.length > 0 || block.content.length > 0)) break;
    result.push(fitted);
    totalBytes += blockBytes;
  }
  return result;
}

export interface BuildOperationAdmissionRequestParams {
  clientRequestId: ClientRequestId;
  target: DispatchTarget;
  text: string;
  expectedTurnId?: string | null;
  attachmentIds?: readonly string[];
  fileMentions?: readonly string[];
  artifactMentions?: readonly ArtifactDraftRef[];
  btwMentions?: readonly BtwDraftRef[];
  lineComments?: readonly DraftLineComment[];
  imageAnnotations?: readonly DraftImageAnnotation[];
  extraAttributedContext?: readonly AttributedContextBlock[];
}

/**
 * Assemble a canonical `OperationAdmissionRequest` carrying deduplicated `attachmentIds`, file `mentions`,
 * capped `artifactMentions`, and UTF-8-bounded P1.15 `attributedContext` blocks for line comments and image annotations.
 * Reserves block slots and byte budget for daemon-appended `artifact_mention` and `btw_mention` blocks so requests never trip daemon caps.
 */
export function buildOperationAdmissionRequest(
  params: BuildOperationAdmissionRequestParams,
): OperationAdmissionRequest {
  return preparePromptSubmission(params).request;
}

type ReviewContext = Pick<BuildOperationAdmissionRequestParams, "artifactMentions" | "btwMentions" | "lineComments" | "imageAnnotations">;

function prepareAttributedContext(params: ReviewContext & Pick<BuildOperationAdmissionRequestParams, "extraAttributedContext">) {
  const uniqueArtifactRefs: ArtifactDraftRef[] = [];
  const seenArtifactIds = new Set<string>();
  for (const ref of params.artifactMentions ?? []) {
    if (!ref.artifactId || seenArtifactIds.has(ref.artifactId)) continue;
    seenArtifactIds.add(ref.artifactId);
    uniqueArtifactRefs.push(ref);
    if (uniqueArtifactRefs.length >= MAX_ARTIFACT_MENTIONS) break;
  }
  const artifactMentions: ArtifactMention[] = uniqueArtifactRefs.map(({ artifactId }) => ({ artifactId }));

  const btwMentions: BtwMention[] = [...new Set(params.btwMentions?.map(({ btwId }) => btwId))].slice(0, MAX_BTW_MENTIONS).map((btwId) => ({ btwId }));

  const reservedBlocks = artifactMentions.length + btwMentions.length;
  const reservedBytes = uniqueArtifactRefs.reduce((sum, ref) => sum + reservedArtifactMentionBytes(ref), btwMentions.length * BTW_MENTION_RESERVE_BYTES);
  const maxClientBlocks = Math.max(0, MAX_ATTRIBUTED_BLOCKS - reservedBlocks);
  const maxClientBytes = Math.max(0, MAX_ATTRIBUTED_TOTAL_BYTES - reservedBytes);

  const context = [
    ...(params.extraAttributedContext ?? []),
    ...formatLineCommentContextBlocks(params.lineComments ?? []),
    ...formatImageAnnotationContextBlocks(params.imageAnnotations ?? []),
  ];
  const attributedContext = capAttributedContextBlocks(context, maxClientBlocks, maxClientBytes);
  const contextFits = context.length === attributedContext.length && context.every((block, index) => {
    const capped = attributedContext[index];
    return capped?.content === block.content && capped.sourceLabel === block.sourceLabel;
  });

  return { artifactMentions, btwMentions, attributedContext, contextFits };
}

export function reviewContextFits(review: ReviewContext): boolean {
  return prepareAttributedContext(review).contextFits;
}

export function firstReviewBatch(review: Required<ReviewContext>) {
  const { artifactMentions, btwMentions, lineComments, imageAnnotations } = review;
  const items = [...lineComments, ...imageAnnotations];
  const referenced = new Set(items.map(({ artifactId }) => artifactId));
  const standalone = new Set(artifactMentions.filter(({ artifactId }) => !referenced.has(artifactId)).map(({ artifactId }) => artifactId));
  for (let count = Math.min(items.length, MAX_ATTRIBUTED_BLOCKS); count > 0; count -= 1) {
    const included = new Set(items.slice(0, count).map(({ artifactId }) => artifactId));
    const batch = {
      count,
      artifactMentions: artifactMentions.filter(({ artifactId }) => included.has(artifactId) || standalone.has(artifactId)),
      btwMentions,
      lineComments: lineComments.slice(0, count),
      imageAnnotations: imageAnnotations.slice(0, Math.max(0, count - lineComments.length)),
    };
    if (reviewContextFits(batch)) return batch;
  }
  return null;
}

export function preparePromptSubmission(params: BuildOperationAdmissionRequestParams): {
  request: OperationAdmissionRequest;
  contextFits: boolean;
} {
  const attachmentIds = [...new Set((params.attachmentIds ?? []).filter((id) => id.length > 0))];
  const mentions: FileMention[] = [...new Set((params.fileMentions ?? []).filter((path) => path.length > 0))].map(
    (path) => ({ path }),
  );
  const { artifactMentions, btwMentions, attributedContext, contextFits } = prepareAttributedContext(params);
  const request: OperationAdmissionRequest = {
    clientRequestId: params.clientRequestId,
    target: params.target,
    input: {
      kind: "literal_prompt",
      text: params.text.trim(),
      attributedContext,
    },
    expectedTurnId: params.expectedTurnId ?? null,
    ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
    ...(mentions.length > 0 ? { mentions } : {}),
    ...(artifactMentions.length > 0 ? { artifactMentions } : {}),
    ...(btwMentions.length > 0 ? { btwMentions } : {}),
  };
  return { request, contextFits };
}

/** A command the user explicitly picked from the suggestion list (disambiguates duplicate spellings). */
export interface SelectedCommand {
  commandId: string;
  catalogRevision: number;
  spelling: string;
}

export type CommandMatch =
  | { kind: "match"; entry: CommandEntry; args: string; catalogRevision: number | null }
  | { kind: "ambiguous"; entries: CommandEntry[]; args: string };

/** A command that starts a turn like a message does, so files and context can go along. */
export function isNativeTurnCommandId(commandId: string): boolean {
  return commandId === "plan" || /^(skill|plugin):/.test(commandId);
}

/** The leading `/token` of a draft, or `null` when the draft is not a slash invocation. */
function leadingCommandToken(value: string): string | null {
  const trimmed = value.trimStart();
  if (!trimmed.startsWith("/")) return null;
  return trimmed.split(/\s/, 1)[0] ?? null;
}

/** True when `value` still starts with the explicitly selected spelling (followed by space or end). */
export function selectionStillApplies(value: string, selected: SelectedCommand | null): boolean {
  if (!selected) return false;
  const token = leadingCommandToken(value);
  return token !== null && token.toLowerCase() === selected.spelling.toLowerCase();
}

/**
 * Resolve what Send would invoke for `value`:
 *   - the explicitly selected `(commandId, catalogRevision)` while the draft still starts with it;
 *   - otherwise the unique catalog entry with that exact spelling;
 *   - `ambiguous` when several entries share the spelling (never "first one wins");
 *   - `null` when the draft would be sent as plain text.
 */
export function matchCommandInvocation(
  value: string,
  entries: readonly CommandEntry[],
  selected: SelectedCommand | null = null,
): CommandMatch | null {
  const token = leadingCommandToken(value);
  if (token === null) return null;
  const args = value.trimStart().slice(token.length).trim();
  if (selected && token.toLowerCase() === selected.spelling.toLowerCase()) {
    const entry = entries.find((candidate) => candidate.commandId === selected.commandId);
    if (entry) return { kind: "match", entry, args, catalogRevision: selected.catalogRevision };
  }
  const matches = entries.filter((candidate) => candidate.nativeSpelling.toLowerCase() === token.toLowerCase());
  const [first] = matches;
  if (!first) return null;
  if (matches.length > 1) return { kind: "ambiguous", entries: matches, args };
  return { kind: "match", entry: first, args, catalogRevision: null };
}

/** Argument span of a `/command args` draft (UTF-16 offsets into `value`), for typed completion. */
export function argumentSpan(value: string): { offset: number; argText: string } | null {
  const token = leadingCommandToken(value);
  if (token === null) return null;
  const lead = value.length - value.trimStart().length;
  const afterToken = lead + token.length;
  const rest = value.slice(afterToken);
  if (!/^\s/.test(rest)) return null;
  const gap = rest.length - rest.trimStart().length;
  return { offset: afterToken + gap, argText: value.slice(afterToken + gap) };
}

export function replaceRange(value: string, start: number, end: number, insert: string): { value: string; caret: number } {
  const next = `${value.slice(0, start)}${insert}${value.slice(end)}`;
  return { value: next, caret: start + insert.length };
}

const BTW_DRAFT = /^\/btw(?:\s+([\s\S]*))?$/i;

/** A question typed in the side chat itself: a leading `/btw` adds nothing there. */
export function btwQuestionText(draft: string): string {
  const found = BTW_DRAFT.exec(draft.trim());
  return found ? (found[1] ?? "").trim() : draft.trim();
}

/** True when a seat's harness supports read-only `/btw` side questions (matching daemon `btw.rs`). */
export function seatSupportsBtw(harness: HarnessKind | null | undefined): boolean {
  return harness === "codex" || harness === "claude_code" || harness === "acp" || harness === "grok";
}

/**
 * The side question when Send should open a `/btw` card instead of a turn, `""` for a bare `/btw`, or
 * `null` to send as usual. A catalog pick wins: another command spelled `/btw` (or an unresolved
 * duplicate) is never taken over; the plain spelling is the fallback while the catalog is not loaded.
 */
export function btwQuestionFor(
  draft: string,
  match: CommandMatch | null,
  { commandSeatId, plain, enabled, harness }: { commandSeatId: string | null; plain: boolean; enabled: boolean; harness?: HarnessKind | null },
): string | null {
  if (plain || commandSeatId === null || !enabled) return null;
  if (harness !== undefined && !seatSupportsBtw(harness)) return null;
  if (match?.kind === "match") return match.entry.commandId === "btw" ? match.args.trim() : null;
  if (match?.kind === "ambiguous") return null;
  const found = BTW_DRAFT.exec(draft.trim());
  return found ? (found[1] ?? "").trim() : null;
}
