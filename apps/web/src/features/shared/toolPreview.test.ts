import type { ParsedToolCommand } from "@acr/shared-types";

import { projectRelativePath } from "./markdownParser";
import { filePreviewTarget, toolPreviewTargets } from "./toolPreview";

function same(actual: unknown, expected: unknown, message: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`toolPreview.test.ts assertion failed: ${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

export function runToolPreviewTests(): { passed: number } {
  let passed = 0;

  // Reading a file: code opens at the lines that were read, a page that renders opens rendered.
  {
    const read = (path: string, lines: object = {}): ParsedToolCommand => ({ kind: "file_read", action: "read", path, ...lines });
    same(toolPreviewTargets(read("src/main.ts")), [{ kind: "file", relPath: "src/main.ts" }], "whole file");
    same(toolPreviewTargets(read("src/main.ts", { startLine: 4, endLine: 9 })), [{ kind: "file", relPath: "src/main.ts", startLine: 4, endLine: 9 }], "line range");
    same(toolPreviewTargets(read("src/main.ts", { offset: 10, limit: 5 })), [{ kind: "file", relPath: "src/main.ts", startLine: 11, endLine: 15 }], "offset and limit, as the card shows them");
    same(toolPreviewTargets(read("src/main.ts", { limit: 50 })), [{ kind: "file", relPath: "src/main.ts" }], "a limit alone starts at the top");
    same(toolPreviewTargets(read("docs/page.html", { startLine: 4, endLine: 9 })), [{ kind: "file", relPath: "docs/page.html" }], "HTML opens rendered");
    same(toolPreviewTargets(read("C:\\work\\my page.html")), [{ kind: "file", relPath: "C:/work/my page.html" }], "full path");
    same(toolPreviewTargets(read("")), [], "no path");
    same(toolPreviewTargets({ kind: "file_read", action: "list", path: "src" }), [], "a folder has no preview");
    passed += 1;
  }

  // Edits open what they leave behind; several files each have their own target.
  {
    same(toolPreviewTargets({ kind: "file_edit", action: "write", path: "a.html" }), [{ kind: "file", relPath: "a.html" }], "written file");
    same(toolPreviewTargets({ kind: "file_edit", action: "move", path: "b.ts", oldPath: "a.ts" }), [{ kind: "file", relPath: "b.ts" }], "moved file");
    same(toolPreviewTargets({ kind: "file_edit", action: "delete", path: "a.ts" }), [], "deleted file");
    same(toolPreviewTargets({ kind: "file_edit", action: "edit", path: "a.ts", paths: ["a.ts", "b.ts"] }).length, 2, "one target per file");
    same(filePreviewTarget("../secret.env"), null, "no path outside the workspace by dots");
    passed += 1;
  }

  // Other calls.
  {
    const mcp = (tool: string, isWorld = true): ParsedToolCommand => ({ kind: "mcp", server: "acr_world", tool, isWorld, args: [{ key: "artifact_id", value: "art-1" }] });
    same(toolPreviewTargets(mcp("board_read_artifact")), [{ kind: "artifact", artifactId: "art-1" }], "artifact read");
    same(toolPreviewTargets(mcp("board_read_artifact", false)), [], "another server's tool of that name");
    same(toolPreviewTargets({ kind: "shell", command: "cat a.ts" }), [], "commands");
    passed += 1;
  }

  // Full paths below the project folder.
  {
    same(projectRelativePath("D:/Work/App/docs/a b.html", "d:\\work\\app"), "docs/a b.html", "Windows ignores case and separators");
    same(projectRelativePath("D:/Work/App/a.html", "D:\\Work\\App\\"), "a.html", "root with a trailing separator");
    same(projectRelativePath("D:/Work/Application/a.html", "D:/Work/App"), null, "a folder with the same start");
    same(projectRelativePath("/home/me/App/a.html", "/home/me/app"), null, "other systems keep case");
    same(projectRelativePath("/home/me/app/a.html", "/home/me/app"), "a.html", "Unix path");
    same(projectRelativePath("D:/Work/App/../x.html", "D:/Work/App"), null, "dots that leave the folder");
    same(projectRelativePath("D:/Work/a.html", null), null, "project without a folder");
    passed += 1;
  }

  return { passed };
}
