import type { CommandCatalog, CommandEntry, DispatchTarget } from "@acr/shared-types";

import type { ChatMessageEntry } from "../../../services";
import { useGuildStore } from "../../../stores";
import { draftKey, readDraft, resetDraftMemoryCache } from "./drafts";
import { resendChatMessage } from "./resendMessage";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`resendMessage.test: ${message}`);
}

const SEAT = "seat-1";
const TARGET: DispatchTarget = { kind: "seat", seatId: SEAT };

function command(commandId: string, nativeSpelling: string): CommandEntry {
  return {
    commandId,
    displayName: nativeSpelling,
    nativeSpelling,
    description: null,
    source: "claude",
    execClass: "passthrough",
    availability: "available",
    argHint: null,
    hasShellPreExec: false,
    unverified: false,
    schedulingPolicy: "queue_on_turn_slot",
  };
}

function message(overrides: Partial<ChatMessageEntry>): ChatMessageEntry {
  return {
    id: "op-1",
    createdAt: "2026-12-29T00:00:00Z",
    kind: "message",
    author: "human",
    authorLabel: "Guild Master",
    seatId: null,
    text: "",
    delivery: "failed",
    ...overrides,
  };
}

export async function runResendMessageTests(): Promise<number> {
  const before = useGuildStore.getState();
  const sent: unknown[][] = [];
  const ran: unknown[][] = [];
  const counts = (): string => `${sent.length} sent, ${ran.length} run`;
  const catalog: CommandCatalog = {
    seatId: SEAT,
    catalogRevision: 7,
    stale: false,
    cached: false,
    entries: [command("skill:review", "/review"), command("claude.compact", "/compact")],
    updatedAt: "2026-12-29T00:00:00Z",
  };
  useGuildStore.setState({
    commandCatalogsBySeat: { [SEAT]: catalog },
    submitPrompt: async (...args) => {
      sent.push(args);
      return null;
    },
    invokeSlashCommand: async (...args) => {
      ran.push(args);
      return null;
    },
  });
  try {
    // 1. Everything the message named goes along again.
    await resendChatMessage(
      message({ text: "read @src/a.ts", fileMentions: ["src/a.ts"], artifactMentions: [{ artifactId: "art-1", title: "Plan" }], comments: [{ label: "a.ts L3", text: "why?" }] }),
      TARGET,
      SEAT,
    );
    const extras = sent[0]?.[2] as Record<string, unknown>;
    assert(counts() === "1 sent, 0 run" && sent[0]?.[1] === "read @src/a.ts" && !("command" in extras), "plain text is sent as text");
    assert(JSON.stringify(extras.mentions) === '[{"path":"src/a.ts"}]', "with its files");
    assert(JSON.stringify(extras.artifactMentions).includes("art-1") && JSON.stringify(extras.sentComments).includes("why?"), "artifacts and comments");

    // 2. A skill is a message that runs as a command, `/compact` is a command of its own.
    await resendChatMessage(message({ text: "/review the diff", isCommand: true }), TARGET, SEAT);
    const skill = (sent[1]?.[2] as { command?: { commandId: string; args: string; catalogRevision: number } }).command;
    assert(skill?.commandId === "skill:review" && skill.args === "the diff" && skill.catalogRevision === 7, "a skill runs again as a skill");
    await resendChatMessage(message({ text: "/compact", isCommand: true }), TARGET, SEAT);
    assert(counts() === "2 sent, 1 run" && ran[0]?.[0] === SEAT, "a command of the CLI runs again as one");

    // 3. A command that is gone never goes out as plain text: the message box shows it instead.
    resetDraftMemoryCache();
    await resendChatMessage(message({ text: "/gone now", isCommand: true }), TARGET, SEAT);
    assert(counts() === "2 sent, 1 run" && readDraft(draftKey("panel", TARGET)).text === "/gone now", "an unknown command waits in the message box");

    // 4. Nothing left to send.
    await resendChatMessage(message({ text: "  " }), TARGET, SEAT);
    assert(counts() === "2 sent, 1 run", "an empty message is not sent");
    return 4;
  } finally {
    resetDraftMemoryCache();
    useGuildStore.setState({ commandCatalogsBySeat: before.commandCatalogsBySeat, submitPrompt: before.submitPrompt, invokeSlashCommand: before.invokeSlashCommand });
  }
}
