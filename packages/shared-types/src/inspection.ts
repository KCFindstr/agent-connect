import type { ApprovalMode, AutonomyMode, HarnessKind, TrustProfile } from "./domain";
import type { IsoTimestamp, RejectionCode, SeatId } from "./ids";
import type { ApprovalChoice, ApprovalRiskClass } from "./runtime";

export type CheckStatus = "ok" | "warning" | "failed" | "unavailable";

export interface DiagnosticCheck {
  id: string;
  status: CheckStatus;
  detail: string | null;
}

export interface GrowingTable {
  table: string;
  rows: number;
  oldestAt: IsoTimestamp | null;
}

export interface RetentionSettings {
  activityRetention: number;
  /** 0 keeps everything. */
  usageRetentionDays: number;
}

export interface AppDiagnostics {
  appVersion: string;
  daemonVersion: string;
  daemonEpoch: number;
  dataDir: string;
  databasePath: string;
  databaseBytes: number | null;
  walBytes: number | null;
  growingTables: GrowingTable[];
  retention: RetentionSettings & { quotaRetentionDays: number };
  logPaths: string[];
  checks: DiagnosticCheck[];
  codexTrustMismatch: { count: number; folders: string[] };
}

export interface BriefingText {
  text: string;
  truncated: boolean;
}

export interface BriefingTool {
  name: string;
  description: string;
  needsApproval: boolean;
}

export interface BriefingInstructionFile {
  relativePath: string;
  bytes: number;
  loaded: boolean;
}

export interface SeatBriefingSnapshot {
  personaSection: BriefingText | null;
  worldPrompt: BriefingText | null;
  tools: BriefingTool[];
  workingFolder: string | null;
  executableDisplayPath: string | null;
  arguments: string[];
  environmentNames: string[];
  approvalSettings: Record<string, string>;
  sandbox: string | null;
  approvalMode: ApprovalMode;
  autonomyMode: AutonomyMode;
  autonomySettings: Record<string, string>;
  requestedModel: string | null;
  effort: string | null;
  actualModel: string | null;
  actualEffort?: string | null;
  nativeSessionId: string | null;
  projectInstructionFiles: BriefingInstructionFile[];
  trustProfile: TrustProfile;
  blockedCode: RejectionCode | null;
  asksQuestions: "native" | "plan_only" | "none";
  userCodexMcpServers: string[];
  userClaudeMcpServers: string[];
}

export interface SeatBriefing {
  seatId: SeatId;
  /** Null while its CLI is not running. */
  current: SeatBriefingSnapshot | null;
  nextLaunch: SeatBriefingSnapshot;
}

export type TranscriptItem =
  | { kind: "user" | "agent_message" | "reasoning_summary"; text: string }
  | { kind: "tool_call"; name: string; input: string | null; output: string | null }
  | { kind: "file_change"; path: string | null; summary: string | null; diff: string | null }
  | { kind: "approval"; title: string; risk: ApprovalRiskClass | null; chosen: ApprovalChoice | null };

export interface TurnTranscript {
  attachmentNames?: string[];
  items: TranscriptItem[];
  /** Whose record it is: the CLI's own session, or what this app stored. */
  source: Exclude<HarnessKind, "byok"> | "app";
  truncated: boolean;
}

export type TranscriptQuery = { opId: string } | { seatId: SeatId; harnessSessionId: string; turnId: string };
