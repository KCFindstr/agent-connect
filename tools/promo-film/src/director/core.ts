// Film timeline: one-shot cues and per-frame tracks on the film clock (seconds since start).

export type Cue = (t: number) => void | Promise<void>;
export type TrackFn = (p: number, t: number) => void;

interface Track {
  t0: number;
  t1: number;
  fn: TrackFn;
  ease: (x: number) => number;
  done: boolean;
}

export interface SoundEvent {
  t: number;
  sound: string;
  gain?: number;
}

declare global {
  interface Window {
    __filmClock?: {
      readonly now: number;
      advance(ms: number): Promise<void>;
      onFrame?: () => void;
    };
    __film?: {
      ready: boolean;
      error: string | null;
      start(): { duration: number };
      time(): number;
      events: SoundEvent[];
    };
  }
}

export const clamp01 = (x: number): number => Math.min(1, Math.max(0, x));
export const lerp = (a: number, b: number, p: number): number => a + (b - a) * p;

export const ease = {
  linear: (x: number): number => x,
  inOut: (x: number): number => (x < 0.5 ? 4 * x * x * x : 1 - (-2 * x + 2) ** 3 / 2),
  out: (x: number): number => 1 - (1 - x) ** 3,
  in: (x: number): number => x * x * x,
  outQuint: (x: number): number => 1 - (1 - x) ** 5,
  inOutSine: (x: number): number => -(Math.cos(Math.PI * x) - 1) / 2,
  outBack: (x: number): number => {
    const c1 = 1.70158;
    const c3 = c1 + 1;
    return 1 + c3 * (x - 1) ** 3 + c1 * (x - 1) ** 2;
  },
  outElastic: (x: number): number => {
    if (x === 0 || x === 1) return x;
    return 2 ** (-10 * x) * Math.sin((x * 10 - 0.75) * ((2 * Math.PI) / 3)) + 1;
  },
};

export class Film {
  duration = 0;
  readonly events: SoundEvent[] = [];
  private cues: Array<{ t: number; fn: Cue; seq: number }> = [];
  private tracks: Track[] = [];
  private seq = 0;
  private startMs: number | null = null;
  private busy: Promise<void> | null = null;

  /** Run `fn` once when the film reaches `t`. */
  at(t: number, fn: Cue): this {
    this.cues.push({ t, fn, seq: this.seq++ });
    this.cues.sort((a, b) => a.t - b.t || a.seq - b.seq);
    return this;
  }

  /** Call `fn(progress)` every frame between t0 and t1 (and once more at exactly 1). */
  track(t0: number, t1: number, fn: TrackFn, easing: (x: number) => number = ease.inOut): this {
    this.tracks.push({ t0, t1, fn, ease: easing, done: false });
    return this;
  }

  /** Log a sound cue for the soundtrack mix. */
  sound(t: number, sound: string, gain?: number): this {
    this.events.push({ t, sound, gain });
    return this;
  }

  get started(): boolean {
    return this.startMs !== null;
  }

  start(): void {
    this.startMs = performance.now();
  }

  time(): number {
    return this.startMs === null ? 0 : (performance.now() - this.startMs) / 1000;
  }

  /** One film frame: due cues in order (awaiting async ones), then every live track. */
  frame(): void {
    if (this.startMs === null || this.busy) return;
    const t = this.time();
    const run = async (): Promise<void> => {
      while (this.cues.length > 0 && this.cues[0]!.t <= t + 1e-6) {
        const cue = this.cues.shift()!;
        try {
          await cue.fn(t);
        } catch (error) {
          console.error(`[film] cue at ${cue.t}s failed`, error);
        }
      }
    };
    const pending = run();
    this.busy = pending;
    void pending.finally(() => {
      this.busy = null;
    });
    for (const track of this.tracks) {
      if (track.done || t < track.t0) continue;
      const raw = track.t1 <= track.t0 ? 1 : clamp01((t - track.t0) / (track.t1 - track.t0));
      try {
        track.fn(track.ease(raw), t);
      } catch (error) {
        console.error(`[film] track ${track.t0}-${track.t1} failed`, error);
      }
      if (raw >= 1) track.done = true;
    }
  }
}

/** Element helper: create, classes, styles, children. */
export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = "",
  parent?: Element | null,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  parent?.appendChild(node);
  return node;
}

export const sleepFrames = (): Promise<void> => new Promise((ok) => requestAnimationFrame(() => ok()));

export async function waitFor<T>(probe: () => T | null | undefined | false, label: string, timeoutMs = 60_000): Promise<T> {
  const start = performance.now();
  for (;;) {
    const value = probe();
    if (value) return value;
    if (performance.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((ok) => setTimeout(ok, 50));
  }
}
