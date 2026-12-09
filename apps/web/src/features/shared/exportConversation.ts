/** Formats chat timeline entries as Markdown and triggers browser downloads. */
import type { ChatEntry, ChatMessageEntry } from "../../services";

export interface FormatConversationMarkdownOptions {
  title: string;
  subtitle?: string | null;
  entries: readonly ChatEntry[];
}

function messageAuthorLabel(entry: ChatMessageEntry): string {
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

function formatEntryMarkdown(entry: ChatEntry): string | null {
  switch (entry.kind) {
    case "status":
      return null;
    case "message": {
      const header = `### ${messageAuthorLabel(entry)} (${entry.createdAt})`;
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
      const heading = entry.direction === "to" ? `Message to @${entry.peerLabel}` : `Message from @${entry.peerLabel}`;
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
  for (const entry of options.entries) {
    const formatted = formatEntryMarkdown(entry);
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
  const blob = new Blob([content], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.style.display = "none";
  document.body.appendChild(link);
  try {
    link.click();
  } finally {
    link.remove();
    URL.revokeObjectURL(url);
  }
}
