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

export type ChatWireEntry = ChatWireEntryBase & (
  | { kind: "user"; text: string; clientRequestId: string | null; delivery?: ChatUserDelivery }
  | { kind: "assistant"; text: string; authorLabel: string }
  | { kind: "tool_call"; toolName: string; input: string; output: string | null; succeeded: boolean | null; category?: string }
  | { kind: "diff"; summary: string }
  | { kind: "plan"; text: string }
  | { kind: "thinking"; text: string }
  | { kind: "activity"; activity: ChatActivityKind; attempt?: number; maxAttempts?: number }
  /** The CLI's own live summary of the running turn; never shown as a row. */
  | { kind: "status"; text: string }
  /** System marker for an automated scheduled check-in turn. */
  | { kind: "scheduled_wake"; promptKey?: BuiltinWakePrompt | null }
);

/** Native turn phases: context compaction and API retries. */
export type ChatActivityKind = "compacting" | "compacted" | "retrying";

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
