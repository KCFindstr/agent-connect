/** Persona rules: preset completeness, untrusted input, resolution, strength caps and bubble timing. */
import type { CampusSnapshot, CustomPersona, SeatInstance, SeatPersona, TownObject } from "@acr/shared-types";

import { SPEECH_MAX_MS, SPEECH_MIN_MS, emoteForEmotion, emoteFromName, resolveErrandTarget, speechDurationMs } from "../campus/agentActions";
import { seedProjects, seedSeats } from "../services/demo/seedCampus";
import { createSnapshotRefresher } from "../services/snapshotRefresher";
import { patchRuntime } from "../services/snapshotPatch";
import { useAgentPresence } from "../stores/agentPresenceStore";
import { resetDevicePref, setDevicePref } from "../stores/devicePrefs";
import {
  CustomPersonaSyncController,
  LEGACY_PERSONA_SYNC_V1_KEY,
  PERSONA_SYNC_KEY_PREFIX,
  PERSONA_SYNC_LEGACY_KEY,
  personaDisplayCacheKey,
  personaMigratedKey,
  personaPendingKey,
  personaPendingPrefix,
  resolveCustomPersonaScopeKey,
} from "./customPersonaSync";
import type { CustomPersonaSyncError, StorageLike } from "./customPersonaSync";
import {
  PERSONA_STORAGE_KEY,
  setActivePersonaCacheScope,
  setCustomPersonaPersistence,
  usePersonaStore,
} from "./personaStore";
import { syncPersonaStoreFromCachedSnapshot } from "./usePersonaSync";
import { adoptWorn, customFromSeatPersona, planPersonaUploads, toSeatPersona } from "./personaSync";
import { PORTRAIT_FAMILIES } from "../ui/lib/assets";
import {
  EMPTY_PERSONA_DATA,
  PERSONA_LIMITS,
  cleanText,
  duplicatePersona,
  effectiveStrength,
  lineFor,
  parseCustomPersona,
  parsePersonaData,
  personasForFamily,
  resolvePersona,
  withResolvedUserTitle,
} from "./personaModel";
import { DEFAULT_PERSONA_ID, PERSONA_PRESETS } from "./presets";
import type { LocalizedText, Persona } from "./types";
import { PERSONA_LINE_KINDS, PERSONA_STRENGTHS } from "./types";
import { mergeAgentSpeech, mergeVoiceHints } from "./usePersonaVoice";
import { APPROVAL_LINE_MS, IDLE_EVERY_MS, LINE_MS, VoiceTracker } from "./voiceTracker";

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(`persona.test.ts assertion failed: ${message}`);
}

function testPresets(): void {
  const ids = new Set(PERSONA_PRESETS.map((p) => p.id));
  assert(ids.size === PERSONA_PRESETS.length, "preset ids are unique");
  for (const family of PORTRAIT_FAMILIES) {
    const own = personasForFamily(family, []);
    assert(own.length === 3, `${family} has three presets`);
    assert(own[0]?.id === DEFAULT_PERSONA_ID[family], `${family} lists its default first`);
  }
  for (const p of PERSONA_PRESETS) {
    const check = (text: LocalizedText, max: number, label: string): void => {
      for (const lang of ["en", "zh"] as const) {
        assert(text[lang].length > 0, `${p.id} ${label} has ${lang} text`);
        assert(cleanText(text[lang], max) === text[lang], `${p.id} ${label} ${lang} is clean and within ${max}`);
      }
    };
    check(p.name, PERSONA_LIMITS.name, "name");
    check(p.archetype, PERSONA_LIMITS.archetype, "archetype");
    check(p.selfName, PERSONA_LIMITS.address, "selfName");
    check(p.userTitle, PERSONA_LIMITS.address, "userTitle");
    check(p.voice, PERSONA_LIMITS.voice, "voice");
    for (const kind of PERSONA_LINE_KINDS) check(p.lines[kind], PERSONA_LIMITS.line, kind);
    assert(/^#[0-9a-f]{6}$/.test(p.accent), `${p.id} accent`);
  }
  // DeepSeek voices still fit once the longest preferred name replaces every {user}, so nothing is cut off.
  const longestName = "x".repeat(PERSONA_LIMITS.address);
  const whales = PERSONA_PRESETS.filter((p) => p.family === "deepseek");
  assert(whales.length === 3, "DeepSeek has three presets to measure");
  for (const p of whales) {
    for (const lang of ["en", "zh"] as const) {
      const filled = p.voice[lang].replaceAll("{user}", longestName);
      assert(filled.length <= PERSONA_LIMITS.voice, `${p.id} ${lang} voice fits with a ${longestName.length}-char name (${filled.length})`);
      assert(withResolvedUserTitle(p, longestName).voice[lang] === filled, `${p.id} ${lang} voice is never truncated`);
    }
  }
}

function customFrom(source: Persona, id: string): Persona {
  return duplicatePersona(source, id, { en: "(copy)", zh: "（副本）" });
}

function testUntrustedInput(): void {
  const base = customFrom(PERSONA_PRESETS[0]!, "custom.abcd-1234");
  const round = parseCustomPersona(JSON.parse(JSON.stringify(base)));
  const canonical = (p: Persona): string => JSON.stringify(Object.entries(p).sort(([a], [b]) => a.localeCompare(b)));
  assert(round !== null && canonical(round) === canonical(base), "a saved persona survives a round trip");
  assert(!round.builtIn && round.id === "custom.abcd-1234", "copies are never built in");
  for (const bad of [null, 7, "x", [], {}, { ...base, id: DEFAULT_PERSONA_ID.gemini }, { ...base, id: "custom.<b>" }, { ...base, family: "other" }, { ...base, name: { en: " ", zh: "" } }]) {
    assert(parseCustomPersona(bad) === null, `rejects ${JSON.stringify(bad)?.slice(0, 40)}`);
  }
  const hostile = parseCustomPersona({
    ...base,
    builtIn: true,
    accent: "red;}",
    tools: ["all"],
    lines: { __proto__: null, greet: { en: "hi\u202ethere\u0007", zh: "x".repeat(999) } },
  });
  assert(hostile !== null, "hostile fields do not break parsing");
  assert(!hostile.builtIn && !("tools" in hostile), "unknown fields and built-in claims are dropped");
  assert(hostile.accent === "#c99342", "a bad accent falls back");
  assert(hostile.lines.greet.en === "hi there" && hostile.lines.greet.zh.length === PERSONA_LIMITS.line, "unsafe characters go and length is capped");
  assert(hostile.lines.done.en === "", "missing lines are blank");
  assert(parsePersonaData("{oops").customs.length === 0 && parsePersonaData("[]").customs.length === 0, "corrupt storage is empty");
  const many = Array.from({ length: 60 }, (_, i) => ({ ...base, id: `custom.many-${i}` }));
  const data = parsePersonaData(JSON.stringify({ customs: [...many, { id: "bad" }], seats: { s1: { personaId: 4, strength: "loud" }, s2: null } }));
  assert(data.customs.length === PERSONA_LIMITS.customs, "the custom collection is capped");
  assert(data.seats.s1?.personaId === null && data.seats.s1.strength === "normal" && data.seats.s2 === undefined, "bad seat entries fall back");
}

function testResolutionAndStrength(): void {
  assert(resolvePersona(EMPTY_PERSONA_DATA, "s", "claude-opus")?.id === DEFAULT_PERSONA_ID.claude, "family default");
  assert(resolvePersona(EMPTY_PERSONA_DATA, "s", "mystery-model") === null, "unknown families have no persona");
  const custom = customFrom(PERSONA_PRESETS.find((p) => p.family === "gpt")!, "custom.mine-0001");
  const data = { customs: [custom], seats: { a: { personaId: custom.id, strength: "full" as const } } };
  assert(resolvePersona(data, "a", "gpt-x")?.id === custom.id, "assigned custom persona");
  assert(resolvePersona(data, "a", "claude-x")?.id === custom.id, "a user-added persona is shared by every character");
  for (const family of ["gemini", "claude", "gpt", "grok", "deepseek"] as const) {
    const offered = personasForFamily(family, [custom]);
    assert(offered.some((p) => p.id === custom.id), `${family} offers user-added personas`);
    assert(offered.filter((p) => p.builtIn).every((p) => p.family === family), `${family} offers only its own presets`);
  }
  const geminiPick = PERSONA_PRESETS.find((p) => p.family === "gemini" && p.id !== DEFAULT_PERSONA_ID.gemini) ?? PERSONA_PRESETS.find((p) => p.family === "gemini")!;
  const picked = { customs: [], seats: { a: { personaId: geminiPick.id, strength: "normal" as const } } };
  assert(resolvePersona(picked, "a", "claude-x")?.id === geminiPick.id, "a hand-picked preset survives a new appearance");
  assert(resolvePersona({ customs: [], seats: { a: { personaId: "gone.persona", strength: "normal" as const } } }, "a", "grok")?.id === DEFAULT_PERSONA_ID.grok, "an unknown persona falls back to the default");
  assert(resolvePersona({ ...data, customs: [] }, "a", "gpt-x")?.id === DEFAULT_PERSONA_ID.gpt, "a deleted persona falls back");
  for (const strength of PERSONA_STRENGTHS) {
    assert(effectiveStrength(strength, "living") === strength, "living keeps the chosen strength");
    for (const mode of ["work_focused", "silent"] as const) {
      assert(effectiveStrength(strength, mode) === (strength === "off" ? "off" : "subtle"), `${mode} caps ${strength}`);
    }
  }
  const p = PERSONA_PRESETS[0]!;
  const resolvedP = withResolvedUserTitle(p, "");
  assert(PERSONA_LINE_KINDS.every((k) => lineFor(p, "off", k, "en") === null), "off never speaks");
  assert(lineFor(p, "subtle", "greet", "en") === null && lineFor(p, "subtle", "approval", "zh-CN") === resolvedP.lines.approval.zh, "subtle is limited");
  assert(lineFor(p, "normal", "idle", "en") === null && lineFor(p, "full", "idle", "en") === resolvedP.lines.idle.en, "idle remarks need full");
}

function testVoiceTracker(): void {
  const v = new VoiceTracker();
  const at = (state: Parameters<VoiceTracker["update"]>[0][number]["state"], now: number): string | null => v.update([{ seatId: "s", state }], now).get("s")?.kind ?? null;
  assert(at("ready", 0) === "greet", "first sight greets");
  assert(at("ready", LINE_MS - 1) === "greet" && at("ready", LINE_MS) === null, "lines expire");
  assert(at("running", 10_000) === "start", "start");
  assert(at("approval", 11_000) === "approval" && at("approval", 11_000 + APPROVAL_LINE_MS) === null, "approval lasts longer, then rests");
  assert(at("running", 30_000) === null, "resuming after approval stays quiet");
  assert(at("ready", 31_000) === "done", "done");
  assert(at("fault", 40_000) === "error" && at("sleeping", 41_000) === "sleep" && at("ready", 42_000) === "greet", "error, sleep, wake");
  assert(at("ready", 42_000 + IDLE_EVERY_MS) === "idle", "idle remark after a quiet spell");
  assert(v.nextWakeAt() === 42_000 + IDLE_EVERY_MS + LINE_MS, "next wake is the line ending");
  assert(v.update([], 200_000).size === 0 && v.nextWakeAt() === null, "departed seats are forgotten");
  const late = new VoiceTracker();
  assert(late.update([{ seatId: "x", state: "running" }], 0).size === 0, "joining mid-turn says nothing");
}

function testMergeHints(): void {
  const seat: SeatInstance = { ...seedSeats("en").find((s) => s.canonicalModelFamily === "claude")!, seatId: "s", autonomyMode: "living" };
  const snapshot = { projects: seedProjects("en"), seats: [seat], runtimes: [] } as unknown as CampusSnapshot;
  const spoken = new Map([["s", { kind: "done" as const, expiresAt: 1 }]]);
  const hints = {};
  const merged = mergeVoiceHints(hints, spoken, snapshot, EMPTY_PERSONA_DATA, "zh-CN");
  const defaultClaude = withResolvedUserTitle(PERSONA_PRESETS.find((p) => p.id === DEFAULT_PERSONA_ID.claude)!, "");
  assert(merged.s?.text === defaultClaude.lines.done.zh, "the persona line fills an empty bubble");
  const live = { s: { text: "Editing main.rs" } };
  assert(mergeVoiceHints(live, spoken, snapshot, EMPTY_PERSONA_DATA, "en") === live, "real activity always wins");
  const off = { customs: [], seats: { s: { personaId: null, strength: "off" as const } } };
  assert(mergeVoiceHints(hints, spoken, snapshot, off, "en") === hints, "off adds nothing and keeps the reference");

  const speech = { s: { text: "All green!", emotion: "happy", until: 5 }, ghost: { text: "boo", emotion: null, until: 5 } };
  const said = mergeAgentSpeech(live, speech, snapshot, EMPTY_PERSONA_DATA);
  assert(said.s?.text === "All green!" && said.s.speech?.accent === PERSONA_PRESETS.find((p) => p.id === DEFAULT_PERSONA_ID.claude)!.accent, "her own words replace activity text");
  assert(!("ghost" in said), "unknown seats never speak");
  const silent = { ...snapshot, seats: [{ ...seat, autonomyMode: "silent" as const }] };
  assert(mergeAgentSpeech(live, speech, silent, EMPTY_PERSONA_DATA) === live, "silent seats show nothing");
}

function testAgentActions(): void {
  assert(emoteFromName(" Wave ") === "wave" && emoteFromName("celebrate") === "cheer" && emoteFromName("toString") === "nod", "emote names");
  assert(emoteForEmotion("celebrate") === "cheer" && emoteForEmotion("thinking") === "think" && emoteForEmotion("neutral") === null, "emotions");
  assert(speechDurationMs("") === SPEECH_MIN_MS && speechDurationMs("x".repeat(240)) === SPEECH_MAX_MS, "reading time is bounded");
  assert(speechDurationMs("我先看一遍再动手，可以吗") > speechDurationMs("wo xian kan y"), "CJK reads slower per character");

  const seats = seedSeats("en");
  const me = seats.find((s) => s.seatObjectId !== null)!;
  const peer = seats.find((s) => s.seatId !== me.seatId && s.seatObjectId !== null)!;
  const object = (id: string, kind: TownObject["kind"], assetId: string, projectId: string | null): TownObject => ({ id, kind, assetId, gx: 0, gz: 0, rot: 0, projectId, metadata: {} });
  const objects = [
    object(me.seatObjectId!, "coding_desk", "desk_coding", me.projectId),
    object("board-mine", "guild_whiteboard", "board_whiteboard", me.projectId),
    object("board-other", "guild_whiteboard", "board_whiteboard", "elsewhere"),
    object("bar", "decor", "prop_coffee_bar", null),
    object("carpet", "rug_pod", "rug_whiteboard", me.projectId),
  ];
  const go = (target: string): string => {
    const found = resolveErrandTarget(target, me.seatId, seats, objects);
    if (found === null) return "none";
    if (found.kind === "home") return "home";
    if (found.kind === "seat") return `seat:${found.targetSeatId}`;
    return found.objectIds.join(",");
  };
  assert(go("desk") === "home" && go(" ") === "home" && go("My Desk") === "home" && go(me.seatId) === "home" && go(me.seatObjectId!) === "home", "home words and herself");
  assert(go("guild_whiteboard") === "board-mine" && go("the Whiteboard") === "board-mine", "her own project's board first");
  assert(go("board-other") === "board-other", "an exact id wins");
  assert(go("coffee bar") === "bar" && go("prop_coffee_bar") === "bar", "loose names");
  assert(go(peer.seatId) === `seat:${peer.seatId}`, "another seat");
  assert(go("the moon") === "none", "unknown places");
  assert(go("object:bar") === "bar" && go(`object:${me.seatObjectId}`) === "home" && go("object:nowhere") === "none", "the daemon's object form");
  assert(go(`seat:${peer.seatId}`) === `seat:${peer.seatId}` && go(`seat:${me.seatId}`) === "home" && go("seat:nobody") === "none", "the daemon's seat form");
}

function testAgentPresence(): void {
  const store = useAgentPresence.getState();
  store.reset();
  store.speak("a", "  hi  ", "happy");
  assert(useAgentPresence.getState().speech.a?.text === "hi", "speech is stored trimmed");
  const taken = store.takeActions();
  assert(taken.length === 1 && taken[0]?.kind === "talk" && store.takeActions().length === 0, "speaking queues one head bob, taken once");
  store.dropExpired(Date.now());
  assert(useAgentPresence.getState().speech.a !== undefined, "live lines stay");
  store.dropExpired(Date.now() + SPEECH_MAX_MS + 1);
  assert(useAgentPresence.getState().speech.a === undefined, "lines expire");
  store.speak("a", "again", null);
  store.speak("a", " ", null);
  assert(useAgentPresence.getState().speech.a === undefined, "blank text clears the bubble");
  for (let i = 0; i < 80; i += 1) store.act({ kind: "emote", seatId: "a", emote: "nod" });
  assert(useAgentPresence.getState().queue.length === 32, "the queue is capped");
  store.reset();
  assert(useAgentPresence.getState().queue.length === 0, "reset empties everything");
  try {
    setDevicePref("campus.bubbleTime", "long");
    store.speak("b", "hi", null);
    const stay = (useAgentPresence.getState().speech.b?.until ?? 0) - Date.now();
    assert(stay > SPEECH_MIN_MS * 1.5, "a long bubble time keeps the line up longer");
  } finally {
    resetDevicePref("campus.bubbleTime");
    store.reset();
  }
}

function testPersonaSync(): void {
  for (const preset of PERSONA_PRESETS) {
    const resolved = withResolvedUserTitle(preset, "");
    const worn = toSeatPersona(preset, "normal");
    assert(worn.personaId === preset.id && worn.examples.en.length === 7 && worn.examples.en[3] === resolved.lines.done.en, "sample lines keep their order");
    assert(!worn.voice.en.includes("{user}") && !worn.voice.zh.includes("{user}"), "default userTitle fills {user} placeholders");
    const customName = toSeatPersona(preset, "normal", "Commander");
    assert(customName.userTitle.en === "Commander" && customName.userTitle.zh === "Commander", "preferredUserName overrides userTitle in both locales");
    assert(!customName.voice.en.includes("{user}") && !customName.examples.en.some((line) => line.includes("{user}")), "preferredUserName replaces all {user} placeholders");
  }
  const mine = customFrom(PERSONA_PRESETS.find((p) => p.family === "claude")!, "custom.mine-0001");
  const wornMine = toSeatPersona(mine, "full");
  const back = customFromSeatPersona(wornMine, "claude");
  assert(back !== null && JSON.stringify(toSeatPersona(back, "full")) === JSON.stringify(wornMine), "a lost custom persona comes back from the daemon");
  assert(customFromSeatPersona(toSeatPersona(PERSONA_PRESETS[0]!, "full"), "gemini") === null, "only custom personas are rebuilt");

  const seats = seedSeats("en");
  const claude = seats.find((s) => s.canonicalModelFamily === "claude")!;
  const base = { projects: seedProjects("en"), seats: [claude], runtimes: [], seatPersonas: {} } as unknown as CampusSnapshot;
  const none: ReadonlySet<string> = new Set();
  const chosen: ReadonlySet<string> = new Set([claude.seatId]);
  const seeded = planPersonaUploads(EMPTY_PERSONA_DATA, base, none);
  assert(seeded.length === 1 && seeded[0]?.expectedRevision === 0 && seeded[0].persona.personaId === DEFAULT_PERSONA_ID.claude, "a seat without a persona gets its default");
  assert(planPersonaUploads(EMPTY_PERSONA_DATA, { ...base, seatPersonas: undefined }, none).length === 0, "nothing is sent where it cannot be stored");
  assert(planPersonaUploads(EMPTY_PERSONA_DATA, { ...base, seats: [{ ...claude, lifecycleState: "retired" }] }, none).length === 0, "retired seats are left alone");

  const stored = (persona: SeatPersona | null, revision: number): CampusSnapshot => ({ ...base, seatPersonas: { [claude.seatId]: { persona, revision } } });
  const same = stored(seeded[0]!.persona, 1);
  assert(planPersonaUploads(EMPTY_PERSONA_DATA, same, none).length === 0, "an equal persona is not sent again");
  const adopted = adoptWorn(EMPTY_PERSONA_DATA, stored(wornMine, 4), none);
  assert(adopted.seats[claude.seatId]?.personaId === mine.id && adopted.seats[claude.seatId]?.strength === "full", "the daemon's choice wins");
  assert(adopted.customs.length === 1 && planPersonaUploads(adopted, stored(wornMine, 4), none).length === 0, "and its text is kept");
  assert(adoptWorn(adopted, stored(wornMine, 4), none) === adopted, "taking over twice changes nothing");
  assert(adoptWorn(EMPTY_PERSONA_DATA, stored(wornMine, 4), chosen) === EMPTY_PERSONA_DATA, "a choice on its way is not taken back");
  const full = { customs: Array.from({ length: PERSONA_LIMITS.customs }, (_, i) => customFrom(mine, `custom.full-${i}000`)), seats: {} };
  const crowded = adoptWorn(full, stored(wornMine, 4), none);
  assert(crowded.customs.length === PERSONA_LIMITS.customs && planPersonaUploads(crowded, stored(wornMine, 4), none).length === 0, "an unknown persona is never overwritten on its own");
  const edited = { customs: [{ ...mine, voice: { en: "New voice", zh: "" } }], seats: adopted.seats };
  const resend = planPersonaUploads(edited, stored(wornMine, 4), none);
  assert(resend.length === 1 && resend[0]?.expectedRevision === 4 && resend[0].persona.voice.en === "New voice", "edited text is sent");
  const other = { customs: [], seats: { [claude.seatId]: { personaId: null, strength: "off" as const } } };
  assert(planPersonaUploads(other, stored(wornMine, 4), none).length === 0 && planPersonaUploads(other, stored(wornMine, 4), chosen)[0]?.persona.strength === "off", "only a choice replaces another persona");
  assert(planPersonaUploads(EMPTY_PERSONA_DATA, stored(null, 2), none).length === 0, "a persona that was taken off stays off");
  const phone = { ...base, seatPersonas: undefined, seats: [{ ...claude, persona: { personaId: DEFAULT_PERSONA_ID.claude, strength: "subtle" } }] } as unknown as CampusSnapshot;
  assert(adoptWorn(EMPTY_PERSONA_DATA, phone, none).seats[claude.seatId]?.strength === "subtle", "a Companion shows what is worn");
}

function createMemoryStorage(seed?: Record<string, string>): StorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>(Object.entries(seed ?? {}));
  return {
    data,
    get length(): number {
      return data.size;
    },
    key: (index) => [...data.keys()][index] ?? null,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
}

function createDeferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function testCustomPersonaLegacyMigrationOnce(): Promise<void> {
  const legacy = customFrom(PERSONA_PRESETS.find((p) => p.family === "gemini")!, "custom.legacy-0001");
  const storage = createMemoryStorage({
    [PERSONA_STORAGE_KEY]: JSON.stringify({ customs: [legacy], seats: {} }),
  });
  const saved: string[] = [];
  const controller = new CustomPersonaSyncController({ storage });
  const scopeKey = resolveCustomPersonaScopeKey("tauri", "db-alpha-001")!;
  assert(scopeKey === "store:db-alpha-001", "scope key is derived strictly from SQLite storeId");
  assert(resolveCustomPersonaScopeKey("tauri", undefined) === null, "missing storeId has no persistent scope");
  assert(resolveCustomPersonaScopeKey("companion", "") === null, "blank storeId has no persistent scope");
  assert(resolveCustomPersonaScopeKey("demo", "db-alpha-001") === null, "demo has no persistent scope");

  controller.setActiveContext({
    scopeKey,
    canStore: true,
    isConnected: true,
    client: {
      saveCustomPersona: async (persona) => {
        saved.push(persona.id);
        return persona;
      },
      deleteCustomPersona: async () => true,
    },
  });

  // Before an authoritative snapshot arrives, nothing is uploaded.
  assert(saved.join(",") === "", "waits for authoritative snapshot before migrating legacy customs");

  const first = controller.applyAuthoritativeSnapshot({
    scopeKey,
    serverCustoms: [],
    canStore: true,
    isConnected: true,
    retryToken: `${scopeKey}:1:1:connected`,
  });
  await Promise.all(first.dispatches);
  assert(saved.join(",") === legacy.id, "legacy unworn custom persona migrates once");
  assert(first.customs.some((p) => p.id === legacy.id), "migrating persona remains visible immediately");
  assert(controller.getState().migratedScopes[scopeKey] === true, "scope migration marker is persisted");
  assert(controller.getPendingForScope(scopeKey) === undefined, "pending queue clears after ack");

  // Re-opening on the same storage must never re-upload the legacy persona.
  const restarted = new CustomPersonaSyncController({ storage });
  restarted.setActiveContext({
    scopeKey,
    canStore: true,
    isConnected: true,
    client: {
      saveCustomPersona: async (persona) => {
        saved.push(persona.id);
        return persona;
      },
      deleteCustomPersona: async () => true,
    },
  });
  const second = restarted.applyAuthoritativeSnapshot({
    scopeKey,
    serverCustoms: [legacy],
    canStore: true,
    isConnected: true,
    retryToken: `${scopeKey}:2:2:connected`,
  });
  await Promise.all(second.dispatches);
  assert(saved.join(",") === legacy.id, "restarting after migration does not upload again");
}

async function testCrossDeviceDeleteNeverResurrectsOnRestart(): Promise<void> {
  const shared = customFrom(PERSONA_PRESETS.find((p) => p.family === "claude")!, "custom.cross-0001");
  const storage = createMemoryStorage({
    [PERSONA_STORAGE_KEY]: JSON.stringify({ customs: [shared], seats: {} }),
  });
  const scopeKey = resolveCustomPersonaScopeKey("tauri", "db-cross-001")!;
  const uploads: string[] = [];

  const boot1 = new CustomPersonaSyncController({ storage });
  boot1.setActiveContext({
    scopeKey,
    canStore: true,
    isConnected: true,
    client: {
      saveCustomPersona: async (persona) => {
        uploads.push(persona.id);
        return persona;
      },
      deleteCustomPersona: async () => true,
    },
  });
  const snap1 = boot1.applyAuthoritativeSnapshot({
    scopeKey,
    serverCustoms: [shared],
    canStore: true,
    isConnected: true,
    retryToken: `${scopeKey}:1:1:connected`,
  });
  await Promise.all(snap1.dispatches);
  assert(uploads.length === 0 && snap1.customs.length === 1, "server persona adopted without re-upload");

  const boot2 = new CustomPersonaSyncController({ storage });
  boot2.setActiveContext({
    scopeKey,
    canStore: true,
    isConnected: true,
    client: {
      saveCustomPersona: async (persona) => {
        uploads.push(persona.id);
        return persona;
      },
      deleteCustomPersona: async () => true,
    },
  });
  const snap2 = boot2.applyAuthoritativeSnapshot({
    scopeKey,
    serverCustoms: [],
    canStore: true,
    isConnected: true,
    retryToken: `${scopeKey}:9:2:connected`,
  });
  await Promise.all(snap2.dispatches);
  assert(uploads.length === 0, "deleted persona is never re-created after restart or sessionGen change");
  assert(snap2.customs.length === 0, "authoritative deletion removes persona from display list");
}

async function testOfflineSaveFailurePreservesDraftAcrossSnapshots(): Promise<void> {
  const storage = createMemoryStorage();
  const scopeKey = resolveCustomPersonaScopeKey("companion", "db-offline-001")!;
  const draft = customFrom(PERSONA_PRESETS.find((p) => p.family === "gpt")!, "custom.draft-0001");
  const serverOld: Persona = { ...draft, voice: { en: "Older server voice", zh: "旧版语气" } };
  const draftEdited: Persona = { ...draft, voice: { en: "Unsynced offline draft", zh: "断线草稿" } };

  const errors: CustomPersonaSyncError[] = [];
  let online = false;
  const savedVoices: string[] = [];

  const controller = new CustomPersonaSyncController({
    storage,
    onError: (err) => errors.push(err),
  });
  controller.setActiveContext({
    scopeKey,
    canStore: true,
    isConnected: true,
    client: {
      saveCustomPersona: async (persona) => {
        if (!online) throw new Error("network down");
        savedVoices.push(persona.voice.en);
        return persona;
      },
      deleteCustomPersona: async () => true,
    },
  });

  await Promise.all(
    controller.applyAuthoritativeSnapshot({
      scopeKey,
      serverCustoms: [serverOld],
      canStore: true,
      isConnected: true,
      retryToken: `${scopeKey}:1:1:connected`,
    }).dispatches,
  );

  await controller.enqueueSave(scopeKey, draftEdited);
  assert(errors.length === 1 && errors[0]?.kind === "save" && errors[0].personaId === draftEdited.id, "save failure surfaces error callback instead of silent catch");
  const pendingAfterFail = controller.getPendingForScope(scopeKey)?.[draftEdited.id];
  assert(pendingAfterFail?.kind === "save" && pendingAfterFail.failed === true, "failed save stays persisted in per-entry storage");

  const refreshed = controller.applyAuthoritativeSnapshot({
    scopeKey,
    serverCustoms: [serverOld],
    canStore: true,
    isConnected: true,
    retryToken: `${scopeKey}:1:1:connected`,
  });
  assert(
    refreshed.customs.length === 1 && refreshed.customs[0]?.voice.en === "Unsynced offline draft",
    "snapshot refresh preserves failed local draft instead of overwriting it",
  );

  online = true;
  const retried = controller.applyAuthoritativeSnapshot({
    scopeKey,
    serverCustoms: [serverOld],
    canStore: true,
    isConnected: true,
    retryToken: `${scopeKey}:2:1:connected`,
  });
  await Promise.all(retried.dispatches);
  assert(savedVoices.length === 1 && savedVoices[0] === "Unsynced offline draft", "reconnect retries and persists the local draft");
  assert(controller.getPendingForScope(scopeKey) === undefined, "pending clears once retry succeeds");
}

async function testSameIdAsyncWriteGenerationProtection(): Promise<void> {
  const storage = createMemoryStorage();
  const scopeKey = resolveCustomPersonaScopeKey("tauri", "db-race-001")!;
  const base = customFrom(PERSONA_PRESETS.find((p) => p.family === "gemini")!, "custom.race-0001");
  const v1: Persona = { ...base, voice: { en: "v1", zh: "v1" } };
  const v2: Persona = { ...base, voice: { en: "v2", zh: "v2" } };

  const firstSave = createDeferred<void>();
  const ops: string[] = [];
  const errors: CustomPersonaSyncError[] = [];

  const controller = new CustomPersonaSyncController({
    storage,
    onError: (err) => errors.push(err),
  });
  controller.setActiveContext({
    scopeKey,
    canStore: true,
    isConnected: true,
    client: {
      saveCustomPersona: async (persona) => {
        ops.push(`save:${persona.voice.en}`);
        if (persona.voice.en === "v1") await firstSave.promise;
        return persona;
      },
      deleteCustomPersona: async (id) => {
        ops.push(`delete:${id}`);
        return true;
      },
    },
  });
  await Promise.all(
    controller.applyAuthoritativeSnapshot({
      scopeKey,
      serverCustoms: [],
      serverRevisions: {},
      canStore: true,
      isConnected: true,
      retryToken: `${scopeKey}:0:1:connected`,
    }).dispatches,
  );

  const p1 = controller.enqueueSave(scopeKey, v1);
  const p2 = controller.enqueueSave(scopeKey, v2);
  const p3 = controller.enqueueDelete(scopeKey, base.id);

  firstSave.reject(new Error("stale v1 failure"));
  await Promise.all([p1, p2, p3]);
  await controller.flush();

  assert(errors.length === 0, "stale superseded v1 failure does not raise an error");
  assert(ops.length === 2 && ops[0] === "save:v1" && ops[1] === `delete:${base.id}`, "serialized generation fence skips stale v2 and converges on final delete");
  assert(controller.getPendingForScope(scopeKey) === undefined, "pending clears only after final generation succeeds");

  const slowV1 = createDeferred<void>();
  const ops2: string[] = [];
  controller.setActiveContext({
    scopeKey,
    canStore: true,
    isConnected: true,
    client: {
      saveCustomPersona: async (persona) => {
        ops2.push(persona.voice.en);
        if (persona.voice.en === "v1") await slowV1.promise;
        return persona;
      },
      deleteCustomPersona: async () => true,
    },
  });
  const q1 = controller.enqueueSave(scopeKey, v1);
  const q2 = controller.enqueueSave(scopeKey, v2);
  slowV1.resolve();
  await Promise.all([q1, q2]);
  await controller.flush();
  assert(ops2.join(",") === "v1,v2", "slow v1 ack never drops newer v2 mutation");
}

async function testSameClientDifferentDatabasesNeverReplayPending(): Promise<void> {
  // Regression for P1 #4: same desktop WebView (or same Companion origin) switching between
  // SQLite DB A (`db-dir-a.v1`) and DB B (`db-dir-b.v1`), PLUS legacy v1 pending entries under
  // `tauri:local` / `companion:<origin>` whose target DB cannot be identified.
  const sharedIdPersona = customFrom(PERSONA_PRESETS.find((p) => p.family === "claude")!, "custom.sameid");
  const legacyV1Unscoped = {
    schemaVersion: 1,
    legacyImportSource: [],
    migratedScopes: { "tauri:local": true },
    pendingByScope: {
      "tauri:local": {
        [sharedIdPersona.id]: { kind: "delete", opGen: 1, failed: true },
      },
      "companion:https://same.origin": {
        [sharedIdPersona.id]: { kind: "delete", opGen: 2, failed: true },
      },
    },
  };
  const storage = createMemoryStorage({
    [LEGACY_PERSONA_SYNC_V1_KEY]: JSON.stringify(legacyV1Unscoped),
  });

  const scopeA = resolveCustomPersonaScopeKey("tauri", "db-dir-a.v1")!;
  const scopeB = resolveCustomPersonaScopeKey("tauri", "db-dir-b.v1")!;
  assert(scopeA !== scopeB, "different SQLite storeIds produce distinct scope keys on same Tauri client");
  assert(personaDisplayCacheKey(scopeA) !== personaDisplayCacheKey(scopeB), "display cache keys are isolated by DB ID");

  // 1. Offline delete of `custom.sameid` on DB A.
  const ctrlA = new CustomPersonaSyncController({ storage });
  ctrlA.setActiveContext({
    scopeKey: scopeA,
    canStore: true,
    isConnected: false,
    client: {
      deleteCustomPersona: async () => {
        throw new Error("DB A offline");
      },
    },
  });
  await ctrlA.enqueueDelete(scopeA, sharedIdPersona.id);
  assert(ctrlA.getPendingForScope(scopeA)?.[sharedIdPersona.id]?.kind === "delete", "DB A offline delete persisted");

  // 2. Rebuild controller on the SAME WebView storage, now pointing at DB B (which also has `custom.sameid`).
  const deletedInB: string[] = [];
  const ctrlB = new CustomPersonaSyncController({ storage });
  ctrlB.setActiveContext({
    scopeKey: scopeB,
    canStore: true,
    isConnected: true,
    client: {
      saveCustomPersona: async (p) => p,
      deleteCustomPersona: async (id) => {
        deletedInB.push(id);
        return true;
      },
    },
  });
  const snapB = ctrlB.applyAuthoritativeSnapshot({
    scopeKey: scopeB,
    serverCustoms: [sharedIdPersona],
    canStore: true,
    isConnected: true,
    retryToken: `${scopeB}:1:1:connected`,
  });
  await Promise.all(snapB.dispatches);

  assert(
    deletedInB.length === 0,
    "DB A offline delete and legacy unscoped v1 pending delete must NEVER replay against DB B",
  );
  assert(
    snapB.customs.length === 1 && snapB.customs[0]?.id === sharedIdPersona.id,
    "DB B keeps its own custom.sameid untouched",
  );
  assert(
    ctrlB.getPendingForScope(scopeA)?.[sharedIdPersona.id]?.kind === "delete",
    "DB A pending delete remains preserved for DB A",
  );
  assert(storage.getItem(PERSONA_SYNC_LEGACY_KEY) !== null, "v2 legacy marker persisted");
  assert(storage.getItem(personaPendingKey(scopeA, sharedIdPersona.id)) !== null, "per-entry pending key persisted");
}

async function testMultiTabConcurrentPendingWritesAndStaleCrossTabReceipt(): Promise<void> {
  // Regression for P2 #5: two tabs/controllers sharing ONE Storage must never clobber each
  // other's pending entries, and a stale cross-tab RPC receipt must never wipe a newer tab's write.
  const storage = createMemoryStorage();
  const scopeKey = resolveCustomPersonaScopeKey("companion", "db-multitab-001")!;
  const personaA = customFrom(PERSONA_PRESETS.find((p) => p.family === "claude")!, "custom.tab-a");
  const personaB = customFrom(PERSONA_PRESETS.find((p) => p.family === "gpt")!, "custom.tab-b");

  // Part 1: Two tabs concurrently queue offline deletes for A and B on the same shared Storage.
  const tab1 = new CustomPersonaSyncController({ storage, instanceId: "tab-1" });
  const tab2 = new CustomPersonaSyncController({ storage, instanceId: "tab-2" });
  tab1.setActiveContext({ scopeKey, canStore: true, isConnected: false, client: {} });
  tab2.setActiveContext({ scopeKey, canStore: true, isConnected: false, client: {} });

  await tab1.enqueueDelete(scopeKey, personaA.id);
  await tab2.enqueueDelete(scopeKey, personaB.id);

  // Rebuilding a fresh controller must see BOTH pending deletes!
  const rebuilt = new CustomPersonaSyncController({ storage, instanceId: "tab-3" });
  const pending = rebuilt.getPendingForScope(scopeKey);
  assert(
    pending?.[personaA.id]?.kind === "delete" && pending?.[personaB.id]?.kind === "delete",
    "concurrent multi-tab offline deletes on A and B must both survive without overwriting each other",
  );

  // Part 2: Cross-tab stale receipt on the SAME persona ID.
  // Tab 1 starts a slow save of personaA (v1). While in flight, Tab 2 writes a newer offline delete
  // of personaA. Then Tab 1's slow save resolves (and in a second check, rejects): Tab 2's newer
  // pending entry must remain intact in Storage!
  const slowSave1 = createDeferred<void>();
  const tab1Errors: CustomPersonaSyncError[] = [];
  const t1 = new CustomPersonaSyncController({ storage, instanceId: "race-tab-1", onError: (e) => tab1Errors.push(e) });
  const t2 = new CustomPersonaSyncController({ storage, instanceId: "race-tab-2" });
  t1.setActiveContext({
    scopeKey,
    canStore: true,
    isConnected: true,
    client: {
      saveCustomPersona: async (p) => {
        await slowSave1.promise;
        return p;
      },
      deleteCustomPersona: async () => true,
    },
  });
  t2.setActiveContext({ scopeKey, canStore: true, isConnected: false, client: {} });
  await Promise.all(
    t1.applyAuthoritativeSnapshot({
      scopeKey,
      serverCustoms: [personaA],
      serverRevisions: { [personaA.id]: 1 },
      canStore: true,
      isConnected: false,
      retryToken: `${scopeKey}:0:1:disconnected`,
    }).dispatches,
  );

  const inFlightTab1 = t1.enqueueSave(scopeKey, personaA);
  // Tab 2 supersedes personaA with an offline delete while Tab 1's RPC holds the cross-tab lock.
  const inFlightTab2Del = t2.enqueueDelete(scopeKey, personaA.id);
  // Tab 1's older save finally resolves: must NOT clear Tab 2's newer pending delete!
  slowSave1.resolve();
  await Promise.all([inFlightTab1, inFlightTab2Del]);

  const afterResolve = t2.getPendingForScope(scopeKey)?.[personaA.id];
  assert(
    afterResolve?.kind === "delete" && afterResolve.opId.startsWith("race-tab-2:"),
    "stale cross-tab resolve receipt must NEVER clear a newer tab's pending mutation",
  );

  // Same check when Tab 1's older RPC rejects late: must NOT overwrite or raise stale error.
  const slowSave2 = createDeferred<void>();
  t1.setActiveContext({
    scopeKey,
    canStore: true,
    isConnected: true,
    client: {
      saveCustomPersona: async () => {
        await slowSave2.promise;
        throw new Error("late tab1 failure");
      },
    },
  });
  const inFlightTab1Fail = t1.enqueueSave(scopeKey, personaA);
  const v2ByTab2: Persona = { ...personaA, voice: { en: "Tab 2 wins", zh: "标签页 2 胜出" } };
  const inFlightTab2Save = t2.enqueueSave(scopeKey, v2ByTab2);
  slowSave2.reject(new Error("late tab1 failure"));
  await Promise.all([inFlightTab1Fail, inFlightTab2Save]);

  const afterReject = t2.getPendingForScope(scopeKey)?.[personaA.id];
  assert(
    afterReject?.kind === "save" && afterReject.persona.voice.en === "Tab 2 wins" && afterReject.opId.startsWith("race-tab-2:"),
    "stale cross-tab failure receipt must NEVER clobber a newer tab's pending save",
  );
  assert(tab1Errors.length === 0, "stale cross-tab failure does not emit a bogus error toast");
}

async function testQuotaExceededKeepsInMemoryAndSyncsWithoutReplayingStaleEntry(): Promise<void> {
  // Regression for P1 #2: QuotaExceededError on Storage.setItem must NOT silently drop online
  // saves or replay stale older Storage entries.
  const scopeKey = resolveCustomPersonaScopeKey("companion", "db-quota-001")!;
  const base = customFrom(PERSONA_PRESETS.find((p) => p.family === "gemini")!, "custom.quota-1");
  const v1: Persona = { ...base, voice: { en: "old v1", zh: "旧 v1" } };
  const v2: Persona = { ...base, voice: { en: "fresh v2", zh: "新 v2" } };

  // Case 1: First write fails with QuotaExceededError while online -> warns + STILL sends RPC!
  let throwQuota = true;
  let blockRemove = false;
  const backing = new Map<string, string>();
  const flakyStorage: StorageLike = {
    get length(): number {
      return backing.size;
    },
    key: (i) => [...backing.keys()][i] ?? null,
    getItem: (k) => backing.get(k) ?? null,
    setItem: (k, v) => {
      if (throwQuota) {
        const err = new Error("QuotaExceededError");
        err.name = "QuotaExceededError";
        throw err;
      }
      backing.set(k, v);
    },
    removeItem: (k) => {
      if (!blockRemove) backing.delete(k);
    },
  };

  const errors1: CustomPersonaSyncError[] = [];
  const uploaded1: string[] = [];
  const ctrl1 = new CustomPersonaSyncController({
    storage: flakyStorage,
    instanceId: "quota-1",
    onError: (e) => errors1.push(e),
  });
  ctrl1.setActiveContext({
    scopeKey,
    canStore: true,
    isConnected: true,
    client: {
      saveCustomPersona: async (p) => {
        uploaded1.push(p.voice.en);
        return p;
      },
      deleteCustomPersona: async () => true,
    },
  });
  await Promise.all(
    ctrl1.applyAuthoritativeSnapshot({
      scopeKey,
      serverCustoms: [],
      serverRevisions: {},
      canStore: true,
      isConnected: true,
      retryToken: `${scopeKey}:0:1:connected`,
    }).dispatches,
  );
  await ctrl1.enqueueSave(scopeKey, v1);
  assert(errors1.some((e) => e.kind === "storage"), "first QuotaExceededError notifies caller explicitly");
  assert(uploaded1.join(",") === "old v1", "online save RPC still dispatches even when localStorage is full");
  assert(ctrl1.getPendingForScope(scopeKey) === undefined, "in-memory pending clears after online ACK");

  // Case 2: Storage already holds an older failed v1 entry, then quota fills AND removeItem is blocked
  // when overwriting with v2 -> must send v2, NEVER replay stale v1!
  throwQuota = false;
  let online = false;
  const uploaded2: string[] = [];
  const errors2: CustomPersonaSyncError[] = [];
  const ctrl2 = new CustomPersonaSyncController({
    storage: flakyStorage,
    instanceId: "quota-2",
    onError: (e) => errors2.push(e),
  });
  ctrl2.setActiveContext({
    scopeKey,
    canStore: true,
    isConnected: true,
    client: {
      saveCustomPersona: async (p) => {
        if (!online) throw new Error("offline");
        uploaded2.push(p.voice.en);
        return p;
      },
      deleteCustomPersona: async () => true,
    },
  });
  // Establish authoritative snapshot with v1 (rev 1) before offline edit.
  await Promise.all(
    ctrl2.applyAuthoritativeSnapshot({
      scopeKey,
      serverCustoms: [v1],
      serverRevisions: { [base.id]: 1 },
      canStore: true,
      isConnected: false,
      retryToken: `${scopeKey}:0:1:disconnected`,
    }).dispatches,
  );
  // Persist v1 edit into Storage while offline.
  await ctrl2.enqueueSave(scopeKey, v1);
  assert(backing.has(personaPendingKey(scopeKey, base.id)), "v1 persisted in Storage");

  // Now Storage throws QuotaExceededError AND refuses removeItem; user edits to v2 while still offline!
  throwQuota = true;
  blockRemove = true;
  await ctrl2.enqueueSave(scopeKey, v2);
  assert(errors2.some((e) => e.kind === "storage"), "overwrite QuotaExceededError emits storage warning");

  // Snapshot refresh while offline must show fresh v2 (never stale v1 from Storage).
  const snapOffline = ctrl2.applyAuthoritativeSnapshot({
    scopeKey,
    serverCustoms: [v1],
    canStore: true,
    isConnected: true,
    retryToken: `${scopeKey}:1:1:connected`,
  });
  assert(
    snapOffline.customs[0]?.voice.en === "fresh v2",
    "in-memory v2 supersedes stale Storage v1 across snapshot refresh",
  );

  // Reconnect online WHILE setItem AND removeItem are STILL blocked:
  // v2 must upload and ACK, and stale Storage v1 must STAY SHIELDED even after v2 ACKs!
  online = true;
  const retried = ctrl2.applyAuthoritativeSnapshot({
    scopeKey,
    serverCustoms: [v1],
    canStore: true,
    isConnected: true,
    retryToken: `${scopeKey}:2:1:connected`,
  });
  await Promise.all(retried.dispatches);
  assert(uploaded2.join(",") === "fresh v2", "reconnect retries fresh v2 and never replays stale Storage v1");
  assert(
    ctrl2.getPendingForScope(scopeKey) === undefined,
    "stale v1 stuck in Storage remains shielded immediately after v2 ACK while removeItem is blocked",
  );
  assert(
    backing.has(personaPendingKey(scopeKey, base.id)),
    "test precondition: stale v1 key is genuinely still stuck in backing Storage before recovery",
  );

  // Now restore Storage AFTER ACK and reconnect on the same controller:
  // stale v1 must be lazily removed and NEVER replayed!
  throwQuota = false;
  blockRemove = false;
  const postRecovery = ctrl2.applyAuthoritativeSnapshot({
    scopeKey,
    serverCustoms: [v2],
    canStore: true,
    isConnected: true,
    retryToken: `${scopeKey}:3:1:connected`,
  });
  await Promise.all(postRecovery.dispatches);
  assert(
    uploaded2.join(",") === "fresh v2",
    "restoring Storage after v2 ACK must NEVER replay stale v1 (must stay ['fresh v2'], not ['fresh v2','old v1'])",
  );
  assert(!backing.has(personaPendingKey(scopeKey, base.id)), "stale v1 key is lazily cleaned once removeItem recovers");

  // Also verify: if another tab writes a brand-new opId (v3) over a shielded stale key,
  // tombstone shield yields immediately and NEVER deletes the other tab's newer entry!
  throwQuota = false;
  online = false;
  await ctrl2.enqueueSave(scopeKey, v1);
  throwQuota = true;
  blockRemove = true;
  online = true;
  await ctrl2.enqueueSave(scopeKey, v2);
  // Stale v1 is now shielded by tombstone while still stuck in backing.
  const v3: Persona = { ...base, voice: { en: "other tab v3", zh: "另一页 v3" } };
  backing.set(
    personaPendingKey(scopeKey, base.id),
    JSON.stringify({ schemaVersion: 2, kind: "save", persona: v3, opId: "other-tab:99", opGen: 99 }),
  );
  blockRemove = false;
  const seenAfterOtherTab = ctrl2.getPendingForScope(scopeKey)?.[base.id];
  assert(
    seenAfterOtherTab?.kind === "save" && seenAfterOtherTab.opId === "other-tab:99" && seenAfterOtherTab.persona.voice.en === "other tab v3",
    "tombstone shield must NOT remove or hide a brand-new cross-tab opId",
  );
  assert(backing.has(personaPendingKey(scopeKey, base.id)), "other tab's newer key stays intact in Storage");
}

async function testLegacyClaimQuotaFailurePausesImportAndNeverCopiesToSecondDb(): Promise<void> {
  // Regression for P1 #2: if persisting `claimedByScopeKey` fails with QuotaExceededError on DB A,
  // automatic legacy import MUST pause (0 uploads, storage error reported, migrated NOT set), so
  // recovering Storage and connecting DB B never results in both [A, B] receiving legacy customs.
  const legacy = customFrom(PERSONA_PRESETS.find((p) => p.family === "gemini")!, "custom.legacy-quota");
  const backing = new Map<string, string>([
    [PERSONA_STORAGE_KEY, JSON.stringify({ customs: [legacy], seats: {} })],
  ]);
  let throwQuota = true;
  const storage: StorageLike = {
    get length(): number {
      return backing.size;
    },
    key: (i) => [...backing.keys()][i] ?? null,
    getItem: (k) => backing.get(k) ?? null,
    setItem: (k, v) => {
      if (throwQuota) {
        const err = new Error("QuotaExceededError");
        err.name = "QuotaExceededError";
        throw err;
      }
      backing.set(k, v);
    },
    removeItem: (k) => {
      backing.delete(k);
    },
  };

  const scopeA = resolveCustomPersonaScopeKey("tauri", "db-claim-fail-a")!;
  const scopeB = resolveCustomPersonaScopeKey("tauri", "db-claim-fail-b")!;
  const recipients: string[] = [];
  const errorsA: CustomPersonaSyncError[] = [];

  const ctrlA = new CustomPersonaSyncController({
    storage,
    instanceId: "claim-a",
    onError: (e) => errorsA.push(e),
  });
  ctrlA.setActiveContext({
    scopeKey: scopeA,
    canStore: true,
    isConnected: true,
    client: {
      saveCustomPersona: async (p) => {
        recipients.push("A");
        return p;
      },
      deleteCustomPersona: async () => true,
    },
  });
  const snapA = ctrlA.applyAuthoritativeSnapshot({
    scopeKey: scopeA,
    serverCustoms: [],
    canStore: true,
    isConnected: true,
    retryToken: `${scopeA}:1:1:connected`,
  });
  await Promise.all(snapA.dispatches);
  assert(recipients.length === 0, "unpersisted legacy claim must pause auto-import into DB A");
  assert(errorsA.some((e) => e.kind === "storage"), "failed legacy claim reports explicit storage error");
  assert(ctrlA.getState().migratedScopes[scopeA] !== true, "migrated marker is NOT written when claim fails");

  // Restore Storage and rebuild controller connecting to empty DB B: ONLY B imports.
  throwQuota = false;
  const ctrlB = new CustomPersonaSyncController({ storage, instanceId: "claim-b" });
  ctrlB.setActiveContext({
    scopeKey: scopeB,
    canStore: true,
    isConnected: true,
    client: {
      saveCustomPersona: async (p) => {
        recipients.push("B");
        return p;
      },
      deleteCustomPersona: async () => true,
    },
  });
  const snapB = ctrlB.applyAuthoritativeSnapshot({
    scopeKey: scopeB,
    serverCustoms: [],
    canStore: true,
    isConnected: true,
    retryToken: `${scopeB}:1:1:connected`,
  });
  await Promise.all(snapB.dispatches);
  assert(recipients.join(",") === "B", "after Storage recovers, only the single claiming DB receives legacy customs");

  // Reconnecting DB A afterwards must NOT import again because B persisted the claim.
  const ctrlA2 = new CustomPersonaSyncController({ storage, instanceId: "claim-a2" });
  ctrlA2.setActiveContext({
    scopeKey: scopeA,
    canStore: true,
    isConnected: true,
    client: {
      saveCustomPersona: async (p) => {
        recipients.push("A");
        return p;
      },
      deleteCustomPersona: async () => true,
    },
  });
  const snapA2 = ctrlA2.applyAuthoritativeSnapshot({
    scopeKey: scopeA,
    serverCustoms: [],
    canStore: true,
    isConnected: true,
    retryToken: `${scopeA}:2:1:connected`,
  });
  await Promise.all(snapA2.dispatches);
  assert(recipients.join(",") === "B", "total legacy recipients must never be [A, B]");
}

async function testIndependentContextsWithoutWebLocksSerializeSameIdMutations(): Promise<void> {
  // Regression for P2 #4: two completely independent Storage wrappers sharing one underlying data
  // store with NO `navigator.locks` (LAN HTTP insecure context). Tab A pauses mid-save, Tab B
  // enqueues delete; Storage lease mutex must serialize [save, delete] so final DB is deleted.
  const sharedBacking = new Map<string, string>();
  const wrapBacking = (): StorageLike => ({
    get length(): number {
      return sharedBacking.size;
    },
    key: (i) => [...sharedBacking.keys()][i] ?? null,
    getItem: (k) => sharedBacking.get(k) ?? null,
    setItem: (k, v) => {
      sharedBacking.set(k, v);
    },
    removeItem: (k) => {
      sharedBacking.delete(k);
    },
  });

  // Two distinct Storage objects -> in-realm WeakMap does NOT link them, simulating separate tabs/contexts.
  const storageA = wrapBacking();
  const storageB = wrapBacking();
  assert(storageA !== storageB, "independent Storage shells must be distinct references");

  const scopeKey = resolveCustomPersonaScopeKey("companion", "db-lan-http-001")!;
  const existing = customFrom(PERSONA_PRESETS.find((p) => p.family === "claude")!, "custom.lan-target");
  const updated: Persona = { ...existing, voice: { en: "LAN Tab A", zh: "局域网页 A" } };
  const serverDb = new Map<string, string>([[existing.id, existing.voice.en]]);
  const blockSave = createDeferred<void>();
  const order: string[] = [];

  const tabA = new CustomPersonaSyncController({ storage: storageA, instanceId: "lan-ctx-a" });
  const tabB = new CustomPersonaSyncController({ storage: storageB, instanceId: "lan-ctx-b" });

  tabA.setActiveContext({
    scopeKey,
    canStore: true,
    isConnected: true,
    client: {
      saveCustomPersona: async (p) => {
        order.push("save:start");
        await blockSave.promise;
        serverDb.set(p.id, p.voice.en);
        order.push("save:commit");
        return p;
      },
      deleteCustomPersona: async (id) => {
        serverDb.delete(id);
        return true;
      },
    },
  });
  tabB.setActiveContext({
    scopeKey,
    canStore: true,
    isConnected: true,
    client: {
      saveCustomPersona: async (p) => {
        serverDb.set(p.id, p.voice.en);
        return p;
      },
      deleteCustomPersona: async (id) => {
        order.push("delete:commit");
        serverDb.delete(id);
        return true;
      },
    },
  });

  const pSave = tabA.enqueueSave(scopeKey, updated, { baseRevision: 1 });
  await Promise.resolve();
  const pDelete = tabB.enqueueDelete(scopeKey, existing.id, { baseRevision: 1 });

  // Give Tab B time to poll the Storage lease lock and prove it waits while Tab A holds the lock.
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert(
    order.join(",") === "save:start",
    `Tab B must wait on Storage lease lock while Tab A is mid-save (order=${order.join(",")})`,
  );

  blockSave.resolve();
  await Promise.all([pSave, pDelete]);
  await tabA.flush();
  await tabB.flush();

  assert(
    order.join(",") === "save:start,save:commit,delete:commit",
    `independent LAN HTTP contexts must serialize [save, delete], got ${order.join(",")}`,
  );
  assert(!serverDb.has(existing.id), "final DB state must stay deleted without resurrection on LAN HTTP");
  assert(
    tabA.getPendingForScope(scopeKey) === undefined && tabB.getPendingForScope(scopeKey) === undefined,
    "pending is empty after convergence",
  );
}

async function testSameIdCrossTabOutOfOrderCommitNeverResurrectsDeletedPersona(): Promise<void> {
  // Regression for P2 #3: two controllers sharing Storage and a mock SQLite backend.
  // Tab A starts saving `target`, blocks before server commit; Tab B deletes `target`.
  // Cross-tab lock serialization ensures Tab B's delete commits strictly AFTER Tab A's save
  // finishes, so the final DB state is deleted (never resurrected) and pending is empty.
  const storage = createMemoryStorage();
  const scopeKey = resolveCustomPersonaScopeKey("tauri", "db-cross-tab-order")!;
  const existing = customFrom(PERSONA_PRESETS.find((p) => p.family === "claude")!, "custom.target");
  const updated: Persona = { ...existing, voice: { en: "Tab A edit", zh: "页 A 修改" } };

  const serverDb = new Map<string, string>([[existing.id, existing.voice.en]]);
  const blockSave = createDeferred<void>();
  const log: string[] = [];

  const tabA = new CustomPersonaSyncController({ storage, instanceId: "order-tab-a" });
  const tabB = new CustomPersonaSyncController({ storage, instanceId: "order-tab-b" });

  tabA.setActiveContext({
    scopeKey,
    canStore: true,
    isConnected: true,
    client: {
      saveCustomPersona: async (p) => {
        log.push("save:start");
        await blockSave.promise;
        serverDb.set(p.id, p.voice.en);
        log.push("save:commit");
        return p;
      },
      deleteCustomPersona: async (id) => {
        serverDb.delete(id);
        return true;
      },
    },
  });
  tabB.setActiveContext({
    scopeKey,
    canStore: true,
    isConnected: true,
    client: {
      saveCustomPersona: async (p) => {
        serverDb.set(p.id, p.voice.en);
        return p;
      },
      deleteCustomPersona: async (id) => {
        log.push("delete:commit");
        serverDb.delete(id);
        return true;
      },
    },
  });

  const pSave = tabA.enqueueSave(scopeKey, updated, { baseRevision: 1 });
  // Wait a microtask so Tab A is inside `saveCustomPersona` holding the cross-tab lock.
  await Promise.resolve();
  const pDelete = tabB.enqueueDelete(scopeKey, existing.id, { baseRevision: 1 });

  blockSave.resolve();
  await Promise.all([pSave, pDelete]);
  await tabA.flush();
  await tabB.flush();

  assert(
    !serverDb.has(existing.id),
    `final DB state must reflect Tab B's newer delete without resurrection (log=${log.join(",")})`,
  );
  assert(log.join(",") === "save:start,save:commit,delete:commit", "cross-tab lock serializes save before newer delete");
  assert(tabA.getPendingForScope(scopeKey) === undefined && tabB.getPendingForScope(scopeKey) === undefined, "pending is empty after convergence");
}

async function testLegacyImportClaimsFirstDatabaseOnlyAndDoesNotCopyToSecondEmptyDb(): Promise<void> {
  // Regression for #4: pre-SQLite `acr.persona.v1` auto-migrates ONLY to the first DB that claims
  // it; connecting to a second empty DB later never copies another DB's legacy personas.
  const legacy = customFrom(PERSONA_PRESETS.find((p) => p.family === "gpt")!, "custom.legacy-owned");
  const storage = createMemoryStorage({
    [PERSONA_STORAGE_KEY]: JSON.stringify({ customs: [legacy], seats: {} }),
  });

  const scopeA = resolveCustomPersonaScopeKey("tauri", "db-first-owner")!;
  const scopeB = resolveCustomPersonaScopeKey("tauri", "db-second-empty")!;
  const uploadedA: string[] = [];
  const uploadedB: string[] = [];

  const ctrlA = new CustomPersonaSyncController({ storage, instanceId: "owner-a" });
  ctrlA.setActiveContext({
    scopeKey: scopeA,
    canStore: true,
    isConnected: true,
    client: {
      saveCustomPersona: async (p) => {
        uploadedA.push(p.id);
        return p;
      },
      deleteCustomPersona: async () => true,
    },
  });
  const snapA = ctrlA.applyAuthoritativeSnapshot({
    scopeKey: scopeA,
    serverCustoms: [],
    canStore: true,
    isConnected: true,
    retryToken: `${scopeA}:1:1:connected`,
  });
  await Promise.all(snapA.dispatches);
  assert(uploadedA.join(",") === legacy.id, "first DB claims and imports legacy persona");
  assert(ctrlA.getState().legacyClaimedByScopeKey === scopeA, "legacy claim is persisted to first DB");

  const ctrlB = new CustomPersonaSyncController({ storage, instanceId: "owner-b" });
  ctrlB.setActiveContext({
    scopeKey: scopeB,
    canStore: true,
    isConnected: true,
    client: {
      saveCustomPersona: async (p) => {
        uploadedB.push(p.id);
        return p;
      },
      deleteCustomPersona: async () => true,
    },
  });
  const snapB = ctrlB.applyAuthoritativeSnapshot({
    scopeKey: scopeB,
    serverCustoms: [],
    canStore: true,
    isConnected: true,
    retryToken: `${scopeB}:1:1:connected`,
  });
  await Promise.all(snapB.dispatches);
  assert(uploadedB.length === 0, "second empty DB must NEVER auto-import legacy personas claimed by DB A");
  assert(snapB.customs.length === 0, "second empty DB remains empty");
}

/** In-memory SQLite-equivalent mock server implementing CAS (`expectedRevision`) and soft-delete tombstones. */
function createCasPersonaServer(initial: readonly Persona[] = []) {
  type Row = { persona: CustomPersona; revision: number; deleted: boolean };
  const rows = new Map<string, Row>();
  for (const item of initial) {
    rows.set(item.id, {
      persona: {
        schemaVersion: 1,
        id: item.id,
        family: item.family,
        builtIn: false,
        name: item.name,
        archetype: item.archetype,
        selfName: item.selfName,
        userTitle: item.userTitle,
        voice: item.voice,
        accent: item.accent,
        lines: item.lines,
        revision: 1,
      },
      revision: 1,
      deleted: false,
    });
  }
  const makeConflict = (message: string): Error & { code: "REVISION_CONFLICT" } => {
    const err = new Error(message) as Error & { code: "REVISION_CONFLICT" };
    err.code = "REVISION_CONFLICT";
    return err;
  };
  return {
    rows,
    snapshot(): { customs: Persona[]; revisions: Record<string, number> } {
      const customs: Persona[] = [];
      const revisions: Record<string, number> = {};
      for (const [id, row] of rows.entries()) {
        if (row.deleted) continue;
        const parsed = parseCustomPersona(row.persona);
        if (parsed) {
          customs.push(parsed);
          revisions[id] = row.revision;
        }
      }
      return { customs, revisions };
    },
    save(persona: CustomPersona, expectedRevision?: number): CustomPersona {
      const existing = rows.get(persona.id);
      if (existing?.deleted) {
        throw makeConflict("this custom persona was already deleted");
      }
      const curRev = existing ? existing.revision : 0;
      if (expectedRevision !== undefined && expectedRevision !== curRev) {
        throw makeConflict(`revision mismatch: expected ${expectedRevision}, actual ${curRev}`);
      }
      const nextRev = curRev + 1;
      const stored: CustomPersona = { ...persona, revision: nextRev };
      rows.set(persona.id, { persona: stored, revision: nextRev, deleted: false });
      return stored;
    },
    remove(personaId: string, expectedRevision?: number): boolean {
      const existing = rows.get(personaId);
      if (existing?.deleted) return false;
      if (!existing) {
        if (/^custom\.[a-z0-9-]{4,48}$/.test(personaId)) {
          rows.set(personaId, {
            persona: {
              schemaVersion: 1,
              id: personaId,
              family: "_tombstone",
              builtIn: false,
              name: { en: "", zh: "" },
              archetype: { en: "", zh: "" },
              selfName: { en: "", zh: "" },
              userTitle: { en: "", zh: "" },
              voice: { en: "", zh: "" },
              accent: "#000000",
              lines: {
                greet: { en: "", zh: "" },
                start: { en: "", zh: "" },
                approval: { en: "", zh: "" },
                done: { en: "", zh: "" },
                error: { en: "", zh: "" },
                sleep: { en: "", zh: "" },
                idle: { en: "", zh: "" },
              },
              revision: 1,
            },
            revision: 1,
            deleted: true,
          });
        }
        return false;
      }
      if (expectedRevision !== undefined && expectedRevision !== existing.revision) {
        throw makeConflict(`revision mismatch on delete: expected ${expectedRevision}, actual ${existing.revision}`);
      }
      rows.set(personaId, { ...existing, revision: existing.revision + 1, deleted: true });
      return true;
    },
  };
}

async function testCrossControllerReloadNeverOverwritesConfirmedVersionOrUnreliableBaseline(): Promise<void> {
  // Regression for P1 #1:
  // (A) With baseline revision: offline v1 -> block setItem+removeItem -> online v2 ACKs ->
  //     rebuild controller + restore Storage WITHOUT letting old controller clean up -> stale v1
  //     is rejected by baseline/server CAS and never overwrites v2.
  const scopeKey = resolveCustomPersonaScopeKey("companion", "db-reload-cas-001")!;
  const base = customFrom(PERSONA_PRESETS.find((p) => p.family === "gemini")!, "custom.reload-1");
  const v0: Persona = { ...base, voice: { en: "initial v0", zh: "初始 v0" } };
  const v1: Persona = { ...base, voice: { en: "stale v1", zh: "旧 v1" } };
  const v2: Persona = { ...base, voice: { en: "confirmed v2", zh: "已确认 v2" } };

  const serverA = createCasPersonaServer([v0]);
  const backingA = new Map<string, string>();
  let blockWriteA = false;
  let blockRemoveA = false;
  const storageA: StorageLike = {
    get length(): number {
      return backingA.size;
    },
    key: (i) => [...backingA.keys()][i] ?? null,
    getItem: (k) => backingA.get(k) ?? null,
    setItem: (k, v) => {
      if (blockWriteA) throw new Error("QuotaExceededError");
      backingA.set(k, v);
    },
    removeItem: (k) => {
      if (!blockRemoveA) backingA.delete(k);
    },
  };

  const rpcCommitsA: string[] = [];
  const ctrlA1 = new CustomPersonaSyncController({ storage: storageA, instanceId: "reload-a1" });
  let onlineA = false;
  ctrlA1.setActiveContext({
    scopeKey,
    canStore: true,
    isConnected: true,
    client: {
      saveCustomPersona: async (p, expectedRevision) => {
        if (!onlineA) throw new Error("offline");
        const saved = serverA.save(p, expectedRevision);
        rpcCommitsA.push(saved.voice.en);
        return saved;
      },
      deleteCustomPersona: async (id, expectedRevision) => serverA.remove(id, expectedRevision),
    },
  });
  const initSnapA = serverA.snapshot();
  await Promise.all(
    ctrlA1.applyAuthoritativeSnapshot({
      scopeKey,
      serverCustoms: initSnapA.customs,
      serverRevisions: initSnapA.revisions,
      canStore: true,
      isConnected: false,
      retryToken: `${scopeKey}:0:1:disconnected`,
    }).dispatches,
  );
  // Offline save stale v1 (persisted in Storage with baseRevision=1).
  await ctrlA1.enqueueSave(scopeKey, v1);
  assert(backingA.has(personaPendingKey(scopeKey, base.id)), "stale v1 written to Storage");

  // Disable setItem and removeItem, go online, commit v2 to ACK (server advances to rev=2).
  blockWriteA = true;
  blockRemoveA = true;
  onlineA = true;
  await ctrlA1.enqueueSave(scopeKey, v2);
  assert(rpcCommitsA.join(",") === "confirmed v2", "v2 committed to server");
  assert(serverA.rows.get(base.id)?.revision === 2, "server is at rev=2 with v2");
  assert(backingA.has(personaPendingKey(scopeKey, base.id)), "stale v1 key still stuck in Storage");

  // Rebuild controller WITHOUT letting ctrlA1 clean up, restore Storage, and pull snapshot!
  blockWriteA = false;
  blockRemoveA = false;
  const errorsA2: CustomPersonaSyncError[] = [];
  const ctrlA2 = new CustomPersonaSyncController({
    storage: storageA,
    instanceId: "reload-a2",
    onError: (e) => errorsA2.push(e),
  });
  ctrlA2.setActiveContext({
    scopeKey,
    canStore: true,
    isConnected: true,
    client: {
      saveCustomPersona: async (p, expectedRevision) => {
        const saved = serverA.save(p, expectedRevision);
        rpcCommitsA.push(saved.voice.en);
        return saved;
      },
      deleteCustomPersona: async (id, expectedRevision) => serverA.remove(id, expectedRevision),
    },
  });
  // First verify server-side CAS directly when new controller replays before receiving a newer snapshot:
  const staleSnapA = { customs: [v0], revisions: { [base.id]: 1 } };
  const replayStaleSnap = ctrlA2.applyAuthoritativeSnapshot({
    scopeKey,
    serverCustoms: staleSnapA.customs,
    serverRevisions: staleSnapA.revisions,
    canStore: true,
    isConnected: true,
    retryToken: `${scopeKey}:1:1:connected`,
  });
  await Promise.all(replayStaleSnap.dispatches);
  assert(
    serverA.rows.get(base.id)?.persona.voice.en === "confirmed v2" && serverA.rows.get(base.id)?.revision === 2,
    "server CAS must reject stale v1 replay after reload and preserve confirmed v2",
  );
  assert(rpcCommitsA.join(",") === "confirmed v2", "only v2 ever committed (never [v2, v1])");
  assert(errorsA2.some((e) => e.kind === "conflict"), "stale reload surfaces conflict error");
  assert(
    ctrlA2.getPendingForScope(scopeKey)?.[base.id]?.conflict === true,
    "conflicted local draft is preserved with conflict=true instead of silently dropped",
  );

  // (B) Unreliable baseline (no prior snapshot before offline v1, or legacy pending lacking baseRevision):
  //     exact GPT #1 reproduction -> rebuild controller + pull latest snapshot [v2] ->
  //     RPC order must be strictly ["confirmed v2"], never ["confirmed v2", "stale v1"]!
  const scopeB = resolveCustomPersonaScopeKey("companion", "db-reload-nobase-002")!;
  const backingB = new Map<string, string>();
  let blockWriteB = false;
  let blockRemoveB = false;
  const storageB: StorageLike = {
    get length(): number {
      return backingB.size;
    },
    key: (i) => [...backingB.keys()][i] ?? null,
    getItem: (k) => backingB.get(k) ?? null,
    setItem: (k, v) => {
      if (blockWriteB) throw new Error("QuotaExceededError");
      backingB.set(k, v);
    },
    removeItem: (k) => {
      if (!blockRemoveB) backingB.delete(k);
    },
  };
  const rpcCallsB: string[] = [];
  let onlineB = false;
  const serverB = createCasPersonaServer([]);
  const ctrlB1 = new CustomPersonaSyncController({ storage: storageB, instanceId: "nobase-1" });
  ctrlB1.setActiveContext({
    scopeKey: scopeB,
    canStore: true,
    isConnected: true,
    client: {
      saveCustomPersona: async (p, expectedRevision) => {
        if (!onlineB) throw new Error("offline");
        rpcCallsB.push(p.voice.en);
        return serverB.save(p, expectedRevision);
      },
      deleteCustomPersona: async (id, expectedRevision) => serverB.remove(id, expectedRevision),
    },
  });
  // Offline save v1 with NO prior snapshot (baseRevision = undefined): persisted, NOT sent pre-snapshot.
  await ctrlB1.enqueueSave(scopeB, v1);
  assert(backingB.has(personaPendingKey(scopeB, base.id)), "unbaselined v1 persisted offline");
  assert(rpcCallsB.length === 0, "pre-snapshot unbaselined save does not fire unchecked RPC");

  blockWriteB = true;
  blockRemoveB = true;
  onlineB = true;
  // Explicit new-item baseline (0) commits v2 to server while stale unbaselined v1 stays stuck in Storage.
  await ctrlB1.enqueueSave(scopeB, v2, { baseRevision: 0 });
  assert(rpcCallsB.join(",") === "confirmed v2", "v2 committed while storage writes/removes blocked");

  // Rebuild controller and restore Storage without letting ctrlB1 clean up.
  blockWriteB = false;
  blockRemoveB = false;
  const errorsB2: CustomPersonaSyncError[] = [];
  const ctrlB2 = new CustomPersonaSyncController({
    storage: storageB,
    instanceId: "nobase-2",
    onError: (e) => errorsB2.push(e),
  });
  ctrlB2.setActiveContext({
    scopeKey: scopeB,
    canStore: true,
    isConnected: true,
    client: {
      saveCustomPersona: async (p, expectedRevision) => {
        rpcCallsB.push(p.voice.en);
        return serverB.save(p, expectedRevision);
      },
      deleteCustomPersona: async (id, expectedRevision) => serverB.remove(id, expectedRevision),
    },
  });
  const latestSnapB = serverB.snapshot();
  const reloadSnapB = ctrlB2.applyAuthoritativeSnapshot({
    scopeKey: scopeB,
    serverCustoms: latestSnapB.customs,
    serverRevisions: latestSnapB.revisions,
    canStore: true,
    isConnected: true,
    retryToken: `${scopeB}:2:1:connected`,
  });
  await Promise.all(reloadSnapB.dispatches);

  assert(
    rpcCallsB.join(",") === "confirmed v2",
    `rebuilt controller must NEVER send unbaselined stale v1 over confirmed v2 (got [${rpcCallsB.join(",")}])`,
  );
  assert(
    serverB.rows.get(base.id)?.persona.voice.en === "confirmed v2",
    "server keeps confirmed v2 intact",
  );
  assert(errorsB2.some((e) => e.kind === "conflict"), "unbaselined conflict reports explicit conflict error");
  assert(
    ctrlB2.getPendingForScope(scopeB)?.[base.id]?.conflict === true,
    "unbaselined draft is kept locally with conflict=true",
  );
  assert(
    reloadSnapB.customs[0]?.voice.en === "confirmed v2",
    "conflicted draft does NOT mask the authoritative server version in the main display list",
  );
  assert(
    ctrlB2.getConflictsForScope(scopeB)[base.id]?.localDraft?.voice.en === "stale v1",
    "preserved local conflict draft remains inspectable alongside server version",
  );
}

async function testLegacyMigrationWaitsUntilItemsDurablyQueuedOrConfirmed(): Promise<void> {
  // Regression for P1 #2:
  // Allow legacy claim & migrated marker writes, reject ONLY `pending/` writes with
  // QuotaExceededError, and fail initial upload(s). `migrated/<scope>` must NOT be written until
  // every missing legacy persona is durably queued in Storage `pending/` or confirmed on the server;
  // recovering Storage and rebuilding the controller retries ONLY unfinished items.
  const legacy1 = customFrom(PERSONA_PRESETS.find((p) => p.family === "gemini")!, "custom.legacy-part1");
  const legacy2 = customFrom(PERSONA_PRESETS.find((p) => p.family === "claude")!, "custom.legacy-part2");
  const scopeKey = resolveCustomPersonaScopeKey("tauri", "db-legacy-durable-001")!;
  const pendingPrefix = personaPendingPrefix(scopeKey);

  const backing = new Map<string, string>([
    [PERSONA_STORAGE_KEY, JSON.stringify({ customs: [legacy1, legacy2], seats: {} })],
  ]);
  let failPendingWrites = true;
  const storage: StorageLike = {
    get length(): number {
      return backing.size;
    },
    key: (i) => [...backing.keys()][i] ?? null,
    getItem: (k) => backing.get(k) ?? null,
    setItem: (k, v) => {
      if (failPendingWrites && k.startsWith(pendingPrefix)) {
        const err = new Error("QuotaExceededError");
        err.name = "QuotaExceededError";
        throw err;
      }
      backing.set(k, v);
    },
    removeItem: (k) => {
      backing.delete(k);
    },
  };

  const server = createCasPersonaServer([]);
  const attempted: string[] = [];
  const ctrl1 = new CustomPersonaSyncController({ storage, instanceId: "mig-1" });
  ctrl1.setActiveContext({
    scopeKey,
    canStore: true,
    isConnected: true,
    client: {
      saveCustomPersona: async (p, expectedRevision) => {
        attempted.push(p.id);
        // Partial failure: legacy1 succeeds, legacy2 fails network.
        if (p.id === legacy2.id) throw new Error("network down for legacy2");
        return server.save(p, expectedRevision);
      },
      deleteCustomPersona: async (id, expectedRevision) => server.remove(id, expectedRevision),
    },
  });

  const snap1 = ctrl1.applyAuthoritativeSnapshot({
    scopeKey,
    serverCustoms: [],
    serverRevisions: {},
    canStore: true,
    isConnected: true,
    retryToken: `${scopeKey}:1:1:connected`,
  });
  await Promise.all(snap1.dispatches);

  assert(
    ctrl1.getState().legacyClaimedByScopeKey === scopeKey,
    "legacy claim persisted for this DB",
  );
  assert(
    backing.get(personaMigratedKey(scopeKey)) !== "1" && ctrl1.getState().migratedScopes[scopeKey] !== true,
    "migrated marker must NOT be written when pending/ write failed and legacy2 upload failed",
  );
  assert(server.rows.has(legacy1.id) && !server.rows.has(legacy2.id), "only legacy1 reached server on attempt 1");

  // Restore Storage + network, rebuild controller, reconnect to the SAME DB:
  // ONLY unfinished legacy2 must be retried, and once durably queued/confirmed migrated=1 is set!
  failPendingWrites = false;
  attempted.length = 0;
  const ctrl2 = new CustomPersonaSyncController({ storage, instanceId: "mig-2" });
  ctrl2.setActiveContext({
    scopeKey,
    canStore: true,
    isConnected: true,
    client: {
      saveCustomPersona: async (p, expectedRevision) => {
        attempted.push(p.id);
        return server.save(p, expectedRevision);
      },
      deleteCustomPersona: async (id, expectedRevision) => server.remove(id, expectedRevision),
    },
  });

  const currentSnap = server.snapshot();
  const snap2 = ctrl2.applyAuthoritativeSnapshot({
    scopeKey,
    serverCustoms: currentSnap.customs,
    serverRevisions: currentSnap.revisions,
    canStore: true,
    isConnected: true,
    retryToken: `${scopeKey}:2:1:connected`,
  });
  await Promise.all(snap2.dispatches);

  assert(
    attempted.join(",") === legacy2.id,
    `rebuilt controller must retry ONLY unfinished legacy2 (attempted=${attempted.join(",")})`,
  );
  assert(
    server.rows.has(legacy1.id) && server.rows.has(legacy2.id),
    "both legacy personas now exist on server",
  );
  assert(
    backing.get(personaMigratedKey(scopeKey)) === "1" && ctrl2.getState().migratedScopes[scopeKey] === true,
    "migrated=1 is written once every unfinished legacy persona is durably queued/confirmed",
  );
  assert(ctrl2.getPendingForScope(scopeKey) === undefined, "pending queue is empty after completion");
}

async function testNoWebLocksExpiredLeaseOrFailedLockCannotResurrectDeletedPersona(): Promise<void> {
  // Regression for P2 #3 (both existing-row AND empty-DB in-flight create):
  // Two independent JS contexts (separate Storage shells, no Web Locks) backed by a CAS + tombstone
  // server. Even if (A) the Storage lease expires (16s clock advance without heartbeat) or (B) lock
  // key `setItem` throws QuotaExceededError, late save arriving after delete is rejected by the
  // server tombstone (including tombstones created on an empty DB!), never resurrects the deleted
  // persona, and leaves pending empty.
  const runCase = async (
    initialState: "existing" | "empty",
    mode: "expired-lease" | "lock-write-fails",
  ): Promise<void> => {
    const scopeKey = resolveCustomPersonaScopeKey("companion", `db-tomb-${initialState}-${mode}`)!;
    const target = customFrom(PERSONA_PRESETS.find((p) => p.family === "claude")!, `custom.tomb-${initialState}-${mode}`);
    const updated: Persona = { ...target, voice: { en: "Late Tab A save", zh: "晚到的页 A 保存" } };
    const server = createCasPersonaServer(initialState === "existing" ? [target] : []);

    const sharedBacking = new Map<string, string>();
    const lockPrefix = `${PERSONA_SYNC_KEY_PREFIX}lock/`;
    const makeShell = (): StorageLike => ({
      get length(): number {
        return sharedBacking.size;
      },
      key: (i) => [...sharedBacking.keys()][i] ?? null,
      getItem: (k) => sharedBacking.get(k) ?? null,
      setItem: (k, v) => {
        if (mode === "lock-write-fails" && k.startsWith(lockPrefix)) {
          const err = new Error("QuotaExceededError");
          err.name = "QuotaExceededError";
          throw err;
        }
        sharedBacking.set(k, v);
      },
      removeItem: (k) => {
        sharedBacking.delete(k);
      },
    });

    const blockSave = createDeferred<void>();
    const order: string[] = [];
    const seenDeleteRevisions: (number | undefined)[] = [];
    const tabA = new CustomPersonaSyncController({ storage: makeShell(), instanceId: `ctx-a-${initialState}-${mode}` });
    const tabB = new CustomPersonaSyncController({ storage: makeShell(), instanceId: `ctx-b-${initialState}-${mode}` });

    tabA.setActiveContext({
      scopeKey,
      canStore: true,
      isConnected: true,
      client: {
        saveCustomPersona: async (p, expectedRevision) => {
          order.push("save:start");
          await blockSave.promise;
          const saved = server.save(p, expectedRevision);
          order.push("save:commit");
          return saved;
        },
        deleteCustomPersona: async (id, expectedRevision) => server.remove(id, expectedRevision),
      },
    });
    tabB.setActiveContext({
      scopeKey,
      canStore: true,
      isConnected: true,
      client: {
        saveCustomPersona: async (p, expectedRevision) => server.save(p, expectedRevision),
        deleteCustomPersona: async (id, expectedRevision) => {
          seenDeleteRevisions.push(expectedRevision);
          const removed = server.remove(id, expectedRevision);
          order.push("delete:commit");
          return removed;
        },
      },
    });

    const init = server.snapshot();
    for (const tab of [tabA, tabB]) {
      await Promise.all(
        tab.applyAuthoritativeSnapshot({
          scopeKey,
          serverCustoms: init.customs,
          serverRevisions: init.revisions,
          canStore: true,
          isConnected: true,
          retryToken: `${scopeKey}:0:1:connected`,
        }).dispatches,
      );
    }

    const pSave = tabA.enqueueSave(scopeKey, updated);
    await Promise.resolve();
    assert(order.join(",") === "save:start", `${initialState}/${mode}: Tab A save is paused before server commit`);

    const realDateNow = Date.now;
    try {
      if (mode === "expired-lease") {
        // Advance clock by 16s so Tab A's 15s Storage lease appears expired to Tab B.
        const futureBase = realDateNow() + 16_000;
        Date.now = () => futureBase;
      }
      const pDelete = tabB.enqueueDelete(scopeKey, target.id);
      await pDelete;
      assert(order.includes("delete:commit"), `${initialState}/${mode}: Tab B delete committed while Tab A was paused`);
    } finally {
      Date.now = realDateNow;
    }

    // Release Tab A's late save: server tombstone MUST reject it with REVISION_CONFLICT!
    blockSave.resolve();
    await pSave;
    await tabA.flush();
    await tabB.flush();

    assert(
      !order.includes("save:commit"),
      `${initialState}/${mode}: late save after delete must be rejected by server tombstone (order=${order.join(",")})`,
    );
    assert(
      seenDeleteRevisions.length === 1 && seenDeleteRevisions[0] === (initialState === "existing" ? 1 : 0),
      `${initialState}/${mode}: delete carried exact expectedRevision (${String(seenDeleteRevisions[0])})`,
    );
    assert(
      server.snapshot().customs.length === 0 && server.rows.get(target.id)?.deleted === true,
      `${initialState}/${mode}: deleted persona must NEVER exist/resurrect in server DB`,
    );
    assert(
      tabA.getPendingForScope(scopeKey) === undefined && tabB.getPendingForScope(scopeKey) === undefined,
      `${initialState}/${mode}: pending must remain empty after tombstone rejection`,
    );
  };

  await runCase("existing", "expired-lease");
  await runCase("existing", "lock-write-fails");
  await runCase("empty", "expired-lease");
  await runCase("empty", "lock-write-fails");
}

async function testFrozenEditBaselineDetectsConcurrentUpdateAndPreSnapshotDeferral(): Promise<void> {
  // Regression for P1 #1:
  // (A) Tab A opens edit draft at v1 (freezing scopeKey + baseRevision=1), only changes name.
  //     Tab B updates voice and commits v2. Tab A receives v2 snapshot, then saves its old draft
  //     carrying frozen baseRevision=1 -> MUST NOT send expectedRevision=2 or overwrite B's voice!
  //     Main display list shows server v2, conflict draft is preserved, and explicit overwrite or
  //     discard resolves cleanly.
  const scopeKey = resolveCustomPersonaScopeKey("companion", "db-frozen-edit-001")!;
  const base = customFrom(PERSONA_PRESETS.find((p) => p.family === "gemini")!, "custom.frozen-edit");
  const v1: Persona = { ...base, name: { en: "Alpha", zh: "阿尔法" }, voice: { en: "v1 voice", zh: "v1 语气" } };
  const server = createCasPersonaServer([v1]);

  const storageA = createMemoryStorage();
  const storageB = createMemoryStorage();
  const errorsA: CustomPersonaSyncError[] = [];
  const sentRevisionsA: (number | undefined)[] = [];

  const tabA = new CustomPersonaSyncController({
    storage: storageA,
    instanceId: "freeze-a",
    onError: (e) => errorsA.push(e),
  });
  const tabB = new CustomPersonaSyncController({
    storage: storageB,
    instanceId: "freeze-b",
  });

  tabA.setActiveContext({
    scopeKey,
    canStore: true,
    isConnected: true,
    client: {
      saveCustomPersona: async (p, expectedRevision) => {
        sentRevisionsA.push(expectedRevision);
        return server.save(p, expectedRevision);
      },
      deleteCustomPersona: async (id, expectedRevision) => server.remove(id, expectedRevision),
    },
  });
  tabB.setActiveContext({
    scopeKey,
    canStore: true,
    isConnected: true,
    client: {
      saveCustomPersona: async (p, expectedRevision) => server.save(p, expectedRevision),
      deleteCustomPersona: async (id, expectedRevision) => server.remove(id, expectedRevision),
    },
  });

  const snap1 = server.snapshot();
  for (const tab of [tabA, tabB]) {
    await Promise.all(
      tab.applyAuthoritativeSnapshot({
        scopeKey,
        serverCustoms: snap1.customs,
        serverRevisions: snap1.revisions,
        canStore: true,
        isConnected: true,
        retryToken: `${scopeKey}:1:1:connected`,
      }).dispatches,
    );
  }

  // Tab A enters edit mode at v1 and freezes (scopeKey, personaId, baseRevision=1).
  const frozenBaseA = tabA.getKnownBaseRevision(scopeKey, base.id);
  assert(frozenBaseA === 1, "Tab A freezes baseRevision=1 when entering edit mode");
  const draftA: Persona = { ...v1, name: { en: "Alpha Renamed", zh: "阿尔法改名" } };

  // Tab B updates voice and commits v2 (rev=2).
  const v2ByB: Persona = { ...v1, voice: { en: "B updated voice", zh: "B 更新语气" } };
  await tabB.enqueueSave(scopeKey, v2ByB, { expectedScopeKey: scopeKey, baseRevision: 1 });
  assert(server.rows.get(base.id)?.revision === 2, "Tab B advanced server to rev=2");

  // Tab A receives the v2 snapshot BEFORE clicking Save on its v1 draft!
  const snap2 = server.snapshot();
  await Promise.all(
    tabA.applyAuthoritativeSnapshot({
      scopeKey,
      serverCustoms: snap2.customs,
      serverRevisions: snap2.revisions,
      canStore: true,
      isConnected: true,
      retryToken: `${scopeKey}:1:2:connected`,
    }).dispatches,
  );
  assert(tabA.getServerRevisions(scopeKey)[base.id] === 2, "Tab A now knows server is at rev=2");

  // Tab A clicks Save on its old v1 draft passing frozen baseRevision=1.
  await tabA.enqueueSave(scopeKey, draftA, { expectedScopeKey: scopeKey, baseRevision: frozenBaseA });

  assert(
    sentRevisionsA.length === 0,
    `Tab A must NOT silently send expectedRevision=2 to overwrite Tab B (sent=${sentRevisionsA.join(",")})`,
  );
  assert(
    server.rows.get(base.id)?.revision === 2 && server.rows.get(base.id)?.persona.voice.en === "B updated voice",
    "server stays at Tab B's v2 without silent overwrite",
  );
  assert(errorsA.some((e) => e.kind === "conflict"), "Tab A raises explicit conflict notification");

  // Main reconciled display list shows Tab B's server v2, while Tab A's conflict draft is preserved for inspection!
  const afterConflictSnap = tabA.applyAuthoritativeSnapshot({
    scopeKey,
    serverCustoms: snap2.customs,
    serverRevisions: snap2.revisions,
    canStore: true,
    isConnected: true,
    retryToken: `${scopeKey}:1:3:connected`,
  });
  await Promise.all(afterConflictSnap.dispatches);
  assert(
    afterConflictSnap.customs[0]?.voice.en === "B updated voice",
    "main display shows server v2 so user can inspect Tab B's changes before deciding",
  );
  const conflictInfo = tabA.getConflictsForScope(scopeKey)[base.id];
  assert(
    conflictInfo?.localDraft?.name.en === "Alpha Renamed" && conflictInfo.serverPersona?.voice.en === "B updated voice",
    "conflict info exposes both local draft and server version",
  );

  // Explicit overwrite after inspection rebases onto rev=2 and advances server to rev=3.
  const mergedV3: Persona = { ...v2ByB, name: { en: "Alpha Renamed", zh: "阿尔法改名" } };
  await tabA.enqueueSave(scopeKey, mergedV3, { expectedScopeKey: scopeKey, forceOverwrite: true });
  assert(
    sentRevisionsA.join(",") === "2" && server.rows.get(base.id)?.revision === 3,
    "explicit overwrite rebases onto rev=2 and commits rev=3",
  );
  assert(Object.keys(tabA.getConflictsForScope(scopeKey)).length === 0, "conflict clears after explicit overwrite");

  // Explicit discard path: trigger stale save against rev=3, then discardConflict restores clean state.
  await tabA.enqueueSave(scopeKey, draftA, { expectedScopeKey: scopeKey, baseRevision: 1 });
  assert(tabA.getConflictsForScope(scopeKey)[base.id] !== undefined, "stale save recorded conflict");
  assert(tabA.discardConflict(scopeKey, base.id) === true, "discardConflict clears the conflict entry");
  assert(tabA.getPendingForScope(scopeKey) === undefined, "pending is empty after discardConflict");

  // (B) Pre-snapshot deferral: NEVER send `expectedRevision: undefined` before first authoritative snapshot!
  const preScope = resolveCustomPersonaScopeKey("tauri", "db-pre-snapshot-002")!;
  const preStorage = createMemoryStorage();
  const preReceivedRevs: (number | undefined)[] = [];
  const preErrors: CustomPersonaSyncError[] = [];
  const ctrlPre = new CustomPersonaSyncController({
    storage: preStorage,
    instanceId: "pre-snap",
    onError: (e) => preErrors.push(e),
  });
  ctrlPre.setActiveContext({
    scopeKey: preScope,
    canStore: true,
    isConnected: true,
    client: {
      saveCustomPersona: async (p, expectedRevision) => {
        preReceivedRevs.push(expectedRevision);
        return server.save(p, expectedRevision);
      },
      deleteCustomPersona: async (id, expectedRevision) => server.remove(id, expectedRevision),
    },
  });
  // Before any authoritative snapshot arrives, enqueueSave lacks a baseRevision -> must NOT dispatch undefined!
  await ctrlPre.enqueueSave(preScope, draftA);
  assert(
    preReceivedRevs.length === 0,
    "pre-snapshot save without baseRevision must defer and NEVER dispatch expectedRevision=undefined",
  );
  assert(
    server.rows.get(base.id)?.revision === 3,
    "server rev=3 remains untouched before snapshot arrives",
  );

  // Once the first authoritative snapshot arrives showing server already holds rev=3 -> conflict, still 0 unchecked RPCs!
  const snap3 = server.snapshot();
  const preSnapResult = ctrlPre.applyAuthoritativeSnapshot({
    scopeKey: preScope,
    serverCustoms: snap3.customs,
    serverRevisions: snap3.revisions,
    canStore: true,
    isConnected: true,
    retryToken: `${preScope}:1:1:connected`,
  });
  await Promise.all(preSnapResult.dispatches);
  assert(preReceivedRevs.length === 0, "unbaselined deferred save conflicts on existing server row without blind overwrite");
  assert(preErrors.some((e) => e.kind === "conflict"), "deferred pre-snapshot collision surfaces conflict");

  // Contrast on an empty DB: pre-snapshot save defers, then dispatches with explicit expectedRevision=0 after empty snapshot!
  const emptyScope = resolveCustomPersonaScopeKey("tauri", "db-pre-snapshot-empty-003")!;
  const emptyServer = createCasPersonaServer([]);
  const emptyReceivedRevs: (number | undefined)[] = [];
  const ctrlPreEmpty = new CustomPersonaSyncController({ storage: createMemoryStorage(), instanceId: "pre-empty" });
  ctrlPreEmpty.setActiveContext({
    scopeKey: emptyScope,
    canStore: true,
    isConnected: true,
    client: {
      saveCustomPersona: async (p, expectedRevision) => {
        emptyReceivedRevs.push(expectedRevision);
        return emptyServer.save(p, expectedRevision);
      },
      deleteCustomPersona: async (id, expectedRevision) => emptyServer.remove(id, expectedRevision),
    },
  });
  await ctrlPreEmpty.enqueueSave(emptyScope, v1);
  assert(emptyReceivedRevs.length === 0, "empty-DB pre-snapshot save waits for authoritative snapshot");
  const emptySnap = ctrlPreEmpty.applyAuthoritativeSnapshot({
    scopeKey: emptyScope,
    serverCustoms: [],
    serverRevisions: {},
    canStore: true,
    isConnected: true,
    retryToken: `${emptyScope}:1:1:connected`,
  });
  await Promise.all(emptySnap.dispatches);
  assert(
    emptyReceivedRevs.join(",") === "0",
    `once empty snapshot arrives, deferred save dispatches with explicit expectedRevision=0 (got [${emptyReceivedRevs.join(",")}])`,
  );
  assert(emptyServer.rows.get(base.id)?.revision === 1, "deferred new persona created cleanly at rev=1");
}

async function testMigrationPendingFailedFlagQuotaErrorPreservesDurableEntry(): Promise<void> {
  // Regression for P1 #2:
  // First enqueue succeeds -> `pending/` written & `migrated=1` written. Initial upload fails
  // network, and writing back `{ ...latest, failed: true }` throws QuotaExceededError.
  // `writePending` MUST preserve the existing same-opId durable Storage entry (NEVER removeItem it),
  // so rebuilding the controller after restart cleanly retries and completes the migration!
  const legacy = customFrom(PERSONA_PRESETS.find((p) => p.family === "gemini")!, "custom.legacy-keep-durable");
  const scopeKey = resolveCustomPersonaScopeKey("tauri", "db-legacy-failed-quota-001")!;
  const pendingKey = personaPendingKey(scopeKey, legacy.id);

  const backing = new Map<string, string>([
    [PERSONA_STORAGE_KEY, JSON.stringify({ customs: [legacy], seats: {} })],
  ]);
  let failOnFailedFlagWrite = true;
  const storage: StorageLike = {
    get length(): number {
      return backing.size;
    },
    key: (i) => [...backing.keys()][i] ?? null,
    getItem: (k) => backing.get(k) ?? null,
    setItem: (k, v) => {
      if (failOnFailedFlagWrite && k === pendingKey && v.includes("\"failed\":true")) {
        const err = new Error("QuotaExceededError");
        err.name = "QuotaExceededError";
        throw err;
      }
      backing.set(k, v);
    },
    removeItem: (k) => {
      backing.delete(k);
    },
  };

  const server = createCasPersonaServer([]);
  let online = false;
  const attemptLog: string[] = [];

  const ctrl1 = new CustomPersonaSyncController({ storage, instanceId: "failed-quota-1" });
  ctrl1.setActiveContext({
    scopeKey,
    canStore: true,
    isConnected: true,
    client: {
      saveCustomPersona: async (p, expectedRevision) => {
        attemptLog.push(p.id);
        if (!online) throw new Error("network down");
        return server.save(p, expectedRevision);
      },
      deleteCustomPersona: async (id, expectedRevision) => server.remove(id, expectedRevision),
    },
  });

  const snap1 = ctrl1.applyAuthoritativeSnapshot({
    scopeKey,
    serverCustoms: [],
    serverRevisions: {},
    canStore: true,
    isConnected: true,
    retryToken: `${scopeKey}:1:1:connected`,
  });
  await Promise.all(snap1.dispatches);

  assert(attemptLog.join(",") === legacy.id, "initial migration upload attempted once and failed");
  assert(backing.get(personaMigratedKey(scopeKey)) === "1", "migrated=1 written because initial pending/ write succeeded");
  assert(
    backing.has(pendingKey),
    "QuotaExceededError when appending failed:true on same opId must NEVER delete the existing durable pending entry",
  );
  assert(server.snapshot().customs.length === 0, "server still empty after failed initial upload");

  // Simulate restart: rebuild controller with recovered network & Storage -> MUST retry from preserved pending entry!
  online = true;
  failOnFailedFlagWrite = false;
  const ctrl2 = new CustomPersonaSyncController({ storage, instanceId: "failed-quota-2" });
  ctrl2.setActiveContext({
    scopeKey,
    canStore: true,
    isConnected: true,
    client: {
      saveCustomPersona: async (p, expectedRevision) => {
        attemptLog.push(p.id);
        return server.save(p, expectedRevision);
      },
      deleteCustomPersona: async (id, expectedRevision) => server.remove(id, expectedRevision),
    },
  });

  const snap2 = ctrl2.applyAuthoritativeSnapshot({
    scopeKey,
    serverCustoms: [],
    serverRevisions: {},
    canStore: true,
    isConnected: true,
    retryToken: `${scopeKey}:2:1:connected`,
  });
  await Promise.all(snap2.dispatches);

  assert(
    attemptLog.join(",") === `${legacy.id},${legacy.id}`,
    `rebuilt controller must retry preserved migration entry (attempts=${attemptLog.length})`,
  );
  assert(server.rows.get(legacy.id)?.revision === 1, "migrated persona safely persisted on server after restart");
  assert(!backing.has(pendingKey) && ctrl2.getPendingForScope(scopeKey) === undefined, "pending clears after successful retry");
}

async function testDelayedSnapshotAfterAckKeepsConfirmedContentAndRevisionInLockstep(): Promise<void> {
  // Regression for P1 #1:
  // Real `usePersonaStore` + `syncPersonaStoreFromCachedSnapshot` + `CustomPersonaSyncController`.
  // After save ACK advances server to rev=2 (`new`), Guild snapshot is still delayed at `old (rev=1)`.
  // Both `onStateChange` and cross-tab `storage` reconciliation MUST keep `new` + rev=2 in lockstep
  // (never adopting `old` with rev=2!), so an immediate second edit preserves `new`'s voice at rev=3.
  // Same for delete ACK: delayed snapshot `old (rev=1)` must never resurrect the deleted persona.
  const scopeKey = resolveCustomPersonaScopeKey("tauri", "db-delayed-ack-001")!;
  const base = customFrom(PERSONA_PRESETS.find((p) => p.family === "gemini")!, "custom.delay-ack");
  const oldV1: Persona = { ...base, name: { en: "Old Name", zh: "旧名" }, voice: { en: "old v1 voice", zh: "旧 v1 语气" } };
  const newV2: Persona = { ...base, name: { en: "Old Name", zh: "旧名" }, voice: { en: "new v2 voice", zh: "新 v2 语气" } };
  const server = createCasPersonaServer([oldV1]);
  const storage = createMemoryStorage();

  // Delayed Guild snapshot stays stuck on [oldV1 (rev=1)] throughout the ACK and follow-up edit!
  const delayedRawSnapshot = [{ ...oldV1, revision: 1 }];
  const initialSnapshotRef = { id: "snap-1" };

  let activeCtrl: CustomPersonaSyncController | null = null;
  const controller = new CustomPersonaSyncController({
    storage,
    instanceId: "delay-tab",
    onStateChange: () => {
      if (!activeCtrl) return;
      syncPersonaStoreFromCachedSnapshot({
        controller: activeCtrl,
        scopeKey,
        rawServerCustoms: delayedRawSnapshot,
      });
    },
  });
  activeCtrl = controller;

  try {
    setActivePersonaCacheScope(scopeKey);
    controller.setActiveContext({
      scopeKey,
      canStore: true,
      isConnected: true,
      client: {
        saveCustomPersona: async (p, expectedRevision) => server.save(p, expectedRevision),
        deleteCustomPersona: async (id, expectedRevision) => server.remove(id, expectedRevision),
      },
    });
    setCustomPersonaPersistence({
      save: (persona, options) => {
        void controller.enqueueSave(scopeKey, persona, {
          ...(options?.scopeKey !== undefined && options.scopeKey !== null ? { expectedScopeKey: options.scopeKey } : {}),
          ...(options?.baseRevision !== undefined ? { baseRevision: options.baseRevision } : {}),
          ...(options?.forceOverwrite === true ? { forceOverwrite: true } : {}),
        });
      },
      remove: (personaId, options) => {
        void controller.enqueueDelete(scopeKey, personaId, {
          ...(options?.scopeKey !== undefined && options.scopeKey !== null ? { expectedScopeKey: options.scopeKey } : {}),
          ...(options?.baseRevision !== undefined ? { baseRevision: options.baseRevision } : {}),
        });
      },
      discardConflict: (personaId) => {
        controller.discardConflict(scopeKey, personaId);
      },
    });

    // 1. Seed initial authoritative snapshot [oldV1 (rev=1)].
    const snap1 = controller.applyAuthoritativeSnapshot({
      scopeKey,
      serverCustoms: [oldV1],
      serverRevisions: { [base.id]: 1 },
      snapshotRef: initialSnapshotRef,
      canStore: true,
      isConnected: true,
      retryToken: `${scopeKey}:1:1:connected`,
    });
    await Promise.all(snap1.dispatches);
    usePersonaStore.getState().syncCustomMetadata({
      scopeKey,
      hasAuthoritativeSnapshot: true,
      serverRevisions: snap1.serverRevisions,
      conflicts: controller.getConflictsForScope(scopeKey),
    });
    usePersonaStore.getState().adopt({ customs: snap1.customs, seats: {} });

    // 2. Save newV2 through usePersonaStore; ACK fires onStateChange while delayedRawSnapshot is STILL oldV1 (rev=1)!
    assert(usePersonaStore.getState().saveCustom(newV2, { scopeKey, baseRevision: 1 }), "saveCustom accepted");
    await controller.flush();

    assert(server.rows.get(base.id)?.revision === 2 && server.rows.get(base.id)?.persona.voice.en === "new v2 voice", "server is at newV2 rev=2");
    assert(
      usePersonaStore.getState().customs[0]?.voice.en === "new v2 voice",
      `store UI must keep ACKed newV2 voice despite delayed oldV1 snapshot (got "${usePersonaStore.getState().customs[0]?.voice.en}")`,
    );
    assert(usePersonaStore.getState().serverRevisions[base.id] === 2, "store metadata revision matches ACKed rev=2");

    // 3. Simulate cross-tab `storage` event firing with the SAME delayed Guild snapshot: must STILL keep newV2 + rev=2!
    syncPersonaStoreFromCachedSnapshot({
      controller,
      scopeKey,
      rawServerCustoms: delayedRawSnapshot,
    });
    assert(
      usePersonaStore.getState().customs[0]?.voice.en === "new v2 voice" && usePersonaStore.getState().serverRevisions[base.id] === 2,
      "storage event with delayed snapshot must keep newV2 and rev=2 in lockstep",
    );

    // 4. Edit ONLY the name right away (before any new snapshot arrives) and save again -> must preserve newV2 voice at rev=3!
    const currentInUi = usePersonaStore.getState().customs[0]!;
    const currentRevInUi = usePersonaStore.getState().serverRevisions[base.id]!;
    const renamedV3: Persona = { ...currentInUi, name: { en: "Renamed v3", zh: "改名 v3" } };
    assert(usePersonaStore.getState().saveCustom(renamedV3, { scopeKey, baseRevision: currentRevInUi }), "follow-up save accepted");
    await controller.flush();

    assert(
      server.rows.get(base.id)?.revision === 3 &&
        server.rows.get(base.id)?.persona.name.en === "Renamed v3" &&
        server.rows.get(base.id)?.persona.voice.en === "new v2 voice",
      "follow-up edit before delayed snapshot must produce rev=3 preserving newV2 voice (never oldV1!)",
    );

    // 5. Delete via usePersonaStore while delayed snapshot STILL contains oldV1 (rev=1): must NOT resurrect in UI!
    usePersonaStore.getState().removeCustom(base.id, { scopeKey, baseRevision: 3 });
    await controller.flush();
    assert(usePersonaStore.getState().customs.length === 0, "delete ACK keeps UI empty despite delayed snapshot onStateChange");
    assert(usePersonaStore.getState().serverRevisions[base.id] === undefined, "deleted ID removed from store revisions");

    // Storage event AND out-of-order stale snapshot [oldV1 (rev=1)] both keep it deleted!
    syncPersonaStoreFromCachedSnapshot({
      controller,
      scopeKey,
      rawServerCustoms: delayedRawSnapshot,
    });
    assert(usePersonaStore.getState().customs.length === 0, "storage event with delayed snapshot must NOT resurrect deleted persona");

    const staleOutOfOrder = controller.applyAuthoritativeSnapshot({
      scopeKey,
      serverCustoms: [oldV1],
      serverRevisions: { [base.id]: 1 },
      snapshotRef: { id: "snap-out-of-order" },
      canStore: true,
      isConnected: true,
      retryToken: `${scopeKey}:1:2:connected`,
    });
    await Promise.all(staleOutOfOrder.dispatches);
    assert(staleOutOfOrder.customs.length === 0, "out-of-order lower-revision snapshot must NOT resurrect deleted persona");
  } finally {
    setCustomPersonaPersistence(null);
    setActivePersonaCacheScope(null);
  }
}

async function testCrossDatabaseMismatchPreservesTargetDbPendingAndRejectsWrite(): Promise<void> {
  // Regression for P1 #2:
  // Pre-seed DB B with an offline pending draft for `custom.same`. Then attempt to save AND delete
  // using DB A's frozen `expectedScopeKey = scopeA` while active DB is scopeB.
  // DB B's existing pending entry MUST remain untouched (no clobbering, no conflict flag written to B),
  // `usePersonaStore.saveCustom` MUST return `false` so the modal keeps the editor draft open, and
  // `onError` surfaces an explicit conflict!
  const scopeA = resolveCustomPersonaScopeKey("tauri", "db-switch-a")!;
  const scopeB = resolveCustomPersonaScopeKey("tauri", "db-switch-b")!;
  const base = customFrom(PERSONA_PRESETS.find((p) => p.family === "claude")!, "custom.same");
  const draftA: Persona = { ...base, voice: { en: "DB A draft", zh: "库 A 草稿" } };
  const draftB: Persona = { ...base, voice: { en: "DB B offline draft", zh: "库 B 离线草稿" } };
  const storage = createMemoryStorage();
  const errors: CustomPersonaSyncError[] = [];

  const ctrl = new CustomPersonaSyncController({
    storage,
    instanceId: "switch-guard",
    onError: (e) => errors.push(e),
  });

  // 1. Seed DB B with an offline pending save `draftB`.
  ctrl.setActiveContext({ scopeKey: scopeB, canStore: true, isConnected: false, client: {} });
  await Promise.all(
    ctrl.applyAuthoritativeSnapshot({
      scopeKey: scopeB,
      serverCustoms: [],
      serverRevisions: {},
      canStore: true,
      isConnected: false,
      retryToken: `${scopeB}:0:1:disconnected`,
    }).dispatches,
  );
  await ctrl.enqueueSave(scopeB, draftB, { expectedScopeKey: scopeB, baseRevision: 0 });
  assert(
    ctrl.getPendingForScope(scopeB)?.[base.id]?.kind === "save" &&
      (ctrl.getPendingForScope(scopeB)?.[base.id] as { persona: Persona }).persona.voice.en === "DB B offline draft",
    "DB B offline draft persisted",
  );

  // 2. Attempt cross-DB save AND delete with DB A's frozen scopeKey against active DB B.
  await ctrl.enqueueSave(scopeB, draftA, { expectedScopeKey: scopeA, baseRevision: 1 });
  await ctrl.enqueueDelete(scopeB, base.id, { expectedScopeKey: scopeA, baseRevision: 1 });

  // 3. Rebuild controller from Storage and confirm DB B's pending is STILL `draftB` with NO conflict!
  const rebuilt = new CustomPersonaSyncController({ storage, instanceId: "switch-rebuilt" });
  const pendingB = rebuilt.getPendingForScope(scopeB)?.[base.id];
  assert(
    pendingB?.kind === "save" && pendingB.persona.voice.en === "DB B offline draft" && !pendingB.conflict,
    "cross-DB save/delete from DB A must NEVER overwrite DB B's pending draft or mark DB B conflicted",
  );
  assert(Object.keys(rebuilt.getConflictsForScope(scopeB)).length === 0, "DB B has zero bogus conflicts");
  assert(
    errors.filter((e) => e.kind === "conflict" && e.scopeKey === scopeA).length === 2,
    "both cross-DB save and delete emit explicit conflict notifications attributed to scopeA",
  );

  // 4. Verify `usePersonaStore.saveCustom` returns `false` on scope mismatch so the editor preserves the draft!
  try {
    setActivePersonaCacheScope(scopeB);
    usePersonaStore.getState().syncCustomMetadata({
      scopeKey: scopeB,
      hasAuthoritativeSnapshot: true,
      serverRevisions: {},
      conflicts: {},
    });
    usePersonaStore.getState().adopt({ customs: [draftB], seats: {} });
    setCustomPersonaPersistence({
      save: (persona, options) => {
        void ctrl.enqueueSave(scopeB, persona, {
          ...(options?.scopeKey !== undefined && options.scopeKey !== null ? { expectedScopeKey: options.scopeKey } : {}),
          ...(options?.baseRevision !== undefined ? { baseRevision: options.baseRevision } : {}),
        });
      },
      remove: (personaId, options) => {
        void ctrl.enqueueDelete(scopeB, personaId, {
          ...(options?.scopeKey !== undefined && options.scopeKey !== null ? { expectedScopeKey: options.scopeKey } : {}),
          ...(options?.baseRevision !== undefined ? { baseRevision: options.baseRevision } : {}),
        });
      },
    });
    const accepted = usePersonaStore.getState().saveCustom(draftA, { scopeKey: scopeA, baseRevision: 1 });
    assert(accepted === false, "usePersonaStore.saveCustom must return false on scope mismatch so editor keeps draft");
    assert(
      usePersonaStore.getState().customs[0]?.voice.en === "DB B offline draft",
      "DB B UI list stays untouched on cross-DB rejection",
    );
    const stillB = rebuilt.getPendingForScope(scopeB)?.[base.id];
    assert(
      stillB?.kind === "save" && stillB.persona.voice.en === "DB B offline draft",
      "DB B Storage pending stays untouched after store-level cross-DB rejection",
    );
  } finally {
    setCustomPersonaPersistence(null);
    setActivePersonaCacheScope(null);
  }
}

async function testUnknownBaselineOpenedBeforeSnapshotNeverSilentlyOverwritesAfterSnapshotArrives(): Promise<void> {
  // Regression for P1 #3:
  // Editor opens a cached custom persona BEFORE the first authoritative snapshot arrives ->
  // frozen `baseRevision` is explicitly `null` (unknown baseline).
  // THEN the first authoritative snapshot arrives with server v1 (rev=1) BEFORE the user clicks Save.
  // Clicking normal Save (passing `baseRevision: null`, NOT `forceOverwrite: true`) MUST NOT
  // silently capture rev=1 and send PUT(expectedRevision=1)! It must refuse blind overwrite,
  // preserve the draft as conflict, and only overwrite after explicit `forceOverwrite: true`.
  const scopeKey = resolveCustomPersonaScopeKey("companion", "db-unknown-open-001")!;
  const base = customFrom(PERSONA_PRESETS.find((p) => p.family === "gpt")!, "custom.cached-open");
  const cachedDraft: Persona = { ...base, voice: { en: "stale cached edit", zh: "缓存旧草稿" } };
  const serverV1: Persona = { ...base, voice: { en: "authoritative server v1", zh: "服务端权威 v1" } };
  const server = createCasPersonaServer([serverV1]);
  const storage = createMemoryStorage();
  const sentRevisions: (number | undefined)[] = [];
  const errors: CustomPersonaSyncError[] = [];

  const ctrl = new CustomPersonaSyncController({
    storage,
    instanceId: "unknown-open",
    onError: (e) => errors.push(e),
  });
  ctrl.setActiveContext({
    scopeKey,
    canStore: true,
    isConnected: true,
    client: {
      saveCustomPersona: async (p, expectedRevision) => {
        sentRevisions.push(expectedRevision);
        return server.save(p, expectedRevision);
      },
      deleteCustomPersona: async (id, expectedRevision) => server.remove(id, expectedRevision),
    },
  });

  try {
    setActivePersonaCacheScope(scopeKey);
    setCustomPersonaPersistence({
      save: (persona, options) => {
        void ctrl.enqueueSave(scopeKey, persona, {
          ...(options?.scopeKey !== undefined && options.scopeKey !== null ? { expectedScopeKey: options.scopeKey } : {}),
          ...(options?.baseRevision !== undefined ? { baseRevision: options.baseRevision } : {}),
          ...(options?.forceOverwrite === true ? { forceOverwrite: true } : {}),
        });
      },
      remove: (personaId, options) => {
        void ctrl.enqueueDelete(scopeKey, personaId, {
          ...(options?.scopeKey !== undefined && options.scopeKey !== null ? { expectedScopeKey: options.scopeKey } : {}),
          ...(options?.baseRevision !== undefined ? { baseRevision: options.baseRevision } : {}),
        });
      },
    });

    // 1. User opens draft BEFORE first snapshot arrives -> `hasAuthoritativeSnapshot === false`, frozen baseRevision = null!
    assert(usePersonaStore.getState().hasAuthoritativeSnapshot === false, "no snapshot yet when editor opens");
    const frozenBaseAtOpen: number | null = null;

    // 2. First authoritative snapshot arrives BETWEEN opening the editor and clicking Save!
    const snap = ctrl.applyAuthoritativeSnapshot({
      scopeKey,
      serverCustoms: [serverV1],
      serverRevisions: { [base.id]: 1 },
      canStore: true,
      isConnected: true,
      retryToken: `${scopeKey}:1:1:connected`,
    });
    await Promise.all(snap.dispatches);
    usePersonaStore.getState().syncCustomMetadata({
      scopeKey,
      hasAuthoritativeSnapshot: true,
      serverRevisions: snap.serverRevisions,
      conflicts: ctrl.getConflictsForScope(scopeKey),
    });
    usePersonaStore.getState().adopt({ customs: snap.customs, seats: {} });

    // 3. User clicks normal Save with frozen `baseRevision: null`: MUST NOT capture rev=1 or send PUT(1)!
    usePersonaStore.getState().saveCustom(cachedDraft, { scopeKey, baseRevision: frozenBaseAtOpen });
    await ctrl.flush();

    assert(
      sentRevisions.length === 0,
      `normal Save with unknown open-time baseline (null) must NEVER send PUT(1) (sent=[${sentRevisions.join(",")}])`,
    );
    assert(
      server.rows.get(base.id)?.revision === 1 && server.rows.get(base.id)?.persona.voice.en === "authoritative server v1",
      "server v1 stays untouched",
    );
    assert(
      usePersonaStore.getState().customs[0]?.voice.en === "authoritative server v1",
      "UI display continues showing server v1 rather than masking it with conflicted cached draft",
    );
    assert(errors.some((e) => e.kind === "conflict"), "unknown-baseline collision emits explicit conflict");
    assert(ctrl.getConflictsForScope(scopeKey)[base.id]?.localDraft?.voice.en === "stale cached edit", "cached draft preserved in conflicts");

    // 4. Explicit overwrite after reviewing server v1 succeeds at expectedRevision=1 -> rev=2!
    usePersonaStore.getState().saveCustom(cachedDraft, { scopeKey, forceOverwrite: true });
    await ctrl.flush();
    assert(
      sentRevisions.join(",") === "1" && server.rows.get(base.id)?.revision === 2,
      "explicit forceOverwrite rebases onto rev=1 and commits rev=2",
    );
  } finally {
    setCustomPersonaPersistence(null);
    setActivePersonaCacheScope(null);
  }
}

async function testRuntimePatchReplayAndOutOfOrderSnapshotsPreserveMonotonicAckState(): Promise<void> {
  // Regression for P2:
  // `patchRuntime` creates a new outer `CampusSnapshot` object while keeping the EXACT same
  // `customPersonas` array reference. Applying the original snapshot once followed by two
  // consecutive `patchRuntime` calls (only touching `backgroundTasks`) MUST NEVER consume a fresh
  // delete ACK or create ACK, and an out-of-order v1 snapshot arriving AFTER a v2 snapshot MUST
  // NEVER revert v2 back to v1!
  const seat = seedSeats("en")[0]!;
  const makeCampusSnapshot = (customPersonas: CustomPersona[]): CampusSnapshot =>
    ({
      projects: seedProjects("en"),
      seats: [seat],
      runtimes: [
        {
          seatId: seat.seatId,
          status: "ready",
          animationState: "idle",
          activeOperation: null,
          pendingApprovals: [],
          subagents: [],
          backgroundTasks: [],
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      customPersonas,
    }) as unknown as CampusSnapshot;

  const extractAndApply = async (
    ctrl: CustomPersonaSyncController,
    scopeKey: string,
    snap: CampusSnapshot,
    stepIdx: number,
  ): Promise<{ count: number; rev: number | undefined; voice: string | undefined }> => {
    const rawList = snap.customPersonas ?? [];
    const parsedCustoms: Persona[] = [];
    const parsedRevs: Record<string, number> = {};
    for (const raw of rawList) {
      const parsed = parseCustomPersona(raw);
      if (parsed) {
        parsedCustoms.push(parsed);
        if (typeof raw.revision === "number") parsedRevs[parsed.id] = raw.revision;
      }
    }
    const res = ctrl.applyAuthoritativeSnapshot({
      scopeKey,
      serverCustoms: parsedCustoms,
      serverRevisions: parsedRevs,
      snapshotRef: rawList,
      canStore: true,
      isConnected: true,
      retryToken: `${scopeKey}:1:${stepIdx}:connected`,
    });
    await Promise.all(res.dispatches);
    const first = res.customs[0];
    return {
      count: res.customs.length,
      rev: first ? res.serverRevisions[first.id] : undefined,
      voice: first?.voice.en,
    };
  };

  // Case 1: Delete ACK -> original snapshot -> patchRuntime #1 -> patchRuntime #2 -> late v1 array!
  const scopeDel = resolveCustomPersonaScopeKey("tauri", "db-patch-del-001")!;
  const delTarget = customFrom(PERSONA_PRESETS.find((p) => p.family === "gemini")!, "custom.patch-del");
  const serverDel = createCasPersonaServer([delTarget]);
  const ctrlDel = new CustomPersonaSyncController({ storage: createMemoryStorage(), instanceId: "patch-del" });
  ctrlDel.setActiveContext({
    scopeKey: scopeDel,
    canStore: true,
    isConnected: true,
    client: {
      saveCustomPersona: async (p, rev) => serverDel.save(p, rev),
      deleteCustomPersona: async (id, rev) => serverDel.remove(id, rev),
    },
  });
  const delOrigSnap = makeCampusSnapshot([{ ...delTarget, schemaVersion: 1, builtIn: false, revision: 1 }]);
  await extractAndApply(ctrlDel, scopeDel, delOrigSnap, 0);
  await ctrlDel.enqueueDelete(scopeDel, delTarget.id, { expectedScopeKey: scopeDel, baseRevision: 1 });
  await ctrlDel.flush();

  const delPatch1 = patchRuntime(delOrigSnap, seat.seatId, (rt) => ({
    ...rt,
    backgroundTasks: [{ taskId: "bg-1", title: "Task 1", status: "running", startedAt: "2026-01-01T00:00:01Z" }] as unknown as typeof rt.backgroundTasks,
  }));
  const delPatch2 = patchRuntime(delPatch1, seat.seatId, (rt) => ({
    ...rt,
    backgroundTasks: [{ taskId: "bg-2", title: "Task 2", status: "running", startedAt: "2026-01-01T00:00:02Z" }] as unknown as typeof rt.backgroundTasks,
  }));
  assert(delOrigSnap.customPersonas === delPatch1.customPersonas && delPatch1.customPersonas === delPatch2.customPersonas, "patchRuntime keeps same customPersonas array ref");

  const d1 = await extractAndApply(ctrlDel, scopeDel, delOrigSnap, 1);
  const d2 = await extractAndApply(ctrlDel, scopeDel, delPatch1, 2);
  const d3 = await extractAndApply(ctrlDel, scopeDel, delPatch2, 3);
  const dLateNewArr = await extractAndApply(
    ctrlDel,
    scopeDel,
    makeCampusSnapshot([{ ...delTarget, schemaVersion: 1, builtIn: false, revision: 1 }]),
    4,
  );
  for (const [label, res] of [["orig", d1], ["patch1", d2], ["patch2", d3], ["lateNewArr", dLateNewArr]] as const) {
    assert(
      res.count === 0 && res.rev === undefined,
      `delete ACK must stay [0, undefined] on ${label} (got [${res.count}, ${String(res.rev)}])`,
    );
  }

  // Case 2: Create ACK -> original empty snapshot -> patchRuntime #1 -> patchRuntime #2 -> genuine cross-device delete!
  const scopeNew = resolveCustomPersonaScopeKey("tauri", "db-patch-new-002")!;
  const newTarget = customFrom(PERSONA_PRESETS.find((p) => p.family === "claude")!, "custom.patch-new");
  const serverNew = createCasPersonaServer([]);
  const ctrlNew = new CustomPersonaSyncController({ storage: createMemoryStorage(), instanceId: "patch-new" });
  ctrlNew.setActiveContext({
    scopeKey: scopeNew,
    canStore: true,
    isConnected: true,
    client: {
      saveCustomPersona: async (p, rev) => serverNew.save(p, rev),
      deleteCustomPersona: async (id, rev) => serverNew.remove(id, rev),
    },
  });
  const emptyOrigSnap = makeCampusSnapshot([]);
  await extractAndApply(ctrlNew, scopeNew, emptyOrigSnap, 0);
  await ctrlNew.enqueueSave(scopeNew, newTarget, { expectedScopeKey: scopeNew, baseRevision: 0 });
  await ctrlNew.flush();

  const newPatch1 = patchRuntime(emptyOrigSnap, seat.seatId, (rt) => ({
    ...rt,
    backgroundTasks: [{ taskId: "bg-1", title: "Task 1", status: "running", startedAt: "2026-01-01T00:00:01Z" }] as unknown as typeof rt.backgroundTasks,
  }));
  const newPatch2 = patchRuntime(newPatch1, seat.seatId, (rt) => ({
    ...rt,
    backgroundTasks: [{ taskId: "bg-2", title: "Task 2", status: "running", startedAt: "2026-01-01T00:00:02Z" }] as unknown as typeof rt.backgroundTasks,
  }));
  const n1 = await extractAndApply(ctrlNew, scopeNew, emptyOrigSnap, 1);
  const n2 = await extractAndApply(ctrlNew, scopeNew, newPatch1, 2);
  const n3 = await extractAndApply(ctrlNew, scopeNew, newPatch2, 3);
  for (const [label, res] of [["orig", n1], ["patch1", n2], ["patch2", n3]] as const) {
    assert(
      res.count === 1 && res.rev === 1,
      `create ACK must stay [1, 1] on ${label} (got [${res.count}, ${String(res.rev)}])`,
    );
  }
  // A genuine fresh empty customPersonas array (e.g. another device deleted it) still takes effect!
  const nCrossDeviceDel = await extractAndApply(ctrlNew, scopeNew, makeCampusSnapshot([]), 4);
  assert(
    nCrossDeviceDel.count === 0 && nCrossDeviceDel.rev === undefined,
    "genuine fresh empty customPersonas array from cross-device delete clears the persona",
  );

  // Case 3: Update ACK v2 -> snapshot containing v2 -> late out-of-order snapshot containing v1!
  const scopeUpd = resolveCustomPersonaScopeKey("tauri", "db-patch-upd-003")!;
  const updV1 = customFrom(PERSONA_PRESETS.find((p) => p.family === "gpt")!, "custom.patch-upd");
  const updV2: Persona = { ...updV1, voice: { en: "updated v2 voice", zh: "更新 v2 语气" } };
  const serverUpd = createCasPersonaServer([updV1]);
  const ctrlUpd = new CustomPersonaSyncController({ storage: createMemoryStorage(), instanceId: "patch-upd" });
  ctrlUpd.setActiveContext({
    scopeKey: scopeUpd,
    canStore: true,
    isConnected: true,
    client: {
      saveCustomPersona: async (p, rev) => serverUpd.save(p, rev),
      deleteCustomPersona: async (id, rev) => serverUpd.remove(id, rev),
    },
  });
  await extractAndApply(
    ctrlUpd,
    scopeUpd,
    makeCampusSnapshot([{ ...updV1, schemaVersion: 1, builtIn: false, revision: 1 }]),
    0,
  );
  await ctrlUpd.enqueueSave(scopeUpd, updV2, { expectedScopeKey: scopeUpd, baseRevision: 1 });
  await ctrlUpd.flush();

  const uSnapV2 = await extractAndApply(
    ctrlUpd,
    scopeUpd,
    makeCampusSnapshot([{ ...updV2, schemaVersion: 1, builtIn: false, revision: 2 }]),
    1,
  );
  assert(
    uSnapV2.count === 1 && uSnapV2.rev === 2 && uSnapV2.voice === "updated v2 voice",
    "fresh v2 snapshot settles cleanly at rev=2",
  );
  // Late out-of-order v1 snapshot arriving AFTER v2 snapshot MUST NOT revert body or revision!
  const uLateV1 = await extractAndApply(
    ctrlUpd,
    scopeUpd,
    makeCampusSnapshot([{ ...updV1, schemaVersion: 1, builtIn: false, revision: 1 }]),
    2,
  );
  assert(
    uLateV1.count === 1 && uLateV1.rev === 2 && uLateV1.voice === "updated v2 voice",
    `late v1 snapshot after v2 must NOT revert body or revision (got [${uLateV1.count}, ${String(uLateV1.rev)}, ${String(uLateV1.voice)}])`,
  );
}

async function testRefresherInFlightEmptySnapshotBeforeCreateAckNeverSuppressesLaterVersions(): Promise<void> {
  // Regression for P2:
  // Uses the real `createSnapshotRefresher` + `CustomPersonaSyncController` on the same scope &
  // daemonEpoch:
  //   1. Seed empty list []
  //   2. Start refresh R1 (returns empty [], held in flight BEFORE create!)
  //   3. Create & ACK v1 -> controller confirms rev=1
  //   4. Trigger queued refresh R2 (will return [v1])
  //   5. Release in-flight pre-create empty response R1 -> MUST NOT treat R1 as permanent delete!
  //   6. Queued R2 resolves with [v1] -> visible at rev=1
  //   7. Refresh R3 returns [v2] -> visible at rev=2
  //   8. Genuine post-ACK cross-device delete refresh R4 returns [] -> immediately hides [0]!
  // Also verifies: even WITHOUT fetch-seq tagging (manual snapshot omission), a single missing
  // snapshot never writes a permanent tombstone that would hide subsequent [v1] / [v2]!
  const scopeKey = resolveCustomPersonaScopeKey("tauri", "db-refresher-race-001")!;
  const target = customFrom(PERSONA_PRESETS.find((p) => p.family === "gemini")!, "custom.refresher-race");
  const targetV2: Persona = { ...target, voice: { en: "refresher v2", zh: "刷新 v2" } };
  const server = createCasPersonaServer([]);
  const ctrl = new CustomPersonaSyncController({ storage: createMemoryStorage(), instanceId: "refresher-race" });
  ctrl.setActiveContext({
    scopeKey,
    canStore: true,
    isConnected: true,
    client: {
      saveCustomPersona: async (p, rev) => server.save(p, rev),
      deleteCustomPersona: async (id, rev) => server.remove(id, rev),
    },
  });

  const makeSnap = (customPersonas: CustomPersona[]): CampusSnapshot =>
    ({ daemonEpoch: 7, projects: [], seats: [], runtimes: [], customPersonas }) as unknown as CampusSnapshot;

  const r1Gate = createDeferred<CampusSnapshot>();
  const r2Gate = createDeferred<CampusSnapshot>();
  const r3Gate = createDeferred<CampusSnapshot>();
  const r4Gate = createDeferred<CampusSnapshot>();
  let fetchIndex = 0;

  const trace: Array<[number, number]> = [];
  let publishStep = 0;
  const refresher = createSnapshotRefresher<CampusSnapshot>({
    fetch: () => {
      fetchIndex += 1;
      if (fetchIndex === 1) return Promise.resolve(makeSnap([]));
      if (fetchIndex === 2) return r1Gate.promise;
      if (fetchIndex === 3) return r2Gate.promise;
      if (fetchIndex === 4) return r3Gate.promise;
      return r4Gate.promise;
    },
    publish: (snap) => {
      publishStep += 1;
      const rawList = snap.customPersonas ?? [];
      const rawRev = rawList[0]?.revision ?? 0;
      const parsedCustoms: Persona[] = [];
      const parsedRevs: Record<string, number> = {};
      for (const raw of rawList) {
        const parsed = parseCustomPersona(raw);
        if (parsed) {
          parsedCustoms.push(parsed);
          if (typeof raw.revision === "number") parsedRevs[parsed.id] = raw.revision;
        }
      }
      const res = ctrl.applyAuthoritativeSnapshot({
        scopeKey,
        serverCustoms: parsedCustoms,
        serverRevisions: parsedRevs,
        snapshotRef: rawList,
        canStore: true,
        isConnected: true,
        retryToken: `${scopeKey}:1:${publishStep}:connected`,
      });
      const shownRev = res.customs[0] ? (res.serverRevisions[res.customs[0].id] ?? 0) : 0;
      trace.push([rawRev, shownRev]);
    },
  });

  // 1. Initial empty snapshot -> [0, 0]
  await refresher.fetchNow();
  assert(JSON.stringify(trace) === "[[0,0]]", `initial empty trace: ${JSON.stringify(trace)}`);

  // 2. Start refresh R1 BEFORE create and hold it in flight.
  refresher.refresh();
  assert(fetchIndex === 2, "R1 fetch started before create");

  // 3. Create & ACK v1 while R1 is still in flight.
  await ctrl.enqueueSave(scopeKey, target, { expectedScopeKey: scopeKey, baseRevision: 0 });
  await ctrl.flush();
  assert(server.rows.get(target.id)?.revision === 1, "server committed v1");

  // 4. Queue R2 behind in-flight R1.
  refresher.refresh();

  // 5. Release stale pre-create empty R1, then queued R2 ([v1]).
  r1Gate.resolve(makeSnap([]));
  r2Gate.resolve(makeSnap([{ ...target, schemaVersion: 1, builtIn: false, revision: 1 }]));
  // Wait for R1 publish + queued R2 fetch & publish to settle.
  await new Promise((resolve) => setTimeout(resolve, 25));

  // 6. Trigger R3 ([v2]).
  refresher.refresh();
  r3Gate.resolve(makeSnap([{ ...targetV2, schemaVersion: 1, builtIn: false, revision: 2 }]));
  await new Promise((resolve) => setTimeout(resolve, 25));

  assert(
    JSON.stringify(trace) === "[[0,0],[0,1],[1,1],[2,2]]",
    `pre-create in-flight empty R1 must preserve v1 and never suppress [v1]/[v2] (got ${JSON.stringify(trace)})`,
  );

  // 7. Genuine post-ACK cross-device delete refresh R4 ([]) hides immediately -> [0, 0]!
  refresher.refresh();
  r4Gate.resolve(makeSnap([]));
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert(
    JSON.stringify(trace) === "[[0,0],[0,1],[1,1],[2,2],[0,0]]",
    `post-ACK genuine empty snapshot from cross-device delete hides immediately (got ${JSON.stringify(trace)})`,
  );

  // 8. Also confirm untagged (no fetchSeq) omission does NOT create a permanent tombstone blocking later [v1]/[v2].
  const ctrlUntagged = new CustomPersonaSyncController({ storage: createMemoryStorage(), instanceId: "untagged" });
  ctrlUntagged.setActiveContext({
    scopeKey,
    canStore: true,
    isConnected: true,
    client: {
      saveCustomPersona: async (p, rev) => ({ ...p, revision: (rev ?? 0) + 1 }),
      deleteCustomPersona: async () => true,
    },
  });
  ctrlUntagged.applyAuthoritativeSnapshot({
    scopeKey,
    serverCustoms: [],
    serverRevisions: {},
    canStore: true,
    isConnected: true,
    retryToken: `${scopeKey}:1:1:connected`,
  });
  await ctrlUntagged.enqueueSave(scopeKey, target, { expectedScopeKey: scopeKey, baseRevision: 0 });
  await ctrlUntagged.flush();
  const omitOnce = ctrlUntagged.applyAuthoritativeSnapshot({
    scopeKey,
    serverCustoms: [],
    serverRevisions: {},
    canStore: true,
    isConnected: true,
    retryToken: `${scopeKey}:1:2:connected`,
  });
  assert(omitOnce.customs.length === 0, "untagged fresh empty snapshot hides");
  const recoverV1 = ctrlUntagged.applyAuthoritativeSnapshot({
    scopeKey,
    serverCustoms: [target],
    serverRevisions: { [target.id]: 1 },
    canStore: true,
    isConnected: true,
    retryToken: `${scopeKey}:1:3:connected`,
  });
  assert(
    recoverV1.customs.length === 1 && recoverV1.serverRevisions[target.id] === 1,
    "untagged omission NEVER writes a permanent tombstone suppressing later valid [v1]",
  );
  refresher.dispose();
}

export async function runPersonaTests(): Promise<{ passed: number }> {
  const syncGroups = [testPersonaSync, testPresets, testUntrustedInput, testResolutionAndStrength, testVoiceTracker, testMergeHints, testAgentActions, testAgentPresence];
  for (const group of syncGroups) group();
  const asyncGroups = [
    testCustomPersonaLegacyMigrationOnce,
    testCrossDeviceDeleteNeverResurrectsOnRestart,
    testOfflineSaveFailurePreservesDraftAcrossSnapshots,
    testSameIdAsyncWriteGenerationProtection,
    testSameClientDifferentDatabasesNeverReplayPending,
    testMultiTabConcurrentPendingWritesAndStaleCrossTabReceipt,
    testQuotaExceededKeepsInMemoryAndSyncsWithoutReplayingStaleEntry,
    testLegacyClaimQuotaFailurePausesImportAndNeverCopiesToSecondDb,
    testSameIdCrossTabOutOfOrderCommitNeverResurrectsDeletedPersona,
    testIndependentContextsWithoutWebLocksSerializeSameIdMutations,
    testLegacyImportClaimsFirstDatabaseOnlyAndDoesNotCopyToSecondEmptyDb,
    testCrossControllerReloadNeverOverwritesConfirmedVersionOrUnreliableBaseline,
    testLegacyMigrationWaitsUntilItemsDurablyQueuedOrConfirmed,
    testNoWebLocksExpiredLeaseOrFailedLockCannotResurrectDeletedPersona,
    testFrozenEditBaselineDetectsConcurrentUpdateAndPreSnapshotDeferral,
    testMigrationPendingFailedFlagQuotaErrorPreservesDurableEntry,
    testDelayedSnapshotAfterAckKeepsConfirmedContentAndRevisionInLockstep,
    testCrossDatabaseMismatchPreservesTargetDbPendingAndRejectsWrite,
    testUnknownBaselineOpenedBeforeSnapshotNeverSilentlyOverwritesAfterSnapshotArrives,
    testRuntimePatchReplayAndOutOfOrderSnapshotsPreserveMonotonicAckState,
    testRefresherInFlightEmptySnapshotBeforeCreateAckNeverSuppressesLaterVersions,
  ];
  for (const group of asyncGroups) await group();
  return { passed: syncGroups.length + asyncGroups.length };
}
