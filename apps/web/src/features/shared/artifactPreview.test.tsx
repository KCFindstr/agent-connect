/**
 * Unit tests for HTML artifact classification, strict iframe sandboxing, 1-click fullscreen state,
 * demo HTML artifact loading, and the unified `ArtifactCard` / `ArtifactList` components.
 */
import type { SeatInstance, WhiteboardArtifact } from "@acr/shared-types";
import { renderToStaticMarkup } from "react-dom/server";

import { readDemoArtifact } from "../../services/demo/demoArtifactContent";
import { DEMO_ARTIFACTS } from "../../services/demo/seedWhiteboard";
import { buildTauriArtifactFrameUrl } from "../../services/tauriBridge";
import { resolveArtifactProvenance } from "./artifactProvenance";
import {
  ArtifactCard,
  ArtifactList,
  artifactViewReducer,
  initialArtifactViewState,
  shouldLoadArtifactContent,
  sortArtifactsNewestFirst,
} from "./ArtifactCard";
import { ArtifactBrowser } from "./ArtifactBrowser";
import {
  ArtifactView,
  HTML_ARTIFACT_CSP,
  HTML_ARTIFACT_SANDBOX,
  buildSandboxedHtmlSrcDoc,
  canOpenArtifactFullscreen,
  classifyArtifact,
  isArtifactEscapeMessage,
  isArtifactHeightMessage,
} from "./artifactPreview";
import { PreviewModeTabs } from "./PreviewModeTabs";

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) {
    throw new Error(`artifactPreview test failed: ${message}`);
  }
}

const enc = new TextEncoder();

function makeArtifact(overrides: Partial<WhiteboardArtifact> = {}): WhiteboardArtifact {
  return {
    artifactId: "art-html-1",
    projectId: "proj-1",
    title: "Telemetry Dashboard",
    sha256: "a".repeat(64),
    byteSize: 2048,
    mimeType: "text/html",
    provenance: {
      kind: "repository",
      branch: "main",
      commitSha: "1234567890abcdef1234567890abcdef12345678",
      relPath: "reports/dashboard.html",
    },
    sourceBranch: "main",
    sourceCommitSha: "1234567890abcdef1234567890abcdef12345678",
    sourceRelPath: "reports/dashboard.html",
    pinnedBySeatId: "seat-1",
    createdAt: "2026-12-06T12:00:00.000Z",
    ...overrides,
  };
}

function makeSeat(overrides: Partial<SeatInstance> = {}): SeatInstance {
  return {
    seatId: "seat-1",
    projectId: "proj-1",
    presetId: "preset-1",
    displayName: "Gemini",
    harness: "acp",
    modelSlug: "gemini-3.1-pro",
    canonicalModelFamily: "gemini",
    seatRole: "lead",
    roleMonogram: null,
    seatObjectId: "seat-obj-1",
    approvalMode: "auto_workspace",
    autonomyMode: "living",
    trustProfile: "user_trusted",
    lifecycleState: "active",
    userAsleep: false,
    userPaused: false,
    ...overrides,
  };
}

export async function runArtifactPreviewTests(): Promise<{ passed: number }> {
  let passed = 0;

  {
    const heightToken = "height_12345678";
    const message = { type: "acr:artifact-height", token: heightToken, height: 24 };
    assert(isArtifactHeightMessage(message, heightToken), "accepts a matching height report");
    assert(!isArtifactHeightMessage({ ...message }, "other_12345678"), "rejects a report for another frame");
    for (const height of [-1, Infinity, NaN, "24"]) {
      assert(!isArtifactHeightMessage({ ...message, height }, heightToken), "rejects malformed heights");
    }
    const html = buildSandboxedHtmlSrcDoc("<p>Test</p>", undefined, {
      heightToken,
      theme: { color: "oklch(0.8 0.1 30)", fontFamily: '"Nunito", system-ui', fontSize: "14px", fontWeight: "600", lineHeight: "20px" },
    });
    assert(html.includes('"><style>:where(html,body)') && html.includes('color:oklch(0.8 0.1 30);font-family:"Nunito", system-ui;font-size:14px;font-weight:600;line-height:20px;'), "validated theme follows the CSP");
    assert(html.includes(`<script data-height-token="${heightToken}">`), "inline preview gets the height reporter");
    const unsafe = buildSandboxedHtmlSrcDoc("<p>Test</p>", undefined, {
      heightToken,
      theme: { color: "red;}body{color:red", fontFamily: "</style><script>alert(1)</script>", fontSize: "12px;", fontWeight: "600;color:red", lineHeight: "1.5\\" },
    });
    assert(unsafe.includes("color:CanvasText;font-family:system-ui;font-size:13px;font-weight:400;line-height:1.45;") && !unsafe.includes("alert(1)"), "rejects CSS and HTML delimiters");
    passed += 1;
  }

  // 1. HTML, Markdown, code, media, and unavailable classification.
  {
    const sampleHtml = "<!doctype html><html><body><h1>Hello</h1></body></html>";
    const byMime = classifyArtifact("text/html; charset=utf-8", "reports/out", enc.encode(sampleHtml));
    assert(byMime.kind === "html" && byMime.html === sampleHtml, "text/html MIME classifies as html");

    const byXhtml = classifyArtifact("application/xhtml+xml", "reports/page.xml", enc.encode(sampleHtml));
    assert(byXhtml.kind === "html", "application/xhtml+xml classifies as html");

    const byHtmlExt = classifyArtifact("text/plain", "reports/SUMMARY.HTML", enc.encode(sampleHtml));
    assert(byHtmlExt.kind === "html", ".HTML extension classifies as html even with text/plain MIME");

    const byHtmExt = classifyArtifact("text/plain", "reports/legacy.htm", enc.encode("<p>ok</p>"));
    assert(byHtmExt.kind === "html", ".htm extension classifies as html");

    const plainTextWithTags = classifyArtifact("text/plain", "notes/snippet.txt", enc.encode("<div>not html file</div>"));
    assert(plainTextWithTags.kind === "text", ".txt file stays plain text even if it mentions HTML tags");

    const markdown = classifyArtifact("text/markdown", "docs/guide.md", enc.encode("# Title"));
    assert(markdown.kind === "markdown", "markdown classifies as markdown");

    const image = classifyArtifact("image/webp", "assets/crest.webp", new Uint8Array([1, 2, 3]));
    assert(image.kind === "media" && image.media === "image", "image MIME classifies as media image");

    const audio = classifyArtifact("audio/mpeg", "sounds/chime.mp3", new Uint8Array([1, 2, 3]));
    assert(audio.kind === "media" && audio.media === "audio", "audio MIME classifies as media audio");

    const nulBytes = classifyArtifact("text/html", "bad.html", new Uint8Array([60, 0, 62]));
    assert(nulBytes.kind === "unavailable", "NUL byte rejects preview cleanly");

    const invalidUtf8 = classifyArtifact("text/html", "bad.html", new Uint8Array([0xff, 0xfe]));
    assert(invalidUtf8.kind === "unavailable", "invalid UTF-8 rejects preview cleanly");
  }
  passed += 1;

  // 2. Strict HTML sandbox policy & CSP injection edge cases.
  {
    const tokens = HTML_ARTIFACT_SANDBOX.split(/\s+/).filter(Boolean);
    assert(tokens.length === 1 && tokens[0] === "allow-scripts", "sandbox must ONLY allow-scripts");
    assert(!HTML_ARTIFACT_SANDBOX.includes("allow-same-origin"), "sandbox must NEVER include allow-same-origin");
    assert(!HTML_ARTIFACT_SANDBOX.includes("allow-top-navigation"), "sandbox must NEVER include allow-top-navigation");
    assert(!HTML_ARTIFACT_SANDBOX.includes("allow-popups"), "sandbox must NEVER include allow-popups");
    assert(!HTML_ARTIFACT_SANDBOX.includes("allow-forms"), "sandbox must NEVER include allow-forms");
    assert(HTML_ARTIFACT_CSP.includes("connect-src 'none'"), "CSP must block outbound fetches");
    assert(HTML_ARTIFACT_CSP.includes("frame-src 'none'"), "CSP must block nested frames");
    assert(HTML_ARTIFACT_CSP.includes("form-action 'none'"), "CSP must block form actions");

    const fullDoc = "<!DOCTYPE html><html><head><title>A</title></head><body>Hi</body></html>";
    const injectedFull = buildSandboxedHtmlSrcDoc(fullDoc);
    assert(injectedFull.startsWith("<!DOCTYPE html>"), "doctype must remain first");
    assert(injectedFull.includes(`<head><meta http-equiv="Content-Security-Policy" content="${HTML_ARTIFACT_CSP}">`), "CSP meta inserted right after <head>");

    const noHeadDoc = "<!doctype html><html lang=\"en\"><body>Hi</body></html>";
    const injectedNoHead = buildSandboxedHtmlSrcDoc(noHeadDoc);
    assert(injectedNoHead.includes(`<html lang="en"><head><meta http-equiv="Content-Security-Policy"`), "inserts <head> with CSP when <html> lacks <head>");

    const commentSpoof = "<!-- <head> --><html><head><title>Real</title></head><body>ok</body></html>";
    const injectedSpoof = buildSandboxedHtmlSrcDoc(commentSpoof);
    assert(injectedSpoof.startsWith("<!-- <head> --><html><head><meta http-equiv=\"Content-Security-Policy\""), "ignores spoofed <head> inside leading comment");

    const fragment = "\uFEFF<h1>Fragment</h1>";
    const injectedFrag = buildSandboxedHtmlSrcDoc(fragment);
    assert(injectedFrag.startsWith("<!doctype html><html><head><meta charset=\"utf-8\"><meta http-equiv=\"Content-Security-Policy\""), "wraps bare fragment and strips BOM");
    assert(injectedFrag.includes("<body><h1>Fragment</h1></body></html>"), "preserves fragment body");

    // Non-ASCII whitespace (e.g. U+00A0) and short bogus comments (`<!-->`, `<!--->`) must fall back to the safe wrapper so browsers never open <body> before the CSP meta tag.
    const nbspLeading = "\u00A0<!doctype html><html><head><title>X</title></head><body>hi</body></html>";
    const injectedNbsp = buildSandboxedHtmlSrcDoc(nbspLeading);
    assert(
      injectedNbsp.startsWith(`<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${HTML_ARTIFACT_CSP}"></head><body>`),
      "leading non-ASCII whitespace falls back to safe document wrapper",
    );

    for (const bogus of [
      "<!--><html><head><title>X</title></head><body>hi</body></html>",
      "<!---><html><head><title>X</title></head><body>hi</body></html>",
      "<html\u00A0lang=\"en\"><head></head><body>hi</body></html>",
    ]) {
      const wrapped = buildSandboxedHtmlSrcDoc(bogus);
      assert(
        wrapped.startsWith(`<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${HTML_ARTIFACT_CSP}"></head><body>`),
        `bogus leading construct falls back to safe wrapper: ${bogus.slice(0, 16)}`,
      );
    }
  }
  passed += 1;

  // 3. Rendered iframe vs Source mode markup security checks.
  {
    const rawHtml = "<!doctype html><html><head></head><body><script>window.parent</script><p>Hi</p></body></html>";
    const renderedMarkup = renderToStaticMarkup(
      <ArtifactView content={{ kind: "html", html: rawHtml }} title="Demo HTML" large={false} htmlMode="rendered" />,
    );
    assert(renderedMarkup.includes("<iframe"), "rendered HTML mode outputs an iframe");
    assert(renderedMarkup.includes('sandbox="allow-scripts"'), "iframe enforces sandbox=allow-scripts");
    assert(!renderedMarkup.includes("allow-same-origin"), "iframe markup must never include allow-same-origin");
    assert(renderedMarkup.includes('referrerPolicy="no-referrer"') || renderedMarkup.includes('referrerpolicy="no-referrer"'), "iframe enforces referrerPolicy=no-referrer");
    assert(renderedMarkup.includes("Content-Security-Policy"), "iframe srcDoc includes injected CSP");

    const sourceMarkup = renderToStaticMarkup(
      <ArtifactView content={{ kind: "html", html: rawHtml }} title="Demo HTML" large={false} htmlMode="source" />,
    );
    assert(!sourceMarkup.includes("<iframe"), "source mode must not mount an iframe");
    assert(sourceMarkup.includes("&lt;script&gt;window.parent&lt;/script&gt;"), "source mode escapes raw HTML safely inside text");

    const tabs = renderToStaticMarkup(<PreviewModeTabs mode="source" onChange={() => undefined} />);
    assert(tabs.includes('role="tablist"') && (tabs.match(/role="tab"/g) ?? []).length === 2, "Preview / Source is a tab list");
    assert(tabs.includes('aria-label="Source" title="Source" aria-selected="true" tabindex="0"'), "the current view is the selected tab");
    assert(tabs.includes('aria-label="Preview" title="Preview" aria-selected="false" tabindex="-1"'), "the other view is one arrow key away");
  }
  passed += 1;

  // 4. 1-click fullscreen state transitions & audio exclusion.
  {
    let state = initialArtifactViewState();
    assert(!shouldLoadArtifactContent(state), "closed card does not eagerly load artifact bytes");

    // Direct 1-click fullscreen without opening inline preview first.
    state = artifactViewReducer(state, { type: "open_fullscreen" });
    assert(state.fullscreenOpen && !state.previewOpen, "1-click fullscreen opens modal without forcing inline preview");
    assert(shouldLoadArtifactContent(state), "opening fullscreen triggers artifact content loading");

    state = artifactViewReducer(state, { type: "set_html_mode", mode: "source" });
    assert(state.htmlMode === "source", "html mode switches cleanly to source");

    state = artifactViewReducer(state, { type: "close_fullscreen" });
    assert(!state.fullscreenOpen && !state.previewOpen, "closing fullscreen leaves inline preview collapsed");

    // Inline preview + fullscreen + close keeps inline preview open.
    state = artifactViewReducer(state, { type: "toggle_preview" });
    assert(state.previewOpen && shouldLoadArtifactContent(state), "toggle_preview opens inline preview");
    state = artifactViewReducer(state, { type: "open_fullscreen" });
    state = artifactViewReducer(state, { type: "close_fullscreen" });
    assert(state.previewOpen && !state.fullscreenOpen, "closing fullscreen preserves open inline preview");

    assert(canOpenArtifactFullscreen(makeArtifact({ mimeType: "text/html" })), "HTML allows 1-click fullscreen");
    assert(canOpenArtifactFullscreen(makeArtifact({ mimeType: "text/markdown", sourceRelPath: "a.md" })), "Markdown allows 1-click fullscreen");
    assert(canOpenArtifactFullscreen(makeArtifact({ mimeType: "image/webp", sourceRelPath: "a.webp" })), "Image allows 1-click fullscreen");
    assert(!canOpenArtifactFullscreen(makeArtifact({ mimeType: "audio/mpeg", sourceRelPath: "a.mp3" })), "Audio omits fullscreen button");
    assert(!canOpenArtifactFullscreen(makeArtifact(), { kind: "unavailable" }), "Unavailable content disables fullscreen");
  }
  passed += 1;

  // 5. Shared ArtifactCard / ArtifactList markup & provenance consistency.
  {
    const htmlArt = makeArtifact();
    const audioArt = makeArtifact({
      artifactId: "art-audio-1",
      title: "Chime",
      mimeType: "audio/mpeg",
      sourceRelPath: "audio/chime.mp3",
      provenance: { kind: "generated", producer: "synth", relPath: "audio/chime.mp3" },
      createdAt: "2026-12-06T12:10:00.000Z",
    });
    const seat = makeSeat();
    const cardHtml = renderToStaticMarkup(<ArtifactCard artifact={htmlArt} pinnedBy={seat} canPreview />);
    assert(cardHtml.includes("Telemetry Dashboard"), "card renders artifact title");
    assert(cardHtml.includes('title="text/html"'), "the file type is in the size's tooltip");
    assert(cardHtml.includes("Preview"), "card renders Preview button");
    assert((cardHtml.match(/<button/g) ?? []).length === 2 && cardHtml.includes('aria-label="More actions"'), "everything but Preview sits in one menu");
    assert(cardHtml.includes("From Gemini"), "card renders the seat it came from");

    const noPreviewCard = renderToStaticMarkup(<ArtifactCard artifact={htmlArt} pinnedBy={null} canPreview={false} />);
    assert((noPreviewCard.match(/<button/g) ?? []).length === 1, "without the preview capability only the menu is left");
    assert(noPreviewCard.includes("From Guild Master"), "without a nickname the user goes by the default title");

    const audioCard = renderToStaticMarkup(<ArtifactCard artifact={audioArt} pinnedBy={null} canPreview />);
    assert(audioCard.includes("Preview"), "audio card still offers inline Preview");
    assert(audioCard.includes("Generated by synth"), "generated provenance displays producer");

    const resolvedGen = resolveArtifactProvenance(audioArt);
    assert(resolvedGen.producer === "synth" && resolvedGen.branch === null && resolvedGen.relPath === "audio/chime.mp3", "resolves generated provenance");

    const sorted = sortArtifactsNewestFirst([htmlArt, audioArt]);
    assert(sorted[0]?.artifactId === "art-audio-1", "sortArtifactsNewestFirst puts newer artifact first");

    const updated = { ...htmlArt, version: 3, updatedAt: "2026-12-07T09:00:00.000Z" };
    assert(sortArtifactsNewestFirst([audioArt, updated])[0]?.artifactId === htmlArt.artifactId, "an updated artifact moves up");
    assert(renderToStaticMarkup(<ArtifactCard artifact={updated} pinnedBy={seat} canPreview />).includes("Version 3"), "an updated artifact shows its version");
    assert(!cardHtml.includes("Version 1"), "the only version is not mentioned");

    const allPinned = renderToStaticMarkup(<ArtifactBrowser artifacts={[htmlArt, audioArt]} />);
    assert(!allPinned.includes('role="radiogroup"') && allPinned.includes("Chime"), "no filter while everything is pinned");
    const mixed = renderToStaticMarkup(<ArtifactBrowser artifacts={[htmlArt, { ...audioArt, pinned: false }]} />);
    assert(mixed.includes('role="radiogroup"') && mixed.includes("Telemetry Dashboard") && !mixed.includes("Chime"), "the pinned ones show first");

    const emptyList = renderToStaticMarkup(<ArtifactList artifacts={[]} emptyMessage="Nothing pinned" />);
    assert(emptyList.includes("Nothing pinned"), "ArtifactList renders empty message");
  }
  passed += 1;

  // 6. Demo HTML artifact reads and classifies end-to-end.
  {
    const demoResult = await readDemoArtifact(DEMO_ARTIFACTS.telemetryReport.artifactId);
    assert(demoResult.mime === "text/html", "demo HTML artifact serves text/html MIME");
    const classified = classifyArtifact(demoResult.mime, DEMO_ARTIFACTS.telemetryReport.relPath, demoResult.bytes);
    assert(classified.kind === "html", "demo HTML artifact classifies as html");
    assert(classified.html.includes("Sprint Telemetry Report"), "demo HTML artifact includes expected report content");
    assert(!classified.html.includes("\u2014"), "demo HTML artifact contains zero em-dashes");
  }
  passed += 1;

  // 7. Fullscreen HTML Escape bridge & Tauri custom-protocol URL selection.
  {
    const rawDoc = "<!doctype html><html><head><title>A</title></head><body>Hi</body></html>";
    const withoutEsc = buildSandboxedHtmlSrcDoc(rawDoc);
    assert(!withoutEsc.includes("acr:artifact-escape"), "inline srcDoc omits Escape bridge when no token passed");

    const darkInline = buildSandboxedHtmlSrcDoc("<div>Dawnlight Check</div>", undefined, {
      heightToken: "height_abcdef12",
      theme: { color: "rgb(230, 244, 255)", colorScheme: "dark", fontFamily: "sans-serif", fontSize: "13px", fontWeight: "400", lineHeight: "19px" },
    });
    assert(
      darkInline.includes('<meta name="color-scheme" content="dark">') &&
        darkInline.includes("color-scheme:dark;background:transparent;color:rgb(230, 244, 255);"),
      "dark inline HTML srcDoc injects matching dark color-scheme so Chromium keeps the iframe transparent",
    );

    const withEsc = buildSandboxedHtmlSrcDoc(rawDoc, "tok_abcdef1234");
    assert(withEsc.includes("acr:artifact-escape") && withEsc.includes("tok_abcdef1234"), "fullscreen srcDoc injects scoped Escape bridge");
    assert(isArtifactEscapeMessage({ type: "acr:artifact-escape", token: "tok_abcdef1234" }, "tok_abcdef1234"), "accepts matching Escape message");
    assert(!isArtifactEscapeMessage({ type: "acr:artifact-escape", token: "wrong_token" }, "tok_abcdef1234"), "rejects mismatched Escape token");
    assert(!isArtifactEscapeMessage({ type: "other", token: "tok_abcdef1234" }, "tok_abcdef1234"), "rejects unrelated postMessage type");

    // Outside Tauri runtime, buildTauriArtifactFrameUrl returns null so srcDoc is used.
    assert(buildTauriArtifactFrameUrl("proj-1", "art-1", "tok_abcdef1234") === null, "returns null outside Tauri runtime");

    // Inside Tauri runtime, ArtifactView loads HTML via acr-artifact protocol src instead of srcDoc.
    const prevWindow = globalThis.window;
    try {
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        writable: true,
        value: {
          __TAURI_INTERNALS__: {
            invoke: async () => undefined,
            convertFileSrc: (filePath: string, protocol = "asset") =>
              `http://${protocol}.localhost/${encodeURIComponent(filePath)}`,
          },
        },
      });
      const frameUrl = buildTauriArtifactFrameUrl("proj-1", "art-1", "tok_abcdef1234");
      assert(
        frameUrl === "http://acr-artifact.localhost/proj-1%2Fart-1?escapeToken=tok_abcdef1234",
        `builds acr-artifact protocol URL with escapeToken (got ${String(frameUrl)})`,
      );
      const tauriMarkup = renderToStaticMarkup(
        <ArtifactView
          content={{ kind: "html", html: rawDoc }}
          title="Demo HTML"
          large
          htmlMode="rendered"
          artifact={{ projectId: "proj-1", artifactId: "art-1" }}
          onIframeEscape={() => undefined}
        />,
      );
      assert(
        tauriMarkup.includes('src="http://acr-artifact.localhost/proj-1%2Fart-1?escapeToken='),
        "Tauri ArtifactView uses acr-artifact protocol src to bypass inherited main-window script-src",
      );
      assert(!tauriMarkup.includes("srcDoc=") && !tauriMarkup.includes("srcdoc="), "Tauri ArtifactView omits srcDoc when protocol src is active");
      assert(tauriMarkup.includes('sandbox="allow-scripts"'), "Tauri protocol iframe still enforces strict sandbox=allow-scripts");
      const early = renderToStaticMarkup(<ArtifactView content={{ kind: "loading" }} title="Demo HTML" large artifact={makeArtifact()} />);
      assert(early.includes('src="http://acr-artifact.localhost/proj-1%2Fart-html-1"') && !early.includes("invisible"), "an HTML page shows in its frame before its source is read");
      const earlySource = renderToStaticMarkup(<ArtifactView content={{ kind: "loading" }} title="Demo HTML" large htmlMode="source" artifact={makeArtifact()} />);
      const earlyText = renderToStaticMarkup(<ArtifactView content={{ kind: "loading" }} title="Notes" large artifact={makeArtifact({ mimeType: "text/markdown", sourceRelPath: "a.md" })} />);
      assert(!earlySource.includes("<iframe") && !earlyText.includes("<iframe"), "source and other types wait for the content");
    } finally {
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        writable: true,
        value: prevWindow,
      });
    }
  }
  passed += 1;

  return { passed };
}
