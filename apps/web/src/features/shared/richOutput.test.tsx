/**
 * Rich chat output: AST-driven `MarkdownLite` blocks, highlighted code fences, viewport-gated inline
 * HTML embeds (two auto-expanded at most, no iframe before the viewport), privacy-safe external
 * images, live mention / artifact resolution, the line-numbered viewer's `data-line` rows, and the
 * small pure helpers behind them.
 */
import type { FileSource, WhiteboardSnapshot } from "@acr/shared-types";
import { renderToStaticMarkup } from "react-dom/server";

import type { DaemonClient } from "../../services";
import { DaemonClientError, buildMentionDirectory, mentionHandle, resolveMention } from "../../services";
import { createDemoSandboxClient } from "../../services/demoSandbox";
import { ArtifactView, ExternalAssetsBar } from "./artifactPreview";
import { CodeLinesView, countCodeLines } from "./HighlightedCode";
import { buildInlineHtmlPreviewRequest, extractHtmlTitle, inlineHtmlFilename } from "./InlineHtmlArtifact";
import { MarkdownLite } from "./MarkdownLite";
import { parseMarkdown } from "./markdownParser";
import { EMPTY_RESOLVED_REFS, collectMarkdownRefs, markdownRefsSignature, resolveMarkdownRefs } from "./markdownRefs";
import { base64ToBytes, contentKey, pathExtension } from "./richMedia";
import { wholeDocumentBytes } from "./documentPreview";
import { AgentChip } from "./RichChips";
import { fileIconKind } from "./FileCard";
import { FileEmbed, inlineMediaKind, loadWorkspaceFile } from "./FileEmbed";
import { findArtifact } from "./findArtifact";
import { isArtifactReadyMessage, withReadyToken } from "./useFrameRecovery";
import { isRefusal, stableLoadSession, visibleStableLoad } from "./useSessionStableLoad";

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
    assert(count(html, "Render preview: ") === 1, "third embed starts collapsed");
    assert(!html.includes("<iframe"), "iframes mount only once visible");
    assert(html.includes("Render preview: Demo Card"), "disclosure uses the document title");
    const withoutTabs = html.replace(/<div role="tablist".*?<\/div>/g, "");
    assert(!html.includes("lucide-chevron") && !html.includes("bg-white") && !withoutTabs.includes("ring-1"), "inline markup has no gutter or preview card");
    assert(count(html, 'role="toolbar"') === 2 && html.includes('class="pcr-quiet-host ') && count(html, 'class="pcr-quiet ') === 2, "expanded embed tools reveal on interaction");
    const toolbar = /role="toolbar".*?<\/div><\/div>/.exec(html)?.[0] ?? "";
    assert(count(toolbar, 'role="tab"') === 2 && count(toolbar, 'aria-haspopup="menu"') === 1 && count(toolbar, "<button") === 3, "an embed shows only the view tabs and one menu");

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
      const elsewhere = snapshot.projects.find((candidate) => candidate.id !== seat.projectId)?.id;
      assert(elsewhere !== undefined, "demo has a second project");
      assert(resolveMarkdownRefs(refs, snapshot, {}, elsewhere).mentions.size === 0, "an agent's text names agents of its own project");
      assert(resolveMarkdownRefs(refs, snapshot, {}, elsewhere, true).mentions.size === 1, "a sent message shows the mention the message box had marked");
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
      outsideAbsMd.includes("Chart") && !outsideAbsMd.includes("data-file-embed"),
      "disableWorkspaceRelativeImages degrades a relative embed to plain text instead of mounting FileEmbed",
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
    assert(normalWsMd.includes("data-file-embed"), "workspace-relative Markdown files still mount FileEmbed");
    passed += 1;
  }

  // 10. Embeds: any file type gets a card (never a dead note), and artifacts on their own lines use the same one.
  {
    const embeds = renderToStaticMarkup(
      <MarkdownLite text={"![Report](out/report.html)\n![Guide](docs/guide.md)\n![Clip](shots/clip.webm)"} richContext={{ projectId: "pod-core" }} />,
    );
    assert(count(embeds, 'data-file-embed="card"') === 3, "html, markdown and video embeds all start as a file card");
    assert(embeds.includes("lucide-globe") && embeds.includes("lucide-file-text") && embeds.includes("lucide-file-video"), "each card shows its file type");
    assert(!embeds.includes("<div") || !/<p[^>]*>(?:(?!<\/p>).)*<div/.test(embeds), "embeds stay valid inside a paragraph");

    const artifacts = renderToStaticMarkup(
      <MarkdownLite text={"[One](acr://artifact/art-1)\n[Two](acr://artifact/art-2)\n\n- [Three](acr://artifact/art-3)\n- [Four](acr://artifact/art-4)\n\nSee [Five](acr://artifact/art-5) for more."} />,
    );
    assert(count(artifacts, 'data-file-embed="card"') === 4, "artifact lines and artifact lists become cards");
    assert(!artifacts.includes("list-disc"), "a list of only artifacts has no bullets");
    assert(count(artifacts, "rc-chip") === 1 && artifacts.includes("Five"), "an artifact inside a sentence stays a chip");

    const linked = renderToStaticMarkup(<MarkdownLite text={"[![Shot](a.png)](https://example.com/x)"} richContext={{ projectId: "pod-core" }} />);
    assert(linked.includes("data-file-embed") && !linked.includes("<button"), "an embed inside a link adds no control of its own");

    const nestedRemote = renderToStaticMarkup(<MarkdownLite text={"[![View](https://example.com/a.png)](https://example.com/x)"} />);
    assert(nestedRemote.includes("View (example.com)") && !nestedRemote.includes("<button"), "remote media inside a link has no button of its own");

    const disguised = renderToStaticMarkup(<FileEmbed label={"cod\u202Egnp.exe"} source={{ kind: "workspace", relPath: "tools/setup.exe" }} projectId="pod-core" interactive />);
    assert(disguised.includes("[RLO]"), "a label cannot reorder its own text");

    const outside = renderToStaticMarkup(<FileEmbed label="Photo" source={{ kind: "workspace", relPath: "C:/Photos/private.png" }} projectId="pod-core" interactive />);
    assert(outside.includes('data-file-embed="card"') && outside.includes("C:/Photos/private.png") && !outside.includes("Loading"), "a file outside the workspace waits for a click");

    const carded = renderToStaticMarkup(<FileEmbed label="Report" source={{ kind: "workspace", relPath: "out/report.html" }} projectId="pod-core" interactive />);
    assert(count(carded, "<button") === 2 && count(carded, 'aria-haspopup="menu"') === 1, "a card opens on click and keeps the rest in one menu");
    assert(!/<button(?:(?!<\/button>).)*<button/.test(carded), "the menu button never sits inside the card's own button");

    const remote = renderToStaticMarkup(<FileEmbed label="Demo" source={{ kind: "external", url: "https://example.com/demo.mp4" }} interactive />);
    assert(!remote.includes("<video") && !remote.includes("External image") && remote.includes("Demo (example.com)"), "remote media is a chip, never fetched");
    passed += 1;
  }

  // How much of a file an embed reads, by name and by the type its first bytes give away.
  {
    const files: Readonly<Record<string, { mime: string; size: number }>> = {
      "out/chart": { mime: "image/png", size: 40_000 },
      "out/notes": { mime: "text/plain", size: 40_000 },
      "shots/hud.png": { mime: "image/png", size: 40_000 },
      "big.png": { mime: "image/png", size: 17 * 1024 * 1024 },
      "map.svg": { mime: "image/svg+xml", size: 1024 * 1024 },
      "out/huge-map": { mime: "image/svg+xml", size: 5 * 1024 * 1024 },
      "huge.svg": { mime: "image/svg+xml", size: 5 * 1024 * 1024 },
    };
    const reads: string[] = [];
    const client = {
      readWorkspaceFile: async (_projectId: string, relPath: string, options?: { maxBytes?: number }) => {
        const { mime, size } = files[relPath]!;
        const max = options?.maxBytes ?? 0;
        reads.push(`${relPath}:${max}`);
        const truncated = size > Math.min(max, 10 * 1024 * 1024);
        return { relPath, mimeType: mime, byteSize: size, truncated, binary: true, ...(truncated ? {} : { base64: "AAAA" }) };
      },
      readFileContent: async (source: FileSource) => {
        reads.push(`${source.kind === "file" ? source.path : ""}:all`);
        return { mime: "image/png", bytes: new Uint8Array(3) };
      },
    } as unknown as DaemonClient;
    const load = async (relPath: string): Promise<string | null> => {
      const loaded = await loadWorkspaceFile(client, { projectId: "pod-core", seatId: undefined, relPath });
      if (loaded.media) URL.revokeObjectURL(loaded.media.url);
      return loaded.media?.kind ?? null;
    };
    assert((await load("shots/hud.png")) === "image" && reads.join() === `shots/hud.png:${16 * 1024 * 1024}`, "a named image is read once");
    assert((await load("out/chart")) === "image" && reads.slice(1).join() === `out/chart:512,out/chart:${16 * 1024 * 1024}`, "an image without an extension is recognised, then read");
    assert((await load("out/notes")) === null && reads.slice(3).join() === "out/notes:512", "any other file only gives its type and size");
    assert((await load("big.png")) === null, "media over the limit stays a card");
    assert((await load("map.svg")) === "image" && reads.at(-1) === `map.svg:${wholeDocumentBytes("map.svg")}`, "an SVG is read to the same limit as its viewer");
    const loaded = await loadWorkspaceFile(client, { projectId: "pod-core", seatId: undefined, relPath: "big.png" }, 20 * 1024 * 1024);
    assert(loaded.media?.kind === "image" && reads.slice(-2).join() === `big.png:${20 * 1024 * 1024},big.png:all`, "a higher limit loads media that would stay a card, on its own when it is large");
    if (loaded.media) URL.revokeObjectURL(loaded.media.url);
    assert((await load("huge.svg")) === null, "an SVG its viewer cannot render whole stays a card");
    assert((await load("out/huge-map")) === null && reads.at(-1) === "out/huge-map:512", "with or without an extension");
    passed += 1;
  }

  // An artifact id resolves on the message's own project, never on another project's board.
  {
    const board = (projectId: string, artifactId: string): WhiteboardSnapshot =>
      ({ projectId, artifacts: [{ projectId, artifactId, title: `${projectId} report` }] }) as unknown as WhiteboardSnapshot;
    const boards = { "pod-a": board("pod-a", "art-a"), "pod-b": board("pod-b", "art-b") };
    assert(findArtifact(boards, "pod-a", "art-a")?.projectId === "pod-a", "own project");
    assert(findArtifact(boards, "pod-a", "art-b") === null, "another project's artifact stays out");
    assert(findArtifact(boards, "pod-missing", "art-b") === null, "a board that is not loaded shows nothing yet");
    assert(findArtifact(boards, undefined, "art-b")?.projectId === "pod-b", "without a project any loaded board counts");
    passed += 1;
  }

  // 11. Plain relative links stay text until the workspace confirms the file.
  {
    const html = renderToStaticMarkup(<MarkdownLite text={"Open [the **report**](out/report.html) now."} richContext={{ projectId: "pod-core" }} />);
    assert(!html.includes("rc-chip") && html.includes(">report</strong>"), "an unconfirmed relative link reads as its text");
    passed += 1;
  }

  // 12. File kinds: media by type or extension, and the icon every card and header shares.
  {
    assert(inlineMediaKind("image/svg+xml", "a.svg") === "image" && inlineMediaKind(null, "a.webm") === "video" && inlineMediaKind("audio/mpeg", "a") === "audio", "media shows in place");
    assert(inlineMediaKind("text/html", "a.html") === null && inlineMediaKind(null, "a.pdf") === null && inlineMediaKind(null, "a.zip") === null, "everything else is a card");
    const icons = ["a.html", "a.md", "a.rs", "a.txt", "a.pdf", "a.zip", "a.png"].map((name) => fileIconKind(null, name)).join();
    assert(icons === "html,markdown,code,text,pdf,other,image", `icon kinds (${icons})`);
    assert(fileIconKind("text/html", "blob") === "html" && fileIconKind("text/markdown", "blob") === "markdown", "MIME type decides without an extension");
    passed += 1;
  }

  // 13. Loaded content outlives a reconnect; a failure only counts for the connection it happened on.
  {
    const ready = { key: "3\0a", input: "x", session: "3:7", load: { state: "ready", value: 1 } } as const;
    assert(visibleStableLoad(ready, "3\0a", "x", "4:-").state === "ready", "kept while disconnected");
    assert(visibleStableLoad(ready, "3\0a", "x", "4:7").state === "ready", "kept after the reconnect");
    assert(visibleStableLoad(ready, "5\0a", "x", "5:8").state === "loading", "a restarted daemon loads again");
    assert(visibleStableLoad(ready, "3\0a", "y", "3:7").state === "loading", "a changed document loads again");
    const failed = { key: "3\0a", input: undefined, session: "3:7", load: { state: "failed", error: null } } as const;
    assert(visibleStableLoad(failed, "3\0a", undefined, "3:7").state === "failed", "failure shows");
    assert(visibleStableLoad(failed, "3\0a", undefined, "4:7").state === "loading", "a new connection tries again");
    assert(visibleStableLoad({ ...failed, kept: true }, "3\0a", undefined, "4:7").state === "failed", "a kept failure leaves its stand-in alone");
    assert(isRefusal(new DaemonClientError("INVALID_INPUT", "too large")) && !isRefusal(new TypeError("Failed to fetch")), "only a refused request is settled, a dropped one is not");
    assert(visibleStableLoad(null, "3\0a", undefined, "3:7").state === "loading", "nothing yet");
    const dropped = { ...failed, session: stableLoadSession(4, null), load: { state: "failed", error: new TypeError("Failed to fetch") } } as const;
    assert(visibleStableLoad(dropped, "3\0a", undefined, stableLoadSession(4, null)).state === "loading", "lost with the connection: still loading, the reconnect asks again");
    const refused = { ...dropped, load: { state: "failed", error: new DaemonClientError("NOT_FOUND", "gone") } } as const;
    assert(visibleStableLoad(refused, "3\0a", undefined, stableLoadSession(4, null)).state === "failed", "a refusal shows while disconnected too");
    assert(withReadyToken("/f/a", "tok_12345678") === "/f/a?readyToken=tok_12345678" && withReadyToken("/f/a?x=1", "tok_12345678") === "/f/a?x=1&readyToken=tok_12345678", "frame reports with its token");
    assert(isArtifactReadyMessage({ type: "acr:artifact-ready", token: "tok_12345678" }, "tok_12345678"), "own report");
    assert(!isArtifactReadyMessage({ type: "acr:artifact-ready", token: "other" }, "tok_12345678") && !isArtifactReadyMessage("acr:artifact-ready", "tok_12345678"), "anything else is not a report");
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

  // What a person sent keeps the marks of the message box and reads as typed.
  {
    const typed = { command: true, files: ["src/app.ts"] };
    const html = renderToStaticMarkup(<MarkdownLite text={"/my_skill look at @src/app.ts\n\n/plan is text\n1. a\n4. b\nafter"} typed={typed} richContext={{ projectId: "pod-core" }} />);
    assert(count(html, "rc-chip") === 2, "one chip for the command and one for the file");
    assert(html.includes("bg-gold/25") && html.includes("/my_skill</"), "the command is marked");
    assert(html.includes("@src/app.ts"), "the file keeps its spelling");
    assert(html.includes('<li value="4"') && html.includes(">after<"), "typed numbers and lines are kept");
    const text = renderToStaticMarkup(<MarkdownLite text="/my_skill look at @src/app.ts" typed={{}} />);
    assert(count(text, "rc-chip") === 0, "text that ran no command and named no file has no marks");
    passed += 1;
  }

  return { passed };
}
