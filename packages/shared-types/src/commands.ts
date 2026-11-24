import type { HarnessKind } from "./domain";
import type {
  CatalogRevision,
  ClientRequestId,
  ConnGen,
  IsoTimestamp,
  OperationId,
  PolicyRevision,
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

export type CommandArgSchema =
  | { kind: "none" }
  | { kind: "freeform"; hint: string }
  | { kind: "structured"; jsonSchema: Record<string, unknown> };

export type CommandArgs =
  | { kind: "raw"; text: string }
  | { kind: "structured"; values: Record<string, unknown> };

export interface CommandCatalogScope {
  harness: HarnessKind;
  cliVersion: string;
  sessionGen: ConnGen;
  canonicalCwd: string;
  policyRevision: PolicyRevision;
  settingsHash: string;
}

export interface CommandEntry {
  commandId: string;
  displayName: string;
  nativeSpelling: string;
  description: string | null;
  source: CommandSource;
  execClass: CommandExecClass;
  availability: CommandAvailability;
  argHint: string | null;
  argSchema?: CommandArgSchema;
  hasShellPreExec: boolean;
  unverified: boolean;
  schedulingPolicy: CommandSchedulingPolicy;
}

export interface CommandCatalog {
  seatId: SeatId;
  catalogRevision: CatalogRevision;
  scope?: CommandCatalogScope | null;
  stale: boolean;
  cached: boolean;
  entries: CommandEntry[];
  updatedAt: IsoTimestamp;
}

/** Completion replacement indices are UTF-16 code units matching JS string slicing (P1-5). */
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
  structuredArgs?: CommandArgs | null;
  clientRequestId: ClientRequestId;
}

export interface AttributedContextBlock {
  sourceKind: string;
  sourceLabel: string;
  content: string;
}

export type PromptInputEnvelope =
  | {
      kind: "literal_prompt";
      text: string;
      attributedContext: AttributedContextBlock[];
    }
  | {
      kind: "registry_command";
      request: CommandInvokeRequest;
    };

export type PtyHandoffState =
  | "awaiting_terminal_boundary"
  | "ready_to_attach"
  | "active_pty"
  | "reconciling"
  | "completed"
  | "aborted";

/** Opaque desktop-only PTY lease (never leaks raw argv/cwd spawn recipe, P1-6). */
export interface TerminalHandoffLease {
  leaseId: string;
  seatId: SeatId;
  commandId: string;
  state: PtyHandoffState;
  sameSessionSupported: boolean;
  expiresAt: IsoTimestamp;
}

export type CommandInvokeResponse =
  | { kind: "dispatched"; operationId: OperationId }
  | { kind: "terminal_handoff"; lease: TerminalHandoffLease }
  | { kind: "guild_result"; message: string }
  | { kind: "rejected"; code: RejectionCode; reason: string };
