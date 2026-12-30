/** Unit tests for Markdown lists typed in a plain text field. `|` marks the caret, two of them a selection. */
import type { TextEdit } from "./listEditing";
import { nestEdit, newlineEdit } from "./listEditing";

function apply(source: string, rule: (value: string, start: number, end: number) => TextEdit | null): string | null {
  const start = source.indexOf("|");
  const last = source.lastIndexOf("|");
  const value = source.replaceAll("|", "");
  const edit = rule(value, start, last === start ? start : last - 1);
  if (edit === null) return null;
  const next = `${value.slice(0, edit.start)}${edit.insert}${value.slice(edit.end)}`;
  return `${next.slice(0, edit.caret)}|${next.slice(edit.caret)}`;
}

function expect(label: string, actual: string | null, wanted: string | null): void {
  if (actual !== wanted) throw new Error(`${label}: got ${JSON.stringify(actual)}, wanted ${JSON.stringify(wanted)}`);
}

const line = (source: string): string | null => apply(source, newlineEdit);
const tab = (source: string): string | null => apply(source, (value, start, end) => nestEdit(value, start, end, 1));
const back = (source: string): string | null => apply(source, (value, start, end) => nestEdit(value, start, end, -1));

export function runListEditingTests(): number {
  // Continuing an item
  expect("number", line("1. one|"), "1. one\n2. |");
  expect("bracket number", line("9) nine|"), "9) nine\n10) |");
  expect("bullet", line("- a|"), "- a\n- |");
  expect("star and wide gap", line("*  a|"), "*  a\n*  |");
  expect("nested", line("- a\n  - b|"), "- a\n  - b\n  - |");
  expect("task starts unchecked", line("- [x] done|"), "- [x] done\n- [ ] |");
  expect("Chinese number", line("1、甲|"), "1、甲\n2、|");
  expect("split item", line("1. one |two"), "1. one \n2. |two");
  expect("item above", line("1. |one"), "1. \n2. |one");
  expect("quote", line("> a|"), "> a\n> |");
  expect("list in a quote", line("> 1. a|"), "> 1. a\n> 2. |");
  expect("indented text", line("  text|"), "  text\n  |");
  expect("selected text", line("1. a|bc|\n2. d"), "1. a\n2. |\n3. d");

  // Numbers after a new item
  expect("renumbers", line("1. a|\n2. b\n3. c"), "1. a\n2. |\n3. b\n4. c");
  expect("renumbers past nested lines", line("1. a|\n2. b\n   - x\n3. c\ntext\n4. d"), "1. a\n2. |\n3. b\n   - x\n4. c\ntext\n4. d");
  expect("other numbers stay", line("1. a|\n5. b"), "1. a\n2. |\n5. b");

  // Not a list
  expect("plain text", line("hello|"), null);
  expect("no space", line("1.5 times|"), null);
  expect("a row of numbers", line("1、2、3 都要|"), null);
  expect("bold", line("**bold** text|"), null);
  expect("rule", line("- - -|"), null);
  expect("inside the marker", line("1|. a"), null);
  expect("start of the line", line("|1. a"), null);
  expect("code keeps no marker", line("```\n- a|"), null);
  expect("code keeps its indent", line("```\n  - a|"), "```\n  - a\n  |");
  expect("after the code", line("```\nx\n```\n- a|"), "```\nx\n```\n- a\n- |");

  // Leaving the list
  expect("empty item", line("1. a\n2. |"), "1. a\n|");
  expect("empty task", line("- [ ] a\n- [ ] |"), "- [ ] a\n|");
  expect("empty nested item", line("1. a\n   - b\n   - |"), "1. a\n   - b\n2. |");
  expect("empty nested item renumbers", line("1. a\n   - |\n2. c"), "1. a\n2. |\n3. c");
  expect("empty quote", line("> a\n> |"), "> a\n|");
  expect("empty item in a quote", line("> - a\n> - |"), "> - a\n> |");

  // Nesting
  expect("tab", tab("1. a\n2. b|\n3. c"), "1. a\n   1. b|\n2. c");
  expect("tab joins a nested list", tab("1. a\n   1. x\n2. b|"), "1. a\n   1. x\n   2. b|");
  expect("tab under a bullet", tab("- a\n- |"), "- a\n  - |");
  expect("tab moves what is nested", tab("- a\n- b|\n  - c\n- d"), "- a\n  - b|\n    - c\n- d");
  expect("tab on the first item", tab("- a|"), null);
  expect("tab outside a list", tab("text|"), null);
  expect("tab in code", tab("```\n- a\n- b|"), null);
  expect("shift tab", back("1. a\n   1. b|\n2. c"), "1. a\n2. b|\n3. c");
  expect("shift tab leaves later items nested", back("1. a\n   1. b|\n   2. c\n2. d"), "1. a\n2. b|\n   1. c\n3. d");
  expect("shift tab at the outermost level", back("- a|"), null);
  return 5;
}
