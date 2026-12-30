/**
 * Canonical `@Seat·pod` mention handles and the one rule for finding them in text. Highlights, completion,
 * rendered chips, and routing all read text through `mentionStarts` and `mentionToken`; the daemon's
 * `mention_targets` (acr-core `sqlite/inbox.rs`) follows the same rule and shares its test cases.
 */
import type { ProjectPod, SeatId, SeatInstance } from "@acr/shared-types";

import { isAllowedExternalUrl } from "./externalLinks";

export const MENTION_SEPARATOR = "·";

// Scripts written without spaces between words: an `@` right after them still starts a mention.
const NO_SPACE_SCRIPTS = [
  "Han",
  "Hiragana",
  "Katakana",
  "Bopomofo",
  "Yi",
  "Thai",
  "Lao",
  "Khmer",
  "Myanmar",
  "Tibetan",
  "Tai_Le",
  "New_Tai_Lue",
  "Tai_Tham",
  "Tai_Viet",
  "Javanese",
  "Balinese",
]
  .map((script) => `\\p{Script=${script}}`)
  .join("");
// The Japanese long vowel mark (and its halfwidth form) belongs to no script of its own.
const NO_SPACE_LETTER = `[${NO_SPACE_SCRIPTS}\\u30FC\\uFF70]`;
/**
 * What may stand right before `#`: nothing, a space, a letter of a script written without spaces, or a
 * non-ASCII mark such as `，` `「` or an emoji.
 */
export const ARTIFACT_LEAD = `(?:^|\\s|${NO_SPACE_LETTER}|[^\\u0000-\\u007F\\p{Alphabetic}\\p{N}])`;
/** An `@` right after one of these continues a word, an address, a path, or code (`name@site.com`, `site.com/@name`). */
const MENTION_BLOCKER = new RegExp(`(?!${NO_SPACE_LETTER})[\\p{Alphabetic}\\p{N}_/\\\\=\`@]$`, "u");
/** What a handle is made of, and the ASCII marks that turn a longer word into something else (`@scope/name`, `@site.com`). */
const MENTION_TOKEN = /[\p{Alphabetic}\p{N}_\-·./\\=]*/uy;
const URL_END = /[\s<>"'`，。！？；、（）【】“”]/u;

/** End of the URL whose body starts at `from`. A `)` that closes a bracket opened before the URL ends it. */
export function urlEnd(text: string, from: number): number {
  let depth = 0;
  let at = from;
  for (; at < text.length; at += 1) {
    const ch = text[at] ?? "";
    if (URL_END.test(ch)) break;
    if (ch === "(") depth += 1;
    else if (ch === ")" && (depth -= 1) < 0) break;
  }
  return at;
}

const WEB_ADDRESS = /https?:\/\//iy;

/**
 * The web address written out at `at`, without the punctuation of the sentence around it. `url` is `null`
 * when it cannot be opened. `end` is where to read on.
 */
export function webAddressAt(text: string, at: number): { url: string | null; end: number } | null {
  WEB_ADDRESS.lastIndex = at;
  if (!WEB_ADDRESS.test(text) || /[A-Za-z0-9]/.test(text[at - 1] ?? "")) return null;
  const whole = urlEnd(text, WEB_ADDRESS.lastIndex);
  let end = whole;
  while (end > at && ".,!?;:]}*_~".includes(text[end - 1] ?? "")) end -= 1;
  const url = text.slice(at, end);
  return isAllowedExternalUrl(url) ? { url, end } : { url: null, end: whole };
}

/** `@path`, quoted when the path has spaces. */
export function mentionText(path: string): string {
  return /\s/.test(path) ? `@"${path}"` : `@${path}`;
}

/** True when the text at `at` names this whole file. */
export function namesFileAt(text: string, at: number, path: string): boolean {
  const token = mentionText(path);
  return (
    text.startsWith(token, at) &&
    /\s|[([{"'，。（]/u.test(text[at - 1] ?? " ") &&
    /[\s.,;:!?)\]}"'，。；：！？）]/u.test(text[at + token.length] ?? " ")
  );
}

/** Offsets of every `@` that may start a mention: outside URLs, and not inside a word, path, or address. */
export function mentionStarts(text: string): number[] {
  const starts: number[] = [];
  const marks = /:\/\/|@/gu;
  for (let match = marks.exec(text); match; match = marks.exec(text)) {
    if (match[0] !== "@") marks.lastIndex = urlEnd(text, marks.lastIndex);
    // Two code units are enough to see one whole character.
    else if (!MENTION_BLOCKER.test(text.slice(Math.max(0, match.index - 2), match.index))) starts.push(match.index);
  }
  return starts;
}

/** The name written after the `@` at `at`, without a full stop or slash that follows it. */
export function mentionToken(text: string, at: number): string {
  MENTION_TOKEN.lastIndex = at + 1;
  return (MENTION_TOKEN.exec(text)?.[0] ?? "").replace(/[./]+$/u, "");
}

// Letters and digits as the daemon counts them, so both sides build the same handle.
function compactWord(value: string): string {
  return value.replace(/\(.*?\)/g, "").replace(/[^\p{Alphabetic}\p{N}_-]+/gu, "");
}

/** Short pod slug: the last alphanumeric word of the pod name (`Agent Connect · Core` → `Core`). */
export function podSlug(pod: Pick<ProjectPod, "name"> | null | undefined): string {
  const words = (pod?.name ?? "").split(/[^\p{Alphabetic}\p{N}]+/u).filter(Boolean);
  return words.at(-1) ?? "Guild";
}

export function mentionHandle(seat: Pick<SeatInstance, "displayName">, pod: Pick<ProjectPod, "name"> | null | undefined): string {
  const name = compactWord(seat.displayName) || "Seat";
  return `${name}${MENTION_SEPARATOR}${podSlug(pod)}`;
}

export interface MentionDirectoryEntry {
  seat: SeatInstance;
  pod: ProjectPod | null;
  handle: string;
}

export function buildMentionDirectory(
  seats: readonly SeatInstance[],
  pods: readonly ProjectPod[],
): MentionDirectoryEntry[] {
  const podsById = new Map(pods.map((pod) => [pod.id, pod]));
  return seats
    .filter((seat) => seat.lifecycleState !== "retired")
    .map((seat) => {
      const pod = podsById.get(seat.projectId) ?? null;
      return { seat, pod, handle: mentionHandle(seat, pod) };
    });
}

/** Place seats from `preferredProjectId` first while keeping relative order within each group. */
export function sortMentionDirectory(
  directory: readonly MentionDirectoryEntry[],
  preferredProjectId: string | null | undefined,
): MentionDirectoryEntry[] {
  if (!preferredProjectId) return [...directory];
  const mine: MentionDirectoryEntry[] = [];
  const rest: MentionDirectoryEntry[] = [];
  for (const entry of directory) {
    if (entry.seat.projectId === preferredProjectId) mine.push(entry);
    else rest.push(entry);
  }
  return [...mine, ...rest];
}

/**
 * Resolve one typed handle: exact `seatId` first, then `Name·Pod` or a bare `Name` in `preferredProjectId`,
 * then in any one project. When agents of that project share the name, the lead is meant if all of them run
 * the same model family, as in the daemon, and nobody otherwise.
 */
export function resolveMention(
  token: string,
  directory: readonly MentionDirectoryEntry[],
  preferredProjectId?: string | null,
): MentionDirectoryEntry | null {
  const byId = directory.find((entry) => entry.seat.seatId === token);
  if (byId) return byId;
  const lower = token.toLowerCase();
  const named = directory.filter(({ handle }) => {
    const known = handle.toLowerCase();
    return known === lower || known.split(MENTION_SEPARATOR)[0] === lower;
  });
  const preferred = named.filter((entry) => entry.seat.projectId === preferredProjectId);
  const [first, ...others] = preferred.length > 0 ? preferred : named;
  if (!first) return null;
  const alike = others.every(({ seat }) => seat.projectId === first.seat.projectId && seat.canonicalModelFamily === first.seat.canonicalModelFamily);
  if (!alike) return null;
  return [first, ...others].find((entry) => entry.seat.seatRole === "lead") ?? first;
}

/** Every distinct seat mentioned in `text`, in order of appearance. */
export function parseMentions(
  text: string,
  directory: readonly MentionDirectoryEntry[],
  preferredProjectId?: string | null,
): SeatInstance[] {
  const seen = new Set<SeatId>();
  const result: SeatInstance[] = [];
  for (const start of mentionStarts(text)) {
    const entry = resolveMention(mentionToken(text, start), directory, preferredProjectId);
    if (entry && !seen.has(entry.seat.seatId)) {
      seen.add(entry.seat.seatId);
      result.push(entry.seat);
    }
  }
  return result;
}

/** Leading `@Target` for the composer mention chip. */
export function leadingMention(
  text: string,
  directory: readonly MentionDirectoryEntry[],
  preferredProjectId?: string | null,
): MentionDirectoryEntry | null {
  const start = text.search(/\S/u);
  return text[start] === "@" ? resolveMention(mentionToken(text, start), directory, preferredProjectId) : null;
}
