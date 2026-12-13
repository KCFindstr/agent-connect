/**
 * Pure extraction & serialization for Whiteboard quest task attachments.
 * Keeps `descriptionMd` 100% compatible with existing `[label](acr://artifact/<id>)` markdown so
 * agents and search keep reading the exact same string while the UI renders chat-style preview cards.
 */
import type { AttachmentKind } from "@acr/shared-types";

export interface QuestAttachmentRef {
  artifactId: string;
  label: string;
}

export interface SplitQuestDescription {
  bodyText: string;
  attachments: QuestAttachmentRef[];
}

const STANDALONE_ARTIFACT_TOKEN_RE = /!?\[((?:\\.|[^\]\\])*)\]\(acr:\/\/artifact\/([^)\s]+)\)/g;

function unescapeMarkdownLabel(raw: string): string {
  return raw.replace(/\\([[\]\\])/g, "$1").trim();
}

export function escapeQuestAttachmentLabel(label: string): string {
  return label.replace(/[[\]]/g, (char) => `\\${char}`);
}

function safeDecodeArtifactId(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * Parses a line that contains ONLY one or more `[label](acr://artifact/<id>)` links separated by whitespace.
 * Returns `null` if the line has any surrounding prose so mid-sentence links stay inline.
 */
function parseAttachmentOnlyLine(line: string): QuestAttachmentRef[] | null {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.includes("acr://artifact/")) return null;
  const refs: QuestAttachmentRef[] = [];
  let lastIndex = 0;
  STANDALONE_ARTIFACT_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = STANDALONE_ARTIFACT_TOKEN_RE.exec(trimmed)) !== null) {
    if (trimmed.slice(lastIndex, match.index).trim() !== "") return null;
    const rawLabel = match[1] ?? "";
    const rawId = match[2] ?? "";
    const artifactId = safeDecodeArtifactId(rawId).trim();
    if (!artifactId) return null;
    refs.push({
      artifactId,
      label: unescapeMarkdownLabel(rawLabel) || artifactId,
    });
    lastIndex = match.index + match[0].length;
  }
  if (refs.length === 0 || trimmed.slice(lastIndex).trim() !== "") return null;
  return refs;
}

/** Splits standalone attachment lines out of `descriptionMd`, preserving prose and inline links verbatim. */
export function splitQuestAttachments(descriptionMd: string): SplitQuestDescription {
  if (!descriptionMd) return { bodyText: "", attachments: [] };
  const normalized = descriptionMd.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const keptLines: string[] = [];
  const attachments: QuestAttachmentRef[] = [];
  const seen = new Set<string>();
  let inFence = false;

  for (const line of lines) {
    const trimmed = line.trimStart();
    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      inFence = !inFence;
      keptLines.push(line);
      continue;
    }
    if (!inFence) {
      const parsed = parseAttachmentOnlyLine(line);
      if (parsed) {
        for (const ref of parsed) {
          if (!seen.has(ref.artifactId)) {
            seen.add(ref.artifactId);
            attachments.push(ref);
          }
        }
        continue;
      }
    }
    keptLines.push(line);
  }

  // Collapse leading/trailing blank lines left behind by extracted attachment lines while keeping inner blanks.
  let start = 0;
  while (start < keptLines.length && keptLines[start]?.trim() === "" && attachments.length > 0) start += 1;
  let end = keptLines.length;
  while (end > start && keptLines[end - 1]?.trim() === "" && attachments.length > 0) end -= 1;

  const bodyText = attachments.length > 0 ? keptLines.slice(start, end).join("\n") : normalized;
  return { bodyText, attachments };
}

/** Serializes prose `bodyText` + attachment preview refs back into `descriptionMd`. */
export function composeQuestDescription(
  bodyText: string,
  attachments: readonly QuestAttachmentRef[],
): string {
  const cleanAttachments: QuestAttachmentRef[] = [];
  const seen = new Set<string>();
  for (const ref of attachments) {
    const id = ref.artifactId.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    cleanAttachments.push({ artifactId: id, label: ref.label.trim() || id });
  }
  if (cleanAttachments.length === 0) return bodyText;
  const attachmentLines = cleanAttachments
    .map((ref) => `[${escapeQuestAttachmentLabel(ref.label)}](acr://artifact/${encodeURIComponent(ref.artifactId)})`)
    .join("\n");
  const trimmedBody = bodyText.replace(/\s+$/u, "");
  return trimmedBody ? `${trimmedBody}\n\n${attachmentLines}` : attachmentLines;
}

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|avif|svg|bmp|ico)$/i;
const VIDEO_EXT_RE = /\.(mp4|webm|mov|m4v|ogv)$/i;
const AUDIO_EXT_RE = /\.(mp3|wav|ogg|m4a|flac|aac|opus)$/i;
const PDF_EXT_RE = /\.pdf$/i;
const TEXT_EXT_RE = /\.(txt|md|markdown|mdx|json|ya?ml|toml|xml|csv|tsv|html?|css|scss|less|js|mjs|cjs|jsx|ts|tsx|rs|py|go|java|kt|c|h|cpp|hpp|cs|rb|php|sh|bash|zsh|ps1|sql|log|ini|conf|env|diff|patch)$/i;

export function inferAttachmentKind(mimeType: string | null | undefined, fileName: string): AttachmentKind {
  const mime = (mimeType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (mime.startsWith("image/") || IMAGE_EXT_RE.test(fileName)) return "image";
  if (mime.startsWith("video/") || VIDEO_EXT_RE.test(fileName)) return "video";
  if (mime.startsWith("audio/") || AUDIO_EXT_RE.test(fileName)) return "audio";
  if (mime === "application/pdf" || PDF_EXT_RE.test(fileName)) return "pdf";
  if (
    mime.startsWith("text/") ||
    mime === "application/json" ||
    mime === "application/xml" ||
    mime === "application/javascript" ||
    mime === "application/typescript" ||
    mime === "application/xhtml+xml" ||
    TEXT_EXT_RE.test(fileName)
  ) {
    return "text";
  }
  return "other";
}
