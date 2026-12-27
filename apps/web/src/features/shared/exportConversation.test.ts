import type { ChatEntry, ChatMessageEntry } from "../../services";
import {
  ConversationExportError,
  buildExportFilename,
  formatConversationMarkdown,
  loadFullConversationEntries,
  mergeConversationEntries,
  resolveNextConversationCursor,
} from "./exportConversation";
import { userNickname } from "../../stores/selectors";

function check(condition: unknown, label: string): asserts condition {
  if (!condition) throw new Error(label);
}

export function runExportConversationTests(): number {
  const time = "2026-12-09T10:15:00Z";

  const fixedDate = new Date("2026-12-09T12:00:00Z");
  check(
    buildExportFilename("Agent Name", fixedDate) === "agent-name-2026-12-09.md",
    "sanitizes basic title to lowercase slug with date",
  );
  check(
    buildExportFilename("Café: Fix <Win\\Path>? / *Test*", fixedDate) === "cafe-fix-win-path-test-2026-12-09.md",
    "strips accents and OS-unsafe characters",
  );
  check(
    buildExportFilename("   ---   ", fixedDate) === "conversation-2026-12-09.md",
    "falls back to conversation when title has no alphanumeric chars",
  );
  const longFilename = buildExportFilename("a".repeat(120), fixedDate);
  check(
    longFilename === `${"a".repeat(64)}-2026-12-09.md`,
    "truncates overly long slugs cleanly",
  );

  const entries: ChatEntry[] = [
    {
      kind: "status",
      id: "status-1",
      seatId: "seat-1",
      createdAt: time,
      text: "Internal status line",
    },
    {
      kind: "message",
      id: "msg-1",
      author: "human",
      authorLabel: "Guild Master",
      seatId: "seat-1",
      createdAt: time,
      text: "Please check the config.",
      attachments: [
        {
          attachmentId: "att-1",
          name: "notes.txt",
          mime: "text/plain",
          kind: "text",
          sizeBytes: 12,
          width: null,
          height: null,
          available: true,
          createdAt: time,
        },
      ],
    },
    {
      kind: "thinking",
      id: "think-1",
      seatId: "seat-1",
      createdAt: time,
      updatedAt: time,
      text: "Inspecting config values.",
    },
    {
      kind: "tool_call",
      id: "tool-1",
      seatId: "seat-1",
      createdAt: time,
      toolName: "read_file",
      title: "Read config",
      input: "{}",
      output: "ok",
      status: "succeeded",
    },
    {
      kind: "plan",
      id: "plan-1",
      seatId: "seat-1",
      turnId: "turn-1",
      createdAt: time,
      text: "1. Update timeout\n2. Run tests",
    },
    {
      kind: "diff",
      id: "diff-1",
      seatId: "seat-1",
      createdAt: time,
      filePath: "src/config.ts",
      unifiedDiff: "--- a/src/config.ts\n+++ b/src/config.ts\n@@ -1 +1 @@\n-old\n+new",
    },
    {
      kind: "activity",
      id: "act-1",
      seatId: "seat-1",
      createdAt: time,
      activity: "compacted",
      attempt: null,
      maxAttempts: null,
    },
    {
      kind: "quota_resume",
      id: "resume-1",
      seatId: "seat-1",
      turnId: "turn-2",
      createdAt: time,
    },
    {
      kind: "message",
      id: "msg-2",
      author: "agent",
      authorLabel: "Archivist",
      seatId: "seat-1",
      createdAt: time,
      text: "Updated the timeout.",
    },
  ];

  const md = formatConversationMarkdown({
    title: "Archivist",
    subtitle: "Project: Guildhouse",
    entries,
  });

  check(md.startsWith("# Archivist\n\n*Project: Guildhouse*\n\n"), "includes title and optional subtitle");
  const named = formatConversationMarkdown({ title: "Archivist", entries, userName: "Knight" });
  check(named.includes(`### Knight (${time})\n\nPlease check the config.`) && !named.includes("Guild Master"), "calls the user by their nickname");
  check(userNickname({ preferredUserName: "  Knight " }) === "Knight" && userNickname({ preferredUserName: " " }) === "" && userNickname(null) === "", "nickname from settings");
  check(!md.includes("Internal status line"), "skips status entries");
  check(md.includes(`### Guild Master (${time})\n\nPlease check the config.\n\nAttachments: \`notes.txt\``), "renders human message with attachments");
  check(md.includes("<details><summary>Thinking</summary>\n\nInspecting config values.\n\n</details>"), "renders thinking in details block");
  check(md.includes("> Tool: `read_file` (succeeded)"), "renders compact tool_call blockquote");
  check(md.includes("### Plan\n\n1. Update timeout\n2. Run tests"), "renders plan section");
  check(md.includes("```diff\n--- a/src/config.ts\n+++ b/src/config.ts\n@@ -1 +1 @@\n-old\n+new\n```"), "renders fenced diff block");
  check(md.includes("*compacted*"), "renders activity line");
  check(md.includes(`*Quota recovered · continuing automatically (${time})*`), "renders quota_resume marker");
  check(md.includes(`### Archivist (${time})\n\nUpdated the timeout.`), "renders agent message");
  check(!md.includes("\u2014"), "never uses em-dashes");

  const toBoth = ["Claude", "Gemini"].map((peerLabel): ChatEntry => ({
    kind: "agent_exchange", id: peerLabel, createdAt: time, direction: "to", fromSeatId: "seat-1", toSeatId: peerLabel,
    peerLabel, mode: "notify", text: "Please read the design.", postId: "post-1",
  }));
  const postMd = formatConversationMarkdown({ title: "Archivist", entries: toBoth });
  check(
    postMd === `# Archivist\n\n### Message to @Claude, @Gemini (${time})\n\nPlease read the design.\n`,
    "writes one post to two agents once",
  );

  const nestedFenceMd = formatConversationMarkdown({
    title: "Fence Test",
    subtitle: null,
    entries: [
      {
        kind: "diff",
        id: "diff-2",
        seatId: "seat-1",
        createdAt: time,
        filePath: "",
        unifiedDiff: "+```ts\n+const x = 1;\n+```",
      },
    ],
  });
  check(!nestedFenceMd.includes("*null*"), "omits null subtitle");
  check(nestedFenceMd.includes("````diff\n+```ts\n+const x = 1;\n+```\n````"), "uses longer fence when diff contains triple backticks");

  const attachment = {
    attachmentId: "att-2",
    name: "spec.md",
    mime: "text/markdown",
    kind: "text" as const,
    sizeBytes: 24,
    width: null,
    height: null,
    available: true,
    createdAt: "2026-12-09T10:02:00Z",
  };
  const pageOlder: ChatEntry[] = [
    {
      kind: "message",
      id: "wire-1",
      seq: 1,
      turnId: "turn-1",
      author: "human",
      authorLabel: "Guild Master",
      seatId: null,
      createdAt: "2026-12-09T10:00:00Z",
      updatedAt: "2026-12-09T10:00:00Z",
      text: "First question",
    },
    {
      kind: "message",
      id: "wire-2",
      seq: 2,
      turnId: "turn-1",
      author: "agent",
      authorLabel: "Archivist",
      seatId: "seat-1",
      createdAt: "2026-12-09T10:01:00Z",
      updatedAt: "2026-12-09T10:01:00Z",
      text: "First answer",
    },
  ];
  const pageNewer: ChatEntry[] = [
    pageOlder[1]!,
    {
      kind: "message",
      id: "wire-3",
      seq: 3,
      turnId: "turn-2",
      clientRequestId: "crq-3",
      author: "human",
      authorLabel: "Guild Master",
      seatId: null,
      createdAt: "2026-12-09T10:02:00Z",
      updatedAt: "2026-12-09T10:02:00Z",
      text: "Second question",
    },
    {
      kind: "message",
      id: "wire-4",
      seq: 4,
      turnId: "turn-2",
      turnStatus: "streaming",
      author: "agent",
      authorLabel: "Archivist",
      seatId: "seat-1",
      createdAt: "2026-12-09T10:03:00Z",
      updatedAt: "2026-12-09T10:03:01Z",
      text: "Partial stream",
    },
  ];
  const liveEntries: ChatEntry[] = [
    {
      kind: "message",
      id: "local-3",
      clientRequestId: "crq-3",
      author: "human",
      authorLabel: "Guild Master",
      seatId: null,
      createdAt: "2026-12-09T10:02:00Z",
      text: "Second question",
      delivery: "delivered",
      attachments: [attachment],
    },
    {
      kind: "message",
      id: "wire-4",
      seq: 4,
      turnId: "turn-2",
      turnStatus: "completed",
      author: "agent",
      authorLabel: "Archivist",
      seatId: "seat-1",
      createdAt: "2026-12-09T10:03:00Z",
      updatedAt: "2026-12-09T10:03:05Z",
      text: "Complete live answer",
    },
    {
      kind: "command_result",
      id: "cmd-local-1",
      commandLabel: "/compact",
      text: "Compacted",
      tone: "success",
      createdAt: "2026-12-09T10:04:00Z",
    },
    {
      kind: "message",
      id: "local-sending-5",
      clientRequestId: "crq-5",
      author: "human",
      authorLabel: "Guild Master",
      seatId: null,
      createdAt: "2026-12-09T10:05:00Z",
      text: "Unsent local echo",
      delivery: "sending",
    },
  ];
  const merged = mergeConversationEntries([pageNewer, pageOlder], liveEntries);
  check(merged.length === 6, "dedups overlapping pages and optimistic prompt while retaining local echoes");
  check(
    merged.map((entry) => entry.id).join(",") === "wire-1,wire-2,wire-3,wire-4,cmd-local-1,local-sending-5",
    "orders merged pages and local entries chronologically",
  );
  const reconciledPrompt = merged[2] as ChatMessageEntry;
  check(
    reconciledPrompt.attachments?.[0]?.attachmentId === "att-2" && reconciledPrompt.seq === 3,
    "reconciles settled prompt with local attachments intact",
  );
  const reconciledLive = merged[3] as ChatMessageEntry;
  check(reconciledLive.text === "Complete live answer", "retains fresher live streaming update over staler fetched page");

  const seen = new Set<number>([10]);
  check(resolveNextConversationCursor(10, null, seen) === null, "null cursor ends pagination");
  check(resolveNextConversationCursor(10, 5, seen) === 5, "strictly decreasing cursor advances pagination");
  for (const bad of [10, 11, -1, Number.NaN]) {
    let threw = false;
    try {
      resolveNextConversationCursor(10, bad, seen);
    } catch (error) {
      threw = error instanceof ConversationExportError && error.code === "invalid_cursor";
    }
    check(threw, `rejects invalid/stalled cursor ${String(bad)}`);
  }

  return 5;
}

export async function runExportConversationAsyncTests(): Promise<number> {
  const threadKey = "seat-1";
  const msg = (id: string, seq: number, text: string, createdAt: string): ChatMessageEntry => ({
    kind: "message",
    id,
    seq,
    turnId: `turn-${seq}`,
    author: "agent",
    authorLabel: "Archivist",
    seatId: threadKey,
    createdAt,
    updatedAt: createdAt,
    text,
  });

  const requestedBefore: Array<number | undefined> = [];
  const full = await loadFullConversationEntries({
    threadKey,
    pageSize: 2,
    fetchPage: async (query) => {
      check(query.threadKey === threadKey, "passes threadKey on every page request");
      requestedBefore.push(query.beforeSeq);
      if (query.beforeSeq === undefined) {
        return {
          threads: { [threadKey]: [msg("m3", 3, "Three", "2026-12-09T10:03:00Z")] },
          cursors: { [threadKey]: 3 },
        };
      }
      if (query.beforeSeq === 3) {
        return {
          threads: { [threadKey]: [] },
          cursors: { [threadKey]: 2 },
        };
      }
      return {
        threads: { [threadKey]: [msg("m1", 1, "One", "2026-12-09T10:01:00Z")] },
        cursors: { [threadKey]: null },
      };
    },
    getLiveEntries: () => [
      {
        kind: "command_result",
        id: "cmd-live",
        commandLabel: "/status",
        text: "OK",
        tone: "info",
        createdAt: "2026-12-09T10:04:00Z",
      },
    ],
    isScopeActive: () => true,
  });
  check(requestedBefore.join(",") === ",3,2", "paginates across all pages including empty intermediate page");
  check(full.map((entry) => entry.id).join(",") === "m1,m3,cmd-live", "combines all pages with live local entry");

  let active = true;
  let scopeFailed = false;
  try {
    await loadFullConversationEntries({
      threadKey,
      fetchPage: async () => {
        active = false;
        return {
          threads: { [threadKey]: [msg("m2", 2, "Two", "2026-12-09T10:02:00Z")] },
          cursors: { [threadKey]: 2 },
        };
      },
      getLiveEntries: () => [],
      isScopeActive: () => active,
    });
  } catch (error) {
    scopeFailed = error instanceof ConversationExportError && error.code === "scope_changed";
  }
  check(scopeFailed, "aborts with scope_changed when session scope changes mid-pagination");

  let fetchFailed = false;
  try {
    await loadFullConversationEntries({
      threadKey,
      fetchPage: async (query) => {
        if (query.beforeSeq === undefined) {
          return {
            threads: { [threadKey]: [msg("m2", 2, "Two", "2026-12-09T10:02:00Z")] },
            cursors: { [threadKey]: 2 },
          };
        }
        throw new Error("network down");
      },
      getLiveEntries: () => [],
      isScopeActive: () => true,
    });
  } catch (error) {
    fetchFailed = error instanceof Error && error.message === "network down";
  }
  check(fetchFailed, "propagates pagination error instead of omitting older pages");

  let cursorFailed = false;
  try {
    await loadFullConversationEntries({
      threadKey,
      fetchPage: async (query) => ({
        threads: { [threadKey]: [msg("m2", 2, "Two", "2026-12-09T10:02:00Z")] },
        cursors: { [threadKey]: query.beforeSeq === undefined ? 2 : 2 },
      }),
      getLiveEntries: () => [],
      isScopeActive: () => true,
    });
  } catch (error) {
    cursorFailed = error instanceof ConversationExportError && error.code === "invalid_cursor";
  }
  check(cursorFailed, "aborts with invalid_cursor when pagination cursor stalls");

  return 4;
}
