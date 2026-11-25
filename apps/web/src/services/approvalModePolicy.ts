/**
 * Remote approval-mode transition matrix (P0-08), mirroring the daemon's server-side rule:
 *
 *   policy                │ tighten / same │ manual→auto_workspace │ →full_control
 *   ──────────────────────┼────────────────┼───────────────────────┼──────────────
 *   allow_all             │ ✓              │ ✓                     │ ✓
 *   low_and_medium_only   │ ✓              │ ✓                     │ ✗
 *   read_and_stop_only    │ ✓              │ ✗                     │ ✗
 *
 * An unknown policy (scoped devices may not read settings) fails closed as `read_and_stop_only`.
 * The desktop itself is never remote and is not subject to this matrix.
 */
import type { ApprovalMode, RemoteApprovalPolicy } from "@agc/shared-types";

const MODE_RANK: Readonly<Record<ApprovalMode, number>> = {
  manual: 0,
  auto_workspace: 1,
  full_control: 2,
};

export type RemoteModeBlock = "read_and_stop_only" | "full_control_desktop_only";

/** Why a remote device may not move `from → to`, or `null` when the transition is allowed. */
export function remoteApprovalModeBlock(
  policy: RemoteApprovalPolicy | null,
  from: ApprovalMode,
  to: ApprovalMode,
): RemoteModeBlock | null {
  if (MODE_RANK[to] <= MODE_RANK[from]) return null;
  const effective = policy ?? "read_and_stop_only";
  if (effective === "read_and_stop_only") return "read_and_stop_only";
  if (effective === "low_and_medium_only" && to === "full_control") return "full_control_desktop_only";
  return null;
}

export function isRemoteApprovalModeTransitionAllowed(
  policy: RemoteApprovalPolicy | null,
  from: ApprovalMode,
  to: ApprovalMode,
): boolean {
  return remoteApprovalModeBlock(policy, from, to) === null;
}
