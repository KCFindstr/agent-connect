//! Guild settings, Build Mode edit/undo actions, and welcoming Starter Campus Seed.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::domain::{
    AgentPreset, ApprovalMode, AutonomyMode, CollaborationMode, HarnessKind, ProjectPod,
    SeatInstance, SeatLifecycleState, SeatRole, StationKind, TownObject, TownTile, TownWall,
    TrustProfile, WallSide,
};
use crate::error::{CoreError, CoreResult, RejectionCode};
use crate::ids::{validate_single_component_id, ObjectId, ProjectId};
use crate::policy::RemoteApprovalPolicy;

fn default_guild_locale() -> String {
    "en".to_string()
}

pub const DEFAULT_ACTIVITY_RETENTION: u32 = 20_000;

fn default_activity_retention() -> u32 {
    DEFAULT_ACTIVITY_RETENTION
}

fn default_wake_debounce_seconds() -> u32 {
    5
}

pub const DEFAULT_STAY_AWAKE_MINUTES: u32 = 15;
pub const MAX_STAY_AWAKE_MINUTES: u32 = 1440;

fn default_stay_awake_minutes() -> Option<u32> {
    Some(DEFAULT_STAY_AWAKE_MINUTES)
}

fn is_false(v: &bool) -> bool {
    !*v
}

fn default_true() -> bool {
    true
}

fn default_guild_settings_schema_v1() -> u32 {
    1
}

/// User-configurable Guild settings persisted in SQLite `daemon_meta` (`guild_settings`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GuildSettings {
    #[serde(default = "default_guild_settings_schema_v1")]
    pub schema_version: u32,
    #[serde(default = "default_guild_locale")]
    pub locale: String,
    #[serde(default)]
    pub reduce_motion: bool,
    #[serde(default)]
    pub creative_unlock_all: bool,
    #[serde(default)]
    pub keep_awake_on_ac: bool,
    #[serde(default)]
    pub default_approval_mode: ApprovalMode,
    #[serde(default)]
    pub default_autonomy_mode: AutonomyMode,
    #[serde(default)]
    pub default_collaboration_mode: CollaborationMode,
    #[serde(default)]
    pub remote_approval_policy: RemoteApprovalPolicy,
    #[serde(default)]
    pub allow_world_look_screenshots: bool,
    /// When true, `acr_world` tools only show and reach agents of the caller's own project: a
    /// `campus` scope anonymizes other projects and peer messages stay inside the project.
    /// When false, `campus` scope names every agent and peer messages may cross projects.
    #[serde(default = "default_true")]
    pub scope_agents_to_projects: bool,
    #[serde(default = "default_wake_debounce_seconds")]
    pub wake_debounce_seconds: u32,
    #[serde(default = "default_activity_retention")]
    pub activity_retention: u32,
    #[serde(default)]
    pub usage_retention_days: u32,
    /// Starting model per CLI for new agents; a project's own choice wins.
    #[serde(default)]
    pub default_models: crate::domain::ModelDefaults,
    /// Optional global name/title agents use to address the user across default personas.
    #[serde(default)]
    pub preferred_user_name: String,
    /// Minutes a character stays visually awake after finishing work (`Some(0)` = sleep right away,
    /// `None` = always awake unless manually put to sleep).
    #[serde(default = "default_stay_awake_minutes")]
    pub stay_awake_minutes: Option<u32>,
    /// Guild-wide default schedule for agent auto wakes (off by default).
    #[serde(default)]
    pub auto_wake: crate::auto_wake::AutoWakeSettings,
    /// Monotonically incremented optimistic concurrency revision so stale clients cannot overwrite
    /// newer settings saved elsewhere.
    #[serde(default)]
    pub revision: u64,
}

impl Default for GuildSettings {
    fn default() -> Self {
        Self {
            schema_version: default_guild_settings_schema_v1(),
            locale: "en".to_string(),
            reduce_motion: false,
            creative_unlock_all: false,
            keep_awake_on_ac: false,
            default_approval_mode: ApprovalMode::Manual,
            default_autonomy_mode: AutonomyMode::Living,
            default_collaboration_mode: CollaborationMode::GuildSwarm,
            remote_approval_policy: RemoteApprovalPolicy::LowAndMediumOnly,
            allow_world_look_screenshots: false,
            scope_agents_to_projects: true,
            wake_debounce_seconds: 5,
            activity_retention: DEFAULT_ACTIVITY_RETENTION,
            usage_retention_days: 0,
            default_models: Default::default(),
            preferred_user_name: String::new(),
            stay_awake_minutes: Some(DEFAULT_STAY_AWAKE_MINUTES),
            auto_wake: crate::auto_wake::AutoWakeSettings::default(),
            revision: 0,
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RugSize {
    #[serde(default)]
    pub w: u32,
    #[serde(default)]
    pub h: u32,
}

/// Build-Mode mutation request applied to the Guildhouse Campus layout.
/// Removing a desk NEVER cascade-deletes a project; it orphans the project to Project Storage (§7.1).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum BuildEditRequest {
    Batch {
        label: String,
        edits: Vec<BuildEditRequest>,
    },
    PlaceObject {
        object: TownObject,
    },
    MoveObject {
        object_id: ObjectId,
        gx: i32,
        gz: i32,
        rot: u8,
        /// Optional project binding update (e.g. linking a `rug_pod` carpet to a Project Pod).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        project_id: Option<ProjectId>,
        /// When true, clears `project_id` to NULL (preserves lossless undo for binding an unbound object).
        #[serde(default, skip_serializing_if = "is_false")]
        clear_project_id: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        rug_size: Option<RugSize>,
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
    /// Restyles one 2-tile back-wall segment.
    SetWall {
        wall: TownWall,
    },
    /// Returns a back-wall segment to its side default (the inverse of a first `SetWall`).
    RemoveWall {
        side: WallSide,
        slot: i32,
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

pub const CAMPUS_LAYOUT_EXPORT_SCHEMA_VERSION: u32 = 1;
pub const ALLOWED_LAYOUT_TILE_KINDS: &[&str] =
    &["tile_wood", "tile_stone", "tile_accent", "rug_pod"];
pub const LAYOUT_COORD_MIN: i32 = -512;
pub const LAYOUT_COORD_MAX: i32 = 512;
/// Back-wall styles every theme pack ships (each works on both the NW and NE wall).
pub const ALLOWED_WALL_STYLES: &[&str] = &["wall_window", "wall_wood", "wall_brick", "wall_garden"];
/// 2-tile wall slots covering every layout coordinate.
pub const LAYOUT_WALL_SLOT_MIN: i32 = LAYOUT_COORD_MIN.div_euclid(2);
pub const LAYOUT_WALL_SLOT_MAX: i32 = LAYOUT_COORD_MAX.div_euclid(2);
pub const MAX_LAYOUT_TILES: usize = 4_096;
pub const MAX_LAYOUT_DECOR: usize = 256;
/// Hard byte cap enforced before deserializing campus layout JSON across CLI, daemon IPC, and web.
/// Sized at 1 MiB so the maximum valid 4,096-tile + 256-decor pretty-printed export round-trips cleanly.
pub const MAX_LAYOUT_IMPORT_BYTES: usize = 1_048_576;

pub fn validate_layout_coord(gx: i32, gz: i32) -> CoreResult<()> {
    let bounds = LAYOUT_COORD_MIN..=LAYOUT_COORD_MAX;
    if !bounds.contains(&gx) || !bounds.contains(&gz) {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            format!(
                "layout coordinates ({gx}, {gz}) out of bounds ({LAYOUT_COORD_MIN}..={LAYOUT_COORD_MAX})"
            ),
        ));
    }
    Ok(())
}

pub fn validate_layout_wall(wall: &TownWall) -> CoreResult<()> {
    if !(LAYOUT_WALL_SLOT_MIN..=LAYOUT_WALL_SLOT_MAX).contains(&wall.slot) {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            format!(
                "wall slot {} out of bounds ({LAYOUT_WALL_SLOT_MIN}..={LAYOUT_WALL_SLOT_MAX})",
                wall.slot
            ),
        ));
    }
    if !ALLOWED_WALL_STYLES.contains(&wall.style.as_str()) {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            format!("unsupported wall style `{}`", wall.style),
        ));
    }
    Ok(())
}

pub fn validate_layout_tile_kind(tile_kind: &str) -> CoreResult<()> {
    if !ALLOWED_LAYOUT_TILE_KINDS.contains(&tile_kind) {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            format!("unsupported tile kind `{tile_kind}`"),
        ));
    }
    Ok(())
}

/// Checks that the compact JSON encoding of `value` does not exceed `max_bytes` without
/// allocating a full serialized buffer.
pub fn ensure_serializable_within_bytes<T: Serialize>(
    value: &T,
    max_bytes: usize,
) -> CoreResult<()> {
    struct BoundedCounter {
        count: usize,
        limit: usize,
    }
    impl std::io::Write for BoundedCounter {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.count = self.count.saturating_add(buf.len());
            if self.count > self.limit {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "json payload exceeds byte ceiling",
                ));
            }
            Ok(buf.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    let mut counter = BoundedCounter {
        count: 0,
        limit: max_bytes,
    };
    serde_json::to_writer(&mut counter, value).map_err(|_| {
        CoreError::rejected(
            RejectionCode::InvalidInput,
            format!("layout payload exceeds maximum allowed size of {max_bytes} bytes"),
        )
    })
}

/// Checks that the compact JSON encoding of `value` does not exceed `max_bytes` without
/// allocating a full serialized buffer.
pub fn ensure_json_value_within_bytes(value: &Value, max_bytes: usize) -> CoreResult<()> {
    ensure_serializable_within_bytes(value, max_bytes)
}

/// Worst-case serialized RFC 3339 UTC timestamp width (`9999-12-31T23:59:59.999999999Z`, 30 chars)
/// used when budgeting layout export size so sub-second timestamp variation between Build Mode
/// commit and subsequent export can NEVER cause an accepted campus to exceed `MAX_LAYOUT_IMPORT_BYTES`.
fn max_width_exported_at() -> chrono::DateTime<chrono::Utc> {
    chrono::DateTime::parse_from_rfc3339("9999-12-31T23:59:59.999999999Z")
        .expect("valid RFC 3339 timestamp")
        .to_utc()
}

fn default_decor_kind() -> StationKind {
    StationKind::Decor
}

fn deserialize_layout_exported_at<'de, D>(
    deserializer: D,
) -> Result<chrono::DateTime<chrono::Utc>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let raw: Option<String> = Option::deserialize(deserializer)?;
    match raw.as_deref().map(str::trim) {
        None | Some("") => Ok(chrono::Utc::now()),
        Some(ts) => chrono::DateTime::parse_from_rfc3339(ts)
            .map(|dt| dt.to_utc())
            .map_err(serde::de::Error::custom),
    }
}

fn deserialize_layout_decor<'de, D>(deserializer: D) -> Result<Vec<TownObject>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct PortableDecor {
        #[serde(default)]
        id: Option<String>,
        #[serde(default = "default_decor_kind")]
        kind: StationKind,
        asset_id: String,
        gx: i32,
        gz: i32,
        rot: u8,
        #[serde(default)]
        project_id: Option<ProjectId>,
        #[serde(default)]
        metadata: Map<String, Value>,
    }

    let raw = Vec::<PortableDecor>::deserialize(deserializer)?;
    let mut used_ids: std::collections::HashSet<String> = raw
        .iter()
        .filter_map(|item| item.id.as_deref())
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
        .collect();
    let mut out = Vec::with_capacity(raw.len());
    let mut seq = 1usize;
    for item in raw {
        let id = match item.id {
            Some(explicit) if !explicit.is_empty() => explicit,
            _ => {
                let mut candidate = format!("decor-import-{seq}");
                seq += 1;
                while !used_ids.insert(candidate.clone()) {
                    candidate = format!("decor-import-{seq}");
                    seq += 1;
                }
                candidate
            }
        };
        out.push(TownObject {
            id,
            kind: item.kind,
            asset_id: item.asset_id,
            gx: item.gx,
            gz: item.gz,
            rot: item.rot,
            project_id: item.project_id,
            metadata: item.metadata,
        });
    }
    Ok(out)
}

fn serialize_layout_decor<S>(decor: &[TownObject], serializer: S) -> Result<S::Ok, S::Error>
where
    S: serde::Serializer,
{
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct PortableDecorOut<'a> {
        id: &'a str,
        kind: StationKind,
        asset_id: &'a str,
        gx: i32,
        gz: i32,
        rot: u8,
        #[serde(skip_serializing_if = "Option::is_none")]
        project_id: &'a Option<ProjectId>,
        #[serde(skip_serializing_if = "Map::is_empty")]
        metadata: &'a Map<String, Value>,
    }

    use serde::ser::SerializeSeq;
    let mut seq = serializer.serialize_seq(Some(decor.len()))?;
    for obj in decor {
        seq.serialize_element(&PortableDecorOut {
            id: &obj.id,
            kind: obj.kind,
            asset_id: &obj.asset_id,
            gx: obj.gx,
            gz: obj.gz,
            rot: obj.rot,
            project_id: &obj.project_id,
            metadata: &obj.metadata,
        })?;
    }
    seq.end()
}

/// Checks that `layout` fits within `MAX_LAYOUT_IMPORT_BYTES` (reserving 1 byte for the trailing
/// newline AND budgeting for worst-case RFC 3339 `exportedAt` width).
pub fn ensure_layout_within_export_budget(layout: &CampusLayoutExport) -> CoreResult<()> {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct BudgetShadow<'a> {
        schema_version: u32,
        exported_at: chrono::DateTime<chrono::Utc>,
        tiles: &'a [TownTile],
        #[serde(serialize_with = "serialize_layout_decor")]
        decor: &'a [TownObject],
        #[serde(skip_serializing_if = "<[TownWall]>::is_empty")]
        walls: &'a [TownWall],
    }

    let shadow = BudgetShadow {
        schema_version: layout.schema_version,
        exported_at: max_width_exported_at(),
        tiles: &layout.tiles,
        decor: &layout.decor,
        walls: &layout.walls,
    };
    ensure_serializable_within_bytes(&shadow, MAX_LAYOUT_IMPORT_BYTES.saturating_sub(1))
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CampusLayoutExport {
    pub schema_version: u32,
    #[serde(
        default = "chrono::Utc::now",
        deserialize_with = "deserialize_layout_exported_at"
    )]
    pub exported_at: chrono::DateTime<chrono::Utc>,
    pub tiles: Vec<TownTile>,
    #[serde(
        serialize_with = "serialize_layout_decor",
        deserialize_with = "deserialize_layout_decor"
    )]
    pub decor: Vec<TownObject>,
    /// Restyled back-wall segments; omitted when every wall uses its side default.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub walls: Vec<TownWall>,
}

impl CampusLayoutExport {
    pub fn validate(&self) -> CoreResult<()> {
        let invalid = |message| CoreError::rejected(RejectionCode::InvalidInput, message);
        if self.schema_version != CAMPUS_LAYOUT_EXPORT_SCHEMA_VERSION {
            return Err(invalid("unsupported campus layout schema version"));
        }
        if self.tiles.len() > MAX_LAYOUT_TILES || self.decor.len() > MAX_LAYOUT_DECOR {
            return Err(invalid(
                "layout must contain at most 4096 tiles and 256 decor objects",
            ));
        }
        let in_bounds = |gx, gz| {
            let bounds = LAYOUT_COORD_MIN..=LAYOUT_COORD_MAX;
            bounds.contains(&gx) && bounds.contains(&gz)
        };
        let mut coords = std::collections::HashSet::new();
        for tile in &self.tiles {
            if !ALLOWED_LAYOUT_TILE_KINDS.contains(&tile.tile_kind.as_str())
                || !in_bounds(tile.gx, tile.gz)
                || !coords.insert((tile.gx, tile.gz))
            {
                return Err(invalid("invalid tile kind, coordinates, or duplicate tile"));
            }
        }
        let mut ids = std::collections::HashSet::new();
        for obj in &self.decor {
            if obj.kind != StationKind::Decor
                || obj.project_id.is_some()
                || !in_bounds(obj.gx, obj.gz)
                || obj.rot > 3
                || !ids.insert(&obj.id)
            {
                return Err(invalid(
                    "invalid decor kind, binding, position, rotation, or duplicate ID",
                ));
            }
            validate_single_component_id("decor.id", &obj.id)?;
            validate_single_component_id("decor.assetId", &obj.asset_id)?;
        }
        let mut wall_slots = std::collections::HashSet::new();
        for wall in &self.walls {
            validate_layout_wall(wall)?;
            if !wall_slots.insert((wall.side, wall.slot)) {
                return Err(invalid("duplicate wall segment"));
            }
        }
        ensure_layout_within_export_budget(self)?;
        Ok(())
    }

    /// Serializes this layout to UTF-8 JSON with a trailing newline guaranteed to stay within
    /// `MAX_LAYOUT_IMPORT_BYTES`: emits pretty JSON when it fits, falling back to compact JSON
    /// when pretty JSON would exceed the import cap so every valid campus round-trips cleanly.
    pub fn to_bounded_json_bytes(&self) -> CoreResult<Vec<u8>> {
        self.validate()?;
        let mut pretty = serde_json::to_vec_pretty(self)?;
        pretty.push(b'\n');
        if pretty.len() <= MAX_LAYOUT_IMPORT_BYTES {
            return Ok(pretty);
        }
        let mut compact = serde_json::to_vec(self)?;
        compact.push(b'\n');
        if compact.len() <= MAX_LAYOUT_IMPORT_BYTES {
            return Ok(compact);
        }
        Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            format!(
                "layout export exceeds maximum allowed size of {MAX_LAYOUT_IMPORT_BYTES} bytes"
            ),
        ))
    }
}

/// Welcoming sunlit cozy storybook Guildhouse starter layout seeded on first launch.
pub struct StarterCampusSeed {
    pub tiles: Vec<TownTile>,
    pub projects: Vec<ProjectPod>,
    pub objects: Vec<TownObject>,
    pub presets: Vec<AgentPreset>,
    pub seats: Vec<SeatInstance>,
}

impl StarterCampusSeed {
    /// Builds the default sunlit Guildhouse starter layout matching `assets/pack-fantasy/` IDs.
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
            project_settings: Default::default(),
            custom_instructions_md: None,
            worktree_base_branch: None,
            worktree_branch_prefix: None,
            auto_cleanup_worktrees_on_retire: false,
            default_autonomy_mode: None,
            wake_debounce_seconds: None,
            max_concurrent_turns: None,
            auto_wake: None,
            agent_wakes: true,
            agent_turns_per_minute: Some(10),
            use_worktrees: false,
            default_models: Default::default(),
            id: starter_project_id.clone(),
            name: "Guild Starter Atelier".to_string(),
            repo_path: None,
            repo_trust_hash: None,
            trusted: false,
            default_approval_mode: None,
            accent_color: "#F59E0B".to_string(),
            shape_glyph: "✦".to_string(),
            collaboration_mode: CollaborationMode::GuildSwarm,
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

        let mut starter_rug_meta = meta("Guild Starter Atelier Carpet");
        starter_rug_meta.insert("w".to_string(), Value::from(4));
        starter_rug_meta.insert("h".to_string(), Value::from(4));

        let objects = vec![
            TownObject {
                id: "obj-rug-starter-guild".to_string(),
                kind: StationKind::RugPod,
                asset_id: "rug_pod".to_string(),
                gx: 2,
                gz: 2,
                rot: 0,
                project_id: Some(starter_project_id.clone()),
                metadata: starter_rug_meta,
            },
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
                gz: 2,
                rot: 0,
                project_id: None,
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
                model_slug: String::new(),
                default_approval_mode: ApprovalMode::Manual,
                default_autonomy_mode: AutonomyMode::Living,
                character_skin_id: "claude".to_string(),
                system_prompt_override: None,
            },
            AgentPreset {
                id: "preset-gpt".to_string(),
                name: "GPT (Codex)".to_string(),
                harness: HarnessKind::Codex,
                canonical_model_family: "gpt".to_string(),
                model_slug: String::new(),
                default_approval_mode: ApprovalMode::Manual,
                default_autonomy_mode: AutonomyMode::Living,
                character_skin_id: "gpt".to_string(),
                system_prompt_override: None,
            },
            AgentPreset {
                id: "preset-gemini".to_string(),
                name: "Gemini (ACP)".to_string(),
                harness: HarnessKind::Acp,
                canonical_model_family: "gemini".to_string(),
                model_slug: String::new(),
                default_approval_mode: ApprovalMode::Manual,
                default_autonomy_mode: AutonomyMode::Living,
                character_skin_id: "gemini".to_string(),
                system_prompt_override: None,
            },
            AgentPreset {
                id: "preset-grok".to_string(),
                name: "Grok (ACP)".to_string(),
                harness: HarnessKind::Grok,
                canonical_model_family: "grok".to_string(),
                model_slug: String::new(),
                default_approval_mode: ApprovalMode::Manual,
                default_autonomy_mode: AutonomyMode::Living,
                character_skin_id: "grok".to_string(),
                system_prompt_override: None,
            },
        ];

        let seats = vec![
            SeatInstance {
                smart_approval: Default::default(),
                seat_id: "seat-claude-lead".to_string(),
                project_id: starter_project_id.clone(),
                preset_id: "preset-claude".to_string(),
                display_name: "Claude".to_string(),
                harness: HarnessKind::ClaudeCode,
                driver_id: Some("claude-code".to_string()),
                canonical_model_family: "claude".to_string(),
                avatar_family: None,
                model_slug: String::new(),
                effort: None,
                seat_role: SeatRole::Lead,
                lifecycle_state: SeatLifecycleState::Active,
                role_monogram: Some("C".to_string()),
                seat_object_id: Some(desk_claude_id),
                approval_mode: ApprovalMode::Manual,
                autonomy_mode: AutonomyMode::Living,
                trust_profile: TrustProfile::Untrusted,
                user_paused: false,
                user_asleep: false,
                auto_wake: None,
            },
            SeatInstance {
                smart_approval: Default::default(),
                seat_id: "seat-gpt-lead".to_string(),
                project_id: starter_project_id.clone(),
                preset_id: "preset-gpt".to_string(),
                display_name: "GPT".to_string(),
                harness: HarnessKind::Codex,
                driver_id: Some("codex".to_string()),
                canonical_model_family: "gpt".to_string(),
                avatar_family: None,
                model_slug: String::new(),
                effort: None,
                seat_role: SeatRole::Lead,
                lifecycle_state: SeatLifecycleState::Active,
                role_monogram: Some("G".to_string()),
                seat_object_id: Some(desk_gpt_id),
                approval_mode: ApprovalMode::Manual,
                autonomy_mode: AutonomyMode::Living,
                trust_profile: TrustProfile::Untrusted,
                user_paused: false,
                user_asleep: false,
                auto_wake: None,
            },
            SeatInstance {
                smart_approval: Default::default(),
                seat_id: "seat-gemini-lead".to_string(),
                project_id: starter_project_id,
                preset_id: "preset-gemini".to_string(),
                display_name: "Gemini".to_string(),
                harness: HarnessKind::Acp,
                driver_id: Some("acp-antigravity".to_string()),
                canonical_model_family: "gemini".to_string(),
                avatar_family: None,
                model_slug: String::new(),
                effort: None,
                seat_role: SeatRole::Lead,
                lifecycle_state: SeatLifecycleState::Active,
                role_monogram: Some("Gm".to_string()),
                seat_object_id: Some(desk_gemini_id),
                approval_mode: ApprovalMode::Manual,
                autonomy_mode: AutonomyMode::Living,
                trust_profile: TrustProfile::Untrusted,
                user_paused: false,
                user_asleep: false,
                auto_wake: None,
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn campus_layout_export_accepts_web_minimal_json_and_omits_empty_fields() {
        let web_json = serde_json::json!({
            "schemaVersion": 1,
            "exportedAt": "",
            "tiles": [
                { "gx": -512, "gz": 0, "tileKind": "tile_wood" },
                { "gx": 512, "gz": 0, "tileKind": "tile_stone" }
            ],
            "decor": [
                { "assetId": "prop_plant", "gx": 0, "gz": 0, "rot": 2 }
            ]
        });
        let parsed: CampusLayoutExport = serde_json::from_value(web_json).unwrap();
        parsed.validate().unwrap();
        assert_eq!(parsed.decor.len(), 1);
        assert_eq!(parsed.decor[0].kind, StationKind::Decor);
        assert_eq!(parsed.decor[0].project_id, None);
        assert!(parsed.decor[0].id.starts_with("decor-import-"));

        let encoded = serde_json::to_value(&parsed).unwrap();
        assert!(encoded["tiles"][0].get("variant").is_none());
        assert!(encoded["decor"][0].get("projectId").is_none());
        assert!(encoded["decor"][0].get("metadata").is_none());
    }
}
