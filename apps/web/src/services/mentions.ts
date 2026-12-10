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

/** Resolve one typed handle: exact `seatId` first, then exact `Name·Pod`, then a unique bare `Name` in `preferredProjectId`, then globally. */
export function resolveMention(
  token: string,
  directory: readonly MentionDirectoryEntry[],
  preferredProjectId?: string | null,
): MentionDirectoryEntry | null {
  const byId = directory.find((entry) => entry.seat.seatId === token);
  if (byId) return byId;
  const lower = token.toLowerCase();
  const exactMatches = directory.filter((entry) => entry.handle.toLowerCase() === lower);
  if (exactMatches.length === 1) return exactMatches[0] ?? null;
  if (exactMatches.length > 1) {
    if (preferredProjectId) {
      const inProject = exactMatches.filter((entry) => entry.seat.projectId === preferredProjectId);
      if (inProject.length === 1) return inProject[0] ?? null;
    }
    return exactMatches[0] ?? null;
  }
  const bare = directory.filter((entry) => entry.handle.split(MENTION_SEPARATOR)[0]?.toLowerCase() === lower);
  if (bare.length === 1) return bare[0] ?? null;
  if (preferredProjectId && bare.length > 1) {
    const inProject = bare.filter((entry) => entry.seat.projectId === preferredProjectId);
    if (inProject.length === 1) return inProject[0] ?? null;
  }
  return null;
}

/** Every distinct seat mentioned in `text`, in order of appearance. */
export function parseMentions(
  text: string,
  directory: readonly MentionDirectoryEntry[],
  preferredProjectId?: string | null,
): SeatInstance[] {
  const seen = new Set<SeatId>();
  const result: SeatInstance[] = [];
  for (const match of text.matchAll(MENTION_PATTERN)) {
    const token = (match[1] ?? "").replace(/[.,!?;:，。！？；：]+$/u, "");
    const entry = resolveMention(token, directory, preferredProjectId);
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
  const match = /^\s*@([^\s@]+)/u.exec(text);
  return match ? resolveMention(match[1] ?? "", directory, preferredProjectId) : null;
}
