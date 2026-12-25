import { DEMO_REVIEW_FILES, demoReviewPatch } from "../../services/demo/reviewFixtures";
import { diffOldPath, diffTargetOf, resolveDiffOldPath } from "../workbench/diffViewerSource";
import { findTextMatches, groupFindMatches, markFindRanges } from "./codeFind";
import { diffRanges } from "./DiffBlock";
import { displayColumns } from "./textColumns";
import { buildSplitRows, diffChangeBlocks, parseUnifiedDiffLines } from "./diffHunkModel";
import {
  INLINE_DIFF_MAX_CHARS,
  buildDiffDisplay,
  buildFullFileContext,
  colourFullFile,
  computeDiffGaps,
  diffFindRows,
  diffHeaderPath,
  diffLanguage,
  expandGapAll,
  expandGapDown,
  expandGapUp,
  fullFileLineTokens,
  gapHiddenCount,
  highlightDiffLines,
  inlineChangesForLines,
  inlineDiff,
  overlayInlineRanges,
} from "./diffInlineModel";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`diffInlineModel.test.ts assertion failed: ${msg}`);
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

function spans(text: string, ranges: ReadonlyArray<{ start: number; end: number }>): string[] {
  return ranges.map((r) => text.slice(r.start, r.end));
}

export function runDiffInlineModelTests(): { passed: number } {
  let passed = 0;

  // 1. Word / char emphasis on 1:1 pairs, whitespace-only edits, equal and unrelated lines.
  {
    const word = inlineDiff("return count + 1;", "return total + 1;");
    assert(same(spans("return count + 1;", word.old), ["count"]) && same(spans("return total + 1;", word.new), ["total"]), "word swap");
    const chars = inlineDiff("const id = foo123;", "const id = foo124;");
    assert(same(spans("const id = foo123;", chars.old), ["3"]) && same(spans("const id = foo124;", chars.new), ["4"]), "single-token edit refines to chars");
    const digit = inlineDiff("n = 1;", "n = 10;");
    assert(digit.old.length === 0 && same(spans("n = 10;", digit.new), ["0"]), "appended digit is the only emphasis");
    const grow = inlineDiff("let count;", "let counter;");
    assert(grow.old.length === 0 && same(spans("let counter;", grow.new), ["er"]), "suffix growth emphasises only the suffix");
    const indent = inlineDiff("  a();", "    a();");
    assert(same(spans("  a();", indent.old), ["  "]) && same(spans("    a();", indent.new), ["    "]), "indent-only change marks whitespace");
    assert(same(inlineDiff("same", "same"), { old: [], new: [] }), "equal lines have no emphasis");
    assert(same(inlineDiff("alpha beta gamma", "zzz yyy xxx"), { old: [], new: [] }), "unrelated lines have no emphasis");
    const long = "x".repeat(INLINE_DIFF_MAX_CHARS + 1);
    assert(inlineDiff(long, `${long}y`).new.length === 0, "over-long lines skip emphasis");
    // Pathological 20x950-char single-token replacements must complete quickly and fall back safely.
    const bigLines: string[] = ["@@ -1,20 +1,20 @@"];
    for (let i = 0; i < 20; i += 1) bigLines.push(`-${"a".repeat(950)}`);
    for (let i = 0; i < 20; i += 1) bigLines.push(`+${"b".repeat(950)}`);
    const t0 = performance.now();
    const bigInline = inlineChangesForLines(parseUnifiedDiffLines(bigLines.join("\n")));
    const elapsedMs = performance.now() - t0;
    assert(elapsedMs < 100 && bigInline.size === 0, `pathological single-token diff took ${elapsedMs.toFixed(1)}ms, size=${bigInline.size}`);
    passed += 1;
  }

  // 2. Pairing inside hunks: add-only, del-only, N:M (i-th with i-th), no-newline markers, and a del after adds.
  {
    const lines = parseUnifiedDiffLines([
      "@@ -1,6 +1,6 @@",
      " keep",
      "-only removed line",
      " keep2",
      "+only added line",
      "-let a = 1;",
      "-let b = 2;",
      "-let c = 3;",
      "+let a = 5;",
      "+let b = 6;",
      "\\ No newline at end of file",
    ].join("\n"));
    const blocks = diffChangeBlocks(lines);
    assert(same(blocks.map((b) => [b.start, b.dels.length, b.adds.length]), [[2, 1, 0], [4, 0, 1], [5, 3, 2]]), "change runs");
    const inline = inlineChangesForLines(lines);
    assert(!inline.has(2) && !inline.has(4), "unpaired add-only / del-only lines get no word emphasis");
    assert(same(spans("let a = 1;", inline.get(5) ?? []), ["1"]) && same(spans("let a = 5;", inline.get(8) ?? []), ["5"]), "first pair");
    assert(same(spans("let b = 6;", inline.get(9) ?? []), ["6"]) && inline.has(6) && !inline.has(7), "second pair; the extra deletion stays unpaired");
    const swapped = diffChangeBlocks(parseUnifiedDiffLines("@@ -1,2 +1,2 @@\n+a\n-b\n+c\n-d"));
    assert(swapped.length === 3 && swapped[1]?.dels.length === 1 && swapped[1].adds.length === 1, "a deletion after additions starts a new run");
    passed += 1;
  }

  // 3. Split rows: context on both sides, placeholders, full-width bars, change numbering for navigation.
  {
    const lines = parseUnifiedDiffLines([
      "@@ -1,4 +1,4 @@ fn main",
      " ctx",
      "-old1",
      "-old2",
      "+new1",
      " ctx2",
      "+added",
      "@@ -20,1 +20,0 @@",
      "-gone",
    ].join("\n"));
    const shape = buildSplitRows(lines).map((row) =>
      row.kind === "full"
        ? `full:${row.line.index}`
        : row.kind === "notice"
          ? `notice:${row.old?.index ?? "_"}|${row.new?.index ?? "_"}`
          : `${row.old?.index ?? "_"}|${row.new?.index ?? "_"}${row.change === null ? "" : `#${row.change}`}`,
    );
    assert(same(shape, ["full:0", "1|1", "2|4#0", "3|_", "5|5", "_|6#1", "full:7", "8|_#2"]), `split shape ${shape.join(",")}`);
    const starts = diffChangeBlocks(lines).map((b) => b.start);
    assert(same(starts, [2, 6, 8]), "unified change anchors match the split numbering");
    // Per-side no-newline markers distinguish adding vs removing a trailing newline in Split view.
    const addedNl = buildSplitRows(parseUnifiedDiffLines("@@ -1 +1 @@\n-a\n\\ No newline at end of file\n+b"));
    assert(addedNl.length === 3 && addedNl[1]?.kind === "pair" && addedNl[1].old?.index === 1 && addedNl[1].new?.index === 3, "no-newline marker keeps a pair together");
    assert(addedNl[2]?.kind === "notice" && addedNl[2].old?.index === 2 && addedNl[2].new === null, "old-side no-newline marker stays on old side");
    const removedNl = buildSplitRows(parseUnifiedDiffLines("@@ -1 +1 @@\n-a\n+b\n\\ No newline at end of file"));
    assert(removedNl[2]?.kind === "notice" && removedNl[2].old === null && removedNl[2].new?.index === 3, "new-side no-newline marker stays on new side");
    // Tab-stop, CJK, and emoji column width estimation.
    assert(displayColumns("\tab") === 6 && displayColumns("a\tb") === 5, "tabs advance to 4-column stops");
    assert(displayColumns("中文a") === 5, "CJK glyphs count as 2 columns");
    assert(displayColumns("😀a") === 3, "wide emoji count as 2 columns");
    passed += 1;
  }

  // 4. Per-side, per-file highlighting and emphasis overlay.
  {
    const lines = parseUnifiedDiffLines([
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1,2 +1,2 @@",
      " /* start",
      "-old */ const x = 1;",
      "+new */ const x = 2;",
      "diff --git a/run.py b/run.py",
      "--- /dev/null",
      "+++ b/run.py",
      "@@ -0,0 +1 @@",
      "+def go(): pass",
    ].join("\n"));
    assert(diffLanguage(lines) === "typescript" && diffLanguage(lines, "x.rs") === "rust", "language from headers, path wins");
    assert(diffHeaderPath("+++ b/dir/file name.go\t2024-01-01") === "dir/file name.go" && diffHeaderPath("--- /dev/null") === null, "header paths");
    const tokens = highlightDiffLines(lines);
    const del = tokens.get(5) ?? [];
    assert(del[0]?.kind === "comment" && del[0].text === "old */", "old side continues the block comment");
    assert(del.some((t) => t.kind === "keyword" && t.text === "const"), "code after the comment is highlighted");
    assert((tokens.get(11) ?? []).some((t) => t.kind === "keyword" && t.text === "def"), "second file uses Python");
    assert(!tokens.has(0) && highlightDiffLines(parseUnifiedDiffLines("@@ -1 +1 @@\n-a\n+b")).size === 0, "headers and unknown languages get no tokens");
    const overlay = overlayInlineRanges([{ kind: "keyword", text: "const" }, { kind: "plain", text: " x = 12;" }], [{ start: 3, end: 5 }, { start: 10, end: 12 }]);
    assert(
      same(overlay.map((t) => `${t.kind}:${t.text}:${t.changed ? 1 : 0}`), ["keyword:con:0", "keyword:st:1", "plain: x = :0", "plain:12:1", "plain:;:0"]),
      "overlay splits tokens at range edges",
    );
    passed += 1;
  }


  // 5. Unchanged regions: gaps before, between and after hunks, validated against both files' sizes.
  const numbered = (count: number, edit: (n: number) => string | string[] = (n) => `const v${n} = ${n};`): string =>
    `${Array.from({ length: count }, (_, i) => edit(i + 1)).flat().join("\n")}\n`;
  const twoHunkOld = numbered(60);
  const twoHunkNew = numbered(60, (n) => (n === 5 ? "const v5 = 500;" : n === 50 ? ["const v50 = 5000;", "const extra = 1;"] : `const v${n} = ${n};`));
  const twoHunkPatch = [
    "diff --git a/src/v.ts b/src/v.ts",
    "--- a/src/v.ts",
    "+++ b/src/v.ts",
    "@@ -2,7 +2,7 @@",
    ...[2, 3, 4].map((n) => ` const v${n} = ${n};`),
    "-const v5 = 5;",
    "+const v5 = 500;",
    ...[6, 7, 8].map((n) => ` const v${n} = ${n};`),
    "@@ -47,7 +47,8 @@ function tail()",
    ...[47, 48, 49].map((n) => ` const v${n} = ${n};`),
    "-const v50 = 50;",
    "+const v50 = 5000;",
    "+const extra = 1;",
    ...[51, 52, 53].map((n) => ` const v${n} = ${n};`),
  ].join("\n");
  const twoHunkLines = parseUnifiedDiffLines(twoHunkPatch);
  {
    const gaps = computeDiffGaps(twoHunkLines, 60, 61);
    assert(
      same(gaps?.map((g) => [g.id, g.edge, g.oldStart, g.newStart, g.count]), [["g0", "start", 1, 1, 1], ["g1", "middle", 9, 9, 38], ["g2", "end", 54, 55, 7]]),
      `gaps ${JSON.stringify(gaps)}`,
    );
    assert(computeDiffGaps(twoHunkLines, 59, 61) === null, "line totals that disagree with the patch disable expansion");
    assert(computeDiffGaps(parseUnifiedDiffLines(`${twoHunkPatch}\ndiff --git a/b b/b\n+++ b/b\n@@ -1 +1 @@\n-a\n+b`), 60, 61) === null, "multi-file patches never expand");
    const created = computeDiffGaps(parseUnifiedDiffLines("--- /dev/null\n+++ b/n.ts\n@@ -0,0 +1,2 @@\n+a\n+b"), 0, 2);
    assert(same(created?.map((g) => g.count), [0, 0]), "a new file has nothing hidden around its only hunk");
    passed += 1;
  }

  // 6. Expansion: up / down / all clamp to the gap, and the display swaps hunk headers for bars and revealed rows.
  {
    const context = buildFullFileContext(twoHunkLines, twoHunkOld, twoHunkNew);
    assert(context !== null, "contents that match the patch give a context");
    const middle = context.gaps[1]!;
    const up = expandGapUp({}, middle);
    assert(same(up.g1, { top: 0, bottom: 20 }) && gapHiddenCount(middle, up.g1, false) === 18, "expand up reveals 20 lines above the next hunk");
    const both = expandGapDown(up, middle);
    assert(same(both.g1, { top: 20, bottom: 18 }) && gapHiddenCount(middle, both.g1, false) === 0, "expand down clamps so the two ends never overlap");
    assert(same(expandGapAll({}, middle).g1, { top: 38, bottom: 0 }) && gapHiddenCount(middle, undefined, true) === 0, "expand all and full file hide nothing");

    const display = buildDiffDisplay(twoHunkLines, context, up, false);
    const bars = [...display.gaps.values()].map((view) => `${view.gap.id}:${view.hidden}:${view.section}`);
    assert(same(bars, ["g0:1:", "g1:18:function tail()", "g2:7:"]), `bars ${bars.join(",")}`);
    assert(display.lines.every((line) => line.kind !== "header") && display.lines.filter((line) => line.kind === "hunk").every((line) => display.gaps.has(line.index)), "preamble dropped and every hunk header became a bar");
    const revealed = display.lines.filter((line) => line.index >= context.base);
    assert(revealed.length === 20 && revealed[0]?.oldLine === 27 && revealed[0].newLine === 27 && revealed[0].text === " const v27 = 27;", "revealed rows carry both line numbers and the new text");
    assert(revealed.every((line) => line.index === context.base + (line.newLine ?? 0)), "revealed rows have stable, unique indexes");
    assert(diffChangeBlocks(display.lines).length === 2, "revealed context never merges change runs");

    const full = buildDiffDisplay(twoHunkLines, context, {}, true);
    assert(full.gaps.size === 0 && full.lines.filter((line) => line.newLine !== null).length === 61 && full.lines.length === 63, "full file shows every new line plus the deletions, with no bars");
    passed += 1;
  }

  // 7. Whole-file highlighting: a block comment opened before the hunk still colours the hunk's context.
  {
    const oldText = "/* a long\ncomment 2\ncomment 3\ncomment 4\ncomment 5\nend */\nconst x = 1;\n";
    const newText = oldText.replace("const x = 1;", "const x = 2;");
    const lines = parseUnifiedDiffLines("@@ -4,4 +4,4 @@\n comment 4\n comment 5\n end */\n-const x = 1;\n+const x = 2;");
    const plain = buildFullFileContext(lines, oldText, newText);
    assert(plain !== null && fullFileLineTokens(plain, lines[1]!) === null, "context builds, without colours");
    const context = colourFullFile(plain, oldText, newText, "typescript");
    const inside = lines[1]!;
    assert(fullFileLineTokens(context, inside)?.[0]?.kind === "comment", "whole-file tokens know line 4 sits inside a comment");
    assert((highlightDiffLines(lines, "a.ts").get(1) ?? [])[0]?.kind !== "comment", "hunk-only highlighting cannot know that");
    assert((fullFileLineTokens(context, lines[4]!) ?? []).some((t) => t.kind === "keyword" && t.text === "const"), "old-side deletion uses the old file's tokens");
    const stale = buildFullFileContext(lines, oldText, newText.replace("comment 4", "comment four"));
    assert(stale === null, "contents that disagree with hunk lines disable full-file expansion");
    const mutatedContext = { ...context, newTokens: context.newTokens?.map((row, idx) => (idx === 3 ? [{ kind: "comment" as const, text: "comment four" }] : row)) ?? null };
    assert(fullFileLineTokens(mutatedContext, inside) === null, "a line whose tokens disagree with patch text falls back to hunk tokens");
    passed += 1;
  }

  // 8. Find: case folding, several hits per row, the active hit, token splitting, and which rows are searched.
  {
    const rows = [{ row: 0, text: "Foo foo FOO" }, { row: 3, text: "bar" }];
    const loose = findTextMatches(rows, "foo", false);
    assert(same(loose.map((m) => [m.row, m.start, m.end]), [[0, 0, 3], [0, 4, 7], [0, 8, 11]]), "case-insensitive hits");
    assert(same(findTextMatches(rows, "foo", true).map((m) => m.start), [4]) && findTextMatches(rows, "", false).length === 0, "case-sensitive hit; empty query finds nothing");
    const grouped = groupFindMatches(loose, 1).get(0) ?? [];
    assert(same(grouped.map((r) => r.active), [false, true, false]), "only the active hit is flagged");
    const marked = markFindRanges([{ kind: "keyword", text: "Foo " }, { kind: "plain", text: "foo FOO" }], grouped);
    assert(same(marked.map((t) => `${t.kind}:${t.text}:${t.find ?? 0}`), ["keyword:Foo:1", "keyword: :0", "plain:foo:2", "plain: :0", "plain:FOO:1"]), "marks split tokens and keep colours");
    const context = buildFullFileContext(twoHunkLines, twoHunkOld, twoHunkNew)!;
    const display = buildDiffDisplay(twoHunkLines, context, {}, false);
    const searched = diffFindRows(display.lines);
    assert(searched.length === display.lines.length - display.gaps.size && searched.every((r) => r.row >= 0), "bars are never searched");
    assert(findTextMatches(searched, "5000", false).length === 1, "finds inside added lines");
    passed += 1;
  }

  // 9. Demo fixture: two hunks far apart (35+ unchanged lines between), real contents, and a whitespace-only edit.
  {
    const entry = DEMO_REVIEW_FILES.find((file) => file.path === "src/config.ts")!;
    const patch = demoReviewPatch(entry);
    const lines = parseUnifiedDiffLines(patch.diff);
    const context = buildFullFileContext(lines, entry.oldText, entry.newText);
    assert(context !== null && lines.filter((l) => l.kind === "hunk").length >= 2, "demo config diff has 2+ hunks that match its contents");
    assert(context.gaps.some((gap) => gap.edge === "middle" && gap.count >= 35), "demo hunks are separated by 35+ unchanged lines");
    assert(demoReviewPatch(entry, true).deletions < patch.deletions, "ignoring whitespace drops the indent-only edit");
    passed += 1;
  }

  // 10. Truncated hunk, whitespace-aware agreement, display-ordered review slots across expanded context, and pure renames.
  {
    // Truncated hunk: header declares 7 old / 7 new lines, but patch stops early -> gaps disabled.
    const truncatedLines = parseUnifiedDiffLines(
      ["@@ -2,7 +2,7 @@", " const v2 = 2;", " const v3 = 3;", "-const v5 = 5;"].join("\n"),
    );
    assert(computeDiffGaps(truncatedLines, 60, 61) === null, "truncated hunk with fewer lines than declared disables expansion");

    // Whitespace-ignored patch agrees with contents only when ignoreWhitespace=true, and still rejects non-whitespace edits.
    const wsOld = "const a = 1;\n  const b = 2;\nconst c = 3;\n";
    const wsNew = "const a = 1;\n    const b = 2;\nconst c = 30;\n";
    const wsLines = parseUnifiedDiffLines("@@ -1,3 +1,3 @@\n const a = 1;\n   const b = 2;\n-const c = 3;\n+const c = 30;");
    assert(buildFullFileContext(wsLines, wsOld, wsNew, false) === null, "exact mode rejects whitespace-differing context");
    assert(buildFullFileContext(wsLines, wsOld, wsNew, true) !== null, "ignoreWhitespace mode accepts whitespace-only context differences");
    assert(buildFullFileContext(wsLines, wsOld, wsNew.replace("const b = 2;", "const b = 9;"), true) === null, "ignoreWhitespace mode still rejects real content mismatch");

    // Review slots stay monotonically ordered when crossing from expanded context into the following hunk.
    const context = buildFullFileContext(twoHunkLines, twoHunkOld, twoHunkNew)!;
    const expanded = buildDiffDisplay(twoHunkLines, context, expandGapUp({}, context.gaps[1]!), false);
    const ranges = diffRanges(expanded.lines);
    const startPos = expanded.lines.findIndex((row) => row.newLine === 45); // expanded context before hunk 2
    const endPos = expanded.lines.findIndex((row) => row.newLine === 50); // added line inside hunk 2
    assert(startPos >= 0 && endPos > startPos, "expanded context row appears before hunk 2 row in display order");
    assert(expanded.lines[startPos]!.index > expanded.lines[endPos]!.index, "raw line.index is inverted while display position is ordered");
    const startSlot = startPos * 2 + 2;
    const endSlot = endPos * 2 + 2;
    assert(startSlot < endSlot, "display-ordered review slots increase monotonically from expanded context into hunk");
    const commentRange = ranges.toCommentRange({ startLine: startSlot, endLine: endSlot });
    assert(same(commentRange, { startLine: 45, endLine: 50, diffSides: { start: "new", end: "new" } }), `commentRange ${JSON.stringify(commentRange)}`);
    const roundtrip = ranges.toViewerRange(commentRange);
    assert(same(roundtrip, { startLine: startSlot, endLine: endSlot, diffSides: { start: "new", end: "new" } }), `roundtrip ${JSON.stringify(roundtrip)}`);

    // Pure rename without --- line and git C-quoted non-ASCII paths, plus structured tab.oldPath preservation.
    const pureRename = [
      "diff --git a/old/name.ts b/new/name.ts",
      "similarity index 100%",
      "rename from old/name.ts",
      "rename to new/name.ts",
    ].join("\n");
    assert(diffOldPath(pureRename, "new/name.ts") === "old/name.ts", "pure rename extracts rename from path");
    const quotedRename = [
      'diff --git "a/dir/caf\\303\\251.ts" "b/dir/coffee.ts"',
      'rename from "dir/caf\\303\\251.ts"',
      'rename to dir/coffee.ts',
    ].join("\n");
    assert(diffOldPath(quotedRename, "dir/coffee.ts") === "dir/café.ts", "git C-quoted UTF-8 rename path decodes cleanly");
    const tabTarget = diffTargetOf({
      id: "diff:1",
      kind: "diff",
      title: "coffee.ts",
      projectId: "p1",
      relPath: "dir/coffee.ts",
      oldPath: "dir/café.ts",
      diffSource: { kind: "worktree", scope: "staged" },
    });
    assert(tabTarget?.oldPath === "dir/café.ts", "diffTargetOf preserves structured oldPath");
    const leadingSpaceRename = [
      "diff --git a/ old.ts b/new.ts",
      "rename from  old.ts",
      "rename to new.ts",
    ].join("\n");
    assert(diffOldPath(leadingSpaceRename, "new.ts") === " old.ts", "leading space in unquoted rename path is preserved");
    assert(
      resolveDiffOldPath(tabTarget, null) === "dir/café.ts",
      "resolveDiffOldPath uses persisted target.oldPath hint before diff loads",
    );
    assert(
      resolveDiffOldPath(tabTarget, { diff: "--- a/dir/coffee.ts\n+++ b/dir/coffee.ts\n@@ -1 +1 @@\n-a\n+b\n" }) === null,
      "non-rename loaded patch overrides stale persisted target.oldPath",
    );
    const multiSectionRename = [
      "diff --git a/a/child b/a/child",
      "--- /dev/null",
      "+++ b/a/child",
      "@@ -0,0 +1 @@",
      "+new",
      "diff --git a/a b/z",
      "similarity index 100%",
      "rename from a",
      "rename to z",
    ].join("\n");
    assert(diffOldPath(multiSectionRename, "z") === "a", "multi-section patch matches the section targeting relPath");
    const bomRename = [
      'diff --git "a/\\357\\273\\277old.ts" b/new.ts',
      'rename from "\\357\\273\\277old.ts"',
      "rename to new.ts",
    ].join("\n");
    assert(diffOldPath(bomRename, "new.ts") === "\uFEFFold.ts", "leading UTF-8 BOM in quoted rename path is preserved");
    const addAndDeletePatch = [
      "diff --git a/a/child b/a/child",
      "--- a/a/child",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-gone",
      "diff --git a/a b/a",
      "--- /dev/null",
      "+++ b/a",
      "@@ -0,0 +1 @@",
      "+added",
    ].join("\n");
    assert(diffOldPath(addAndDeletePatch, "a") === null, "explicit addition of relPath with sibling deletion returns null");
    const emojiRename = [
      'diff --git "a/dir/🚀\\303\\251.ts" b/dir/new.ts',
      'rename from "dir/🚀\\303\\251.ts"',
      "rename to dir/new.ts",
    ].join("\n");
    assert(diffOldPath(emojiRename, "dir/new.ts") === "dir/🚀é.ts", "supplementary Unicode emoji inside C-quoted path decodes cleanly");
    passed += 1;
  }

  return { passed };
}
