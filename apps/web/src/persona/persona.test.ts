/** Persona rules: preset completeness, untrusted input, resolution, strength caps and bubble timing. */
import type { CampusSnapshot, SeatInstance, SeatPersona, TownObject } from "@acr/shared-types";

import { SPEECH_MAX_MS, SPEECH_MIN_MS, emoteForEmotion, emoteFromName, resolveErrandTarget, speechDurationMs } from "../campus/agentActions";
import { seedProjects, seedSeats } from "../services/demo/seedCampus";
import { dispatchDaemonEvent, fencedEventEpoch } from "../services/daemonEvents";
import type { DaemonClientEvent } from "../services/types";
import { cloneHealthProblems, cloneSeatPersonas, cloneValidDaemonEvent, cloneValidSeatPersona } from "../services/wireGuards";
import { useAgentPresence } from "../stores/agentPresenceStore";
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
} from "./personaModel";
import { DEFAULT_PERSONA_ID, PERSONA_PRESETS, RETIRED_PRESET_IDS } from "./presets";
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
  const data = parsePersonaData(JSON.stringify({ customs: [...many, { id: "bad" }], seats: { s1: { personaId: 4, strength: "loud" }, s2: null, s3: { personaId: "claude.daisy-archivist", strength: "subtle" } } }));
  assert(data.customs.length === PERSONA_LIMITS.customs, "the custom collection is capped");
  assert(data.seats.s1?.personaId === null && data.seats.s1.strength === "normal" && data.seats.s2 === undefined, "bad seat entries fall back");
  assert(data.seats.s3?.personaId === null && data.seats.s3.strength === "subtle", "retired preset ids in local storage fall back to family default while keeping strength");
}

function testResolutionAndStrength(): void {
  assert(resolvePersona(EMPTY_PERSONA_DATA, "s", "claude-opus")?.id === DEFAULT_PERSONA_ID.claude, "family default");
  assert(resolvePersona(EMPTY_PERSONA_DATA, "s", "mystery-model") === null, "unknown families have no persona");
  const custom = customFrom(PERSONA_PRESETS.find((p) => p.family === "gpt")!, "custom.mine-0001");
  const data = { customs: [custom], seats: { a: { personaId: custom.id, strength: "full" as const } } };
  assert(resolvePersona(data, "a", "gpt-x")?.id === custom.id, "assigned custom persona");
  assert(resolvePersona(data, "a", "claude-x")?.id === DEFAULT_PERSONA_ID.claude, "a persona never crosses to another character");
  assert(resolvePersona({ ...data, customs: [] }, "a", "gpt-x")?.id === DEFAULT_PERSONA_ID.gpt, "a deleted persona falls back");
  for (const strength of PERSONA_STRENGTHS) {
    assert(effectiveStrength(strength, "living") === strength, "living keeps the chosen strength");
    for (const mode of ["work_focused", "silent"] as const) {
      assert(effectiveStrength(strength, mode) === (strength === "off" ? "off" : "subtle"), `${mode} caps ${strength}`);
    }
  }
  const p = PERSONA_PRESETS[0]!;
  assert(PERSONA_LINE_KINDS.every((k) => lineFor(p, "off", k, "en") === null), "off never speaks");
  assert(lineFor(p, "subtle", "greet", "en") === null && lineFor(p, "subtle", "approval", "zh-CN") === p.lines.approval.zh, "subtle is limited");
  assert(lineFor(p, "normal", "idle", "en") === null && lineFor(p, "full", "idle", "en") === p.lines.idle.en, "idle remarks need full");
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
  assert(merged.s?.text === PERSONA_PRESETS.find((p) => p.id === DEFAULT_PERSONA_ID.claude)!.lines.done.zh, "the persona line fills an empty bubble");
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
    return found === null ? "none" : found.kind === "home" ? "home" : found.objectIds.join(",");
  };
  assert(go("desk") === "home" && go(" ") === "home" && go("My Desk") === "home" && go(me.seatId) === "home" && go(me.seatObjectId!) === "home", "home words and herself");
  assert(go("guild_whiteboard") === "board-mine" && go("the Whiteboard") === "board-mine", "her own project's board first");
  assert(go("board-other") === "board-other", "an exact id wins");
  assert(go("coffee bar") === "bar" && go("prop_coffee_bar") === "bar", "loose names");
  assert(go(peer.seatId) === peer.seatObjectId, "another seat");
  assert(go("the moon") === "none", "unknown places");
  assert(go("object:bar") === "bar" && go(`object:${me.seatObjectId}`) === "home" && go("object:nowhere") === "none", "the daemon's object form");
  assert(go(`seat:${peer.seatId}`) === peer.seatObjectId && go(`seat:${me.seatId}`) === "home" && go("seat:nobody") === "none", "the daemon's seat form");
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
}

function testPersonaSync(): void {
  for (const preset of PERSONA_PRESETS) {
    const worn = toSeatPersona(preset, "normal");
    assert(cloneValidSeatPersona(worn) !== null, `${preset.id} fits the daemon's limits`);
    assert(worn.examples.en.length === 7 && worn.examples.en[3] === preset.lines.done.en, "sample lines keep their order");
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
  // A seat wearing a retired built-in preset auto-migrates to the new family default, keeping its strength.
  const retiredWorn: SeatPersona = { ...toSeatPersona(PERSONA_PRESETS.find((p) => p.id === DEFAULT_PERSONA_ID.claude)!, "subtle"), personaId: "claude.daisy-archivist" };
  assert(RETIRED_PRESET_IDS.has(retiredWorn.personaId), "retired set includes replaced presets");
  const retiredSnap = stored(retiredWorn, 3);
  const migratedLocal = adoptWorn(EMPTY_PERSONA_DATA, retiredSnap, none);
  assert(migratedLocal.seats[claude.seatId]?.personaId === null && migratedLocal.seats[claude.seatId]?.strength === "subtle", "retired preset adopts as default with strength kept");
  assert(migratedLocal.customs.length === 0, "retired built-in presets never pollute custom personas");
  assert(adoptWorn(migratedLocal, retiredSnap, none) === migratedLocal, "adopting a retired preset twice is idempotent");
  const migratedUploads = planPersonaUploads(migratedLocal, retiredSnap, none);
  assert(
    migratedUploads.length === 1 &&
      migratedUploads[0]?.expectedRevision === 3 &&
      migratedUploads[0].persona.personaId === DEFAULT_PERSONA_ID.claude &&
      migratedUploads[0].persona.strength === "subtle",
    "retired built-in preset auto-migrates to the new family default",
  );
  const phone = { ...base, seatPersonas: undefined, seats: [{ ...claude, persona: { personaId: DEFAULT_PERSONA_ID.claude, strength: "subtle" } }] } as unknown as CampusSnapshot;
  assert(adoptWorn(EMPTY_PERSONA_DATA, phone, none).seats[claude.seatId]?.strength === "subtle", "a Companion shows what is worn");
}

function testPersonaWire(): void {
  const good = toSeatPersona(PERSONA_PRESETS[0]!, "normal");
  const bad: unknown[] = [
    null,
    { ...good, extra: 1 },
    { ...good, personaId: "a b" },
    { ...good, strength: "loud" },
    { ...good, name: { en: "", zh: "" } },
    { ...good, name: { en: "x".repeat(41), zh: "" } },
    { ...good, voice: { en: "x".repeat(1201), zh: "" } },
    { ...good, selfName: { en: "a\nb", zh: "" } },
    { ...good, userTitle: { en: "a\u202eb", zh: "" } },
    { ...good, examples: { en: Array.from({ length: 8 }, () => "x"), zh: [] } },
    { ...good, examples: { en: ["x".repeat(121)], zh: [] } },
  ];
  for (const value of bad) assert(cloneValidSeatPersona(value) === null, `refuses ${JSON.stringify(value)?.slice(0, 60)}`);
  assert(cloneValidSeatPersona({ ...good, voice: { en: "two\nlines", zh: "" } }) !== null, "the voice may have several lines");
  const records = cloneSeatPersonas({ a: { persona: good, revision: 2 }, b: { persona: { ...good, strength: 3 }, revision: 1 }, c: { persona: null, revision: 5 } });
  assert(Object.keys(records).join() === "a,c", "a damaged record is left out");
  assert(cloneHealthProblems(["room_tools_missing", "room_tools_missing", "other", 4]).join() === "room_tools_missing", "unknown problems are left out");

  const epoch = { daemonEpoch: 7 };
  const room: unknown[] = [
    { kind: "seat_speech_bubble", ...epoch, seatId: "s", text: "hi", emotion: null },
    { kind: "seat_emote", ...epoch, seatId: "s", emote: "wave" },
    { kind: "seat_move_requested", ...epoch, seatId: "s", target: "object:board" },
    { kind: "agent_message_sent", ...epoch, fromSeatId: "s", toSeatId: "t", mode: "ask", preview: "look" },
  ];
  const seen: DaemonClientEvent[] = [];
  const emitter = { emit: (event: DaemonClientEvent) => seen.push(event) } as unknown as Parameters<typeof dispatchDaemonEvent>[1];
  const sinks = { refreshSnapshot: () => undefined, refreshWhiteboard: () => undefined, refreshLedgers: () => undefined };
  for (const raw of room) {
    const event = cloneValidDaemonEvent(raw);
    assert(event !== null && fencedEventEpoch(event) === 7, "room events carry their daemon epoch");
    dispatchDaemonEvent(event, emitter, sinks);
  }
  assert(seen.map((event) => event.kind).join() === "agent_speech,agent_emote,agent_move,agent_message", "each becomes its own client event");
  for (const raw of [
    { ...(room[0] as object), daemonEpoch: undefined },
    { ...(room[0] as object), text: "x".repeat(241) },
    { ...(room[0] as object), text: "a\u0007" },
    { ...(room[1] as object), emote: "" },
    { ...(room[2] as object), target: "the moon" },
    { ...(room[3] as object), mode: "order" },
  ]) assert(cloneValidDaemonEvent(raw) === null, "a malformed room event is dropped");
}

export function runPersonaTests(): { passed: number } {
  const groups = [testPersonaSync, testPersonaWire, testPresets, testUntrustedInput, testResolutionAndStrength, testVoiceTracker, testMergeHints, testAgentActions, testAgentPresence];
  for (const group of groups) group();
  return { passed: groups.length };
}
