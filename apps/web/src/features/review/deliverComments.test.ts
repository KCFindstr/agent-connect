import type { CampusSnapshot } from "@acr/shared-types";

import { seedProjects, seedSeats } from "../../services/demo/seedCampus";
import { useUiStore } from "../../stores/uiStore";
import { usePocketStore } from "../companion/pocketStore";
import { draftKey, readDraft, writeDraft } from "../inspector/composer/drafts";
import { createInitialWorkbenchState } from "../workbench/workbenchReducer";
import { buildCommentRecipients, deliverReviewToRecipient } from "./deliverComments";
import { addViewerComment, addViewerImageRegion, artifactReviewKey, clearViewerReview, readViewerReview } from "./reviewDraftStore";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`deliverComments: ${message}`);
}

export function runDeliverCommentsTests(): { passed: number } {
  const [alpha, beta] = seedProjects();
  const [agent] = seedSeats();
  assert(alpha && beta && agent, "demo fixtures exist");
  const archived = { ...beta, id: "review-archived", orphanedAt: beta.createdAt };
  const snapshot: CampusSnapshot = {
    daemonEpoch: 1, schemaVersion: 1, tiles: [], objects: [], runtimes: [], generatedAt: alpha.createdAt,
    projects: [alpha, beta, archived],
    seats: [
      { ...agent, projectId: alpha.id },
      { ...agent, seatId: "review-beta", projectId: beta.id, seatRole: "lead" },
      { ...agent, seatId: "review-retired", projectId: alpha.id, lifecycleState: "retired" },
      { ...agent, seatId: "review-archived", projectId: archived.id },
    ],
  };
  assert(buildCommentRecipients(null, null).length === 0, "no recipients without a snapshot");
  const recipients = buildCommentRecipients(snapshot, { kind: "project_talk", projectId: alpha.id }, beta.id);
  const [firstAgent, talk] = recipients;
  assert(recipients.length === 2 && firstAgent?.seatId === "review-beta" && talk?.group === "projectTalk" && talk.projectId === beta.id,
    "only the source project is offered, with Project Talk routed via its automatic lead");

  const key = artifactReviewKey("review-chart");
  const draft = draftKey("panel", firstAgent.target);
  const talkDraft = draftKey("panel", talk.target);
  const previous = useUiStore.getState();
  try {
    useUiStore.setState({ workbenchHosted: true, workbench: createInitialWorkbenchState() });
    writeDraft(draft, { text: "Existing draft" });
    addViewerComment(key, { id: "line", targetKind: "artifact", artifactId: "review-chart", title: "Chart", startLine: 2, endLine: 2, body: "Verify" });
    addViewerImageRegion(key, { id: "pin", artifactId: "review-chart", title: "Chart", shape: "pin", points: [{ x: 0.5, y: 0.5 }], body: "Here" });
    const result = deliverReviewToRecipient(key, firstAgent, { focusComposer: false });
    const sent = readDraft(draft);
    assert(result?.commentsDelivered === 1 && result.regionsDelivered === 1 && readViewerReview(key).comments.length === 0 &&
      readViewerReview(key).regions.length === 0, "delivery clears the pending review and returns both counts");
    assert(sent.text === "Existing draft" && sent.lineComments[0]?.body === "Verify" && sent.imageAnnotations[0]?.body === "Here" &&
      sent.artifactMentions.length === 1 && sent.artifactMentions[0]?.artifactId === "review-chart", "delivery appends review and infers one artifact mention");
    const active = useUiStore.getState().getActiveConversationTarget();
    assert(active?.kind === "seat" && active.seatId === firstAgent.seatId, "delivery opens the recipient's chat tab");

    useUiStore.setState({ workbenchHosted: false });
    deliverReviewToRecipient(key, talk, { artifactRef: { artifactId: "review-chart", title: "Chart" }, focusComposer: false });
    assert(useUiStore.getState().projectTalkPodId === talk.projectId && readDraft(talkDraft).artifactMentions.length === 1,
      "explicit artifact references also work in the standalone Project Talk");

    useUiStore.setState({ pocketHosted: true });
    addViewerComment(key, { id: "phone", targetKind: "artifact", artifactId: "review-chart", title: "Chart", startLine: 1, endLine: 1, body: "From the phone" });
    deliverReviewToRecipient(key, firstAgent, { focusComposer: false });
    const chat = usePocketStore.getState().chatTarget;
    assert(readDraft(draft).lineComments.some((comment) => comment.body === "From the phone"),
      "phone delivery fills the message box the phone shows");
    assert(chat?.kind === "seat" && chat.seatId === firstAgent.seatId && useUiStore.getState().mobileTab === "chat", "phone delivery opens the recipient's chat");
    useUiStore.getState().openInspector(firstAgent.seatId, { tab: "profile" });
    useUiStore.getState().openInspector(firstAgent.seatId, { tab: "artifacts" });
    assert(useUiStore.getState().pocketViewers.map((viewer) => viewer.kind).join() === "changes", "the phone shows one agent section at a time");
  } finally {
    useUiStore.setState(previous);
    clearViewerReview(key);
    writeDraft(draft, { text: "", artifactMentions: [], lineComments: [], imageAnnotations: [] });
    writeDraft(talkDraft, { artifactMentions: [] });
    usePocketStore.setState({ chatTarget: null });
  }
  return { passed: 4 };
}
