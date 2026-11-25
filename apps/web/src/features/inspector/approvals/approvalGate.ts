/**
 * Pure Allow-gate evaluation shared by every approval surface (P0-03). The viewport is deliberately
 * NOT an input: a long payload needs a bound review on the desktop Inspector exactly as on a phone.
 * Deny / Cancel are never gated here — stopping work is always allowed.
 */
import type { ApprovalRiskClass, RemoteApprovalPolicy } from "@agc/shared-types";

import { isLongPayload, remoteApproveBlock, utf8ByteLength } from "./remotePolicy";

export interface ApprovalGateInput {
  /** Canonical payload text (`""` until loaded). */
  payload: string;
  /** Daemon-declared `payloadByteLen`. */
  declaredByteLength: number;
  /** Binding key of the current action (`reviewBindingKey`). */
  bindingKey: string;
  /** Binding key the user acknowledged the full review for (`null` if never). */
  acknowledgedKey: string | null;
  /** The request was fetched / is shown on a remote (Companion) surface. */
  remote: boolean;
  remotePolicy: RemoteApprovalPolicy | null;
  riskClass: ApprovalRiskClass;
  /** Remote only: a fresh, action-bound full view with a server `remoteChallengeToken` is loaded. */
  hasBoundChallenge: boolean;
}

export type ApprovalGateBlock =
  | "payload_not_loaded"
  | "byte_length_mismatch"
  | "review_required"
  | "remote_view_required"
  | "read_and_stop_only"
  | "high_risk";

/** The first reason Allow must stay disabled, or `null` when Allow may be submitted. */
export function approvalAllowBlock(input: ApprovalGateInput): ApprovalGateBlock | null {
  if (input.remote) {
    const policyBlock = remoteApproveBlock(input.remotePolicy, input.riskClass);
    if (policyBlock) return policyBlock;
    if (!input.hasBoundChallenge) return "remote_view_required";
  }
  if (input.payload === "") return "payload_not_loaded";
  if (utf8ByteLength(input.payload) !== input.declaredByteLength) return "byte_length_mismatch";
  if (isLongPayload(input.payload) && input.acknowledgedKey !== input.bindingKey) return "review_required";
  return null;
}
