/**
 * One live-state vocabulary for a seat (or one of its children) across the Inspector chrome and the
 * Project Showcase roster. A summary-only transport cannot tell napping from ready, so that case is
 * reported as unknown instead of being guessed.
 */
import type { SeatInstance, SeatRuntimeSnapshot, SubagentSummary } from "@acr/shared-types";

import type { TranslationKey } from "../../i18n";
import type { ToneName } from "../../ui";

export type SeatLiveState = "running" | "waiting_approval" | "sleeping" | "paused" | "idle" | "unknown";

export const SEAT_LIVE_STATE_DOT: Readonly<Record<SeatLiveState, string>> = {
  running: "bg-sky",
  waiting_approval: "bg-rose animate-pcr-pulse-halo",
  sleeping: "bg-lavender",
  paused: "bg-amber",
  idle: "bg-mint",
  unknown: "bg-ink-muted",
};

export const SEAT_LIVE_STATE_TONE: Readonly<Record<SeatLiveState, ToneName>> = {
  running: "sky",
  waiting_approval: "rose",
  sleeping: "lavender",
  paused: "gold",
  idle: "mint",
  unknown: "neutral",
};

export const SEAT_LIVE_STATE_LABEL: Readonly<Record<SeatLiveState, TranslationKey>> = {
  running: "campus.state.running_turn",
  waiting_approval: "campus.state.awaiting_approval",
  sleeping: "campus.state.idle_sleeping",
  paused: "seat.paused",
  idle: "campus.state.ready_hot",
  unknown: "pocket.runtimeUnknown",
};

export function seatLiveState(
  seat: SeatInstance,
  runtime: SeatRuntimeSnapshot | null,
  child: SubagentSummary | null,
  fullDetail: boolean,
): SeatLiveState {
  if (child) return child.pendingApprovalCount > 0 ? "waiting_approval" : "running";
  const animation = runtime?.derivedAnimation ?? "idle_sleeping";
  if (animation === "awaiting_approval") return "waiting_approval";
  if (animation === "running_turn") return "running";
  if (seat.userPaused) return "paused";
  if (seat.userAsleep) return "sleeping";
  if (!fullDetail) return "unknown";
  return animation === "ready_hot" ? "idle" : "sleeping";
}
