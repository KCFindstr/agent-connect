import type { ApprovalMode, ProjectPod } from "@acr/shared-types";

/** A project counts as trusted after its folder review; the daemon says so on every transport, Companion included. */
export function isProjectTrusted(pod: ProjectPod): boolean {
  return pod.trusted;
}

/** Anything above Manual needs a trusted folder. Going back to Manual is always possible. */
export function modeNeedsTrust(mode: ApprovalMode, trusted: boolean): boolean {
  return !trusted && mode !== "manual";
}
