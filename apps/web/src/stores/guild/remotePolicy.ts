import type { RemoteApprovalPolicy } from "@acr/shared-types";
import type { GuildDataState } from "./types";

/**
 * Single authoritative selector for the confirmed remote approval policy (P1 #2):
 * - On live Companion: ONLY `state.remoteApprovalPolicy` from an accepted `CompanionCampusSnapshot`
 *   (`null` while unconfirmed -> fail closed, never trusting `/settings` or local defaults).
 * - On desktop / demo: ONLY `state.confirmedSettings?.remoteApprovalPolicy` (never unconfirmed
 *   optimistic settings).
 */
export function selectConfirmedRemotePolicy(state: GuildDataState): RemoteApprovalPolicy | null {
  if (state.transportMode === "companion") return state.remoteApprovalPolicy;
  return state.confirmedSettings?.remoteApprovalPolicy ?? state.remoteApprovalPolicy;
}

/**
 * Single authoritative selector for `requireStepUpForHighRisk` (P1 #3):
 * - On live Companion: ONLY `state.requireStepUpForHighRisk` from an accepted snapshot (`null` fails closed).
 * - On desktop / demo preview: returns `null`.
 */
export function selectConfirmedRequireStepUp(state: GuildDataState): boolean | null {
  return state.transportMode === "companion" ? state.requireStepUpForHighRisk : null;
}
