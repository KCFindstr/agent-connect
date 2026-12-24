/**
 * Arcade match model (docs/design/guild-coin-economy.md, "Arcade"), a faithful TypeScript port of the
 * agreed prototype's `makeMatch` and `hash`.
 *
 * The daemon generates every match (`acr_core::coins`, same `hash`) and sends only the beats as
 * `[secondsFromStart, hit]`. `replayMatch` rebuilds the prototype's beat objects (`n`, `combo`,
 * `hearts`, `score`) from the script with its `step` and `power`, so every window draws the same match.
 */
import type { ArcadePlayStyle, ArcadeMatchScript } from "@acr/shared-types";

/** Screen size (px) of the arcade canvas. */
export const ARCADE_W = 96;
export const ARCADE_H = 72;
/** Timeline (s): Ready until `T0`, streaks until `FIN`, finale until `END`, result until `LEN`. */
export const ARCADE_T0 = 3;
export const ARCADE_FIN = 28;
export const ARCADE_END = 40;
export const ARCADE_LEN = 45;

/** Risk per beat and streak length per multiplier step for each play style. */
export const ARCADE_PLAY_STYLES: Readonly<Record<ArcadePlayStyle, { risk: number; step: number }>> = {
  careful: { risk: 0.035, step: 5 },
  steady: { risk: 0.052, step: 4 },
  daring: { risk: 0.068, step: 3 },
};

export interface ArcadeBeat {
  /** Seconds from the match start. */
  t: number;
  /** Beat index. */
  n: number;
  hit: boolean;
  combo: number;
  hearts: number;
  /** Score after this beat (without the clear bonus). */
  score: number;
}

/** The prototype's match object, as `frame` reads it. */
export interface ArcadeReplay {
  seed: number;
  step: number;
  power: number;
  win: boolean;
  over: number;
  /** Final score including the clear bonus (a daemon script's own `score`, which is authoritative). */
  score: number;
  /** Final score the replayed beats add up to (parity checks only; `score` is what shows). */
  replayedScore: number;
  beats: readonly ArcadeBeat[];
}

export function clamp(v: number, a: number, b: number): number {
  return Math.max(a, Math.min(b, v));
}

export function ease(u: number): number {
  const k = clamp(u, 0, 1);
  return k * k * (3 - 2 * k);
}

/** The prototype's integer hash in `[0, 1)` (the daemon uses the same one). */
export function arcadeHash(a: number, b: number): number {
  let h = Math.imul(a + 101, 2654435761) ^ Math.imul(b + 7, 1597334677);
  h = Math.imul(h ^ (h >>> 15), 2246822519);
  return ((h ^ (h >>> 13)) >>> 0) / 4294967296;
}

/** Beat and power-up times are rounded to 0.01 s before scoring, as the daemon does. */
function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Score of one hit: 100 x the streak multiplier (up to x8), doubled during the power-up. */
function hitScore(t: number, combo: number, step: number, power: number): number {
  const twice = t >= power && t < power + 5 ? 2 : 1;
  return 100 * Math.min(8, 1 + Math.floor(combo / step)) * twice;
}

/** Clear bonus: 2,000 plus 500 per heart left. */
export function clearBonus(win: boolean, hearts: number): number {
  return win ? 2000 + 500 * hearts : 0;
}

/**
 * Port of the prototype's `makeMatch(seed, risk, step)`. The timeline runs at full precision, but beats,
 * `power` and `over` come out rounded to 0.01 s and score on those rounded numbers, like the daemon's.
 */
export function makeMatch(seed: number, risk: number, step: number): ArcadeReplay {
  const beats: ArcadeBeat[] = [];
  let t = 3.8;
  let n = 0;
  let combo = 0;
  let hearts = 3;
  let score = 0;
  let lastMiss = -9;
  let over = ARCADE_END;
  const power = round2(13 + arcadeHash(seed, 900) * 6);
  while (t < 39.2) {
    const at = round2(t);
    const p = risk * (t > ARCADE_FIN ? 1.35 : 1);
    if (arcadeHash(seed, n) < p && t - lastMiss > 2.5 && t > 6) {
      hearts -= 1;
      combo = 0;
      lastMiss = t;
      beats.push({ t: at, n, hit: false, combo, hearts, score });
      if (hearts === 0) {
        over = at;
        break;
      }
      t += 1.3;
    } else {
      combo += 1;
      score += hitScore(at, combo, step, power);
      beats.push({ t: at, n, hit: true, combo, hearts, score });
      t += (0.95 - (0.35 * t) / ARCADE_END) * (0.8 + 0.4 * arcadeHash(seed, n + 300));
    }
    n += 1;
  }
  const win = hearts > 0;
  const final = score + clearBonus(win, hearts);
  return { seed, step, beats, power, win, over, score: final, replayedScore: final };
}

/** A daemon-shaped script for `makeMatch` (tests and the demo sandbox). */
export function makeMatchScript(
  seed: number,
  style: ArcadePlayStyle,
  options: { matchId?: string; startsAtMs?: number; bestBefore?: number } = {},
): ArcadeMatchScript {
  const { risk, step } = ARCADE_PLAY_STYLES[style];
  const match = makeMatch(seed, risk, step);
  return {
    matchId: options.matchId ?? `match-${seed}`,
    seed,
    style,
    step,
    power: match.power,
    beats: match.beats.map((beat): [number, 0 | 1] => [beat.t, beat.hit ? 1 : 0]),
    over: match.over,
    cleared: match.win,
    score: match.score,
    startsAtMs: options.startsAtMs ?? 0,
    bestBefore: options.bestBefore ?? 0,
  };
}

/**
 * Rebuild the prototype's match from a daemon script: `n` is the beat index and `combo`, `hearts` and
 * `score` are recomputed from the wire numbers with `step` and `power` exactly as the daemon scores them.
 * The final score shown is always `script.score` (authoritative); `replayedScore` is the beats' own sum.
 */
export function replayMatch(script: ArcadeMatchScript): ArcadeReplay {
  const beats: ArcadeBeat[] = [];
  let combo = 0;
  let hearts = 3;
  let score = 0;
  const step = Math.max(1, script.step);
  for (let n = 0; n < script.beats.length; n += 1) {
    const entry = script.beats[n]!;
    const t = entry[0];
    const hit = entry[1] === 1;
    if (hit) {
      combo += 1;
      score += hitScore(t, combo, step, script.power);
    } else {
      hearts = Math.max(0, hearts - 1);
      combo = 0;
    }
    beats.push({ t, n, hit, combo, hearts, score });
  }
  const win = script.cleared;
  return {
    seed: script.seed,
    step,
    power: script.power,
    win,
    over: script.over,
    score: script.score,
    replayedScore: score + clearBonus(win, hearts),
    beats,
  };
}

/** Lane x (px) of a beat. */
export function laneX(m: ArcadeReplay, b: ArcadeBeat): number {
  return 14 + Math.floor(arcadeHash(m.seed + 5, b.n) * 5) * 17;
}

/** The hero's x (px) at `t`: it glides to each beat's lane just before the beat. */
export function heroX(m: ArcadeReplay, t: number): number {
  let x = 48;
  let from = ARCADE_T0;
  for (const b of m.beats) {
    const to = laneX(m, b);
    const a = Math.max(from, b.t - 0.75);
    const z = b.t - 0.25;
    if (t < a) break;
    x = x + (to - x) * ease((t - a) / Math.max(0.05, z - a));
    from = b.t;
    if (t < z) break;
  }
  return x;
}

/** Last beat at or before `t` (`null` before the first). */
export function lastBeatAt(m: ArcadeReplay, t: number): ArcadeBeat | null {
  let last: ArcadeBeat | null = null;
  for (const b of m.beats) {
    if (b.t > t) break;
    last = b;
  }
  return last;
}

/** True once the result shows (40 s on a clear, 0.8 s after the last heart is lost). */
export function matchDone(m: ArcadeReplay, t: number): boolean {
  return t >= (m.win ? ARCADE_END : m.over + 0.8);
}

/** Score shown at `t` (the final score once the result shows). */
export function scoreAt(m: ArcadeReplay, t: number): number {
  if (matchDone(m, t)) return m.score;
  return lastBeatAt(m, t)?.score ?? 0;
}

/** Seconds into the match at local time `nowMs` (negative during the walk allowance). */
export function matchSeconds(script: Pick<ArcadeMatchScript, "startsAtMs">, nowMs: number, clockSkewMs: number): number {
  return (nowMs + clockSkewMs - script.startsAtMs) / 1000;
}

/** Body language of the player at the machine (`arcadeCueAt`). */
export interface ArcadePlayCue {
  /** Lean with the stick toward the hero's next lane (-1 left .. 1 right). */
  lean: number;
  /** Bounce on a streak (0..1). */
  bounce: number;
  /** Flinch on a lost heart (0..1). */
  flinch: number;
  /** Slump after a lost match (0..1). */
  slump: number;
}

export function emptyPlayCue(): ArcadePlayCue {
  return { lean: 0, bounce: 0, flinch: 0, slump: 0 };
}

/** Fill `out` with the player's body language at match second `t` (allocation-free). */
export function arcadeCueAt(m: ArcadeReplay, t: number, out: ArcadePlayCue): ArcadePlayCue {
  out.lean = 0;
  out.bounce = 0;
  out.flinch = 0;
  out.slump = 0;
  if (t < ARCADE_T0) return out;
  if (matchDone(m, t)) {
    if (!m.win) out.slump = clamp((t - m.over - 0.8) / 0.6, 0, 1);
    return out;
  }
  out.lean = clamp((heroX(m, t + 0.2) - heroX(m, t)) / 10, -1, 1);
  const last = lastBeatAt(m, t);
  if (last) {
    if (!last.hit) out.flinch = clamp(1 - (t - last.t) / 0.7, 0, 1);
    else if (last.combo >= m.step) out.bounce = clamp(last.combo / (m.step * 4), 0.35, 1);
  }
  return out;
}

/** How a match ended, for the finale reactions (`null` while it is still running). */
export function matchOutcomeAt(m: ArcadeReplay, t: number, bestBefore: number): "new_best" | "cleared" | "lost" | null {
  if (!matchDone(m, t)) return null;
  if (m.score > bestBefore) return "new_best";
  return m.win ? "cleared" : "lost";
}
