/**
 * Gentle PCR-style harp / bell chimes synthesized with the Web Audio API (no audio assets).
 * Respects mute + volume (persisted), and silently no-ops while the AudioContext is locked.
 *
 * Graph hygiene (P2-02): one shared master `GainNode` lives for the context's lifetime; every note's
 * oscillator + envelope disconnect themselves in `onended`; and the user-gesture resume listeners stay
 * armed until the context actually reports `running` (a failed resume no longer disarms them).
 */
export type ChimeKind =
  | "send"
  | "approval"
  | "approve"
  | "deny"
  | "complete"
  | "mention"
  | "reward"
  | "error"
  | "build_place"
  | "build_rotate"
  | "drag_drop";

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

const STORAGE_KEY = "acr.chimes";
const THROTTLE_MS = 110;
/** Opt-in by default: fresh or invalid storage stays muted until enabled in Settings. */
const DEFAULT_CONFIG: ChimeConfig = { muted: true, volume: 0.45 };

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
const G4 = tone(-2);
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
  build_place: [
    { freq: G4, at: 0, dur: 0.14, gain: 0.17, wave: "triangle" },
    { freq: C5, at: 0.018, dur: 0.18, gain: 0.15, wave: "sine" },
    { freq: E5, at: 0.036, dur: 0.2, gain: 0.11, wave: "sine" },
  ],
  build_rotate: [
    { freq: E5, at: 0, dur: 0.055, gain: 0.14, wave: "triangle" },
    { freq: B5, at: 0.022, dur: 0.065, gain: 0.1, wave: "sine" },
  ],
  drag_drop: [
    { freq: D4, at: 0, dur: 0.12, gain: 0.18, wave: "sine" },
    { freq: G4, at: 0.026, dur: 0.14, gain: 0.13, wave: "triangle" },
  ],
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

/**
 * Strictly validate persisted `acr.chimes` JSON. Any malformed shape, unknown key, non-boolean
 * `muted`, or non-finite / out-of-range `volume` rejects the whole record and falls back to
 * `DEFAULT_CONFIG` (`muted: true`) so corrupted storage can never enable audio without opt-in.
 */
export function parsePersistedChimeConfig(raw: string | null): ChimeConfig {
  if (!raw) return { ...DEFAULT_CONFIG };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainRecord(parsed)) return { ...DEFAULT_CONFIG };
    const keys = Object.keys(parsed);
    if (keys.length !== 2 || !keys.every((key) => key === "muted" || key === "volume")) {
      return { ...DEFAULT_CONFIG };
    }
    const { muted, volume } = parsed;
    if (typeof muted !== "boolean") return { ...DEFAULT_CONFIG };
    if (typeof volume !== "number" || !Number.isFinite(volume) || volume < 0 || volume > 1) {
      return { ...DEFAULT_CONFIG };
    }
    return { muted, volume };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

function loadConfig(): ChimeConfig {
  try {
    return parsePersistedChimeConfig(window.localStorage.getItem(STORAGE_KEY));
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

interface ActiveVoice {
  osc: OscillatorNode;
  env: GainNode;
}

let config: ChimeConfig = typeof window === "undefined" ? DEFAULT_CONFIG : loadConfig();
let context: AudioContext | null = null;
let master: GainNode | null = null;
let unlockArmed = false;
let hasObservedUserGesture = false;
const activeVoices = new Set<ActiveVoice>();
const lastPlayed = new Map<ChimeKind, number>();

export function getChimeConfig(): ChimeConfig {
  return config;
}

function hasUserActivation(): boolean {
  if (hasObservedUserGesture) return true;
  if (typeof navigator === "undefined") return true;
  const activation = (navigator as { userActivation?: { hasBeenActive?: boolean; isActive?: boolean } }).userActivation;
  if (!activation) return true;
  return Boolean(activation.hasBeenActive || activation.isActive);
}

function silenceActiveVoices(): void {
  if (context && master) {
    try {
      const now = context.currentTime;
      master.gain.cancelScheduledValues(now);
      master.gain.setValueAtTime(0, now);
    } catch {
      // Context may already be closed.
    }
  }
  for (const entry of [...activeVoices]) {
    activeVoices.delete(entry);
    entry.osc.onended = null;
    try {
      entry.osc.stop();
    } catch {
      // Already stopped.
    }
    try {
      entry.osc.disconnect();
    } catch {
      // Already disconnected.
    }
    try {
      entry.env.disconnect();
    } catch {
      // Already disconnected.
    }
  }
}

/** Reload chime config from live `localStorage` (also resets muted state on corrupted storage). */
export function reloadChimeConfig(): ChimeConfig {
  config = typeof window === "undefined" ? { ...DEFAULT_CONFIG } : loadConfig();
  if (config.muted || config.volume <= 0) silenceActiveVoices();
  return config;
}

export function configureChimes(next: Partial<ChimeConfig>): ChimeConfig {
  config = {
    muted: typeof next.muted === "boolean" ? next.muted : config.muted,
    volume:
      typeof next.volume === "number" && Number.isFinite(next.volume)
        ? Math.min(Math.max(next.volume, 0), 1)
        : config.volume,
  };
  if (config.muted || config.volume <= 0) {
    silenceActiveVoices();
  } else if (context && master) {
    try {
      const now = context.currentTime;
      master.gain.cancelScheduledValues(now);
      master.gain.setValueAtTime(config.volume, now);
    } catch {
      // Context may already be closed.
    }
  }
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
  } catch {
    // Storage unavailable: keep the in-memory preference.
  }
  return config;
}

function handleUnlockGesture(): void {
  hasObservedUserGesture = true;
  const ctx = context;
  if (!ctx) {
    disarmUnlock();
    return;
  }
  if (ctx.state === "running") {
    disarmUnlock();
    return;
  }
  ctx
    .resume()
    .then(() => {
      if (ctx === context && ctx.state === "running") disarmUnlock();
    })
    .catch(() => undefined);
}

function disarmUnlock(): void {
  if (!unlockArmed || typeof window === "undefined" || typeof window.removeEventListener !== "function") return;
  window.removeEventListener("pointerdown", handleUnlockGesture);
  window.removeEventListener("keydown", handleUnlockGesture);
  unlockArmed = false;
}

/**
 * Browsers start the context suspended until a user gesture. Listeners stay armed until the context
 * really is `running`: a resume that fails (or is still pending) keeps them for the next gesture.
 */
function armUnlock(): void {
  if (unlockArmed || typeof window === "undefined" || typeof window.addEventListener !== "function") return;
  unlockArmed = true;
  window.addEventListener("pointerdown", handleUnlockGesture);
  window.addEventListener("keydown", handleUnlockGesture);
}

function ensureContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  if (context) return context;
  if (!hasUserActivation()) {
    armUnlock();
    return null;
  }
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
    master.gain.setValueAtTime(config.muted ? 0 : config.volume, ctx.currentTime);
    master.connect(ctx.destination);
  }
  return master;
}

/** One oscillator → envelope → master voice that tears itself down when it finishes. */
function voice(ctx: AudioContext, out: GainNode, wave: OscillatorType, freq: number, peak: number, attack: number, dur: number, start: number): void {
  const osc = ctx.createOscillator();
  const env = ctx.createGain();
  const entry: ActiveVoice = { osc, env };
  activeVoices.add(entry);
  osc.type = wave;
  osc.frequency.setValueAtTime(freq, start);
  env.gain.setValueAtTime(0.0001, start);
  env.gain.exponentialRampToValueAtTime(peak, start + attack);
  env.gain.exponentialRampToValueAtTime(0.0001, start + dur);
  osc.connect(env);
  env.connect(out);
  osc.onended = () => {
    activeVoices.delete(entry);
    try {
      osc.disconnect();
      env.disconnect();
    } catch {
      // Already disconnected.
    }
  };
  osc.start(start);
  osc.stop(start + dur + 0.05);
}

function scheduleNote(ctx: AudioContext, out: GainNode, note: Note, start: number): void {
  voice(ctx, out, note.wave, note.freq, note.gain, 0.008, note.dur, start);
  // Soft octave partial for a bell-like shimmer.
  voice(ctx, out, "sine", note.freq * 2, note.gain * 0.22, 0.006, note.dur * 0.5, start);
}

/** Immediately silence and tear down all active voices, listeners, and the AudioContext on unmount. */
export function disposeChimes(): void {
  silenceActiveVoices();
  disarmUnlock();
  lastPlayed.clear();
  if (master) {
    try {
      master.disconnect();
    } catch {
      // Already disconnected.
    }
    master = null;
  }
  if (context) {
    const closing = context;
    context = null;
    if (typeof closing.close === "function" && closing.state !== "closed") {
      void closing.close().catch(() => undefined);
    }
  }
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
    out.gain.cancelScheduledValues(ctx.currentTime);
    out.gain.setValueAtTime(config.volume, ctx.currentTime);
    const start = ctx.currentTime + 0.01;
    for (const note of CHIMES[kind]) scheduleNote(ctx, out, note, start + note.at);
  } catch {
    // Audio graph failures are never user-facing.
  }
}
