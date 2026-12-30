import type { BuiltinWakePrompt } from "./autoWake";
import type { DaemonEpoch, IsoTimestamp, ProjectId, SeatId } from "./ids";

import type { PromptAttachment } from "./policy";

export type ChatTurnStatus = "streaming" | "completed" | "failed" | "interrupted" | "indeterminate";

interface ChatWireEntryBase {
  id: string;
  seq: number;
  seatId: SeatId;
  projectId: ProjectId;
  threadKey: string;
  turnId: string;
  createdAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
  rewoundAt?: IsoTimestamp;
  turnStatus: ChatTurnStatus;
  truncated: boolean;
  attachments?: PromptAttachment[];
}

export type ChatUserDelivery = "sending" | "queued" | "delivered" | "canceled" | "failed" | "unknown";

export interface ToolField {
  key: string;
  value: string;
}

export type FileReadAction = "read" | "list";
export type FileEditAction = "edit" | "write" | "delete" | "move";
export type SearchScope = "workspace" | "web" | "glob";
export type SubagentCommandAction = "invoke" | "message" | "manage";

/** Semantic tool command parsed by the originating CLI / ACP vendor driver. */
export type ParsedToolCommand =
  | {
      kind: "file_read";
      action: FileReadAction;
      path: string;
      startLine?: number;
      endLine?: number;
      offset?: number;
      limit?: number;
    }
  | {
      kind: "file_edit";
      action: FileEditAction;
      path: string;
      oldPath?: string;
      paths?: string[];
      oldText?: string;
      newText?: string;
      editCount?: number;
      append?: boolean;
      overwrite?: boolean;
    }
  | {
      kind: "shell";
      command: string;
      cwd?: string;
      description?: string;
      actions?: string[];
      background?: boolean;
    }
  | {
      kind: "search";
      scope: SearchScope;
      query: string;
      path?: string;
      glob?: string;
      domain?: string;
    }
  | {
      kind: "web_fetch";
      url: string;
      prompt?: string;
    }
  | {
      kind: "mcp";
      server: string;
      tool: string;
      isWorld: boolean;
      args?: ToolField[];
    }
  | {
      kind: "subagent";
      action: SubagentCommandAction;
      role?: string;
      agentType?: string;
      prompt?: string;
      subAction?: string;
      recipient?: string;
    }
  | {
      kind: "unknown";
      toolName: string;
    };

/** Decoded, human-readable tool output parsed by the originating CLI / ACP vendor driver. */
export type ParsedToolOutput =
  | { kind: "empty" }
  | { kind: "text"; text: string; summary?: string }
  | { kind: "structured"; summary?: string; fields?: ToolField[]; unwrappedFromString?: boolean };

/** A `/btw` side chat that went along with a message, as it was called then. It may be closed by now. */
export interface ChatBtwMention {
  btwId: string;
  title: string;
}

/** A pinned artifact as it was called when the message was sent. */
export interface ChatArtifactMention {
  artifactId: string;
  title: string;
}

/** A comment on lines or on an image region that went along with a message. */
export interface ChatSentComment {
  /** What it is about, such as `app.ts (L3-L9)`. */
  label: string;
  text: string;
}

/** What a sent message names or took along, for the chat to show. The files are `attachments`. */
export interface ChatMessageRefs {
  /** The text starts with a `/command` that ran as one. */
  isCommand?: boolean;
  /** Project files the text names as `@path`. */
  fileMentions?: readonly string[];
  artifactMentions?: readonly ChatArtifactMention[];
  comments?: readonly ChatSentComment[];
  /** The `/btw` side chats that went along. */
  btwMentions?: readonly ChatBtwMention[];
}

export type ChatWireEntry = ChatWireEntryBase & (
  | ({ kind: "user"; text: string; clientRequestId: string | null; delivery?: ChatUserDelivery } & ChatMessageRefs)
  | { kind: "assistant"; text: string; authorLabel: string }
  | {
      kind: "tool_call";
      toolName: string;
      input: string;
      output: string | null;
      succeeded: boolean | null;
      category?: string;
      parsedCommand?: ParsedToolCommand;
      parsedOutput?: ParsedToolOutput;
    }
  | { kind: "diff"; summary: string }
  | { kind: "plan"; text: string }
  | { kind: "thinking"; text: string }
  | { kind: "activity"; activity: ChatActivityKind; attempt?: number; maxAttempts?: number }
  /** The CLI's own live summary of the running turn; never shown as a row. */
  | { kind: "status"; text: string }
  /** System marker for an automated scheduled check-in turn. */
  | { kind: "scheduled_wake"; promptKey?: BuiltinWakePrompt | null }
  /** Starts a turn that continues the work a usage limit stopped. */
  | { kind: "quota_resume" }
  /** Persisted inter-agent or Guild Master peer exchange card shown in both seat timelines. */
  | {
      kind: "agent_exchange";
      direction: "to" | "from";
      fromSeatId: SeatId;
      toSeatId: SeatId;
      peerLabel: string;
      mode: "ask" | "handoff" | "answer" | "notify";
      text: string;
      /** The Whiteboard post it came from: a post to several agents has one card per recipient. */
      postId?: string;
      delivery?: "queued" | "delivered" | "failed";
    }
);

/** Native turn phases: context compaction and API retries. */
export type ChatActivityKind = "compacting" | "compacted" | "compaction_failed" | "retrying";

export interface ChatHistoryRequest {
  expectedDaemonEpoch: DaemonEpoch;
  threadKey?: string;
  beforeSeq?: number;
  limit?: number;
}

export interface ChatThreadPage {
  threadKey: string;
  entries: ChatWireEntry[];
  nextCursor: number | null;
}

export interface ChatHistoryPage {
  daemonEpoch: DaemonEpoch;
  threads: ChatThreadPage[];
}
