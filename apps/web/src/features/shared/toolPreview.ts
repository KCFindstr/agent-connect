/** What a tool call in the chat worked on that a viewer can open. */
import type { ParsedToolCommand } from "@acr/shared-types";

import { classifyDocumentPreview, previewHasSource } from "./documentPreview";
import type { RichLinkTarget } from "./markdownParser";
import { normalizeAbsoluteLocalPath, normalizeSafeRelativePath } from "./markdownParser";

export type PreviewTarget = Extract<RichLinkTarget, { kind: "file" | "artifact" }>;

/** The file a card names, or `null` when the text is no path a viewer can open. */
export function filePreviewTarget(path: string, lines: { startLine?: number; endLine?: number } = {}): PreviewTarget | null {
  const relPath = normalizeAbsoluteLocalPath(path) ?? normalizeSafeRelativePath(path, { allowSpaces: true });
  if (relPath === null) return null;
  // A line opens the source, so a page that renders is opened without one.
  const rendered = previewHasSource(classifyDocumentPreview("", relPath));
  return { kind: "file", relPath, ...(rendered ? {} : lines) };
}

/** One target per file. Folder listings, deleted files and calls that are not about a file have none. */
export function toolPreviewTargets(parsed: ParsedToolCommand): PreviewTarget[] {
  switch (parsed.kind) {
    case "file_read": {
      if (parsed.action === "list") return [];
      const startLine = parsed.startLine ?? (parsed.offset !== undefined ? parsed.offset + 1 : undefined);
      const endLine = parsed.endLine ?? (parsed.offset !== undefined && parsed.limit !== undefined ? parsed.offset + parsed.limit : undefined);
      const target = filePreviewTarget(parsed.path, {
        ...(startLine !== undefined ? { startLine } : {}),
        ...(startLine !== undefined && endLine !== undefined ? { endLine } : {}),
      });
      return target ? [target] : [];
    }
    case "file_edit": {
      if (parsed.action === "delete") return [];
      const paths = parsed.paths && parsed.paths.length > 0 ? parsed.paths : [parsed.path];
      return paths.map((path) => filePreviewTarget(path)).filter((target) => target !== null);
    }
    case "mcp": {
      const artifactId = parsed.isWorld && parsed.tool === "board_read_artifact" ? parsed.args?.find((field) => field.key === "artifact_id")?.value.trim() : undefined;
      return artifactId ? [{ kind: "artifact", artifactId }] : [];
    }
    default:
      return [];
  }
}
