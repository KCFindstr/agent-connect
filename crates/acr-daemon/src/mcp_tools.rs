//! Frozen-Schema `acr_world` MCP ToolHandler Core (§6.2–§6.5, G5, G6, G7, G8).
//!
//! Guarantees:
//! - Lowest-common-denominator flat JSON Schemas (primitives, string enums, zero `$ref`/`anyOf`/`oneOf`)
//! - Tool names (`mcp__acr_world__<name>`) strictly < 64 chars
//! - Call-time policy enforcement returning structured model-readable JSON denials (never transport errors)

mod artifacts;
mod board;
mod messaging;
mod peers;
mod room;

use std::collections::HashMap;
use std::path::Path;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use acr_core::activity::ActivityKind;
use acr_core::artifact_fs::{
    content_addressed_blob_path, is_text_artifact_mime, publish_content_addressed_blob,
    read_contained_workspace_artifact, resolve_artifact_mime_type,
    sanitize_generated_artifact_filename, MAX_PINNED_ARTIFACT_BYTES,
};
use acr_core::domain::{
    AutonomyMode, CollaborationMode, SeatInstance, SeatLifecycleState, SeatRole, TownObject,
};
use acr_core::coins::GiftKind;
use acr_core::error::{CoreError, CoreResult, RejectionCode};
use acr_core::ids::SeatId;
use acr_core::inbox::{ChainWaitReason, InboxItem, InboxKind};
use acr_core::mailbox::{decode_cursor, MailboxKind, MailboxQuery, MAILBOX_MAX_LIMIT};
use acr_core::policy::Principal;
use acr_core::redaction::strip_bidi_overrides;
use acr_core::sqlite::coins::MAX_TREAT_NOTE_CHARS;
use acr_core::sqlite::room_events::{NewRoomEvent, RoomEventKind, RoomEventsQuery};
use acr_core::sqlite::SqliteStore;
use acr_core::whiteboard::{
    ArtifactProvenance, WhiteboardTaskStatus, MAX_GENERATED_ARTIFACT_BYTES,
};
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use tokio::sync::broadcast;

use crate::activity::record_and_broadcast_activity;
use crate::coins::CoinEngine;
use crate::events::DaemonEvent;
use crate::world_room::{
    project_distance_from_anchor, seat_anchor_tile, tile_chebyshev_distance, tile_squared_distance,
    walk_target, walkable_objects, RoomAction, RoomLimits, WalkRefusal, EMOTES, EMOTIONS,
    ROOM_LOG_MAX_PAGE, ROOM_LOG_PAGE, WORLD_LOOK_MAX_RADIUS_TILES, WORLD_LOOK_MIN_RADIUS_TILES,
    WORLD_LOOK_OTHER_PROJECT_STATIONS_CAP, WORLD_LOOK_RADIUS_TILES,
};

/// Accepts JSON integers and exact integral floats within the IEEE-754 f64 exact integer range
/// (`|f| <= 2^53`), matching ACP's preapproved `acr_world` argument validator.
fn json_integral_i64(value: &Value) -> Option<i64> {
    if let Some(i) = value.as_i64() {
        return Some(i);
    }
    let f = value.as_f64()?;
    if f.is_finite() && f.fract() == 0.0 && f.abs() <= 9_007_199_254_740_992.0 {
        Some(f as i64)
    } else {
        None
    }
}

fn json_integral_u64(value: &Value) -> Option<u64> {
    if let Some(u) = value.as_u64() {
        return Some(u);
    }
    json_integral_i64(value).and_then(|i| u64::try_from(i).ok())
}

/// How another project's agent is named while the Guild scopes agents to projects.
const OTHER_POD_PEER: &str = "Guild Peer (Other Pod)";
/// Most shared furniture or other-pod entries one `world_look` lists.
const LOOK_LIST_CAP: usize = 48;

/// Outcome of invoking an `acr_world` MCP tool (always includes human/model text + structured JSON).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpToolOutcome {
    pub denied: bool,
    pub reason: Option<String>,
    pub retry_hint: Option<String>,
    pub text_content: String,
    pub structured_content: Map<String, Value>,
}

impl McpToolOutcome {
    pub fn ok(payload: Value) -> Self {
        let obj = match payload {
            Value::Object(m) => m,
            other => {
                let mut m = Map::new();
                m.insert("result".to_string(), other);
                m
            }
        };
        let text_content = serde_json::to_string(&obj).unwrap_or_else(|_| "{}".to_string());
        Self {
            denied: false,
            reason: None,
            retry_hint: None,
            text_content,
            structured_content: obj,
        }
    }

    pub fn plain(message: &str) -> Self {
        let mut result = Self::ok(json!({ "result": message }));
        result.text_content = message.to_owned();
        result
    }

    pub fn denied(reason: &str, retry_hint: &str) -> Self {
        let mut obj = Map::new();
        obj.insert("denied".to_string(), Value::Bool(true));
        obj.insert("reason".to_string(), Value::String(reason.to_string()));
        obj.insert(
            "retry_hint".to_string(),
            Value::String(retry_hint.to_string()),
        );
        let text_content = serde_json::to_string(&obj).unwrap_or_else(|_| "{}".to_string());
        Self {
            denied: true,
            reason: Some(reason.to_string()),
            retry_hint: Some(retry_hint.to_string()),
            text_content,
            structured_content: obj,
        }
    }
}

/// Returns the frozen, flat lowest-common-denominator `acr_world` tool manifest (§6.2).
/// Never mutated mid-session when dragging furniture or toggling `Work-Focused`.
pub fn frozen_world_tool_manifest() -> Vec<Value> {
    vec![
        tool_def(
            "world_get_self",
            "Return this agent's identity, Project Pod, coordinates, autonomy mode, and coins.",
            json!({ "type": "object", "properties": {} }),
        ),
        tool_def(
            "world_look",
            "Return a compact structured spatial summary of this agent's Project Pod, its peers (including status, cached CLI quotaWindows and read-only workspacePath and sessionPath when available), its stations, and nearby shared furniture it may walk to within `radius` tiles (default 18, clamped 4..=32). scope campus adds nearby neighboring pods (anonymized without paths while the Guild scopes agents to projects).",
            json!({
                "type": "object",
                "properties": {
                    "scope": { "type": "string", "enum": ["project", "campus"] },
                    "radius": { "type": "integer", "minimum": 4, "maximum": 32 }
                }
            }),
        ),
        tool_def(
            "world_list_agents",
            "List agents in this Project Pod, or the whole campus (anonymized without paths for other pods while the Guild scopes agents to projects). Visible peers include status, transport, model, cached local CLI quotaWindows (named buckets, not all apply to every model), usageLimit when held, and read-only workspacePath and sessionPath when available. Your own entry has self true.",
            json!({
                "type": "object",
                "properties": {
                    "scope": { "type": "string", "enum": ["project", "campus"] }
                }
            }),
        ),
        tool_def(
            "world_speak",
            "Show a speech bubble of up to 240 characters above your character. No agent is notified; use world_message_agent to reach one.",
            json!({
                "type": "object",
                "properties": {
                    "text": { "type": "string" },
                    "emotion": { "type": "string", "enum": EMOTIONS }
                },
                "required": ["text"]
            }),
        ),
        tool_def(
            "world_emote",
            "Play a subtle animation emote on this character.",
            json!({
                "type": "object",
                "properties": {
                    "emote": { "type": "string", "enum": EMOTES }
                },
                "required": ["emote"]
            }),
        ),
        tool_def(
            "world_move_to",
            "Walk in Living mode: desk (your own), a station kind, object id or shared decor asset id of this project or the shared floor, or the seat id of another agent in it. Other projects' carpets are off limits.",
            json!({
                "type": "object",
                "properties": {
                    "target": { "type": "string" }
                },
                "required": ["target"]
            }),
        ),
        tool_def(
            "world_recent_events",
            "Read persisted history of what agents said (world_speak), emoted (world_emote) and walked to (world_move_to), oldest first; your own events are marked self. Pass after_seq from latestSeq for newer events, before_seq from oldestSeq to page older history, and optional kind (speak/emote/move) or seat_id to filter speech history. scope campus includes other pods (anonymized while the Guild scopes agents to projects).",
            json!({
                "type": "object",
                "properties": {
                    "scope": { "type": "string", "enum": ["project", "campus"] },
                    "after_seq": { "type": "integer" },
                    "before_seq": { "type": "integer" },
                    "kind": { "type": "string", "enum": ["all", "speak", "emote", "move"] },
                    "seat_id": { "type": "string" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 50 }
                }
            }),
        ),
        tool_def(
            "world_message_agent",
            "Send a message to another agent. Kinds: ask, answer, handoff (pass work), and notify (not urgent, no reply needed). ask, answer and handoff reach a busy agent during its turn when its CLI allows it. A notify only waits in its mailbox, and it may not see it until its turn ends: never use notify for anything urgent. The message also shows on the project Whiteboard, so do not post it there too. Text over 16000 characters is cut. Other projects are reachable only while world_list_agents says projectScoped false.",
            json!({
                "type": "object",
                "properties": {
                    "to_seat_id": { "type": "string" },
                    "message": { "type": "string" },
                    "mode": { "type": "string", "enum": ["notify", "ask", "handoff", "answer"] }
                },
                "required": ["to_seat_id", "message", "mode"]
            }),
        ),
        tool_def(
            "world_ask_user",
            "Ask the person a non-secret question. The answer arrives as a new message.",
            json!({ "type": "object", "properties": {
                "question": { "type": "string", "maxLength": 480 },
                "options": { "type": "array", "maxItems": 8, "items": { "type": "string", "maxLength": 120 } },
                "multi_select": { "type": "boolean" },
                "allow_freeform": { "type": "boolean" }
            }, "required": ["question"], "additionalProperties": false }),
        ),
        tool_def(
            "board_read",
            "Read posts on the project Whiteboard, oldest first; quests are in board_list_tasks. Omit cursor for the posts you have not read yet, or pass a post's seq to read what follows it. fromUser: true marks a post the user wrote.",
            json!({
                "type": "object",
                "properties": {
                    "cursor": { "type": "integer" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 50 }
                }
            }),
        ),
        tool_def(
            "board_list_tasks",
            "List quests on the project Whiteboard (excludes archived ones by default). Use taskId and version with board_claim_task or board_update_task.",
            json!({
                "type": "object",
                "properties": {
                    "status": { "type": "string", "enum": ["todo", "in_progress", "review", "blocked", "done", "archived"] },
                    "include_archived": { "type": "boolean" }
                }
            }),
        ),
        tool_def(
            "board_post",
            "Post a short update on the project Whiteboard. Only the agents in mention_seat_ids are notified. Pin a long text with board_pin_artifact and post its link.",
            json!({
                "type": "object",
                "properties": {
                    "message": { "type": "string" },
                    "mention_seat_ids": { "type": "array", "items": { "type": "string" } }
                },
                "required": ["message"]
            }),
        ),
        tool_def(
            "board_create_task",
            "Create a quest on the project Whiteboard, optionally assigned to an active teammate. Assigning only puts it in their mailbox: to start them on it, also send a world_message_agent handoff.",
            json!({
                "type": "object",
                "properties": {
                    "title": { "type": "string" },
                    "description_md": { "type": "string" },
                    "assigned_seat_id": { "type": "string" }
                },
                "required": ["title"]
            }),
        ),
        tool_def(
            "board_claim_task",
            "Claim a quest on the project Whiteboard: it becomes yours and in_progress. Pass its current version as expected_version.",
            json!({
                "type": "object",
                "properties": {
                    "task_id": { "type": "string" },
                    "expected_version": { "type": "integer" }
                },
                "required": ["task_id", "expected_version"]
            }),
        ),
        tool_def(
            "board_update_task",
            "Update a quest's status, title, description, or assignee. When the work is finished set review: only the user closes quests, so done becomes review too.",
            json!({
                "type": "object",
                "properties": {
                    "task_id": { "type": "string" },
                    "status": { "type": "string", "enum": ["todo", "in_progress", "review", "blocked", "done"] },
                    "title": { "type": "string" },
                    "description_md": { "type": "string" },
                    "assigned_seat_id": { "type": "string", "description": "Active seat ID to assign, or empty string \"\" to unassign." },
                    "expected_version": { "type": "integer" }
                },
                "required": ["task_id", "expected_version"]
            }),
        ),
        tool_def(
            "board_pin_artifact",
            "Save a SHA-256 artifact in this project: pass rel_path to snapshot a workspace file, content + filename for UTF-8 text, or content_base64 + filename for binary/image deliverables without touching Git. Set pin=false to save without pinning to the Whiteboard (links still open it). Pass artifact_id to update an artifact you previously created (same artifactId, version + 1); agents cannot update user-uploaded or another agent's artifacts. Put the returned artifactLink on its own line in your reply to show it.",
            json!({
                "type": "object",
                "properties": {
                    "title": { "type": "string" },
                    "rel_path": { "type": "string" },
                    "content": { "type": "string" },
                    "content_base64": { "type": "string" },
                    "filename": { "type": "string" },
                    "mime_type": { "type": "string" },
                    "pin": { "type": "boolean" },
                    "artifact_id": { "type": "string" }
                },
                "required": ["title"]
            }),
        ),
        tool_def(
            "board_list_artifacts",
            "List artifacts in this Project Pod (both pinned and unpinned, newest first), including pinned status and latest version.",
            json!({
                "type": "object",
                "properties": {
                    "limit": { "type": "integer" }
                }
            }),
        ),
        tool_def(
            "board_read_artifact",
            "Read an artifact in this Project Pod by artifact_id (newest version by default, or pass version). Text/code/markdown/HTML artifacts support 1-based start_line/end_line slicing and max_bytes capping; binary/image artifacts stage a read-only copy and return localPath.",
            json!({
                "type": "object",
                "properties": {
                    "artifact_id": { "type": "string" },
                    "version": { "type": "integer", "minimum": 1 },
                    "start_line": { "type": "integer" },
                    "end_line": { "type": "integer" },
                    "max_bytes": { "type": "integer" }
                },
                "required": ["artifact_id"]
            }),
        ),
        tool_def(
            "world_read_mailbox",
            "Read your mailbox. messages: what arrived during your turn and still waits; read it at any time, or get it after your turn. tasks: quests assigned to you that are new or changed. items: non-essential notices (treats and headpats from the user, gifts from teammates, your arcade records), newest first; read them after your task. kind and cursor pick from the notices only. unread_only defaults to true, limit to 20 (max 50); pass next_cursor as cursor for the next page. mark_read (default true) marks only what it returns read; pass false to peek.",
            json!({
                "type": "object",
                "properties": {
                    "unread_only": { "type": "boolean" },
                    "kind": { "type": "string", "enum": ["treat_received", "headpat_received", "peer_gift_received", "arcade_record"] },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 50 },
                    "cursor": { "type": "string" },
                    "mark_read": { "type": "boolean" }
                },
                "additionalProperties": false
            }),
        ),
        tool_def(
            "world_give_gift",
            &format!(
                "In Living mode, give a teammate in this project a gift, paid from your own coins (see world_get_self): {}. The coins of a treat (honey_scone and up) go to their purse. It lands in their mailbox and never interrupts them. Whether, what and to whom is up to you: a thank-you for real help means the most.",
                gift_prices()
            ),
            json!({
                "type": "object",
                "properties": {
                    "to_seat_id": { "type": "string" },
                    "gift": { "type": "string", "enum": GiftKind::ALL.map(GiftKind::as_str) },
                    "note": { "type": "string", "maxLength": MAX_TREAT_NOTE_CHARS }
                },
                "required": ["to_seat_id", "gift"]
            }),
        ),
    ]
}

/// `headpat 0, coffee 50, …`, cheapest first.
fn gift_prices() -> String {
    GiftKind::ALL
        .map(|gift| format!("{} {}", gift.as_str(), gift.price()))
        .join(", ")
}

fn parse_world_question(
    args: &Map<String, Value>,
) -> Option<acr_core::runtime::InteractiveQuestion> {
    use acr_core::runtime::{InteractiveQuestion, InteractiveQuestionOption};
    let text = |value: &Value, limit: usize| {
        let raw = value.as_str()?.trim();
        let clean = acr_core::sqlite::inbox::clean_peer_text(raw, limit);
        (!clean.is_empty() && clean == raw).then_some(clean)
    };
    if args.keys().any(|key| {
        !matches!(
            key.as_str(),
            "question"
                | "options"
                | "multi_select"
                | "allow_freeform"
                | "multiSelect"
                | "allowFreeform"
        )
    }) {
        return None;
    }
    let prompt = text(args.get("question")?, 480)?;
    let mut options = Vec::new();
    if let Some(raw) = args.get("options") {
        let raw = raw.as_array().filter(|items| items.len() <= 8)?;
        for choice in raw {
            let label = text(choice, 120)?;
            if options
                .iter()
                .any(|option: &InteractiveQuestionOption| option.label == label)
            {
                return None;
            }
            options.push(InteractiveQuestionOption {
                id: label.clone(),
                label,
                description: None,
            });
        }
    }
    let bool_arg = |primary, alias, fallback| {
        args.get(primary)
            .or_else(|| args.get(alias))
            .map_or(Some(fallback), Value::as_bool)
    };
    let multi_select = bool_arg("multi_select", "multiSelect", false)?;
    let allow_freeform = bool_arg("allow_freeform", "allowFreeform", options.is_empty())?;
    if options.is_empty() && !allow_freeform {
        return None;
    }
    Some(InteractiveQuestion {
        question_id: "question".into(),
        prompt,
        options,
        multi_select,
        allow_freeform,
        is_secret: false,
        optional: false,
        default_answers: Vec::new(),
        rules: None,
    })
}

/// Parses `world_read_mailbox` arguments strictly. `null` counts as absent; any other value of
/// the wrong type, a blank string, a bad cursor or kind, or an unknown key is refused.
fn parse_mailbox_query(args: &Map<String, Value>) -> Result<MailboxQuery, McpToolOutcome> {
    let invalid = |hint: &str| McpToolOutcome::denied("invalid_arguments", hint);
    let mut query = MailboxQuery::default();
    for (key, value) in args {
        if value.is_null() {
            continue;
        }
        match key.as_str() {
            "unread_only" | "mark_read" => {
                let Some(flag) = value.as_bool() else {
                    return Err(invalid(&format!("{key}_must_be_true_or_false")));
                };
                if key == "unread_only" {
                    query.unread_only = flag;
                } else {
                    query.mark_read = flag;
                }
            }
            "kind" => {
                let kind = value.as_str().map(str::trim).and_then(MailboxKind::parse);
                let Some(kind) = kind else {
                    return Err(McpToolOutcome::denied(
                        "invalid_kind",
                        "use_treat_received_headpat_received_peer_gift_received_or_arcade_record",
                    ));
                };
                query.kind = Some(kind);
            }
            "limit" => {
                let Some(limit) = json_integral_i64(value) else {
                    return Err(invalid("limit_must_be_an_integer"));
                };
                query.limit = limit.clamp(1, i64::from(MAILBOX_MAX_LIMIT)) as u32;
            }
            "cursor" => {
                let seq = value.as_str().map(|raw| decode_cursor(raw.trim()));
                let Some(Ok(seq)) = seq else {
                    return Err(McpToolOutcome::denied(
                        "invalid_cursor",
                        "omit_cursor_or_pass_next_cursor_from_an_earlier_reply",
                    ));
                };
                query.before_seq = Some(seq);
            }
            "toolAction" | "toolSummary" if value.is_string() => {}
            _ => return Err(invalid(&format!("unknown_or_invalid_argument_{key}"))),
        }
    }
    Ok(query)
}

fn tool_def(name: &str, description: &str, input_schema: Value) -> Value {
    debug_assert!(format!("mcp__acr_world__{name}").len() < 64);
    json!({
        "name": name,
        "description": description,
        "inputSchema": input_schema
    })
}

/// Shared daemon `ToolHandler` enforcing live `policy_revision` at call time (§6.2–§6.5).
pub struct WorldToolHandler {
    store: SqliteStore,
    blobs_dir: std::path::PathBuf,
    events_tx: broadcast::Sender<DaemonEvent>,
    room_limits: RoomLimits,
    dispatch_notify: Option<std::sync::Arc<tokio::sync::Notify>>,
    runtime: Option<std::sync::Arc<crate::runtime_manager::RuntimeManager>>,
    coins: Option<std::sync::Arc<CoinEngine>>,
    attachment_store: Option<std::sync::Arc<crate::prompt_attachments::AttachmentStore>>,
    peer_read_access: Option<acr_drivers::peer_access::PeerReadAccessRegistry>,
    look_screenshot_rate: Mutex<HashMap<SeatId, Instant>>,
}

impl WorldToolHandler {
    pub fn new(
        store: SqliteStore,
        blobs_dir: std::path::PathBuf,
        events_tx: broadcast::Sender<DaemonEvent>,
    ) -> Self {
        Self {
            store,
            blobs_dir,
            events_tx,
            room_limits: RoomLimits::default(),
            dispatch_notify: None,
            runtime: None,
            coins: None,
            attachment_store: None,
            peer_read_access: None,
            look_screenshot_rate: Mutex::new(HashMap::new()),
        }
    }

    pub(crate) fn with_dispatch_notify(
        mut self,
        notify: std::sync::Arc<tokio::sync::Notify>,
    ) -> Self {
        self.dispatch_notify = Some(notify);
        self
    }

    pub(crate) fn with_runtime(
        mut self,
        runtime: std::sync::Arc<crate::runtime_manager::RuntimeManager>,
    ) -> Self {
        self.runtime = Some(runtime);
        self
    }

    pub(crate) fn with_coins(mut self, coins: std::sync::Arc<CoinEngine>) -> Self {
        self.coins = Some(coins);
        self
    }

    pub(crate) fn with_attachment_store(
        mut self,
        attachment_store: std::sync::Arc<crate::prompt_attachments::AttachmentStore>,
    ) -> Self {
        self.attachment_store = Some(attachment_store);
        self
    }

    pub(crate) fn with_peer_read_access(
        mut self,
        peer_read_access: acr_drivers::peer_access::PeerReadAccessRegistry,
    ) -> Self {
        self.peer_read_access = Some(peer_read_access);
        self
    }

    async fn resolve_peer_paths(
        &self,
        scoped: bool,
        seats: &[SeatInstance],
        projects: &HashMap<String, acr_core::domain::ProjectPod>,
    ) -> CoreResult<HashMap<SeatId, crate::workspaces::ResolvedPeerPaths>> {
        if let Some(runtime) = &self.runtime {
            runtime
                .resolve_and_sync_peer_paths(scoped, seats, projects)
                .await
        } else {
            crate::workspaces::resolve_active_peer_paths(
                &self.store,
                None,
                seats,
                projects,
                &HashMap::new(),
                &std::collections::HashSet::new(),
            )
            .await
        }
    }

    fn notify_inbox(&self) {
        if let Some(notify) = &self.dispatch_notify {
            notify.notify_one();
        }
    }

    /// The receipt fields that say where a stored message stands and what is known to hold it back.
    /// The message is already stored, so a failed lookup leaves the reason out and is no error.
    async fn message_wait_fields(
        &self,
        target: &SeatInstance,
        item: &InboxItem,
    ) -> Map<String, Value> {
        use ChainWaitReason::*;

        let mut fields = Map::new();
        fields.insert("inboxState".into(), json!(item.state));
        let mut known = match &self.runtime {
            Some(runtime) => match runtime.peer_message_wait(target).await {
                Ok(wait) => Some((wait.reason, wait.detail, wait.usage_limit)),
                Err(error) => {
                    tracing::warn!(%error, "could not tell what holds a message back");
                    None
                }
            },
            None => None,
        };
        // Only a stopped conversation gives a new message a reason of its own.
        if let Some(stopped) = item.drop_reason.as_deref() {
            let limit = known.and_then(|(_, _, limit)| limit);
            known = Some((Some(NextTurn), None, limit));
            fields.insert("waitDetail".into(), json!(stopped));
        }
        let Some((reason, detail, limit)) = known else {
            return fields;
        };
        fields.insert("waitReason".into(), json!(reason));
        if let Some(detail) = detail {
            fields.insert("waitDetail".into(), json!(detail));
        }
        if let Some(limit) = limit {
            fields.insert("usageLimit".into(), json!(limit));
        }
        let next = match reason {
            Some(CliLimit) => "Stored, not read yet: the agent is at its usage limit and gets it after the limit resets. A reply arrives as a new message to you: do not wait, poll or resend.",
            Some(CliNotReady) => "Stored, not read yet: the agent's CLI is not ready, so the agent gets it once the CLI is. A reply arrives as a new message to you: do not wait, poll or resend.",
            Some(NextTurn | Stopped | Asleep | WakesOff) => "Stored, not read yet: it does not wake the agent, which gets it with its next turn. A reply arrives as a new message to you: do not wait, poll or resend.",
            _ => return fields,
        };
        fields.insert("next".into(), json!(next));
        fields
    }

    fn over_room_limit(&self, seat_id: &str, action: RoomAction) -> Option<McpToolOutcome> {
        let wait = self
            .room_limits
            .take(seat_id, action, Instant::now())
            .err()?;
        Some(McpToolOutcome::denied(
            "rate_limited",
            &format!("wait_{wait}s"),
        ))
    }

    /// Runs one `acr_world` tool. While the seat's mailbox has anything unread, the reply ends with
    /// a short reminder (text) and `mailbox_unread` (structured), counted after the tool ran.
    pub async fn handle_call(
        &self,
        seat_id: &SeatId,
        connection_id: &str,
        tool_name: &str,
        args: &Map<String, Value>,
    ) -> CoreResult<McpToolOutcome> {
        let mut outcome = match self
            .handle_call_inner(seat_id, connection_id, tool_name, args)
            .await
        {
            Ok(outcome) => outcome,
            // The seat is known by now, so the failure becomes the same denial the IPC layer
            // sends for it, and can carry the reminder.
            Err(error) => {
                tracing::warn!(%error, tool_name, "acr_world tool failed");
                McpToolOutcome::denied("internal_policy_error", "try once more, then tell the user")
            }
        };
        if outcome.reason.as_deref() != Some("unknown_seat") {
            self.attach_mailbox_reminder(seat_id, &mut outcome).await;
        }
        Ok(outcome)
    }

    /// Adds the unread reminder. A JSON-object reply stays valid JSON (`mailbox_unread` and
    /// `mailbox_reminder` join the object in text and structured content alike); a plain-text
    /// reply gets a one-line footer. Nothing changes while the mailbox has nothing unread.
    async fn attach_mailbox_reminder(&self, seat_id: &SeatId, outcome: &mut McpToolOutcome) {
        let unread = match self.store.mailbox_unread(seat_id).await {
            Ok(unread) if unread.total() > 0 => unread,
            Ok(_) => return,
            Err(error) => {
                tracing::warn!(%error, "could not count what the mailbox has unread");
                return;
            }
        };
        let locale = self
            .store
            .load_guild_settings()
            .await
            .map(|settings| settings.locale)
            .unwrap_or_default();
        let reminder = acr_core::mailbox::render_unread_reminder(&locale, unread);
        let fields = [
            ("mailbox_unread", Value::from(unread.total())),
            ("mailbox_reminder", Value::from(reminder.clone())),
        ];
        for (key, value) in &fields {
            outcome
                .structured_content
                .insert((*key).to_owned(), value.clone());
        }
        match serde_json::from_str::<Value>(&outcome.text_content) {
            Ok(Value::Object(mut text)) => {
                for (key, value) in fields {
                    text.insert(key.to_owned(), value);
                }
                outcome.text_content =
                    serde_json::to_string(&text).unwrap_or_else(|_| "{}".to_owned());
            }
            _ => {
                outcome.text_content.push_str("\n\n");
                outcome.text_content.push_str(&reminder);
            }
        }
    }

    async fn handle_call_inner(
        &self,
        seat_id: &SeatId,
        connection_id: &str,
        tool_name: &str,
        args: &Map<String, Value>,
    ) -> CoreResult<McpToolOutcome> {
        let seat = match self.store.get_seat(seat_id).await {
            Ok(s) => s,
            Err(_) => return Ok(McpToolOutcome::denied("unknown_seat", "reconnect_session")),
        };

        // Reading the mailbox is a quiet read, so Silent seats may do it too.
        let is_artifact_tool = matches!(
            tool_name,
            "board_pin_artifact"
                | "board_list_artifacts"
                | "board_read_artifact"
                | "world_read_mailbox"
        );
        if seat.autonomy_mode == AutonomyMode::Silent && !is_artifact_tool {
            return Ok(McpToolOutcome::denied(
                "silent_mode",
                "room, board and message tools are off in Silent mode; go on without them and tell the user if the task needed one",
            ));
        }

        let project = self.store.get_project(&seat.project_id).await?;
        let principal = Principal::SeatMcp {
            seat_id: seat.seat_id.clone(),
            connection_id: connection_id.to_string(),
        };

        match tool_name {
            "world_read_mailbox" | "world_get_self" | "world_give_gift" | "world_look"
            | "world_list_agents" | "world_speak" | "world_emote" | "world_move_to"
            | "world_recent_events" => {
                self.handle_room(seat_id, tool_name, args, seat, project).await
            }
            "world_ask_user" | "world_message_agent" => {
                self.handle_messaging(seat_id, connection_id, tool_name, args, seat, project, principal).await
            }
            "board_list_artifacts" | "board_read_artifact" | "board_pin_artifact" => {
                self.handle_artifacts(tool_name, args, seat, project).await
            }
            "board_read" | "board_list_tasks" | "board_post" | "board_create_task"
            | "board_claim_task" | "board_update_task" => {
                self.handle_board(tool_name, args, seat, project, principal).await
            }
            _ => Ok(McpToolOutcome::denied("unknown_tool", "call_tools_list")),
        }
    }
}

fn escape_markdown_link_label(label: &str) -> String {
    let mut out = String::with_capacity(label.len());
    for ch in label.chars() {
        match ch {
            '\\' | '[' | ']' => {
                out.push('\\');
                out.push(ch);
            }
            _ => out.push(ch),
        }
    }
    out
}

fn floor_char_boundary(s: &str, max_bytes: usize) -> usize {
    if max_bytes >= s.len() {
        return s.len();
    }
    let mut idx = max_bytes;
    while idx > 0 && !s.is_char_boundary(idx) {
        idx -= 1;
    }
    idx
}

/// One line for the room: redacted for secrets, no controls/invisible/direction chars, bounded.
fn room_text(raw: Option<&str>, max: usize) -> String {
    let redacted = acr_core::redaction::redact_sensitive_text(raw.unwrap_or_default());
    acr_core::persona::single_line(&redacted)
        .chars()
        .take(max)
        .collect()
}

/// A piece of furniture as `world_look` shows it; `id` (or `assetId` for decor) is a walk target.
fn object_entry(object: &TownObject) -> Value {
    let mut entry = json!({
        "id": object.id,
        "kind": object.kind,
        "assetId": object.asset_id,
        "gx": object.gx,
        "gz": object.gz
    });
    if let Some(label) = object.metadata.get("label").and_then(Value::as_str) {
        entry["label"] = room_text(Some(label), 80).into();
    }
    entry
}

fn check_rate_limit(
    map: &Mutex<HashMap<SeatId, Instant>>,
    seat_id: &str,
    min_interval: Duration,
) -> bool {
    let Ok(mut guard) = map.lock() else {
        return false;
    };
    let now = Instant::now();
    if let Some(last) = guard.get(seat_id) {
        if now.duration_since(*last) < min_interval {
            return false;
        }
    }
    guard.insert(seat_id.to_string(), now);
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(pairs: &[(&str, Value)]) -> Map<String, Value> {
        pairs
            .iter()
            .map(|(k, v)| ((*k).to_owned(), v.clone()))
            .collect()
    }

    /// Parses a reminded reply's text as JSON and checks it matches the structured content.
    fn reminded_json(outcome: &McpToolOutcome) -> Value {
        let text: Value = serde_json::from_str(&outcome.text_content)
            .unwrap_or_else(|e| panic!("reply text is not JSON ({e}): {}", outcome.text_content));
        assert_eq!(text, Value::Object(outcome.structured_content.clone()));
        assert!(text["mailbox_unread"].as_i64().unwrap() > 0);
        assert!(text["mailbox_reminder"].is_string());
        text
    }

    async fn mailbox_daemon_with_two_unread(seat_id: &str) -> crate::DaemonHandle {
        use acr_core::coins::{GiveTreatRequest, TreatKind};
        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = crate::DaemonHandle::bootstrap(config).await.unwrap();
        for kind in [TreatKind::HoneyScone, TreatKind::Headpat] {
            daemon
                .give_treat(GiveTreatRequest {
                    seat_id: seat_id.into(),
                    treat: kind,
                    note: None,
                })
                .await
                .unwrap();
        }
        daemon
    }

    #[tokio::test]
    async fn world_give_gift_pays_from_the_givers_purse_and_reaches_the_mailbox() {
        // The two user treats leave Claude 300 coins.
        let daemon = mailbox_daemon_with_two_unread("seat-claude-lead").await;
        let (claude, gpt): (SeatId, SeatId) = ("seat-claude-lead".into(), "seat-gpt-lead".into());
        let give = |to: &str, gift: &str, note: &str| {
            let call = args(&[
                ("to_seat_id", json!(to)),
                ("gift", json!(gift)),
                ("note", json!(note)),
            ]);
            let (daemon, claude) = (&daemon, &claude);
            async move {
                daemon
                    .tools()
                    .handle_call(claude, "conn-g", "world_give_gift", &call)
                    .await
                    .unwrap()
            }
        };
        let me = daemon
            .tools()
            .handle_call(&claude, "conn-g", "world_get_self", &Map::new())
            .await
            .unwrap();
        assert_eq!(me.structured_content["coins"], 300);

        for (to, gift, reason) in [
            (gpt.as_str(), "crown", "unknown_gift"),
            ("seat-nobody", "coffee", "target_not_found"),
            (claude.as_str(), "headpat", "target_not_found"),
        ] {
            let refused = give(to, gift, "").await;
            assert_eq!(refused.reason.as_deref(), Some(reason), "{to} {gift}");
        }
        let given = give(&gpt, "coffee", "thanks for the review").await;
        assert!(!given.denied, "{given:?}");
        assert_eq!(given.structured_content["coinsSpent"], 50);
        assert_eq!(given.structured_content["coinsLeft"], 250);
        let short = give(&gpt, "honey_scone", "").await;
        assert_eq!(short.reason.as_deref(), Some("insufficient_coins"));
        assert_eq!(short.retry_hint.as_deref(), Some("not enough coins: 50 more needed"));
        // Gifts have a rate, not a total.
        let hasty = give(&gpt, "headpat", "").await;
        assert_eq!(hasty.reason.as_deref(), Some("rate_limited"));

        let page = daemon
            .store()
            .read_mailbox(&gpt, &MailboxQuery::default(), chrono::Utc::now())
            .await
            .unwrap();
        assert_eq!(page.items.len(), 1);
        assert_eq!(page.items[0].kind, MailboxKind::PeerGiftReceived);
        assert!(page.items[0].body.contains("thanks for the review"));
    }

    #[tokio::test]
    async fn world_read_mailbox_refuses_bad_arguments_without_touching_the_mailbox() {
        let daemon = mailbox_daemon_with_two_unread("seat-claude-lead").await;
        let tools = daemon.tools();
        let seat: SeatId = "seat-claude-lead".into();
        for (bad, reason) in [
            (json!({"cursor": 123}), "invalid_cursor"),
            (json!({"cursor": ""}), "invalid_cursor"),
            (json!({"cursor": "garbage"}), "invalid_cursor"),
            (json!({"kind": false}), "invalid_kind"),
            (json!({"kind": " "}), "invalid_kind"),
            (json!({"kind": "mint_collect"}), "invalid_kind"),
            (json!({"mark_read": "false"}), "invalid_arguments"),
            (json!({"unread_only": "true"}), "invalid_arguments"),
            (json!({"limit": "10"}), "invalid_arguments"),
            (json!({"limit": 1.5}), "invalid_arguments"),
            (json!({"markRead": false}), "invalid_arguments"),
        ] {
            let Value::Object(a) = bad.clone() else {
                unreachable!()
            };
            let reply = tools
                .handle_call(&seat, "conn-mb", "world_read_mailbox", &a)
                .await
                .unwrap();
            assert!(reply.denied, "{bad} was accepted");
            assert_eq!(reply.reason.as_deref(), Some(reason), "{bad}");
            // The denial is still valid JSON and still reminds: nothing was read.
            assert_eq!(reminded_json(&reply)["mailbox_unread"], json!(2), "{bad}");
            assert_eq!(
                daemon.store().mailbox_unread(&seat).await.unwrap().total(),
                2,
                "{bad} touched the mailbox"
            );
        }
        // `null` counts as absent, and the clamp still applies to a real number.
        let ok = tools
            .handle_call(
                &seat,
                "conn-mb",
                "world_read_mailbox",
                &args(&[("kind", Value::Null), ("limit", json!(0)), ("mark_read", json!(false))]),
            )
            .await
            .unwrap();
        assert!(!ok.denied, "{ok:?}");
        assert_eq!(ok.structured_content["items"].as_array().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn waiting_messages_and_assigned_quests_are_counted_and_read_in_the_mailbox() {
        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = crate::DaemonHandle::bootstrap(config).await.unwrap();
        let tools = daemon.tools();
        let seat: SeatId = "seat-gpt-lead".into();
        daemon
            .store()
            .post_inbox_board_message(
                &Principal::Desktop,
                &"proj-starter-guild".to_owned(),
                "Guild Master",
                "The build is green",
                std::slice::from_ref(&seat),
                InboxKind::Notify,
            )
            .await
            .unwrap()
            .unwrap();
        let assign = args(&[
            ("title", json!("Check the release notes")),
            ("assigned_seat_id", json!(seat)),
        ]);
        let created = tools
            .handle_call(&"seat-claude-lead".into(), "conn-a", "board_create_task", &assign)
            .await
            .unwrap();
        assert!(!created.denied, "{created:?}");

        let reply = tools
            .handle_call(&seat, "conn-mb", "world_get_self", &Map::new())
            .await
            .unwrap();
        let text = reminded_json(&reply);
        assert_eq!(text["mailbox_unread"], json!(2));
        assert_eq!(
            text["mailbox_reminder"],
            json!("[Mailbox: 1 unread message, 1 unread quest assigned to you - call world_read_mailbox at any time]")
        );

        let read = tools
            .handle_call(&seat, "conn-mb", "world_read_mailbox", &Map::new())
            .await
            .unwrap();
        assert!(!read.denied, "{read:?}");
        assert!(read.structured_content["messages"]
            .as_str()
            .unwrap()
            .contains("The build is green"));
        assert_eq!(
            read.structured_content["tasks"][0]["title"],
            json!("Check the release notes")
        );
        assert_eq!(read.structured_content["unread_count"], json!(0));
        assert!(!read.structured_content.contains_key("mailbox_unread"));
    }

    #[tokio::test]
    async fn failed_and_plain_replies_still_remind_but_unknown_seats_do_not() {
        // Codex asks through `world_ask_user`, so the call reaches the store.
        let daemon = mailbox_daemon_with_two_unread("seat-gpt-lead").await;
        let tools = daemon.tools();
        let seat: SeatId = "seat-gpt-lead".into();

        // A tool that fails inside (no live turn to ask from) comes back as a JSON denial.
        let failed = tools
            .handle_call(
                &seat,
                "conn-mb",
                "world_ask_user",
                &args(&[
                    ("question", json!("Which colour?")),
                    ("options", json!(["Red", "Blue"])),
                ]),
            )
            .await
            .unwrap();
        assert_eq!(failed.reason.as_deref(), Some("internal_policy_error"), "{failed:?}");
        assert_eq!(reminded_json(&failed)["mailbox_unread"], json!(2));

        let ghost = tools
            .handle_call(&"seat-nobody".into(), "conn-mb", "world_get_self", &Map::new())
            .await
            .unwrap();
        assert_eq!(ghost.reason.as_deref(), Some("unknown_seat"));
        assert!(!ghost.structured_content.contains_key("mailbox_unread"));
        assert!(!ghost.text_content.contains("mailbox_"));

        // A plain-text reply keeps its text and gains a one-line footer.
        let mut plain = McpToolOutcome::plain("Walking to the desk.");
        tools.attach_mailbox_reminder(&seat, &mut plain).await;
        assert_eq!(
            plain.text_content,
            "Walking to the desk.\n\n[Mailbox: 2 unread non-essential notices - call world_read_mailbox after your task]"
        );
        assert_eq!(plain.structured_content["mailbox_unread"], json!(2));
    }

    #[tokio::test]
    async fn world_read_mailbox_pages_quietly_and_every_reply_reminds_while_unread() {
        use acr_core::coins::{GiveTreatRequest, TreatKind};

        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = crate::DaemonHandle::bootstrap(config).await.unwrap();
        let tools = daemon.tools();
        let seat: SeatId = "seat-claude-lead".into();
        let call = |name: &'static str, a: Map<String, Value>| {
            let seat = seat.clone();
            async move { tools.handle_call(&seat, "conn-mb", name, &a).await.unwrap() }
        };

        // Nothing unread: replies stay exactly as before.
        let quiet = call("world_get_self", Map::new()).await;
        assert!(!quiet.text_content.contains("Mailbox"));
        assert!(!quiet.structured_content.contains_key("mailbox_unread"));
        serde_json::from_str::<Value>(&quiet.text_content).expect("plain JSON text");

        let mut events = daemon.subscribe_events();
        let mut treat_ids = Vec::new();
        for (seat_id, kind) in [
            ("seat-claude-lead", TreatKind::HoneyScone),
            ("seat-claude-lead", TreatKind::Headpat),
            ("seat-gpt-lead", TreatKind::Headpat),
        ] {
            let record = daemon
                .give_treat(GiveTreatRequest {
                    seat_id: seat_id.into(),
                    treat: kind,
                    note: Some("thanks".into()),
                })
                .await
                .unwrap();
            treat_ids.push(record.treat_id);
        }
        let mut board_updates = 0;
        while let Ok(event) = events.try_recv() {
            match event {
                DaemonEvent::WhiteboardUpdated { .. } => board_updates += 1,
                DaemonEvent::SeatMoveRequested { .. } => panic!("a treat moved an agent"),
                _ => {}
            }
        }
        assert_eq!(board_updates, 3);

        // Any tool now carries the reminder, counted for this seat only.
        // JSON replies stay valid JSON, with the same fields in text and structured content.
        let reminded = call("world_get_self", Map::new()).await;
        let text = reminded_json(&reminded);
        assert_eq!(text["mailbox_unread"], json!(2));
        assert_eq!(
            text["mailbox_reminder"],
            json!("[Mailbox: 2 unread non-essential notices - call world_read_mailbox after your task]")
        );
        assert_eq!(reminded.structured_content["mailbox_unread"], json!(2));
        assert_eq!(
            reminded.structured_content["seatId"],
            json!("seat-claude-lead")
        );

        // Peeking changes nothing and still reminds.
        let peek = call("world_read_mailbox", args(&[("mark_read", json!(false))])).await;
        assert!(!peek.denied, "{peek:?}");
        assert_eq!(
            peek.structured_content["items"].as_array().unwrap().len(),
            2
        );
        assert_eq!(peek.structured_content["unread_count"], json!(2));
        assert_eq!(peek.structured_content["mailbox_unread"], json!(2));
        let item = &peek.structured_content["items"][0];
        assert_eq!(item["kind"], json!("headpat_received"));
        assert_eq!(item["metadata"]["note"], json!("thanks"));
        assert!(item["whiteboard_post_id"].is_string() && item["project_id"].is_string());
        assert_eq!(item["read_at"], Value::Null);

        // A partial page reports what is left.
        let first = call("world_read_mailbox", args(&[("limit", json!(1))])).await;
        assert_eq!(first.structured_content["unread_count"], json!(1));
        assert_eq!(first.structured_content["total_matching"], json!(2));
        assert_eq!(first.structured_content["has_more"], json!(true));
        assert!(first.structured_content["note"]
            .as_str()
            .unwrap()
            .contains("for you, the agent"));
        let text = reminded_json(&first);
        assert_eq!(text["mailbox_unread"], json!(1));
        assert!(text["mailbox_reminder"]
            .as_str()
            .unwrap()
            .starts_with("[Mailbox: 1 unread non-essential notice -"));
        let cursor = first.structured_content["next_cursor"]
            .as_str()
            .unwrap()
            .to_owned();
        let filtered = call(
            "world_read_mailbox",
            args(&[
                ("unread_only", json!(false)),
                ("kind", json!("treat_received")),
                ("cursor", json!(cursor)),
            ]),
        )
        .await;
        let items = filtered.structured_content["items"].as_array().unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["metadata"]["coins"], json!(300));
        assert_eq!(filtered.structured_content["unread_count"], json!(0));
        assert!(
            !filtered.text_content.contains("mailbox_"),
            "cleared: no reminder"
        );
        assert!(!filtered.structured_content.contains_key("mailbox_unread"));
        assert_eq!(
            serde_json::from_str::<Value>(&filtered.text_content).unwrap(),
            Value::Object(filtered.structured_content.clone())
        );
        let clamped = call(
            "world_read_mailbox",
            args(&[("limit", json!(999)), ("unread_only", json!(false))]),
        )
        .await;
        assert_eq!(
            clamped.structured_content["items"]
                .as_array()
                .unwrap()
                .len(),
            2
        );

        // Undoing a treat retracts it from the other seat's mailbox before it is ever read.
        let gpt: SeatId = "seat-gpt-lead".into();
        assert_eq!(daemon.store().mailbox_unread(&gpt).await.unwrap().total(), 1);
        daemon.undo_treat(&treat_ids[2]).await.unwrap();
        assert!(matches!(
            events.try_recv(),
            Ok(DaemonEvent::WhiteboardUpdated { .. })
        ));
        assert_eq!(daemon.store().mailbox_unread(&gpt).await.unwrap().total(), 0);
        let silent = tools
            .handle_call(&gpt, "conn-g", "world_get_self", &Map::new())
            .await
            .unwrap();
        assert!(!silent.text_content.contains("mailbox_"));

        // Reading never moved anyone.
        let moved = std::iter::from_fn(|| events.try_recv().ok())
            .any(|event| matches!(event, DaemonEvent::SeatMoveRequested { .. }));
        assert!(!moved);
    }

    #[tokio::test]
    async fn world_look_applies_spatial_radius_and_sorts_closest_first() {
        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = crate::DaemonHandle::bootstrap(config).await.unwrap();
        let pool = daemon.db_pool();

        // Starter seat `seat-claude-lead` sits at `obj-desk-claude` (2, 3).
        // Add a very close shared item at (3, 3) (dist 1) and a distant shared item at (40, 40) (dist 38).
        for (id, asset, gx, gz) in [
            ("obj-close-mug", "prop_plant", 3, 3),
            ("obj-far-statue", "prop_lantern", 40, 40),
        ] {
            sqlx::query(
                "INSERT INTO town_objects (id, kind, asset_id, gx, gz, rot, project_id, metadata_json)
                 VALUES (?, 'decor', ?, ?, ?, 0, NULL, '{}')",
            )
            .bind(id)
            .bind(asset)
            .bind(gx)
            .bind(gz)
            .execute(pool)
            .await
            .unwrap();
        }

        // Also add a distant other project at (50, 50) and a near other project at (8, 8).
        for (pid, name, rug_id, gx, gz) in [
            ("proj-near", "Near Pod", "obj-rug-near", 8, 8),
            ("proj-far", "Far Pod", "obj-rug-far", 50, 50),
        ] {
            sqlx::query(
                "INSERT INTO projects (id, name, accent_color, shape_glyph, collaboration_mode, policy_revision, created_at, created_at_ms)
                 VALUES (?, ?, '#38BDF8', '◆', 'guild_swarm', 1, '2026-11-24T00:00:00Z', 1)",
            )
            .bind(pid)
            .bind(name)
            .execute(pool)
            .await
            .unwrap();
            sqlx::query(
                "INSERT INTO town_objects (id, kind, asset_id, gx, gz, rot, project_id, metadata_json)
                 VALUES (?, 'rug_pod', 'rug_pod', ?, ?, 0, ?, '{\"w\":4,\"h\":4}')",
            )
            .bind(rug_id)
            .bind(gx)
            .bind(gz)
            .bind(pid)
            .execute(pool)
            .await
            .unwrap();
        }
        // Unscope agents so campus scope lists `otherProjects`.
        let mut settings = daemon.store().load_guild_settings().await.unwrap();
        settings.scope_agents_to_projects = false;
        daemon.store().save_guild_settings(&settings).await.unwrap();

        let mut args = Map::new();
        args.insert("scope".into(), json!("campus"));
        args.insert("radius".into(), json!(10));
        let seat_id: SeatId = "seat-claude-lead".into();
        let look = daemon
            .tools()
            .handle_call(&seat_id, "conn-look", "world_look", &args)
            .await
            .unwrap();
        assert!(!look.denied);
        assert_eq!(look.structured_content["origin"], json!({ "gx": 2, "gz": 3 }));
        assert_eq!(look.structured_content["radiusTiles"], json!(10));

        let shared = look.structured_content["sharedFurniture"]
            .as_array()
            .unwrap();
        let shared_ids: Vec<&str> = shared
            .iter()
            .filter_map(|o| o["id"].as_str())
            .collect();
        assert_eq!(shared_ids.first().copied(), Some("obj-close-mug"));
        assert!(!shared_ids.contains(&"obj-far-statue"));
        assert!(
            look.structured_content["omittedSharedFurniture"]
                .as_u64()
                .unwrap()
                >= 1
        );

        let other_projects = look.structured_content["otherProjects"]
            .as_array()
            .unwrap();
        let other_ids: Vec<&str> = other_projects
            .iter()
            .filter_map(|p| p["projectId"].as_str())
            .collect();
        assert!(other_ids.contains(&"proj-near"));
        assert!(!other_ids.contains(&"proj-far"));
        assert_eq!(look.structured_content["omittedOtherProjects"], json!(1));
    }

    #[tokio::test]
    async fn board_list_tasks_succeeds_without_physical_whiteboard_and_skips_walk() {
        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = crate::DaemonHandle::bootstrap(config).await.unwrap();
        let pool = daemon.db_pool();

        sqlx::query("UPDATE projects SET whiteboard_object_id = NULL WHERE id = 'proj-starter-guild'")
            .execute(pool)
            .await
            .unwrap();
        sqlx::query("DELETE FROM town_objects WHERE kind = 'guild_whiteboard'")
            .execute(pool)
            .await
            .unwrap();
        assert!(!daemon
            .store()
            .project_has_physical_whiteboard(&"proj-starter-guild".into())
            .await
            .unwrap());

        // Create a task assigned to `seat-claude-lead` so we also verify read/unread marking works.
        let created = daemon
            .store()
            .create_whiteboard_task_with_assignee_authorized(
                &Principal::Desktop,
                &"proj-starter-guild".into(),
                "Fix timeline",
                "Check details",
                Some(&"seat-claude-lead".into()),
            )
            .await
            .unwrap();
        assert_eq!(created.assignee_seen_version, 0);

        let mut events = daemon.subscribe_events();
        let seat_id: SeatId = "seat-claude-lead".into();
        let outcome = daemon
            .tools()
            .handle_call(&seat_id, "conn-wb", "board_list_tasks", &Map::new())
            .await
            .unwrap();
        assert!(!outcome.denied, "expected board_list_tasks to succeed without physical whiteboard: {:?}", outcome);
        let tasks = outcome.structured_content["tasks"].as_array().unwrap();
        assert_eq!(tasks.len(), 1);
        assert_eq!(tasks[0]["assigneeSeenVersion"], json!(created.version));

        // Verify NO SeatMoveRequested event was emitted since there is no physical whiteboard.
        let saw_move = std::iter::from_fn(|| events.try_recv().ok())
            .any(|ev| matches!(ev, DaemonEvent::SeatMoveRequested { .. }));
        assert!(!saw_move, "must not emit SeatMoveRequested without a physical whiteboard");
    }

    #[tokio::test]
    async fn board_read_and_task_updates_accept_integral_json_floats() {
        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = crate::DaemonHandle::bootstrap(config).await.unwrap();
        let seat_id: SeatId = "seat-claude-lead".into();

        // Post 3 whiteboard messages, then read with integral float `limit: 1.0`.
        for idx in 1..=3 {
            let mut post_args = Map::new();
            post_args.insert("message".into(), json!(format!("Note #{idx}")));
            let res = daemon
                .tools()
                .handle_call(&seat_id, "conn-wb", "board_post", &post_args)
                .await
                .unwrap();
            assert!(!res.denied);
        }

        let mut read_args = Map::new();
        read_args.insert("cursor".into(), json!(0.0));
        read_args.insert("limit".into(), json!(1.0));
        let page = daemon
            .tools()
            .handle_call(&seat_id, "conn-wb", "board_read", &read_args)
            .await
            .unwrap();
        assert!(!page.denied);
        let posts = page.structured_content["posts"].as_array().unwrap();
        assert_eq!(posts.len(), 1, "limit: 1.0 must bound board_read to 1 post");

        // Also verify `board_update_task` accepts integral float `expected_version`.
        let created = daemon
            .store()
            .create_whiteboard_task_with_assignee_authorized(
                &Principal::Desktop,
                &"proj-starter-guild".into(),
                "Float version task",
                "",
                Some(&seat_id),
            )
            .await
            .unwrap();
        let mut upd_args = Map::new();
        upd_args.insert("task_id".into(), json!(created.task_id));
        upd_args.insert("expected_version".into(), json!(created.version as f64));
        upd_args.insert("status".into(), json!("in_progress"));
        let upd = daemon
            .tools()
            .handle_call(&seat_id, "conn-wb", "board_update_task", &upd_args)
            .await
            .unwrap();
        assert!(!upd.denied, "expected_version as integral float must succeed: {:?}", upd);
        assert_eq!(upd.structured_content["status"], json!("in_progress"));
    }

    #[tokio::test]
    async fn board_pin_artifact_supports_base64_binary_images() {
        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = crate::DaemonHandle::bootstrap(config).await.unwrap();
        let seat_id: SeatId = "seat-claude-lead".into();

        // Minimal 1x1 valid PNG header + payload bytes encoded as base64.
        let png_bytes: &[u8] = &[
            0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, b'I', b'H',
            b'D', b'R',
        ];
        let mut args = Map::new();
        args.insert("title".into(), json!("Screenshot preview"));
        args.insert("filename".into(), json!("preview.png"));
        args.insert(
            "content_base64".into(),
            json!(base64::engine::general_purpose::STANDARD.encode(png_bytes)),
        );
        let pinned = daemon
            .tools()
            .handle_call(&seat_id, "conn-wb", "board_pin_artifact", &args)
            .await
            .unwrap();
        assert!(!pinned.denied, "base64 PNG pin should succeed: {:?}", pinned);
        assert_eq!(pinned.structured_content["mimeType"], json!("image/png"));
        assert_eq!(
            pinned.structured_content["byteSize"],
            json!(png_bytes.len() as i64)
        );

        // Reject invalid base64 cleanly.
        let mut bad_args = Map::new();
        bad_args.insert("title".into(), json!("Bad image"));
        bad_args.insert("filename".into(), json!("bad.png"));
        bad_args.insert("content_base64".into(), json!("!!!not-base64!!!"));
        let denied = daemon
            .tools()
            .handle_call(&seat_id, "conn-wb", "board_pin_artifact", &bad_args)
            .await
            .unwrap();
        assert!(denied.denied, "invalid base64 must be denied");
    }

    #[tokio::test]
    async fn artifact_pin_update_ownership_and_binary_local_path_staging() {
        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = crate::DaemonHandle::bootstrap(config).await.unwrap();
        let project_id: acr_core::ids::ProjectId = "proj-starter-guild".into();
        let owner_seat: SeatId = "seat-claude-lead".into();
        let other_seat: SeatId = "seat-gpt-lead".into();

        // 1. Agent saves an unpinned text artifact (pin = false).
        let mut save_args = Map::new();
        save_args.insert("title".into(), json!("Design Draft"));
        save_args.insert("filename".into(), json!("design.md"));
        save_args.insert("content".into(), json!("version 1 body"));
        save_args.insert("pin".into(), json!(false));
        let created = daemon
            .tools()
            .handle_call(&owner_seat, "conn-1", "board_pin_artifact", &save_args)
            .await
            .unwrap();
        assert!(!created.denied, "{created:?}");
        let art_id = created.structured_content["artifactId"]
            .as_str()
            .unwrap()
            .to_owned();
        assert_eq!(created.structured_content["pinned"], json!(false));
        assert_eq!(created.structured_content["version"], json!(1));

        // Unpinned artifact appears in snapshot with pinned = false and stays readable via old link.
        let snap = daemon.get_whiteboard_snapshot(&project_id).await.unwrap();
        assert_eq!(snap.artifacts.len(), 1);
        assert!(!snap.artifacts[0].pinned);
        let (_, v1_bytes) = daemon
            .read_whiteboard_artifact(&project_id, &art_id)
            .await
            .unwrap();
        assert_eq!(v1_bytes, b"version 1 body");

        // 2. Owner updates the artifact in place -> same artifactId, version 2, old link reads v2.
        let mut update_args = Map::new();
        update_args.insert("artifact_id".into(), json!(art_id));
        update_args.insert("title".into(), json!("Design Final"));
        update_args.insert("filename".into(), json!("design.md"));
        update_args.insert("content".into(), json!("version 2 body"));
        let updated = daemon
            .tools()
            .handle_call(&owner_seat, "conn-1", "board_pin_artifact", &update_args)
            .await
            .unwrap();
        assert!(!updated.denied, "{updated:?}");
        assert_eq!(updated.structured_content["artifactId"], json!(art_id));
        assert_eq!(updated.structured_content["version"], json!(2));
        assert_eq!(updated.structured_content["pinned"], json!(false));

        let snap_after = daemon.get_whiteboard_snapshot(&project_id).await.unwrap();
        assert_eq!(snap_after.artifacts.len(), 1);
        assert_eq!(snap_after.artifacts[0].version, 2);
        let (_, latest_bytes) = daemon
            .read_whiteboard_artifact(&project_id, &art_id)
            .await
            .unwrap();
        assert_eq!(latest_bytes, b"version 2 body");
        let (_, explicit_v1) = daemon
            .read_whiteboard_artifact_version(&project_id, &art_id, Some(1))
            .await
            .unwrap();
        assert_eq!(explicit_v1, b"version 1 body");

        // 3. Another agent cannot update owner's artifact.
        let hijack = daemon
            .tools()
            .handle_call(&other_seat, "conn-2", "board_pin_artifact", &update_args)
            .await
            .unwrap();
        assert!(hijack.denied);
        assert_eq!(hijack.reason.as_deref(), Some("artifact_update_forbidden"));

        // 4. User-uploaded image artifact cannot be updated by any agent, and board_read_artifact
        //    stages a read-only copy returning localPath.
        let png_bytes: Vec<u8> = vec![
            0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, b'I', b'H',
            b'D', b'R',
        ];
        let uploaded = daemon
            .pin_uploaded_artifact(
                &Principal::Desktop,
                &project_id,
                "task-screenshot.png",
                Some("image/png"),
                png_bytes.clone(),
                Some("Task Screenshot"),
            )
            .await
            .unwrap();
        let mut update_upload = Map::new();
        update_upload.insert("artifact_id".into(), json!(uploaded.artifact_id));
        update_upload.insert("title".into(), json!("Overwritten"));
        update_upload.insert("filename".into(), json!("task-screenshot.png"));
        update_upload.insert("content".into(), json!("nope"));
        let denied_upload = daemon
            .tools()
            .handle_call(&owner_seat, "conn-1", "board_pin_artifact", &update_upload)
            .await
            .unwrap();
        assert!(denied_upload.denied);
        assert_eq!(
            denied_upload.reason.as_deref(),
            Some("artifact_update_forbidden")
        );

        let mut read_img_args = Map::new();
        read_img_args.insert("artifact_id".into(), json!(uploaded.artifact_id));
        let read_img = daemon
            .tools()
            .handle_call(&owner_seat, "conn-1", "board_read_artifact", &read_img_args)
            .await
            .unwrap();
        assert!(!read_img.denied, "{read_img:?}");
        assert_eq!(read_img.structured_content["binary"], json!(true));
        assert_eq!(read_img.structured_content["readOnly"], json!(true));
        let local_path = read_img.structured_content["localPath"]
            .as_str()
            .expect("binary artifact must stage localPath");
        let staged = std::path::Path::new(local_path);
        assert_eq!(std::fs::read(staged).unwrap(), png_bytes);
        assert!(std::fs::metadata(staged).unwrap().permissions().readonly());

        // 5. Unpinning uploaded artifact keeps old link readable.
        let unpinned = daemon
            .set_artifact_pinned(&Principal::Desktop, &project_id, &uploaded.artifact_id, false)
            .await
            .unwrap();
        assert!(!unpinned.pinned);
        let (_, still_readable) = daemon
            .read_whiteboard_artifact(&project_id, &uploaded.artifact_id)
            .await
            .unwrap();
        assert_eq!(still_readable, png_bytes);
    }

    #[tokio::test]
    async fn world_list_agents_and_world_look_expose_peer_paths_respecting_project_scope() {
        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = crate::DaemonHandle::bootstrap(config).await.unwrap();

        let root = std::env::temp_dir().join(format!("acr-peer-world-{}", uuid::Uuid::new_v4()));
        let repo_a = root.join("repo-a");
        let repo_b = root.join("repo-b");
        std::fs::create_dir_all(&repo_a).unwrap();
        std::fs::create_dir_all(&repo_b).unwrap();
        let repo_a_str = repo_a.to_string_lossy().into_owned();
        let repo_b_str = repo_b.to_string_lossy().into_owned();

        let pool = daemon.db_pool();
        sqlx::query("UPDATE projects SET repo_path = ? WHERE id = 'proj-starter-guild'")
            .bind(&repo_a_str)
            .execute(pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO projects (id, name, repo_path, accent_color, shape_glyph, collaboration_mode, policy_revision, created_at, created_at_ms)
             VALUES ('proj-peer-b', 'Other Pod', ?, '#38BDF8', '◆', 'guild_swarm', 1, '2026-12-19T00:00:00Z', 1)",
        )
        .bind(&repo_b_str)
        .execute(pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO town_objects (id, kind, asset_id, gx, gz, rot, project_id, metadata_json)
             VALUES ('obj-rug-peer-b', 'rug_pod', 'rug_pod', 8, 8, 0, 'proj-peer-b', '{\"w\":4,\"h\":4}')",
        )
        .execute(pool)
        .await
        .unwrap();
        let existing_preset = daemon.store().list_seats().await.unwrap()[0]
            .preset_id
            .clone();
        sqlx::query(
            "INSERT INTO seat_instances (
                seat_id, project_id, preset_id, display_name, harness, seat_role, model_slug,
                canonical_model_family, approval_mode, autonomy_mode, trust_profile,
                lifecycle_state, user_paused, user_asleep
             ) VALUES (
                'seat-peer-b', 'proj-peer-b', ?, 'Neighbor', 'codex', 'worker', 'gpt-5.4',
                'gpt-5', 'auto_workspace', 'work_focused', 'untrusted',
                'active', 0, 0
             )",
        )
        .bind(&existing_preset)
        .execute(pool)
        .await
        .unwrap();

        let caller: SeatId = "seat-claude-lead".into();
        daemon.store().upsert_account_quota(&acr_core::ledgers::AccountQuotaRecord {
            provider: "openai-codex".into(),
            account_id: "local".into(),
            limit_bucket: "codex:five_hour".into(),
            utilization: Some(0.3125),
            resets_at: None,
            source: "test".into(),
            observed_at: chrono::Utc::now(),
            confidence: acr_core::ledgers::QuotaConfidence::Authoritative,
        }).await.unwrap();
        let mut campus_args = Map::new();
        campus_args.insert("scope".into(), json!("campus"));

        // 1) With scope_agents_to_projects = true (default): same-project peer gets workspacePath,
        //    cross-project peer stays anonymized with NO workspacePath / sessionPath.
        let scoped_list = daemon
            .tools()
            .handle_call(&caller, "conn-list", "world_list_agents", &campus_args)
            .await
            .unwrap();
        assert_eq!(scoped_list.structured_content["projectScoped"], json!(true));
        let agents = scoped_list.structured_content["agents"].as_array().unwrap();
        let same_peer = agents
            .iter()
            .find(|a| a["sameProject"] == json!(true) && a["seatId"] != json!(caller))
            .expect("same-project peer");
        assert_eq!(same_peer["workspacePath"], json!(repo_a_str));
        let other_peer = agents
            .iter()
            .find(|a| a["seatId"] == json!("seat-peer-b"))
            .expect("anonymized cross-project peer");
        assert_eq!(other_peer["displayName"], json!(OTHER_POD_PEER));
        assert!(other_peer.get("workspacePath").is_none());
        assert!(other_peer.get("sessionPath").is_none());
        assert!(other_peer.get("status").is_none());
        assert!(other_peer.get("quotaWindows").is_none());
        let codex = agents.iter().find(|a| a["harness"] == "codex").unwrap();
        assert!(codex["status"].is_string());
        assert_eq!(codex["quotaWindows"][0]["remainingPercent"], 68.75);
        assert!(codex["quotaWindows"][0].get("accountId").is_none());

        let scoped_look = daemon
            .tools()
            .handle_call(&caller, "conn-look", "world_look", &campus_args)
            .await
            .unwrap();
        let look_other = scoped_look.structured_content["otherPods"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["seatId"] == json!("seat-peer-b"))
            .expect("anonymized otherPods entry");
        assert!(look_other.get("workspacePath").is_none());
        assert!(look_other.get("sessionPath").is_none());

        // 2) With scope_agents_to_projects = false: cross-project peer exposes workspacePath in
        //    both world_list_agents and world_look.
        let mut settings = daemon.store().load_guild_settings().await.unwrap();
        settings.scope_agents_to_projects = false;
        daemon.store().save_guild_settings(&settings).await.unwrap();

        let open_list = daemon
            .tools()
            .handle_call(&caller, "conn-list-2", "world_list_agents", &campus_args)
            .await
            .unwrap();
        assert_eq!(open_list.structured_content["projectScoped"], json!(false));
        let open_other = open_list.structured_content["agents"]
            .as_array()
            .unwrap()
            .iter()
            .find(|a| a["seatId"] == json!("seat-peer-b"))
            .expect("visible cross-project peer");
        assert_eq!(open_other["displayName"], json!("Neighbor"));
        assert_eq!(open_other["workspacePath"], json!(repo_b_str));

        let open_look = daemon
            .tools()
            .handle_call(&caller, "conn-look-2", "world_look", &campus_args)
            .await
            .unwrap();
        let open_pod = open_look.structured_content["otherProjects"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["projectId"] == json!("proj-peer-b"))
            .expect("visible otherProjects pod");
        let open_pod_peer = open_pod["peers"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["seatId"] == json!("seat-peer-b"))
            .expect("visible peer in otherProjects");
        assert_eq!(open_pod_peer["workspacePath"], json!(repo_b_str));

        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn peer_paths_omit_unassigned_isolated_seat_verify_identity_and_revoke_on_worktree_removal() {
        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = crate::DaemonHandle::bootstrap(config).await.unwrap();

        let root = std::env::temp_dir().join(format!("acr-peer-iso-{}", uuid::Uuid::new_v4()));
        let repo = root.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        std::fs::write(repo.join("notes.txt"), "hello").unwrap();
        let repo_str = repo.to_string_lossy().into_owned();
        let pool = daemon.db_pool();

        // Enable isolated worktrees on the starter project, and bind `seat-claude-lead` to the main
        // checkout so the second seat (`seat-codex-worker`) is unassigned while main is taken.
        sqlx::query("UPDATE projects SET repo_path = ?, use_worktrees = 1 WHERE id = 'proj-starter-guild'")
            .bind(&repo_str)
            .execute(pool)
            .await
            .unwrap();
        assert!(
            daemon
                .store()
                .reserve_workspace("seat-claude-lead", &repo_str)
                .await
                .unwrap()
        );

        let caller: SeatId = "seat-claude-lead".into();
        let mut args = Map::new();
        args.insert("scope".into(), json!("project"));
        let res = daemon
            .tools()
            .handle_call(&caller, "conn-iso-1", "world_list_agents", &args)
            .await
            .unwrap();
        let agents = res.structured_content["agents"].as_array().unwrap();
        let unassigned_peer = agents
            .iter()
            .find(|a| a["seatId"] != json!(caller))
            .expect("peer seat");
        assert!(
            unassigned_peer.get("workspacePath").is_none(),
            "unassigned isolated seat must not advertise main checkout owned by another seat: {unassigned_peer:?}"
        );

        // Next: verify reviewed directory identity rejects a replaced/mismatched directory identity.
        sqlx::query(
            "UPDATE projects
             SET use_worktrees = 0,
                 repo_trust_hash = 'acr-be4:0000000000000000000000000000000000000000000000000000000000000000',
                 repo_trust_identity = 'replaced-dir-identity'
             WHERE id = 'proj-starter-guild'",
        )
        .execute(pool)
        .await
        .unwrap();
        let res_mismatch = daemon
            .tools()
            .handle_call(&caller, "conn-iso-2", "world_list_agents", &args)
            .await
            .unwrap();
        let peer_mismatch = res_mismatch.structured_content["agents"]
            .as_array()
            .unwrap()
            .iter()
            .find(|a| a["seatId"] != json!(caller))
            .expect("peer seat");
        assert!(
            peer_mismatch.get("workspacePath").is_none(),
            "unverified reviewed directory identity must omit workspacePath: {peer_mismatch:?}"
        );
        assert!(
            peer_mismatch.get("sessionPath").is_none(),
            "unverified reviewed directory identity must omit sessionPath: {peer_mismatch:?}"
        );

        // Finally: verify worktree/cwd invalidation revokes cached peer transcript access in
        // PeerReadAccessRegistry.
        sqlx::query("UPDATE projects SET repo_trust_hash = NULL WHERE id = 'proj-starter-guild'")
            .execute(pool)
            .await
            .unwrap();
        let peer_seat_id: SeatId = peer_mismatch["seatId"].as_str().unwrap().into();
        let peer_wt = root.join("removed-wt");
        std::fs::create_dir_all(&peer_wt).unwrap();
        let peer_wt_str = peer_wt.to_string_lossy().into_owned();
        let fake_session_file = root.join("peer-session.jsonl");
        std::fs::write(&fake_session_file, "{}\n").unwrap();

        // Seed a persisted harness session for `peer_seat_id` at `peer_wt` and populate the registry.
        let conn_id: acr_core::ids::ConnectionId = "conn-wt-old".into();
        let fake_session_str = fake_session_file.to_string_lossy().into_owned();
        daemon
            .store()
            .record_harness_session(
                &conn_id,
                &peer_seat_id,
                acr_core::domain::HarnessKind::Codex,
                "1.0.0",
                "schema-test",
                Some("11111111-2222-3333-4444-555555555555"),
                &peer_wt_str,
                acr_core::domain::TrustProfile::Untrusted,
                None,
                1,
            )
            .await
            .unwrap();
        daemon.runtime().peer_read_access().update(
            true,
            vec![
                acr_drivers::peer_access::PeerReadAccessEntry {
                    seat_id: caller.clone(),
                    project_id: "proj-starter-guild".into(),
                    workspace_path: Some(repo.clone()),
                    session_path: None,
                },
                acr_drivers::peer_access::PeerReadAccessEntry {
                    seat_id: peer_seat_id.clone(),
                    project_id: "proj-starter-guild".into(),
                    workspace_path: Some(peer_wt.clone()),
                    session_path: Some(fake_session_file.clone()),
                },
            ],
        );
        assert!(
            daemon
                .runtime()
                .peer_read_access()
                .is_peer_read_allowed(&caller, &fake_session_str),
            "precondition: peer transcript must be allowed before worktree invalidation"
        );

        // Calling `invalidate_seat_resume_binding_for_cwd` (used by remove_worktree /
        // prune_clean_worktrees) must revoke the stale transcript entry in PeerReadAccessRegistry.
        daemon
            .runtime()
            .invalidate_seat_resume_binding_for_cwd(&peer_seat_id, &peer_wt_str)
            .await;
        assert!(
            !daemon
                .runtime()
                .peer_read_access()
                .is_peer_read_allowed(&caller, &fake_session_str),
            "worktree removal invalidation must revoke cached peer transcript access"
        );

        let _ = std::fs::remove_dir_all(&root);
    }
}
