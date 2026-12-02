/**
 * Drains the store's paper-airplane, celebration, and cancelled cross-pod drag notices into the 3D
 * campus engine, syncs the opt-in ambient soundscape with theme & lighting mood, and plays subtle
 * tactile micro-SFX for build placements, rotations, and seat drag drops.
 */
import type { RefObject } from "react";
import { useEffect } from "react";

import type { CampusCanvasHandle } from "../../campus";
import { disposeAmbientAudio, syncAmbientScene } from "../../services/ambientAudio";
import { disposeChimes, getChimeConfig, playChime } from "../../services/audioChimes";
import { useGuildStore, useUiStore } from "../../stores";

export function useCampusEffectsBridge(canvasRef: RefObject<CampusCanvasHandle | null>): void {
  useEffect(() => {
    let hasUserInteracted =
      typeof navigator !== "undefined" &&
      Boolean((navigator as { userActivation?: { hasBeenActive?: boolean } }).userActivation?.hasBeenActive);

    const markInteracted = (): void => {
      hasUserInteracted = true;
      window.removeEventListener("pointerdown", markInteracted, true);
      window.removeEventListener("keydown", markInteracted, true);
    };
    if (!hasUserInteracted && typeof window !== "undefined") {
      window.addEventListener("pointerdown", markInteracted, { capture: true, passive: true });
      window.addEventListener("keydown", markInteracted, { capture: true, passive: true });
    }

    const playTactileSfx = (kind: "build_place" | "build_rotate" | "drag_drop"): void => {
      if (!hasUserInteracted) return;
      const cfg = getChimeConfig();
      if (cfg.muted || cfg.volume <= 0) return;
      playChime(kind);
    };

    const drain = (): void => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const { pendingPaperAirplanes, pendingCelebrations, consumePaperAirplanes, consumeCelebrations } = useGuildStore.getState();
      if (pendingPaperAirplanes.length > 0) {
        for (const plane of consumePaperAirplanes()) canvas.launchPaperAirplane(plane.fromSeatId, plane.toSeatId);
      }
      if (pendingCelebrations.length > 0) {
        for (const seatId of consumeCelebrations()) canvas.triggerCelebration(seatId);
      }
    };
    drain();

    const initialUi = useUiStore.getState();
    syncAmbientScene(initialUi.guildTheme, initialUi.lightingMood);

    const unsubGuild = useGuildStore.subscribe((state, previous) => {
      if (state.pendingPaperAirplanes !== previous.pendingPaperAirplanes || state.pendingCelebrations !== previous.pendingCelebrations) drain();

      // Tactile Build Mode micro-SFX strictly on locally committed build history entries.
      if (state.buildHistory.length > previous.buildHistory.length) {
        const latest = state.buildHistory[state.buildHistory.length - 1];
        if (latest) {
          const { edit } = latest;
          if (edit.kind === "move_object") {
            const priorObject = previous.snapshot?.objects.find((obj) => obj.id === edit.objectId);
            const rotatedInPlace = priorObject !== undefined && priorObject.gx === edit.gx && priorObject.gz === edit.gz && priorObject.rot !== edit.rot;
            playTactileSfx(rotatedInPlace ? "build_rotate" : "build_place");
          } else if (edit.kind === "place_object" || edit.kind === "set_tile" || edit.kind === "batch") {
            playTactileSfx("build_place");
          }
        }
      }
    });

    const unsubUi = useUiStore.subscribe((state, previous) => {
      if (state.guildTheme !== previous.guildTheme || state.lightingMood !== previous.lightingMood) {
        syncAmbientScene(state.guildTheme, state.lightingMood);
      }

      if (
        state.buildDraft &&
        previous.buildDraft &&
        state.buildDraft.assetId === previous.buildDraft.assetId &&
        state.buildDraft.rot !== previous.buildDraft.rot
      ) {
        playTactileSfx("build_rotate");
      }

      if (state.seatMoveRequest && state.seatMoveRequest !== previous.seatMoveRequest) {
        playTactileSfx("drag_drop");
      }

      if (state.seatMoveCancelled && state.seatMoveCancelled !== previous.seatMoveCancelled) {
        canvasRef.current?.restoreSeatHome(state.seatMoveCancelled.seatId);
        playTactileSfx("drag_drop");
      }
    });

    return () => {
      if (typeof window !== "undefined") {
        window.removeEventListener("pointerdown", markInteracted, true);
        window.removeEventListener("keydown", markInteracted, true);
      }
      unsubGuild();
      unsubUi();
      disposeChimes();
      disposeAmbientAudio();
    };
  }, [canvasRef]);
}
