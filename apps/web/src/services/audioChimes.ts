/**
 * Gentle PCR-style harp / bell chimes synthesized with the Web Audio API (no audio assets).
 * Respects mute + volume (persisted), and silently no-ops while the AudioContext is locked.
 *
 * Graph hygiene (P2-02): one shared master `GainNode` lives for the context's lifetime; every note's
 * oscillator + envelope disconnect themselves in `onended`; and the user-gesture resume listeners stay
 * armed until the context actually reports `running` (a failed resume no longer disarms them).
 */
export type ChimeKind = "send" | "approval" | "approve" | "deny" | "complete" | "mention" | "reward" | "error";

export interface ChimeConfig {
  muted: boolean;
  /** 0–1 master volume. */
  volume: number;
}

interface Note {
  freq: number;
  at: number;
  dur: number;
  gain: number;
  wave: OscillatorType;
}

const STORAGE_KEY = "agc.chimes";
const THROTTLE_MS = 110;
const DEFAULT_CONFIG: ChimeConfig = { muted: false, volume: 0.45 };

/** Equal-temperament helper: semitones from A4. */
function tone(semitonesFromA4: number): number {
  return 440 * 2 ** (semitonesFromA4 / 12);
}

const C5 = tone(3);
const D5 = tone(5);
const E5 = tone(7);
const G5 = tone(10);
const A5 = tone(12);
const B5 = tone(14);
const C6 = tone(15);
const E6 = tone(19);
const G6 = tone(22);
const F4 = tone(-4);
const D4 = tone(-7);

function arpeggio(freqs: readonly number[], step: number, dur: number, gain: number, wave: OscillatorType): Note[] {
  return freqs.map((freq, index) => ({ freq, at: index * step, dur, gain, wave }));
}

const CHIMES: Readonly<Record<ChimeKind, readonly Note[]>> = {
  send: arpeggio([C6, E6], 0.06, 0.32, 0.22, "sine"),
  approval: arpeggio([A5, E6, A5], 0.14, 0.7, 0.26, "sine"),
  approve: arpeggio([C5, E5, G5, C6], 0.07, 0.55, 0.22, "triangle"),
  deny: arpeggio([G5, D5], 0.1, 0.45, 0.2, "triangle"),
  complete: arpeggio([C5, E5, G5, B5], 0.08, 0.6, 0.2, "triangle"),
  mention: arpeggio([E6, G6], 0.07, 0.35, 0.2, "sine"),
  reward: [...arpeggio([C5, E5, G5, C6, E6], 0.07, 0.8, 0.22, "triangle"), { freq: G6, at: 0.42, dur: 1.1, gain: 0.12, wave: "sine" }],
  error: arpeggio([F4, D4], 0.12, 0.5, 0.2, "triangle"),
};

function loadConfig(): ChimeConfig {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_CONFIG;
    const parsed = JSON.parse(raw) as Partial<ChimeConfig>;
    return {
      muted: typeof parsed.muted === "boolean" ? parsed.muted : DEFAULT_CONFIG.muted,
      volume: typeof parsed.volume === "number" ? Math.min(Math.max(parsed.volume, 0), 1) : DEFAULT_CONFIG.volume,
    };
  } catch {
    return DEFAULT_CONFIG;
  }
}

let config: ChimeConfig = typeof window === "undefined" ? DEFAULT_CONFIG : loadConfig();
let context: AudioContext | null = null;
let master: GainNode | null = null;
let unlockArmed = false;
const lastPlayed = new Map<ChimeKind, number>();

export function getChimeConfig(): ChimeConfig {
  return config;
}

export function configureChimes(next: Partial<ChimeConfig>): ChimeConfig {
  config = {
    muted: next.muted ?? config.muted,
    volume: next.volume === undefined ? config.volume : Math.min(Math.max(next.volume, 0), 1),
  };
  if (context && master) master.gain.setValueAtTime(config.volume, context.currentTime);
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
  } catch {
    // Storage unavailable — keep the in-memory preference.
  }
  return config;
}

function ensureContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  if (context) return context;
  const Ctor = window.AudioContext ?? (window as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  try {
    context = new Ctor();
  } catch {
    return null;
  }
  armUnlock();
  return context;
}

/** The single master gain feeding the destination (created once per context). */
function masterGain(ctx: AudioContext): GainNode {
  if (!master) {
    master = ctx.createGain();
    master.gain.setValueAtTime(config.volume, ctx.currentTime);
    master.connect(ctx.destination);
  }
  return master;
}

/**
 * Browsers start the context suspended until a user gesture. Listeners stay armed until the context
 * really is `running` — a resume that fails (or is still pending) keeps them for the next gesture.
 */
function armUnlock(): void {
  if (unlockArmed) return;
  unlockArmed = true;
  const disarm = (): void => {
    window.removeEventListener("pointerdown", unlock);
    window.removeEventListener("keydown", unlock);
    unlockArmed = false;
  };
  function unlock(): void {
    const ctx = context;
    if (!ctx) return;
    if (ctx.state === "running") {
      disarm();
      return;
    }
    ctx
      .resume()
      .then(() => {
        if (ctx.state === "running") disarm();
      })
      .catch(() => undefined);
  }
  window.addEventListener("pointerdown", unlock);
  window.addEventListener("keydown", unlock);
}

/** One oscillator → envelope → master voice that tears itself down when it finishes. */
function voice(ctx: AudioContext, out: GainNode, wave: OscillatorType, freq: number, peak: number, attack: number, dur: number, start: number): void {
  const osc = ctx.createOscillator();
  const env = ctx.createGain();
  osc.type = wave;
  osc.frequency.setValueAtTime(freq, start);
  env.gain.setValueAtTime(0.0001, start);
  env.gain.exponentialRampToValueAtTime(peak, start + attack);
  env.gain.exponentialRampToValueAtTime(0.0001, start + dur);
  osc.connect(env);
  env.connect(out);
  osc.onended = () => {
    osc.disconnect();
    env.disconnect();
  };
  osc.start(start);
  osc.stop(start + dur + 0.05);
}

function scheduleNote(ctx: AudioContext, out: GainNode, note: Note, start: number): void {
  voice(ctx, out, note.wave, note.freq, note.gain, 0.008, note.dur, start);
  // Soft octave partial for a bell-like shimmer.
  voice(ctx, out, "sine", note.freq * 2, note.gain * 0.22, 0.006, note.dur * 0.5, start);
}

/** Play a chime (no-op when muted, throttled, or while audio is still locked). */
export function playChime(kind: ChimeKind): void {
  if (config.muted || config.volume <= 0) return;
  const now = Date.now();
  if (now - (lastPlayed.get(kind) ?? 0) < THROTTLE_MS) return;
  lastPlayed.set(kind, now);
  const ctx = ensureContext();
  if (!ctx) return;
  if (ctx.state !== "running") {
    armUnlock();
    void ctx.resume().catch(() => undefined);
    return;
  }
  try {
    const out = masterGain(ctx);
    out.gain.setValueAtTime(config.volume, ctx.currentTime);
    const start = ctx.currentTime + 0.01;
    for (const note of CHIMES[kind]) scheduleNote(ctx, out, note, start + note.at);
  } catch {
    // Audio graph failures are never user-facing.
  }
}
