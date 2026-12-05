/**
 * Drains the store's paper-airplane, celebration, and cancelled cross-pod drag notices into the 3D
 * campus engine, syncs the opt-in ambient soundscape with theme & lighting mood, and plays subtle
 * tactile micro-SFX for build placements, rotations, and seat drag drops.
 */
import type { RefObject } from "react";
import { useEffect } from "react";

import type { CampusCanvasHandle } from "../../campus";
import { disposeAmbientAudio, syncAmbientScene } from "../../services/ambientAudio";
import { disposeChimes, getChimeConfig } from "../../services/audioChimes";
import { playBuildSound, useAgentPresence, useGuildStore, useUiStore } from "../../stores";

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
      playBuildSound(kind);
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

    // Speech, emotes and walks the agents asked for through `acr_world`.
    const drainAgentActions = (): void => {
      const canvas = canvasRef.current;
      if (!canvas || useAgentPresence.getState().queue.length === 0) return;
      for (const action of useAgentPresence.getState().takeActions()) canvas.dispatch({ kind: "seat_action", action });
    };
    drainAgentActions();
    const unsubPresence = useAgentPresence.subscribe((state, previous) => {
      if (state.queue !== previous.queue) drainAgentActions();
    });

    const initialUi = useUiStore.getState();
    syncAmbientScene(initialUi.guildTheme, initialUi.lightingMood);

    const unsubGuild = useGuildStore.subscribe((state, previous) => {
      if (state.pendingPaperAirplanes !== previous.pendingPaperAirplanes || state.pendingCelebrations !== previous.pendingCelebrations) drain();

      // Build Mode micro-SFX play when a room edit shows, which is before the daemon answers.
      if (state.buildSfx && state.buildSfx !== previous.buildSfx) playTactileSfx(state.buildSfx.kind);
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
      unsubPresence();
      unsubUi();
      disposeChimes();
      disposeAmbientAudio();
    };
  }, [canvasRef]);
}
