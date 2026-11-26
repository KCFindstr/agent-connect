import type { ProjectId, SeatId } from "@acr/shared-types";

/**
 * Where the showcase's 1-click actions lead. The app shell supplies it: the campus opens the Inspector
 * / Project Talk drawer and focuses the camera, while the Pocket Companion switches to its chat tab.
 */
export interface ProjectShowcaseNavigator {
  /** Build Mode (and so founding a project) needs the campus canvas. */
  canBuild: boolean;
  openSeat: (seatId: SeatId) => void;
  openProjectTalk: (projectId: ProjectId) => void;
}
