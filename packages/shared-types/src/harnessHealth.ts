import type { ApprovalMode, HarnessKind, SmartApproval } from "./domain";
import type { IsoTimestamp } from "./ids";

import type { AttachmentSupport } from "./policy";

export type HarnessInstallState = "ready" | "untested_version" | "signed_out" | "outdated" | "handshake_failed" | "blocked" | "missing";
export type HarnessAuth = "signed_in" | "signed_out" | "unknown";

export interface HarnessQuotaWindow {
  label: string;
  usedPercent: number | null;
  windowMinutes: number | null;
  resetsAt: IsoTimestamp | null;
}

export interface HarnessModelOption {
  smartApproval?: SmartApproval;
  /** The model an alias such as `opus` stands for right now, when the CLI says so. */
  resolvedModel?: string;
  id: string;
  label: string;
  isDefault: boolean;
  efforts: string[];
  effortsUnverified?: boolean;
  defaultEffort: string | null;
  description: string | null;
  attachmentSupport?: AttachmentSupport;
  inputs: ("text" | "image" | "audio" | "video" | "pdf")[] | null;
}

export interface ApprovalModeEffect {
  asksFor: ("edit" | "command" | "network" | "outside_workspace")[];
  sandbox: "read_only" | "workspace" | "none" | "cli_default";
  network: boolean;
  reviewer: "user" | "cli";
}

export type WindowsSandbox = "ready" | "missing" | "unknown" | "not_applicable";

export interface HarnessHealth {
  approvalModeEffects?: Record<ApprovalMode, ApprovalModeEffect>;
  smartApproval?: SmartApproval;
  projectFilesIsolated?: boolean;
  windowsSandbox?: WindowsSandbox;
  harness: HarnessKind;
  displayName: string;
  state: HarnessInstallState;
  version: string | null;
  testedVersion: string | null;
  minimumVersion: string | null;
  displayPath: string | null;
  executableOverride?: string;
  auth: HarnessAuth;
  accountLabel: string | null;
  quota: HarnessQuotaWindow[];
  models: HarnessModelOption[];
  attachmentSupport?: AttachmentSupport;
  modelChange?: "next_turn" | "new_session";
  reasonCode: string | null;
  checkedAt: IsoTimestamp;
}

export type CompanionHarnessHealth = Omit<HarnessHealth, "displayPath" | "executableOverride" | "quota">;
export type HarnessSignInCommand = "codex login" | "claude auth login" | "agy acp --login" | "grok login --oauth";
export type HarnessSignInPhase = "starting" | "waiting_for_browser" | "finished";
export type HarnessSignInStatus = "succeeded" | "cancelled" | "failed" | "timed_out";

export interface HarnessSignInResult {
  harness: HarnessKind;
  status: HarnessSignInStatus;
  authUrl: string | null;
  message: string | null;
  health: HarnessHealth[];
}

export interface SetupState {
  completedAt: IsoTimestamp | null;
  lastStep: string | null;
}

export type SetupStatePatch = Partial<SetupState>;

export interface RepositoryInspection {
  isGit: boolean;
  branch: string | null;
  /** Null when the status could not be read within the limits (a very large or shared repository). */
  dirty: boolean | null;
  remoteHost: string | null;
  displayName: string;
}
