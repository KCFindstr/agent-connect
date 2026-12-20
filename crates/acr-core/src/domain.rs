use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::ids::{ObjectId, PolicyRevision, PresetId, ProjectId, SeatId};

/// Supported agent harness adapters.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HarnessKind {
    Codex,
    ClaudeCode,
    Acp,
    Grok,
    Byok,
}

/// Three explicit Project-Pod collaboration modes (§3.2).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum CollaborationMode {
    /// Cross-CLI unified collaboration owned by the Rust daemon.
    #[default]
    GuildSwarm,
    /// Single-vendor native multi-agent protocol unleashed.
    NativeTeam,
    /// Multi-vendor pod where each vendor isolates native subagents/teams inside its worktree.
    HybridIsolated,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AsksQuestions {
    Native,
    PlanOnly,
    None,
}

impl HarnessKind {
    pub fn asks_questions(self) -> AsksQuestions {
        match self {
            // Grok asks through its native `_x.ai/ask_user_question` request.
            Self::ClaudeCode | Self::Grok => AsksQuestions::Native,
            Self::Codex => AsksQuestions::PlanOnly,
            Self::Acp | Self::Byok => AsksQuestions::None,
        }
    }
}

/// Per-seat approval mode (§3.3).
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, Default,
)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalMode {
    #[default]
    Manual,
    AutoWorkspace,
    Smart,
    FullControl,
}

impl ApprovalMode {
    pub fn rank(self) -> u8 {
        match self {
            Self::Manual => 0,
            Self::AutoWorkspace => 1,
            Self::Smart => 2,
            Self::FullControl => 3,
        }
    }
}

/// Per-seat world autonomy mode (§6.3).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum AutonomyMode {
    #[default]
    Living,
    WorkFocused,
    Silent,
}

/// Seat hierarchy within a Project Pod (§7.2).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum SeatRole {
    #[default]
    Lead,
    Worker,
}

/// Durable seat lifecycle independent of visual animation state (P1-10).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum SeatLifecycleState {
    #[default]
    Active,
    Retired,
}

/// Workspace trust profile for harnesses such as Claude Code (§3.6).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum TrustProfile {
    #[default]
    Untrusted,
    UserTrusted,
}

/// Dual-mode Guildhouse furniture, station & Project Carpet kinds (§7.1).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StationKind {
    CodingDesk,
    BrowserBay,
    DrawingCorner,
    ResearchNook,
    GuildWhiteboard,
    QuestBell,
    Decor,
    RugPod,
}

/// 3-tier direct subagent / native worker interaction capability (§7.2).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SubagentInteractionTier {
    /// Approvals, option pickers, traces, and cancel only.
    ApprovalAndCancel,
    /// Direct native child-thread chat (Codex Collab, Claude Teammates, addressable AGY workers).
    DirectNativeThread,
    /// Parent-bridged steering relay for ephemeral opaque subagents.
    SteerViaLead,
}

/// Concrete actions the UI may offer for a specific subagent / native worker (P1-3).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SubagentAction {
    ApproveOrAnswer,
    Cancel,
    DirectChat,
    DirectSteer,
    SteerViaLead,
}

/// Typed native child handle preserving harness-specific addressing (P1-3).
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum ChildAddressHandle {
    CodexThread { thread_id: String },
    ClaudeTeammate { teammate_id: String },
    AcpSession { session_id: String },
    AgyWorker { worker_name: String },
    ParentRelayOnly { tool_use_id: String },
}

/// Typed dispatch target for human prompts, Project-Talk, and subagent controls (P1-3).
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum DispatchTarget {
    Seat {
        seat_id: SeatId,
    },
    ProjectTalk {
        project_id: ProjectId,
    },
    SubagentDirect {
        parent_seat_id: SeatId,
        child_id: String,
        handle: ChildAddressHandle,
    },
    SubagentSteerViaLead {
        parent_seat_id: SeatId,
        child_id: String,
    },
}

/// Isometric grid coordinate on the continuous Guild Campus.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GridCoord {
    pub gx: i32,
    pub gz: i32,
}

/// Placed campus tile record (`town_tiles`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TownTile {
    pub gx: i32,
    pub gz: i32,
    pub tile_kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub variant: Option<String>,
}

/// Back wall of the Guildhouse room: NW runs along `gz` at `gx = minGx`, NE along `gx` at `gz = minGz`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WallSide {
    Nw,
    Ne,
}

/// Styled 2-tile back-wall segment (`town_walls`). `slot` covers wall cells `2 * slot` and
/// `2 * slot + 1` along its side, so a style stays in place when the room grows. Segments without
/// a row use the side default (`wall_window` on NW, `wall_wood` on NE).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TownWall {
    pub side: WallSide,
    pub slot: i32,
    pub style: String,
}

/// Placed campus furniture / station object (`town_objects`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TownObject {
    pub id: ObjectId,
    pub kind: StationKind,
    pub asset_id: String,
    pub gx: i32,
    pub gz: i32,
    pub rot: u8,
    pub project_id: Option<ProjectId>,
    /// JSON object map (never arbitrary scalar/array, P2-3).
    pub metadata: Map<String, Value>,
}

fn default_agent_wakes() -> bool {
    true
}

fn default_agent_turn_rate() -> Option<u32> {
    Some(10)
}

/// The model and thinking level a CLI's new agents start with. An empty model leaves it to the CLI.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelDefault {
    #[serde(default)]
    pub model_id: String,
    #[serde(default)]
    pub effort: Option<String>,
}

/// Per-CLI starting models, set for the whole guild or for one project.
pub type ModelDefaults = std::collections::BTreeMap<HarnessKind, ModelDefault>;

/// Project Pod domain record (`projects`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectPod {
    #[serde(default)]
    pub project_settings: ProjectSettings,
    pub id: ProjectId,
    pub name: String,
    pub repo_path: Option<String>,
    pub repo_trust_hash: Option<String>,
    #[serde(default)]
    pub trusted: bool,
    pub default_approval_mode: Option<ApprovalMode>,
    #[serde(default = "default_agent_wakes")]
    pub agent_wakes: bool,
    #[serde(default = "default_agent_turn_rate")]
    pub agent_turns_per_minute: Option<u32>,
    /// Off by default: agents share the project folder directly. When on, each agent after the first gets its own worktree.
    pub use_worktrees: bool,
    /// Starting model per CLI for agents added to this project, over the guild's.
    #[serde(default)]
    pub default_models: ModelDefaults,
    #[serde(default)]
    pub custom_instructions_md: Option<String>,
    #[serde(default)]
    pub worktree_base_branch: Option<String>,
    #[serde(default)]
    pub worktree_branch_prefix: Option<String>,
    #[serde(default)]
    pub auto_cleanup_worktrees_on_retire: bool,
    #[serde(default)]
    pub default_autonomy_mode: Option<AutonomyMode>,
    #[serde(default)]
    pub wake_debounce_seconds: Option<u32>,
    #[serde(default)]
    pub max_concurrent_turns: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_wake: Option<crate::auto_wake::AutoWakeOverride>,
    pub accent_color: String,
    /// Accessible shape/monogram pairing with accent_color (§8.3).
    pub shape_glyph: String,
    pub collaboration_mode: CollaborationMode,
    pub coordinator_seat_id: Option<SeatId>,
    pub whiteboard_object_id: Option<ObjectId>,
    pub policy_revision: PolicyRevision,
    pub orphaned_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProjectPodDraft {
    pub name: String,
    pub repo_path: String,
    pub accent_color: String,
    pub shape_glyph: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::domain::deserialize_present"
    )]
    pub collaboration_mode: Option<CollaborationMode>,
}

pub(crate) fn deserialize_present<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateProjectPodRequest {
    pub client_request_id: String,
    pub expected_daemon_epoch: i64,
    pub draft: ProjectPodDraft,
}

/// Grid footprint of a Project Carpet (`rug_pod`) on the continuous Guildhouse floor.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectRugBounds {
    pub gx: i32,
    pub gz: i32,
    pub w: u32,
    pub h: u32,
}

impl ProjectRugBounds {
    /// Whether the grid cell `(gx, gz)` lies on this carpet.
    pub fn contains(&self, gx: i32, gz: i32) -> bool {
        let (gx, gz) = (i64::from(gx), i64::from(gz));
        let (left, top) = (i64::from(self.gx), i64::from(self.gz));
        gx >= left && gz >= top && gx < left + i64::from(self.w) && gz < top + i64::from(self.h)
    }
}

/// First-class Project Carpet workspace projection for the Project Showcase & Management panel.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectWorkspaceSummary {
    pub project_id: ProjectId,
    pub repo_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git_branch: Option<String>,
    pub active_worktree_count: u32,
    pub active_seat_count: u32,
    pub pending_approval_count: u32,
    pub open_quest_count: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rug_object_id: Option<ObjectId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rug_bounds: Option<ProjectRugBounds>,
    pub spend_today_usd: f64,
    pub turns_this_hour: u32,
}

/// Partial project update payload for `update_project`.
/// For nullable fields (`repo_path`, `agent_turns_per_minute`, `coordinator_seat_id`), omitted key -> `None` (unchanged),
/// explicit JSON `null` -> `Some(None)` (clear), and value -> `Some(Some(val))`.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProjectRequest {
    pub project_id: ProjectId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub repo_path: Option<Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accent_color: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shape_glyph: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collaboration_mode: Option<CollaborationMode>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub coordinator_seat_id: Option<Option<SeatId>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_wakes: Option<bool>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub agent_turns_per_minute: Option<Option<u32>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub use_worktrees: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_models: Option<ModelDefaults>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub custom_instructions_md: Option<Option<String>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub worktree_base_branch: Option<Option<String>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub worktree_branch_prefix: Option<Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_cleanup_worktrees_on_retire: Option<bool>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub default_autonomy_mode: Option<Option<AutonomyMode>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub wake_debounce_seconds: Option<Option<u32>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub max_concurrent_turns: Option<Option<u32>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub auto_wake: Option<Option<crate::auto_wake::AutoWakeOverride>>,
    /// Optional daemon boot epoch fence; if supplied and != active epoch, rejects with Conflict (R4 P1 #2).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_daemon_epoch: Option<crate::ids::DaemonEpoch>,
}

pub(crate) fn deserialize_double_option<'de, T, D>(
    deserializer: D,
) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

/// Localized quick-prompt starter template rendered for the user's selected locale.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickPromptTemplate {
    pub id: String,
    pub label: String,
    pub prompt: String,
}

/// Reusable Agent Preset template (`agent_presets`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentPreset {
    pub id: PresetId,
    pub name: String,
    pub harness: HarnessKind,
    pub canonical_model_family: String,
    pub model_slug: String,
    pub default_approval_mode: ApprovalMode,
    pub default_autonomy_mode: AutonomyMode,
    pub character_skin_id: String,
    pub system_prompt_override: Option<String>,
}

/// Valid character appearance families matching `assets/pack-fantasy/rigs.json` & `PORTRAIT_FAMILIES`.
pub const VALID_AVATAR_FAMILIES: &[&str] = &["gemini", "claude", "gpt", "grok"];

/// Validates and normalizes an explicit per-seat avatar appearance override.
pub fn normalize_avatar_family(raw: &str) -> crate::error::CoreResult<String> {
    let trimmed = raw.trim().to_ascii_lowercase();
    if VALID_AVATAR_FAMILIES.contains(&trimmed.as_str()) {
        Ok(trimmed)
    } else {
        Err(crate::error::CoreError::rejected(
            crate::error::RejectionCode::InvalidInput,
            format!(
                "invalid avatarFamily `{raw}`; expected one of: {}",
                VALID_AVATAR_FAMILIES.join(", ")
            ),
        ))
    }
}

/// Placed Seat instance inside a Project Pod (`seat_instances`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SeatInstance {
    #[serde(default)]
    pub smart_approval: crate::approval_modes::SmartApproval,
    pub seat_id: SeatId,
    pub project_id: ProjectId,
    pub preset_id: PresetId,
    pub display_name: String,
    pub harness: HarnessKind,
    /// Optional explicit driver identifier (e.g. `acp-antigravity`, `acp-gemini-cli`) reserved for
    /// multi-vendor harnesses so future ACP additions never break persisted `harness` columns.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub driver_id: Option<String>,
    pub canonical_model_family: String,
    /// Optional per-seat character appearance override (`gemini` | `claude` | `gpt` | `grok`).
    /// When `None`, the UI defaults to `canonical_model_family`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar_family: Option<String>,
    pub model_slug: String,
    #[serde(default)]
    pub effort: Option<String>,
    pub seat_role: SeatRole,
    pub lifecycle_state: SeatLifecycleState,
    pub role_monogram: Option<String>,
    pub seat_object_id: Option<ObjectId>,
    pub approval_mode: ApprovalMode,
    pub autonomy_mode: AutonomyMode,
    pub trust_profile: TrustProfile,
    pub user_paused: bool,
    #[serde(default)]
    pub user_asleep: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_wake: Option<crate::auto_wake::AutoWakeOverride>,
}

/// Whether a live subagent is actively working or resting idle waiting for follow-up work.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SubagentLifecycleState {
    #[default]
    Running,
    Idle,
}

/// Live summary of an active native subagent or teammate attached to a Seat.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubagentSummary {
    pub child_id: String,
    pub parent_seat_id: SeatId,
    pub parent_child_id: Option<String>,
    pub nickname: String,
    pub role_label: String,
    pub native_thread_id: Option<String>,
    pub address_handle: ChildAddressHandle,
    pub interaction_tier: SubagentInteractionTier,
    pub supported_actions: Vec<SubagentAction>,
    pub depth: u8,
    pub status_label: String,
    pub active_tool: Option<String>,
    pub pending_approval_count: u32,
    #[serde(default)]
    pub lifecycle_state: SubagentLifecycleState,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProjectSettingsState {
    #[default]
    None,
    Accepted,
    Changed,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSettings {
    pub state: ProjectSettingsState,
    pub files: Vec<String>,
    pub current_hash: Option<String>,
}
