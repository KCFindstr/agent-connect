/**
 * The approval mode of one project, for the Project Showcase. The daemon keeps it per project: every
 * agent here runs in it (Auto Workspace where an agent's CLI has no Smart), and new agents start in it.
 */
import type { ApprovalMode, ProjectPod, SeatInstance } from "@acr/shared-types";
import { useMemo } from "react";

import { seatModeFor } from "../../services";
import { healthFor, seatsInPod, useGuildStore, useHarnessHealth } from "../../stores";
import type { SmartApproval } from "../shared/approvalModes";
import { smartApprovalOf } from "../shared/approvalModes";
import { isProjectTrusted } from "../shared/projectTrust";

export { seatModeFor };

export interface ProjectApproval {
  value: ApprovalMode;
  /** Agents here on another mode than `value` would give them. */
  others: number;
  trusted: boolean;
  editable: boolean;
  /** A remote device may only lower a mode. */
  remote: boolean;
  /** The highest mode a remote device may pick: the saved one, Manual when none is saved. */
  remoteCeiling: ApprovalMode;
  /** Whether any agent here can use Smart; null when no CLI reports it. */
  smart: SmartApproval | null;
  choose: (mode: ApprovalMode) => Promise<void>;
}

/** The project's saved mode, or Settings' default for new agents when it has none. */
export function projectModeOf(pod: Pick<ProjectPod, "defaultApprovalMode">, fallback: ApprovalMode): ApprovalMode {
  return pod.defaultApprovalMode ?? fallback;
}

export function useProjectApproval(pod: ProjectPod): ProjectApproval {
  const snapshot = useGuildStore((state) => state.snapshot);
  const fallback = useGuildStore((state) => state.settings?.defaultApprovalMode ?? "manual");
  const remote = useGuildStore((state) => !state.capabilities.desktopAuthority);
  const editable = useGuildStore((state) => state.capabilities.projectApprovalMode);
  const setProjectApprovalMode = useGuildStore((state) => state.setProjectApprovalMode);
  const health = useHarnessHealth((state) => state.health);

  return useMemo<ProjectApproval>(() => {
    const seats = seatsInPod(snapshot, pod.id);
    const trusted = isProjectTrusted(pod);
    const smartOf = (seat: SeatInstance): SmartApproval | null => smartApprovalOf(seat) ?? smartApprovalOf(healthFor(health, seat.harness));
    const offers = seats.map(smartOf);
    const smart = offers.find((offer) => offer?.available === true) ?? offers.find((offer) => offer !== null) ?? null;
    const value = projectModeOf(pod, fallback);
    const others = seats.filter((seat) => seat.approvalMode !== seatModeFor(value, smartOf(seat))).length;
    const choose = (mode: ApprovalMode): Promise<void> => setProjectApprovalMode(pod.id, mode);
    return { value, others, trusted, editable, remote, remoteCeiling: pod.defaultApprovalMode ?? "manual", smart, choose };
  }, [snapshot, pod, fallback, remote, editable, setProjectApprovalMode, health]);
}
