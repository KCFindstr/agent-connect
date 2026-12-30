import type { WhiteboardArtifact } from "@acr/shared-types";

import type { ArtifactContent } from "./artifactPreview";
import { isHtmlDocumentMeta, normalizeMime } from "./documentPreview";

/** True when an artifact's MIME type or path identifies an HTML/XHTML document. */
export function isHtmlArtifactMeta(rawMime: string, relPath: string): boolean {
  return isHtmlDocumentMeta(rawMime, relPath);
}

/** True when an artifact can meaningfully open in the fullscreen viewer (audio has nothing to enlarge). */
export function canOpenArtifactFullscreen(
  artifact: Pick<WhiteboardArtifact, "mimeType" | "sourceRelPath">,
  content?: ArtifactContent,
): boolean {
  if (content) {
    if (content.kind === "audio" || content.kind === "unavailable" || content.kind === "tooLarge") return false;
    if (content.kind !== "loading") return true;
  }
  const mime = normalizeMime(artifact.mimeType);
  return !mime.startsWith("audio/");
}
