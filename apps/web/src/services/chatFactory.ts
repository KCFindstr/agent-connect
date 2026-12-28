/** Constructors for chat timeline entries (shared by the store's optimistic writes and the sandbox). */
import type { MessageMode, SeatId } from "@acr/shared-types";

import { randomId } from "./requestId";
import type {
  ChatAgentExchangeEntry,
  ChatCommandResultEntry,
  ChatDeliveryState,
  ChatDiffEntry,
  ChatMessageEntry,
  ChatTone,
  ChatToolCallEntry,
  ToolCallStatus,
} from "./types";

function at(createdAt?: string): string {
  return createdAt ?? new Date().toISOString();
}

export function humanMessage(text: string, delivery?: ChatDeliveryState, createdAt?: string): ChatMessageEntry {
  return {
    kind: "message",
    id: randomId("msg"),
    createdAt: at(createdAt),
    author: "human",
    authorLabel: "Guild Master",
    seatId: null,
    text,
    delivery,
  };
}

export function agentMessage(seatId: SeatId, authorLabel: string, text: string, createdAt?: string): ChatMessageEntry {
  return { kind: "message", id: randomId("msg"), createdAt: at(createdAt), author: "agent", authorLabel, seatId, text };
}

export function systemMessage(text: string, createdAt?: string): ChatMessageEntry {
  return {
    kind: "message",
    id: randomId("msg"),
    createdAt: at(createdAt),
    author: "system",
    authorLabel: "Guild",
    seatId: null,
    text,
  };
}

export function toolCallEntry(
  seatId: SeatId,
  toolName: string,
  title: string,
  input: string,
  output: string | null,
  status: ToolCallStatus,
  createdAt?: string,
): ChatToolCallEntry {
  return { kind: "tool_call", id: randomId("tool"), createdAt: at(createdAt), seatId, toolName, title, input, output, status };
}

export function diffEntry(seatId: SeatId, filePath: string, unifiedDiff: string, createdAt?: string): ChatDiffEntry {
  return { kind: "diff", id: randomId("diff"), createdAt: at(createdAt), seatId, filePath, unifiedDiff };
}

export function exchangeEntry(
  direction: "to" | "from",
  fromSeatId: SeatId,
  toSeatId: SeatId,
  peerLabel: string,
  mode: MessageMode | "answer",
  text: string,
  createdAt?: string,
  id?: string,
  postId?: string,
): ChatAgentExchangeEntry {
  return {
    kind: "agent_exchange",
    id: id ?? randomId("xchg"),
    createdAt: at(createdAt),
    direction,
    fromSeatId,
    toSeatId,
    peerLabel,
    mode,
    text,
    postId,
    delivery: "delivered",
  };
}

export function commandResultEntry(commandLabel: string, text: string, tone: ChatTone): ChatCommandResultEntry {
  return { kind: "command_result", id: randomId("cmd"), createdAt: at(), commandLabel, text, tone };
}
