/**
 * Which remote rules an approval surface enforces. Companion is always remote, the wide Companion
 * Inspector included (P0-03); the Pocket Companion additionally previews the remote rules in the demo
 * sandbox. The desktop app itself is never remote.
 */
import type { RemoteApprovalPolicy } from "@acr/shared-types";

import { selectConfirmedRequireStepUp, useCompanionConfigStore, useGuildStore, useRemoteApprovalPolicy } from "../../../stores";

export type ApprovalSurface = "inspector" | "pocket";

export interface ApprovalSurfacePolicy {
  /** Authoritative remote approval policy (`null` when unconfirmed on a scoped Companion device: fails closed). */
  policy: RemoteApprovalPolicy | null;
  /** High-risk step-up requirement (`true` / `null` routes high-risk remote Allows to desktop, P1 #3). */
  requireStepUpForHighRisk: boolean | null;
  remote: boolean;
  /** `policy` on remote surfaces (`null` when unconfirmed or on desktop). */
  remotePolicy: RemoteApprovalPolicy | null;
}

export function useApprovalSurface(surface: ApprovalSurface): ApprovalSurfacePolicy {
  const transportMode = useGuildStore((state) => state.transportMode);
  const policy = useRemoteApprovalPolicy();
  const confirmedStepUp = useGuildStore(selectConfirmedRequireStepUp);
  const localStepUp = useCompanionConfigStore((state) => state.config.requireStepUpForHighRisk);
  const remote = transportMode === "companion" || (surface === "pocket" && transportMode === "demo");
  const requireStepUpForHighRisk = transportMode === "companion" ? confirmedStepUp : remote ? localStepUp : false;
  return { policy, requireStepUpForHighRisk, remote, remotePolicy: remote ? policy : null };
}
