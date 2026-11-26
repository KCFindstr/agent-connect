/**
 * Routes one pending request to the right card by its tagged variant (P0-06):
 *   · `user_input_questions` → `QuestionCard` (never rendered as a tool approval), under the same
 *     remote policy, challenge, and allowed-choice rules as tool approvals;
 *   · `tool_approval`, or a full desktop record → `ToolApprovalCard` with the vendor's real choices;
 *   · a Companion summary whose variant is still unknown → `ToolApprovalCard` in its explicit
 *     "load the full request" state, which never offers fabricated choices.
 * The variant comes from the record's tagged `requestPayload`, else from the fetched view's `payload`.
 */
import type { ApprovalRecord, InteractiveQuestion, RemoteApprovalPolicy } from "@acr/shared-types";
import type { ReactElement } from "react";

import { questionDraftKey, useGuildStore, viewMatchesApproval } from "../../../stores";
import { QuestionCard } from "./QuestionCard";
import { ToolApprovalCard } from "./ToolApprovalCard";

function questionsOf(approval: ApprovalRecord, viewQuestions: readonly InteractiveQuestion[] | null): readonly InteractiveQuestion[] | null {
  if (approval.requestPayload?.kind === "user_input_questions") return approval.requestPayload.questions;
  if (approval.requestPayload?.kind === "tool_approval") return null;
  if ((approval.questions?.length ?? 0) > 0) return approval.questions ?? null;
  return viewQuestions;
}

export interface ApprovalRequestCardProps {
  approval: ApprovalRecord;
  seatName: string;
  childName: string | null;
  highlighted: boolean;
  /** `null` on the desktop app itself; the effective remote policy on Companion surfaces. */
  remotePolicy: RemoteApprovalPolicy | null;
  /** High-risk step-up requirement (`true` / `null` routes high-risk remote decisions to desktop). */
  requireStepUpForHighRisk?: boolean | null;
  remote: boolean;
}

export function ApprovalRequestCard({
  approval,
  seatName,
  childName,
  highlighted,
  remotePolicy,
  requireStepUpForHighRisk = true,
  remote,
}: ApprovalRequestCardProps): ReactElement {
  const cached = useGuildStore((state) => state.approvalPayloads[approval.approvalId]);
  const view = cached && viewMatchesApproval(cached, approval) ? cached : undefined;
  const viewQuestions = view?.payload?.kind === "user_input_questions" ? view.payload.questions : null;
  const questions = questionsOf(approval, viewQuestions);

  if (questions) {
    return (
      <QuestionCard
        key={questionDraftKey(approval)}
        approval={approval}
        questions={questions}
        seatName={childName ?? seatName}
        highlighted={highlighted}
        remote={remote}
        remotePolicy={remotePolicy}
        requireStepUpForHighRisk={requireStepUpForHighRisk}
        view={view}
      />
    );
  }
  return (
    <ToolApprovalCard
      approval={approval}
      childName={childName}
      highlighted={highlighted}
      remote={remote}
      remotePolicy={remotePolicy}
      requireStepUpForHighRisk={requireStepUpForHighRisk}
      view={view}
    />
  );
}
