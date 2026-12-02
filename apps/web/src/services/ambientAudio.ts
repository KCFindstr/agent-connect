/**
 * Opt-in, theme- and mood-matched ambient soundscape synthesizer built purely on the Web Audio API.
 *
 * Guarantees:
 * - Zero external audio assets or network fetches (100% CSP `default-src 'self'` compliant).
 * - OFF by default (`enabled: false`, `volume: 0.25`) so audio never starts unsolicited.
 * - Atomic `localStorage` persistence under one JSON key `acr.audio.ambient` (with read fallback from legacy keys).
 * - Smooth linear fade-in (700 ms) and fade-out (450 ms) with full node/timer teardown on stop/dispose.
 * - Automatic fade-out & suspend when `document.visibilityState === "hidden"`, resuming when visible.
 */
import type { GuildTheme, LightingMood } from "../ui/lib/theme";
import { DEFAULT_GUILD_THEME } from "../ui/lib/theme";

export const AMBIENT_STORAGE_KEY = "acr.audio.ambient";
/** Legacy per-field keys kept as read-only migration fallbacks. */
export const AMBIENT_ENABLED_STORAGE_KEY = "acr.audio.ambientEnabled";
export const AMBIENT_VOLUME_STORAGE_KEY = "acr.audio.ambientVolume";

export const AMBIENT_FADE_IN_SEC = 0.7;
export const AMBIENT_FADE_OUT_SEC = 0.45;

export interface AmbientConfig {
  enabled: boolean;
  /** Clamped 0..1 master ambient volume. */
  volume: number;
}

export const DEFAULT_AMBIENT_CONFIG: Readonly<AmbientConfig> = {
  enabled: false,
  volume: 0.25,
};

export type AmbientStorage = Pick<Storage, "getItem" | "setItem">;

export type AmbientNoiseKind = "pink" | "brown";

export interface AmbientSparkleProfile {
  minIntervalMs: number;
  maxIntervalMs: number;
  scaleHz: readonly number[];
  gain: number;
  durationSec: number;
}

export interface AmbientProfile {
  id: `${GuildTheme}:${LightingMood}`;
  theme: GuildTheme;
  mood: LightingMood;
  noiseKind: AmbientNoiseKind;
  noiseFilterType: BiquadFilterType;
  noiseCutoffHz: number;
  noiseQ: number;
  noiseGain: number;
  secondaryNoiseFilterType: BiquadFilterType;
  secondaryNoiseCutoffHz: number;
  secondaryNoiseQ: number;
  secondaryNoiseGain: number;
  padWave: OscillatorType;
  padFrequenciesHz: readonly number[];
  padFilterCutoffHz: number;
  padGain: number;
  lfoTarget: "pad" | "noise";
  lfoRateHz: number;
  lfoDepthHz: number;
  sparkle: AmbientSparkleProfile | null;
}

interface MoodModulation {
  noiseCutoffScale: number;
  secondaryCutoffScale: number;
  noiseGainScale: number;
  padCutoffScale: number;
  padGainScale: number;
  sparklePitchScale: number;
}

const MOOD_MODULATION: Readonly<Record<LightingMood, MoodModulation>> = {
  morning: {
    noiseCutoffScale: 1.2,
    secondaryCutoffScale: 1.18,
    noiseGainScale: 0.96,
    padCutoffScale: 1.18,
    padGainScale: 0.95,
    sparklePitchScale: 1.0,
  },
  afternoon: {
    noiseCutoffScale: 1.0,
    secondaryCutoffScale: 1.0,
    noiseGainScale: 1.0,
    padCutoffScale: 1.0,
    padGainScale: 1.0,
    sparklePitchScale: 1.0,
  },
  "lantern-evening": {
    noiseCutoffScale: 0.72,
    secondaryCutoffScale: 0.76,
    noiseGainScale: 0.92,
    padCutoffScale: 0.78,
    padGainScale: 1.08,
    sparklePitchScale: 0.5,
  },
};

interface BaseThemeProfile {
  noiseKind: AmbientNoiseKind;
  noiseFilterType: BiquadFilterType;
  noiseCutoffHz: number;
  noiseQ: number;
  noiseGain: number;
  secondaryNoiseFilterType: BiquadFilterType;
  secondaryNoiseCutoffHz: number;
  secondaryNoiseQ: number;
  secondaryNoiseGain: number;
  padWave: OscillatorType;
  padFrequenciesHz: readonly number[];
  padFilterCutoffHz: number;
  padGain: number;
  lfoTarget: "pad" | "noise";
  lfoRateHz: number;
  lfoDepthHz: number;
  sparkle: AmbientSparkleProfile | null;
}

const BASE_THEME_PROFILES: Readonly<Record<GuildTheme, BaseThemeProfile>> = {
  // Studio Lo-Fi Rain: soft stereo-filtered pink-noise rain + gentle Cmaj7 electric-pad breath.
  modern: {
    noiseKind: "pink",
    noiseFilterType: "lowpass",
    noiseCutoffHz: 1150,
    noiseQ: 0.65,
    noiseGain: 0.34,
    secondaryNoiseFilterType: "bandpass",
    secondaryNoiseCutoffHz: 2350,
    secondaryNoiseQ: 0.85,
    secondaryNoiseGain: 0.14,
    padWave: "sine",
    padFrequenciesHz: [130.81, 164.81, 196.0, 246.94],
    padFilterCutoffHz: 520,
    padGain: 0.085,
    lfoTarget: "pad",
    lfoRateHz: 0.09,
    lfoDepthHz: 110,
    sparkle: null,
  },
  // Guildhall Hearth & Breeze: warm brown-noise hearth airflow + gentle pentatonic bell sparkle every 8-14s.
  fantasy: {
    noiseKind: "brown",
    noiseFilterType: "lowpass",
    noiseCutoffHz: 340,
    noiseQ: 0.8,
    noiseGain: 0.44,
    secondaryNoiseFilterType: "bandpass",
    secondaryNoiseCutoffHz: 780,
    secondaryNoiseQ: 1.1,
    secondaryNoiseGain: 0.11,
    padWave: "triangle",
    padFrequenciesHz: [146.83, 220.0, 293.66],
    padFilterCutoffHz: 420,
    padGain: 0.06,
    lfoTarget: "noise",
    lfoRateHz: 0.14,
    lfoDepthHz: 75,
    sparkle: {
      minIntervalMs: 8000,
      maxIntervalMs: 14000,
      scaleHz: [587.33, 659.25, 783.99, 880.0, 1046.5, 1174.66],
      gain: 0.055,
      durationSec: 1.8,
    },
  },
  // Neo-Tokyo Rooftop Rain: crisp filtered rooftop rain + calm warm velvet synth drone (zero harsh buzz).
  cyberpunk: {
    noiseKind: "pink",
    noiseFilterType: "bandpass",
    noiseCutoffHz: 1650,
    noiseQ: 0.75,
    noiseGain: 0.28,
    secondaryNoiseFilterType: "lowpass",
    secondaryNoiseCutoffHz: 520,
    secondaryNoiseQ: 0.7,
    secondaryNoiseGain: 0.22,
    padWave: "sine",
    padFrequenciesHz: [73.42, 110.0, 146.83, 185.0],
    padFilterCutoffHz: 380,
    padGain: 0.11,
    lfoTarget: "pad",
    lfoRateHz: 0.075,
    lfoDepthHz: 95,
    sparkle: null,
  },
};

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Clamp a numeric ambient volume to `[0, 1]`, falling back safely on invalid or non-finite values. */
export function clampAmbientVolume(value: unknown, fallback = DEFAULT_AMBIENT_CONFIG.volume): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(1, Math.max(0, value));
}

/** Resolve the deterministic Web Audio synthesis parameters for a `(GuildTheme, LightingMood)` pair. */
export function resolveAmbientProfile(theme: GuildTheme, mood: LightingMood): AmbientProfile {
  const base = BASE_THEME_PROFILES[theme];
  const mod = MOOD_MODULATION[mood];
  return {
    id: `${theme}:${mood}`,
    theme,
    mood,
    noiseKind: base.noiseKind,
    noiseFilterType: base.noiseFilterType,
    noiseCutoffHz: round2(base.noiseCutoffHz * mod.noiseCutoffScale),
    noiseQ: base.noiseQ,
    noiseGain: round2(base.noiseGain * mod.noiseGainScale),
    secondaryNoiseFilterType: base.secondaryNoiseFilterType,
    secondaryNoiseCutoffHz: round2(base.secondaryNoiseCutoffHz * mod.secondaryCutoffScale),
    secondaryNoiseQ: base.secondaryNoiseQ,
    secondaryNoiseGain: round2(base.secondaryNoiseGain * mod.noiseGainScale),
    padWave: base.padWave,
    padFrequenciesHz: base.padFrequenciesHz,
    padFilterCutoffHz: round2(base.padFilterCutoffHz * mod.padCutoffScale),
    padGain: round2(base.padGain * mod.padGainScale),
    lfoTarget: base.lfoTarget,
    lfoRateHz: base.lfoRateHz,
    lfoDepthHz: round2(base.lfoDepthHz * mod.padCutoffScale),
    sparkle: base.sparkle
      ? {
          ...base.sparkle,
          scaleHz: base.sparkle.scaleHz.map((hz) => round2(hz * mod.sparklePitchScale)),
        }
      : null,
  };
}

function defaultBrowserStorage(): AmbientStorage | null {
  try {
    if (typeof window === "undefined") return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

/** Read atomic ambient preferences safely from storage (JSON key with legacy key fallback). */
export function loadAmbientConfig(storage: AmbientStorage | null | undefined = defaultBrowserStorage()): AmbientConfig {
  if (!storage) return { ...DEFAULT_AMBIENT_CONFIG };
  try {
    const rawCombined = storage.getItem(AMBIENT_STORAGE_KEY);
    if (rawCombined !== null) {
      const parsed: unknown = JSON.parse(rawCombined);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>;
        const enabled =
          Object.prototype.hasOwnProperty.call(rec, "enabled") && typeof rec.enabled === "boolean"
            ? rec.enabled
            : DEFAULT_AMBIENT_CONFIG.enabled;
        const volume = Object.prototype.hasOwnProperty.call(rec, "volume")
          ? clampAmbientVolume(rec.volume, DEFAULT_AMBIENT_CONFIG.volume)
          : DEFAULT_AMBIENT_CONFIG.volume;
        return { enabled, volume };
      }
    }
  } catch {
    // Restricted storage or malformed JSON: fall through to legacy keys / defaults.
  }

  let enabled = DEFAULT_AMBIENT_CONFIG.enabled;
  let volume = DEFAULT_AMBIENT_CONFIG.volume;
  try {
    const rawEnabled = storage.getItem(AMBIENT_ENABLED_STORAGE_KEY);
    if (rawEnabled === "true") enabled = true;
    else if (rawEnabled === "false") enabled = false;
  } catch {
    // Restricted storage: keep default OFF state.
  }
  try {
    const rawVolume = storage.getItem(AMBIENT_VOLUME_STORAGE_KEY);
    if (rawVolume !== null && rawVolume.trim() !== "") {
      const parsed = Number(rawVolume);
      volume = clampAmbientVolume(parsed, DEFAULT_AMBIENT_CONFIG.volume);
    }
  } catch {
    // Restricted storage: keep default volume.
  }
  return { enabled, volume };
}

/** Persist patched ambient preferences atomically under one JSON key without throwing on storage errors. */
export function saveAmbientConfig(
  storage: AmbientStorage | null | undefined,
  patch: Partial<AmbientConfig>,
  current?: AmbientConfig,
): AmbientConfig {
  const base = current ?? loadAmbientConfig(storage);
  const next: AmbientConfig = {
    enabled: typeof patch.enabled === "boolean" ? patch.enabled : base.enabled,
    volume: patch.volume === undefined ? base.volume : clampAmbientVolume(patch.volume, base.volume),
  };
  if (storage && (patch.enabled !== undefined || patch.volume !== undefined)) {
    try {
      storage.setItem(AMBIENT_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Storage write denied: keep in-memory preference with zero half-commit.
    }
  }
  return next;
}

interface ActiveSceneGraph {
  profileId: AmbientProfile["id"];
  sceneGain: GainNode;
  sources: Set<AudioScheduledSourceNode>;
  nodes: Set<AudioNode>;
  sparkleTimer: number | null;
  disposed: boolean;
  cleanedUp: boolean;
}

let config: AmbientConfig = loadAmbientConfig();
let currentTheme: GuildTheme = DEFAULT_GUILD_THEME;
let currentMood: LightingMood = "morning";
let context: AudioContext | null = null;
let master: GainNode | null = null;
let activeGraph: ActiveSceneGraph | null = null;
let unlockArmed = false;
let visibilityArmed = false;
let activeFlag = false;
let stoppedByUser = false;
let suspendPending = false;
/** Monotonic generation fencing async `suspend()`, `resume()`, fade cleanups, and `disposeAmbientAudio()`. */
let lifecycleGen = 0;
let pendingSuspendTimer: number | null = null;
const pendingCleanupTimers = new Set<number>();
const fadingGraphs = new Set<ActiveSceneGraph>();
const noiseBuffers = new Map<AmbientNoiseKind, AudioBuffer>();

function getAudioContextCtor(): typeof AudioContext | null {
  if (typeof window === "undefined") return null;
  const ctor = window.AudioContext ?? (window as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  return ctor ?? null;
}

function isDocumentHidden(): boolean {
  if (typeof document === "undefined") return false;
  return document.visibilityState === "hidden";
}

function clearPendingSuspend(): void {
  if (pendingSuspendTimer !== null && typeof window !== "undefined") {
    window.clearTimeout(pendingSuspendTimer);
  }
  pendingSuspendTimer = null;
}

function ensureContext(): AudioContext | null {
  if (context) return context;
  const Ctor = getAudioContextCtor();
  if (!Ctor) return null;
  try {
    context = new Ctor();
  } catch {
    return null;
  }
  return context;
}

function ensureMaster(ctx: AudioContext): GainNode {
  if (!master) {
    master = ctx.createGain();
    master.gain.setValueAtTime(config.volume, ctx.currentTime);
    master.connect(ctx.destination);
  }
  return master;
}

/** Deterministic PRNG for clean, repeatable noise buffer synthesis without Math.random bias. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Build a seamless-looping 3-second stereo pink or brown noise buffer purely in memory. */
function getNoiseBuffer(ctx: AudioContext, kind: AmbientNoiseKind): AudioBuffer {
  const cached = noiseBuffers.get(kind);
  if (cached && cached.sampleRate === ctx.sampleRate) return cached;

  const durationSec = 3;
  const length = Math.max(4096, Math.floor(ctx.sampleRate * durationSec));
  const buffer = ctx.createBuffer(2, length, ctx.sampleRate);
  const fadeSamples = Math.min(2048, Math.floor(length / 8));
  const totalLength = length + fadeSamples;

  for (let channel = 0; channel < 2; channel += 1) {
    const out = buffer.getChannelData(channel);
    const raw = new Float32Array(totalLength);
    const rand = mulberry32((kind === "pink" ? 0x51a7c3 : 0x9b2e41) + channel * 7919);

    if (kind === "pink") {
      // Paul Kellet 7-stage pink noise filter.
      let b0 = 0;
      let b1 = 0;
      let b2 = 0;
      let b3 = 0;
      let b4 = 0;
      let b5 = 0;
      let b6 = 0;
      for (let i = 0; i < totalLength; i += 1) {
        const white = rand() * 2 - 1;
        b0 = 0.99886 * b0 + white * 0.0555179;
        b1 = 0.99332 * b1 + white * 0.0750759;
        b2 = 0.96900 * b2 + white * 0.153852;
        b3 = 0.86650 * b3 + white * 0.3104856;
        b4 = 0.55000 * b4 + white * 0.5329522;
        b5 = -0.7616 * b5 - white * 0.016898;
        raw[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.045;
        b6 = white * 0.115926;
      }
    } else {
      // Leaky-integrator brown noise for warm hearth / cozy room rumble.
      let last = 0;
      let sum = 0;
      for (let i = 0; i < totalLength; i += 1) {
        const white = rand() * 2 - 1;
        last = (last + 0.024 * white) / 1.024;
        const sample = last * 2.8;
        raw[i] = sample;
        sum += sample;
      }
      const mean = sum / totalLength;
      for (let i = 0; i < totalLength; i += 1) {
        raw[i] = Math.max(-0.9, Math.min(0.9, (raw[i] ?? 0) - mean));
      }
    }

    for (let i = 0; i < length; i += 1) {
      out[i] = raw[i] ?? 0;
    }

    // Contiguous equal-power overlap-add crossfade: `out[0]` starts at `raw[length]` (the exact
    // continuation after `out[length - 1] = raw[length - 1]`) and blends into `raw[fadeSamples]`.
    for (let i = 0; i < fadeSamples; i += 1) {
      const angle = (i / fadeSamples) * Math.PI * 0.5;
      const head = raw[i] ?? 0;
      const tailContinuation = raw[length + i] ?? 0;
      out[i] = head * Math.sin(angle) + tailContinuation * Math.cos(angle);
    }
  }

  noiseBuffers.set(kind, buffer);
  return buffer;
}

function stopAndDisconnectGraph(graph: ActiveSceneGraph): void {
  if (graph.cleanedUp) return;
  graph.cleanedUp = true;
  if (graph.sparkleTimer !== null && typeof window !== "undefined") {
    window.clearTimeout(graph.sparkleTimer);
    graph.sparkleTimer = null;
  }
  for (const source of [...graph.sources]) {
    source.onended = null;
    try {
      source.stop();
    } catch {
      // Source may already be stopped.
    }
  }
  for (const node of [...graph.nodes]) {
    try {
      node.disconnect();
    } catch {
      // Node may already be disconnected.
    }
  }
  graph.sources.clear();
  graph.nodes.clear();
}

function teardownGraph(graph: ActiveSceneGraph, fadeOut: boolean): void {
  if (graph.disposed) return;
  graph.disposed = true;
  if (graph.sparkleTimer !== null && typeof window !== "undefined") {
    window.clearTimeout(graph.sparkleTimer);
    graph.sparkleTimer = null;
  }
  const ctx = context;
  if (!fadeOut || !ctx || ctx.state !== "running" || typeof window === "undefined") {
    try {
      if (ctx) {
        graph.sceneGain.gain.cancelScheduledValues(ctx.currentTime);
        graph.sceneGain.gain.setValueAtTime(0, ctx.currentTime);
      }
    } catch {
      // Ignore parameter errors on closing context.
    }
    stopAndDisconnectGraph(graph);
    return;
  }

  const now = ctx.currentTime;
  const stopAt = now + AMBIENT_FADE_OUT_SEC + 0.02;
  try {
    const currentVal = graph.sceneGain.gain.value;
    graph.sceneGain.gain.cancelScheduledValues(now);
    graph.sceneGain.gain.setValueAtTime(currentVal, now);
    graph.sceneGain.gain.linearRampToValueAtTime(0, now + AMBIENT_FADE_OUT_SEC);
    // Schedule source termination on the audio clock so audio stops even if JS timers throttle.
    for (const source of [...graph.sources]) {
      try {
        source.stop(stopAt);
      } catch {
        // Source may already have a scheduled stop.
      }
    }
  } catch {
    stopAndDisconnectGraph(graph);
    return;
  }

  fadingGraphs.add(graph);
  const teardownGen = lifecycleGen;
  const timerId = window.setTimeout(() => {
    pendingCleanupTimers.delete(timerId);
    if (graph.cleanedUp || !fadingGraphs.has(graph)) return;
    // Always disconnect the faded-out graph unless dispose already cleaned it.
    void teardownGen;
    fadingGraphs.delete(graph);
    stopAndDisconnectGraph(graph);
  }, Math.ceil(AMBIENT_FADE_OUT_SEC * 1000) + 60);
  pendingCleanupTimers.add(timerId);
}

function triggerSparkleNote(ctx: AudioContext, graph: ActiveSceneGraph, sparkle: AmbientSparkleProfile): void {
  if (graph.disposed || graph.cleanedUp || sparkle.scaleHz.length === 0) return;
  const freq = sparkle.scaleHz[Math.floor(Math.random() * sparkle.scaleHz.length)] ?? sparkle.scaleHz[0];
  if (!freq || !Number.isFinite(freq)) return;
  const start = ctx.currentTime + 0.02;

  const playVoice = (hz: number, peak: number, dur: number): void => {
    const osc = ctx.createOscillator();
    const env = ctx.createGain();
    graph.sources.add(osc);
    graph.nodes.add(osc);
    graph.nodes.add(env);
    osc.type = "sine";
    osc.frequency.setValueAtTime(hz, start);
    env.gain.setValueAtTime(0.0001, start);
    env.gain.linearRampToValueAtTime(peak, start + 0.045);
    env.gain.exponentialRampToValueAtTime(0.0001, start + dur);
    osc.connect(env);
    env.connect(graph.sceneGain);
    osc.onended = () => {
      graph.sources.delete(osc);
      graph.nodes.delete(osc);
      graph.nodes.delete(env);
      try {
        osc.disconnect();
        env.disconnect();
      } catch {
        // Already disconnected.
      }
    };
    osc.start(start);
    osc.stop(start + dur + 0.05);
  };

  playVoice(freq, sparkle.gain, sparkle.durationSec);
  playVoice(freq * 2, sparkle.gain * 0.25, sparkle.durationSec * 0.55);
}

function scheduleNextSparkle(ctx: AudioContext, graph: ActiveSceneGraph, sparkle: AmbientSparkleProfile): void {
  if (graph.disposed || graph.cleanedUp || typeof window === "undefined") return;
  const span = Math.max(0, sparkle.maxIntervalMs - sparkle.minIntervalMs);
  const delayMs = Math.round(sparkle.minIntervalMs + Math.random() * span);
  graph.sparkleTimer = window.setTimeout(() => {
    graph.sparkleTimer = null;
    if (graph.disposed || graph.cleanedUp || !context || context !== ctx || context.state !== "running") return;
    try {
      triggerSparkleNote(ctx, graph, sparkle);
    } catch {
      // Audio graph failures are never user-facing.
    }
    scheduleNextSparkle(ctx, graph, sparkle);
  }, delayMs);
}

function buildSceneGraph(ctx: AudioContext, out: GainNode, profile: AmbientProfile): ActiveSceneGraph {
  const now = ctx.currentTime;
  const sceneGain = ctx.createGain();
  sceneGain.gain.setValueAtTime(0, now);
  sceneGain.gain.linearRampToValueAtTime(1, now + AMBIENT_FADE_IN_SEC);
  sceneGain.connect(out);

  const sources = new Set<AudioScheduledSourceNode>();
  const nodes = new Set<AudioNode>([sceneGain]);

  // Primary + secondary filtered noise bed (stereo width via gentle complementary pan when available).
  const noiseSource = ctx.createBufferSource();
  noiseSource.buffer = getNoiseBuffer(ctx, profile.noiseKind);
  noiseSource.loop = true;

  const primaryFilter = ctx.createBiquadFilter();
  primaryFilter.type = profile.noiseFilterType;
  primaryFilter.frequency.setValueAtTime(profile.noiseCutoffHz, now);
  primaryFilter.Q.setValueAtTime(profile.noiseQ, now);

  const primaryGain = ctx.createGain();
  primaryGain.gain.setValueAtTime(profile.noiseGain, now);

  const secondaryFilter = ctx.createBiquadFilter();
  secondaryFilter.type = profile.secondaryNoiseFilterType;
  secondaryFilter.frequency.setValueAtTime(profile.secondaryNoiseCutoffHz, now);
  secondaryFilter.Q.setValueAtTime(profile.secondaryNoiseQ, now);

  const secondaryGain = ctx.createGain();
  secondaryGain.gain.setValueAtTime(profile.secondaryNoiseGain, now);

  noiseSource.connect(primaryFilter);
  primaryFilter.connect(primaryGain);
  noiseSource.connect(secondaryFilter);
  secondaryFilter.connect(secondaryGain);

  if (typeof ctx.createStereoPanner === "function") {
    const leftPan = ctx.createStereoPanner();
    leftPan.pan.setValueAtTime(-0.18, now);
    const rightPan = ctx.createStereoPanner();
    rightPan.pan.setValueAtTime(0.22, now);
    primaryGain.connect(leftPan);
    leftPan.connect(sceneGain);
    secondaryGain.connect(rightPan);
    rightPan.connect(sceneGain);
    nodes.add(leftPan);
    nodes.add(rightPan);
  } else {
    primaryGain.connect(sceneGain);
    secondaryGain.connect(sceneGain);
  }

  noiseSource.start(now);
  sources.add(noiseSource);
  nodes.add(noiseSource);
  nodes.add(primaryFilter);
  nodes.add(primaryGain);
  nodes.add(secondaryFilter);
  nodes.add(secondaryGain);

  // Warm breathing harmonic pad / velvet drone.
  const padFilter = ctx.createBiquadFilter();
  padFilter.type = "lowpass";
  padFilter.frequency.setValueAtTime(profile.padFilterCutoffHz, now);
  padFilter.Q.setValueAtTime(0.65, now);

  const padGain = ctx.createGain();
  padGain.gain.setValueAtTime(profile.padGain, now);
  padFilter.connect(padGain);
  padGain.connect(sceneGain);
  nodes.add(padFilter);
  nodes.add(padGain);

  const voiceCount = Math.max(1, profile.padFrequenciesHz.length);
  profile.padFrequenciesHz.forEach((freq, index) => {
    const osc = ctx.createOscillator();
    const voiceGain = ctx.createGain();
    osc.type = profile.padWave;
    osc.frequency.setValueAtTime(freq, now);
    // Subtle symmetrical micro-detune for warm organic shimmer without dissonance.
    const offset = (index - (voiceCount - 1) / 2) * 2.4;
    osc.detune.setValueAtTime(offset, now);
    voiceGain.gain.setValueAtTime(1 / voiceCount, now);
    osc.connect(voiceGain);
    voiceGain.connect(padFilter);
    osc.start(now);
    sources.add(osc);
    nodes.add(osc);
    nodes.add(voiceGain);
  });

  // Slow organic LFO modulation on pad or hearth airflow filter.
  const lfo = ctx.createOscillator();
  const lfoGain = ctx.createGain();
  lfo.type = "sine";
  lfo.frequency.setValueAtTime(profile.lfoRateHz, now);
  lfoGain.gain.setValueAtTime(profile.lfoDepthHz, now);
  lfo.connect(lfoGain);
  lfoGain.connect(profile.lfoTarget === "noise" ? primaryFilter.frequency : padFilter.frequency);
  lfo.start(now);
  sources.add(lfo);
  nodes.add(lfo);
  nodes.add(lfoGain);

  const graph: ActiveSceneGraph = {
    profileId: profile.id,
    sceneGain,
    sources,
    nodes,
    sparkleTimer: null,
    disposed: false,
    cleanedUp: false,
  };

  if (profile.sparkle) {
    scheduleNextSparkle(ctx, graph, profile.sparkle);
  }

  return graph;
}

function shouldBePlaying(): boolean {
  return config.enabled && config.volume > 0 && !stoppedByUser && !isDocumentHidden();
}

function handleVisibilityChange(): void {
  if (!config.enabled || stoppedByUser) return;
  if (isDocumentHidden()) {
    fadeOutAndPause(true);
  } else {
    activateIfPossible();
  }
}

function armVisibility(): void {
  if (visibilityArmed || typeof document === "undefined" || typeof document.addEventListener !== "function") return;
  visibilityArmed = true;
  document.addEventListener("visibilitychange", handleVisibilityChange);
}

function disarmVisibility(): void {
  if (!visibilityArmed || typeof document === "undefined" || typeof document.removeEventListener !== "function") return;
  visibilityArmed = false;
  document.removeEventListener("visibilitychange", handleVisibilityChange);
}

function handleUnlockGesture(): void {
  if (!shouldBePlaying()) {
    disarmUnlock();
    return;
  }
  const gen = lifecycleGen;
  const ctx = ensureContext();
  if (!ctx) return;
  if (ctx.state === "running" && !suspendPending) {
    disarmUnlock();
    activateIfPossible();
    return;
  }
  const ctxRef = ctx;
  ctxRef
    .resume()
    .then(() => {
      if (gen !== lifecycleGen || ctxRef !== context || !shouldBePlaying()) return;
      if (ctxRef.state === "running" && !suspendPending) {
        disarmUnlock();
        activateIfPossible();
      }
    })
    .catch(() => undefined);
}

function armUnlock(): void {
  if (unlockArmed || typeof window === "undefined" || typeof window.addEventListener !== "function") return;
  unlockArmed = true;
  window.addEventListener("pointerdown", handleUnlockGesture);
  window.addEventListener("keydown", handleUnlockGesture);
}

function disarmUnlock(): void {
  if (!unlockArmed || typeof window === "undefined" || typeof window.removeEventListener !== "function") return;
  unlockArmed = false;
  window.removeEventListener("pointerdown", handleUnlockGesture);
  window.removeEventListener("keydown", handleUnlockGesture);
}

function fadeOutAndPause(suspendContext: boolean): void {
  clearPendingSuspend();
  const pauseGen = ++lifecycleGen;
  activeFlag = false;
  const previous = activeGraph;
  activeGraph = null;
  if (previous) {
    teardownGraph(previous, true);
  }
  if (suspendContext && context && context.state === "running" && typeof window !== "undefined") {
    const ctxRef = context;
    pendingSuspendTimer = window.setTimeout(() => {
      pendingSuspendTimer = null;
      if (pauseGen !== lifecycleGen || activeFlag || ctxRef !== context || ctxRef.state !== "running") return;
      suspendPending = true;
      void ctxRef
        .suspend()
        .catch(() => undefined)
        .finally(() => {
          if (ctxRef === context) suspendPending = false;
          // Reconcile desired playback whether `suspend()` resolved or rejected so a visible tab is never left silent.
          if (ctxRef === context && shouldBePlaying()) {
            activateIfPossible();
          }
        });
    }, Math.ceil(AMBIENT_FADE_OUT_SEC * 1000) + 80);
  }
}

function activateIfPossible(): void {
  clearPendingSuspend();
  if (!shouldBePlaying()) {
    fadeOutAndPause(isDocumentHidden());
    return;
  }
  const gen = ++lifecycleGen;
  armVisibility();
  const profile = resolveAmbientProfile(currentTheme, currentMood);

  // In headless Node (no AudioContext), still track logical playback state cleanly.
  const ctx = ensureContext();
  if (!ctx) {
    activeFlag = true;
    return;
  }

  if (ctx.state !== "running" || suspendPending) {
    activeFlag = false;
    armUnlock();
    const ctxRef = ctx;
    void ctxRef
      .resume()
      .then(() => {
        if (gen !== lifecycleGen || ctxRef !== context || !shouldBePlaying()) return;
        if (ctxRef.state === "running" && !suspendPending) {
          disarmUnlock();
          activateIfPossible();
        }
      })
      .catch(() => undefined);
    return;
  }

  try {
    const out = ensureMaster(ctx);
    const now = ctx.currentTime;
    out.gain.cancelScheduledValues(now);
    out.gain.setValueAtTime(out.gain.value, now);
    out.gain.linearRampToValueAtTime(config.volume, now + 0.06);

    if (activeGraph && activeGraph.profileId === profile.id && !activeGraph.disposed) {
      activeFlag = true;
      return;
    }
    const previous = activeGraph;
    activeGraph = buildSceneGraph(ctx, out, profile);
    activeFlag = true;
    if (previous) {
      teardownGraph(previous, true);
    }
  } catch {
    // Audio graph failures are never user-facing.
  }
}

/** Return a copy of the current ambient audio preferences. */
export function getAmbientConfig(): AmbientConfig {
  return { ...config };
}

/** Return the currently synchronized theme & mood pair. */
export function getAmbientScene(): { theme: GuildTheme; mood: LightingMood } {
  return { theme: currentTheme, mood: currentMood };
}

/** Whether ambient playback is currently active (true when enabled, audible, visible, and started). */
export function isAmbientActive(): boolean {
  return activeFlag;
}

/** Update ambient preferences, persist atomically, and smoothly start/update/stop playback. */
export function configureAmbient(patch: Partial<AmbientConfig>): AmbientConfig {
  config = saveAmbientConfig(defaultBrowserStorage(), patch, config);
  if (!config.enabled || config.volume <= 0) {
    if (!config.enabled) {
      stoppedByUser = false;
      disarmVisibility();
    }
    disarmUnlock();
    fadeOutAndPause(true);
    return getAmbientConfig();
  }

  stoppedByUser = false;
  if (context && master && context.state === "running" && !suspendPending) {
    try {
      const now = context.currentTime;
      master.gain.cancelScheduledValues(now);
      master.gain.setValueAtTime(master.gain.value, now);
      master.gain.linearRampToValueAtTime(config.volume, now + 0.06);
    } catch {
      // Ignore parameter errors.
    }
  }
  activateIfPossible();
  return getAmbientConfig();
}

/** Sync the active GuildTheme & LightingMood, crossfading smoothly when ambient is playing. */
export function syncAmbientScene(theme: GuildTheme, mood: LightingMood): void {
  currentTheme = theme;
  currentMood = mood;
  if (!config.enabled || stoppedByUser) return;
  activateIfPossible();
}

/** Smoothly fade out and stop active ambient playback without altering persisted preferences. */
export function stopAmbient(): void {
  stoppedByUser = true;
  disarmUnlock();
  fadeOutAndPause(true);
}

/** Immediately tear down all Web Audio nodes, timers, listeners, and the AudioContext. */
export function disposeAmbientAudio(): void {
  lifecycleGen += 1;
  suspendPending = false;
  disarmUnlock();
  disarmVisibility();
  clearPendingSuspend();
  activeFlag = false;
  if (typeof window !== "undefined") {
    for (const timerId of pendingCleanupTimers) {
      window.clearTimeout(timerId);
    }
  }
  pendingCleanupTimers.clear();

  const previous = activeGraph;
  activeGraph = null;
  if (previous) {
    teardownGraph(previous, false);
  }
  for (const fading of fadingGraphs) {
    stopAndDisconnectGraph(fading);
  }
  fadingGraphs.clear();
  if (master) {
    try {
      master.disconnect();
    } catch {
      // Already disconnected.
    }
    master = null;
  }
  noiseBuffers.clear();
  if (context) {
    const closing = context;
    context = null;
    if (typeof closing.close === "function" && closing.state !== "closed") {
      void closing.close().catch(() => undefined);
    }
  }
}
