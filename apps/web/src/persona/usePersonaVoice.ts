/**
 * What each character says, as activity hints for the campus overlay. Agents speak for themselves
 * through `acr_world`; the persona's sample lines only stand in for them in the demo, which has no agents.
 */
import type { CampusSnapshot, SeatId, SeatInstance, SeatRuntimeSnapshot } from "@acr/shared-types";
import { useEffect, useMemo, useRef, useState } from "react";

import type { SeatActivityHint } from "../campus/types";
import type { Locale } from "../i18n";
import { useI18n } from "../i18n";
import type { SeatSpeech } from "../stores/agentPresenceStore";
import { useAgentPresence } from "../stores/agentPresenceStore";
import { useGuildStore } from "../stores";
import { seatVisualFamily } from "../ui/lib/assets";
import { assignmentFor, effectiveStrength, lineFor, resolvePersona } from "./personaModel";
import type { PersonaData } from "./personaModel";
import { usePersonaStore } from "./personaStore";
import type { SpokenLine, VoiceInput, VoiceState } from "./voiceTracker";
import { VoiceTracker } from "./voiceTracker";

type Hints = Readonly<Record<SeatId, SeatActivityHint>>;

export function voiceStateOf(seat: SeatInstance, runtime: SeatRuntimeSnapshot | undefined): VoiceState {
  if (runtime?.transport === "faulted") return "fault";
  if (!runtime) return "sleeping";
  switch (runtime.derivedAnimation) {
    case "running_turn":
      return "running";
    case "awaiting_approval":
      return "approval";
    case "ready_hot":
      return seat.userAsleep ? "sleeping" : "ready";
    case "idle_sleeping":
      return "sleeping";
  }
}

/** An agent's own words replace its activity text until they expire. Silent seats show none. */
export function mergeAgentSpeech(hints: Hints, speech: Readonly<Record<SeatId, SeatSpeech>>, snapshot: CampusSnapshot | null, data: PersonaData): Hints {
  if (!snapshot) return hints;
  let merged: Record<SeatId, SeatActivityHint> | null = null;
  for (const seat of snapshot.seats) {
    const line = Object.hasOwn(speech, seat.seatId) ? speech[seat.seatId] : undefined;
    if (!line || seat.autonomyMode === "silent") continue;
    const persona = resolvePersona(data, seat.seatId, seatVisualFamily(seat));
    merged ??= { ...hints };
    merged[seat.seatId] = { text: line.text, speech: { accent: persona?.accent ?? null } };
  }
  return merged ?? hints;
}

/** Sample lines never hide real activity: they only fill an otherwise empty bubble. */
export function mergeVoiceHints(
  hints: Hints,
  spoken: ReadonlyMap<SeatId, SpokenLine>,
  snapshot: CampusSnapshot | null,
  data: PersonaData,
  locale: Locale,
  preferredUserName?: string,
): Hints {
  if (!snapshot || spoken.size === 0) return hints;
  let merged: Record<SeatId, SeatActivityHint> | null = null;
  for (const seat of snapshot.seats) {
    const line = spoken.get(seat.seatId);
    if (!line || Object.hasOwn(hints, seat.seatId)) continue;
    const runtime = snapshot.runtimes.find((r) => r.seatId === seat.seatId);
    if (runtime?.derivedAnimation === "running_turn" && runtime.activeOperation?.summary) continue;
    const persona = resolvePersona(data, seat.seatId, seatVisualFamily(seat));
    const strength = effectiveStrength(assignmentFor(data, seat.seatId).strength, seat.autonomyMode);
    const text = persona ? lineFor(persona, strength, line.kind, locale, preferredUserName) : null;
    if (!persona || !text) continue;
    merged ??= { ...hints };
    merged[seat.seatId] = { text, speech: { accent: persona.accent } };
  }
  return merged ?? hints;
}

const NO_LINES: ReadonlyMap<SeatId, SpokenLine> = new Map();

export function usePersonaVoice(snapshot: CampusSnapshot | null, hints: Hints, demo: boolean): Hints {
  const { locale } = useI18n();
  const customs = usePersonaStore((state) => state.customs);
  const seats = usePersonaStore((state) => state.seats);
  const preferredUserName = useGuildStore((state) => state.settings?.preferredUserName ?? "");
  const speech = useAgentPresence((state) => state.speech);
  const deferredSpeech = useAgentPresence((state) => state.deferredSpeech);
  const tracker = useRef<VoiceTracker | null>(null);
  const [spoken, setSpoken] = useState<ReadonlyMap<SeatId, SpokenLine>>(NO_LINES);

  // Clear each agent line when its reading time is up, and flush deferred post-move lines by their deadline.
  useEffect(() => {
    const ends = [
      ...Object.values(speech).map((line) => line.until),
      ...Object.values(deferredSpeech).map((line) => line.deadline),
    ];
    if (ends.length === 0) return undefined;
    const timer = setTimeout(() => useAgentPresence.getState().dropExpired(Date.now()), Math.max(0, Math.min(...ends) - Date.now()) + 20);
    return () => clearTimeout(timer);
  }, [speech, deferredSpeech]);

  useEffect(() => {
    if (!demo) {
      tracker.current = null;
      setSpoken(NO_LINES);
      return undefined;
    }
    const voice = (tracker.current ??= new VoiceTracker());
    const runtimes = new Map(snapshot?.runtimes.map((r) => [r.seatId, r]));
    const inputs: VoiceInput[] = (snapshot?.seats ?? [])
      .filter((seat) => seat.lifecycleState !== "retired")
      .map((seat) => ({ seatId: seat.seatId, state: voiceStateOf(seat, runtimes.get(seat.seatId)) }));
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tick = (): void => {
      const next = voice.update(inputs, Date.now());
      setSpoken((prev) => (sameLines(prev, next) ? prev : next));
      const wake = voice.nextWakeAt();
      if (wake !== null) timer = setTimeout(tick, Math.max(50, wake - Date.now()));
    };
    tick();
    return () => {
      if (timer !== null) clearTimeout(timer);
    };
  }, [snapshot, demo]);

  return useMemo(() => {
    const data = { customs, seats };
    return mergeAgentSpeech(mergeVoiceHints(hints, spoken, snapshot, data, locale, preferredUserName), speech, snapshot, data);
  }, [hints, spoken, speech, snapshot, customs, seats, locale, preferredUserName]);
}

function sameLines(a: ReadonlyMap<SeatId, SpokenLine>, b: ReadonlyMap<SeatId, SpokenLine>): boolean {
  if (a.size !== b.size) return false;
  for (const [id, line] of a) {
    const other = b.get(id);
    if (!other || other.kind !== line.kind || other.expiresAt !== line.expiresAt) return false;
  }
  return true;
}
