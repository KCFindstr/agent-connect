/**
 * Deterministic, allocation-free choreography state machines driving `RigAnimator` (Phases 3 + 4):
 * - `SeededRandom`: mulberry32 PRNG seeded from a string (same character key = same performance),
 * - `IdleGestureScheduler`: glance / stretch / weight shift / tail flick / yawn while idle, slow wing
 *   stretches, and nodding off while asleep,
 * - `ExpressionStateMachine`: natural blink cadence (2.5-5.5 s, occasional double blink) plus the
 *   `sleep` / `happy` / `alert` / `focused` eye-patch weights,
 * - `TurnTransition`: squash-turns that swap mirror / front-back view at the narrowest midpoint,
 * - `visitKindForAsset`: what an idle companion does at a lounge or decor piece.
 * Reduced motion freezes the blink cadence (eyes open) and switches expressions without animation.
 */
import type { RigExpressionKey, RigGestureKind, RigPersonalitySpec } from "./types";

/** 32-bit FNV-1a hash of a string (seed derivation). */
export function hashSeed(text: string): number {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/** Small deterministic PRNG (mulberry32). */
export class SeededRandom {
  private state: number;

  constructor(seed: number | string) {
    this.state = (typeof seed === "string" ? hashSeed(seed) : seed) >>> 0;
  }

  /** Uniform in `[0, 1)`. */
  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  range(min: number, max: number): number {
    return min + (max - min) * this.next();
  }
}

function smoothstep(e0: number, e1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}

// ── requested emotes ────────────────────────────────────────────────────────

/** One-shot performances an agent can ask for (`cheer` reuses the celebration). */
export const RIG_EMOTES = ["wave", "nod", "sparkle", "coffee", "happy", "focused", "think", "cheer"] as const;
export type RigEmote = (typeof RIG_EMOTES)[number];
export type TimedRigEmote = Exclude<RigEmote, "cheer">;

export const EMOTE_DURATION_S: Readonly<Record<TimedRigEmote, number>> = {
  wave: 2.4,
  nod: 1.5,
  sparkle: 2.2,
  coffee: 4.6,
  happy: 3.5,
  focused: 3.5,
  think: 3.2,
};

const EMOTE_EXPRESSION: Readonly<Record<TimedRigEmote, "happy" | "focused" | null>> = {
  wave: "happy",
  nod: null,
  sparkle: "happy",
  coffee: null,
  happy: "happy",
  focused: "focused",
  think: "focused",
};

/** Plays one requested emote at a time; a new request replaces the running one. */
export class EmotePlayer {
  active: TimedRigEmote | null = null;
  /** 0..1 progress through `active`. */
  progress = 0;
  /** Remaining speaking time (s): a light head bob while a line is on screen. */
  talkLeft = 0;

  play(emote: TimedRigEmote): void {
    this.active = emote;
    this.progress = 0;
  }

  talk(seconds: number): void {
    if (Number.isFinite(seconds)) this.talkLeft = Math.min(Math.max(this.talkLeft, seconds), 12);
  }

  cancel(): void {
    this.active = null;
    this.progress = 0;
    this.talkLeft = 0;
  }

  update(dt: number): void {
    this.talkLeft = Math.max(0, this.talkLeft - dt);
    if (!this.active) return;
    this.progress += dt / EMOTE_DURATION_S[this.active];
    if (this.progress >= 1) {
      this.active = null;
      this.progress = 0;
    }
  }

  /** Smooth 0..1..0 envelope of `emote` (0 unless it is playing). */
  weight(emote: TimedRigEmote): number {
    if (this.active !== emote) return 0;
    return smoothstep(0, 0.16, this.progress) * (1 - smoothstep(0.82, 1, this.progress));
  }

  /** Fades in and out with the spoken line. */
  get talkWeight(): number {
    return Math.min(1, this.talkLeft / 0.4);
  }

  get expression(): "happy" | "focused" | null {
    return this.active ? EMOTE_EXPRESSION[this.active] : null;
  }
}

// ── idle gestures ───────────────────────────────────────────────────────────

/** Gestures the scheduler can play (`wingStretch` and `nod` come from their own timers). */
export type IdleGestureId = RigGestureKind | "wingStretch" | "nod";

export const GESTURE_DURATION_S: Readonly<Record<IdleGestureId, number>> = {
  glance: 1.9,
  stretch: 2.4,
  weightShift: 2.1,
  tailFlick: 0.95,
  yawn: 2.6,
  wingStretch: 2.8,
  nod: 3.4,
};

const GESTURE_ORDER: readonly RigGestureKind[] = ["glance", "stretch", "weightShift", "tailFlick", "yawn"];

export interface GestureContext {
  /** Standing or sitting still with nothing else to do (no walk, work, drag, cheer, approval). */
  idle: boolean;
  sleeping: boolean;
  hasTail: boolean;
  hasWings: boolean;
  reduceMotion: boolean;
}

export class IdleGestureScheduler {
  /** Gesture in progress (`null` between gestures). */
  active: IdleGestureId | null = null;
  /** 0..1 progress through `active`. */
  progress = 0;
  /** Side (+1 / -1) a glance or weight shift leans toward. */
  side: 1 | -1 = 1;
  /** Number of gestures started so far (tests / harness). */
  started = 0;
  private wait: number;
  private wingWait: number;
  /** The active gesture was asked for (a look toward something): it plays through work and visits. */
  private forced = false;
  /** Calibration harness: no gesture starts on its own. */
  private held = false;
  private readonly rng: SeededRandom;

  constructor(
    seed: number | string,
    private readonly personality: RigPersonalitySpec,
  ) {
    this.rng = new SeededRandom(seed);
    this.wait = this.nextGap(0.85);
    this.wingWait = this.nextWingGap();
  }

  /** Bell envelope of the active gesture (0 at both ends, 1 through the middle). */
  get envelope(): number {
    if (!this.active) return 0;
    const p = this.progress;
    return smoothstep(0, 0.22, p) * (1 - smoothstep(0.72, 1, p));
  }

  /** Envelope of `kind` (0 unless it is the active gesture). */
  weight(kind: IdleGestureId): number {
    return this.active === kind ? this.envelope : 0;
  }

  update(dt: number, ctx: GestureContext): void {
    if (ctx.reduceMotion) {
      this.active = null;
      this.progress = 0;
      this.forced = false;
      return;
    }
    if (this.active) {
      const duration = GESTURE_DURATION_S[this.active] / (this.active === "nod" || this.active === "wingStretch" ? 1 : this.personality.tempo);
      this.progress += dt / duration;
      const interrupted = this.active === "nod" ? !ctx.sleeping : (!ctx.idle && !this.forced) || ctx.sleeping;
      if (this.progress >= 1 || interrupted) {
        this.active = null;
        this.progress = 0;
        this.forced = false;
        this.wait = this.nextGap(ctx.sleeping ? 0.6 : 1);
      }
      return;
    }
    if (this.held) return;
    if (ctx.sleeping) {
      this.wait -= dt;
      if (this.wait <= 0) this.start("nod");
      return;
    }
    if (!ctx.idle) {
      // Gestures resume a little while after the character settles down again.
      this.wait = Math.max(this.wait, 1.2);
      return;
    }
    this.wait -= dt;
    if (ctx.hasWings && this.personality.wingStretchEveryS > 0) {
      this.wingWait -= dt;
      if (this.wingWait <= 0) {
        this.wingWait = this.nextWingGap();
        this.start("wingStretch");
        return;
      }
    }
    if (this.wait <= 0) this.start(this.pick(ctx));
  }

  /** Look toward side `side` (+1 / -1, rig-local) now, even mid-work (a nearby agent's treat). */
  glanceToward(side: 1 | -1): void {
    this.start("glance");
    this.side = side;
    this.forced = true;
  }

  /** Calibration harness only: stop gestures starting on their own, then play `kind` (if given) toward side +1. */
  holdForCalibration(kind: IdleGestureId | null): void {
    this.held = true;
    if (!kind) return;
    this.start(kind);
    this.side = 1;
  }

  private start(kind: IdleGestureId): void {
    this.active = kind;
    this.progress = 0;
    this.side = this.rng.next() < 0.5 ? 1 : -1;
    this.started += 1;
  }

  private pick(ctx: GestureContext): RigGestureKind {
    const weights = this.personality.gestures;
    let total = 0;
    for (const kind of GESTURE_ORDER) total += kind === "tailFlick" && !ctx.hasTail ? 0 : weights[kind];
    if (total <= 0) return "glance";
    let r = this.rng.next() * total;
    for (const kind of GESTURE_ORDER) {
      const w = kind === "tailFlick" && !ctx.hasTail ? 0 : weights[kind];
      if (r < w) return kind;
      r -= w;
    }
    return "glance";
  }

  private nextGap(scale: number): number {
    const mean = this.personality.gestureEveryS / this.personality.tempo;
    return this.rng.range(0.55, 1.45) * mean * scale;
  }

  private nextWingGap(): number {
    const every = this.personality.wingStretchEveryS;
    return every > 0 ? this.rng.range(0.6, 1.4) * every : Infinity;
  }
}

// ── blink + expressions ─────────────────────────────────────────────────────

export const EXPRESSION_KEYS: readonly RigExpressionKey[] = ["blink", "sleep", "happy", "alert", "focused"];
/** Emotional expressions (everything except the blink). */
export type EmotionKey = Exclude<RigExpressionKey, "blink">;
const EMOTION_KEYS: readonly EmotionKey[] = ["sleep", "happy", "alert", "focused"];

/** Blink timing: close, hold shut, reopen (s). */
export const BLINK_CLOSE_S = 0.07;
export const BLINK_HOLD_S = 0.04;
export const BLINK_OPEN_S = 0.09;
export const BLINK_TOTAL_S = BLINK_CLOSE_S + BLINK_HOLD_S + BLINK_OPEN_S;
export const BLINK_MIN_GAP_S = 2.5;
export const BLINK_MAX_GAP_S = 5.5;
const DOUBLE_BLINK_CHANCE = 0.2;
const DOUBLE_BLINK_GAP_S = 0.12;
const EMOTION_RATE = 12;

export class ExpressionStateMachine {
  /** Current overlay weights (0..1). */
  readonly weights: Record<RigExpressionKey, number> = { blink: 0, sleep: 0, happy: 0, alert: 0, focused: 0 };
  /** Requested emotion (`null` = neutral). */
  target: EmotionKey | null = null;
  /** Completed blinks (tests / harness). */
  blinks = 0;
  private blinkT = -1;
  private untilBlink: number;
  private pendingDouble = false;
  private readonly rng: SeededRandom;

  constructor(seed: number | string) {
    this.rng = new SeededRandom(seed);
    this.untilBlink = this.rng.range(BLINK_MIN_GAP_S, BLINK_MAX_GAP_S);
  }

  /** Seconds until the next scheduled blink starts (tests). */
  get secondsUntilBlink(): number {
    return this.blinkT >= 0 ? 0 : this.untilBlink;
  }

  /** Dominant emotion and its weight (`null` when every emotion is below 0.01). */
  dominant(): { key: EmotionKey; weight: number } | null {
    let best: EmotionKey | null = null;
    let weight = 0.01;
    for (const key of EMOTION_KEYS) {
      if (this.weights[key] > weight) {
        best = key;
        weight = this.weights[key];
      }
    }
    return best ? { key: best, weight } : null;
  }

  update(dt: number, target: EmotionKey | null, reduceMotion: boolean): void {
    this.target = target;
    for (const key of EMOTION_KEYS) {
      const goal = key === target ? 1 : 0;
      this.weights[key] = reduceMotion ? goal : this.weights[key] + (goal - this.weights[key]) * (1 - Math.exp(-EMOTION_RATE * dt));
    }
    // Eyes already shut (asleep) or squeezed happy: no blinking.
    const eyesBusy = this.weights.sleep > 0.5 || this.weights.happy > 0.5;
    if (reduceMotion) {
      // Frozen cadence: eyes stay open, the schedule does not advance.
      this.blinkT = -1;
      this.pendingDouble = false;
      this.weights.blink = 0;
      return;
    }
    if (this.blinkT >= 0) {
      this.blinkT += dt;
      if (this.blinkT >= BLINK_TOTAL_S) {
        this.blinkT = -1;
        this.blinks += 1;
        if (this.pendingDouble) {
          this.pendingDouble = false;
          this.untilBlink = DOUBLE_BLINK_GAP_S;
        } else {
          this.untilBlink = this.rng.range(BLINK_MIN_GAP_S, BLINK_MAX_GAP_S);
          this.pendingDouble = this.rng.next() < DOUBLE_BLINK_CHANCE;
        }
      }
    } else {
      this.untilBlink -= dt;
      if (this.untilBlink <= 0) {
        if (eyesBusy) {
          this.untilBlink = this.rng.range(BLINK_MIN_GAP_S, BLINK_MAX_GAP_S);
          this.pendingDouble = false;
        } else {
          this.blinkT = 0;
        }
      }
    }
    this.weights.blink = eyesBusy ? 0 : blinkCurve(this.blinkT);
  }
}

/** Eyelid closure (0 open, 1 shut) at `t` seconds into a blink (`t < 0` = not blinking). */
export function blinkCurve(t: number): number {
  if (t < 0) return 0;
  if (t < BLINK_CLOSE_S) return smoothstep(0, BLINK_CLOSE_S, t);
  if (t < BLINK_CLOSE_S + BLINK_HOLD_S) return 1;
  if (t < BLINK_TOTAL_S) return 1 - smoothstep(BLINK_CLOSE_S + BLINK_HOLD_S, BLINK_TOTAL_S, t);
  return 0;
}

// ── squash-turn ─────────────────────────────────────────────────────────────

/** Length of one squash-turn (s). */
export const TURN_DURATION_S = 0.24;
/** Width at the narrowest point of a turn (the view swaps here). */
export const TURN_MIN_SCALE_X = 0.2;

/**
 * Squash-turn timeline: the displayed facing / view follow the requested ones through a width squeeze
 * to `TURN_MIN_SCALE_X`, swapping exactly at the midpoint, with a tiny hop. A request that flips back
 * before the midpoint simply unsqueezes without swapping.
 */
export class TurnTransition {
  facing: 1 | -1;
  back: boolean;
  private targetFacing: 1 | -1;
  private targetBack: boolean;
  private t = -1;

  constructor(facing: 1 | -1 = 1, back = false) {
    this.facing = facing;
    this.back = back;
    this.targetFacing = facing;
    this.targetBack = back;
  }

  get active(): boolean {
    return this.t >= 0;
  }

  /** 0..1 progress (`-1` when idle). */
  get progress(): number {
    return this.t < 0 ? -1 : this.t / TURN_DURATION_S;
  }

  request(facing: 1 | -1, back: boolean): void {
    this.targetFacing = facing;
    this.targetBack = back;
  }

  /** Width multiplier (1 at rest, `TURN_MIN_SCALE_X` at the midpoint). */
  get scaleX(): number {
    if (this.t < 0) return 1;
    const bell = Math.sin(Math.PI * Math.min(1, this.t / TURN_DURATION_S));
    return 1 - (1 - TURN_MIN_SCALE_X) * bell;
  }

  /** Hop height factor (0..1). */
  get hop(): number {
    return this.t < 0 ? 0 : Math.sin(Math.PI * Math.min(1, this.t / TURN_DURATION_S));
  }

  /** Advance; returns `true` when the displayed facing / view changed this step. */
  update(dt: number, instant: boolean): boolean {
    const wants = this.targetFacing !== this.facing || this.targetBack !== this.back;
    if (instant) {
      this.t = -1;
      if (!wants) return false;
      this.facing = this.targetFacing;
      this.back = this.targetBack;
      return true;
    }
    if (this.t < 0) {
      if (!wants) return false;
      this.t = 0;
    }
    const before = this.t;
    this.t += dt;
    let swapped = false;
    const mid = TURN_DURATION_S / 2;
    if (before < mid && this.t >= mid && wants) {
      this.facing = this.targetFacing;
      this.back = this.targetBack;
      swapped = true;
    }
    if (this.t >= TURN_DURATION_S) this.t = -1;
    return swapped;
  }
}

// ── lounge / decor visits ───────────────────────────────────────────────────

/** What an idle companion does on arriving at a lounge or decor piece. */
export type RigVisitKind = "sip" | "lounge" | "play" | "admire";

const VISIT_BY_ASSET: Readonly<Record<string, RigVisitKind>> = {
  prop_coffee_bar: "sip",
  prop_cafe: "sip",
  prop_snack_bar: "sip",
  prop_sofa: "lounge",
  prop_arcade: "play",
  prop_vinyl_deck: "play",
  prop_plant: "admire",
  prop_trophy_case: "admire",
  prop_cat_tree: "admire",
  prop_aquarium: "admire",
  prop_bulletin_kiosk: "admire",
};

export function visitKindForAsset(assetId: string | null): RigVisitKind | null {
  if (!assetId) return null;
  return VISIT_BY_ASSET[assetId] ?? "admire";
}
