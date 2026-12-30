import { keepText, readKeptText } from "./useKeptText";

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`useKeptText.test: ${message}`);
}

export function runKeptTextTests(): number {
  keepText("a", "typed");
  assert(readKeptText("a") === "typed" && readKeptText("b") === undefined, "each field keeps its own text");
  keepText("a", "");
  assert(readKeptText("a") === undefined, "a sent text leaves nothing behind");
  // An edit of something saved: emptied text is a change too, and the saved text is none.
  keepText("a", "", "saved");
  assert(readKeptText("a") === "", "an emptied field stays empty");
  keepText("a", "saved", "saved");
  assert(readKeptText("a") === undefined, "back at the saved text there is nothing to keep");
  return 2;
}
