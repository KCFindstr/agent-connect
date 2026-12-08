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
  | { kind: "tool_call"; toolName: string; input: string; output: string | null; succeeded: boolean | null }
  | { kind: "diff"; summary: string }
  | { kind: "plan"; text: string }
);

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
