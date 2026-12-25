/** Unit tests for the check that lets a growing draft keep its field height. */
import { onlyAdded } from "./useAutosizeTextarea";

function check(condition: unknown, label: string): asserts condition {
  if (!condition) throw new Error(label);
}

export function runAutosizeTests(): number {
  check(onlyAdded("hello", "hello!"), "typing at the end");
  check(!onlyAdded("hello", "hallo"), "a replaced letter is not an addition");
  check(onlyAdded("helo", "hello"), "typing in the middle");
  check(onlyAdded("world", "hello world"), "pasting at the start");
  check(onlyAdded("", "a"), "the first letter");
  check(onlyAdded("same", "same"), "no change");
  check(!onlyAdded("a\nb", "ab"), "a removed line break can make the field smaller");
  check(!onlyAdded("a\nb\nc", "a long line instead"), "replaced text can be shorter in lines");
  return 1;
}
