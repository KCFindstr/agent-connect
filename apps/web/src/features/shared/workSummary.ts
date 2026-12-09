/**
 * Groups an agent's tool calls, thinking and turn phases into compact "work" rows and derives the
 * short live status of a running turn ("Reading 3 files, running 2 commands").
 */
import type { TranslationKey, TranslationParams } from "../../i18n";
import type { ChatActivityEntry, ChatEntry, ChatThinkingEntry, ChatToolCallEntry } from "../../services";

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

export function countWork(entries: readonly ChatEntry[]): WorkCounts {
  const counts: WorkCounts = {};
  for (const entry of entries) {
    if (entry.kind !== "tool_call") continue;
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

/** The latest Markdown heading or bold lead line of streamed reasoning, like "**Planning the fix**". */
export function thinkingHeading(text: string): string | null {
  const headings = [...text.matchAll(/^\s*(?:#{1,6}\s+(.+?)|\*\*(.+?)\*\*)\s*$/gm)];
  const last = headings.at(-1);
  const heading = (last?.[1] ?? last?.[2] ?? "").trim();
  return heading === "" ? null : heading;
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

/**
 * What the running turn at the end of `entries` is doing now; `null` when nothing is running. The
 * CLI's own summary wins over the derived one, except for compaction and retries it reports itself.
 */
export function liveStatus(all: readonly ChatEntry[], summary?: string | null): LiveStatus | null {
  const entries = all.filter((entry) => entry.kind !== "status");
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
  // The CLI's own live summary only feeds the live status line.
  const entries = all.filter((entry) => entry.kind !== "status");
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
    const live = end === entries.length && entry.turnStatus === "streaming";
    const run = entries.slice(index, end);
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
