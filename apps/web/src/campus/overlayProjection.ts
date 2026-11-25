/** Pure derivation of DOM overlay items (nameplates, bubbles, seals, arrows, badges) from the scene. */
import type { DerivedAnimationState } from "@agc/shared-types";

import { monogramOf } from "../ui";
import { MAX_VISIBLE_SUBAGENTS } from "./constants";
import { seatAnimationState, type SceneIndex } from "./sceneModel";
import type {
  CampusSceneState,
  MentionSpotlightTarget,
  OverlayStateTone,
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

export function buildOverlayItems(
  index: SceneIndex,
  scene: CampusSceneState,
  mention: MentionSpotlightTarget | null,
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
  return items;
}
