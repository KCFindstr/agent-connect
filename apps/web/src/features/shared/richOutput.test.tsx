/**
 * Rich chat output: AST-driven `MarkdownLite` blocks, highlighted code fences, viewport-gated inline
 * HTML embeds (two auto-expanded at most, no iframe before the viewport), privacy-safe external
 * images, live mention / artifact resolution, the line-numbered viewer's `data-line` rows, and the
 * small pure helpers behind them.
 */
import { renderToStaticMarkup } from "react-dom/server";

import { buildMentionDirectory, mentionHandle, resolveMention } from "../../services";
import { createDemoSandboxClient } from "../../services/demoSandbox";
import { ArtifactView, ExternalAssetsBar } from "./artifactPreview";
import { CodeLinesView, countCodeLines } from "./HighlightedCode";
import { buildInlineHtmlPreviewRequest, extractHtmlTitle, inlineHtmlFilename } from "./InlineHtmlArtifact";
import { MarkdownLite } from "./MarkdownLite";
import { parseMarkdown } from "./markdownParser";
import { EMPTY_RESOLVED_REFS, collectMarkdownRefs, markdownRefsSignature, resolveMarkdownRefs } from "./markdownRefs";
import { base64ToBytes, contentKey, pathExtension } from "./richMedia";
import { AgentChip } from "./RichChips";

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(`richOutput test failed: ${message}`);
}

function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

export async function runRichOutputTests(): Promise<{ passed: number }> {
  let passed = 0;

  // 1. Block structure: headings, quotes, task lists, aligned tables, rules.
  {
    const html = renderToStaticMarkup(
      <MarkdownLite
        text={[
          "## Plan",
          "",
          "> quoted note",
          "",
          "- [x] shipped",
          "- [ ] pending",
          "",
          "| Name | Size |",
          "| :--- | ---: |",
          "| a | 42 |",
          "",
          "---",
          "",
          "done",
        ].join("\n")}
      />,
    );
    assert(html.includes("<h2"), "h2 heading element");
    assert(html.includes("<blockquote"), "blockquote element");
    assert(count(html, 'type="checkbox"') === 2 && count(html, 'checked=""') === 1, "task list checkboxes reflect state");
    assert(html.includes("<table") && html.includes('scope="col"'), "GFM table with header cells");
    assert(html.includes("text-align:end") && html.includes("text-align:start"), "table column alignment");
    assert(html.includes("<hr"), "thematic break");
    passed += 1;
  }

  // 2. Code fences: highlighted tokens, language, line count, and copy.
  {
    const html = renderToStaticMarkup(<MarkdownLite text={"```ts\nconst a = 1;\nexport function f() {}\n```"} />);
    assert(html.includes('class="hl-keyword"'), "keywords highlighted");
    assert(html.includes("rc-code") && html.includes("2 lines"), "theme-aware surface with line count");
    assert(html.includes("Copy"), "copy button");
    assert(html.includes("rc-viewer-card") && html.includes("rc-viewer-bar") && html.includes("rc-tool-btn"), "shares the viewer card, toolbar and pill button");
    assert(html.includes('class="rc-viewer-chip min-w-0 max-w-full truncate">TypeScript<'), "language chip uses the viewer label and truncates cleanly");
    assert(!html.includes("pcr-wood-grain"), "no console wood band over chat code");
    const unknown = renderToStaticMarkup(<MarkdownLite text={"```mermaid\ngraph TD\n```"} />);
    assert(unknown.includes(">mermaid<"), "unknown fence tags keep their own label");
    assert(!html.includes("<iframe"), "a plain code fence is never an embed");
    passed += 1;
  }

  // 3. Inline HTML embeds: at most two auto-expanded, no iframe before the viewport, and streaming unclosed fences stay CodeBlocks.
  {
    const fence = "```html-artifact\n<!doctype html><title>Demo Card</title><p>hi</p>\n```";
    const html = renderToStaticMarkup(<MarkdownLite text={[fence, fence, fence].join("\n\n")} />);
    assert(count(html, 'style="height:40px"') === 2, "first two embeds auto-expand with compact placeholders");
    assert(count(html, 'aria-expanded="false"') === 1, "third embed starts collapsed");
    assert(!html.includes("<iframe"), "iframes mount only once visible");
    assert(html.includes("Render preview: Demo Card"), "disclosure uses the document title");
    assert(!html.includes("lucide-chevron") && !html.includes("bg-white") && !html.includes("ring-1"), "inline markup has no gutter or preview card");
    assert(count(html, 'role="toolbar"') === 2 && html.includes("group-focus-within/html:opacity-100"), "expanded embed tools reveal on interaction");

    const streaming = renderToStaticMarkup(<MarkdownLite text={"```html-artifact\n<!doctype html><title>Streaming</title><p>half"} />);
    assert(!streaming.includes('aria-expanded="true"') && !streaming.includes("<iframe"), "unclosed streaming html-artifact stays a CodeBlock");
    assert(streaming.includes("rc-code") && streaming.includes("Streaming"), "streaming html-artifact renders highlighted source");
    passed += 1;
  }

  // 4. External images never auto-fetch; external links and unverified paths stay inert.
  {
    const html = renderToStaticMarkup(
      <MarkdownLite text={"![chart](https://example.com/c.png) see [docs](https://example.com/docs) and `src/main.ts`"} />,
    );
    assert(!html.includes("<img"), "remote image is a chip, not an <img>");
    assert(html.includes("External image") && html.includes("example.com"), "external image chip shows its host");
    assert(html.includes('href="https://example.com/docs"') && html.includes('rel="noopener noreferrer"'), "external link");
    assert(html.includes("<code") && !html.includes("decoration-dotted"), "unverified path stays plain code");
    passed += 1;
  }

  // 5. Live references resolve against project seats; chips are buttons only when they can open.
  //    (SSR reads zustand stores from their initial state, so the chips are asserted directly.)
  {
    const demo = createDemoSandboxClient();
    try {
      const snapshot = await demo.getCampusSnapshot();
      const seat = snapshot.seats.find((candidate) => candidate.lifecycleState !== "retired");
      assert(seat !== undefined, "demo has a live seat");
      const pod = snapshot.projects.find((candidate) => candidate.id === seat.projectId) ?? null;
      const handle = mentionHandle(seat, pod);
      const tail = handle.slice(handle.indexOf("·"));

      const refs = collectMarkdownRefs(parseMarkdown(`Ask @${handle} and @nobody_here about artifact:art-missing`).blocks);
      assert(refs.mentions.length === 2 && refs.artifactIds.length === 1, "refs collected once each");
      const resolved = resolveMarkdownRefs(refs, snapshot, {}, seat.projectId);
      const hit = [...resolved.mentions.values()][0];
      assert(resolved.mentions.size === 1 && hit?.seatId === seat.seatId, "canonical handle resolves to its seat");
      assert(hit.consumed === tail, "pod suffix is absorbed into the chip");
      assert(resolved.artifacts.size === 0, "unknown artifact stays unresolved");
      assert(
        markdownRefsSignature(resolved) === markdownRefsSignature(resolveMarkdownRefs(refs, snapshot, {}, seat.projectId)),
        "signature is stable for an unchanged resolution",
      );
      assert(resolveMarkdownRefs(collectMarkdownRefs(parseMarkdown("plain").blocks), snapshot, {}) === EMPTY_RESOLVED_REFS, "no refs, no work");

      const live = renderToStaticMarkup(
        <AgentChip label={seat.displayName} modelFamily={seat.canonicalModelFamily} interactive onOpen={() => undefined} title="open" />,
      );
      assert(live.includes("rc-chip") && live.includes("<button") && live.includes(seat.displayName), "workbench chip is a button");
      const inert = renderToStaticMarkup(<AgentChip label={seat.displayName} modelFamily={null} interactive={false} />);
      assert(inert.includes("rc-chip") && !inert.includes("<button"), "chip is a static label without a workbench");
      const unresolved = renderToStaticMarkup(<MarkdownLite text="Ask @nobody_here now" />);
      assert(unresolved.includes("@nobody_here") && !unresolved.includes("rc-chip"), "unknown mention stays plain text");

      // Stable seatId mentions resolve even when display names change.
      const dir = buildMentionDirectory(snapshot.seats, snapshot.projects);
      const bySeatId = resolveMention(seat.seatId, dir, seat.projectId);
      assert(bySeatId?.seat.seatId === seat.seatId, "resolveMention matches stable seatId directly");
    } finally {
      demo.dispose();
    }
    passed += 1;
  }

  // 6. Line-numbered viewer: one `data-line` row per line, focus range marked, horizontal scroll wrapper without paint-clipping chunks.
  {
    const html = renderToStaticMarkup(<CodeLinesView code={"let a = 1;\nlet b = 2;\nlet c = 3;\n"} lang="ts" focusStart={2} />);
    assert(html.includes('data-line="1"') && html.includes('data-line="3"') && !html.includes('data-line="4"'), "rows 1..3 only");
    assert(/data-line="2" data-focus="true"/.test(html) && !/data-line="1" data-focus/.test(html), "focus line marked");
    assert(html.includes("rc-lines-inner") && html.includes("min-w-full w-max") && !html.includes("rc-line-chunk"), "rows sit in min-w-full w-max inner sheet without content-visibility clipping");
    passed += 1;
  }

  // 7. Pinned HTML artifacts: strict sandbox; the external opt-in needs the desktop protocol.
  {
    const html = renderToStaticMarkup(
      <ArtifactView
        content={{ kind: "html", html: '<img src="https://cdn.example.com/a.png">' }}
        title="Card"
        large={false}
        artifact={{ projectId: "pod-core", artifactId: "art-1" }}
      />,
    );
    assert(html.includes('sandbox="allow-scripts"') && !html.includes("allow-same-origin"), "strict sandbox");
    assert(!html.includes("Load external HTTPS assets"), "srcDoc frames never offer the opt-in");
    const bar = renderToStaticMarkup(<ExternalAssetsBar busy={false} onAllow={() => undefined} />);
    assert(bar.includes("Load external HTTPS assets") && bar.includes('role="note"'), "opt-in bar");
    passed += 1;
  }

  // 8. Pure helpers.
  {
    assert(countCodeLines("") === 0 && countCodeLines("a\nb") === 2 && countCodeLines("a\nb\n") === 2, "countCodeLines");
    assert(extractHtmlTitle("<html><head><title> Hello &amp; World </title>") === "Hello & World", "title decoded and trimmed");
    assert(extractHtmlTitle("<p>none</p>") === null, "no title");
    assert(/^hello-world-[0-9a-f]{8}\.html$/.test(inlineHtmlFilename("Hello & World", "x")), "slugged filename");
    assert(inlineHtmlFilename(null, "x").startsWith("inline-preview-"), "fallback filename");
    assert(contentKey("abc") === contentKey("abc") && contentKey("abc") !== contentKey("abd"), "content key");
    const bytes = base64ToBytes("aGk=");
    assert(bytes !== null && bytes.length === 2 && bytes[0] === 104 && bytes[1] === 105, "base64 decode");
    assert(base64ToBytes("***") === null, "malformed base64");
    assert(pathExtension("src/a.test.TS") === "ts" && pathExtension("Dockerfile") === "", "path extension");
    passed += 1;
  }

  // 9. Standalone Markdown inline HTML embeds propagate `strictOffline` and `sourceRelPath` and never inherit project trust.
  {
    const strictReq = buildInlineHtmlPreviewRequest({
      projectId: "pod-core",
      seatId: "seat-a",
      html: '<script src="https://cdn.example.com/app.js"></script><img src="images/chart.png">',
      allowExternal: true,
      strictOffline: true,
      sourceRelPath: "docs/guide.md",
    });
    assert(
      strictReq.strictOffline === true &&
        strictReq.allowExternal === false &&
        strictReq.sourceRelPath === "docs/guide.md" &&
        strictReq.seatId === "seat-a",
      "buildInlineHtmlPreviewRequest forces allowExternal=false and forwards strictOffline & sourceRelPath",
    );

    const normalReq = buildInlineHtmlPreviewRequest({
      projectId: "pod-core",
      html: "<p>chat</p>",
      allowExternal: true,
    });
    assert(
      normalReq.strictOffline === undefined && normalReq.allowExternal === true && normalReq.sourceRelPath === undefined,
      "normal chat inline HTML request omits strictOffline and preserves opt-in",
    );

    const demo = createDemoSandboxClient();
    try {
      const snap = await demo.getCampusSnapshot();
      const trustedPod = snap.projects.find((p) => p.trusted) ?? snap.projects[0]!;
      const handle = await demo.registerInlineHtmlPreview(
        buildInlineHtmlPreviewRequest({
          projectId: trustedPod.id,
          html: '<script src="https://cdn.example.com/app.js"></script>',
          allowExternal: false,
          strictOffline: true,
          sourceRelPath: "docs/guide.md",
        }),
      );
      assert(handle.hasExternalUrls && !handle.externalAllowed, "strictOffline inline HTML preview stays offline even on a trusted project");
    } finally {
      demo.dispose();
    }

    // Outside-workspace absolute Markdown files (`disableWorkspaceRelativeImages: true`) do not
    // resolve relative image paths against the unrelated project workspace root.
    const outsideAbsMd = renderToStaticMarkup(
      <MarkdownLite
        text="![Chart](chart.png) and ![External](https://example.com/a.png)"
        richContext={{ projectId: "pod-core", disableWorkspaceRelativeImages: true, strictOffline: true }}
      />,
    );
    assert(
      outsideAbsMd.includes("Chart") && !outsideAbsMd.includes('role="status"'),
      "disableWorkspaceRelativeImages degrades relative image to plain text instead of mounting InlineWorkspaceImage",
    );
    assert(
      outsideAbsMd.includes("External image") && outsideAbsMd.includes("example.com"),
      "external image chips still render safely when disableWorkspaceRelativeImages is set",
    );

    const normalWsMd = renderToStaticMarkup(
      <MarkdownLite
        text="![Chart](chart.png)"
        richContext={{ projectId: "pod-core", baseDir: "docs" }}
      />,
    );
    assert(normalWsMd.includes('role="status"'), "workspace-relative Markdown files still mount InlineWorkspaceImage");
    passed += 1;
  }

  // Codex browser / computer use markers render as a status pill; unknown ones stay text.
  {
    const html = renderToStaticMarkup(
      <MarkdownLite text={'检查完成\n::browser-complete{title="检查浏览器接入状态 <img src=x onerror=alert(1)>"}\n::note{title="kept"}'} />,
    );
    assert(!html.includes("::browser-complete"), "known directive source is not shown raw");
    assert(html.includes("rc-chip") && html.includes("text-mint-deep"), "finished browser step renders a mint pill");
    assert(html.includes("检查浏览器接入状态"), "pill shows the title");
    assert(!html.includes("<img"), "title markup is escaped, never injected");
    assert(html.includes("&lt;img src=x onerror=alert(1)&gt;"), "title markup shows as text");
    assert(html.includes('::note{title=&quot;kept&quot;}'), "unknown directive falls back to its source text");
    passed += 1;
  }

  return { passed };
}
