/** Formats chat timeline entries as Markdown, loads full paginated threads, and downloads `.md` files. */
import type { ChatAgentExchangeEntry, ChatEntry, ChatMessageEntry, ChatThreadKey, ChatThreads } from "../../services";
import { chatEntryKey, compareChatEntries, reconcileChatEntry } from "../../services/chatHistory";
import { downloadText } from "./download";
import { exchangeCopies } from "./workSummary";

export const DEFAULT_EXPORT_PAGE_LIMIT = 64;

export type ConversationExportErrorCode = "scope_changed" | "invalid_cursor" | "history_unavailable";

export class ConversationExportError extends Error {
  readonly code: ConversationExportErrorCode;

  constructor(code: ConversationExportErrorCode, message?: string) {
    super(message ?? code);
    this.name = "ConversationExportError";
    this.code = code;
  }
}

export interface ChatHistoryPageFetcher {
  (query: {
    threadKey?: string;
    beforeSeq?: number;
    limit?: number;
  }): Promise<{ threads: ChatThreads; cursors: Record<string, number | null> }>;
}

export interface LoadFullConversationOptions {
  threadKey: ChatThreadKey;
  fetchPage: ChatHistoryPageFetcher;
  getLiveEntries: () => readonly ChatEntry[];
  isScopeActive?: () => boolean;
  pageSize?: number;
}

export function resolveNextConversationCursor(
  beforeSeq: number | undefined,
  rawNextCursor: number | null | undefined,
  seenCursors: ReadonlySet<number>,
): number | null {
  const nextCursor = rawNextCursor ?? null;
  if (nextCursor === null) return null;
  if (
    typeof nextCursor !== "number" ||
    !Number.isFinite(nextCursor) ||
    nextCursor < 0 ||
    (beforeSeq !== undefined && nextCursor >= beforeSeq) ||
    seenCursors.has(nextCursor)
  ) {
    throw new ConversationExportError("invalid_cursor", `Invalid chat history pagination cursor: ${String(rawNextCursor)}`);
  }
  return nextCursor;
}

export function mergeConversationEntries(
  fetchedPagesNewestFirst: readonly (readonly ChatEntry[])[],
  liveEntries: readonly ChatEntry[],
): ChatEntry[] {
  const byKey = new Map<string, ChatEntry>();
  const keyById = new Map<string, string>();

  const insert = (entry: ChatEntry): void => {
    const entryKey = chatEntryKey(entry);
    const existingKey = byKey.has(entryKey) ? entryKey : keyById.get(entry.id);
    if (existingKey === undefined) {
      byKey.set(entryKey, entry);
      keyById.set(entry.id, entryKey);
      return;
    }
    const existing = byKey.get(existingKey)!;
    const merged = reconcileChatEntry(existing, entry);
    const nextKey = chatEntryKey(merged);
    if (nextKey !== existingKey) {
      byKey.delete(existingKey);
    }
    byKey.set(nextKey, merged);
    keyById.set(existing.id, nextKey);
    keyById.set(entry.id, nextKey);
    keyById.set(merged.id, nextKey);
  };

  for (let i = fetchedPagesNewestFirst.length - 1; i >= 0; i -= 1) {
    const page = fetchedPagesNewestFirst[i];
    if (!page) continue;
    for (const entry of page) insert(entry);
  }
  for (const entry of liveEntries) {
    insert(entry);
  }

  return [...byKey.values()].sort(compareChatEntries);
}

export async function loadFullConversationEntries(options: LoadFullConversationOptions): Promise<ChatEntry[]> {
  const { threadKey, fetchPage, getLiveEntries, isScopeActive, pageSize = DEFAULT_EXPORT_PAGE_LIMIT } = options;
  const checkScope = (): void => {
    if (isScopeActive && !isScopeActive()) {
      throw new ConversationExportError("scope_changed", "Session scope changed while loading conversation history");
    }
  };

  const fetchedPages: (readonly ChatEntry[])[] = [];
  const seenCursors = new Set<number>();
  let beforeSeq: number | undefined;

  while (true) {
    checkScope();
    const page = await fetchPage({
      threadKey,
      limit: pageSize,
      ...(beforeSeq !== undefined ? { beforeSeq } : {}),
    });
    checkScope();
    fetchedPages.push(page.threads[threadKey] ?? []);
    const nextCursor = resolveNextConversationCursor(beforeSeq, page.cursors[threadKey], seenCursors);
    if (nextCursor === null) break;
    seenCursors.add(nextCursor);
    beforeSeq = nextCursor;
  }

  checkScope();
  return mergeConversationEntries(fetchedPages, getLiveEntries());
}

export interface FormatConversationMarkdownOptions {
  title: string;
  subtitle?: string | null;
  entries: readonly ChatEntry[];
  /** What the transcript calls the user. */
  userName?: string;
}

function messageAuthorLabel(entry: ChatMessageEntry, userName: string | undefined): string {
  if (entry.author === "human" && userName) return userName;
  const label = entry.authorLabel.trim();
  if (label !== "") return label;
  if (entry.author === "human") return "Guild Master";
  if (entry.author === "system") return "System";
  return "Agent";
}

function longestBacktickRun(text: string): number {
  let max = 0;
  let current = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "`") {
      current += 1;
      if (current > max) max = current;
    } else {
      current = 0;
    }
  }
  return max;
}

function formatEntryMarkdown(entry: ChatEntry, userName: string | undefined, copies: readonly ChatAgentExchangeEntry[]): string | null {
  switch (entry.kind) {
    case "status":
      return null;
    case "scheduled_wake": {
      const label = entry.promptKey ? entry.promptKey.replace(/_/g, " ") : "custom";
      return `*Check-in · ${label} (${entry.createdAt})*`;
    }
    case "quota_resume":
      return `*Quota recovered · continuing automatically (${entry.createdAt})*`;
    case "message": {
      const header = `### ${messageAuthorLabel(entry, userName)} (${entry.createdAt})`;
      const bodyParts: string[] = [];
      if (entry.text.trim() !== "") {
        bodyParts.push(entry.text.trimEnd());
      }
      const attachments = entry.attachments ?? [];
      if (attachments.length > 0) {
        bodyParts.push(`Attachments: ${attachments.map((item) => `\`${item.name}\``).join(", ")}`);
      }
      return bodyParts.length > 0 ? `${header}\n\n${bodyParts.join("\n\n")}` : header;
    }
    case "plan":
      return `### Plan\n\n${entry.text.trimEnd()}`;
    case "tool_call":
      return `> Tool: \`${entry.toolName}\` (${entry.status})`;
    case "diff": {
      const fence = "`".repeat(Math.max(3, longestBacktickRun(entry.unifiedDiff) + 1));
      const block = `${fence}diff\n${entry.unifiedDiff.replace(/\n$/, "")}\n${fence}`;
      const path = entry.filePath.trim();
      return path !== "" ? `File: \`${path}\`\n\n${block}` : block;
    }
    case "thinking":
      return `<details><summary>Thinking</summary>\n\n${entry.text.trim()}\n\n</details>`;
    case "activity": {
      const detail =
        entry.attempt !== null && entry.maxAttempts !== null
          ? `${entry.activity} (${entry.attempt}/${entry.maxAttempts})`
          : entry.activity;
      return `*${detail}*`;
    }
    case "agent_exchange": {
      const outgoing = entry.direction === "to";
      const peer = (outgoing ? entry.toSeatId : entry.fromSeatId) === "human" && userName ? userName : `@${entry.peerLabel}`;
      const heading = outgoing ? `Message to ${[peer, ...copies.map((copy) => `@${copy.peerLabel}`)].join(", ")}` : `Message from ${peer}`;
      return `### ${heading} (${entry.createdAt})\n\n${entry.text.trimEnd()}`;
    }
    case "command_result":
      return `> Command \`${entry.commandLabel}\`: ${entry.text}`;
  }
}

/** Renders a clean Markdown transcript for the given conversation entries. */
export function formatConversationMarkdown(options: FormatConversationMarkdownOptions): string {
  const title = options.title.trim() || "Conversation";
  const sections: string[] = [`# ${title}`];
  const subtitle = options.subtitle?.trim() ?? "";
  if (subtitle !== "") {
    sections.push(`*${subtitle}*`);
  }
  const copies = exchangeCopies(options.entries);
  const copyIds = new Set([...copies.values()].flat().map((entry) => entry.id));
  for (const entry of options.entries) {
    if (copyIds.has(entry.id)) continue;
    const formatted = formatEntryMarkdown(entry, options.userName, copies.get(entry.id) ?? []);
    if (formatted !== null) {
      sections.push(formatted);
    }
  }
  return `${sections.join("\n\n")}\n`;
}

/** Sanitizes a conversation title into a cross-platform lowercase `.md` filename. */
export function buildExportFilename(title: string, now: Date = new Date()): string {
  const rawSlug = title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const slug = (rawSlug || "conversation").slice(0, 64).replace(/-+$/g, "") || "conversation";
  const safeDate = Number.isNaN(now.getTime()) ? new Date() : now;
  const datePart = safeDate.toISOString().slice(0, 10);
  return `${slug}-${datePart}.md`;
}

/** Downloads a Markdown string as a UTF-8 `.md` file in the browser. */
export function downloadMarkdownFile(filename: string, content: string): void {
  downloadText(content, filename, "text/markdown");
}
