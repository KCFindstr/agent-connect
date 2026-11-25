//! Guild settings, Build Mode edit/undo actions, and welcoming Starter Campus Seed.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::domain::{
    AgentPreset, ApprovalMode, AutonomyMode, CollaborationMode, HarnessKind, ProjectPod,
    SeatInstance, SeatLifecycleState, SeatRole, StationKind, TownObject, TownTile, TrustProfile,
};
use crate::ids::{ObjectId, ProjectId};
use crate::policy::RemoteApprovalPolicy;

/// User-configurable Guild settings persisted in SQLite `daemon_meta` (`guild_settings`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GuildSettings {
    pub locale: String,
    pub reduce_motion: bool,
    pub creative_unlock_all: bool,
    pub keep_awake_on_ac: bool,
    pub default_approval_mode: ApprovalMode,
    pub default_autonomy_mode: AutonomyMode,
    pub default_collaboration_mode: CollaborationMode,
    pub remote_approval_policy: RemoteApprovalPolicy,
    pub allow_world_look_screenshots: bool,
    pub wake_debounce_seconds: u32,
    pub default_causal_wake_budget: u32,
}

impl Default for GuildSettings {
    fn default() -> Self {
        Self {
            locale: "en".to_string(),
            reduce_motion: false,
            creative_unlock_all: false,
            keep_awake_on_ac: false,
            default_approval_mode: ApprovalMode::Manual,
            default_autonomy_mode: AutonomyMode::WorkFocused,
            default_collaboration_mode: CollaborationMode::GuildSwarm,
            remote_approval_policy: RemoteApprovalPolicy::LowAndMediumOnly,
            allow_world_look_screenshots: false,
            wake_debounce_seconds: 30,
            default_causal_wake_budget: 6,
        }
    }
}

/// Build-Mode mutation request applied to the Campus layout.
/// Removing a desk NEVER cascade-deletes a project — it orphans the project to Project Storage (§7.1).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum BuildEditRequest {
    PlaceObject {
        object: TownObject,
    },
    MoveObject {
        object_id: ObjectId,
        gx: i32,
        gz: i32,
        rot: u8,
    },
    RemoveObject {
        object_id: ObjectId,
    },
    SetTile {
        tile: TownTile,
    },
    RemoveTile {
        gx: i32,
        gz: i32,
    },
    RestoreOrphanedProject {
        project_id: ProjectId,
        desk_object_id: ObjectId,
    },
    /// Exact undo inverse for `RestoreOrphanedProject` preserving desk position & prior orphan state (P1-18).
    UnassignDeskProject {
        desk_object_id: ObjectId,
        previous_project_id: Option<ProjectId>,
        reorphan_project_id: Option<ProjectId>,
    },
}

/// Reversible Build-Mode snapshot entry enabling instant Undo (§7.1).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildUndoEntry {
    pub undo_id: String,
    pub description: String,
    pub inverse: BuildEditRequest,
    pub created_at: chrono::DateTime<chrono::Utc>,
}

/// Welcoming sunlit PCR-inspired Guildhouse starter layout seeded on first launch.
pub struct StarterCampusSeed {
    pub tiles: Vec<TownTile>,
    pub projects: Vec<ProjectPod>,
    pub objects: Vec<TownObject>,
    pub presets: Vec<AgentPreset>,
    pub seats: Vec<SeatInstance>,
}

impl StarterCampusSeed {
    /// Builds the default sunlit Guildhouse starter layout matching `assets/pack-default/` IDs.
    pub fn build() -> Self {
        let now = chrono::Utc::now();
        let mut tiles = Vec::new();
        // 10x10 sunlit Guildhouse floor + cream-stone courtyard border + woven pod rug.
        for gx in 0..10 {
            for gz in 0..10 {
                let tile_kind = if (2..=5).contains(&gx) && (2..=5).contains(&gz) {
                    "rug_pod"
                } else if gx >= 8 || gz >= 8 {
                    "tile_stone"
                } else {
                    "tile_wood"
                };
                tiles.push(TownTile {
                    gx,
                    gz,
                    tile_kind: tile_kind.to_string(),
                    variant: None,
                });
            }
        }

        let starter_project_id = "proj-starter-guild".to_string();
        let whiteboard_obj_id = "obj-whiteboard-1".to_string();
        let desk_claude_id = "obj-desk-claude".to_string();
        let desk_gpt_id = "obj-desk-gpt".to_string();
        let desk_gemini_id = "obj-desk-gemini".to_string();

        let projects = vec![ProjectPod {
            id: starter_project_id.clone(),
            name: "Guild Starter Atelier".to_string(),
            repo_path: None,
            repo_trust_hash: None,
            accent_color: "#F59E0B".to_string(),
            shape_glyph: "✦".to_string(),
            collaboration_mode: CollaborationMode::GuildSwarm,
            allow_multiple_seats_per_family: false,
            coordinator_seat_id: Some("seat-claude-lead".to_string()),
            whiteboard_object_id: Some(whiteboard_obj_id.clone()),
            policy_revision: 1,
            orphaned_at: None,
            created_at: now,
        }];

        let meta = |label: &str| {
            let mut m = Map::new();
            m.insert("label".to_string(), Value::String(label.to_string()));
            m
        };

        let objects = vec![
            TownObject {
                id: desk_claude_id.clone(),
                kind: StationKind::CodingDesk,
                asset_id: "coding_desk".to_string(),
                gx: 2,
                gz: 3,
                rot: 0,
                project_id: Some(starter_project_id.clone()),
                metadata: meta("Claude Coding Desk"),
            },
            TownObject {
                id: desk_gpt_id.clone(),
                kind: StationKind::CodingDesk,
                asset_id: "coding_desk".to_string(),
                gx: 4,
                gz: 3,
                rot: 0,
                project_id: Some(starter_project_id.clone()),
                metadata: meta("GPT Coding Desk"),
            },
            TownObject {
                id: desk_gemini_id.clone(),
                kind: StationKind::CodingDesk,
                asset_id: "coding_desk".to_string(),
                gx: 3,
                gz: 5,
                rot: 1,
                project_id: Some(starter_project_id.clone()),
                metadata: meta("Gemini Coding Desk"),
            },
            TownObject {
                id: whiteboard_obj_id,
                kind: StationKind::GuildWhiteboard,
                asset_id: "whiteboard".to_string(),
                gx: 3,
                gz: 1,
                rot: 0,
                project_id: Some(starter_project_id.clone()),
                metadata: meta("Guild Whiteboard"),
            },
            TownObject {
                id: "obj-browser-bay-1".to_string(),
                kind: StationKind::BrowserBay,
                asset_id: "browser_bay".to_string(),
                gx: 6,
                gz: 2,
                rot: 0,
                project_id: Some(starter_project_id.clone()),
                metadata: meta("Browser / CUA Bay"),
            },
            TownObject {
                id: "obj-drawing-corner-1".to_string(),
                kind: StationKind::DrawingCorner,
                asset_id: "drawing_corner".to_string(),
                gx: 7,
                gz: 4,
                rot: 0,
                project_id: None,
                metadata: meta("Drawing Corner"),
            },
            TownObject {
                id: "obj-research-nook-1".to_string(),
                kind: StationKind::ResearchNook,
                asset_id: "research_nook".to_string(),
                gx: 1,
                gz: 6,
                rot: 0,
                project_id: None,
                metadata: meta("Research Nook"),
            },
            TownObject {
                id: "obj-quest-bell-1".to_string(),
                kind: StationKind::QuestBell,
                asset_id: "quest_bell".to_string(),
                gx: 5,
                gz: 1,
                rot: 0,
                project_id: Some(starter_project_id.clone()),
                metadata: meta("Guild Quest Bell"),
            },
            TownObject {
                id: "obj-cafe-1".to_string(),
                kind: StationKind::Decor,
                asset_id: "prop_cafe".to_string(),
                gx: 7,
                gz: 7,
                rot: 0,
                project_id: None,
                metadata: meta("Guild Café Table"),
            },
            TownObject {
                id: "obj-plant-1".to_string(),
                kind: StationKind::Decor,
                asset_id: "prop_plant".to_string(),
                gx: 1,
                gz: 1,
                rot: 0,
                project_id: None,
                metadata: meta("Sunlit Fern"),
            },
            TownObject {
                id: "obj-lantern-1".to_string(),
                kind: StationKind::Decor,
                asset_id: "prop_lantern".to_string(),
                gx: 8,
                gz: 2,
                rot: 0,
                project_id: None,
                metadata: meta("Warm Guild Lantern"),
            },
        ];

        let presets = vec![
            AgentPreset {
                id: "preset-claude".to_string(),
                name: "Claude (Claude Code)".to_string(),
                harness: HarnessKind::ClaudeCode,
                canonical_model_family: "claude".to_string(),
                model_slug: "claude-sonnet-4-5".to_string(),
                default_approval_mode: ApprovalMode::Manual,
                default_autonomy_mode: AutonomyMode::WorkFocused,
                character_skin_id: "claude".to_string(),
                system_prompt_override: None,
            },
            AgentPreset {
                id: "preset-gpt".to_string(),
                name: "GPT (Codex)".to_string(),
                harness: HarnessKind::Codex,
                canonical_model_family: "gpt".to_string(),
                model_slug: "gpt-5.4".to_string(),
                default_approval_mode: ApprovalMode::Manual,
                default_autonomy_mode: AutonomyMode::WorkFocused,
                character_skin_id: "gpt".to_string(),
                system_prompt_override: None,
            },
            AgentPreset {
                id: "preset-gemini".to_string(),
                name: "Gemini / Hagemi (ACP)".to_string(),
                harness: HarnessKind::Acp,
                canonical_model_family: "gemini".to_string(),
                model_slug: "gemini-2.5-pro".to_string(),
                default_approval_mode: ApprovalMode::Manual,
                default_autonomy_mode: AutonomyMode::WorkFocused,
                character_skin_id: "gemini".to_string(),
                system_prompt_override: None,
            },
        ];

        let seats = vec![
            SeatInstance {
                seat_id: "seat-claude-lead".to_string(),
                project_id: starter_project_id.clone(),
                preset_id: "preset-claude".to_string(),
                display_name: "Claude".to_string(),
                harness: HarnessKind::ClaudeCode,
                canonical_model_family: "claude".to_string(),
                model_slug: "claude-sonnet-4-5".to_string(),
                seat_role: SeatRole::Lead,
                lifecycle_state: SeatLifecycleState::Active,
                role_monogram: Some("C".to_string()),
                seat_object_id: Some(desk_claude_id),
                approval_mode: ApprovalMode::Manual,
                autonomy_mode: AutonomyMode::WorkFocused,
                trust_profile: TrustProfile::Untrusted,
                keep_warm: false,
                user_paused: false,
            },
            SeatInstance {
                seat_id: "seat-gpt-lead".to_string(),
                project_id: starter_project_id.clone(),
                preset_id: "preset-gpt".to_string(),
                display_name: "GPT".to_string(),
                harness: HarnessKind::Codex,
                canonical_model_family: "gpt".to_string(),
                model_slug: "gpt-5.4".to_string(),
                seat_role: SeatRole::Lead,
                lifecycle_state: SeatLifecycleState::Active,
                role_monogram: Some("G".to_string()),
                seat_object_id: Some(desk_gpt_id),
                approval_mode: ApprovalMode::Manual,
                autonomy_mode: AutonomyMode::WorkFocused,
                trust_profile: TrustProfile::Untrusted,
                keep_warm: false,
                user_paused: false,
            },
            SeatInstance {
                seat_id: "seat-gemini-lead".to_string(),
                project_id: starter_project_id,
                preset_id: "preset-gemini".to_string(),
                display_name: "Hagemi".to_string(),
                harness: HarnessKind::Acp,
                canonical_model_family: "gemini".to_string(),
                model_slug: "gemini-2.5-pro".to_string(),
                seat_role: SeatRole::Lead,
                lifecycle_state: SeatLifecycleState::Active,
                role_monogram: Some("H".to_string()),
                seat_object_id: Some(desk_gemini_id),
                approval_mode: ApprovalMode::Manual,
                autonomy_mode: AutonomyMode::WorkFocused,
                trust_profile: TrustProfile::Untrusted,
                keep_warm: false,
                user_paused: false,
            },
        ];

        Self {
            tiles,
            projects,
            objects,
            presets,
            seats,
        }
    }
}
