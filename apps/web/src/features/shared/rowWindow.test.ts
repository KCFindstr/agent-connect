/** Drawing only the rows near the viewport: heights, ranges, runs with space between, and per-line colours. */
import { codeDocument, documentLine, documentLineTokens, packTokens, unpackTokens } from "./codeDocument";
import { joinRulerMarks } from "./DiffOverviewRuler";
import { highlightAs, highlightCode, splitHighlightLines } from "./highlightCode";
import { ROW_BLOCK, RowHeights, blocksInView, rowParts } from "./rowWindow";

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(`rowWindow: ${message}`);
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

export function runRowWindowTests(): { passed: number } {
  let passed = 0;

  // 1. Heights: estimates first, then measured blocks; the first measurement corrects the estimate.
  {
    const heights = new RowHeights(100, 10, new Map([[40, 5]]));
    assert(heights.blocks === 4 && heights.rowsIn(3) === 100 - 3 * ROW_BLOCK, "the last block is short");
    assert(heights.total() === 1005 && heights.top(2) === 645, "a taller row counts in its block");
    assert(heights.rowTop(0) === 0 && heights.rowTop(ROW_BLOCK) === 320, "row positions");
    assert(!heights.measure(0, 320), "a height as estimated changes nothing");
    assert(heights.measure(0, 640) && heights.height(2) === 640 && heights.height(1) === 645, "rows not drawn yet follow the first measurement");
    heights.settle();
    assert(heights.measure(1, 100) && heights.height(2) === 640, "later measurements only count for their block");
    assert(same(heights.blockAt(-50), { block: 0, top: 0 }) && same(heights.blockAt(700), { block: 1, top: 640 }), "block at a position");
    assert(heights.blockAt(1e9).block === 3, "past the end is the last block");
    const empty = new RowHeights(0, 10);
    assert(empty.total() === 0 && empty.rowTop(3) === 0 && rowParts(empty, { first: 0, last: -1 }, []).length === 1, "an empty list");
    passed += 1;
  }

  // 2. Runs: neighbours join, a pinned block stands alone, and space makes up the rest exactly.
  {
    const heights = new RowHeights(1000, 10);
    const range = blocksInView(heights, 3200, 4200, 320);
    assert(same(range, { first: 9, last: 14 }), `range ${JSON.stringify(range)}`);
    const parts = rowParts(heights, range, [2, 9, 15]);
    const runs = parts.flatMap((part) => (part.kind === "rows" ? [[part.from / ROW_BLOCK, part.to / ROW_BLOCK]] : []));
    assert(same(runs, [[2, 3], [9, 16]]), `runs ${JSON.stringify(runs)}`);
    const drawn = parts.reduce((sum, part) => sum + (part.kind === "rows" ? (part.to - part.from) * 10 : part.height), 0);
    assert(drawn === heights.total() && parts.at(-1)?.kind === "space" && parts[0]?.kind === "space", "rows and space add up, with a space at both ends");
    passed += 1;
  }

  // 3. A document's lines and colours match the whole-text highlighter, line by line.
  {
    const code = "/* one\ntwo */\n\nconst wide = \"\u4e2d\u6587\";\n\tif (wide) return;\n";
    const doc = codeDocument(code);
    const packed = packTokens(highlightAs(code, "typescript"));
    const expected = splitHighlightLines(highlightCode(code, "ts")).slice(0, -1);
    assert(doc.starts.length === 5 && expected.length === 5, "a final newline ends the last line");
    expected.forEach((tokens, line) => {
      assert(same(documentLineTokens(doc, packed, line), tokens), `line ${line + 1} colours`);
      const text = tokens.map((token) => token.text).join("");
      assert(documentLine(doc, line) === text, `line ${line + 1} text`);
      assert(same(documentLineTokens(doc, null, line), text === "" ? [] : [{ kind: "plain", text }]), `line ${line + 1} without colours`);
    });
    assert(same(unpackTokens(code, packed), highlightAs(code, "typescript")), "packing keeps every token");
    assert(doc.columns === 25, `widest line: a tab is eight columns, CJK two (${doc.columns})`);
    assert(codeDocument("").starts.length === 1 && codeDocument("\n").starts.length === 1 && codeDocument("a\n\n").starts.length === 2, "empty lines");
    passed += 1;
  }

  // 4. Overview ruler: marks that would touch share one, per lane, and keep the changes they stand for.
  {
    const mark = (lane: "add" | "del", top: number, change: number) => ({ lane, top, height: 0.004, change, lastChange: change, first: change, last: change });
    const joined = joinRulerMarks([mark("add", 0.1, 0), mark("del", 0.1, 0), mark("add", 0.105, 1), mark("add", 0.5, 2)], 1000);
    assert(same(joined.map((m) => [m.lane, m.change, m.lastChange]), [["add", 0, 1], ["del", 0, 0], ["add", 2, 2]]), JSON.stringify(joined));
    passed += 1;
  }
  return { passed };
}
