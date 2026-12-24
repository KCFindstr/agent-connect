import type { SeatAutoWake } from "./autoWake";
import type { ApprovalMode, AutonomyMode, HarnessKind, SeatRole } from "./domain";
import type { DaemonEpoch, ObjectId, ProjectId, SeatId } from "./ids";

export type ManagedHarnessKind = Exclude<HarnessKind, "byok">;

export interface SeatSettings {
  harness: ManagedHarnessKind;
  family: string;
  modelId: string;
  effort: string | null;
  approvalMode: ApprovalMode;
  autonomyMode: AutonomyMode;
}

export type SeatSettingsDraft = Omit<SeatSettings, "approvalMode" | "autonomyMode"> &
  Partial<Pick<SeatSettings, "approvalMode" | "autonomyMode">>;

export interface CreateSeatPresetDraft {
  name: string;
  settings: SeatSettingsDraft;
}

export interface SeatPresetDraft {
  name: string;
  settings: SeatSettings;
}

export interface SeatPreset extends SeatPresetDraft {
  id: string;
  builtIn: boolean;
}

export type SeatSource =
  | { kind: "preset"; presetId: string }
  | { kind: "custom"; settings: SeatSettingsDraft };

export interface SeatDraft {
  projectId: ProjectId;
  displayName: string;
  seatObjectId: ObjectId | null;
  seatRole: SeatRole;
  source: SeatSource;
}

export interface CreateSeatRequest {
  expectedDaemonEpoch: DaemonEpoch;
  clientRequestId: string;
  draft: SeatDraft;
}

export interface ForkSeatRequest {
  expectedDaemonEpoch: DaemonEpoch;
  clientRequestId: string;
  sourceSeatId: SeatId;
  displayName?: string | null;
  seatObjectId?: ObjectId | null;
}

export interface UpdateSeatPatch {
  displayName?: string;
  modelId?: string;
  effort?: string | null;
  approvalMode?: ApprovalMode;
  autonomyMode?: AutonomyMode;
  /** Absent = unchanged, `null` = clear the config. */
  autoWake?: SeatAutoWake | null;
  avatarFamily?: string | null;
}

export interface UpdateSeatRequest extends UpdateSeatPatch {
  expectedDaemonEpoch: DaemonEpoch;
  seatId: SeatId;
}

export type SeatRelocationStrategy = "same_pod" | "summary_fork" | "summon_new";

export interface SeatRelocationRequest {
  seatId: SeatId;
  targetProjectId: ProjectId;
  targetObjectId: ObjectId | null;
  strategy: SeatRelocationStrategy;
  expectedDaemonEpoch?: DaemonEpoch;
}

export type WorkspaceTrustEntryKind = "hooks" | "mcp_servers" | "instruction_file" | "skill" | "plugin" | "permission" | "command";

export interface WorkspaceTrustEntry {
  harness: ManagedHarnessKind;
  kind: WorkspaceTrustEntryKind;
  name: string;
  relativePath: string;
}

export interface ProjectTrustInspection {
  projectId: ProjectId;
  settingsHash: string;
  entries: WorkspaceTrustEntry[];
  untrustedLaunchLimits: { harness: ManagedHarnessKind; reasonCode: string }[];
}

export interface RestoreSeatRequest {
  seatId: SeatId;
  seatObjectId?: ObjectId;
}
