//! Frozen-Schema `acr_world` MCP ToolHandler Core (§6.2–§6.5, G5, G6, G7, G8).
//!
//! Guarantees:
//! - Lowest-common-denominator flat JSON Schemas (primitives, string enums, zero `$ref`/`anyOf`/`oneOf`)
//! - Tool names (`mcp__acr_world__<name>`) strictly < 64 chars
//! - Call-time policy enforcement returning structured model-readable JSON denials (never transport errors)

mod peers;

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
            "Send a message to another agent. Kinds: ask, answer, handoff (pass work), and notify (no reply needed; waits until their current turn ends). The message also shows on the project Whiteboard, so do not post it there too. Text over 16000 characters is cut. Other projects are reachable only while world_list_agents says projectScoped false.",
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
            "Create a quest on the project Whiteboard, optionally assigned to an active teammate. Assigning does not notify them: also send a world_message_agent handoff.",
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
            "Pin an immutable SHA-256 artifact to the project Whiteboard: pass rel_path to snapshot a workspace file, content + filename for UTF-8 text, or content_base64 + filename for binary/image deliverables without touching Git. Put the returned artifactLink on its own line in your reply to show it.",
            json!({
                "type": "object",
                "properties": {
                    "title": { "type": "string" },
                    "rel_path": { "type": "string" },
                    "content": { "type": "string" },
                    "content_base64": { "type": "string" },
                    "filename": { "type": "string" },
                    "mime_type": { "type": "string" }
                },
                "required": ["title"]
            }),
        ),
        tool_def(
            "board_list_artifacts",
            "List pinned artifacts in this Project Pod, newest first.",
            json!({
                "type": "object",
                "properties": {
                    "limit": { "type": "integer" }
                }
            }),
        ),
        tool_def(
            "board_read_artifact",
            "Read a pinned artifact in this Project Pod by artifact_id. Text/code/markdown/HTML artifacts support 1-based start_line/end_line slicing and max_bytes capping; binary artifacts return metadata.",
            json!({
                "type": "object",
                "properties": {
                    "artifact_id": { "type": "string" },
                    "start_line": { "type": "integer" },
                    "end_line": { "type": "integer" },
                    "max_bytes": { "type": "integer" }
                },
                "required": ["artifact_id"]
            }),
        ),
        tool_def(
            "world_read_mailbox",
            "Read your mailbox of non-essential notices (treats and headpats from the user, gifts from teammates, your arcade records). They never interrupt your work: read them after your task. Newest first. unread_only defaults to true, limit to 20 (max 50); pass next_cursor as cursor for the next page. mark_read (default true) marks only the returned items read; pass false to peek.",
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

    /// Runs one `acr_world` tool. While the seat has unread mailbox notices, the reply ends with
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
    /// reply gets a one-line footer. Nothing changes while the mailbox has no unread notice.
    async fn attach_mailbox_reminder(&self, seat_id: &SeatId, outcome: &mut McpToolOutcome) {
        let unread = match self.store.mailbox_unread_count(seat_id).await {
            Ok(unread) if unread > 0 => unread,
            Ok(_) => return,
            Err(error) => {
                tracing::warn!(%error, "could not count unread mailbox notices");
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
            ("mailbox_unread", Value::from(unread)),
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
            // A pure read: no walk, no pose change, no wake.
            "world_read_mailbox" => {
                // Every argument is checked before the store is touched, so a malformed call
                // never marks anything read.
                let query = match parse_mailbox_query(args) {
                    Ok(query) => query,
                    Err(denied) => return Ok(denied),
                };
                let page = self
                    .store
                    .read_mailbox(&seat.seat_id, &query, chrono::Utc::now())
                    .await?;
                let mut result = serde_json::to_value(page)?;
                // Agents otherwise tell the user that the gift was for them.
                result["note"] =
                    json!("These notices are for you, the agent. The user got nothing here and needs no report.");
                Ok(McpToolOutcome::ok(result))
            }
            "world_get_self" => {
                let objs = self.store.list_objects().await?;
                let coord = seat
                    .seat_object_id
                    .as_ref()
                    .and_then(|oid| objs.iter().find(|o| &o.id == oid))
                    .map(|o| (o.gx, o.gz))
                    .unwrap_or((0, 0));
                Ok(McpToolOutcome::ok(json!({
                    "seatId": seat.seat_id,
                    "displayName": seat.display_name,
                    "projectId": project.id,
                    "projectName": project.name,
                    "collaborationMode": project.collaboration_mode,
                    "autonomyMode": seat.autonomy_mode,
                    "gx": coord.0,
                    "gz": coord.1,
                    "coins": self.store.purse_coins(&seat.seat_id).await?
                })))
            }
            "world_give_gift" => {
                let Some(gift) = args
                    .get("gift")
                    .and_then(Value::as_str)
                    .and_then(GiftKind::parse)
                else {
                    return Ok(McpToolOutcome::denied("unknown_gift", &gift_prices()));
                };
                if seat.autonomy_mode != AutonomyMode::Living {
                    return Ok(McpToolOutcome::denied(
                        "work_focused_mode",
                        "only works in Living mode, which the user can turn on for you",
                    ));
                }
                let target_id = args
                    .get("to_seat_id")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let teammate = match self.store.get_seat(target_id).await {
                    Ok(other)
                        if other.seat_id != seat.seat_id
                            && other.project_id == seat.project_id
                            && other.lifecycle_state != SeatLifecycleState::Retired =>
                    {
                        other
                    }
                    _ => {
                        return Ok(McpToolOutcome::denied(
                            "target_not_found",
                            "pick_a_teammate_from_world_list_agents",
                        ))
                    }
                };
                let Some(coins) = &self.coins else {
                    return Ok(McpToolOutcome::denied("gifts_unavailable", "try_again_later"));
                };
                if let Some(denied) = self.over_room_limit(seat_id, RoomAction::Gift) {
                    return Ok(denied);
                }
                let note = args.get("note").and_then(Value::as_str);
                match coins.give_gift(&seat, &teammate, gift, note).await {
                    Ok(coins_left) => Ok(McpToolOutcome::ok(json!({
                        "gift": gift,
                        "toSeatId": teammate.seat_id,
                        "coinsSpent": gift.price(),
                        "coinsLeft": coins_left
                    }))),
                    Err(CoreError::Rejected { code, message, .. })
                        if code == RejectionCode::InsufficientCoins
                            || code == RejectionCode::InvalidInput =>
                    {
                        let reason = if code == RejectionCode::InvalidInput {
                            "invalid_arguments"
                        } else {
                            "insufficient_coins"
                        };
                        Ok(McpToolOutcome::denied(reason, &message))
                    }
                    Err(error) => Err(error),
                }
            }
            "world_look" => {
                let include_screenshot = args
                    .get("include_screenshot")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let settings = self.store.load_guild_settings().await?;
                let mut screenshot_note = "off_by_default";
                if include_screenshot {
                    if !settings.allow_world_look_screenshots {
                        screenshot_note = "disabled_by_guild_settings";
                    } else if !check_rate_limit(
                        &self.look_screenshot_rate,
                        seat_id,
                        Duration::from_secs(120),
                    ) {
                        screenshot_note = "rate_limited_1_per_2min";
                    } else {
                        screenshot_note = "text_only_in_headless_daemon";
                    }
                }
                let campus = args.get("scope").and_then(Value::as_str) == Some("campus");
                let radius = args
                    .get("radius")
                    .and_then(json_integral_i64)
                    .map(|r| {
                        r.clamp(
                            i64::from(WORLD_LOOK_MIN_RADIUS_TILES),
                            i64::from(WORLD_LOOK_MAX_RADIUS_TILES),
                        ) as i32
                    })
                    .unwrap_or(WORLD_LOOK_RADIUS_TILES);
                let scoped = settings.scope_agents_to_projects;
                let seats: Vec<SeatInstance> = self
                    .store
                    .list_seats()
                    .await?
                    .into_iter()
                    .filter(|s| s.lifecycle_state == SeatLifecycleState::Active)
                    .collect();
                let all_projects = self.store.list_projects().await?;
                let project_map: HashMap<String, acr_core::domain::ProjectPod> = all_projects
                    .iter()
                    .cloned()
                    .map(|p| (p.id.clone(), p))
                    .collect();
                let directory = self
                    .peer_directory(scoped, &seats, &project_map)
                    .await?;
                let objects = self.store.list_objects().await?;
                let anchor = seat_anchor_tile(&seat, &objects);
                let peer_entry = |s: &SeatInstance| {
                    let mut entry = directory.entry(s);
                    entry["stopped"] = json!(s.user_paused);
                    entry
                };
                let peers: Vec<Value> = seats
                    .iter()
                    .filter(|s| s.project_id == seat.project_id && s.seat_id != seat.seat_id)
                    .map(peer_entry)
                    .collect();
                let stations: Vec<Value> = objects
                    .iter()
                    .filter(|o| o.project_id.as_deref() == Some(project.id.as_str()))
                    .map(object_entry)
                    .collect();
                // Shared furniture this seat may walk to (`world_move_to`): no project, not on
                // another project's carpet, filtered within `radius` tiles and sorted closest-first.
                let all_shared: Vec<&TownObject> = walkable_objects(&seat, &objects)
                    .into_iter()
                    .filter(|o| o.project_id.is_none())
                    .collect();
                let total_shared = all_shared.len();
                let mut nearby_shared: Vec<&TownObject> = all_shared
                    .into_iter()
                    .filter(|o| tile_chebyshev_distance(anchor, (o.gx, o.gz)) <= radius)
                    .collect();
                nearby_shared.sort_by(|a, b| {
                    tile_squared_distance(anchor, (a.gx, a.gz))
                        .cmp(&tile_squared_distance(anchor, (b.gx, b.gz)))
                        .then_with(|| a.id.cmp(&b.id))
                });
                let shared: Vec<Value> = nearby_shared
                    .into_iter()
                    .take(LOOK_LIST_CAP)
                    .map(object_entry)
                    .collect();
                let omitted_shared = total_shared.saturating_sub(shared.len());
                let mut out = json!({
                    "projectId": project.id,
                    "projectName": project.name,
                    "scope": if campus { "campus" } else { "project" },
                    "projectScoped": scoped,
                    "origin": { "gx": anchor.0, "gz": anchor.1 },
                    "radiusTiles": radius,
                    "peers": peers,
                    "stations": stations,
                    "sharedFurniture": shared,
                    "omittedSharedFurniture": omitted_shared,
                    "screenshotStatus": screenshot_note
                });
                if campus {
                    let others = seats.iter().filter(|s| s.project_id != seat.project_id);
                    if scoped {
                        // Availability only: no names, roles or places of other pods (§6.3).
                        let anon: Vec<Value> = others
                            .take(LOOK_LIST_CAP)
                            .map(|s| json!({ "seatId": s.seat_id, "displayName": OTHER_POD_PEER, "sameProject": false }))
                            .collect();
                        out["otherPods"] = Value::Array(anon);
                    } else {
                        let all_other_projects: Vec<_> = all_projects
                            .into_iter()
                            .filter(|p| p.id != project.id && p.orphaned_at.is_none())
                            .collect();
                        let total_other_projects = all_other_projects.len();
                        let mut nearby_projects: Vec<_> = all_other_projects
                            .into_iter()
                            .filter_map(|p| {
                                let (cheb, sq) =
                                    project_distance_from_anchor(anchor, &p.id, &objects)?;
                                (cheb <= radius).then_some((sq, p))
                            })
                            .collect();
                        nearby_projects.sort_by(|(sq_a, a), (sq_b, b)| {
                            sq_a.cmp(sq_b).then_with(|| a.id.cmp(&b.id))
                        });
                        let pods: Vec<Value> = nearby_projects
                            .into_iter()
                            .take(LOOK_LIST_CAP)
                            .map(|(_, p)| {
                                let mut pod_stations: Vec<&TownObject> = objects
                                    .iter()
                                    .filter(|o| o.project_id.as_deref() == Some(p.id.as_str()))
                                    .collect();
                                pod_stations.sort_by(|a, b| {
                                    tile_squared_distance(anchor, (a.gx, a.gz))
                                        .cmp(&tile_squared_distance(anchor, (b.gx, b.gz)))
                                        .then_with(|| a.id.cmp(&b.id))
                                });
                                json!({
                                    "projectId": p.id,
                                    "projectName": p.name,
                                    "peers": others
                                        .clone()
                                        .filter(|s| s.project_id == p.id)
                                        .map(peer_entry)
                                        .collect::<Vec<_>>(),
                                    "stations": pod_stations
                                        .into_iter()
                                        .take(WORLD_LOOK_OTHER_PROJECT_STATIONS_CAP)
                                        .map(object_entry)
                                        .collect::<Vec<_>>(),
                                })
                            })
                            .collect();
                        let omitted_other_projects =
                            total_other_projects.saturating_sub(pods.len());
                        out["otherProjects"] = Value::Array(pods);
                        out["omittedOtherProjects"] = json!(omitted_other_projects);
                    }
                }
                Ok(McpToolOutcome::ok(out))
            }
            "world_list_agents" => {
                let scope = args
                    .get("scope")
                    .and_then(Value::as_str)
                    .unwrap_or("project");
                let scoped = self
                    .store
                    .load_guild_settings()
                    .await?
                    .scope_agents_to_projects;
                let mut seats = self.store.list_seats().await?;
                seats.retain(|s| s.lifecycle_state == SeatLifecycleState::Active);
                let all_projects = self.store.list_projects().await?;
                let project_map: HashMap<String, acr_core::domain::ProjectPod> = all_projects
                    .iter()
                    .cloned()
                    .map(|p| (p.id.clone(), p))
                    .collect();
                let directory = self
                    .peer_directory(scoped, &seats, &project_map)
                    .await?;
                let campus = scope == "campus";
                let agents: Vec<_> = seats.iter()
                    .filter(|s| campus || s.project_id == seat.project_id)
                    .map(|s| {
                        let same = s.project_id == seat.project_id;
                        if scoped && !same {
                            return json!({
                                "seatId": s.seat_id, "displayName": OTHER_POD_PEER, "sameProject": false
                            });
                        }
                        let mut entry = directory.entry(s);
                        if s.seat_id == seat.seat_id {
                            entry["self"] = json!(true);
                        }
                        if campus {
                            entry["sameProject"] = json!(same);
                            if !scoped {
                                entry["projectId"] = json!(s.project_id);
                                entry["projectName"] = json!(project_map.get(&s.project_id).map(|p| &p.name));
                            }
                        }
                        entry
                    })
                    .collect();
                Ok(McpToolOutcome::ok(json!({
                    "scope": if campus { "campus" } else { "project" },
                    "projectScoped": scoped,
                    "agents": agents
                })))
            }
            "world_speak" => {
                let text = room_text(args.get("text").and_then(Value::as_str), 240);
                if text.is_empty() {
                    return Ok(McpToolOutcome::denied("empty_text", "say_something"));
                }
                if let Some(denied) = self.over_room_limit(seat_id, RoomAction::Speak) {
                    return Ok(denied);
                }
                let emotion = args
                    .get("emotion")
                    .and_then(Value::as_str)
                    .filter(|emotion| EMOTIONS.contains(emotion))
                    .map(ToString::to_string);
                self.store
                    .record_room_event(
                        &seat.seat_id,
                        &seat.display_name,
                        &seat.project_id,
                        NewRoomEvent::Speak {
                            text: text.clone(),
                            emotion: emotion.clone(),
                        },
                    )
                    .await?;
                let _ = self.events_tx.send(DaemonEvent::SeatSpeechBubble {
                    daemon_epoch: self.store.daemon_epoch(),
                    seat_id: seat.seat_id.clone(),
                    text: text.clone(),
                    emotion,
                });
                record_and_broadcast_activity(
                    &self.store,
                    &self.events_tx,
                    ActivityKind::RoomSpoke,
                    Some(&seat.project_id),
                    Some(&seat.seat_id),
                    "Room speech",
                    Some(text),
                )
                .await;
                Ok(McpToolOutcome::ok(json!({ "spoken": true })))
            }
            "world_emote" => {
                let Some(emote) = args
                    .get("emote")
                    .and_then(Value::as_str)
                    .filter(|emote| EMOTES.contains(emote))
                    .map(ToString::to_string)
                else {
                    return Ok(McpToolOutcome::denied("unknown_emote", &EMOTES.join(", ")));
                };
                if let Some(denied) = self.over_room_limit(seat_id, RoomAction::Emote) {
                    return Ok(denied);
                }
                self.store
                    .record_room_event(
                        &seat.seat_id,
                        &seat.display_name,
                        &seat.project_id,
                        NewRoomEvent::Emote(emote.clone()),
                    )
                    .await?;
                let _ = self.events_tx.send(DaemonEvent::SeatEmote {
                    daemon_epoch: self.store.daemon_epoch(),
                    seat_id: seat.seat_id.clone(),
                    emote: emote.clone(),
                });
                Ok(McpToolOutcome::ok(json!({ "emote": emote })))
            }
            "world_move_to" => {
                let Some(target) = args.get("target").and_then(Value::as_str) else {
                    return Ok(McpToolOutcome::denied(
                        "invalid_arguments",
                        "target must be a string",
                    ));
                };
                if seat.autonomy_mode != AutonomyMode::Living {
                    return Ok(McpToolOutcome::denied(
                        "work_focused_mode",
                        "only works in Living mode, which the user can turn on for you",
                    ));
                }
                let target = match walk_target(
                    &seat,
                    &self.store.list_seats().await?,
                    &self.store.list_objects().await?,
                    target,
                ) {
                    Ok(target) => target,
                    Err(WalkRefusal::Unknown(valid)) => {
                        return Ok(McpToolOutcome::denied("unknown_target", &valid))
                    }
                    Err(WalkRefusal::OtherProject) => {
                        return Ok(McpToolOutcome::denied(
                            "other_project_area",
                            "walk_to_your_project_or_shared_furniture_from_world_look",
                        ))
                    }
                };
                if let Some(denied) = self.over_room_limit(seat_id, RoomAction::Move) {
                    return Ok(denied);
                }
                self.store
                    .record_room_event(
                        &seat.seat_id,
                        &seat.display_name,
                        &seat.project_id,
                        NewRoomEvent::Move(target.clone()),
                    )
                    .await?;
                let _ = self.events_tx.send(DaemonEvent::SeatMoveRequested {
                    daemon_epoch: self.store.daemon_epoch(),
                    seat_id: seat.seat_id.clone(),
                    target: target.clone(),
                });
                Ok(McpToolOutcome::ok(json!({ "movingTo": target })))
            }
            "world_recent_events" => {
                let campus = args.get("scope").and_then(Value::as_str) == Some("campus");
                let scoped = self
                    .store
                    .load_guild_settings()
                    .await?
                    .scope_agents_to_projects;
                let after_seq = args.get("after_seq").and_then(json_integral_u64);
                let before_seq = args.get("before_seq").and_then(json_integral_u64);
                let kind = match args.get("kind").and_then(Value::as_str) {
                    None | Some("all") => None,
                    Some("speak") => Some(RoomEventKind::Speak),
                    Some("emote") => Some(RoomEventKind::Emote),
                    Some("move") => Some(RoomEventKind::Move),
                    Some(_) => {
                        return Ok(McpToolOutcome::denied(
                            "invalid_arguments",
                            "kind must be all, speak, emote, or move",
                        ))
                    }
                };
                let filter_seat_id = args
                    .get("seat_id")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string);
                let limit =
                    args.get("limit")
                        .and_then(json_integral_u64)
                        .map_or(ROOM_LOG_PAGE, |limit| {
                            usize::try_from(limit)
                                .unwrap_or(ROOM_LOG_PAGE)
                                .clamp(1, ROOM_LOG_MAX_PAGE)
                        });
                let page = self
                    .store
                    .list_room_events(&RoomEventsQuery {
                        project_id: (!campus).then(|| seat.project_id.clone()),
                        seat_id: filter_seat_id,
                        kind,
                        after_seq,
                        before_seq,
                        limit,
                    })
                    .await?;
                let names: HashMap<String, String> = if campus && !scoped {
                    self.store
                        .list_projects()
                        .await?
                        .into_iter()
                        .map(|p| (p.id, p.name))
                        .collect()
                } else {
                    HashMap::new()
                };
                let seat_names: HashMap<String, String> = self
                    .store
                    .list_seats()
                    .await?
                    .into_iter()
                    .map(|s| (s.seat_id, s.display_name))
                    .collect();
                let events: Vec<Value> = page
                    .events
                    .into_iter()
                    .map(|event| {
                        let same = event.project_id == seat.project_id;
                        let mut entry = serde_json::to_value(&event).unwrap_or(Value::Null);
                        if let Value::Object(map) = &mut entry {
                            map.insert("sameProject".into(), Value::Bool(same));
                            map.insert("self".into(), Value::Bool(event.seat_id == seat.seat_id));
                            if same {
                                map.remove("projectId");
                                if let Some(live_name) = seat_names.get(&event.seat_id) {
                                    map.insert("displayName".into(), live_name.clone().into());
                                }
                            } else if scoped {
                                // Another pod while agents are scoped to projects: that something
                                // happened, never who, what was said or where they went.
                                map.remove("projectId");
                                map.remove("text");
                                map.remove("target");
                                map.insert("displayName".into(), OTHER_POD_PEER.into());
                            } else {
                                if let Some(live_name) = seat_names.get(&event.seat_id) {
                                    map.insert("displayName".into(), live_name.clone().into());
                                }
                                if let Some(name) = names.get(&event.project_id) {
                                    map.insert("projectName".into(), name.clone().into());
                                }
                            }
                        }
                        entry
                    })
                    .collect();
                let mut payload = json!({
                    "scope": if campus { "campus" } else { "project" },
                    "projectScoped": scoped,
                    "latestSeq": page.latest_seq,
                    "hasMore": page.has_more,
                    "events": events
                });
                if let (Some(oldest), Some(map)) = (page.oldest_seq, payload.as_object_mut()) {
                    map.insert("oldestSeq".into(), json!(oldest));
                }
                Ok(McpToolOutcome::ok(payload))
            }
            "world_ask_user" => {
                if seat.harness.asks_questions() == acr_core::domain::AsksQuestions::Native {
                    return Ok(McpToolOutcome::denied(
                        "native_questions_available",
                        "use the native question tool",
                    ));
                }
                let Some(question) = parse_world_question(args) else {
                    return Ok(McpToolOutcome::denied(
                        "invalid_arguments",
                        "use short text and options without secrets",
                    ));
                };
                if let Some(denied) = self.over_room_limit(seat_id, RoomAction::AskUser) {
                    return Ok(denied);
                }
                let approval_id = self
                    .store
                    .record_world_question(seat_id, connection_id, vec![question])
                    .await?;
                let _ = self.events_tx.send(DaemonEvent::ApprovalRequested {
                    approval_id,
                    seat_id: seat_id.clone(),
                    title: "Agent asks a question".into(),
                });
                Ok(McpToolOutcome::plain(
                    "Asked. The answer arrives as a message.",
                ))
            }
            "world_message_agent" => {
                let target_id = args
                    .get("to_seat_id")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let text = args
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let (preview, truncated) = acr_core::sqlite::inbox::prepare_peer_message(text);
                if preview.is_empty() || target_id == seat.seat_id {
                    return Ok(McpToolOutcome::denied(
                        "invalid_arguments",
                        "send a message to another seat",
                    ));
                }
                let mode = match args.get("mode").and_then(Value::as_str) {
                    Some("ask") => InboxKind::Ask,
                    Some("handoff") => InboxKind::Handoff,
                    Some("answer") => InboxKind::Answer,
                    Some("notify") | None => InboxKind::Notify,
                    _ => {
                        return Ok(McpToolOutcome::denied(
                            "invalid_arguments",
                            "use notify, ask, handoff or answer",
                        ))
                    }
                };
                let target = match self.store.get_seat(target_id).await {
                    Ok(target) => target,
                    Err(_) => {
                        return Ok(McpToolOutcome::denied(
                            "target_not_found",
                            "check_world_list_agents",
                        ))
                    }
                };
                let cross_project = target.project_id != seat.project_id;
                if cross_project
                    && self
                        .store
                        .load_guild_settings()
                        .await?
                        .scope_agents_to_projects
                {
                    return Ok(McpToolOutcome::denied(
                        "cross_project_denied",
                        "messages_can_only_be_sent_within_same_project",
                    ));
                }
                let written = if cross_project {
                    // The Guild lets agents reach other projects: the message lands on the target
                    // project's Whiteboard and wakes the target under that project's own gates.
                    self.store
                        .post_cross_project_message(
                            &seat.seat_id,
                            connection_id,
                            &project.id,
                            &seat.display_name,
                            text,
                            &target.seat_id,
                            mode,
                        )
                        .await
                } else {
                    self.store
                        .post_inbox_board_message(
                            &principal,
                            &project.id,
                            &seat.display_name,
                            text,
                            std::slice::from_ref(&target.seat_id),
                            mode,
                        )
                        .await
                };
                let (post, items) = match written {
                    Ok(Some((post, items))) => (post, items),
                    Ok(None) => {
                        return Ok(McpToolOutcome::denied("inbox_full", "try_again_later"));
                    }
                    Err(acr_core::error::CoreError::Rejected {
                        code: acr_core::error::RejectionCode::Forbidden,
                        ..
                    }) => {
                        return Ok(McpToolOutcome::denied(
                            "active_turn_required",
                            "send the peer message during a turn",
                        ));
                    }
                    Err(acr_core::error::CoreError::Rejected {
                        code: acr_core::error::RejectionCode::CrossProjectDenied,
                        ..
                    }) => {
                        return Ok(McpToolOutcome::denied(
                            "cross_project_denied",
                            "messages_can_only_be_sent_within_same_project",
                        ));
                    }
                    Err(acr_core::error::CoreError::NotFound(_)) if cross_project => {
                        return Ok(McpToolOutcome::denied(
                            "target_not_found",
                            "check_world_list_agents",
                        ))
                    }
                    Err(error) => return Err(error),
                };
                let item = items.first();
                // Read before the dispatch loop runs: a wake for this message makes the seat busy.
                let wait = match item {
                    Some(item) => self.message_wait_fields(&target, item).await,
                    None => Map::new(),
                };
                self.notify_inbox();
                let _ = self.events_tx.send(DaemonEvent::WhiteboardUpdated {
                    project_id: post.project_id.clone(),
                });
                if !cross_project {
                    let _ = self.events_tx.send(DaemonEvent::SeatMoveRequested {
                        daemon_epoch: self.store.daemon_epoch(),
                        seat_id: seat.seat_id.clone(),
                        target: format!("seat:{}", target.seat_id),
                    });
                }
                let mut receipt = json!({
                    "queued": true,
                    "next": "The agent gets it automatically. A reply arrives as a new message to you: do not wait, poll or resend.",
                    "deliveryPostId": post.post_id,
                    "inboxId": item.map(|item| item.id.as_str()),
                    "toSeatId": target.seat_id,
                    "crossProject": cross_project,
                    "mode": mode,
                    "truncated": truncated,
                    "limit": acr_core::sqlite::inbox::PEER_MESSAGE_LIMIT
                });
                for (key, value) in wait {
                    receipt[key] = value;
                }
                Ok(McpToolOutcome::ok(receipt))
            }
            "board_list_artifacts" => {
                let limit = args
                    .get("limit")
                    .and_then(json_integral_i64)
                    .unwrap_or(20)
                    .clamp(1, 50) as usize;
                let artifacts = self.store.list_whiteboard_artifacts(&project.id).await?;
                let items: Vec<Value> = artifacts
                    .into_iter()
                    .take(limit)
                    .map(|art| {
                        json!({
                            "artifactId": art.artifact_id,
                            "title": art.title,
                            "relPath": art.source_rel_path,
                            "mimeType": art.mime_type,
                            "byteSize": art.byte_size,
                            "sha256": art.sha256,
                            "pinnedBySeatId": art.pinned_by_seat_id,
                            "createdAt": art.created_at,
                        })
                    })
                    .collect();
                Ok(McpToolOutcome::ok(json!({
                    "projectId": project.id,
                    "count": items.len(),
                    "artifacts": items,
                })))
            }
            "board_read_artifact" => {
                let Some(artifact_id) = args
                    .get("artifact_id")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                else {
                    return Ok(McpToolOutcome::denied(
                        "invalid_artifact_id",
                        "pass_non_empty_artifact_id",
                    ));
                };
                if acr_core::ids::validate_single_component_id("artifact_id", artifact_id).is_err()
                {
                    return Ok(McpToolOutcome::denied(
                        "invalid_artifact_id",
                        "pass_valid_artifact_id_from_board_list_artifacts",
                    ));
                }
                let Some(artifact) = self.store.get_whiteboard_artifact(artifact_id).await? else {
                    return Ok(McpToolOutcome::denied(
                        "artifact_not_found",
                        "call_board_list_artifacts",
                    ));
                };
                if artifact.project_id != project.id {
                    return Ok(McpToolOutcome::denied(
                        "cross_project_denied",
                        "artifact_belongs_to_another_project",
                    ));
                }
                let start_line_arg = args.get("start_line").and_then(json_integral_i64);
                let end_line_arg = args.get("end_line").and_then(json_integral_i64);
                if let (Some(s), Some(e)) = (start_line_arg, end_line_arg) {
                    if e < s {
                        return Ok(McpToolOutcome::denied(
                            "invalid_line_range",
                            "end_line_must_be_ge_start_line",
                        ));
                    }
                }
                let max_bytes = args
                    .get("max_bytes")
                    .and_then(json_integral_i64)
                    .unwrap_or(65_536)
                    .clamp(1, 131_072) as usize;
                let blob_path = content_addressed_blob_path(&self.blobs_dir, &artifact.sha256)?;
                let expected_size = u64::try_from(artifact.byte_size).unwrap_or(u64::MAX);
                let sha = artifact.sha256.clone();
                let bytes = match tokio::task::spawn_blocking(move || {
                    acr_core::artifact_fs::read_verified_blob(
                        &blob_path,
                        &sha,
                        expected_size,
                        MAX_PINNED_ARTIFACT_BYTES,
                    )
                })
                .await
                {
                    Ok(Ok(b)) => b,
                    _ => {
                        return Ok(McpToolOutcome::denied(
                            "artifact_blob_unavailable",
                            "re_pin_artifact_from_workspace",
                        ));
                    }
                };
                let mime = acr_core::artifact_fs::resolve_artifact_mime_type(
                    Some(&artifact.mime_type),
                    &artifact.source_rel_path,
                    &bytes,
                );
                if is_text_artifact_mime(&mime) {
                    if let Ok(text) = std::str::from_utf8(&bytes) {
                        let lines: Vec<&str> = text.lines().collect();
                        let total_lines = lines.len();
                        let start_line = start_line_arg.unwrap_or(1).max(1) as usize;
                        let end_line = end_line_arg
                            .map(|v| v.max(1) as usize)
                            .unwrap_or(total_lines)
                            .min(total_lines);
                        let mut content = String::new();
                        let mut truncated = false;
                        let mut last_included = start_line.saturating_sub(1);
                        if start_line <= total_lines && start_line <= end_line {
                            for line_no in start_line..=end_line {
                                let formatted = format!("{line_no}: {}\n", lines[line_no - 1]);
                                if content.len() + formatted.len() > max_bytes {
                                    let remain = max_bytes.saturating_sub(content.len());
                                    if remain > 0 {
                                        let cut = floor_char_boundary(&formatted, remain);
                                        content.push_str(&formatted[..cut]);
                                        if cut > 0 {
                                            last_included = line_no;
                                        }
                                    }
                                    truncated = true;
                                    break;
                                }
                                content.push_str(&formatted);
                                last_included = line_no;
                            }
                        }
                        return Ok(McpToolOutcome::ok(json!({
                            "artifactId": artifact.artifact_id,
                            "title": artifact.title,
                            "relPath": artifact.source_rel_path,
                            "mimeType": mime,
                            "byteSize": artifact.byte_size,
                            "totalLines": total_lines,
                            "startLine": if total_lines == 0 { 0 } else { start_line.min(total_lines) },
                            "endLine": last_included,
                            "truncated": truncated,
                            "binary": false,
                            "content": content,
                        })));
                    }
                }
                Ok(McpToolOutcome::ok(json!({
                    "artifactId": artifact.artifact_id,
                    "title": artifact.title,
                    "relPath": artifact.source_rel_path,
                    "mimeType": mime,
                    "byteSize": artifact.byte_size,
                    "sha256": artifact.sha256,
                    "binary": true,
                })))
            }
            "board_pin_artifact" => {
                let raw_title = args
                    .get("title")
                    .and_then(Value::as_str)
                    .unwrap_or("Artifact");
                let clean_title = strip_bidi_overrides(raw_title).trim().to_owned();
                let title = if clean_title.is_empty() {
                    "Artifact".to_string()
                } else {
                    clean_title
                };
                let provided_mime = args.get("mime_type").and_then(Value::as_str);

                let rel_path_val = args.get("rel_path");
                let content_val = args.get("content");
                let content_base64_val = args.get("content_base64");
                let filename_val = args.get("filename");
                if [rel_path_val, content_val, content_base64_val, filename_val]
                    .into_iter()
                    .flatten()
                    .any(|v| !v.is_string())
                {
                    return Ok(McpToolOutcome::denied(
                        "invalid_artifact_input",
                        "rel_path_content_content_base64_and_filename_must_be_strings_when_provided",
                    ));
                }
                let has_rel_path = rel_path_val.is_some();
                let has_content = content_val.is_some();
                let has_base64 = content_base64_val.is_some();
                let has_generated = has_content || has_base64 || filename_val.is_some();

                if has_rel_path == has_generated || (has_content && has_base64) {
                    return Ok(McpToolOutcome::denied(
                        "invalid_artifact_input",
                        "provide_either_rel_path_or_filename_with_content_or_content_base64",
                    ));
                }

                let art = if has_rel_path {
                    let Some(rel_path) = rel_path_val
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    else {
                        return Ok(McpToolOutcome::denied(
                            "invalid_artifact_input",
                            "rel_path_must_be_a_non_empty_string",
                        ));
                    };
                    // Prefer the seat's bound out-of-repo worktree; refuse inactive/quarantined bindings
                    // rather than silently falling back to project.repo_path (P0-09).
                    let workspace_root =
                        match self.store.lookup_seat_workspace(&seat.seat_id).await? {
                            acr_core::sqlite::SeatWorkspaceLookup::ActiveWorktree(wt) => wt,
                            acr_core::sqlite::SeatWorkspaceLookup::InactiveWorktree { .. } => {
                                return Ok(McpToolOutcome::denied(
                                    "worktree_inactive",
                                    "your worktree cannot be read; pass content and filename instead of rel_path",
                                ));
                            }
                            acr_core::sqlite::SeatWorkspaceLookup::NoBinding => {
                                match project.repo_path.as_deref() {
                                    Some(root) => root.to_string(),
                                    None => {
                                        return Ok(McpToolOutcome::denied(
                                            "no_repo_attached",
                                            "this project has no folder; pass content and filename instead of rel_path",
                                        ));
                                    }
                                }
                            }
                        };
                    let root_owned = workspace_root;
                    let rel_owned = rel_path.to_owned();
                    let blob = match tokio::task::spawn_blocking(move || {
                        read_contained_workspace_artifact(
                            Path::new(&root_owned),
                            &rel_owned,
                            MAX_PINNED_ARTIFACT_BYTES,
                        )
                    })
                    .await
                    {
                        Ok(Ok(b)) => b,
                        _ => {
                            return Ok(McpToolOutcome::denied(
                                "artifact_containment_rejected",
                                "rel_path must be a regular file inside your workspace, 10 MiB at most; otherwise pass content and filename",
                            ));
                        }
                    };
                    let mime_type = resolve_artifact_mime_type(
                        provided_mime,
                        &blob.normalized_rel_path,
                        &blob.bytes,
                    );
                    let blobs_dir = self.blobs_dir.clone();
                    let sha_for_task = blob.sha256_hex.clone();
                    let bytes_for_task = blob.bytes;
                    let blob_path = tokio::task::spawn_blocking(move || {
                        publish_content_addressed_blob(
                            &blobs_dir,
                            &bytes_for_task,
                            &sha_for_task,
                            MAX_PINNED_ARTIFACT_BYTES,
                        )
                    })
                    .await
                    .map_err(|e| acr_core::error::CoreError::Storage(e.to_string()))??;

                    self.store
                        .pin_whiteboard_artifact(
                            &project.id,
                            &title,
                            &blob.sha256_hex,
                            blob.byte_size,
                            &mime_type,
                            ArtifactProvenance::Repository {
                                branch: "HEAD".to_string(),
                                commit_sha: "workspace".to_string(),
                                rel_path: blob.normalized_rel_path,
                            },
                            &blob_path.to_string_lossy(),
                            Some(&seat.seat_id),
                        )
                        .await?
                } else {
                    let Some(raw_filename) = filename_val
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    else {
                        return Ok(McpToolOutcome::denied(
                            "invalid_artifact_input",
                            "generated_artifact_requires_filename_with_content_or_content_base64",
                        ));
                    };
                    let clean_filename = match sanitize_generated_artifact_filename(raw_filename) {
                        Ok(clean) => clean,
                        Err(_) => {
                            return Ok(McpToolOutcome::denied(
                                "invalid_artifact_input",
                                "filename_must_be_safe_relative_path",
                            ));
                        }
                    };
                    let (bytes, max_bytes): (Vec<u8>, u64) = if let Some(b64_raw) =
                        content_base64_val.and_then(Value::as_str)
                    {
                        const MAX_GENERATED_BINARY_ARTIFACT_BYTES: u64 = 5 * 1024 * 1024;
                        let compact: String =
                            b64_raw.chars().filter(|c| !c.is_ascii_whitespace()).collect();
                        if compact.is_empty() {
                            return Ok(McpToolOutcome::denied(
                                "invalid_artifact_input",
                                "content_base64_must_not_be_empty",
                            ));
                        }
                        let max_encoded_len =
                            ((MAX_GENERATED_BINARY_ARTIFACT_BYTES as usize) * 4 / 3) + 16;
                        if compact.len() > max_encoded_len {
                            return Ok(McpToolOutcome::denied(
                                "artifact_too_large",
                                "generated_binary_artifact_exceeds_5mib_limit",
                            ));
                        }
                        let decoded = match base64::engine::general_purpose::STANDARD
                            .decode(compact.as_bytes())
                        {
                            Ok(bytes) => bytes,
                            Err(_) => {
                                return Ok(McpToolOutcome::denied(
                                    "invalid_artifact_input",
                                    "content_base64_must_be_valid_base64",
                                ));
                            }
                        };
                        if u64::try_from(decoded.len()).unwrap_or(u64::MAX)
                            > MAX_GENERATED_BINARY_ARTIFACT_BYTES
                        {
                            return Ok(McpToolOutcome::denied(
                                "artifact_too_large",
                                "generated_binary_artifact_exceeds_5mib_limit",
                            ));
                        }
                        (decoded, MAX_GENERATED_BINARY_ARTIFACT_BYTES)
                    } else if let Some(content) = content_val.and_then(Value::as_str) {
                        let content_len = u64::try_from(content.len()).unwrap_or(u64::MAX);
                        if content_len > MAX_GENERATED_ARTIFACT_BYTES {
                            return Ok(McpToolOutcome::denied(
                                "artifact_too_large",
                                "generated_artifact_exceeds_2mib_limit",
                            ));
                        }
                        (content.as_bytes().to_vec(), MAX_GENERATED_ARTIFACT_BYTES)
                    } else {
                        return Ok(McpToolOutcome::denied(
                            "invalid_artifact_input",
                            "generated_artifact_requires_filename_with_content_or_content_base64",
                        ));
                    };
                    let sha256_hex = hex::encode(Sha256::digest(&bytes));
                    let byte_size = i64::try_from(bytes.len()).map_err(|_| {
                        acr_core::error::CoreError::rejected(
                            acr_core::error::RejectionCode::InvalidInput,
                            "artifact byte size overflow",
                        )
                    })?;
                    let mime_type =
                        resolve_artifact_mime_type(provided_mime, &clean_filename, &bytes);
                    let blobs_dir = self.blobs_dir.clone();
                    let sha_for_task = sha256_hex.clone();
                    let blob_path = tokio::task::spawn_blocking(move || {
                        publish_content_addressed_blob(
                            &blobs_dir,
                            &bytes,
                            &sha_for_task,
                            max_bytes,
                        )
                    })
                    .await
                    .map_err(|e| acr_core::error::CoreError::Storage(e.to_string()))??;

                    self.store
                        .pin_whiteboard_artifact(
                            &project.id,
                            &title,
                            &sha256_hex,
                            byte_size,
                            &mime_type,
                            ArtifactProvenance::Generated {
                                producer: seat.display_name.clone(),
                                rel_path: clean_filename,
                            },
                            &blob_path.to_string_lossy(),
                            Some(&seat.seat_id),
                        )
                        .await?
                };

                let _ = self.events_tx.send(DaemonEvent::WhiteboardUpdated {
                    project_id: project.id.clone(),
                });
                let lower_mime = art.mime_type.to_ascii_lowercase();
                let lower_path = art.source_rel_path.to_ascii_lowercase();
                let is_visual = lower_mime.starts_with("image/")
                    || lower_mime.contains("svg")
                    || lower_mime.contains("html")
                    || lower_path.ends_with(".mmd")
                    || lower_path.ends_with(".mermaid")
                    || lower_path.ends_with(".svg")
                    || lower_path.ends_with(".png")
                    || lower_path.ends_with(".jpg")
                    || lower_path.ends_with(".jpeg")
                    || lower_path.ends_with(".webp")
                    || lower_path.ends_with(".html")
                    || lower_path.ends_with(".htm");
                let move_target = if is_visual {
                    Some("drawing_corner".to_owned())
                } else if self
                    .store
                    .project_has_physical_whiteboard(&project.id)
                    .await
                    .unwrap_or(false)
                {
                    Some("whiteboard".to_owned())
                } else {
                    None
                };
                if let Some(target) = move_target {
                    let _ = self.events_tx.send(DaemonEvent::SeatMoveRequested {
                        daemon_epoch: self.store.daemon_epoch(),
                        seat_id: seat.seat_id.clone(),
                        target,
                    });
                }
                record_and_broadcast_activity(
                    &self.store,
                    &self.events_tx,
                    ActivityKind::WhiteboardUpdated,
                    Some(&project.id),
                    Some(&seat.seat_id),
                    "Whiteboard artifact pinned",
                    None,
                )
                .await;
                let artifact_link = format!(
                    "![{}](acr://artifact/{})",
                    escape_markdown_link_label(&art.title),
                    art.artifact_id
                );
                let mut payload = serde_json::to_value(art)?;
                if let Value::Object(ref mut map) = payload {
                    map.insert("artifactLink".to_string(), Value::String(artifact_link));
                }
                Ok(McpToolOutcome::ok(payload))
            }
            "board_read" | "board_list_tasks" | "board_post" | "board_create_task"
            | "board_claim_task" | "board_update_task" => {
                let is_write = !matches!(tool_name, "board_read" | "board_list_tasks");
                if is_write {
                    // Collaboration Mode enforcement (§3.2, P1-8):
                    if project.collaboration_mode == CollaborationMode::NativeTeam {
                        return Ok(McpToolOutcome::denied(
                            "native_team_mode_board_writes_disabled",
                            "the board is read-only in Native Team mode; use world_message_agent to tell other agents",
                        ));
                    }
                    if project.collaboration_mode == CollaborationMode::HybridIsolated
                        && seat.seat_role != SeatRole::Lead
                    {
                        return Ok(McpToolOutcome::denied(
                            "hybrid_isolated_lead_only",
                            "only a lead can write to the board in Hybrid Isolated mode; use world_message_agent instead",
                        ));
                    }
                }

                // Physical whiteboard is optional: walk to it only if placed in this pod.
                if self
                    .store
                    .project_has_physical_whiteboard(&project.id)
                    .await?
                {
                    let _ = self.events_tx.send(DaemonEvent::SeatMoveRequested {
                        daemon_epoch: self.store.daemon_epoch(),
                        seat_id: seat.seat_id.clone(),
                        target: "whiteboard".to_owned(),
                    });
                }

                match tool_name {
                    "board_read" => {
                        let cursor = args.get("cursor").and_then(json_integral_i64);
                        let limit = args
                            .get("limit")
                            .and_then(json_integral_i64)
                            .unwrap_or(30)
                            .clamp(1, 50) as u32;
                        let page = self
                            .store
                            .read_guild_board_deltas(&project.id, &seat.seat_id, cursor, limit)
                            .await?;
                        self.notify_inbox();
                        Ok(McpToolOutcome::ok(serde_json::to_value(page)?))
                    }
                    "board_list_tasks" => {
                        let status_filter = match args.get("status").and_then(Value::as_str) {
                            None => None,
                            Some("todo") => Some(WhiteboardTaskStatus::Todo),
                            Some("in_progress") => Some(WhiteboardTaskStatus::InProgress),
                            Some("review") => Some(WhiteboardTaskStatus::Review),
                            Some("blocked") => Some(WhiteboardTaskStatus::Blocked),
                            Some("done") => Some(WhiteboardTaskStatus::Done),
                            Some("archived") => Some(WhiteboardTaskStatus::Archived),
                            Some(_) => {
                                return Ok(McpToolOutcome::denied(
                                    "invalid_arguments",
                                    "status must be todo, in_progress, review, blocked, done, or archived",
                                ));
                            }
                        };
                        let include_archived = args
                            .get("include_archived")
                            .and_then(Value::as_bool)
                            .unwrap_or(false)
                            || status_filter == Some(WhiteboardTaskStatus::Archived);
                        let seat_names: HashMap<String, String> = self
                            .store
                            .list_seats()
                            .await?
                            .into_iter()
                            .filter(|s| s.project_id == project.id)
                            .map(|s| (s.seat_id, s.display_name))
                            .collect();
                        let filtered_tasks: Vec<acr_core::whiteboard::WhiteboardTask> = self
                            .store
                            .list_whiteboard_tasks(&project.id)
                            .await?
                            .into_iter()
                            .filter(|t| {
                                if let Some(want) = status_filter {
                                    t.status == want
                                } else {
                                    include_archived || t.status != WhiteboardTaskStatus::Archived
                                }
                            })
                            .collect();
                        let own_task_versions: Vec<(acr_core::ids::TaskId, i64)> = filtered_tasks
                            .iter()
                            .filter(|t| t.claimed_by_seat_id.as_deref() == Some(seat.seat_id.as_str()))
                            .map(|t| (t.task_id.clone(), t.version))
                            .collect();
                        let marked_ok = match self
                            .store
                            .mark_whiteboard_tasks_seen_by_assignee(
                                &project.id,
                                &seat.seat_id,
                                &own_task_versions,
                            )
                            .await
                        {
                            Ok(marked_seen) => {
                                if marked_seen > 0 {
                                    let _ = self.events_tx.send(DaemonEvent::WhiteboardUpdated {
                                        project_id: project.id.clone(),
                                    });
                                }
                                true
                            }
                            Err(err) => {
                                tracing::warn!(
                                    project_id = %project.id,
                                    seat_id = %seat.seat_id,
                                    error = %err,
                                    "failed marking whiteboard tasks seen by assignee during board_list_tasks"
                                );
                                false
                            }
                        };
                        let tasks: Vec<Value> = filtered_tasks
                            .into_iter()
                            .map(|mut t| {
                                if marked_ok
                                    && t.claimed_by_seat_id.as_deref() == Some(seat.seat_id.as_str())
                                {
                                    t.assignee_seen_version = t.version;
                                }
                                let claimed_name = t
                                    .claimed_by_seat_id
                                    .as_deref()
                                    .and_then(|id| seat_names.get(id))
                                    .cloned();
                                let mut v = serde_json::to_value(&t).unwrap_or(Value::Null);
                                if let Value::Object(map) = &mut v {
                                    map.insert(
                                        "claimedByDisplayName".into(),
                                        claimed_name.map(Value::String).unwrap_or(Value::Null),
                                    );
                                }
                                v
                            })
                            .collect();
                        Ok(McpToolOutcome::ok(json!({
                            "projectId": project.id,
                            "count": tasks.len(),
                            "tasks": tasks,
                        })))
                    }
                    "board_post" => {
                        let msg = args
                            .get("message")
                            .and_then(Value::as_str)
                            .map(strip_bidi_overrides)
                            .unwrap_or_default();
                        let mentions: Vec<String> = args
                            .get("mention_seat_ids")
                            .and_then(Value::as_array)
                            .map(|arr| {
                                arr.iter()
                                    .filter_map(Value::as_str)
                                    .map(ToString::to_string)
                                    .collect()
                            })
                            .unwrap_or_default();
                        let Some((post, _items)) = self
                            .store
                            .post_inbox_board_message(
                                &principal,
                                &project.id,
                                &seat.display_name,
                                &msg,
                                &mentions,
                                InboxKind::Mention,
                            )
                            .await?
                        else {
                            return Ok(McpToolOutcome::denied("inbox_full", "try_again_later"));
                        };
                        self.notify_inbox();
                        let _ = self.events_tx.send(DaemonEvent::WhiteboardUpdated {
                            project_id: project.id.clone(),
                        });
                        record_and_broadcast_activity(
                            &self.store,
                            &self.events_tx,
                            ActivityKind::WhiteboardUpdated,
                            Some(&project.id),
                            Some(&seat.seat_id),
                            "Whiteboard message posted",
                            None,
                        )
                        .await;
                        Ok(McpToolOutcome::ok(serde_json::to_value(post)?))
                    }
                    "board_create_task" => {
                        let title = args
                            .get("title")
                            .and_then(Value::as_str)
                            .unwrap_or_default();
                        let description_md = args
                            .get("description_md")
                            .and_then(Value::as_str)
                            .unwrap_or_default();
                        let assigned_seat_id = args
                            .get("assigned_seat_id")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(SeatId::from);
                        match self
                            .store
                            .create_whiteboard_task_with_assignee_authorized(
                                &principal,
                                &project.id,
                                title,
                                description_md,
                                assigned_seat_id.as_ref(),
                            )
                            .await
                        {
                            Ok(task) => {
                                let _ = self.events_tx.send(DaemonEvent::WhiteboardUpdated {
                                    project_id: project.id.clone(),
                                });
                                record_and_broadcast_activity(
                                    &self.store,
                                    &self.events_tx,
                                    ActivityKind::WhiteboardUpdated,
                                    Some(&project.id),
                                    Some(&seat.seat_id),
                                    "Whiteboard task created",
                                    None,
                                )
                                .await;
                                Ok(McpToolOutcome::ok(serde_json::to_value(task)?))
                            }
                            Err(acr_core::error::CoreError::NotFound(_)) => Ok(
                                McpToolOutcome::denied(
                                    "assignee_not_found",
                                    "call_world_list_agents_for_valid_seat_id",
                                ),
                            ),
                            Err(acr_core::error::CoreError::Rejected { code, message })
                                if code == acr_core::error::RejectionCode::CrossProjectDenied =>
                            {
                                Ok(McpToolOutcome::denied("cross_project_denied", &message))
                            }
                            Err(acr_core::error::CoreError::Rejected { message, .. }) => {
                                Ok(McpToolOutcome::denied("invalid_arguments", &message))
                            }
                            Err(error) => Err(error),
                        }
                    }
                    "board_claim_task" => {
                        let task_id = args
                            .get("task_id")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_string();
                        let expected_version = args
                            .get("expected_version")
                            .and_then(json_integral_i64)
                            .unwrap_or(0);
                        match self
                            .store
                            .transition_whiteboard_task(
                                &principal,
                                Some(&project.id),
                                &task_id,
                                expected_version,
                                WhiteboardTaskStatus::InProgress,
                                Some(&seat.seat_id),
                            )
                            .await
                        {
                            Ok(task) => {
                                let _ = self.events_tx.send(DaemonEvent::WhiteboardUpdated {
                                    project_id: project.id.clone(),
                                });
                                record_and_broadcast_activity(
                                    &self.store,
                                    &self.events_tx,
                                    ActivityKind::WhiteboardUpdated,
                                    Some(&project.id),
                                    Some(&seat.seat_id),
                                    "Whiteboard task updated",
                                    None,
                                )
                                .await;
                                Ok(McpToolOutcome::ok(serde_json::to_value(task)?))
                            }
                            Err(acr_core::error::CoreError::Rejected { code, .. })
                                if code == acr_core::error::RejectionCode::CrossProjectDenied =>
                            {
                                Ok(McpToolOutcome::denied(
                                    "cross_project_denied",
                                    "task_belongs_to_another_project",
                                ))
                            }
                            Err(acr_core::error::CoreError::Rejected { code, message })
                                if code == acr_core::error::RejectionCode::Forbidden =>
                            {
                                Ok(McpToolOutcome::denied(
                                    "task_claimed_by_another_seat",
                                    &message,
                                ))
                            }
                            Err(acr_core::error::CoreError::NotFound(msg))
                                if msg.starts_with("seat ") =>
                            {
                                Ok(McpToolOutcome::denied(
                                    "assignee_not_found",
                                    "call_world_list_agents_for_valid_seat_id",
                                ))
                            }
                            Err(acr_core::error::CoreError::NotFound(_)) => Ok(
                                McpToolOutcome::denied(
                                    "task_not_found",
                                    "call_board_list_tasks_for_valid_task_id",
                                ),
                            ),
                            Err(acr_core::error::CoreError::Rejected { code, .. })
                                if matches!(
                                    code,
                                    acr_core::error::RejectionCode::Conflict
                                        | acr_core::error::RejectionCode::RevisionConflict
                                ) =>
                            {
                                Ok(McpToolOutcome::denied(
                                    "version_conflict",
                                    "re_read_board_tasks_and_retry",
                                ))
                            }
                            Err(_) => Ok(McpToolOutcome::denied(
                                "storage_error",
                                "retry_later",
                            )),
                        }
                    }
                    "board_update_task" => {
                        let task_id = args
                            .get("task_id")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_string();
                        let expected_version = args
                            .get("expected_version")
                            .and_then(json_integral_i64)
                            .unwrap_or(0);
                        let status = match args.get("status") {
                            None => None,
                            Some(Value::String(raw)) => match raw.as_str() {
                                "todo" => Some(WhiteboardTaskStatus::Todo),
                                "in_progress" => Some(WhiteboardTaskStatus::InProgress),
                                "review" => Some(WhiteboardTaskStatus::Review),
                                "blocked" => Some(WhiteboardTaskStatus::Blocked),
                                "done" => Some(WhiteboardTaskStatus::Done),
                                _ => {
                                    return Ok(McpToolOutcome::denied(
                                        "invalid_arguments",
                                        "status must be todo, in_progress, review, blocked, or done",
                                    ));
                                }
                            },
                            Some(_) => {
                                return Ok(McpToolOutcome::denied(
                                    "invalid_arguments",
                                    "status must be a string",
                                ));
                            }
                        };
                        let title = match args.get("title") {
                            None => None,
                            Some(Value::String(raw)) => Some(raw.clone()),
                            Some(_) => {
                                return Ok(McpToolOutcome::denied(
                                    "invalid_arguments",
                                    "title must be a string",
                                ));
                            }
                        };
                        let description_md = match args.get("description_md") {
                            None => None,
                            Some(Value::String(raw)) => Some(raw.clone()),
                            Some(_) => {
                                return Ok(McpToolOutcome::denied(
                                    "invalid_arguments",
                                    "description_md must be a string",
                                ));
                            }
                        };
                        let claimed_by_seat_id = match args.get("assigned_seat_id") {
                            None => None,
                            Some(Value::String(raw)) => {
                                let trimmed = raw.trim();
                                if trimmed.is_empty() {
                                    Some(None)
                                } else {
                                    Some(Some(SeatId::from(trimmed)))
                                }
                            }
                            Some(_) => {
                                return Ok(McpToolOutcome::denied(
                                    "invalid_arguments",
                                    "assigned_seat_id must be a seat id string (or empty string \"\" to unassign)",
                                ));
                            }
                        };
                        if status.is_none()
                            && title.is_none()
                            && description_md.is_none()
                            && claimed_by_seat_id.is_none()
                        {
                            return Ok(McpToolOutcome::denied(
                                "invalid_arguments",
                                "provide at least one of status, title, description_md, or assigned_seat_id",
                            ));
                        }
                        let req = acr_core::whiteboard::UpdateWhiteboardTaskRequest {
                            task_id,
                            expected_version,
                            title,
                            description_md,
                            status,
                            claimed_by_seat_id,
                        };
                        match self
                            .store
                            .update_whiteboard_task_for_seat_mcp(&project.id, &seat.seat_id, &req)
                            .await
                        {
                            Ok(task) => {
                                let _ = self.events_tx.send(DaemonEvent::WhiteboardUpdated {
                                    project_id: project.id.clone(),
                                });
                                record_and_broadcast_activity(
                                    &self.store,
                                    &self.events_tx,
                                    ActivityKind::WhiteboardUpdated,
                                    Some(&project.id),
                                    Some(&seat.seat_id),
                                    "Whiteboard task updated",
                                    None,
                                )
                                .await;
                                Ok(McpToolOutcome::ok(serde_json::to_value(task)?))
                            }
                            Err(acr_core::error::CoreError::NotFound(msg))
                                if msg.starts_with("seat ") =>
                            {
                                Ok(McpToolOutcome::denied(
                                    "assignee_not_found",
                                    "call_world_list_agents_for_valid_seat_id",
                                ))
                            }
                            Err(acr_core::error::CoreError::NotFound(_)) => Ok(
                                McpToolOutcome::denied(
                                    "task_not_found",
                                    "call_board_list_tasks_for_valid_task_id",
                                ),
                            ),
                            Err(acr_core::error::CoreError::Rejected { code, .. })
                                if code == acr_core::error::RejectionCode::CrossProjectDenied =>
                            {
                                Ok(McpToolOutcome::denied(
                                    "cross_project_denied",
                                    "task_belongs_to_another_project",
                                ))
                            }
                            Err(acr_core::error::CoreError::Rejected { code, message })
                                if code == acr_core::error::RejectionCode::Forbidden =>
                            {
                                Ok(McpToolOutcome::denied(
                                    "task_claimed_by_another_seat",
                                    &message,
                                ))
                            }
                            Err(acr_core::error::CoreError::Rejected { code, message })
                                if code == acr_core::error::RejectionCode::InvalidInput =>
                            {
                                Ok(McpToolOutcome::denied("invalid_arguments", &message))
                            }
                            Err(acr_core::error::CoreError::Rejected { code, .. })
                                if matches!(
                                    code,
                                    acr_core::error::RejectionCode::Conflict
                                        | acr_core::error::RejectionCode::RevisionConflict
                                ) =>
                            {
                                Ok(McpToolOutcome::denied(
                                    "version_conflict",
                                    "re_read_board_tasks_and_retry",
                                ))
                            }
                            Err(_) => Ok(McpToolOutcome::denied(
                                "storage_error",
                                "retry_later",
                            )),
                        }
                    }
                    _ => Ok(McpToolOutcome::denied("unknown_tool", "call_tools_list")),
                }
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
                daemon.store().mailbox_unread_count(&seat).await.unwrap(),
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
        assert_eq!(daemon.store().mailbox_unread_count(&gpt).await.unwrap(), 1);
        daemon.undo_treat(&treat_ids[2]).await.unwrap();
        assert!(matches!(
            events.try_recv(),
            Ok(DaemonEvent::WhiteboardUpdated { .. })
        ));
        assert_eq!(daemon.store().mailbox_unread_count(&gpt).await.unwrap(), 0);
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
