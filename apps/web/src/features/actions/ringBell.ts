import type { CampusSnapshot, ObjectId, ProjectPod, TownObject } from "@acr/shared-types";

import { carpetAt } from "../../campus/furnitureGeometry";
import { translateCurrent } from "../../i18n";
import { useGuildStore, useUiStore } from "../../stores";
import { pushToast } from "../../ui";

/** The live project whose carpet lies under a Quest Bell, null when the bell stands on bare floor. */
export function bellProject(snapshot: CampusSnapshot | null, bell: Pick<TownObject, "gx" | "gz">): ProjectPod | null {
  const carpet = carpetAt(snapshot?.objects ?? [], bell.gx, bell.gz);
  if (!carpet?.projectId) return null;
  return snapshot?.projects.find((pod) => pod.id === carpet.projectId && pod.orphanedAt === null) ?? null;
}

/** The Quest Bell opens the quests of the project whose carpet it stands on. */
export function ringQuestBell(bellId: ObjectId): void {
  const { snapshot, capabilities } = useGuildStore.getState();
  if (!capabilities.projectActions) return;
  const bell = snapshot?.objects.find((object) => object.id === bellId);
  if (!bell) return;
  const pod = bellProject(snapshot, bell);
  if (pod) useUiStore.getState().openProjectActions(pod.id);
  else pushToast({ tone: "info", title: translateCurrent("actions.noCarpet"), message: translateCurrent("actions.noCarpet.hint") });
}
