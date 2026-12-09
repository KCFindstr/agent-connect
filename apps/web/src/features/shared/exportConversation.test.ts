/** Unit tests for Markdown conversation export formatting and filename sanitization. */
import type { ChatEntry } from "../../services";
import { buildExportFilename, formatConversationMarkdown } from "./exportConversation";

function check(condition: unknown, label: string): asserts condition {
  if (!condition) throw new Error(label);
}

export function runExportConversationTests(): number {
  const time = "2026-12-09T10:15:00Z";

  // 1. Filename sanitization across special characters, accents, and empty inputs.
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

  // 2. Full Markdown transcript formatting and status skipping.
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
  check(!md.includes("Internal status line"), "skips status entries");
  check(md.includes(`### Guild Master (${time})\n\nPlease check the config.\n\nAttachments: \`notes.txt\``), "renders human message with attachments");
  check(md.includes("<details><summary>Thinking</summary>\n\nInspecting config values.\n\n</details>"), "renders thinking in details block");
  check(md.includes("> Tool: `read_file` (succeeded)"), "renders compact tool_call blockquote");
  check(md.includes("### Plan\n\n1. Update timeout\n2. Run tests"), "renders plan section");
  check(md.includes("```diff\n--- a/src/config.ts\n+++ b/src/config.ts\n@@ -1 +1 @@\n-old\n+new\n```"), "renders fenced diff block");
  check(md.includes("*compacted*"), "renders activity line");
  check(md.includes(`### Archivist (${time})\n\nUpdated the timeout.`), "renders agent message");
  check(!md.includes("\u2014"), "never uses em-dashes");

  // 3. Diff containing triple backticks uses a longer fence; omitted subtitle is skipped.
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

  return 3;
}
