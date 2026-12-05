import type { ChatHistoryAroundQuery, SearchHit, SearchPage, SearchQuery } from "@acr/shared-types";
import { DaemonClientError } from "../errors";
import type { DemoWorld } from "./world";

type Candidate = Omit<SearchHit, "snippet" | "ranges"> & { text: string };

function candidates(world: DemoWorld): Candidate[] {
  const rows: Candidate[] = [];
  const position = { threadKey: null, entryId: null, turnId: null };
  for (const [threadKey, entries] of Object.entries(world.chat)) {
    const seat = world.snapshot.seats.find((item) => threadKey === item.seatId ||
      threadKey.startsWith("child:" + item.seatId + ":"));
    const projectId = seat?.projectId ?? (threadKey.startsWith("pod:") ? threadKey.slice(4) : null);
    for (const entry of entries) {
      if (entry.kind === "agent_exchange") {
        const sender = world.snapshot.seats.find((item) => item.seatId === entry.fromSeatId);
        rows.push({ kind: "message", id: entry.id, projectId: sender?.projectId ?? projectId,
          seatId: sender?.seatId ?? null, title: sender?.displayName ?? entry.peerLabel,
          text: entry.text, at: entry.createdAt, threadKey, entryId: entry.id, turnId: entry.turnId ?? null });
        continue;
      }
      if (entry.kind !== "message" || entry.author === "system") continue;
      rows.push({ kind: "chat", id: entry.id, projectId, seatId: entry.seatId ?? seat?.seatId ?? null,
        title: seat?.displayName ?? entry.authorLabel, text: entry.text, at: entry.createdAt,
        threadKey, entryId: entry.id, turnId: entry.turnId ?? null });
    }
  }
  for (const board of Object.values(world.whiteboards)) {
    for (const post of [...board.guildPosts, ...board.nativeProjectionPosts]) {
      rows.push({ ...position, id: post.postId, kind: "whiteboard", projectId: post.projectId, seatId: post.authorSeatId,
        title: post.contentMd.split("\n").find((line) => line.trim())?.trim().slice(0, 100) ?? "",
        text: post.contentMd, at: post.createdAt });
    }
    for (const quest of board.tasks) {
      rows.push({ ...position, id: quest.taskId, kind: "quest", projectId: quest.projectId, seatId: quest.claimedBySeatId,
        title: quest.title, text: quest.descriptionMd, at: quest.updatedAt });
    }
  }
  for (const entry of world.activity) {
    if (entry.kind !== "turn_completed") continue;
    rows.push({ ...position, id: entry.id, kind: "turn", projectId: entry.projectId,
      seatId: entry.seatId, title: entry.title, text: entry.detail ?? "", at: entry.createdAt });
  }
  return rows;
}

function snippetFor(text: string, needle: string): Pick<SearchHit, "snippet" | "ranges"> | null {
  const offsets: number[] = [];
  let original = 0;
  let folded = "";
  for (const char of text) {
    const lower = char.toLowerCase();
    folded += lower;
    for (let i = 0; i < lower.length; i++) offsets.push(original);
    original += char.length;
  }
  offsets.push(original);
  const first = folded.indexOf(needle);
  if (first < 0) return null;
  const chars = [...text];
  const prefix = [...text.slice(0, offsets[first])].length;
  const start = chars.slice(0, Math.max(0, prefix - 48)).join("").length;
  const snippet = chars.slice(Math.max(0, prefix - 48), prefix + [...needle].length + 80).join("");
  const ranges: SearchHit["ranges"] = [];
  for (let index = first; index >= 0; index = folded.indexOf(needle, index + needle.length)) {
    const from = (offsets[index] ?? 0) - start;
    let next = index + needle.length;
    while (offsets[next] === offsets[next - 1] && next < folded.length) next++;
    const to = (offsets[next] ?? original) - start;
    if (to > snippet.length) break;
    if (from >= (ranges.at(-1)?.[1] ?? 0)) ranges.push([from, to]);
  }
  return { snippet, ranges };
}

const key = (row: Candidate): string => [row.at, row.id, row.kind].join("|");

export function searchDemoHistory(world: DemoWorld, request: SearchQuery): SearchPage {
  const preview = request.query === "demo: incomplete search";
  if (preview && request.cursor === undefined) return { items: [], nextCursor: "demo-search-resume", incomplete: true };
  if (preview) {
    return searchDemoHistory(world, { ...request, query: "PCR", cursor: request.cursor === "demo-search-resume" ? undefined : request.cursor });
  }
  const queryLength = [...request.query].length;
  if (queryLength < 1 || queryLength > 200 || !Number.isInteger(request.limit ?? 50) || (request.limit ?? 1) < 1) {
    throw new DaemonClientError("INVALID_INPUT", "Invalid history search query or page limit");
  }
  const limit = Math.min(50, request.limit ?? 50);
  const needle = [...request.query].map((char) => char.toLowerCase()).join("");
  const rows = candidates(world).filter((row) =>
    (request.cursor === undefined || key(row) < request.cursor) &&
    (request.projectId === undefined || request.projectId === row.projectId) &&
    (request.seatId === undefined || request.seatId === row.seatId) &&
    (request.kinds === undefined || request.kinds.includes(row.kind)))
    .sort((left, right) => key(left) < key(right) ? 1 : key(left) > key(right) ? -1 : 0);
  const items: SearchHit[] = [];
  let last: string | null = null;
  for (const row of rows) {
    const { text, ...hit } = row;
    const excerpt = snippetFor(text, needle) ?? snippetFor(hit.title, needle);
    if (!excerpt) continue;
    if (items.length === limit) return { items, nextCursor: last };
    items.push({ ...hit, ...excerpt });
    last = key(row);
  }
  return { items, nextCursor: null };
}

export function demoChatHistoryAround(world: DemoWorld, query: ChatHistoryAroundQuery) {
  if ([query.before, query.after].some((value) => !Number.isInteger(value) || value < 0 || value > 50)) {
    throw new DaemonClientError("INVALID_INPUT", "Invalid chat history window");
  }
  const entries = world.chat[query.threadKey] ?? [];
  const index = entries.findIndex((entry) => entry.id === query.entryId);
  return { entries: index < 0 ? [] : entries.slice(Math.max(0, index - query.before), index + query.after + 1) };
}
