import { MAX_INLINE_HTML_BYTES } from "@acr/shared-types";
import type { WorkspaceFileView } from "@acr/shared-types";

import {
  classifyDocumentPreview,
  classifyWorkspaceFile,
  defaultPreviewMode,
  filePreviewCanFullscreen,
  filePreviewHasSourceToggle,
  locateSourceLines,
  previewCanFullscreen,
  previewHasSource,
  readFileForPreview,
  readMediaBytes,
} from "./documentPreview";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`documentPreview.test.ts assertion failed: ${msg}`);
}

function view(partial: Partial<WorkspaceFileView> & Pick<WorkspaceFileView, "relPath" | "mimeType">): WorkspaceFileView {
  return { byteSize: 10, binary: false, truncated: false, ...partial };
}

export async function runDocumentPreviewTests(): Promise<{ passed: number }> {
  let passed = 0;

  // 1. One classifier: MIME decides media, then the path picks SVG, HTML or Markdown.
  {
    const cases: Array<[string, string, string]> = [
      ["text/markdown", "notes.txt", "markdown"],
      ["text/plain", "README.md", "markdown"],
      ["text/plain", "guide.MARKDOWN", "markdown"],
      ["text/plain", "page.mdx", "markdown"],
      ["text/html; charset=utf-8", "x", "html"],
      ["text/plain", "index.htm", "html"],
      ["application/xhtml+xml", "doc", "html"],
      ["image/svg+xml", "logo", "svg"],
      ["text/plain", "icon.svg", "svg"],
      ["image/png", "shot.png", "image"],
      ["video/mp4", "clip.mp4", "video"],
      ["audio/mpeg", "song.mp3", "audio"],
      ["text/x-rust", "lib.rs", "text"],
      ["application/json", "data.json", "text"],
      ["", "Makefile", "text"],
    ];
    for (const [mime, path, expected] of cases) {
      const got = classifyDocumentPreview(mime, path);
      assert(got === expected, `${mime} ${path}: expected ${expected}, got ${got}`);
    }
    passed += 1;
  }

  // 2. Viewer controls per kind.
  {
    assert(previewHasSource("markdown") && previewHasSource("html") && previewHasSource("svg"), "documents have source");
    assert(!previewHasSource("image") && !previewHasSource("text") && !previewHasSource("video"), "media and text have no toggle");
    assert(previewCanFullscreen("html") && previewCanFullscreen("svg") && previewCanFullscreen("image") && previewCanFullscreen("video"), "visual kinds go full screen");
    assert(!previewCanFullscreen("audio") && !previewCanFullscreen("text") && !previewCanFullscreen("markdown"), "audio and text stay in the pane");
    assert(defaultPreviewMode() === "rendered", "default is rendered");
    assert(defaultPreviewMode(12) === "source", "a link to a line opens the source");
    assert(defaultPreviewMode(undefined, "source") === "source" && defaultPreviewMode(12, "rendered") === "source", "the preferred view applies unless a line is linked");
    passed += 1;
  }

  // 3. Workspace files: folders, documents, media budget and size limits.
  {
    assert(classifyWorkspaceFile(view({ relPath: "src", mimeType: "inode/directory", isDirectory: true, byteSize: 0 })).kind === "directory", "folder view");

    const md = classifyWorkspaceFile(view({ relPath: "docs/a.md", mimeType: "text/markdown", text: "# Hi" }));
    assert(md.kind === "markdown" && md.text === "# Hi" && filePreviewHasSourceToggle(md) && !filePreviewCanFullscreen(md), "markdown renders with a toggle");

    const html = classifyWorkspaceFile(view({ relPath: "out/report.html", mimeType: "text/html", text: "<p>x</p>" }));
    assert(html.kind === "html" && html.renderable && filePreviewHasSourceToggle(html) && filePreviewCanFullscreen(html), "small html renders");

    const cut = classifyWorkspaceFile(view({ relPath: "out/report.html", mimeType: "text/html", text: "<p>x", truncated: true }));
    assert(cut.kind === "html" && !cut.renderable && !filePreviewHasSourceToggle(cut) && !filePreviewCanFullscreen(cut), "truncated html is source only");

    const big = classifyWorkspaceFile(view({ relPath: "big.html", mimeType: "text/html", text: "a".repeat(MAX_INLINE_HTML_BYTES + 1) }));
    assert(big.kind === "html" && !big.renderable, "html over the inline limit is source only");

    const reads: Array<number | undefined> = [];
    const readAs = (mimeType: string, byteSize: number) => (maxBytes: number | undefined): Promise<WorkspaceFileView> => {
      reads.push(maxBytes);
      return Promise.resolve(view({ relPath: "out/file", mimeType, byteSize, truncated: byteSize > (maxBytes ?? 512 * 1024) }));
    };
    const mib = 1024 * 1024;
    assert(!(await readFileForPreview("logo.svg", readAs("image/svg+xml", mib))).truncated && reads.splice(0).join() === `${MAX_INLINE_HTML_BYTES}`, "a named svg is read whole at once");
    assert(!(await readFileForPreview("out/logo", readAs("image/svg+xml", mib))).truncated && reads.splice(0).join() === `,${MAX_INLINE_HTML_BYTES}`, "an svg without an extension is read whole once its type is known");
    assert((await readFileForPreview("out/log", readAs("text/plain", mib))).truncated && reads.splice(0).length === 1, "any other cut file is read once");
    assert((await readFileForPreview("out/huge", readAs("image/svg+xml", 5 * mib))).truncated && reads.splice(0).length === 1, "an svg over the limit is not read again");

    const svg = classifyWorkspaceFile(view({ relPath: "logo.svg", mimeType: "image/svg+xml", text: "<svg/>" }));
    assert(svg.kind === "svg" && svg.renderable && filePreviewHasSourceToggle(svg) && filePreviewCanFullscreen(svg), "svg renders as an image with source");

    const bytes = new Uint8Array(3);
    const png = classifyWorkspaceFile(view({ relPath: "a.png", mimeType: "image/png", binary: true, base64: "AAAA" }), bytes);
    assert(png.kind === "image" && png.bytes === bytes && filePreviewCanFullscreen(png), "image preview");

    const mp4 = classifyWorkspaceFile(view({ relPath: "a.mp4", mimeType: "video/mp4", binary: true, base64: "AAAA" }), bytes);
    assert(mp4.kind === "video" && filePreviewCanFullscreen(mp4), "video plays");

    const mp3 = classifyWorkspaceFile(view({ relPath: "a.mp3", mimeType: "audio/mpeg", binary: true, base64: "AAAA" }), bytes);
    assert(mp3.kind === "audio" && !filePreviewCanFullscreen(mp3), "audio plays in the pane");

    const huge = classifyWorkspaceFile(view({ relPath: "a.webm", mimeType: "video/webm", binary: true, truncated: true }));
    assert(huge.kind === "tooLarge" && !filePreviewCanFullscreen(huge), "media over the limit says so");

    const rest: string[] = [];
    const readRest = (): Promise<{ bytes: Uint8Array }> => {
      rest.push("read");
      return Promise.resolve({ bytes });
    };
    const video = { relPath: "a.webm", mimeType: "video/webm", binary: true };
    assert((await readMediaBytes(view({ ...video, base64: "AAAA" }), 100, readRest))?.length === 3 && rest.join() === "", "small media came along");
    assert((await readMediaBytes(view({ ...video, truncated: true, byteSize: 100 }), 100, readRest)) === bytes && rest.join() === "read", "larger media is read on its own");
    assert((await readMediaBytes(view({ ...video, truncated: true, byteSize: 101 }), 100, readRest)) === null && rest.join() === "read", "media over the limit is not read");
    assert((await readMediaBytes(view({ relPath: "a.bin", mimeType: "application/octet-stream", binary: true, truncated: true }), 100, readRest)) === null && rest.join() === "read", "other files have nothing more to read");
    assert((await readMediaBytes(view({ relPath: "a.svg", mimeType: "image/svg+xml", text: "<svg/>", truncated: true }), 100, readRest)) === null && rest.join() === "read", "an SVG reads as text");

    const bin = classifyWorkspaceFile(view({ relPath: "a.bin", mimeType: "application/octet-stream", binary: true }));
    assert(bin.kind === "binary", "other binaries are not shown");

    const code = classifyWorkspaceFile(view({ relPath: "main.rs", mimeType: "text/x-rust", text: "fn main() {}" }));
    assert(code.kind === "text" && !filePreviewHasSourceToggle(code), "code is plain source");
    passed += 1;
  }

  // 4. A passage picked from rendered Markdown maps back to its source lines.
  {
    const source = "# Title\r\n\r\nFirst para\nsecond line\n\n- item";
    assert(JSON.stringify(locateSourceLines(source, "First para\nsecond line")) === JSON.stringify({ startLine: 3, endLine: 4 }), "exact match");
    assert(JSON.stringify(locateSourceLines(source, "item")) === JSON.stringify({ startLine: 6, endLine: 6 }), "single line");
    assert(locateSourceLines(source, "   ") === null, "blank selection");
    assert(locateSourceLines(source, "not there") === null, "missing passage");
    passed += 1;
  }

  return { passed };
}
