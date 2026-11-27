/** Pure derivation of DOM overlay items (nameplates, bubbles, seals, arrows, badges, carpet tag) from the scene. */
import type { DerivedAnimationState, ProjectId } from "@acr/shared-types";

import { isSeatActive } from "../stores/selectors";
import { monogramOf } from "../ui";
import { MAX_VISIBLE_SUBAGENTS } from "./constants";
import { seatAnimationState, type SceneIndex } from "./sceneModel";
import type {
  CampusSceneState,
  MentionSpotlightTarget,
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
    maxSpendUsdPerDay: pod.maxSpendUsdPerDay ?? null,
    turnsThisHour: workspace ? workspace.turnsThisHour : null,
    maxTurnsPerHour: pod.maxTurnsPerHour ?? null,
  };
}

export function buildOverlayItems(
  index: SceneIndex,
  scene: CampusSceneState,
  mention: MentionSpotlightTarget | null,
  hoveredPodId: ProjectId | null,
): ProjectedOverlayItem[] {
  const items: ProjectedOverlayItem[] = [];
  const { selection, activityHints } = scene;
  for (const seat of index.seats) {
    const runtime = index.runtimesBySeat.get(seat.seatId);
    const state = seatAnimationState(index, seat.seatId);
    const pod = index.podsById.get(seat.projectId);
    const station = seat.seatObjectId ? index.objectsById.get(seat.seatObjectId) : undefined;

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
    });

    const hint = activityHints[seat.seatId];
    if (hint || state === "running_turn") {
      items.push({
        kind: "bubble",
        key: overlayKey("bubble", seat.seatId),
        seatId: seat.seatId,
        text: hint?.text ?? runtime?.activeOperation?.summary ?? "",
        toolLabel: hint?.toolLabel ?? runtime?.subagents.find((s) => s.activeTool)?.activeTool ?? null,
        stationKind: station?.kind ?? null,
        objectId: station?.id ?? null,
        previewLines: hint?.previewLines ?? [],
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
