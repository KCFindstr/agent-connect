import { renderToStaticMarkup } from "react-dom/server";

import { DEMO_REVIEW_FILES, demoReviewPatch } from "../../services/demo/reviewFixtures";
import type { CodeFind } from "./CodeFindBar";
import { CodeFindBar } from "./CodeFindBar";
import { DiffBlock, diffKeyCommand } from "./DiffBlock";
import { rulerRuns } from "./DiffOverviewRuler";
import { CodeLinesView, HighlightTokens } from "./HighlightedCode";
import { languageForPath } from "./highlightCode";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`viewerChrome: ${message}`);
}

const key = (k: string, mods: Partial<Record<"ctrlKey" | "metaKey" | "shiftKey" | "altKey", boolean>> = {}) => ({
  key: k,
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  altKey: false,
  ...mods,
});

export function runViewerChromeTests(): { passed: number } {
  let passed = 0;

  // 1. Extensionless and dot files resolve a language by name (so the file viewer highlights them).
  {
    const cases: Array<[string, string]> = [
      ["Dockerfile", "dockerfile"],
      ["build/Makefile", "makefile"],
      ["Cargo.lock", "toml"],
      [".editorconfig", "ini"],
      ["home/.bashrc", "shell"],
      [".gitconfig", "ini"],
      ["src/app.tsx", "tsx"],
      ["LICENSE", "plain"],
    ];
    for (const [path, language] of cases) assert(languageForPath(path) === language, `${path} -> ${languageForPath(path)}`);
    passed += 1;
  }

  // 2. Code viewer toolbar: language badge, line count, wrap / find / copy; highlighting by resolved language.
  {
    const html = renderToStaticMarkup(<CodeLinesView code={"all:\n\tcc -o app main.c\n"} lang={languageForPath("Makefile")} toolbar ariaLabel="Makefile" />);
    assert(html.includes("rc-code-toolbar") && html.includes("Makefile") && html.includes("2 lines"), "toolbar shows language and line count");
    assert(html.includes('title="Wrap long lines"') && html.includes('title="Find (Ctrl+F)"') && html.includes('title="Copy file"'), "wrap, find and copy controls");
    assert(html.includes('class="hl-'), "Makefile source is highlighted");
    const bare = renderToStaticMarkup(<CodeLinesView code={"a\n"} lang="txt" />);
    assert(!bare.includes("rc-code-toolbar"), "toolbar stays opt-in");
    const marked = renderToStaticMarkup(<HighlightTokens tokens={[{ kind: "plain", text: "a" }, { kind: "keyword", text: "if", find: 2 }, { kind: "plain", text: "b", find: 1 }]} revealControls={false} />);
    assert(marked.includes('class="hl-keyword rc-find rc-find-active"') && marked.includes('class="rc-find"'), "find marks keep syntax colour");
    passed += 1;
  }

  // 3. Find bar: counter, match-case state, disabled stepping with no hits.
  {
    const base: CodeFind = {
      open: true,
      query: "foo",
      caseSensitive: true,
      active: 1,
      matches: [{ row: 0, start: 0, end: 3 }, { row: 2, start: 1, end: 4 }, { row: 5, start: 0, end: 3 }],
      ranges: new Map(),
      focusNonce: 0,
      show: () => undefined,
      close: () => undefined,
      setQuery: () => undefined,
      toggleCase: () => undefined,
      step: () => undefined,
    };
    const html = renderToStaticMarkup(<CodeFindBar find={base} />);
    assert(html.includes("2 / 3") && html.includes('aria-pressed="true"') && html.includes('role="search"'), "counter and match-case toggle");
    const none = renderToStaticMarkup(<CodeFindBar find={{ ...base, matches: [], active: -1 }} />);
    assert(none.includes("No results") && none.includes("disabled"), "no hits: message and disabled stepping");
    assert(renderToStaticMarkup(<CodeFindBar find={{ ...base, open: false }} />) === "", "closed bar renders nothing");
    passed += 1;
  }

  // 4. Full diff viewer: expandable bars, Split captions with git labels, overview ruler and shortcuts.
  {
    const entry = DEMO_REVIEW_FILES.find((file) => file.path === "src/config.ts")!;
    const { diff } = demoReviewPatch(entry);
    const contents = { oldText: entry.oldText, newText: entry.newText, oldLabel: "HEAD", newLabel: "Index" };
    const split = renderToStaticMarkup(<DiffBlock unifiedDiff={diff} path={entry.path} fullViewer contents={contents} defaultLayout="split" />);
    assert(split.includes("rc-diff-gap") && split.includes("unchanged lines") && split.includes('aria-label="Expand 20 lines up"'), "unchanged regions become expandable bars");
    assert(split.includes("rc-diff-sidehead") && split.includes(">HEAD<") && split.includes(">Index<"), "Split shows Original / Modified with git labels");
    assert(split.includes("rc-diff-ruler-mark") && split.includes('data-lane="add"') && split.includes('data-lane="del"'), "overview ruler marks both lanes");
    assert(split.includes('title="Full file"') && split.includes('title="Find (Ctrl+F)"'), "full-file and find controls");
    const inline = renderToStaticMarkup(<DiffBlock unifiedDiff={diff} path={entry.path} />);
    assert(!inline.includes("rc-diff-ruler") && !inline.includes("rc-diff-gap") && !inline.includes('title="Find (Ctrl+F)"'), "inline previews stay light");
    const ws = renderToStaticMarkup(<DiffBlock unifiedDiff={diff} ignoreWhitespace onIgnoreWhitespaceChange={() => undefined} />);
    assert(ws.includes('title="Ignore whitespace (-w)"') && ws.includes('aria-pressed="true"'), "whitespace toggle reflects its state");
    assert(diffKeyCommand(key("F7")) === "next" && diffKeyCommand(key("F7", { shiftKey: true })) === "prev", "F7 / Shift+F7");
    assert(diffKeyCommand(key("F5", { altKey: true })) === "next" && diffKeyCommand(key("F5", { altKey: true, shiftKey: true })) === "prev", "Alt+F5 / Shift+Alt+F5");
    assert(diffKeyCommand(key("f", { ctrlKey: true })) === "find" && diffKeyCommand(key("f", { metaKey: true })) === "find" && diffKeyCommand(key("F5")) === null, "Ctrl/Cmd+F finds; bare F5 is left alone");
    const runs = rulerRuns([{ del: true, add: false, change: 0 }, { del: true, add: true, change: 0 }, { del: false, add: false, change: null }, { del: false, add: true, change: 1 }]);
    assert(JSON.stringify(runs.map((r) => [r.lane, r.first, r.last, r.change])) === JSON.stringify([["del", 0, 1, 0], ["add", 1, 1, 0], ["add", 3, 3, 1]]), "ruler runs group rows per lane and change");
    passed += 1;
  }

  return { passed };
}
