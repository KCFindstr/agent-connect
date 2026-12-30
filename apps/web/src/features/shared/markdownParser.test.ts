import { MAX_AUTO_EXPANDED_HTML_EMBEDS, MAX_MARKDOWN_CHARS } from "@acr/shared-types";

import {
  MAX_TABLE_CELLS,
  MAX_TABLE_COLUMNS,
  classifyImageSource,
  classifyLinkTarget,
  directiveDisplay,
  extractFileCandidates,
  isLeafDirectiveLine,
  parseFileCandidate,
  parseMarkdown,
  parseMarkdownInline,
  resolveWorkspaceRelativePath,
  workspaceDocumentDirectory,
} from "./markdownParser";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`markdownParser.test.ts assertion failed: ${msg}`);
}

export function runMarkdownParserTests(): { passed: number } {
  let passed = 0;

  // 1. Headings, hr, blockquotes, lists, and task checkboxes.
  {
    const doc = parseMarkdown([
      "# Title One",
      "###### Deep Heading",
      "",
      "---",
      "",
      "> Quoted paragraph",
      "> > Nested quote",
      "",
      "- [x] Finished task",
      "- [ ] Open task",
      "1. First ordered",
      "2. Second ordered",
    ].join("\n"));

    assert(!doc.truncated, "normal markdown should not truncate");
    assert(doc.blocks[0]?.kind === "heading" && doc.blocks[0].level === 1, "h1 parsed");
    assert(doc.blocks[1]?.kind === "heading" && doc.blocks[1].level === 6, "h6 parsed");
    assert(doc.blocks[2]?.kind === "hr", "hr parsed");
    assert(doc.blocks[3]?.kind === "blockquote" && doc.blocks[3].children.length === 2, "nested blockquote parsed");
    assert(doc.blocks[3].children[1]?.kind === "blockquote", "second child inside blockquote is nested blockquote");
    assert(doc.blocks[4]?.kind === "list" && !doc.blocks[4].ordered && doc.blocks[4].items.length === 2, "unordered list parsed");
    assert(doc.blocks[4].items[0]?.checked === true && doc.blocks[4].items[1]?.checked === false, "task checkboxes parsed");
    assert(doc.blocks[5]?.kind === "list" && doc.blocks[5].ordered && doc.blocks[5].items.length === 2, "ordered list split cleanly");
    passed += 1;
  }

  // 2. GFM pipe tables with alignments, escaped pipes, and code-span pipes.
  {
    const doc = parseMarkdown([
      "| Column | Align Left | Center | Right |",
      "| --- | :--- | :---: | ---: |",
      "| `a | b` | alpha \\| beta | **mid** | 42 |",
    ].join("\n"));

    assert(doc.blocks.length === 1 && doc.blocks[0]?.kind === "table", "table block parsed");
    const table = doc.blocks[0];
    assert(
      table.alignments[0] === null &&
      table.alignments[1] === "left" &&
      table.alignments[2] === "center" &&
      table.alignments[3] === "right",
      "table alignments match GFM syntax",
    );
    assert(table.rows.length === 1 && table.rows[0]?.length === 4, "table row has 4 cells");
    assert(table.rows[0]?.[0]?.[0]?.kind === "code_span" && table.rows[0][0][0].text === "a | b", "pipe inside backticks preserved");
    assert(table.rows[0]?.[1]?.[0]?.kind === "text" && table.rows[0][1][0].text === "alpha | beta", "escaped pipe unescaped");
    assert(table.rows[0]?.[2]?.[0]?.kind === "strong", "inline bold inside table cell parsed");
    passed += 1;
  }

  // 3. Fenced code blocks & HTML artifact auto-expand cap (max 2 per message).
  {
    const doc = parseMarkdown([
      "```ts",
      "const x = 1;",
      "```",
      "",
      "```html-artifact",
      "<div>First</div>",
      "```",
      "",
      "```html preview",
      "<div>Second</div>",
      "```",
      "",
      "```html-artifact",
      "<div>Third</div>",
      "```",
    ].join("\n"));

    assert(doc.blocks.length === 4, "4 fenced code blocks parsed");
    const [b0, b1, b2, b3] = doc.blocks;
    assert(b0?.kind === "code" && b0.lang === "ts" && !b0.isHtmlArtifact && !b0.autoExpandHtml, "normal code block");
    assert(b1?.kind === "code" && b1.isHtmlArtifact && b1.autoExpandHtml, "first html-artifact auto-expands");
    assert(b2?.kind === "code" && b2.isHtmlArtifact && b2.autoExpandHtml, "second html preview auto-expands");
    assert(
      b3?.kind === "code" && b3.isHtmlArtifact && !b3.autoExpandHtml && MAX_AUTO_EXPANDED_HTML_EMBEDS === 2,
      "third html-artifact starts collapsed past MAX_AUTO_EXPANDED_HTML_EMBEDS",
    );
    passed += 1;
  }

  // 4. Standalone artifact blocks vs inline artifact links/refs.
  {
    const doc = parseMarkdown([
      "[Telemetry Report](acr://artifact/art-100)",
      "",
      "artifact:art-200",
      "",
      "See [Telemetry Report](acr://artifact/art-100) and artifact:art-200 inline.",
    ].join("\n"));

    assert(doc.blocks.length === 3, "3 blocks emitted");
    assert(
      doc.blocks[0]?.kind === "standalone_artifacts" &&
      doc.blocks[0].refs.length === 1 &&
      doc.blocks[0].refs[0]?.artifactId === "art-100" &&
      doc.blocks[0].refs[0].label === "Telemetry Report",
      "standalone artifact link promoted",
    );
    assert(
      doc.blocks[1]?.kind === "standalone_artifacts" &&
      doc.blocks[1].refs[0]?.artifactId === "art-200" &&
      doc.blocks[1].refs[0].label === "",
      "standalone artifact:id promoted",
    );
    const several = parseMarkdown("[One](acr://artifact/art-1)\n[Two](acr://artifact/art-2) artifact:art-3").blocks;
    assert(
      several.length === 1 && several[0]?.kind === "standalone_artifacts" && several[0].refs.map((ref) => ref.artifactId).join() === "art-1,art-2,art-3",
      "lines of only artifacts are kept together",
    );
    const between = parseMarkdown("Here is the report:\n[Report](acr://artifact/art-1)\nLet me know\nwhat you think.").blocks;
    assert(between.map((block) => block.kind).join() === "paragraph,standalone_artifacts,paragraph", "an artifact line inside a paragraph stands on its own");
    const after = between[2];
    assert(
      after?.kind === "paragraph" && after.children.map((node) => (node.kind === "text" ? node.text : "?")).join("") === "Let me know\nwhat you think.",
      "the text around it keeps its line breaks",
    );
    const many = parseMarkdown(Array.from({ length: 500 }, (_, index) => `line ${index}\n[A](acr://artifact/art-${index})`).join("\n"));
    assert(many.blocks.length === 800 && many.truncated, "split paragraphs count toward the block limit");
    const wrapped = parseMarkdown("**see\n[Report](acr://artifact/art-1)\nnow** and [Two](acr://artifact/art-2) here").blocks;
    assert(wrapped.length === 1 && wrapped[0]?.kind === "paragraph", "a line inside emphasis, or with other text, is not split off");
    assert(doc.blocks[2]?.kind === "paragraph", "mixed paragraph stays paragraph");
    assert(
      doc.blocks[2].children.some((n) => n.kind === "link" && n.target.kind === "artifact" && n.target.artifactId === "art-100"),
      "inline artifact link preserved",
    );
    assert(
      doc.blocks[2].children.some((n) => n.kind === "artifact_ref" && n.artifactId === "art-200"),
      "inline artifact_ref preserved",
    );
    passed += 1;
  }

  // 5. Inline links, security scheme filtering, images, mentions, and file candidates.
  {
    assert(classifyLinkTarget("acr://agent/seat-claude")?.kind === "agent", "acr://agent allowed");
    const fileTarget = classifyLinkTarget("acr://file/crates/acr-core/src/lib.rs?start=10&end=25");
    assert(
      fileTarget?.kind === "file" &&
      fileTarget.relPath === "crates/acr-core/src/lib.rs" &&
      fileTarget.startLine === 10 &&
      fileTarget.endLine === 25,
      "acr://file parsed with line range",
    );
    assert(classifyLinkTarget("acr://file/../secret.txt") === null, "acr://file traversal rejected");
    assert(classifyLinkTarget("https://example.com/docs")?.kind === "external", "https allowed");
    assert(classifyLinkTarget("http://example.com")?.kind === "external", "http allowed");
    assert(classifyLinkTarget("mailto:guild@example.com")?.kind === "external", "mailto allowed");
    assert(classifyLinkTarget("javascript:alert(1)") === null, "javascript rejected");
    assert(classifyLinkTarget("data:text/html,<script>alert(1)</script>") === null, "data rejected");
    const absoluteLink = classifyLinkTarget("file:///tmp/my%20output.txt#L2-L5");
    assert(absoluteLink?.kind === "file" && absoluteLink.relPath === "/tmp/my output.txt" &&
      absoluteLink.startLine === 2 && absoluteLink.endLine === 5, "local file URLs become internal file links");
    assert(classifyLinkTarget("file://host/share/output.txt") === null, "network file URLs are rejected");
    assert(classifyLinkTarget("file:///C:/scratch/out.txt:stream") === null, "alternate data streams are rejected");
    const windows = parseFileCandidate("C:\\my folder\\out.txt:6");
    assert(windows?.relPath === "C:/my folder/out.txt" && windows.startLine === 6, "Windows path with spaces and line number");
    const bare = parseMarkdownInline("See /tmp/out.txt and (C:\\scratch\\out.txt). Try /help.");
    assert(bare.filter((node) => node.kind === "link" && node.target.kind === "file").length === 2, "bare file paths link without matching slash commands");
    assert(classifyLinkTarget("vbscript:msgbox(1)") === null, "vbscript rejected");

    // Plain relative links name workspace files, marked as inferred until the workspace confirms them.
    const same = (href: string, expected: unknown, baseDir?: string): void => {
      const got = JSON.stringify(classifyLinkTarget(href, baseDir === undefined ? undefined : { baseDir }));
      assert(got === JSON.stringify(expected), `${href}: ${got}`);
    };
    same("reports/full-report.html", { kind: "file", relPath: "reports/full-report.html", inferred: true });
    same("./my%20notes.md?raw=1#intro", { kind: "file", relPath: "my notes.md", inferred: true });
    same("src/app.ts#L10-L20", { kind: "file", relPath: "src/app.ts", startLine: 10, endLine: 20, inferred: true });
    same("src/app.ts:42", { kind: "file", relPath: "src/app.ts", startLine: 42, inferred: true });
    same("src/app.ts:42-50", { kind: "file", relPath: "src/app.ts", startLine: 42, endLine: 50, inferred: true });
    same("../sibling.md", { kind: "file", relPath: "sibling.md", inferred: true }, "docs");
    for (const href of ["../secret.txt", "a/%2e%2e/%2e%2e/secret.txt", "#section", "?q=1", "//host/share.txt", "ftp://host/a.txt", "a%00b.txt"]) same(href, null);

    assert(classifyImageSource("acr://artifact/art-1")?.kind === "artifact", "artifact image allowed");
    assert(classifyImageSource("docs/preview.png")?.kind === "workspace", "workspace image allowed");
    const spaced = classifyImageSource("my%20shots/hud.png", { baseDir: "docs" });
    assert(spaced?.kind === "workspace" && spaced.relPath === "docs/my shots/hud.png", "escaped image path is decoded and resolved");
    assert(classifyImageSource("https://cdn.example.com/a.png")?.kind === "external", "external https image allowed");
    assert(classifyImageSource("data:image/png;base64,AAA") === null, "data image rejected");
    assert(classifyImageSource("javascript:alert(1)") === null, "javascript image rejected");
    assert(classifyImageSource("../escape.png") === null, "traversal image rejected");
    assert(classifyImageSource("mailto:a@b.com") === null, "mailto image rejected");

    const xssNodes = parseMarkdownInline("[Click](javascript:alert(1)) and ![Pic](data:text/html,hi)");
    assert(xssNodes.every((n) => n.kind === "text"), "unsafe links and images downgrade to plain text");

    const inline = parseMarkdownInline(
      "Ask @seat:seat-1 and @Claude (not user@example.com) about `src/app.ts:42` and foo_bar_baz ~~old~~.",
    );
    assert(inline.some((n) => n.kind === "agent_mention" && n.seatId === "seat-1"), "@seat:<id> parsed");
    assert(inline.some((n) => n.kind === "agent_mention" && !n.seatId && n.handle === "Claude"), "bare @Handle parsed");
    assert(!inline.some((n) => n.kind === "agent_mention" && n.handle.includes("example")), "email ignored");
    assert(
      inline.some((n) => n.kind === "code_span" && n.fileCandidate?.relPath === "src/app.ts" && n.fileCandidate.startLine === 42),
      "code_span fileCandidate parsed",
    );
    assert(!inline.some((n) => n.kind === "em"), "snake_case foo_bar_baz is not italicized");
    assert(inline.some((n) => n.kind === "del"), "strikethrough parsed");

    const fcRange = parseFileCandidate("crates/acr-core/src/lib.rs:10-25");
    assert(fcRange?.relPath === "crates/acr-core/src/lib.rs" && fcRange.startLine === 10 && fcRange.endLine === 25, "line range parsed");
    assert(parseFileCandidate("../outside.ts:1") === undefined, "traversal code_span rejected");
    passed += 1;
  }

  // 6. extractFileCandidates deduplication across nested blocks.
  {
    const doc = parseMarkdown([
      "Inspect `src/main.ts:10`, [config](acr://file/src/config.ts?start=1), and ![chart](docs/preview.png).",
      "",
      "> Re-check `src/main.ts:20` and `README.md`.",
      "",
      "| File | Note |",
      "| --- | --- |",
      "| `tests/smoke.test.ts:5-8` | smoke |",
    ].join("\n"));

    const candidates = extractFileCandidates(doc.blocks);
    assert(
      candidates.length === 5 &&
      candidates[0] === "src/main.ts" &&
      candidates[1] === "src/config.ts" &&
      candidates[2] === "docs/preview.png" &&
      candidates[3] === "README.md" &&
      candidates[4] === "tests/smoke.test.ts",
      `unexpected candidates: ${candidates.join(", ")}`,
    );
    passed += 1;
  }

  // 7. Truncation cap (MAX_MARKDOWN_CHARS) and O(n) adversarial stress guard.
  {
    const huge = "a".repeat(MAX_MARKDOWN_CHARS + 50);
    const truncatedDoc = parseMarkdown(huge);
    assert(truncatedDoc.truncated === true, "input over MAX_MARKDOWN_CHARS marks truncated");
    assert(truncatedDoc.remainderText?.length === 50, "remainderText preserves tail beyond cap");

    const t0 = performance.now();
    const evilBrackets = "[".repeat(20_000) + "a](https://example.com)";
    const evilStars = "*".repeat(20_000) + " **unclosed";
    const r1 = parseMarkdownInline(evilBrackets);
    const r2 = parseMarkdownInline(evilStars);
    const elapsed = performance.now() - t0;
    assert(r1.length > 0 && r2.length > 0, "adversarial inline inputs produce valid output");
    assert(elapsed < 500, `adversarial O(n) parse took too long: ${elapsed.toFixed(1)}ms`);
    passed += 1;
  }

  // 8. Codex review regressions: table col/cell caps, linear heading strip, README.md:42, spaced acr://file, emphasis + code spans, *** nesting.
  {
    // Wide table (> MAX_TABLE_COLUMNS) must not parse as a table.
    const wideHeader = "| " + Array.from({ length: MAX_TABLE_COLUMNS + 1 }, (_, idx) => `c${idx}`).join(" | ") + " |";
    const wideDelim = "| " + Array.from({ length: MAX_TABLE_COLUMNS + 1 }, () => "---").join(" | ") + " |";
    const wideDoc = parseMarkdown(`${wideHeader}\n${wideDelim}\n${wideHeader}`);
    assert(wideDoc.blocks.every((b) => b.kind !== "table"), "table exceeding MAX_TABLE_COLUMNS is rejected");

    // Tall table (> MAX_TABLE_CELLS) caps rows and sets truncated = true.
    const cols = 64;
    const h = "| " + Array.from({ length: cols }, (_, idx) => `h${idx}`).join(" | ") + " |";
    const d = "| " + Array.from({ length: cols }, () => "---").join(" | ") + " |";
    const r = "| " + Array.from({ length: cols }, () => "x").join(" | ") + " |";
    const tallDoc = parseMarkdown([h, d, ...Array.from({ length: 80 }, () => r)].join("\n"));
    assert(tallDoc.truncated === true, "table exceeding MAX_TABLE_CELLS marks truncated");
    assert(
      tallDoc.blocks.length === 1 &&
      tallDoc.blocks[0]?.kind === "table" &&
      (tallDoc.blocks[0].rows.length + 1) * cols <= MAX_TABLE_CELLS,
      "table cell count bounded by MAX_TABLE_CELLS",
    );

    // Linear heading trailing hash stripping (no quadratic regex).
    const hDoc = parseMarkdown("## Heading ##   \n### Keep#Hash\n#### " + " ".repeat(2000) + "###");
    assert(hDoc.blocks[0]?.kind === "heading" && hDoc.blocks[0].children[0]?.kind === "text" && hDoc.blocks[0].children[0].text === "Heading", "trailing spaced hashes stripped");
    assert(hDoc.blocks[1]?.kind === "heading" && hDoc.blocks[1].children[0]?.kind === "text" && hDoc.blocks[1].children[0].text === "Keep#Hash", "non-spaced hash preserved");
    assert(hDoc.blocks[2]?.kind === "heading", "long whitespace heading handled linearly");

    // Root-level file candidates with line numbers (`README.md:42`, `Makefile:10-20`).
    const readmeCandidate = parseFileCandidate("README.md:42");
    assert(readmeCandidate?.relPath === "README.md" && readmeCandidate.startLine === 42, "README.md:42 parsed");
    const makeCandidate = parseFileCandidate("Makefile:10-20");
    assert(makeCandidate?.relPath === "Makefile" && makeCandidate.startLine === 10 && makeCandidate.endLine === 20, "Makefile:10-20 parsed");
    assert(parseFileCandidate("https://example.com:8080") === undefined, "URL with port rejected");

    // Decoded internal spaces in `acr://file/` links (while rejecting control chars and bare code-span spaces).
    const spacedFile = classifyLinkTarget("acr://file/docs/my%20notes.md?start=5");
    assert(spacedFile?.kind === "file" && spacedFile.relPath === "docs/my notes.md" && spacedFile.startLine === 5, "decoded internal spaces in acr://file allowed");
    assert(classifyLinkTarget("acr://file/docs/%09tab.md") === null, "control char in acr://file rejected");
    assert(parseFileCandidate("docs/my notes.md:5") === undefined, "bare code_span still rejects spaces");

    // Code spans inside emphasis & nested `**bold and *italic***`.
    const codeInBold = parseMarkdownInline("**run `a**b` now**");
    assert(
      codeInBold.length === 1 &&
      codeInBold[0]?.kind === "strong" &&
      codeInBold[0].children.some((n) => n.kind === "code_span" && n.text === "a**b"),
      "code span inside strong does not close strong prematurely",
    );

    const nestedEm = parseMarkdownInline("**bold and *italic***");
    assert(
      nestedEm.length === 1 &&
      nestedEm[0]?.kind === "strong" &&
      nestedEm[0].children.length === 2 &&
      nestedEm[0].children[0]?.kind === "text" &&
      nestedEm[0].children[0].text === "bold and " &&
      nestedEm[0].children[1]?.kind === "em" &&
      nestedEm[0].children[1].children[0]?.kind === "text" &&
      nestedEm[0].children[1].children[0].text === "italic",
      "**bold and *italic*** nests strong and em cleanly",
    );
    passed += 1;
  }

  // Ordered lists preserve numbering across blank lines, nested sub-lists, indented blocks, and custom start values.
  {
    const looseAndNested = parseMarkdown([
      "1. First item",
      "   - Nested bullet A",
      "   - Nested bullet B",
      "",
      "2. Second item",
      "   ```ts",
      "   const ok = true;",
      "   ```",
      "",
      "   Follow-up paragraph inside item 2.",
      "",
      "3. Third item",
    ].join("\n"));

    assert(looseAndNested.blocks.length === 1 && looseAndNested.blocks[0]?.kind === "list", "loose/nested ordered list stays a single list block");
    const list = looseAndNested.blocks[0];
    assert(list.ordered && list.items.length === 3, "ordered list keeps all 3 items together");
    assert(
      list.items[0]?.blocks?.length === 1 &&
        list.items[0].blocks[0]?.kind === "list" &&
        !list.items[0].blocks[0].ordered &&
        list.items[0].blocks[0].items.length === 2,
      "nested unordered sub-list attaches to item 1",
    );
    assert(
      list.items[1]?.blocks?.length === 2 &&
        list.items[1].blocks[0]?.kind === "code" &&
        list.items[1].blocks[1]?.kind === "paragraph",
      "nested fenced code block and indented paragraph attach to item 2",
    );

    const resumedList = parseMarkdown([
      "1. First",
      "",
      "Interlude paragraph.",
      "",
      "4. Fourth",
      "5. Fifth",
    ].join("\n"));
    assert(resumedList.blocks.length === 3, "interrupting paragraph splits lists");
    assert(
      resumedList.blocks[2]?.kind === "list" &&
        resumedList.blocks[2].ordered &&
        resumedList.blocks[2].start === 4 &&
        resumedList.blocks[2].items.length === 2,
      "resumed ordered list preserves custom start number 4",
    );
    passed += 1;
  }

  // Relative asset path resolution scoped to a nested source document directory.
  {
    assert(workspaceDocumentDirectory("docs/guide.md") === "docs", "nested document directory extracted");
    assert(workspaceDocumentDirectory("docs/nested/guide.md") === "docs/nested", "deeply nested directory extracted");
    assert(workspaceDocumentDirectory("README.md") === "", "root-level document directory is empty string");
    assert(workspaceDocumentDirectory("C:/Temp/guide.md") === null, "Windows absolute path has no workspace directory");
    assert(workspaceDocumentDirectory("/etc/guide.md") === null, "POSIX absolute path has no workspace directory");
    assert(workspaceDocumentDirectory("../escape.md") === null, "traversal path has no workspace directory");

    const docsDir = workspaceDocumentDirectory("docs/guide.md")!;
    assert(
      resolveWorkspaceRelativePath("images/chart.png", docsDir) === "docs/images/chart.png",
      "child relative path resolves under source directory",
    );
    assert(
      resolveWorkspaceRelativePath("./sub/a.png", docsDir) === "docs/sub/a.png",
      "dot-prefixed relative path resolves under source directory",
    );
    assert(
      resolveWorkspaceRelativePath("../sibling.png", docsDir) === "sibling.png",
      "single parent traversal staying inside workspace resolves cleanly",
    );
    assert(
      resolveWorkspaceRelativePath("../../etc/passwd", docsDir) === null,
      "parent traversal escaping workspace root is rejected",
    );
    assert(
      resolveWorkspaceRelativePath("a/../../../etc/passwd", docsDir) === null,
      "nested parent traversal escaping workspace root is rejected",
    );
    assert(
      resolveWorkspaceRelativePath("../sibling.png", "") === null,
      "root-level document rejects parent traversal",
    );

    const doc = parseMarkdown(
      [
        "![Chart](images/chart.png)",
        "![Sub](./sub/a.png)",
        "![Sibling](../sibling.png)",
        "![Escape](../../etc/passwd)",
        "![Pinned](acr://artifact/art-1)",
        "![Root](acr://file/root/logo.png)",
      ].join("\n\n"),
      { baseDir: docsDir },
    );
    const imgOf = (idx: number) => {
      const block = doc.blocks[idx];
      return block?.kind === "paragraph" && block.children[0]?.kind === "image" ? block.children[0] : null;
    };
    const chart = imgOf(0);
    assert(chart?.source.kind === "workspace" && chart.source.relPath === "docs/images/chart.png", "nested image resolved");
    const sub = imgOf(1);
    assert(sub?.source.kind === "workspace" && sub.source.relPath === "docs/sub/a.png", "./sub image resolved");
    const sibling = imgOf(2);
    assert(sibling?.source.kind === "workspace" && sibling.source.relPath === "sibling.png", "../sibling image resolved inside workspace");
    assert(imgOf(3) === null, "escaping ../../etc/passwd image is rejected and downgraded to plain text");
    const pinned = imgOf(4);
    assert(pinned?.source.kind === "artifact" && pinned.source.artifactId === "art-1", "artifact image unaffected by baseDir");
    const rootFile = imgOf(5);
    assert(rootFile?.source.kind === "workspace" && rootFile.source.relPath === "root/logo.png", "acr://file stays workspace-root-relative");
    passed += 1;
  }

  // Leaf directives: Codex browser / computer use markers become structured nodes.
  {
    const doc = parseMarkdown([
      "检查完成。",
      '::browser-complete{title="检查浏览器接入状态"}',
      "Next paragraph line.",
    ].join("\n"));
    assert(doc.blocks.length === 3, `directive line stands as its own block (${doc.blocks.length})`);
    const [before, pill, after] = doc.blocks;
    assert(before?.kind === "paragraph" && before.children.length === 1 && before.children[0]?.kind === "text", "text before stays text");
    assert(pill?.kind === "paragraph" && pill.children.length === 1, "directive block holds one node");
    const node = pill.children[0];
    assert(node?.kind === "directive", "directive node parsed");
    assert(node.name === "browser-complete", "directive name kept");
    assert(node.attrs.title === "检查浏览器接入状态", "title attribute unquoted");
    assert(node.raw === '::browser-complete{title="检查浏览器接入状态"}', "raw source kept for fallback");
    assert(Object.getPrototypeOf(node.attrs) === null, "attributes have no prototype");
    assert(after?.kind === "paragraph" && after.children[0]?.kind === "text", "text after the directive is not merged in");

    // Escaped quotes and backslashes, single quotes, bare and flag attributes, trailing spaces.
    const escaped = parseMarkdownInline('::computer-use-complete{title="Open \\"Notes\\" app" path=\'C:\\\\x\' step=3 quiet}  ');
    const esc = escaped[0];
    assert(esc?.kind === "directive", "escaped directive parsed");
    assert(esc.attrs.title === 'Open "Notes" app', `escaped quotes unescape (${esc.attrs.title})`);
    assert(esc.attrs.path === "C:\\x", `escaped backslash unescapes (${esc.attrs.path})`);
    assert(esc.attrs.step === "3" && esc.attrs.quiet === "", "bare and flag attributes parsed");
    assert(escaped.length === 2 && escaped[1]?.kind === "text" && escaped[1].text === "  ", "trailing text kept");

    // A closing brace inside quotes does not end the directive.
    const brace = parseMarkdownInline('::browser-start{title="a}b"}');
    assert(brace.length === 1 && brace[0]?.kind === "directive" && brace[0].attrs.title === "a}b", "brace inside quotes");

    // Inline after a boundary, and not glued to a word.
    const inline = parseMarkdownInline('Done ::browser-complete{title="Tab"} now');
    assert(inline.some((n) => n.kind === "directive" && n.attrs.title === "Tab"), "inline directive after a space");
    const glued = parseMarkdownInline('word::browser-complete{title="x"}');
    assert(glued.every((n) => n.kind !== "directive"), "directive glued to a word stays text");

    // Malformed sources stay plain text, verbatim.
    for (const bad of [
      '::browser-complete{title="unterminated}',
      "::browser-complete{title=\"x\"",
      '::Browser-complete{title="x"}',
      '::browser-complete{title="x"junk}',
      '::browser-complete{title="a" title="b"}',
      '::browser-complete{=x}',
      "::browser-complete",
      ":: browser{}",
      '::browser-complete{title="line\nbreak"}',
      `::browser-complete{title="${"x".repeat(3000)}"}`,
      `::browser-complete{${Array.from({ length: 17 }, (_, i) => `a${i}=1`).join(" ")}}`,
    ]) {
      const nodes = parseMarkdownInline(bad);
      assert(nodes.every((n) => n.kind !== "directive"), `malformed stays text: ${bad.slice(0, 40)}`);
      const text = nodes.map((n) => (n.kind === "text" ? n.text : "")).join("");
      assert(text === bad, `malformed text is kept verbatim: ${bad.slice(0, 40)}`);
      assert(!isLeafDirectiveLine(bad), `malformed is not a directive line: ${bad.slice(0, 40)}`);
    }

    // Unknown names still parse (the renderer shows their raw text); prototype keys stay inert.
    const unknown = parseMarkdownInline('::note{__proto__="x" constructor="y"}');
    const un = unknown[0];
    assert(un?.kind === "directive" && un.name === "note", "unknown directive parsed structurally");
    assert(un.attrs.__proto__ === "x" && Object.getPrototypeOf(un.attrs) === null, "__proto__ is a plain key");
    assert(directiveDisplay("note") === null, "unknown directive has no pill");

    // Display classification.
    assert(JSON.stringify(directiveDisplay("browser-complete")) === '{"family":"browser","status":"done"}', "browser-complete");
    assert(JSON.stringify(directiveDisplay("browser")) === '{"family":"browser","status":"info"}', "browser");
    assert(JSON.stringify(directiveDisplay("chrome-error")) === '{"family":"browser","status":"failed"}', "chrome-error");
    assert(JSON.stringify(directiveDisplay("computer-use-completed")) === '{"family":"computer","status":"done"}', "computer-use-completed");
    assert(JSON.stringify(directiveDisplay("cua-failed")) === '{"family":"computer","status":"failed"}', "cua-failed");
    assert(directiveDisplay("browsers") === null && directiveDisplay("computerized") === null, "prefix must end at a dash");

    // Directives inside code stay code; a leaf line inside a list item is its text.
    const code = parseMarkdown(["```", '::browser-complete{title="x"}', "```"].join("\n"));
    assert(code.blocks[0]?.kind === "code" && code.blocks[0].code === '::browser-complete{title="x"}', "fenced directive stays code");
    const span = parseMarkdownInline('`::browser-complete{title="x"}`');
    assert(span.length === 1 && span[0]?.kind === "code_span", "code span directive stays code");
    passed += 1;
  }

  // Web addresses written out.
  {
    const links = (text: string, options?: Parameters<typeof parseMarkdownInline>[2]): string[] =>
      parseMarkdownInline(text, 0, options).flatMap((node) => (node.kind === "link" && node.target.kind === "external" ? [node.target.url] : []));
    const plain = (text: string): string =>
      parseMarkdownInline(text).map((node) => (node.kind === "text" ? node.text : node.kind === "link" && node.children[0]?.kind === "text" ? node.children[0].text : "")).join("");
    for (const [text, url] of [
      ["see https://example.com/a_b_c?x=1#y.", "https://example.com/a_b_c?x=1#y"],
      ["看https://example.com/docs，再说", "https://example.com/docs"],
      ["(HTTP://example.com/wiki/Foo_(bar))", "HTTP://example.com/wiki/Foo_(bar)"],
      ["<https://example.com/x>", "https://example.com/x"],
      ["<https://example.com/x", "https://example.com/x"],
      ["https://example.com/@name", "https://example.com/@name"],
    ] as const) {
      assert(JSON.stringify(links(text)) === JSON.stringify([url]), `address in: ${text}`);
    }
    assert(plain("see https://example.com/a, then") === "see https://example.com/a, then", "the text around an address is kept");
    assert(plain("<https://example.com/x") === "<https://example.com/x", "an open bracket stays text");
    for (const text of ["xhttps://example.com", "https://", "http://user:pw@example.com/", "`https://example.com`"]) {
      assert(links(text).length === 0, `no address in: ${text}`);
    }
    assert(plain("http://user:pw@example.com/ ok") === "http://user:pw@example.com/ ok", "a refused address stays as written");
    const strong = parseMarkdownInline("**https://example.com**");
    assert(strong[0]?.kind === "strong" && strong[0].children[0]?.kind === "link", "an address in bold");
    const labelled = parseMarkdownInline("[https://example.com](https://example.com)");
    assert(labelled[0]?.kind === "link" && labelled[0].children[0]?.kind === "text", "the text of a link holds no second link");
    const started = performance.now();
    parseMarkdownInline("http://".repeat(9_000));
    parseMarkdownInline(`https://${".a".repeat(30_000)}`);
    parseMarkdownInline(`https://${".".repeat(60_000)}a`);
    assert(performance.now() - started < 1_000, "addresses are read in one pass");
    passed += 1;
  }

  // What a person typed: files they mentioned, their own numbers and line breaks.
  {
    const files = ["src/app.ts", "my docs/plan.md"];
    const nodes = parseMarkdownInline('Look at @src/app.ts, @"my docs/plan.md" and @src/app.tsx', 0, { typed: { files } });
    const targets = nodes.flatMap((node) => (node.kind === "link" && node.target.kind === "file" ? [node.target.relPath] : []));
    assert(JSON.stringify(targets) === JSON.stringify(files), "mentioned files are links, a longer path is not one of them");
    assert(parseMarkdownInline("Look at @src/app.ts").every((node) => node.kind !== "link"), "without them the text stays text");

    const text = "1. yes\n3. no\n   because\nThen go on";
    const typed = parseMarkdown(text, { typed: {} }).blocks;
    const list = typed[0];
    assert(list?.kind === "list" && JSON.stringify(list.items.map((item) => item.number)) === "[1,3]", "typed numbers are kept");
    const last = list.items[1]?.children[0];
    assert(last?.kind === "text" && last.text === "no\nbecause", "an indented line stays in its item");
    assert(typed[1]?.kind === "paragraph", "a line below the list is not part of it");
    const written = parseMarkdown(text).blocks;
    assert(written.length === 1 && written[0]?.kind === "list" && written[0].items[1]?.number === undefined, "Markdown from an agent is read as before");
    passed += 1;
  }

  return { passed };
}
