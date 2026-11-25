/**
 * Routes one pending request to the right card by its tagged variant (P0-06):
 *   · `user_input_questions` → `QuestionCard` (never rendered as a tool approval);
 *   · `tool_approval`, or a full desktop record → `ToolApprovalCard` with the vendor's real choices;
 *   · a Companion summary whose variant is still unknown → `ToolApprovalCard` in its explicit
 *     "load the full request" state, which never offers fabricated choices.
 * The variant comes from the record's `requestPayload`, else from the fetched view's `payload`.
 */
import type { ApprovalRecord, InteractiveQuestion, RemoteApprovalPolicy } from "@agc/shared-types";
import type { ReactElement } from "react";

import { useGuildStore, viewMatchesApproval } from "../../../stores";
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
  remote: boolean;
}

export function ApprovalRequestCard({ approval, seatName, childName, highlighted, remotePolicy, remote }: ApprovalRequestCardProps): ReactElement {
  const cached = useGuildStore((state) => state.approvalPayloads[approval.approvalId]);
  const view = cached && viewMatchesApproval(cached, approval) ? cached : undefined;
  const viewQuestions = view?.payload?.kind === "user_input_questions" ? view.payload.questions : null;
  const questions = questionsOf(approval, viewQuestions);

  if (questions) {
    return (
      <QuestionCard
        approval={approval}
        questions={questions}
        seatName={childName ?? seatName}
        highlighted={highlighted}
        needsView={remote && !view}
      />
    );
  }
  return <ToolApprovalCard approval={approval} childName={childName} highlighted={highlighted} remote={remote} remotePolicy={remotePolicy} view={view} />;
}
