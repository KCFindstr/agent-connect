/**
 * Adapts the scope-filtered Companion snapshot (no host paths, no full payloads, P1-13) into the
 * `CampusSnapshot` shape the UI renders — without inventing anything the server did not send:
 *
 *   · No synthetic approval choices (P0-06): the server's tagged `payload` (real vendor `choiceId`s or
 *     the `isSecret` question schema) is carried through verbatim as `requestPayload`; when the summary
 *     has none, `allowedChoices` stays empty and the UI must fetch the authorized full view first.
 *   · No fabricated liveness (P1-08): transport is `stopped`, binding `unbound`, operation `null`;
 *     the Companion client advertises `capabilities.runtimeDetail = "summary"` so every surface
 *     renders those axes as *unknown* rather than as a live state.
 */
import type {
  ApprovalRecord,
  CampusSnapshot,
  CompanionCampusSnapshot,
  CompanionPendingApprovalSummary,
  CompanionProjectSummary,
  CompanionSeatSummary,
  OperationRecord,
  ProjectPod,
  SeatRuntimeSnapshot,
} from "@agc/shared-types";

function toPod(project: CompanionProjectSummary, createdAt: string): ProjectPod {
  return {
    id: project.id,
    name: project.name,
    repoPath: null,
    repoTrustHash: null,
    accentColor: project.accentColor,
    shapeGlyph: project.shapeGlyph,
    collaborationMode: project.collaborationMode,
    allowMultipleSeatsPerFamily: false,
    coordinatorSeatId: project.coordinatorSeatId,
    whiteboardObjectId: null,
    policyRevision: project.policyRevision,
    orphanedAt: null,
    createdAt,
  };
}

function toApprovalRecord(summary: CompanionPendingApprovalSummary, createdAt: string): ApprovalRecord {
  const payload = summary.payload;
  const offered = payload?.kind === "tool_approval" ? payload.offeredChoices : undefined;
  const allowedChoices =
    summary.allowedChoices && summary.allowedChoices.length > 0
      ? summary.allowedChoices
      : offered && offered.length > 0
        ? offered.map((choice) => choice.normalizedChoice)
        : [];
  return {
    approvalId: summary.approvalId,
    connectionId: summary.connectionId,
    seatId: summary.seatId,
    childId: null,
    daemonEpoch: summary.daemonEpoch,
    connGen: summary.connGen,
    nativeRequestId: "",
    threadId: null,
    turnId: null,
    itemId: null,
    title: summary.title,
    // Intentionally empty: the full canonical payload is only released via the authorized view.
    canonicalPayload: "",
    payloadByteLen: summary.payloadByteLen,
    canonicalActionDigest: summary.canonicalActionDigest,
    cwd: null,
    riskClass: summary.riskClass,
    // Never fabricated: only server-allowed choices (or offered choices when present).
    allowedChoices,
    ...(offered ? { offeredChoices: offered } : {}),
    ...(payload?.kind === "user_input_questions" ? { questions: payload.questions } : {}),
    ...(payload ? { requestPayload: payload } : {}),
    state: summary.decisionState,
    decisionState: summary.decisionState,
    chosen: null,
    decidedBy: null,
    createdAt,
    expiresAt: summary.expiresAt,
  };
}

function toSummaryOperation(seat: CompanionSeatSummary, remote: CompanionCampusSnapshot): OperationRecord | null {
  const turnId = seat.activeTurnId;
  if (!turnId) return null;
  return {
    opId: "",
    seatId: seat.seatId,
    clientRequestId: "",
    kind: "user_prompt",
    state: "accepted",
    harnessTurnId: turnId,
    daemonEpoch: remote.daemonEpoch,
    summary: null,
    createdAt: remote.generatedAt,
    terminalAt: null,
  };
}

function toRuntime(seat: CompanionSeatSummary, approvals: readonly ApprovalRecord[], remote: CompanionCampusSnapshot): SeatRuntimeSnapshot {
  const pending = approvals.filter((approval) => approval.seatId === seat.seatId);
  const activeOperation = toSummaryOperation(seat, remote);
  return {
    seatId: seat.seatId,
    // Unknown on this transport — never reported as live (`runtimeDetail: "summary"`).
    transport: "stopped",
    binding: "unbound",
    fence: {
      seatId: seat.seatId,
      connectionId: pending[0]?.connectionId,
      daemonEpoch: remote.daemonEpoch,
      connGen: pending[0]?.connGen ?? 0,
      harnessSessionId: null,
    },
    userPaused: seat.userPaused,
    activeOperation,
    pendingApprovals: pending,
    writerLease: null,
    authState: { kind: "unknown" },
    subagents: [],
    derivedAnimation: pending.length > 0 ? "awaiting_approval" : activeOperation ? "running_turn" : "idle_sleeping",
    updatedAt: remote.generatedAt,
  };
}

/** Normalize the scoped Companion snapshot into a renderable `CampusSnapshot`. */
export function adaptCompanionSnapshot(raw: CompanionCampusSnapshot): CampusSnapshot {
  const approvals = raw.pendingApprovals
    .filter((summary) => summary.decisionState === "pending")
    .map((summary) => toApprovalRecord(summary, raw.generatedAt));
  return {
    daemonEpoch: raw.daemonEpoch,
    schemaVersion: 0,
    tiles: [],
    objects: [],
    projects: raw.projects.map((project) => toPod(project, raw.generatedAt)),
    seats: raw.seats,
    runtimes: raw.seats.map((seat) => toRuntime(seat, approvals, raw)),
    generatedAt: raw.generatedAt,
  };
}
