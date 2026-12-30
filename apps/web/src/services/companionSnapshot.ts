/**
 * Adapts the scope-filtered Companion snapshot (no host paths, no full payloads, P1-13) into the
 * `CampusSnapshot` shape the UI renders using only server-provided data:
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
  TownObject,
  TownTile,
} from "@acr/shared-types";

/** Lay an updated summary over the cached pod: host-only fields (`repoPath`, trust hash, `createdAt`) stay as cached. */
export function mergeCompanionProject(cached: ProjectPod, summary: CompanionProjectSummary): ProjectPod {
  return {
    ...cached,
    id: summary.id,
    defaultApprovalMode: summary.defaultApprovalMode,
    trusted: summary.trusted,
    name: summary.name,
    accentColor: summary.accentColor,
    shapeGlyph: summary.shapeGlyph,
    collaborationMode: summary.collaborationMode,
    agentWakes: summary.agentWakes,
    agentTurnsPerMinute: summary.agentTurnsPerMinute,
    useWorktrees: summary.useWorktrees,
    defaultAutonomyMode: summary.defaultAutonomyMode ?? null,
    wakeDebounceSeconds: summary.wakeDebounceSeconds ?? null,
    maxConcurrentTurns: summary.maxConcurrentTurns ?? null,
    coordinatorSeatId: summary.coordinatorSeatId,
    policyRevision: summary.policyRevision,
  };
}

/** A scoped summary as a renderable pod: the host repository path is never sent to a remote device (P1-13). */
export function toCompanionPod(summary: CompanionProjectSummary, createdAt: string): ProjectPod {
  return {
    id: summary.id,
    defaultApprovalMode: summary.defaultApprovalMode,
    trusted: summary.trusted,
    name: summary.name,
    repoPath: null,
    repoTrustHash: null,
    agentWakes: summary.agentWakes,
    agentTurnsPerMinute: summary.agentTurnsPerMinute,
    useWorktrees: summary.useWorktrees,
    defaultAutonomyMode: summary.defaultAutonomyMode ?? null,
    wakeDebounceSeconds: summary.wakeDebounceSeconds ?? null,
    maxConcurrentTurns: summary.maxConcurrentTurns ?? null,
    defaultModels: {},
    accentColor: summary.accentColor,
    shapeGlyph: summary.shapeGlyph,
    collaborationMode: summary.collaborationMode,
    coordinatorSeatId: summary.coordinatorSeatId,
    whiteboardObjectId: null,
    policyRevision: summary.policyRevision,
    orphanedAt: null,
    createdAt,
  };
}

/** Synthesize scope-filtered `rug_pod` objects from `summary.rugBounds` so live Pocket renders interactive carpets. */
function companionCarpetObjects(projects: readonly CompanionProjectSummary[]): TownObject[] {
  const rugs: TownObject[] = [];
  for (const project of projects) {
    const b = project.rugBounds;
    if (!b) continue;
    rugs.push({
      id: `companion-rug:${project.id}`,
      kind: "rug_pod",
      assetId: "rug_pod",
      gx: b.gx,
      gz: b.gz,
      rot: 0,
      projectId: project.id,
      metadata: { w: b.w, h: b.h },
    });
  }
  return rugs;
}

/** Hard ceiling on synthesized Companion floor tiles so distant rug coordinates never OOM the tab (P1 #1). */
const MAX_COMPANION_FLOOR_TILES = 4096;
const COMPANION_RUG_PADDING = 1;

/**
 * Emit bounded, deduplicated floor tile patches strictly around each scoped carpet instead of
 * filling the rectangle from `(0, 0)` (a 2×2 rug at `(500, 500)` emits 16 tiles, not 253,009).
 */
function companionFloorTiles(rugs: readonly TownObject[]): TownTile[] {
  if (rugs.length === 0) return [];
  const seen = new Set<string>();
  const tiles: TownTile[] = [];
  for (const rug of rugs) {
    const w = typeof rug.metadata.w === "number" && Number.isInteger(rug.metadata.w) ? Math.min(32, Math.max(1, rug.metadata.w)) : 4;
    const h = typeof rug.metadata.h === "number" && Number.isInteger(rug.metadata.h) ? Math.min(32, Math.max(1, rug.metadata.h)) : 4;
    const minGx = rug.gx - COMPANION_RUG_PADDING;
    const minGz = rug.gz - COMPANION_RUG_PADDING;
    const maxGx = rug.gx + w + COMPANION_RUG_PADDING;
    const maxGz = rug.gz + h + COMPANION_RUG_PADDING;
    for (let gx = minGx; gx < maxGx; gx += 1) {
      for (let gz = minGz; gz < maxGz; gz += 1) {
        if (tiles.length >= MAX_COMPANION_FLOOR_TILES) return tiles;
        const key = `${gx},${gz}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const border = gx === minGx || gx === maxGx - 1 || gz === minGz || gz === maxGz - 1;
        tiles.push({ gx, gz, tileKind: border ? "tile_stone" : "tile_wood", variant: null });
      }
    }
  }
  return tiles;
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

/** Prefix identifying synthetic summary-only operations adapted from `CompanionSeatSummary.activeTurnId`. */
export const SUMMARY_OP_ID_PREFIX = "summary-turn:";

export function isSummaryOperation(operation: Pick<OperationRecord, "opId">): boolean {
  return operation.opId.startsWith(SUMMARY_OP_ID_PREFIX);
}

function toSummaryOperation(seat: CompanionSeatSummary, remote: CompanionCampusSnapshot): OperationRecord | null {
  const turnId = seat.activeTurnId?.trim();
  if (!turnId) return null;
  const childPrefix = `child:${seat.seatId}:`;
  const threadKey = seat.liveTurnThreadKey?.trim() ?? "";
  const targetThread =
    threadKey.startsWith(childPrefix) && threadKey.length > childPrefix.length
      ? ({ kind: "child", childId: threadKey.slice(childPrefix.length), nativeThreadId: null } as const)
      : undefined;
  return {
    opId: `${SUMMARY_OP_ID_PREFIX}${seat.seatId}:${turnId}`,
    seatId: seat.seatId,
    clientRequestId: "",
    kind: seat.liveTurnKind ?? "user_prompt",
    ...(targetThread ? { targetThread } : {}),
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
    // This transport reports summary runtime details (`runtimeDetail: "summary"`).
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
    promptOptions: seat.promptOptions ?? null,
    modelChange: seat.modelChange ?? "next_turn",
    activeTaskList: seat.activeTaskList ?? null,
    backgroundTasks: seat.backgroundTasks ?? [],
    activeOperation,
    pendingApprovals: pending,
    writerLease: null,
    authState: { kind: "unknown" },
    subagents: [],
    derivedAnimation: pending.length > 0 ? "awaiting_approval" : activeOperation ? "running_turn" : "idle_sleeping",
    updatedAt: remote.generatedAt,
    workspace: seat.workspace ? {
      kind: seat.workspace.kind,
      displayPath: null,
      branch: seat.workspace.branch,
    } : null,
    lastTurnAt: seat.lastTurnAt ?? null,
    lastPromptAt: seat.lastPromptAt ?? null,
    nextScheduledWakeAt: seat.nextScheduledWakeAt ?? null,
    quotaResume: seat.quotaResume ?? null,
    cliRestartPending: seat.cliRestartPending ?? false,
  };
}

/** Normalize the scoped Companion snapshot into a renderable `CampusSnapshot`. */
export function adaptCompanionSnapshot(raw: CompanionCampusSnapshot): CampusSnapshot {
  if (raw.desktopAccess === true && raw.fullSnapshot) {
    if (!raw.fullSnapshot.storeId && raw.storeId) {
      return { ...raw.fullSnapshot, storeId: raw.storeId };
    }
    return raw.fullSnapshot;
  }
  const approvals = raw.pendingApprovals
    .filter((summary) => summary.decisionState === "pending")
    .map((summary) => toApprovalRecord(summary, raw.generatedAt));
  const objects = companionCarpetObjects(raw.projects);
  return {
    daemonEpoch: raw.daemonEpoch,
    schemaVersion: 0,
    ...(raw.storeId ? { storeId: raw.storeId } : {}),
    tiles: companionFloorTiles(objects),
    objects,
    projects: raw.projects.map((project) => toCompanionPod(project, raw.generatedAt)),
    seats: raw.seats,
    runtimes: raw.seats.map((seat) => toRuntime(seat, approvals, raw)),
    generatedAt: raw.generatedAt,
  };
}
