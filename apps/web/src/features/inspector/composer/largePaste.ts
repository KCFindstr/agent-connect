/**
 * Pure rules for converting oversized plain-text pastes into `.txt` file attachments
 * so the composer textarea stays responsive and the daemon holds the full payload.
 */

export const LARGE_PASTE_MIN_BYTES = 16_384;
export const LARGE_PASTE_MIN_LINES = 150;

const UTF8_ENCODER = new TextEncoder();

function lineCount(text: string): number {
  if (text.length === 0) return 0;
  let lines = 1;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 10) {
      lines += 1;
    } else if (code === 13) {
      lines += 1;
      if (text.charCodeAt(i + 1) === 10) i += 1;
    }
  }
  return lines;
}

/** Returns true when plain text meets the 16 KiB UTF-8 or line threshold (150 by default); `null` never converts. */
export function shouldConvertPasteToFile(text: string, minLines: number | null = LARGE_PASTE_MIN_LINES): boolean {
  if (text.length === 0 || minLines === null) return false;
  if (lineCount(text) >= minLines) return true;
  return UTF8_ENCODER.encode(text).length >= LARGE_PASTE_MIN_BYTES;
}

/** Picks `"pasted-text.txt"`, or `"pasted-text-2.txt"`, `"pasted-text-3.txt"`, etc. when colliding. */
export function nextPastedFilename(existingNames: readonly string[]): string {
  const used = new Set(existingNames.map((name) => name.toLowerCase()));
  if (!used.has("pasted-text.txt")) return "pasted-text.txt";
  for (let index = 2; ; index += 1) {
    const candidate = `pasted-text-${index}.txt`;
    if (!used.has(candidate)) return candidate;
  }
}

/** Packages pasted plain text as a `text/plain` `File` with a collision-free filename. */
export function createPastedTextFile(text: string, existingNames: readonly string[]): File {
  const name = nextPastedFilename(existingNames);
  return new File([text], name, { type: "text/plain" });
}
