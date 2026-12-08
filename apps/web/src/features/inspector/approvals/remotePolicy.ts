/** Canonical command display helpers. */
const LONG_COMMAND_CHARS = 140;
const LONG_COMMAND_LINES = 3;
const LONG_COMMAND_BYTES = 280;

/** Every line boundary a reviewer could miss: LF, CRLF, a lone CR, and the Unicode line / paragraph separators. */
const LINE_BOUNDARY = /\r\n|[\n\r\u2028\u2029]/g;

const encoder = new TextEncoder();

/** Exact UTF-8 byte length of the canonical payload (compared against the daemon's `payloadByteLen`). */
export function utf8ByteLength(payload: string): number {
  return encoder.encode(payload).length;
}

/** Lines as a shell or terminal could split them (`\r`, `\u2028`, `\u2029` count as boundaries). */
export function lineCount(payload: string): number {
  return (payload.match(LINE_BOUNDARY)?.length ?? 0) + 1;
}

export function isLongPayload(payload: string): boolean {
  return payload.length > LONG_COMMAND_CHARS || lineCount(payload) > LONG_COMMAND_LINES || utf8ByteLength(payload) > LONG_COMMAND_BYTES;
}
