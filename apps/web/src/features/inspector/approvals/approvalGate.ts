/** Pure Allow-gate evaluation for desktop and remote approval surfaces. */
import type { ApprovalRiskClass, RemoteApprovalPolicy } from "@acr/shared-types";

import type { TranslationKey } from "../../../i18n";
import { REMOTE_APPROVE_BLOCK_MESSAGE, remoteApproveBlock } from "../../../services";
import { utf8ByteLength } from "./remotePolicy";

export interface RemoteAllowInput {
  /** The request is shown on a remote (Companion / Pocket preview) surface. */
  remote: boolean;
  remotePolicy: RemoteApprovalPolicy | null;
  /** High-risk step-up requirement (`true` or `null` blocks remote high-risk Allow/Answer fail-closed). */
  requireStepUpForHighRisk?: boolean | null;
  riskClass: ApprovalRiskClass;
  /** Remote only: the full view for the pending action is loaded. */
  hasFullView: boolean;
}

export type RemoteAllowBlock = "remote_view_required" | "read_and_stop_only" | "high_risk" | "step_up_required";

/** Remote rules for any Allow or answer (tool approvals and questions alike), or `null` when they pass. */
export function remoteAllowBlock(input: RemoteAllowInput): RemoteAllowBlock | null {
  if (!input.remote) return null;
  return (
    remoteApproveBlock(input.remotePolicy, input.riskClass, input.requireStepUpForHighRisk ?? true) ??
    (input.hasFullView ? null : "remote_view_required")
  );
}

/** The policy part of a block (shown in place of Allow), or `null` when the block is something else. */
export function policyBlockOf(block: ApprovalGateBlock | null): "read_and_stop_only" | "high_risk" | "step_up_required" | null {
  return block === "read_and_stop_only" || block === "high_risk" || block === "step_up_required" ? block : null;
}

export interface ApprovalGateInput extends RemoteAllowInput {
  /** Canonical payload text (`""` until loaded). */
  payload: string;
  /** Daemon-declared `payloadByteLen`. */
  declaredByteLength: number;
}

export type ApprovalGateBlock = RemoteAllowBlock | "payload_not_loaded" | "byte_length_mismatch";

/** The first reason Allow must stay disabled, or `null` when Allow may be submitted. */
export function approvalAllowBlock(input: ApprovalGateInput): ApprovalGateBlock | null {
  const remoteBlock = remoteAllowBlock(input);
  if (remoteBlock) return remoteBlock;
  if (input.payload === "") return "payload_not_loaded";
  if (utf8ByteLength(input.payload) !== input.declaredByteLength) return "byte_length_mismatch";
  return null;
}

/** Why Allow is disabled, as shown on every approval card. */
export const BLOCK_MESSAGE: Readonly<Record<ApprovalGateBlock, TranslationKey>> = {
  payload_not_loaded: "approvals.needsFullView",
  byte_length_mismatch: "approvals.byteMismatch",
  remote_view_required: "approvals.needsFullView",
  ...REMOTE_APPROVE_BLOCK_MESSAGE,
};
