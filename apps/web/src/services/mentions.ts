/** Canonical `@Seat·pod` mention handles, shared by the composer, the store, and the sandbox. */
import type { ProjectPod, SeatId, SeatInstance } from "@acr/shared-types";

export const MENTION_SEPARATOR = "·";

/** Global so `matchAll` works; handles are `@Name·Pod` with no whitespace. */
const MENTION_PATTERN = /@([^\s@]+)/gu;

function compactWord(value: string): string {
  return value.replace(/\(.*?\)/g, "").replace(/[^\p{L}\p{N}_-]+/gu, "");
}

/** Short pod slug: the last alphanumeric word of the pod name (`Agent Connect · Core` → `Core`). */
export function podSlug(pod: Pick<ProjectPod, "name"> | null | undefined): string {
  const words = (pod?.name ?? "").split(/[^\p{L}\p{N}]+/u).filter(Boolean);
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

/** Resolve one typed handle: exact `Name·Pod` first, then a unique bare `Name`. */
export function resolveMention(token: string, directory: readonly MentionDirectoryEntry[]): MentionDirectoryEntry | null {
  const lower = token.toLowerCase();
  const exact = directory.find((entry) => entry.handle.toLowerCase() === lower);
  if (exact) return exact;
  const bare = directory.filter((entry) => entry.handle.split(MENTION_SEPARATOR)[0]?.toLowerCase() === lower);
  return bare.length === 1 ? (bare[0] ?? null) : null;
}

/** Every distinct seat mentioned in `text`, in order of appearance. */
export function parseMentions(text: string, directory: readonly MentionDirectoryEntry[]): SeatInstance[] {
  const seen = new Set<SeatId>();
  const result: SeatInstance[] = [];
  for (const match of text.matchAll(MENTION_PATTERN)) {
    const token = (match[1] ?? "").replace(/[.,!?;:，。！？；：]+$/u, "");
    const entry = resolveMention(token, directory);
    if (entry && !seen.has(entry.seat.seatId)) {
      seen.add(entry.seat.seatId);
      result.push(entry.seat);
    }
  }
  return result;
}

/** Leading `@Target` (the "Direct to @Target" chip). */
export function leadingMention(text: string, directory: readonly MentionDirectoryEntry[]): MentionDirectoryEntry | null {
  const match = /^\s*@([^\s@]+)/u.exec(text);
  return match ? resolveMention(match[1] ?? "", directory) : null;
}
