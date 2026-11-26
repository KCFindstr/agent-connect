/**
 * Approval review rules shared by the Inspector (desktop / tablet) and the Pocket Companion: the
 * non-truncated full-command gate (§10.2), enforced on EVERY surface for long payloads, the UTF-8
 * byte-length integrity check, and the acknowledgement binding. What a remote device may approve
 * (`RemoteApprovalPolicy`) lives in `services/approvalModePolicy` so the store enforces it too.
 */
import type { ApprovalRecord } from "@acr/shared-types";

/** A payload longer than this (UTF-16 units), than `PREVIEW_LINES`, or than `PREVIEW_UTF8_BYTES` must be opened in full first. */
export const PREVIEW_CHARS = 140;
export const PREVIEW_LINES = 3;
export const PREVIEW_UTF8_BYTES = 280;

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
  return payload.length > PREVIEW_CHARS || lineCount(payload) > PREVIEW_LINES || utf8ByteLength(payload) > PREVIEW_UTF8_BYTES;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

/** First `PREVIEW_LINES` lines (separators kept verbatim), capped at `PREVIEW_CHARS`, with an ellipsis when cut. */
export function payloadPreview(payload: string): string {
  let end = payload.length;
  let boundaries = 0;
  for (const match of payload.matchAll(LINE_BOUNDARY)) {
    boundaries += 1;
    if (boundaries === PREVIEW_LINES) {
      end = match.index;
      break;
    }
  }
  end = Math.min(end, PREVIEW_CHARS);
  // Never split a surrogate pair into a lone (replacement-glyph) half.
  if (end > 0 && end < payload.length && isHighSurrogate(payload.charCodeAt(end - 1))) end -= 1;
  return end < payload.length ? `${payload.slice(0, end)}…` : payload;
}

/**
 * Acknowledgement binding: a review only counts for this exact action on this exact connection.
 * Any change of approval, canonical digest, daemon epoch, or connection generation resets it.
 */
export function reviewBindingKey(approval: Pick<ApprovalRecord, "approvalId" | "canonicalActionDigest" | "daemonEpoch" | "connGen">): string {
  return `${approval.approvalId}|${approval.canonicalActionDigest}|${approval.daemonEpoch}|${approval.connGen}`;
}

/** 53-bit `cyrb53` hash: a compact remount key only; acknowledgements also compare the exact text. */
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

/** An end-of-content acknowledgement, pinned to the reviewed identity and the exact reviewed text. */
export interface ReviewAcknowledgement {
  key: string;
  text: string;
}

export function isReviewAcknowledged(ack: ReviewAcknowledgement | null, key: string, text: string): boolean {
  return ack !== null && ack.key === key && ack.text === text;
}
