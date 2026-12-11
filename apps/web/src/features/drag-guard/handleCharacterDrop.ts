/**
 * Two-Layer Drag Guard, layer 2. Layer 1 is the campus engine's station compatibility highlight;
 * here a seat dropped on a station of its own pod (or shared furniture outside any rug) is
 * re-seated directly, while a drop onto another pod's station OR bare carpet asks how to move
 * (summary fork vs. summon a new seat).
 */
import type { CharacterDropResult } from "../../campus";
import { translateCurrent } from "../../i18n";
import { findSeat, useGuildStore, useUiStore } from "../../stores";
import { pushToast } from "../../ui";

export function handleCharacterDrop(drop: CharacterDropResult): void {
  const seatId = drop.source.kind === "campus" ? drop.source.seatId : drop.source.payload.seatId;
  if (!seatId) return;
  if (drop.target.kind !== "station" && drop.target.kind !== "floor") return;
  const guild = useGuildStore.getState();
  const snapshot = guild.snapshot;
  const seat = findSeat(snapshot, seatId);
  if (!seat) return;

  if (drop.target.kind === "floor") {
    const targetProjectId = drop.target.projectId ?? null;
    if (!targetProjectId || targetProjectId === seat.projectId) return;
    if (!guild.capabilities.seatRelocation) {
      // Never fake a move the daemon will not persist (P1-09).
      pushToast({ tone: "warning", title: translateCurrent("errors.unsupported", { operation: translateCurrent("dragGuard.operation") }) });
      return;
    }
    if (!snapshot?.projects.some((pod) => pod.id === targetProjectId)) return;
    // Bare carpet drop targets the pod directly without a specific station (`targetObjectId: null`).
    useUiStore.getState().requestSeatMove({
      seatId: seat.seatId,
      targetProjectId,
      targetObjectId: null,
    });
    return;
  }

  if (!guild.capabilities.seatRelocation) {
    // Never fake a move the daemon will not persist (P1-09).
    pushToast({ tone: "warning", title: translateCurrent("errors.unsupported", { operation: translateCurrent("dragGuard.operation") }) });
    return;
  }
  const stationId = drop.target.objectId;
  const station = snapshot?.objects.find((object) => object.id === stationId);
  if (!station || station.id === seat.seatObjectId) return;

  const occupant = snapshot?.seats.find((candidate) => candidate.seatObjectId === station.id && candidate.seatId !== seat.seatId && candidate.lifecycleState !== "retired");
  if (occupant) {
    pushToast({ tone: "warning", title: translateCurrent("dragGuard.occupied", { name: occupant.displayName }) });
    return;
  }

  const targetProjectId = station.projectId ?? seat.projectId;
  if (targetProjectId === seat.projectId) {
    void guild.relocateSeat({ seatId: seat.seatId, targetProjectId, targetObjectId: station.id, strategy: "same_pod" });
    return;
  }
  useUiStore.getState().requestSeatMove({ seatId: seat.seatId, targetProjectId, targetObjectId: station.id });
}
