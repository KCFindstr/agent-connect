/** Pod Integrator lanes derived from the whiteboard: quests in review queue to merge, blocked ones conflict. */
import type { WhiteboardSnapshot, WhiteboardTask } from "@acr/shared-types";

export interface IntegratorLanes {
  queue: WhiteboardTask[];
  conflicts: WhiteboardTask[];
}

export function integratorLanes(board: WhiteboardSnapshot | undefined): IntegratorLanes {
  const tasks = board?.tasks ?? [];
  return { queue: tasks.filter((task) => task.status === "review"), conflicts: tasks.filter((task) => task.status === "blocked") };
}
