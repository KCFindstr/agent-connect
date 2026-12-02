/** Canonical command display and approval identity helpers. */
import type { ApprovalRecord } from "@acr/shared-types";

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

/**
 * The approval identity is tied to an action and its connection.
 * Any change of approval, canonical digest, daemon epoch, or connection generation changes the identity.
 */
export function reviewBindingKey(approval: Pick<ApprovalRecord, "approvalId" | "canonicalActionDigest" | "daemonEpoch" | "connGen">): string {
  return `${approval.approvalId}|${approval.canonicalActionDigest}|${approval.daemonEpoch}|${approval.connGen}`;
}

/** 53-bit `cyrb53` hash: a compact remount key for the command console. */
function textHash(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/** Identity of exactly what was reviewed: the action binding, the declared byte length, and the rendered text. */
export function reviewIdentityKey(bindingKey: string, declaredByteLength: number, payload: string): string {
  return `${bindingKey}|${declaredByteLength}|${payload.length}|${textHash(payload)}`;
}
