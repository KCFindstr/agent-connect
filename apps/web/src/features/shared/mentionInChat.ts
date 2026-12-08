/** "Mention in chat": attach a pinned artifact to the draft of the conversation the user is working in. */
import { MAX_ARTIFACT_MENTIONS } from "@acr/shared-types";
import type { DispatchTarget, WhiteboardArtifact } from "@acr/shared-types";

import { translateCurrent } from "../../i18n";
import { dispatchTargetFor, projectCoordinator, findSeat, findSubagent, liveSeats, useGuildStore, useUiStore } from "../../stores";
import { pushToast } from "../../ui";
import { toArtifactDraftRef } from "../inspector/composer/composerModel";
import { addDraftArtifactMention, draftKey } from "../inspector/composer/drafts";

/**
 * The active workbench conversation when it belongs to the artifact's project, else that project's
 * Project Talk, else one of its seats. Artifacts never cross projects, so a chat elsewhere is not a target.
 */
export function resolveMentionTarget(artifact: WhiteboardArtifact): DispatchTarget | null {
  const ui = useUiStore.getState();
  const snapshot = useGuildStore.getState().snapshot;
  const active = ui.getActiveConversationTarget();

  const coordinator = projectCoordinator(snapshot, artifact.projectId);
  if (active?.kind === "project_talk" && active.projectId === artifact.projectId && coordinator) {
    return { kind: "project_talk", projectId: active.projectId };
  }
  if (active?.kind === "seat") {
    const seat = findSeat(snapshot, active.seatId);
    if (seat && seat.projectId === artifact.projectId && seat.lifecycleState !== "retired") {
      // The chat may be showing one of the seat's subagents: its composer keeps its own draft.
      const childId = active.childId ?? (ui.selectedSeatId === seat.seatId ? ui.selectedChildId : null);
      if (childId !== null) {
        const child = dispatchTargetFor(seat.seatId, findSubagent(snapshot, seat.seatId, childId));
        if (child) return child;
      }
      return { kind: "seat", seatId: seat.seatId };
    }
  }
  if (coordinator) return { kind: "project_talk", projectId: artifact.projectId };
  const seat = liveSeats(snapshot).find((candidate) => candidate.projectId === artifact.projectId);
  return seat ? { kind: "seat", seatId: seat.seatId } : null;
}

/** Attach `artifact` to the resolved conversation's draft and bring that conversation's tab forward. */
export function mentionArtifactInChat(artifact: WhiteboardArtifact): boolean {
  const target = resolveMentionTarget(artifact);
  if (!target) return false;
  if (!addDraftArtifactMention(draftKey("panel", target), toArtifactDraftRef(artifact))) {
    pushToast({
      tone: "warning",
      title: translateCurrent("composer.artifacts.title"),
      message: translateCurrent("composer.artifacts.limit", { count: MAX_ARTIFACT_MENTIONS }),
    });
    return false;
  }
  const ui = useUiStore.getState();
  if (target.kind === "project_talk") {
    ui.openWorkbenchTab({ kind: "project_talk", projectId: target.projectId, title: target.projectId }, { preview: false });
  } else if (target.kind === "seat") {
    ui.openWorkbenchTab({ kind: "seat_chat", seatId: target.seatId, title: target.seatId }, { preview: false });
  } else {
    ui.openWorkbenchTab({ kind: "seat_chat", seatId: target.parentSeatId, childId: target.childId, title: target.parentSeatId }, { preview: false });
  }
  return true;
}
