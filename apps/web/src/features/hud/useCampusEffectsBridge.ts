/** Drains the store's paper-airplane & celebration queues into the PixiJS campus engine. */
import type { RefObject } from "react";
import { useEffect } from "react";

import type { CampusCanvasHandle } from "../../campus";
import { useGuildStore } from "../../stores";

export function useCampusEffectsBridge(canvasRef: RefObject<CampusCanvasHandle | null>): void {
  useEffect(() => {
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
    return useGuildStore.subscribe((state, previous) => {
      if (state.pendingPaperAirplanes !== previous.pendingPaperAirplanes || state.pendingCelebrations !== previous.pendingCelebrations) drain();
    });
  }, [canvasRef]);
}
