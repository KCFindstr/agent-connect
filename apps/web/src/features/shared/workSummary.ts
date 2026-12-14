/**
 * Groups an agent's tool calls, thinking and turn phases into compact "work" rows and derives the
 * short live status of a running turn ("Reading 3 files, running 2 commands").
 */
import type { CampusSnapshot, SeatId, SeatRuntimeSnapshot } from "@acr/shared-types";

import type { SeatActivityHint } from "../../campus/types";
import type { TranslationKey, TranslationParams } from "../../i18n";
import type { ChatActivityEntry, ChatEntry, ChatThinkingEntry, ChatToolCallEntry, ChatThreads } from "../../services";
import { isNonActiveUserEntry } from "../../services/chatHistory";
import { podThreadKey, seatThreadKey } from "../../services/threadKeys";

export type WorkCategory = "read" | "search" | "edit" | "command" | "web" | "agent" | "plan" | "tool";
export type WorkCounts = Partial<Record<WorkCategory, number>>;
export type WorkEntry = ChatToolCallEntry | ChatThinkingEntry | ChatActivityEntry;
type Translate = (key: TranslationKey, params?: TranslationParams) => string;

/** Order used when listing counts, matching how agents usually work: look, change, verify. */
const CATEGORY_ORDER: readonly WorkCategory[] = ["read", "search", "web", "edit", "command", "agent", "plan", "tool"];

const BY_NAME: Readonly<Record<string, WorkCategory>> = {
  read: "read", notebookread: "read", view: "read", read_file: "read", readfile: "read", view_file: "read",
  grep: "search", glob: "search", ls: "search", list_dir: "search", find: "search", search: "search", codebase_search: "search",
  toolsearch: "search", grep_search: "search", find_by_name: "search",
  edit: "edit", multiedit: "edit", write: "edit", notebookedit: "edit", filechange: "edit", apply_patch: "edit",
  write_to_file: "edit", replace_file_content: "edit", str_replace_based_edit_tool: "edit",
  bash: "command", bashoutput: "command", killshell: "command", powershell: "command", commandexecution: "command",
  shell: "command", run_command: "command", exec_command: "command",
  webfetch: "web", websearch: "web", web_search: "web", read_url_content: "web",
  task: "agent", agent: "agent", collabagenttoolcall: "agent", spawn_agent: "agent",
  todowrite: "plan", taskcreate: "plan", taskupdate: "plan", update_plan: "plan", update_steps: "plan", exitplanmode: "plan",
};

/** ACP's own tool kinds. `think`, `switch_mode` and `other` fall back to the name. */
const BY_KIND: Readonly<Record<string, WorkCategory>> = {
  read: "read", search: "search", edit: "edit", delete: "edit", move: "edit", execute: "command", fetch: "web",
};

/** ACP titles without a kind are prose ("Read file src/a.ts", "Run command ls"): use the leading verb. */
const BY_VERB: readonly (readonly [RegExp, WorkCategory])[] = [
  [/^(read|view|open)\b/i, "read"],
  [/^(search|find|grep|glob|list)\b/i, "search"],
  [/^(edit|write|create|delete|remove|move|rename|apply|patch|update file)\b/i, "edit"],
  [/^(run|execute|exec)\b/i, "command"],
  [/^(fetch|browse|web)\b/i, "web"],
];

function commandActions(input: string): readonly string[] {
  if (!input.includes("\"actions\"")) return [];
  try {
    const parsed: unknown = JSON.parse(input);
    const actions = typeof parsed === "object" && parsed !== null ? (parsed as { actions?: unknown }).actions : undefined;
    return Array.isArray(actions) ? actions.filter((action): action is string => typeof action === "string") : [];
  } catch {
    return [];
  }
}

export function toolCategory(entry: Pick<ChatToolCallEntry, "toolName" | "input" | "category">): WorkCategory {
  const native = entry.category ? BY_KIND[entry.category] : undefined;
  if (native) return native;
  const name = entry.toolName.trim();
  const lower = name.toLowerCase();
  // MCP tools arrive as `mcp__server__tool` (Claude) or `server.tool` (Codex).
  const bare = /\s/.test(lower) ? lower : (lower.split(/__|\./).at(-1) ?? lower);
  if (lower === "commandexecution") {
    // Codex parses each shell command; a command that only reads or searches counts as such.
    const actions = commandActions(entry.input);
    if (actions.length > 0 && actions.every((action) => action === "read")) return "read";
    if (actions.length > 0 && actions.every((action) => action === "read" || action === "search" || action === "listFiles")) return "search";
    return "command";
  }
  const direct = BY_NAME[lower] ?? BY_NAME[bare];
  if (direct) return direct;
  for (const [pattern, category] of BY_VERB) if (pattern.test(name)) return category;
  return "tool";
}

export function isWorkEntry(entry: ChatEntry): entry is WorkEntry {
  return entry.kind === "tool_call" || entry.kind === "thinking" || entry.kind === "activity";
}

/**
 * `world_message_agent` already surfaces as a dedicated inter-agent exchange card (`agent_exchange`)
 * when delivered, so showing a duplicate MCP tool call pill in the chat timeline clutters the
 * thread. Failed calls stay visible so delivery errors are never hidden.
 */
export function isSuppressedPeerMessageToolCall(entry: ChatEntry): boolean {
  if (entry.kind !== "tool_call" || entry.status === "failed") return false;
  if (
    entry.parsedCommand?.kind === "mcp" &&
    entry.parsedCommand.isWorld &&
    entry.parsedCommand.tool.trim().toLowerCase() === "world_message_agent"
  ) {
    return true;
  }
  const normalized = entry.toolName.trim().toLowerCase();
  const bare = /\s/.test(normalized) ? normalized : (normalized.split(/__|\./).at(-1) ?? normalized);
  if (bare === "world_message_agent") return true;
  if (bare === "call_mcp_tool" && entry.input.includes("world_message_agent")) {
    try {
      const parsed: unknown = JSON.parse(entry.input);
      if (typeof parsed === "object" && parsed !== null) {
        const rec = parsed as Record<string, unknown>;
        const tool =
          typeof rec.ToolName === "string"
            ? rec.ToolName
            : typeof rec.tool_name === "string"
              ? rec.tool_name
              : "";
        const server =
          typeof rec.ServerName === "string"
            ? rec.ServerName
            : typeof rec.server_name === "string"
              ? rec.server_name
              : "";
        if (
          tool.trim().toLowerCase() === "world_message_agent" &&
          (server === "" || /^(acr[_-]world|world)$/i.test(server.trim()))
        ) {
          return true;
        }
      }
    } catch {
      return false;
    }
  }
  return false;
}

export function countWork(entries: readonly ChatEntry[]): WorkCounts {
  const counts: WorkCounts = {};
  for (const entry of entries) {
    if (entry.kind !== "tool_call" || isSuppressedPeerMessageToolCall(entry)) continue;
    const category = toolCategory(entry);
    counts[category] = (counts[category] ?? 0) + 1;
  }
  return counts;
}

/** "Read 3 files, ran 2 commands" (done) or "Reading 3 files, running 2 commands" (live). */
export function describeWork(counts: WorkCounts, live: boolean, t: Translate, lead?: WorkCategory): string {
  const order = lead ? [lead, ...CATEGORY_ORDER.filter((category) => category !== lead)] : CATEGORY_ORDER;
  const parts = order.flatMap((category) => {
    const count = counts[category] ?? 0;
    if (count === 0) return [];
    const base = `chat.work.${live ? "live" : "done"}.${category}` as const;
    return [t(count === 1 ? (`${base}.one` as TranslationKey) : (base as TranslationKey), { count })];
  });
  const text = parts.join(t("chat.work.separator"));
  return text.charAt(0).toUpperCase() + text.slice(1);
}

const HEADING_MAX = 90;

/**
 * The latest Markdown heading or bold lead line of streamed reasoning, like "**Planning the fix**".
 * Reasoning without headings (Antigravity streams plain summary paragraphs) gives the first sentence
 * of its latest paragraph.
 */
export function thinkingHeading(text: string): string | null {
  const headings = [...text.matchAll(/^\s*(?:#{1,6}\s+(.+?)|\*\*(.+?)\*\*)\s*$/gm)];
  const last = headings.at(-1);
  const heading = (last?.[1] ?? last?.[2] ?? "").trim();
  if (heading !== "") return heading;
  const paragraph = text.split(/\n\s*\n/).map((part) => part.trim()).filter(Boolean).at(-1);
  if (!paragraph) return null;
  const sentence = (paragraph.match(/^.+?[.!?\u3002\uff01\uff1f](?=\s|$)/s)?.[0] ?? paragraph).replace(/\s+/g, " ").trim();
  return sentence.length > HEADING_MAX ? sentence.slice(0, HEADING_MAX - 1).trimEnd() + "\u2026" : sentence;
}

/** The CLI's own live summary of `turnId` (Claude's task summary), when it sent one. */
export function nativeSummary(entries: readonly ChatEntry[], turnId: string | undefined): string | null {
  if (turnId === undefined) return null;
  const status = entries.filter((entry) => entry.kind === "status" && entry.turnId === turnId).at(-1);
  return status?.kind === "status" && status.text.trim() !== "" ? status.text.trim() : null;
}

export type LiveStatus =
  | { kind: "native"; text: string; since: string }
  | { kind: "thinking"; heading: string | null; since: string }
  | { kind: "compacting"; since: string }
  | { kind: "retrying"; attempt: number | null; maxAttempts: number | null; since: string }
  | { kind: "working"; counts: WorkCounts; lead: WorkCategory; since: string }
  | { kind: "writing"; since: string };

function isActiveTimelineEntry(entry: ChatEntry): boolean {
  return entry.kind !== "status" && !isNonActiveUserEntry(entry) && !isSuppressedPeerMessageToolCall(entry);
}

/**
 * What the running turn at the end of `entries` is doing now; `null` when nothing is running. The
 * CLI's own summary wins over the derived one, except for compaction and retries it reports itself.
 */
export function liveStatus(all: readonly ChatEntry[], summary?: string | null): LiveStatus | null {
  const entries = all.filter(isActiveTimelineEntry);
  const derived = derivedStatus(entries);
  if (!derived || derived.kind === "compacting" || derived.kind === "retrying") return derived;
  const native = summary === undefined ? nativeSummary(all, entries.at(-1)?.turnId) : summary;
  return native ? { kind: "native", text: native, since: derived.since } : derived;
}

function derivedStatus(entries: readonly ChatEntry[]): LiveStatus | null {
  const last = entries.at(-1);
  if (!last || last.turnStatus !== "streaming" || last.turnId === undefined) return null;
  if (last.kind === "message" && last.author === "human") return null;
  switch (last.kind) {
    case "thinking":
      return { kind: "thinking", heading: thinkingHeading(last.text), since: last.createdAt };
    case "activity":
      if (last.activity === "compacting") return { kind: "compacting", since: last.createdAt };
      if (last.activity === "retrying") return { kind: "retrying", attempt: last.attempt, maxAttempts: last.maxAttempts, since: last.createdAt };
      break;
    case "message":
      return { kind: "writing", since: last.createdAt };
    default:
      break;
  }
  // Count the current stretch of work in this turn, back to the last reply text.
  const run: ChatEntry[] = [];
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (!entry || entry.turnId !== last.turnId || entry.kind === "message") break;
    run.unshift(entry);
  }
  const tools = run.filter((entry): entry is ChatToolCallEntry => entry.kind === "tool_call");
  const active = tools.filter((entry) => entry.status === "running").at(-1) ?? tools.at(-1);
  if (!active) return { kind: "writing", since: last.createdAt };
  return { kind: "working", counts: countWork(run), lead: toolCategory(active), since: run[0]?.createdAt ?? last.createdAt };
}

export function liveStatusText(status: LiveStatus, t: Translate): string {
  switch (status.kind) {
    case "native":
      return status.text;
    case "thinking":
      return status.heading ? t("chat.live.thinkingAbout", { heading: status.heading }) : t("chat.live.thinking");
    case "compacting":
      return t("chat.activity.compacting");
    case "retrying":
      return status.attempt !== null && status.maxAttempts !== null
        ? t("chat.activity.retrying", { attempt: status.attempt, max: status.maxAttempts })
        : t("chat.activity.retryingPlain");
    case "working":
      return describeWork(status.counts, true, t, status.lead);
    case "writing":
      return t("chat.live.writing");
  }
}

/** What `seatId`'s running turn is doing now, from its own thread or (Project Talk) the pod thread. */
export function seatLiveStatus(own: readonly ChatEntry[], pod: readonly ChatEntry[], seatId: SeatId): LiveStatus | null {
  return liveStatus(own) ?? liveStatus(pod.filter((entry) => "seatId" in entry && entry.seatId === seatId));
}

/** The overhead bubble for a live status: what the agent is thinking about, or doing. */
const TARGET_KEYS = ["command", "cmd", "file_path", "filePath", "path", "notebook_path", "pattern", "query", "url", "description", "prompt"];
const TARGET_MAX = 80;

/** The short target of a tool call (its command, file, pattern, query or URL) from its JSON input. */
export function toolTarget(input: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(input);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const record = parsed as Record<string, unknown>;
  for (const key of TARGET_KEYS) {
    const value = record[key];
    const text = typeof value === "string" ? value : Array.isArray(value) && value.every((part) => typeof part === "string") ? value.join(" ") : "";
    const line = text.replace(/\s+/g, " ").trim();
    if (line !== "") return line.length > TARGET_MAX ? line.slice(0, TARGET_MAX - 1).trimEnd() + "\u2026" : line;
  }
  return null;
}

/**
 * The overhead bubble for a seat's running turn: the tool it is running now, otherwise its latest
 * thinking summary, otherwise the CLI's own summary or the derived live line. Compaction and API
 * retries, which the CLIs report themselves, come first.
 */
export function liveBubble(all: readonly ChatEntry[], t: Translate): SeatActivityHint | null {
  const status = liveStatus(all);
  if (!status) return null;
  if (status.kind === "compacting" || status.kind === "retrying") return { text: liveStatusText(status, t) };
  const entries = all.filter(isActiveTimelineEntry);
  const turnId = entries.at(-1)?.turnId;
  const turn = entries.filter((entry) => entry.turnId === turnId);
  const tool = turn.filter((entry): entry is ChatToolCallEntry => entry.kind === "tool_call" && entry.status === "running").at(-1);
  if (tool) {
    const target = toolTarget(tool.input);
    return target ? { text: target, toolLabel: tool.toolName } : { text: tool.toolName };
  }
  if (status.kind === "writing" || status.kind === "native") {
    return { text: liveStatusText(status, t) };
  }
  const heading = turn
    .filter((entry): entry is ChatThinkingEntry => entry.kind === "thinking")
    .map((entry) => thinkingHeading(entry.text))
    .filter((text): text is string => text !== null)
    .at(-1);
  if (heading) return { text: heading, thinking: true };
  return { text: liveStatusText(status, t) };
}

/** `liveBubble` for one seat, from its own thread or (Project Talk) its entries in the pod thread. */
export function seatLiveBubble(own: readonly ChatEntry[], pod: readonly ChatEntry[], seatId: SeatId, t: Translate): SeatActivityHint | null {
  return liveBubble(own, t) ?? liveBubble(pod.filter((entry) => "seatId" in entry && entry.seatId === seatId), t);
}

/**
 * Adds a `liveBubble` for every running seat. Hints already set (demo scripts)
 * win; agents' own spoken lines are merged on top later. Returns `hints` itself when nothing changes.
 */
export function withLiveStatusHints(
  hints: Readonly<Record<SeatId, SeatActivityHint>>,
  snapshot: CampusSnapshot | null,
  threads: ChatThreads,
  t: Translate,
): Readonly<Record<SeatId, SeatActivityHint>> {
  if (!snapshot) return hints;
  let merged: Record<SeatId, SeatActivityHint> | null = null;
  for (const runtime of snapshot.runtimes) {
    if (runtime.derivedAnimation !== "running_turn" || Object.hasOwn(hints, runtime.seatId)) continue;
    const seat = snapshot.seats.find((candidate) => candidate.seatId === runtime.seatId);
    if (!seat) continue;
    const bubble = seatLiveBubble(threads[seatThreadKey(seat.seatId)] ?? [], threads[podThreadKey(seat.projectId)] ?? [], seat.seatId, t);
    if (!bubble) continue;
    merged ??= { ...hints };
    merged[seat.seatId] = bubble;
  }
  return merged ?? hints;
}

export type PendingTurnTarget =
  | { kind: "seat" }
  | { kind: "child"; childId: string }
  | { kind: "pod"; projectId: string };

function operationMatchesTarget(
  op: NonNullable<SeatRuntimeSnapshot["activeOperation"]>,
  target: PendingTurnTarget | undefined,
): boolean {
  if (!target) return true;
  const thread = op.targetThread;
  if (target.kind === "child") {
    return thread?.kind === "child" && thread.childId === target.childId;
  }
  if (target.kind === "pod") {
    return op.kind === "project_talk";
  }
  if (op.kind === "project_talk" || op.kind === "subagent_direct_turn" || op.kind === "subagent_relay_steer") {
    return false;
  }
  return thread === undefined || thread.kind === "lead";
}

function hasInlineLiveIndicator(
  all: readonly ChatEntry[],
  lastActiveIndex: number,
  lastActive: ChatEntry,
): boolean {
  if (lastActive.turnStatus !== "streaming") return false;
  if (lastActive.kind === "thinking") return true;
  if (lastActive.kind === "activity") return lastActive.activity !== "compacted";
  if (lastActive.kind === "tool_call") {
    if (lastActive.status === "running") return true;
    // A settled tool call at the end of a multi-entry work run is rendered inside a live
    // WorkGroupCard whose header already shows the pulsing live status and elapsed timer.
    for (let i = lastActiveIndex - 1; i >= 0; i -= 1) {
      const prev = all[i];
      if (!prev || prev.kind === "status" || isSuppressedPeerMessageToolCall(prev)) continue;
      return isWorkEntry(prev) && prev.turnId === lastActive.turnId;
    }
    return false;
  }
  return false;
}

/**
 * Start timestamp of an active turn whose visible tail does not already render its own live
 * indicator (the initial wait after delivery, a streaming assistant reply that may pause to
 * think or invoke suppressed tools like `world_message_agent`, or a standalone settled tool call).
 * Returns `null` when an inline thinking/activity/tool/work-group row is already animating, when
 * only a queued prompt exists with no active turn, or when an inline approval card is waiting.
 */
export function pendingTurnSince(
  all: readonly ChatEntry[],
  runtime: (Pick<SeatRuntimeSnapshot, "activeOperation" | "derivedAnimation" | "pendingApprovals" | "updatedAt" | "userPaused"> & {
    subagents?: SeatRuntimeSnapshot["subagents"];
  }) | null,
  target?: PendingTurnTarget,
  pendingSubmittedAt?: string | null,
): string | null {
  if (runtime && runtime.pendingApprovals.length > 0) return null;
  let lastRaw: ChatEntry | undefined;
  let lastActive: ChatEntry | undefined;
  let lastActiveIndex = -1;
  for (let i = all.length - 1; i >= 0; i -= 1) {
    const candidate = all[i];
    if (!candidate || candidate.kind === "status" || isSuppressedPeerMessageToolCall(candidate)) continue;
    if (lastRaw === undefined) lastRaw = candidate;
    if (!isNonActiveUserEntry(candidate)) {
      lastActive = candidate;
      lastActiveIndex = i;
      break;
    }
  }
  if (lastActive && hasInlineLiveIndicator(all, lastActiveIndex, lastActive)) {
    return null;
  }
  const op = runtime?.activeOperation ?? null;
  const opActive = op !== null && (op.state === "dispatching" || op.state === "accepted");
  if (lastRaw?.kind === "message" && lastRaw.author === "human") {
    if (lastRaw.delivery === "sending") {
      // Do not flash "Working..." while sending if the seat is paused/asleep or already busy with another turn.
      const seatBusyOrPaused =
        runtime?.userPaused === true ||
        opActive ||
        runtime?.derivedAnimation === "running_turn" ||
        runtime?.derivedAnimation === "awaiting_approval";
      return seatBusyOrPaused ? null : lastRaw.createdAt;
    }
    if (isNonActiveUserEntry(lastRaw)) {
      // A trailing queued/canceled/failed/unknown follow-up must not hide the working dots of an
      // already-delivered turn waiting for its first chunk, while a standalone queued prompt with
      // no active prior context still stays quiet.
      if (lastActive !== undefined && op && opActive && operationMatchesTarget(op, target)) {
        return op.createdAt;
      }
      return null;
    }
  }
  if (op && opActive && operationMatchesTarget(op, target)) {
    return op.createdAt;
  }
  if ((!target || target.kind === "seat") && !op && runtime?.derivedAnimation === "running_turn") {
    return runtime.updatedAt;
  }
  // Background subagent threads run independently of `activeOperation`; honor their live state.
  if (
    target?.kind === "child" &&
    lastActive &&
    lastActive.turnStatus === "streaming" &&
    !(lastActive.kind === "message" && lastActive.author === "human") &&
    runtime?.subagents?.some((child) => child.childId === target.childId && child.lifecycleState === "running")
  ) {
    return lastActive.createdAt;
  }
  // Only fall back to an unsettled streaming entry when no authoritative runtime snapshot exists yet.
  if (
    runtime === null &&
    lastActive &&
    lastActive.turnStatus === "streaming" &&
    !(lastActive.kind === "message" && lastActive.author === "human")
  ) {
    return lastActive.createdAt;
  }
  // Bridge the gap between `admitOperation` returning `"started"` and `SeatRuntimeUpdated` arriving.
  if (
    pendingSubmittedAt &&
    lastActive?.kind === "message" &&
    lastActive.author === "human" &&
    lastActive.delivery === "delivered" &&
    !(op && (op.state === "failed" || op.state === "interrupted" || op.state === "indeterminate"))
  ) {
    return pendingSubmittedAt;
  }
  return null;
}

/** Seconds as "8s", "1m 05s" or "1h 02m". */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes}m ${String(total % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

export type TimelineItem =
  | { kind: "entry"; entry: ChatEntry; endedAt: string | null; live: boolean }
  | { kind: "work"; key: string; entries: WorkEntry[]; endedAt: string | null; live: boolean; summary: string | null };

/**
 * Collapses each stretch of consecutive work (tool calls, thinking, compaction) in one turn into a
 * single row once it holds a tool call and anything else. `endedAt` is when the next entry began,
 * which is when thinking or work stopped; `live` marks the still-running tail of a streaming turn.
 */
export function timelineItems(all: readonly ChatEntry[], entryKey: (entry: ChatEntry) => string): TimelineItem[] {
  // The CLI's own live summary only feeds the live status line; delivered `world_message_agent`
  // calls already render as inter-agent exchange cards and should not appear as duplicate MCP pills.
  const entries = all.filter((entry) => entry.kind !== "status" && !isSuppressedPeerMessageToolCall(entry));
  // Trailing non-active human prompts (queued/canceled/failed/unconfirmed) never took over the
  // running turn and must not mark its active tail as finished.
  let activeEnd = entries.length;
  while (activeEnd > 0 && isNonActiveUserEntry(entries[activeEnd - 1] as ChatEntry)) {
    activeEnd -= 1;
  }
  const items: TimelineItem[] = [];
  let index = 0;
  while (index < entries.length) {
    const entry = entries[index] as ChatEntry;
    let end = index + 1;
    if (isWorkEntry(entry)) {
      while (end < entries.length) {
        const next = entries[end] as ChatEntry;
        if (!isWorkEntry(next) || next.turnId !== entry.turnId) break;
        end += 1;
      }
    }
    const next = entries[end];
    const endedAt = next && next.turnId === entry.turnId ? next.createdAt : null;
    const run = entries.slice(index, end);
    const live = end === activeEnd && run.some((item) => item.turnStatus === "streaming");
    if (run.length > 1 && run.some((item) => item.kind === "tool_call")) {
      const summary = live ? nativeSummary(all, entry.turnId) : null;
      items.push({ kind: "work", key: "work:" + entryKey(entry), entries: run.filter(isWorkEntry), endedAt, live, summary });
    } else {
      run.forEach((item, offset) => {
        const following = entries[index + offset + 1];
        const itemEnd = following && following.turnId === item.turnId ? following.createdAt : null;
        items.push({ kind: "entry", entry: item, endedAt: itemEnd, live: live && offset === run.length - 1 });
      });
    }
    index = end;
  }
  return items;
}

const COMPACT_HEADER_GAP_MS = 5 * 60 * 1000;

/**
 * True when `items[index]` is a message from the same speaker as the preceding visible message in
 * the same turn (or within 5 minutes, with only that speaker's own work rows in between), so
 * repeating the author name and timestamp header adds clutter.
 */
export function shouldHideMessageHeader(items: readonly TimelineItem[], index: number): boolean {
  const current = items[index];
  if (!current || current.kind !== "entry" || current.entry.kind !== "message") return false;
  const msg = current.entry;
  if (msg.author === "system") return false;

  for (let i = index - 1; i >= 0; i -= 1) {
    const prev = items[i];
    if (!prev) continue;
    if (prev.kind === "work") {
      if (msg.author !== "agent") return false;
      if (!prev.entries.every((entry) => entry.seatId === msg.seatId)) return false;
      continue;
    }
    const entry = prev.entry;
    if (
      entry.kind === "thinking" ||
      entry.kind === "tool_call" ||
      entry.kind === "activity" ||
      entry.kind === "diff" ||
      entry.kind === "plan"
    ) {
      if (msg.author !== "agent" || entry.seatId !== msg.seatId) return false;
      continue;
    }
    if (entry.kind !== "message") return false;
    if (entry.author !== msg.author) return false;
    if (msg.author === "agent" && (entry.seatId !== msg.seatId || entry.authorLabel !== msg.authorLabel)) {
      return false;
    }
    if (msg.turnId && entry.turnId && msg.turnId === entry.turnId) return true;
    const curMs = Date.parse(msg.createdAt);
    const prevMs = Date.parse(entry.createdAt);
    return Number.isFinite(curMs) && Number.isFinite(prevMs) && curMs >= prevMs && curMs - prevMs <= COMPACT_HEADER_GAP_MS;
  }
  return false;
}
