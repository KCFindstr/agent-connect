/** Unit tests for large plain-text paste detection and temp-file naming. */
import {
  LARGE_PASTE_MIN_BYTES,
  LARGE_PASTE_MIN_LINES,
  createPastedTextFile,
  nextPastedFilename,
  shouldConvertPasteToFile,
} from "./largePaste";

function check(condition: unknown, label: string): asserts condition {
  if (!condition) throw new Error(label);
}

export function runLargePasteTests(): number {
  check(!shouldConvertPasteToFile(""), "empty string stays inline");
  check(!shouldConvertPasteToFile("hello world\nline 2"), "short paste stays inline");

  const underBytes = "a".repeat(LARGE_PASTE_MIN_BYTES - 1);
  const atBytes = "a".repeat(LARGE_PASTE_MIN_BYTES);
  check(!shouldConvertPasteToFile(underBytes), "16383 ASCII bytes stays inline");
  check(shouldConvertPasteToFile(atBytes), "16384 ASCII bytes converts to file");

  // Multi-byte UTF-8 characters count by encoded byte length, not UTF-16 code units.
  const cjkChar = "汉"; // 3 UTF-8 bytes, 1 UTF-16 unit
  const multiByteAtThreshold = cjkChar.repeat(Math.ceil(LARGE_PASTE_MIN_BYTES / 3));
  check(multiByteAtThreshold.length < LARGE_PASTE_MIN_BYTES && shouldConvertPasteToFile(multiByteAtThreshold), "UTF-8 byte length triggers threshold");

  const underLines = Array.from({ length: LARGE_PASTE_MIN_LINES - 1 }, (_, i) => `row-${i}`).join("\n");
  const atLines = Array.from({ length: LARGE_PASTE_MIN_LINES }, (_, i) => `row-${i}`).join("\n");
  const atCrLfLines = Array.from({ length: LARGE_PASTE_MIN_LINES }, (_, i) => `row-${i}`).join("\r\n");
  check(!shouldConvertPasteToFile(underLines), "149 lines stays inline");
  check(shouldConvertPasteToFile(atLines), "150 LF lines converts to file");
  check(shouldConvertPasteToFile(atCrLfLines), "150 CRLF lines converts to file");

  check(shouldConvertPasteToFile(underLines, 100) && !shouldConvertPasteToFile(underLines, 200), "the line threshold can be moved");
  check(!shouldConvertPasteToFile(atLines, null) && !shouldConvertPasteToFile(atBytes, null), "null never converts, not even by size");

  check(nextPastedFilename([]) === "pasted-text.txt", "first pasted file uses base name");
  check(nextPastedFilename(["notes.txt"]) === "pasted-text.txt", "unrelated files keep base name");
  check(nextPastedFilename(["pasted-text.txt"]) === "pasted-text-2.txt", "first collision increments to -2");
  check(nextPastedFilename(["pasted-text.txt", "pasted-text-2.txt"]) === "pasted-text-3.txt", "sequential collisions increment");
  check(nextPastedFilename(["pasted-text-2.txt"]) === "pasted-text.txt", "gaps reuse base name");

  const file = createPastedTextFile(atLines, ["pasted-text.txt"]);
  check(file.name === "pasted-text-2.txt" && file.type === "text/plain" && file.size > 0, "creates text/plain File with next available name");

  return 6;
}
