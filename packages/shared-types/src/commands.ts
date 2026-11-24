import type {
  CatalogRevision,
  ClientRequestId,
  IsoTimestamp,
  OperationId,
  RejectionCode,
  SeatId,
} from "./ids";

export type CommandSource =
  | "claude"
  | "codex"
  | "acp"
  | "guild"
  | "skill"
  | "plugin";

export type CommandExecClass =
  | "passthrough"
  | "mapped_rpc"
  | "guild_reimplemented"
  | "pty_only"
  | "blocked";

export type CommandAvailability =
  | "available"
  | "cached_offline"
  | "desktop_only"
  | "unavailable";

export type CommandSchedulingPolicy =
  | "queue_on_turn_slot"
  | "immediate_control"
  | "exclusive_pty_lease";

export interface CommandEntry {
  commandId: string;
  displayName: string;
  nativeSpelling: string;
  description: string | null;
  source: CommandSource;
  execClass: CommandExecClass;
  availability: CommandAvailability;
  argHint: string | null;
  hasShellPreExec: boolean;
  unverified: boolean;
  schedulingPolicy: CommandSchedulingPolicy;
}

export interface CommandCatalog {
  seatId: SeatId;
  catalogRevision: CatalogRevision;
  stale: boolean;
  cached: boolean;
  entries: CommandEntry[];
  updatedAt: IsoTimestamp;
}

export interface CompletionCandidate {
  value: string;
  label: string;
  detail: string | null;
  replaceStart: number;
  replaceEnd: number;
}

export interface CommandInvokeRequest {
  targetSeatId: SeatId;
  catalogRevision: CatalogRevision;
  commandId: string;
  args: string;
  clientRequestId: ClientRequestId;
}

export interface TerminalHandoffLease {
  leaseId: string;
  seatId: SeatId;
  commandId: string;
  argv: string[];
  cwd: string;
  expiresAt: IsoTimestamp;
}

export type CommandInvokeResponse =
  | { kind: "dispatched"; operationId: OperationId }
  | { kind: "terminal_handoff"; lease: TerminalHandoffLease }
  | { kind: "guild_result"; message: string }
  | { kind: "rejected"; code: RejectionCode; reason: string };
