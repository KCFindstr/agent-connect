/**
 * Approval review rules shared by the Inspector (desktop / tablet) and the Pocket Companion: the
 * non-truncated full-command gate (§10.2) — enforced on EVERY surface for long payloads — the UTF-8
 * byte-length integrity check, the acknowledgement binding, and the `RemoteApprovalPolicy` deciding
 * what a remote device may approve.
 */
import type { ApprovalRecord, ApprovalRiskClass, RemoteApprovalPolicy } from "@agc/shared-types";

/** A payload longer than this (characters) or than `PREVIEW_LINES` must be opened in full first. */
export const PREVIEW_CHARS = 140;
export const PREVIEW_LINES = 3;

export function isLongPayload(payload: string): boolean {
  return payload.length > PREVIEW_CHARS || payload.split("\n").length > PREVIEW_LINES;
}

/** First `PREVIEW_LINES` lines, capped at `PREVIEW_CHARS`, with an ellipsis when cut. */
export function payloadPreview(payload: string): string {
  const head = payload.split("\n").slice(0, PREVIEW_LINES).join("\n");
  const clipped = head.length > PREVIEW_CHARS ? head.slice(0, PREVIEW_CHARS) : head;
  return clipped.length < payload.length ? `${clipped}…` : clipped;
}

const encoder = new TextEncoder();

/** Exact UTF-8 byte length of the canonical payload (compared against the daemon's `payloadByteLen`). */
export function utf8ByteLength(payload: string): number {
  return encoder.encode(payload).length;
}

/**
 * Acknowledgement binding: a review only counts for this exact action on this exact connection.
 * Any change of approval, canonical digest, daemon epoch, or connection generation resets it.
 */
export function reviewBindingKey(approval: Pick<ApprovalRecord, "approvalId" | "canonicalActionDigest" | "daemonEpoch" | "connGen">): string {
  return `${approval.approvalId}|${approval.canonicalActionDigest}|${approval.daemonEpoch}|${approval.connGen}`;
}

export type RemoteApproveBlock = "read_and_stop_only" | "high_risk";

/** Why a remote device may not approve (deny / cancel are never blocked), or `null` when allowed. */
export function remoteApproveBlock(policy: RemoteApprovalPolicy | null | undefined, risk: ApprovalRiskClass): RemoteApproveBlock | null {
  if (policy === "read_and_stop_only") return "read_and_stop_only";
  if (policy === "low_and_medium_only" && risk === "high") return "high_risk";
  return null;
}
