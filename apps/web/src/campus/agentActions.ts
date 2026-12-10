/** What an agent can do on the campus through the `acr_world` tools: speak, emote and walk somewhere. */
import type { SeatId, SeatInstance, TownObject } from "@acr/shared-types";

import type { ErrandTarget } from "./idleLife";
import { RIG_EMOTES, type RigEmote } from "./RigChoreography";

/** One queued campus action for a seat. */
export type SeatCampusAction =
  | { kind: "emote"; seatId: SeatId; emote: string }
  | { kind: "move"; seatId: SeatId; target: string }
  | { kind: "talk"; seatId: SeatId; emotion: string | null; seconds: number };

/** Emote names agents may send, including friendly aliases. Unknown names play a nod. */
const EMOTE_ALIASES: Readonly<Record<string, RigEmote>> = { hello: "wave", bye: "wave", celebrate: "cheer", sip: "coffee", thinking: "think", sparkles: "sparkle" };

export function emoteFromName(name: string): RigEmote {
  const key = name.trim().toLowerCase();
  return RIG_EMOTES.find((emote) => emote === key) ?? (Object.hasOwn(EMOTE_ALIASES, key) ? EMOTE_ALIASES[key]! : "nod");
}

/** The face or gesture that goes with a spoken line's emotion. */
export function emoteForEmotion(emotion: string | null): RigEmote | null {
  switch (emotion) {
    case "happy":
      return "happy";
    case "focused":
      return "focused";
    case "thinking":
      return "think";
    case "celebrate":
      return "cheer";
    default:
      return null;
  }
}

export const SPEECH_MIN_MS = 3500;
export const SPEECH_MAX_MS = 11_000;

/** Reading time for a spoken line (CJK characters carry more than Latin letters). */
export function speechDurationMs(text: string): number {
  let ms = 1800;
  for (const char of text) ms += (char.codePointAt(0) ?? 0) >= 0x2e80 ? 170 : 60;
  return Math.min(SPEECH_MAX_MS, Math.max(SPEECH_MIN_MS, ms));
}

const HOME_WORDS: ReadonlySet<string> = new Set(["home", "desk", "my desk", "station", "my station", "seat"]);

function normalize(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[_-]+/g, " ")
    .replace(/^(the|my|a) /, "")
    .replace(/\s+/g, " ");
}

function errandTo(objectId: string | null | undefined, own: SeatInstance | undefined): ErrandTarget | null {
  if (!objectId) return null;
  return objectId === own?.seatObjectId ? { kind: "home" } : { kind: "objects", objectIds: [objectId] };
}

/**
 * Where `target` points: home words, an object id, another seat (walk up to her station), a station
 * kind, or a loose name such as "whiteboard" or "coffee bar". `null` when nothing matches.
 */
export function resolveErrandTarget(
  target: string,
  seatId: SeatId,
  seats: readonly SeatInstance[],
  objects: readonly TownObject[],
): ErrandTarget | null {
  const raw = target.trim();
  const wanted = normalize(raw);
  if (wanted === "" || HOME_WORDS.has(raw.toLowerCase()) || HOME_WORDS.has(wanted)) return { kind: "home" };
  const own = seats.find((seat) => seat.seatId === seatId);
  // The daemon's form: `object:<id>` or `seat:<id>`.
  if (raw.startsWith("object:")) return errandTo(objects.find((obj) => obj.id === raw.slice(7))?.id, own);
  if (raw.startsWith("seat:")) {
    const peerId = raw.slice(5);
    if (peerId === seatId) return { kind: "home" };
    const peer = seats.find((seat) => seat.seatId === peerId);
    if (!peer) return null;
    return { kind: "seat", targetSeatId: peer.seatId, fallbackObjectId: peer.seatObjectId ?? null };
  }
  const exact = objects.find((obj) => obj.id === raw);
  if (exact) return exact.id === own?.seatObjectId ? { kind: "home" } : { kind: "objects", objectIds: [exact.id] };
  const peer = seats.find((seat) => seat.seatId === raw) ?? seats.find((seat) => normalize(seat.displayName) === wanted);
  if (peer) {
    if (peer.seatId === seatId) return { kind: "home" };
    return { kind: "seat", targetSeatId: peer.seatId, fallbackObjectId: peer.seatObjectId ?? null };
  }
  const named = objects.filter((obj) => {
    if (obj.id === own?.seatObjectId || obj.kind === "rug_pod") return false;
    return normalize(obj.kind).includes(wanted) || normalize(obj.assetId).includes(wanted);
  });
  if (named.length === 0) {
    // Graceful fallback: if a room has no drawing corner placed, share visual work at the whiteboard.
    if (wanted === "drawing corner" || wanted === "easel") {
      return resolveErrandTarget("whiteboard", seatId, seats, objects);
    }
    return null;
  }
  // Prefer this project's own things (her whiteboard, not the neighbours').
  const mine = named.filter((obj) => obj.projectId !== null && obj.projectId === own?.projectId);
  return { kind: "objects", objectIds: (mine.length > 0 ? mine : named).map((obj) => obj.id) };
}
