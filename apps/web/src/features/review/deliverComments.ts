import { MAX_ARTIFACT_MENTIONS } from "@acr/shared-types";
import type { CampusSnapshot, DispatchTarget, ProjectId, SeatId } from "@acr/shared-types";

import { translateCurrent } from "../../i18n";
import { useGuildStore } from "../../stores/guildStore";
import { dispatchTargetFor, findSubagent, liveSeats, projectCoordinator } from "../../stores/selectors";
import { useUiStore } from "../../stores/uiStore";
import { pushToast } from "../../ui";
import { goToPocketTab, pocketTargetFor } from "../companion/pocketStore";
import type { ArtifactDraftRef } from "../inspector/composer/drafts";
import { addDraftArtifactMention, addDraftImageAnnotations, addDraftLineComments, draftKey, readDraft } from "../inspector/composer/drafts";
import type { ActiveConversationTarget } from "../workbench/workbenchTypes";
import { requestComposerFocus } from "./composerFocus";
import { clearViewerReview, readViewerReview } from "./reviewDraftStore";

export interface CommentRecipient {
  id: string;
  group: "active" | "agents" | "projectTalk";
  title: string;
  subtitle: string;
  target: DispatchTarget;
  seatId?: SeatId;
  projectId: ProjectId;
}

export function buildCommentRecipients(
  snapshot: CampusSnapshot | null,
  activeTarget: ActiveConversationTarget | null,
  sourceProjectId?: ProjectId | null,
): CommentRecipient[] {
  const pods = (snapshot?.projects ?? []).filter((pod) => pod.orphanedAt === null && (sourceProjectId == null || pod.id === sourceProjectId));
  const byProject = new Map(pods.map((pod) => [pod.id, pod.name]));
  const agents = liveSeats(snapshot).flatMap<CommentRecipient>((seat) => {
    const project = byProject.get(seat.projectId);
    if (project === undefined) return [];
    return [{
      id: `seat:${seat.seatId}`,
      group: "agents",
      title: seat.displayName,
      subtitle: project,
      target: { kind: "seat", seatId: seat.seatId },
      seatId: seat.seatId,
      projectId: seat.projectId,
    }];
  });
  const talks = pods.filter((pod) => projectCoordinator(snapshot, pod.id)).map<CommentRecipient>((pod) => ({
    id: `project_talk:${pod.id}`,
    group: "projectTalk",
    title: pod.name,
    subtitle: translateCurrent("review.picker.projectTalkSubtitle"),
    target: { kind: "project_talk", projectId: pod.id },
    projectId: pod.id,
  }));

  const recipients = [...agents, ...talks];
  const current = activeTarget?.kind === "seat"
    ? agents.find((agent) => agent.seatId === activeTarget.seatId)
    : talks.find((talk) => talk.projectId === activeTarget?.projectId);
  if (!current || !activeTarget) return recipients;

  if (activeTarget.kind === "seat" && activeTarget.childId) {
    const child = findSubagent(snapshot, activeTarget.seatId, activeTarget.childId);
    const target = child && dispatchTargetFor(activeTarget.seatId, child);
    if (!target) return recipients;
    return [{
      ...current,
      id: `child:${activeTarget.seatId}:${child.childId}`,
      group: "active",
      title: child.nickname,
      target,
    }, ...recipients];
  }
  return [{ ...current, group: "active" }, ...recipients.filter((recipient) => recipient.id !== current.id)];
}

export function deliverReviewToRecipient(
  reviewKey: string,
  recipient: CommentRecipient,
  options: { artifactRef?: ArtifactDraftRef; sourceProjectId?: ProjectId | null; focusComposer?: boolean } = {},
): { commentsDelivered: number; regionsDelivered: number } | null {
  const { comments, regions } = readViewerReview(reviewKey);
  if (comments.length === 0 && regions.length === 0 && !options.artifactRef) {
    return { commentsDelivered: 0, regionsDelivered: 0 };
  }

  const { target, title, projectId } = recipient;
  const source = options.artifactRef?.projectId ?? options.sourceProjectId;
  if (source != null && source !== projectId) return null;
  // The phone has one message box per conversation, with a draft of its own.
  const pocket = useUiStore.getState().pocketHosted;
  const draft = draftKey(pocket ? "quick" : "panel", target);
  const refs = new Map<string, ArtifactDraftRef>();
  for (const { artifactId, title } of regions) refs.set(artifactId, { artifactId, title });
  for (const comment of comments) {
    if (comment.targetKind !== "artifact" || !comment.artifactId) continue;
    const { artifactId, title, relPath } = comment;
    refs.set(artifactId, { artifactId, title, ...(relPath === undefined ? {} : { sourceRelPath: relPath }) });
  }
  const existing = readDraft(draft).artifactMentions;
  for (const { artifactId } of existing) refs.delete(artifactId);
  const explicit = options.artifactRef;
  if (explicit) refs.delete(explicit.artifactId);
  const draftRefs = explicit ? [explicit, ...refs.values()] : [...refs.values()];
  if (new Set([...existing, ...draftRefs].map((ref) => ref.artifactId)).size > MAX_ARTIFACT_MENTIONS) {
    pushToast({ tone: "warning", title: translateCurrent("composer.artifacts.limit", { count: MAX_ARTIFACT_MENTIONS }) });
    return null;
  }
  const boards = Object.values(useGuildStore.getState().whiteboardsByProject);
  const scopedRefs = draftRefs.map((ref) => ({
    ...ref,
    projectId: ref.projectId ?? boards.find((board) =>
      board.artifacts.some((artifact) => artifact.artifactId === ref.artifactId),
    )?.projectId ?? projectId,
  }));
  if (scopedRefs.some((ref) => ref.projectId !== projectId)) {
    pushToast({ tone: "warning", title: translateCurrent("review.composer.projectMismatch") });
    return null;
  }
  for (const ref of scopedRefs) addDraftArtifactMention(draft, ref);
  addDraftLineComments(draft, comments);
  addDraftImageAnnotations(draft, regions);
  clearViewerReview(reviewKey);

  const ui = useUiStore.getState();
  if (pocket) {
    goToPocketTab("chat", pocketTargetFor(target));
  } else if (target.kind === "project_talk") {
    if (ui.workbenchHosted) ui.openWorkbenchTab({ kind: "project_talk", projectId, title }, { preview: false });
    else ui.openProjectTalk(projectId);
  } else {
    const seatId = target.kind === "seat" ? target.seatId : target.parentSeatId;
    const childId = target.kind === "seat" ? null : target.childId;
    if (ui.workbenchHosted) {
      ui.openWorkbenchTab({ kind: "seat_chat", seatId, projectId, title, ...(childId === null ? {} : { childId }) }, { preview: false });
    } else {
      ui.openInspector(seatId, { childId, tab: "chat" });
    }
  }
  if (options.focusComposer !== false) requestComposerFocus(draft);
  return { commentsDelivered: comments.length, regionsDelivered: regions.length };
}
