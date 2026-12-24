/**
 * Arcade screen budget (docs/design/guild-coin-economy.md, "Arcade > Budget"), as pure helpers:
 * - 96x72 px at 12 fps (8 on GPU Saver),
 * - at most 2 moving screens; the others show a still and the score,
 * - nothing drawn when hidden, covered or off screen, only a score label below 65% zoom,
 * - Reduce Motion shows a still and the final score,
 * - when the room falls behind its frame rate, the arcade stills first.
 */
import type { GraphicsQuality, GuildTheme } from "../../ui/lib/theme";
import type { ArcadeGame } from "./arcadeScenes";

export const ARCADE_FPS = 12;
export const ARCADE_FPS_GPU_SAVER = 8;
export const MAX_MOVING_ARCADE_SCREENS = 2;
/** Below this camera zoom a screen shrinks to its score label. */
export const ARCADE_LABEL_ZOOM = 0.65;
/** Stills redraw this often so their score stays current. */
export const ARCADE_STILL_REFRESH_MS = 1000;

/** What one arcade screen draws this frame. */
export type ArcadeScreenMode = "off" | "label" | "still" | "live";

export interface ArcadeScreenCandidate {
  objectId: string;
  /** The machine has a match (or a short cancelled note) to show. */
  active: boolean;
  /** The screen's anchor is on screen and not covered. */
  visible: boolean;
  /** Squared CSS px distance from the viewport centre (nearest screens move first). */
  centerDistSq: number;
}

export interface ArcadeBudgetContext {
  zoom: number;
  reduceMotion: boolean;
  /** The room is behind its frame rate. */
  lagging: boolean;
  /** Window hidden or the canvas covered. */
  hidden: boolean;
}

export function arcadeFpsFor(quality: GraphicsQuality): number {
  return quality === "eco" ? ARCADE_FPS_GPU_SAVER : ARCADE_FPS;
}

export function arcadeGameForTheme(theme: GuildTheme): ArcadeGame {
  switch (theme) {
    case "cyberpunk":
      return "drift";
    case "fantasy":
      return "harp";
    case "modern":
      return "rescue";
  }
}

/** Mode per screen; candidates are not mutated. */
export function selectArcadeModes(
  candidates: readonly ArcadeScreenCandidate[],
  ctx: ArcadeBudgetContext,
  out: Map<string, ArcadeScreenMode> = new Map(),
): Map<string, ArcadeScreenMode> {
  out.clear();
  const movable: ArcadeScreenCandidate[] = [];
  for (const screen of candidates) {
    if (ctx.hidden || !screen.active || !screen.visible) {
      out.set(screen.objectId, "off");
      continue;
    }
    if (ctx.zoom < ARCADE_LABEL_ZOOM) {
      out.set(screen.objectId, "label");
      continue;
    }
    if (ctx.reduceMotion || ctx.lagging) {
      out.set(screen.objectId, "still");
      continue;
    }
    movable.push(screen);
  }
  movable.sort((a, b) => a.centerDistSq - b.centerDistSq || (a.objectId < b.objectId ? -1 : 1));
  movable.forEach((screen, index) => out.set(screen.objectId, index < MAX_MOVING_ARCADE_SCREENS ? "live" : "still"));
  return out;
}

/**
 * Watches whether the room keeps up with its target frame rate. Lagging starts after a sustained run
 * of late frames and clears with hysteresis, so a single hitch never flips the arcade.
 */
export class FrameLagMonitor {
  private ratio = 1;
  private lagging = false;

  get isLagging(): boolean {
    return this.lagging;
  }

  /** One rendered frame: `elapsedMs` since the previous one at `targetFps`. Returns `isLagging`. */
  sample(elapsedMs: number, targetFps: number): boolean {
    if (!(targetFps > 0) || !(elapsedMs > 0) || elapsedMs > 1000) return this.lagging;
    const expected = 1000 / targetFps;
    const r = Math.min(4, elapsedMs / expected);
    this.ratio += (r - this.ratio) * 0.08;
    if (!this.lagging && this.ratio > 1.4) this.lagging = true;
    else if (this.lagging && this.ratio < 1.15) this.lagging = false;
    return this.lagging;
  }

  reset(): void {
    this.ratio = 1;
    this.lagging = false;
  }
}
