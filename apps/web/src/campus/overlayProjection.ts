/** Pure derivation of DOM overlay items (nameplates, bubbles, seals, arrows, badges, carpet tag) from the scene. */
import type { DerivedAnimationState, ProjectId, SeatId, SeatInstance, SeatRuntimeSnapshot } from "@acr/shared-types";

import { dedupeUsage, usageTotals, type FourLedgersSnapshot } from "../services";
import { isSeatActive, liveSessionContextFor, quotaForSeat } from "../stores/selectors";
import { monogramOf } from "../ui";
import { MAX_VISIBLE_SUBAGENTS } from "./constants";
import { seatAnimationState, type SceneIndex } from "./sceneModel";
import type {
  CampusSceneState,
  MentionSpotlightTarget,
  NameplateHoverStats,
  OverlayStateTone,
  ProjectTagOverlayItem,
  ProjectedOverlayItem,
} from "./types";

const TONE_BY_STATE: Readonly<Record<DerivedAnimationState, OverlayStateTone>> = {
  idle_sleeping: "sleeping",
  ready_hot: "ready",
  running_turn: "working",
  awaiting_approval: "alert",
};

export function overlayKey(kind: ProjectedOverlayItem["kind"], id: string): string {
  return `${kind}:${id}`;
}

/** Extract a safe trailing folder name from a host path (`null` when absent, e.g. on Companion). */
function safeRepoBasename(repoPath: string | null | undefined): string | null {
  if (!repoPath) return null;
  const trimmed = repoPath.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return null;
  // Bare Windows drive root (`C:`, `D:`) has no folder basename.
  if (/^[A-Za-z]:$/.test(trimmed)) return null;
  // Strip leading Windows drive-relative prefix (`C:relative` -> `relative`) while preserving POSIX colons.
  const normalized = /^[A-Za-z]:/.test(trimmed) ? trimmed.slice(2).replace(/^[\\/]+/, "") : trimmed;
  if (!normalized) return null;
  const parts = normalized.split(/[\\/]/).filter(Boolean);
  const last = parts[parts.length - 1]?.trim();
  if (!last || last === "." || last === "..") return null;
  return last;
}

/** Floating dossier card of the hovered Project Carpet: identity, telemetry, crew, approvals, and budget. */
function projectTagItem(index: SceneIndex, projectId: ProjectId): ProjectTagOverlayItem | null {
  const pod = index.podsById.get(projectId);
  if (!pod) return null;
  const workspace = index.snapshot?.projectWorkspaces?.find((item) => item.projectId === projectId) ?? null;
  // Scoped Companion snapshots use `schemaVersion: 0` with placeholder `transport: "stopped"`, so live counts are unknown.
  const liveTransportKnown = (index.snapshot?.schemaVersion ?? 0) > 0 || workspace !== null;
  const seats = index.seats.filter((seat) => seat.projectId === projectId);
  const activeSeatCount = liveTransportKnown
    ? seats.filter((seat) => isSeatActive(seat, index.runtimesBySeat.get(seat.seatId) ?? null)).length
    : null;
  const pendingApprovalCount = seats.reduce(
    (sum, seat) =>
      sum + (index.runtimesBySeat.get(seat.seatId)?.pendingApprovals.filter((approval) => approval.state === "pending").length ?? 0),
    0,
  );
  const seatSummaries = seats.map((seat) => ({
    seatId: seat.seatId,
    displayName: seat.displayName,
    stateTone: TONE_BY_STATE[seatAnimationState(index, seat.seatId)],
  }));
  return {
    kind: "project_tag",
    key: overlayKey("project_tag", projectId),
    projectId,
    name: pod.name,
    shapeGlyph: pod.shapeGlyph,
    accentColor: pod.accentColor,
    collaborationMode: pod.collaborationMode,
    gitBranch: workspace?.gitBranch ?? null,
    activeWorktreeCount: workspace ? workspace.activeWorktreeCount : null,
    repoBasename: safeRepoBasename(workspace?.repoPath ?? pod.repoPath),
    totalSeatCount: seats.length,
    activeSeatCount,
    seatSummaries,
    openQuestCount: workspace ? workspace.openQuestCount : null,
    pendingApprovalCount,
    spendTodayUsd: workspace ? workspace.spendTodayUsd : null,
    turnsThisHour: workspace ? workspace.turnsThisHour : null,
  };
}

function formatQuotaBucket(bucket: string): string {
  if (bucket === "5h" || bucket === "five_hour" || bucket.endsWith(":five_hour") || bucket.endsWith(":5h") || bucket.endsWith("-5h")) return "5h";
  if (bucket === "7d" || bucket === "seven_day" || bucket === "weekly" || bucket.endsWith(":seven_day") || bucket.endsWith("-weekly") || bucket.endsWith("-7d")) return "7d";
  return bucket;
}

/** Live telemetry summary shown only while the user hovers a character rig or its nameplate. */
function isRunningOperation(op: SeatRuntimeSnapshot["activeOperation"] | undefined): boolean {
  return op != null && (op.state === "dispatching" || op.state === "accepted" || op.state === "cancelling");
}

function buildHoverStats(
  seat: SeatInstance,
  allSeats: readonly SeatInstance[],
  runtime: SeatRuntimeSnapshot | undefined,
  state: DerivedAnimationState,
  ledgers: FourLedgersSnapshot | null,
  liveTimestampsKnown: boolean,
): NameplateHoverStats {
  const pendingApprovals = (runtime?.pendingApprovals ?? []).filter((approval) => approval.state === "pending");
  const earliestApproval = pendingApprovals.reduce<string | null>(
    (earliest, approval) => (earliest === null || approval.createdAt < earliest ? approval.createdAt : earliest),
    null,
  );
  // Companion summary snapshots (`schemaVersion === 0`) synthesize `createdAt`/`updatedAt` from `generatedAt`; omit elapsed timers there.
  const sinceIso = !liveTimestampsKnown
    ? null
    : state === "running_turn"
      ? (runtime?.activeOperation?.createdAt ?? runtime?.updatedAt ?? null)
      : state === "awaiting_approval"
        ? (earliestApproval ?? runtime?.updatedAt ?? null)
        : (runtime?.updatedAt ?? null);

  const quotaMatch = quotaForSeat(ledgers, seat, allSeats);
  const quota =
    quotaMatch.kind === "matched"
      ? (() => {
          const rec = quotaMatch.record;
          const validUtil =
            rec.confidence !== "unavailable" &&
            rec.utilization !== null &&
            Number.isFinite(rec.utilization) &&
            rec.utilization >= 0 &&
            rec.utilization <= 1;
          return {
            bucket: formatQuotaBucket(rec.limitBucket),
            remainingPct: validUtil ? Math.max(0, Math.min(100, Math.round((1 - (rec.utilization as number)) * 100))) : null,
            resetsAt: rec.resetsAt,
            observedAt: rec.observedAt ?? null,
            confidence: validUtil ? rec.confidence : "unavailable",
          };
        })()
      : null;

  // Require a connected, bound live lead-session fence before projecting context so stopped/unbound seats and Companion never show stale context.
  const ctx = liveSessionContextFor(ledgers, seat.seatId, runtime);
  const validContext =
    ctx !== null &&
    Number.isFinite(ctx.contextTokensUsed) &&
    ctx.contextTokensUsed >= 0 &&
    Number.isFinite(ctx.contextWindowLimit) &&
    ctx.contextWindowLimit > 0;
  const context = validContext
    ? {
        used: ctx.contextTokensUsed,
        limit: ctx.contextWindowLimit,
        fillPct: Math.min(100, Math.max(0, Math.round((ctx.contextTokensUsed / ctx.contextWindowLimit) * 100))),
      }
    : null;

  const seatSamples = ledgers
    ? dedupeUsage(ledgers.usageSamples).filter((sample) => sample.seatId === seat.seatId)
    : [];
  const latestLeadSample = seatSamples.find((sample) => sample.childId === null && sample.modelSlug.trim().length > 0);
  const usage =
    seatSamples.length > 0
      ? (() => {
          const totals = usageTotals(seatSamples);
          const tokens = totals.input + totals.output;
          // Show cost only when every included sample carries a valid non-negative price (never misreport partial sums or `$0.00`).
          const costUsd = totals.unpriced === 0 && Number.isFinite(totals.costUsd) && totals.costUsd >= 0 ? totals.costUsd : null;
          return tokens > 0 || costUsd !== null ? { tokens, costUsd } : null;
        })()
      : null;

  return {
    modelSlug: latestLeadSample?.modelSlug ?? seat.modelSlug,
    paused: seat.userPaused,
    sinceIso,
    activeSummary:
      state === "running_turn" && isRunningOperation(runtime?.activeOperation)
        ? (runtime?.activeOperation?.summary ?? null)
        : null,
    quota,
    context,
    usage,
    subagentCount: runtime?.subagents.length ?? 0,
  };
}

export function buildOverlayItems(
  index: SceneIndex,
  scene: CampusSceneState,
  mention: MentionSpotlightTarget | null,
  hoveredPodId: ProjectId | null,
  hoveredSeatId: SeatId | null = null,
): ProjectedOverlayItem[] {
  const items: ProjectedOverlayItem[] = [];
  const { selection, activityHints } = scene;
  const ledgers = scene.ledgers ?? null;
  const liveTimestampsKnown = (index.snapshot?.schemaVersion ?? 0) > 0;
  for (const seat of index.seats) {
    const runtime = index.runtimesBySeat.get(seat.seatId);
    const state = seatAnimationState(index, seat.seatId);
    const pod = index.podsById.get(seat.projectId);
    const station = seat.seatObjectId ? index.objectsById.get(seat.seatObjectId) : undefined;
    const hovered = hoveredSeatId === seat.seatId;

    items.push({
      kind: "nameplate",
      key: overlayKey("nameplate", seat.seatId),
      seatId: seat.seatId,
      displayName: seat.displayName,
      isLead: seat.seatRole === "lead",
      roleMonogram: seat.roleMonogram ?? monogramOf(seat.displayName),
      podShapeGlyph: pod?.shapeGlyph ?? null,
      podAccentColor: pod?.accentColor ?? null,
      stateTone: TONE_BY_STATE[state],
      selected: selection.seatId === seat.seatId,
      hovered,
      hoverStats: hovered ? buildHoverStats(seat, index.seats, runtime, state, ledgers, liveTimestampsKnown) : null,
    });

    const hint = activityHints[seat.seatId];
    const op = runtime?.activeOperation;
    const activeTurnRunning = state === "running_turn" && (op == null || isRunningOperation(op));
    if (hint || activeTurnRunning) {
      items.push({
        kind: "bubble",
        key: overlayKey("bubble", seat.seatId),
        seatId: seat.seatId,
        text: hint?.text ?? (isRunningOperation(op) ? (op?.summary ?? "") : ""),
        toolLabel: hint?.speech ? null : (hint?.toolLabel ?? runtime?.subagents.find((s) => s.activeTool)?.activeTool ?? null),
        stationKind: station?.kind ?? null,
        objectId: station?.id ?? null,
        previewLines: hint?.previewLines ?? [],
        speech: hint?.speech ?? null,
        thinking: !hint?.speech && hint?.thinking === true,
      });
    }

    const pendingCount = runtime?.pendingApprovals.length ?? 0;
    if (pendingCount > 0) {
      items.push({
        kind: "approval_seal",
        key: overlayKey("approval_seal", seat.seatId),
        seatId: seat.seatId,
        count: pendingCount,
        displayName: seat.displayName,
      });
    }

    for (const child of (runtime?.subagents ?? []).slice(0, MAX_VISIBLE_SUBAGENTS)) {
      items.push({
        kind: "subagent_badge",
        key: overlayKey("subagent_badge", `${seat.seatId}/${child.childId}`),
        seatId: seat.seatId,
        childId: child.childId,
        nickname: child.nickname,
        roleLabel: child.roleLabel,
        pendingApprovalCount: child.pendingApprovalCount,
        selected: selection.subagent?.parentSeatId === seat.seatId && selection.subagent.childId === child.childId,
      });
    }
  }

  const mentioned = mention ? index.seatsById.get(mention.seatId) : undefined;
  if (mentioned) {
    items.push({
      kind: "edge_arrow",
      key: overlayKey("edge_arrow", mentioned.seatId),
      seatId: mentioned.seatId,
      displayName: mentioned.displayName,
      family: mentioned.canonicalModelFamily || mentioned.modelSlug,
    });
  }

  const tag = hoveredPodId ? projectTagItem(index, hoveredPodId) : null;
  if (tag) items.push(tag);
  return items;
}

/** `OverlayApprovalSeal` button footprint (`size-9`, `-translate-x-1/2 -translate-y-full`, plus count bubble margin). */
export const APPROVAL_SEAL_HALF_W_PX = 20;
export const APPROVAL_SEAL_HEIGHT_PX = 40;
const APPROVAL_SEAL_GUTTER_PX = 4;

export interface ApprovalSealPlacementInput {
  headScreen: { x: number; y: number };
  midScreen: { x: number; y: number } | null;
  viewport: { width: number; height: number };
  rightInsetPx: number;
  /** Screen side of the raised hand, which the seal must not cover. */
  raisedHandSide?: 1 | -1;
  isPointOccluded: (sx: number, sy: number) => boolean;
}

/**
 * Resolve an in-bounds, reachable screen anchor for a lead's `OverlayApprovalSeal`:
 * 1. Lead visibility uses multi-sample head + upper-torso checks (hide only when both are occluded
 *    or the lead is outside the usable viewport left of the Inspector drawer).
 * 2. Every candidate (beside the head away from the raised hand, beside it, then above) must fit the FULL 36 px button box
 *    strictly inside `[0, viewport.width - rightInsetPx] × [0, viewport.height]`.
 * 3. Prefer the first fitting & unoccluded candidate, else the first fitting candidate, else clamp
 *    strictly inside the usable viewport so an urgent approval CTA on a visible lead is never clipped.
 */
export function resolveApprovalSealAnchor(input: ApprovalSealPlacementInput): { x: number; y: number } | null {
  const { headScreen: p, midScreen, viewport, rightInsetPx, raisedHandSide = -1, isPointOccluded } = input;
  const usableWidth = Math.max(0, viewport.width - Math.max(0, rightInsetPx));
  const minX = APPROVAL_SEAL_HALF_W_PX + APPROVAL_SEAL_GUTTER_PX;
  const maxX = usableWidth - APPROVAL_SEAL_HALF_W_PX - APPROVAL_SEAL_GUTTER_PX;
  const minY = APPROVAL_SEAL_HEIGHT_PX + APPROVAL_SEAL_GUTTER_PX;
  const maxY = viewport.height - APPROVAL_SEAL_GUTTER_PX;
  if (minX > maxX || minY > maxY) return null;

  // Determine lead visibility from BOTH head and upper-torso samples inside the usable viewport
  // (e.g. a torso at y=+35 remains visible even when the head extends above the top edge at y=-30).
  const inUsableView = (pt: { x: number; y: number }): boolean =>
    pt.x >= 0 && pt.x <= usableWidth && pt.y >= 0 && pt.y <= viewport.height;
  const headVisible = inUsableView(p) && !isPointOccluded(p.x, p.y + 4);
  const bodyVisible = midScreen !== null && inUsableView(midScreen) && !isPointOccluded(midScreen.x, midScreen.y);
  if (!headVisible && !bodyVisible) return null;

  const fitsFullButton = (cx: number, cy: number): boolean => cx >= minX && cx <= maxX && cy >= minY && cy <= maxY;
  const candidates: ReadonlyArray<readonly [number, number]> = [
    [-38 * raisedHandSide, 34],
    [38 * raisedHandSide, 34],
    [0, -14],
  ];
  let fallbackFitting: { x: number; y: number } | null = null;
  for (const [dx, dy] of candidates) {
    const cx = Math.round(p.x + dx);
    const cy = Math.round(p.y + dy);
    if (!fitsFullButton(cx, cy)) continue;
    if (!fallbackFitting) fallbackFitting = { x: cx, y: cy };
    if (!isPointOccluded(cx, cy - 18)) return { x: cx, y: cy };
  }
  if (fallbackFitting) return fallbackFitting;

  // Lead is visible near an edge/corner where all 3 nominal offsets clip: clamp candidate offsets
  // strictly inside usable bounds and pick the first unoccluded position (else the first clamped one).
  const clampPoint = (cx: number, cy: number): { x: number; y: number } => ({
    x: Math.round(Math.min(maxX, Math.max(minX, cx))),
    y: Math.round(Math.min(maxY, Math.max(minY, cy))),
  });
  let fallbackClamped: { x: number; y: number } | null = null;
  for (const [dx, dy] of candidates) {
    const clamped = clampPoint(p.x + dx, p.y + dy);
    if (!fallbackClamped) fallbackClamped = clamped;
    if (!isPointOccluded(clamped.x, clamped.y - 18)) return clamped;
  }
  return fallbackClamped ?? clampPoint(p.x, p.y - 14);
}
