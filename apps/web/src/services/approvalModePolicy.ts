/**
 * Remote approval rules, mirroring the daemon's server-side checks.
 *
 * Approving a pending request remotely (`remoteApproveBlock`): `read_and_stop_only` keeps every Allow
 * (and every question answer) on the desktop, `low_and_medium_only` keeps high-risk Allows there.
 * Deny / Cancel are never blocked.
 *
 * Approval modes: a remote device may keep or tighten a mode under every policy. Raising one
 * happens at the desktop, which is never remote.
 *
 * An unknown policy (scoped devices may not read settings) fails closed as `read_and_stop_only`.
 */
import type { ApprovalMode, ApprovalRiskClass, RemoteApprovalPolicy, SmartApproval } from "@acr/shared-types";

import type { TranslationKey } from "../i18n";

export type RemoteApproveBlock = "read_and_stop_only" | "high_risk" | "step_up_required";

/** User-facing reason for each remote Allow block (approval cards and the store's own re-check). */
export const REMOTE_APPROVE_BLOCK_MESSAGE: Readonly<Record<RemoteApproveBlock, TranslationKey>> = {
  read_and_stop_only: "approvals.remote.readAndStop",
  high_risk: "approvals.remote.highRisk",
  step_up_required: "approvals.remote.stepUp",
};

/**
 * Why a remote device may not Allow / answer a request of `risk`, or `null` when it may.
 * Unknown policy fails closed as `read_and_stop_only`. For high-risk actions under any non-read-only
 * policy, `requireStepUpForHighRisk` (`true` or unconfirmed `null`) takes precedence over
 * `low_and_medium_only` so overlapping restrictions consistently report `step_up_required` (P2 #1).
 */
export function remoteApproveBlock(
  policy: RemoteApprovalPolicy | null,
  risk: ApprovalRiskClass,
  requireStepUpForHighRisk: boolean | null = true,
): RemoteApproveBlock | null {
  const effective = policy ?? "read_and_stop_only";
  if (effective === "read_and_stop_only") return "read_and_stop_only";
  if (risk === "high") {
    if (requireStepUpForHighRisk !== false) return "step_up_required";
    if (effective === "low_and_medium_only") return "high_risk";
  }
  return null;
}

/** Shared demo-sandbox mirror of the Pocket preview's `requireStepUpForHighRisk` toggle (P2 #2). */
let demoRequireStepUp = true;

export function getDemoRequireStepUp(): boolean {
  return demoRequireStepUp;
}

export function setDemoRequireStepUp(enabled: boolean): void {
  demoRequireStepUp = enabled;
}

const MODE_RANK: Readonly<Record<ApprovalMode, number>> = {
  manual: 0,
  auto_workspace: 1,
  smart: 2,
  full_control: 3,
};

export type RemoteModeBlock = "desktop_only";

/** Why a remote device may not move `from → to`, or `null` when the transition is allowed. */
export function remoteApprovalModeBlock(from: ApprovalMode, to: ApprovalMode): RemoteModeBlock | null {
  return MODE_RANK[to] > MODE_RANK[from] ? "desktop_only" : null;
}

export function isRemoteApprovalModeTransitionAllowed(from: ApprovalMode, to: ApprovalMode): boolean {
  return remoteApprovalModeBlock(from, to) === null;
}

/** The mode an agent gets when its project asks for `mode`: Auto Workspace where its CLI has no Smart. */
export function seatModeFor(mode: ApprovalMode, smart: SmartApproval | null | undefined): ApprovalMode {
  return mode === "smart" && smart?.available !== true ? "auto_workspace" : mode;
}
