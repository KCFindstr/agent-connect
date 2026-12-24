/**
 * The arcade's lazily loaded half (`loadArcadeRuntime`): match replay, the three game scenes and the
 * canvas painter. Nothing here loads until the first match shows.
 */
import type { ArcadeMatchScript } from "@acr/shared-types";

import {
  arcadeCueAt,
  matchDone,
  matchOutcomeAt,
  replayMatch,
  scoreAt,
  type ArcadePlayCue,
  type ArcadeReplay,
} from "./arcadeMatch";
import { ArcadeRectList, arcadeFrame, paintRects, type ArcadeGame } from "./arcadeScenes";

const REPLAY_CACHE_LIMIT = 8;
const replays = new Map<string, { script: ArcadeMatchScript; replay: ArcadeReplay }>();
const rects = new ArcadeRectList();

/** Replayed match for a script, cached by match id (a handful of machines at most). */
export function replayFor(script: ArcadeMatchScript): ArcadeReplay {
  const cached = replays.get(script.matchId);
  if (cached && cached.script === script) return cached.replay;
  const replay = replayMatch(script);
  replays.delete(script.matchId);
  replays.set(script.matchId, { script, replay });
  if (replays.size > REPLAY_CACHE_LIMIT) {
    const oldest = replays.keys().next().value;
    if (oldest !== undefined) replays.delete(oldest);
  }
  return replay;
}

/** Draw one frame of `script` at match second `t` onto a 96x72 context. */
export function drawArcade(ctx: CanvasRenderingContext2D, game: ArcadeGame, script: ArcadeMatchScript, t: number): void {
  arcadeFrame(game, replayFor(script), Math.max(0, t), script.bestBefore, rects);
  paintRects(ctx, rects);
}

/** Seconds into the match where the result screen shows the final score (Reduce Motion still). */
export function finalStillSeconds(script: ArcadeMatchScript): number {
  const replay = replayFor(script);
  return (replay.win ? 40 : replay.over + 0.8) + 0.6;
}

export function scoreOf(script: ArcadeMatchScript, t: number): number {
  return scoreAt(replayFor(script), t);
}

export function isDone(script: ArcadeMatchScript, t: number): boolean {
  return matchDone(replayFor(script), t);
}

export function cueOf(script: ArcadeMatchScript, t: number, out: ArcadePlayCue): ArcadePlayCue {
  return arcadeCueAt(replayFor(script), t, out);
}

export function outcomeOf(script: ArcadeMatchScript, t: number): "new_best" | "cleared" | "lost" | null {
  return matchOutcomeAt(replayFor(script), t, script.bestBefore);
}
