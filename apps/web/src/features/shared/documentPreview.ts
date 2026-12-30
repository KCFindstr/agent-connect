/**
 * One preview classifier for workspace files, pinned artifacts and prompt attachments: the MIME type
 * decides media first, then the path picks HTML, SVG or Markdown, and everything else is text/code.
 * The helpers below decide which viewer controls a kind gets, so every pane offers the same ones.
 */
import { MAX_INLINE_HTML_BYTES } from "@acr/shared-types";
import type { WorkspaceFileView } from "@acr/shared-types";

import { base64ToBytes } from "./richMedia";

export type DocumentPreviewKind = "markdown" | "html" | "svg" | "image" | "video" | "audio" | "text";

/** Rendered preview or line-numbered source. */
export type PreviewMode = "rendered" | "source";

const MARKDOWN_PATH = /\.(md|markdown|mdx)$/i;
const HTML_PATH = /\.(html?|xhtml)$/i;
const SVG_PATH = /\.svg$/i;

export function normalizeMime(rawMime: string): string {
  return rawMime.split(";")[0]?.trim().toLowerCase() ?? "";
}

/** True when a MIME type or path identifies an HTML/XHTML document. */
export function isHtmlDocumentMeta(rawMime: string, path: string): boolean {
  const mime = normalizeMime(rawMime);
  return mime === "text/html" || mime === "application/xhtml+xml" || HTML_PATH.test(path);
}

export function classifyDocumentPreview(rawMime: string, path: string): DocumentPreviewKind {
  const mime = normalizeMime(rawMime);
  if (mime === "image/svg+xml") return "svg";
  const family = mime.split("/")[0];
  if (family === "image" || family === "video" || family === "audio") return family;
  if (SVG_PATH.test(path)) return "svg";
  if (isHtmlDocumentMeta(mime, path)) return "html";
  if (mime === "text/markdown" || MARKDOWN_PATH.test(path)) return "markdown";
  return "text";
}

/** Kinds that render one way and can also be read as line-numbered source. */
export function previewHasSource(kind: DocumentPreviewKind): boolean {
  return kind === "markdown" || kind === "html" || kind === "svg";
}

/** Kinds worth a full-screen view (audio has nothing to enlarge; text reads best in its pane). */
export function previewCanFullscreen(kind: DocumentPreviewKind): boolean {
  return kind === "html" || kind === "svg" || kind === "image" || kind === "video";
}

/**
 * Starting view for a kind with a Rendered / Source toggle: a link to a line (`focusLine`) opens the
 * source so the line can be shown; anything else opens rendered.
 */
export function defaultPreviewMode(focusLine?: number, preferred: PreviewMode = "rendered"): PreviewMode {
  return focusLine !== undefined ? "source" : preferred;
}

/** Source lines of a passage picked from rendered Markdown, matching verbatim or by its first line. */
export function locateSourceLines(source: string, selectedText: string): { startLine: number; endLine: number } | null {
  const normalizedSource = source.replace(/\r\n/g, "\n");
  const normalizedSelection = selectedText.replace(/\r\n/g, "\n").trim();
  if (normalizedSelection === "") return null;
  const countLines = (text: string): number => text.split("\n").length - 1;
  const exact = normalizedSource.indexOf(normalizedSelection);
  if (exact >= 0) {
    const startLine = countLines(normalizedSource.slice(0, exact)) + 1;
    return { startLine, endLine: startLine + countLines(normalizedSelection) };
  }
  const firstLine = normalizedSelection.split("\n").find((line) => line.trim().length > 0)?.trim();
  if (!firstLine) return null;
  const approx = normalizedSource.indexOf(firstLine);
  if (approx < 0) return null;
  const startLine = countLines(normalizedSource.slice(0, approx)) + 1;
  return { startLine, endLine: startLine + countLines(normalizedSelection) };
}

/** What the file viewer shows for one `read_workspace_file` result. */
export type WorkspaceFilePreview =
  | { kind: "directory" }
  | { kind: "markdown"; text: string }
  /** `renderable` is false when the source was cut short or is over the inline preview limit. */
  | { kind: "html" | "svg"; text: string; renderable: boolean }
  | { kind: "text"; text: string }
  | { kind: "image" | "video" | "audio"; bytes: Uint8Array }
  /** A picture, video or sound over the preview limit. */
  | { kind: "tooLarge" }
  | { kind: "binary" };

/**
 * How much of a file whose text also renders must be read, `undefined` for any other file. HTML and SVG
 * only render whole, so every place that opens one asks for the same amount and shows the same thing.
 */
export function wholeDocumentBytes(path: string, mime = ""): number | undefined {
  const kind = classifyDocumentPreview(mime, path);
  return kind === "html" || kind === "svg" ? MAX_INLINE_HTML_BYTES : undefined;
}

/** Reads a file for its viewer. One whose name does not say it renders is read again once its type does. */
export async function readFileForPreview(path: string, read: (maxBytes: number | undefined) => Promise<WorkspaceFileView>): Promise<WorkspaceFileView> {
  const named = wholeDocumentBytes(path);
  const file = await read(named);
  if (named !== undefined || !file.truncated) return file;
  const whole = wholeDocumentBytes(path, file.mimeType);
  return whole !== undefined && file.byteSize <= whole ? read(whole) : file;
}

/**
 * The bytes of a picture, video or sound of up to `maxBytes`: small ones came with `file`, larger ones are read on
 * their own. `null` for any other file and above the limit.
 */
export async function readMediaBytes(file: WorkspaceFileView, maxBytes: number, readRest: () => Promise<{ bytes: Uint8Array }>): Promise<Uint8Array | null> {
  const kind = classifyDocumentPreview(file.mimeType, file.relPath);
  if (file.isDirectory === true || !file.binary || (kind !== "image" && kind !== "video" && kind !== "audio")) return null;
  if (file.base64 !== undefined && !file.truncated) return base64ToBytes(file.base64);
  return file.byteSize <= maxBytes ? (await readRest()).bytes : null;
}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

/** `media` is what `readMediaBytes` read. */
export function classifyWorkspaceFile(file: WorkspaceFileView, media: Uint8Array | null = null): WorkspaceFilePreview {
  if (file.isDirectory === true) return { kind: "directory" };
  const kind = classifyDocumentPreview(file.mimeType, file.relPath);
  if (!file.binary && file.text !== undefined) {
    const text = file.text;
    if (kind === "markdown") return { kind, text };
    if (kind === "html") return { kind, text, renderable: !file.truncated && utf8ByteLength(text) <= MAX_INLINE_HTML_BYTES };
    if (kind === "svg") return { kind, text, renderable: !file.truncated };
    return { kind: "text", text };
  }
  if (kind === "image" || kind === "video" || kind === "audio") {
    return media !== null ? { kind, bytes: media } : { kind: "tooLarge" };
  }
  return { kind: "binary" };
}

/** The Rendered / Source toggle applies (rendering needs the whole, small-enough source). */
export function filePreviewHasSourceToggle(preview: WorkspaceFilePreview): boolean {
  return preview.kind === "markdown" || ((preview.kind === "html" || preview.kind === "svg") && preview.renderable);
}

/** Full screen applies to what renders: whole images and videos, and renderable HTML or SVG. */
export function filePreviewCanFullscreen(preview: WorkspaceFilePreview): boolean {
  if (preview.kind === "image" || preview.kind === "video") return true;
  return (preview.kind === "html" || preview.kind === "svg") && preview.renderable;
}
