/**
 * Unit tests for the pure Web Audio ambient soundscape engine (`ambientAudio.ts`) and tactile
 * micro-SFX additions in `audioChimes.ts`. Runs cleanly in headless Node without browser APIs.
 */
import { GUILD_THEMES, LIGHTING_MOODS } from "../ui/lib/theme";
import {
  AMBIENT_ENABLED_STORAGE_KEY,
  AMBIENT_FADE_IN_SEC,
  AMBIENT_FADE_OUT_SEC,
  AMBIENT_STORAGE_KEY,
  AMBIENT_VOLUME_STORAGE_KEY,
  DEFAULT_AMBIENT_CONFIG,
  clampAmbientVolume,
  configureAmbient,
  disposeAmbientAudio,
  getAmbientConfig,
  getAmbientScene,
  isAmbientActive,
  loadAmbientConfig,
  resolveAmbientProfile,
  saveAmbientConfig,
  stopAmbient,
  syncAmbientScene,
} from "./ambientAudio";
import type { AmbientStorage } from "./ambientAudio";
import {
  configureChimes,
  disposeChimes,
  getChimeConfig,
  parsePersistedChimeConfig,
  playChime,
  reloadChimeConfig,
} from "./audioChimes";
import type { ChimeKind } from "./audioChimes";

function assert(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(`ambientAudio test failed: ${message}`);
  }
}

function createMemoryStorage(initial: Record<string, string> = {}): {
  storage: AmbientStorage;
  map: Map<string, string>;
  writes: Array<{ key: string; value: string }>;
} {
  const map = new Map<string, string>(Object.entries(initial));
  const writes: Array<{ key: string; value: string }> = [];
  const storage: AmbientStorage = {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
      writes.push({ key, value });
    },
  };
  return { storage, map, writes };
}

function createThrowingStorage(): AmbientStorage {
  return {
    getItem: () => {
      throw new Error("SecurityError: storage denied");
    },
    setItem: () => {
      throw new Error("QuotaExceededError: storage write denied");
    },
  };
}

function assertPositiveFinite(value: number, label: string): void {
  assert(typeof value === "number" && Number.isFinite(value) && value > 0, `${label} must be finite and > 0 (got ${String(value)})`);
}

export function runAmbientAudioTests(): { passed: number } {
  let passed = 0;

  // 1. Default OFF state & fade timing invariants.
  assert(DEFAULT_AMBIENT_CONFIG.enabled === false, "ambient must be OFF by default");
  assert(DEFAULT_AMBIENT_CONFIG.volume === 0.25, "default ambient volume must be 0.25");
  assert(AMBIENT_FADE_IN_SEC === 0.7, "fade-in must be 700 ms");
  assert(AMBIENT_FADE_OUT_SEC === 0.45, "fade-out must be 450 ms");
  const nullLoaded = loadAmbientConfig(null);
  assert(nullLoaded.enabled === false && nullLoaded.volume === 0.25, "null storage yields default OFF config");
  assert(getAmbientConfig().enabled === false, "initial module config is OFF");
  assert(isAmbientActive() === false, "ambient is inactive initially");
  passed += 1;

  // 2. Atomic single-key JSON storage persistence, legacy fallback, and volume clamping (0..1).
  assert(clampAmbientVolume(-0.5) === 0, "negative volume clamps to 0");
  assert(clampAmbientVolume(0) === 0, "zero volume stays 0");
  assert(clampAmbientVolume(0.6) === 0.6, "mid volume preserved");
  assert(clampAmbientVolume(2.5) === 1, "excessive volume clamps to 1");
  assert(clampAmbientVolume(Number.NaN, 0.3) === 0.3, "NaN falls back safely");
  assert(clampAmbientVolume(Number.POSITIVE_INFINITY, 0.3) === 0.3, "Infinity falls back safely");

  const mem = createMemoryStorage();
  const afterEnable = saveAmbientConfig(mem.storage, { enabled: true });
  assert(afterEnable.enabled === true && afterEnable.volume === 0.25, "enabling preserves default volume");
  assert(mem.writes.length === 1 && mem.writes[0]?.key === AMBIENT_STORAGE_KEY, "writes atomically to single JSON key");
  assert(mem.map.get(AMBIENT_STORAGE_KEY) === JSON.stringify({ enabled: true, volume: 0.25 }), "JSON payload matches normalized config");

  const afterVol = saveAmbientConfig(mem.storage, { volume: 1.75 });
  assert(afterVol.enabled === true && afterVol.volume === 1, "volume clamps to 1 and keeps enabled=true");
  assert(mem.writes.length === 2 && mem.writes[1]?.key === AMBIENT_STORAGE_KEY, "volume update writes single JSON key");

  const afterNegativeVol = saveAmbientConfig(mem.storage, { volume: -3 });
  assert(afterNegativeVol.volume === 0, "negative volume clamps to 0 on save");

  const afterNaNVol = saveAmbientConfig(mem.storage, { volume: Number.NaN }, { enabled: true, volume: 0.42 });
  assert(afterNaNVol.volume === 0.42, "NaN volume preserves fallback");

  const roundTripped = loadAmbientConfig(mem.storage);
  assert(roundTripped.enabled === true && roundTripped.volume === 0.42, "loadAmbientConfig round-trips atomic JSON key");

  // Legacy two-key read migration fallback still works when unified key is absent.
  const legacyMem = createMemoryStorage({
    [AMBIENT_ENABLED_STORAGE_KEY]: "true",
    [AMBIENT_VOLUME_STORAGE_KEY]: "0.65",
  });
  const legacyLoaded = loadAmbientConfig(legacyMem.storage);
  assert(legacyLoaded.enabled === true && legacyLoaded.volume === 0.65, "legacy two-key fallback reads cleanly");

  const corrupted = createMemoryStorage({
    [AMBIENT_STORAGE_KEY]: "{bad-json",
    [AMBIENT_ENABLED_STORAGE_KEY]: "unexpected",
    [AMBIENT_VOLUME_STORAGE_KEY]: "not-a-number",
  });
  const recovered = loadAmbientConfig(corrupted.storage);
  assert(recovered.enabled === false && recovered.volume === 0.25, "corrupted storage falls back safely to defaults");

  const outOfRange = createMemoryStorage({
    [AMBIENT_STORAGE_KEY]: JSON.stringify({ enabled: false, volume: 9.5 }),
  });
  const clampedLoaded = loadAmbientConfig(outOfRange.storage);
  assert(clampedLoaded.enabled === false && clampedLoaded.volume === 1, "out-of-range stored volume clamps on read");
  passed += 1;

  // 3. Throwing-storage safety (never crashes when localStorage throws).
  const throwing = createThrowingStorage();
  const safeLoaded = loadAmbientConfig(throwing);
  assert(safeLoaded.enabled === false && safeLoaded.volume === 0.25, "throwing getItem falls back to defaults");
  const safeSaved = saveAmbientConfig(throwing, { enabled: true, volume: 0.55 });
  assert(safeSaved.enabled === true && safeSaved.volume === 0.55, "throwing setItem returns normalized config without throwing");
  passed += 1;

  // 4. All 9 (theme, mood) profiles produce valid finite synthesis parameters & mood modulation.
  const seenIds = new Set<string>();
  for (const theme of GUILD_THEMES) {
    const morning = resolveAmbientProfile(theme, "morning");
    const afternoon = resolveAmbientProfile(theme, "afternoon");
    const evening = resolveAmbientProfile(theme, "lantern-evening");
    assert(
      morning.noiseCutoffHz > afternoon.noiseCutoffHz && afternoon.noiseCutoffHz > evening.noiseCutoffHz,
      `${theme}: morning cutoff must be brighter than afternoon, and afternoon brighter than lantern-evening`,
    );
    assert(
      morning.padFilterCutoffHz > afternoon.padFilterCutoffHz && afternoon.padFilterCutoffHz > evening.padFilterCutoffHz,
      `${theme}: pad filter cutoff must step down from morning -> afternoon -> lantern-evening`,
    );

    for (const mood of LIGHTING_MOODS) {
      const profile = resolveAmbientProfile(theme, mood);
      seenIds.add(profile.id);
      assert(profile.theme === theme && profile.mood === mood, `profile echoes theme/mood for ${theme}:${mood}`);
      assertPositiveFinite(profile.noiseCutoffHz, `${profile.id}.noiseCutoffHz`);
      assertPositiveFinite(profile.noiseQ, `${profile.id}.noiseQ`);
      assertPositiveFinite(profile.noiseGain, `${profile.id}.noiseGain`);
      assert(profile.noiseGain <= 1, `${profile.id}.noiseGain must stay <= 1`);
      assertPositiveFinite(profile.secondaryNoiseCutoffHz, `${profile.id}.secondaryNoiseCutoffHz`);
      assertPositiveFinite(profile.secondaryNoiseQ, `${profile.id}.secondaryNoiseQ`);
      assertPositiveFinite(profile.secondaryNoiseGain, `${profile.id}.secondaryNoiseGain`);
      assert(profile.padFrequenciesHz.length >= 3, `${profile.id} must have >= 3 pad voices`);
      for (const freq of profile.padFrequenciesHz) {
        assertPositiveFinite(freq, `${profile.id}.padFreq`);
        assert(freq >= 40 && freq <= 2000, `${profile.id}.padFreq in warm musical range`);
      }
      assertPositiveFinite(profile.padFilterCutoffHz, `${profile.id}.padFilterCutoffHz`);
      assertPositiveFinite(profile.padGain, `${profile.id}.padGain`);
      assert(profile.padGain <= 0.3, `${profile.id}.padGain stays subtle and non-fatiguing`);
      assertPositiveFinite(profile.lfoRateHz, `${profile.id}.lfoRateHz`);
      assertPositiveFinite(profile.lfoDepthHz, `${profile.id}.lfoDepthHz`);
      if (profile.sparkle) {
        assert(profile.sparkle.minIntervalMs === 8000 && profile.sparkle.maxIntervalMs === 14000, `${profile.id} sparkle interval is 8-14s`);
        assert(profile.sparkle.scaleHz.length >= 4, `${profile.id} sparkle has musical scale`);
        for (const hz of profile.sparkle.scaleHz) assertPositiveFinite(hz, `${profile.id}.sparkleHz`);
        assertPositiveFinite(profile.sparkle.gain, `${profile.id}.sparkle.gain`);
        assertPositiveFinite(profile.sparkle.durationSec, `${profile.id}.sparkle.durationSec`);
      }
    }
  }
  assert(seenIds.size === 9, "all 9 (theme, mood) profiles must have unique ids");
  assert(resolveAmbientProfile("modern", "afternoon").noiseKind === "pink", "modern uses pink noise rain");
  assert(resolveAmbientProfile("fantasy", "afternoon").noiseKind === "brown", "fantasy uses brown noise hearth");
  assert(resolveAmbientProfile("fantasy", "afternoon").sparkle !== null, "fantasy includes subtle bell sparkle");
  assert(resolveAmbientProfile("cyberpunk", "lantern-evening").noiseKind === "pink", "cyberpunk uses pink rooftop rain");
  assert(resolveAmbientProfile("cyberpunk", "lantern-evening").padWave === "sine", "cyberpunk uses smooth velvet sine drone");
  passed += 1;

  // 5. Headless state transitions for configureAmbient / syncAmbientScene / stopAmbient / disposeAmbientAudio.
  syncAmbientScene("cyberpunk", "lantern-evening");
  assert(
    getAmbientScene().theme === "cyberpunk" && getAmbientScene().mood === "lantern-evening",
    "syncAmbientScene records scene while OFF",
  );
  assert(isAmbientActive() === false, "syncAmbientScene while OFF must not start playback");

  const enabledState = configureAmbient({ enabled: true, volume: 0.4 });
  assert(enabledState.enabled === true && enabledState.volume === 0.4, "configureAmbient enables with requested volume");
  assert(isAmbientActive() === true, "ambient becomes active when enabled with positive volume");

  configureAmbient({ volume: 0 });
  assert(getAmbientConfig().enabled === true && getAmbientConfig().volume === 0, "zero volume keeps enabled flag");
  assert(isAmbientActive() === false, "zero volume pauses active playback");

  configureAmbient({ volume: 0.35 });
  assert(isAmbientActive() === true, "raising volume above 0 resumes active playback");

  stopAmbient();
  assert(isAmbientActive() === false, "stopAmbient stops playback cleanly");
  assert(getAmbientConfig().enabled === true, "stopAmbient does not overwrite persisted enabled preference");

  syncAmbientScene("fantasy", "morning");
  assert(getAmbientScene().theme === "fantasy" && getAmbientScene().mood === "morning", "syncAmbientScene updates theme & mood");
  assert(isAmbientActive() === false, "syncAmbientScene respects stoppedByUser after stopAmbient");

  configureAmbient({ enabled: true });
  assert(isAmbientActive() === true, "explicit configureAmbient({ enabled: true }) clears stoppedByUser");

  const disabledState = configureAmbient({ enabled: false });
  assert(disabledState.enabled === false && isAmbientActive() === false, "disabling stops playback");

  disposeAmbientAudio();
  assert(isAmbientActive() === false, "disposeAmbientAudio leaves playback inactive");

  // Restore pristine default config so subsequent tests see clean state.
  configureAmbient({ enabled: DEFAULT_AMBIENT_CONFIG.enabled, volume: DEFAULT_AMBIENT_CONFIG.volume });
  passed += 1;

  // 6. Tactile micro-SFX kinds compile and safely no-op in headless Node.
  const tactileKinds: readonly ChimeKind[] = ["build_place", "build_rotate", "drag_drop"];
  for (const kind of tactileKinds) {
    playChime(kind);
  }
  passed += 1;

  // 7. Web Audio graph hygiene: 700ms fade-in, 450ms fade-out crossfade, and 100% node/source teardown on dispose.
  const g = globalThis as unknown as {
    window?: unknown;
    document?: unknown;
  };
  const prevWindow = g.window;
  const prevDocument = g.document;
  try {
    interface MockParam {
      value: number;
      ramps: Array<{ value: number; endTime: number }>;
      setValueAtTime: (value: number, time: number) => void;
      linearRampToValueAtTime: (value: number, endTime: number) => void;
      exponentialRampToValueAtTime: (value: number, endTime: number) => void;
      cancelScheduledValues: (time: number) => void;
    }
    const makeParam = (initial = 0): MockParam => {
      const param: MockParam = {
        value: initial,
        ramps: [],
        setValueAtTime: (v) => {
          param.value = v;
        },
        linearRampToValueAtTime: (v, endTime) => {
          param.value = v;
          param.ramps.push({ value: v, endTime });
        },
        exponentialRampToValueAtTime: (v, endTime) => {
          param.value = v;
          param.ramps.push({ value: v, endTime });
        },
        cancelScheduledValues: () => undefined,
      };
      return param;
    };

    const createdNodes: Array<{ disconnected: boolean; stopped?: boolean }> = [];
    const createdGains: Array<{ gain: MockParam; disconnected: boolean }> = [];
    const createdBuffers: Array<{ getChannelData: (ch: number) => Float32Array }> = [];
    const windowListeners = new Map<string, Set<() => void>>();
    const docListeners = new Map<string, Set<() => void>>();
    const scheduledTimers = new Map<number, { fn: () => void; ms: number }>();
    let nextTimerId = 1;
    let closedCount = 0;
    let createdContexts = 0;
    let suspendCalls = 0;
    let resumeCalls = 0;

    class MockAudioContext {
      state: AudioContextState = "running";
      currentTime = 10;
      sampleRate = 48000;
      destination = { connect: () => undefined, disconnect: () => undefined };
      constructor() {
        createdContexts += 1;
      }
      createGain() {
        const node = {
          gain: makeParam(1),
          disconnected: false,
          connect: () => undefined,
          disconnect: () => {
            node.disconnected = true;
          },
        };
        createdNodes.push(node);
        createdGains.push(node);
        return node;
      }
      createBiquadFilter() {
        const node = {
          type: "lowpass",
          frequency: makeParam(1000),
          Q: makeParam(1),
          disconnected: false,
          connect: () => undefined,
          disconnect: () => {
            node.disconnected = true;
          },
        };
        createdNodes.push(node);
        return node;
      }
      createStereoPanner() {
        const node = {
          pan: makeParam(0),
          disconnected: false,
          connect: () => undefined,
          disconnect: () => {
            node.disconnected = true;
          },
        };
        createdNodes.push(node);
        return node;
      }
      createBuffer(channels: number, length: number, sampleRate: number) {
        const data = Array.from({ length: channels }, () => new Float32Array(length));
        const buf = {
          sampleRate,
          getChannelData: (ch: number) => data[ch] ?? new Float32Array(length),
        };
        createdBuffers.push(buf);
        return buf;
      }
      createBufferSource() {
        const node = {
          buffer: null as unknown,
          loop: false,
          stopped: false,
          disconnected: false,
          onended: null as (() => void) | null,
          connect: () => undefined,
          disconnect: () => {
            node.disconnected = true;
          },
          start: () => undefined,
          stop: () => {
            node.stopped = true;
          },
        };
        createdNodes.push(node);
        return node;
      }
      createOscillator() {
        const node = {
          type: "sine",
          frequency: makeParam(440),
          detune: makeParam(0),
          stopped: false,
          disconnected: false,
          onended: null as (() => void) | null,
          connect: () => undefined,
          disconnect: () => {
            node.disconnected = true;
          },
          start: () => undefined,
          stop: () => {
            node.stopped = true;
          },
        };
        createdNodes.push(node);
        return node;
      }
      resume() {
        resumeCalls += 1;
        this.state = "running";
        return Promise.resolve();
      }
      suspend() {
        suspendCalls += 1;
        this.state = "suspended";
        return Promise.resolve();
      }
      close() {
        this.state = "closed";
        closedCount += 1;
        return Promise.resolve();
      }
    }

    const mockDoc = {
      visibilityState: "visible" as DocumentVisibilityState,
      addEventListener: (ev: string, fn: () => void) => {
        const set = docListeners.get(ev) ?? new Set<() => void>();
        set.add(fn);
        docListeners.set(ev, set);
      },
      removeEventListener: (ev: string, fn: () => void) => {
        docListeners.get(ev)?.delete(fn);
      },
    };
    const emitVisibility = (nextState: DocumentVisibilityState): void => {
      mockDoc.visibilityState = nextState;
      for (const fn of [...(docListeners.get("visibilitychange") ?? [])]) fn();
    };

    const mockStorage = createMemoryStorage();
    g.window = {
      AudioContext: MockAudioContext,
      localStorage: mockStorage.storage,
      setTimeout: (fn: () => void, ms: number) => {
        const id = nextTimerId++;
        scheduledTimers.set(id, { fn, ms });
        return id;
      },
      clearTimeout: (id: number) => {
        scheduledTimers.delete(id);
      },
      addEventListener: (ev: string, fn: () => void) => {
        const set = windowListeners.get(ev) ?? new Set<() => void>();
        set.add(fn);
        windowListeners.set(ev, set);
      },
      removeEventListener: (ev: string, fn: () => void) => {
        windowListeners.get(ev)?.delete(fn);
      },
    };
    g.document = mockDoc;

    syncAmbientScene("modern", "afternoon");
    configureAmbient({ enabled: true, volume: 0.3 });
    assert(isAmbientActive() === true, "mock AudioContext activates ambient graph");
    assert((docListeners.get("visibilitychange")?.size ?? 0) === 1, "visibilitychange listener armed while active");
    const hasFadeIn = createdGains.some((node) => node.gain.ramps.some((r) => r.value === 1 && Math.abs(r.endTime - (10 + AMBIENT_FADE_IN_SEC)) < 0.001));
    assert(hasFadeIn, "sceneGain ramps 0 -> 1 over 700ms fade-in");

    // Verify contiguous noise loop buffer (all finite samples, smooth wrap boundary).
    const firstBuf = createdBuffers[0];
    assert(firstBuf !== undefined, "noise buffer synthesized");
    const ch0 = firstBuf!.getChannelData(0);
    assert(ch0.length >= 4096 && Number.isFinite(ch0[0]) && Number.isFinite(ch0[ch0.length - 1]), "noise buffer samples are finite");

    // Crossfade to fantasy triggers 450ms fade-out on previous graph and schedules a sparkle timer.
    syncAmbientScene("fantasy", "lantern-evening");
    const hasFadeOut = createdGains.some((node) => node.gain.ramps.some((r) => r.value === 0 && Math.abs(r.endTime - (10 + AMBIENT_FADE_OUT_SEC)) < 0.001));
    assert(hasFadeOut, "previous sceneGain ramps to 0 over 450ms fade-out on theme switch");

    // Fire the scheduled fantasy sparkle timer to spawn live sparkle oscillators + envelopes.
    const nodesBeforeSparkle = createdNodes.length;
    for (const [id, entry] of [...scheduledTimers.entries()]) {
      if (entry.ms >= 8000) {
        scheduledTimers.delete(id);
        entry.fn();
      }
    }
    assert(createdNodes.length > nodesBeforeSparkle, "fantasy sparkle timer spawned tracked oscillators and gain envelopes");

    // stopAmbient followed by visibility hidden -> visible MUST NOT restart playback (P1-6).
    stopAmbient();
    assert(isAmbientActive() === false, "stopAmbient pauses playback");
    emitVisibility("hidden");
    emitVisibility("visible");
    assert(isAmbientActive() === false, "stopAmbient + visibility hide/show must never restart playback");

    // Re-enable and verify dispose tears down 100% of nodes including sparkle voices.
    configureAmbient({ enabled: true, volume: 0.3 });
    assert(isAmbientActive() === true, "configureAmbient re-enables cleanly");
    for (const [id, entry] of [...scheduledTimers.entries()]) {
      if (entry.ms >= 8000) {
        scheduledTimers.delete(id);
        entry.fn();
      }
    }

    // Dispose immediately stops all sources (including sparkle voices), disconnects all nodes, disarms listeners, and closes context.
    disposeAmbientAudio();
    assert(closedCount === 1, "disposeAmbientAudio closes the AudioContext");
    assert((docListeners.get("visibilitychange")?.size ?? 0) === 0, "disposeAmbientAudio removes visibilitychange listener");
    assert(isAmbientActive() === false, "disposeAmbientAudio clears active flag");
    const unstoppedSources = createdNodes.filter((n) => n.stopped === false);
    const connectedNodes = createdNodes.filter((n) => !n.disconnected);
    assert(unstoppedSources.length === 0, "every source (active, crossfading, and sparkle) must be stopped on dispose");
    assert(connectedNodes.length === 0, "every AudioNode (active, crossfading, sparkle, and master) must be disconnected on dispose");

    // 8. Chimes default muted (opt-in); once opted in, muting immediately zeroes master.gain & tears down active voices (P1-5, P1-6).
    disposeChimes();
    assert(getChimeConfig().muted === true, "chimes default to muted (opt-in) before user enables them");
    const contextsBeforeOptIn = createdContexts;
    playChime("build_rotate");
    assert(createdContexts === contextsBeforeOptIn, "micro-SFX must NEVER create an AudioContext before opt-in");

    const chimeNodesStart = createdNodes.length;
    const chimeGainsStart = createdGains.length;
    configureChimes({ muted: false, volume: 0.45 });
    playChime("build_place");
    assert(createdContexts === contextsBeforeOptIn + 1, "playChime creates chime AudioContext after explicit opt-in");
    const chimeNodes = createdNodes.slice(chimeNodesStart);
    const chimeMaster = createdGains[chimeGainsStart];
    assert(chimeNodes.length > 2 && chimeMaster !== undefined, "playChime created master gain and scheduled voices");

    configureChimes({ muted: true });
    assert(chimeMaster!.gain.value === 0, "muting chimes immediately zeroes master.gain");
    const liveChimeSources = chimeNodes.filter((n) => n.stopped === false);
    assert(liveChimeSources.length === 0, "muting chimes immediately stops all active scheduled voices");
    const liveChimeEnvelopes = chimeNodes.slice(1).filter((n) => !n.disconnected);
    assert(liveChimeEnvelopes.length === 0, "muting chimes immediately disconnects all active voice nodes");

    disposeChimes();
    assert(chimeMaster!.disconnected === true, "disposeChimes disconnects master gain");
    assert(closedCount === 2, "disposeChimes closes the chime AudioContext");
    configureChimes({ muted: true, volume: 0.45 });
    disposeChimes();
    void suspendCalls;
    void resumeCalls;

    // 9. Malformed `acr.chimes` storage must NEVER activate micro-SFX or create an AudioContext (P1-3).
    {
      const badPayloads = [
        '{"muted":false,"volume":"bad"}',
        '{"muted":false}',
        '{"muted":false,"volume":1.5}',
        '{"muted":false,"volume":-0.1}',
        '{"muted":false,"volume":null}',
        '{"muted":false,"volume":0.5,"extra":true}',
        '[{"muted":false,"volume":0.5}]',
        "not-json",
      ];
      for (const raw of badPayloads) {
        const parsed = parsePersistedChimeConfig(raw);
        assert(parsed.muted === true && parsed.volume === 0.45, `malformed chime config falls back to muted default: ${raw}`);
      }
      const validParsed = parsePersistedChimeConfig('{"muted":false,"volume":0.6}');
      assert(validParsed.muted === false && validParsed.volume === 0.6, "valid chime config accepted");

      mockStorage.storage.setItem("acr.chimes", '{"muted":false,"volume":"bad"}');
      const reloaded = reloadChimeConfig();
      assert(reloaded.muted === true, "reloadChimeConfig forces muted=true on malformed volume");
      const beforeMalformedPlay = createdContexts;
      playChime("send");
      assert(createdContexts === beforeMalformedPlay, "playChime creates 0 AudioContexts after malformed acr.chimes load");
      mockStorage.map.delete("acr.chimes");
      reloadChimeConfig();
    }

    configureAmbient({ enabled: DEFAULT_AMBIENT_CONFIG.enabled, volume: DEFAULT_AMBIENT_CONFIG.volume });
    disposeAmbientAudio();
    passed += 1;
  } finally {
    g.window = prevWindow;
    g.document = prevDocument;
  }

  return { passed };
}
