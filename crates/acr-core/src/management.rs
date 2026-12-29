/// Maximum active seats in a project, across all model families.
pub const MAX_ACTIVE_AGENTS_PER_PROJECT: usize = 64;

use serde::{Deserialize, Serialize};

use crate::domain::{deserialize_double_option, ApprovalMode, AutonomyMode, HarnessKind, SeatRole};
use crate::ids::{DaemonEpoch, ObjectId, PresetId, ProjectId, SeatId};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SeatSettings {
    pub harness: HarnessKind,
    pub family: String,
    pub model_id: String,
    pub effort: Option<String>,
    pub approval_mode: ApprovalMode,
    pub autonomy_mode: AutonomyMode,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SeatSettingsDraft {
    pub harness: HarnessKind,
    pub family: String,
    pub model_id: String,
    pub effort: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::domain::deserialize_present"
    )]
    pub approval_mode: Option<ApprovalMode>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::domain::deserialize_present"
    )]
    pub autonomy_mode: Option<AutonomyMode>,
}

impl SeatSettingsDraft {
    pub fn resolve(&self, defaults: &crate::settings::GuildSettings) -> SeatSettings {
        SeatSettings {
            harness: self.harness,
            family: self.family.clone(),
            model_id: self.model_id.clone(),
            effort: self.effort.clone(),
            approval_mode: self
                .approval_mode
                .unwrap_or_else(|| defaults.effective_approval_mode_for(self.harness)),
            autonomy_mode: self.autonomy_mode.unwrap_or(defaults.default_autonomy_mode),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateSeatPresetDraft {
    pub name: String,
    pub settings: SeatSettingsDraft,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SeatPresetDraft {
    pub name: String,
    pub settings: SeatSettings,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SeatPreset {
    pub id: PresetId,
    pub built_in: bool,
    pub name: String,
    pub settings: SeatSettings,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum SeatSource {
    Preset { preset_id: PresetId },
    Custom { settings: SeatSettingsDraft },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SeatDraft {
    pub project_id: ProjectId,
    pub display_name: String,
    pub seat_object_id: Option<ObjectId>,
    pub seat_role: SeatRole,
    pub source: SeatSource,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateSeatRequest {
    pub expected_daemon_epoch: DaemonEpoch,
    pub client_request_id: String,
    pub draft: SeatDraft,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateSeatRequest {
    pub expected_daemon_epoch: DaemonEpoch,
    pub seat_id: SeatId,
    pub display_name: Option<String>,
    pub model_id: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub effort: Option<Option<String>>,
    pub approval_mode: Option<ApprovalMode>,
    pub autonomy_mode: Option<AutonomyMode>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub auto_wake: Option<Option<crate::auto_wake::SeatAutoWake>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub avatar_family: Option<Option<String>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SeatRelocationStrategy {
    SamePod,
    SummaryFork,
    SummonNew,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SeatRelocationRequest {
    pub expected_daemon_epoch: DaemonEpoch,
    pub seat_id: SeatId,
    pub target_project_id: ProjectId,
    pub target_object_id: Option<ObjectId>,
    pub strategy: SeatRelocationStrategy,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceTrustEntryKind {
    Hooks,
    McpServers,
    InstructionFile,
    Skill,
    Plugin,
    Permission,
    Command,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceTrustEntry {
    pub harness: HarnessKind,
    pub kind: WorkspaceTrustEntryKind,
    pub name: String,
    pub relative_path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceTrustLimit {
    pub harness: HarnessKind,
    pub reason_code: String,
}

pub const REVIEW_HASH_PREFIX: &str = "acr-be4:";

pub fn is_workspace_review_hash(hash: &str) -> bool {
    hash.strip_prefix(REVIEW_HASH_PREFIX).is_some_and(|digest| {
        digest.len() == 64
            && digest
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectTrustInspection {
    pub project_id: ProjectId,
    pub settings_hash: String,
    pub entries: Vec<WorkspaceTrustEntry>,
    pub untrusted_launch_limits: Vec<WorkspaceTrustLimit>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RestoreSeatRequest {
    pub seat_id: SeatId,
    pub seat_object_id: Option<ObjectId>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ForkSeatRequest {
    pub expected_daemon_epoch: DaemonEpoch,
    pub client_request_id: String,
    pub source_seat_id: SeatId,
    #[serde(default)]
    pub display_name: Option<String>,
    #[serde(default)]
    pub seat_object_id: Option<ObjectId>,
}
