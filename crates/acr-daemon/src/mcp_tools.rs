//! Frozen-Schema `acr_world` MCP ToolHandler Core (§6.2–§6.5, G5, G6, G7, G8).
//!
//! Guarantees:
//! - Lowest-common-denominator flat JSON Schemas (primitives, string enums, zero `$ref`/`anyOf`/`oneOf`)
//! - Tool names (`mcp__acr_world__<name>`) strictly < 64 chars
//! - Deterministic `frozen_tool_schema_hash()` verified in tests so accidental edits never bust prompt caches
//! - Call-time policy enforcement returning structured model-readable JSON denials (never transport errors)

use std::collections::HashMap;
use std::path::Path;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use acr_core::activity::ActivityKind;
use acr_core::artifact_fs::{
    content_addressed_blob_path, read_contained_workspace_artifact, MAX_PINNED_ARTIFACT_BYTES,
};
use acr_core::causal::{CausalBranchContext, DebouncePolicy, WakeDecision};
use acr_core::domain::{AutonomyMode, CollaborationMode, SeatRole};
use acr_core::error::CoreResult;
use acr_core::ids::SeatId;
use acr_core::policy::Principal;
use acr_core::redaction::strip_bidi_overrides;
use acr_core::sqlite::SqliteStore;
use acr_core::whiteboard::{ArtifactProvenance, MessageMode, WhiteboardTaskStatus};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use tokio::sync::broadcast;

use crate::activity::record_and_broadcast_activity;
use crate::events::DaemonEvent;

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
            "Return this seat's identity, Project Pod, coordinates, and autonomy mode.",
            json!({ "type": "object", "properties": {} }),
        ),
        tool_def(
            "world_look",
            "Return a compact structured spatial summary of this seat's own Project Pod.",
            json!({
                "type": "object",
                "properties": {
                    "include_screenshot": { "type": "boolean" }
                }
            }),
        ),
        tool_def(
            "world_list_agents",
            "List agents in this Project Pod (or anonymized campus availability).",
            json!({
                "type": "object",
                "properties": {
                    "scope": { "type": "string", "enum": ["project", "campus"] }
                }
            }),
        ),
        tool_def(
            "world_speak",
            "Display a concise speech bubble above this character on the Guild Campus.",
            json!({
                "type": "object",
                "properties": {
                    "text": { "type": "string" },
                    "emotion": { "type": "string", "enum": ["neutral", "happy", "focused", "thinking", "celebrate"] }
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
                    "emote": { "type": "string", "enum": ["wave", "sparkle", "nod", "cheer", "coffee"] }
                },
                "required": ["emote"]
            }),
        ),
        tool_def(
            "world_move_to",
            "Walk to a station or landmark in Living mode.",
            json!({
                "type": "object",
                "properties": {
                    "target": { "type": "string" }
                },
                "required": ["target"]
            }),
        ),
        tool_def(
            "world_message_agent",
            "Send a message to another seat (same-project within causal budgets; cross-project requires a one-shot grant).",
            json!({
                "type": "object",
                "properties": {
                    "to_seat_id": { "type": "string" },
                    "message": { "type": "string" },
                    "mode": { "type": "string", "enum": ["notify", "ask", "handoff"] },
                    "root_id": { "type": "string" },
                    "grant_id": { "type": "string" }
                },
                "required": ["to_seat_id", "message", "mode"]
            }),
        ),
        tool_def(
            "world_get_my_stats",
            "Read this model family's Guild career stats (available in Living mode only).",
            json!({ "type": "object", "properties": {} }),
        ),
        tool_def(
            "world_get_leaderboard",
            "Read the Guild model career leaderboard (available in Living mode only).",
            json!({ "type": "object", "properties": {} }),
        ),
        tool_def(
            "board_read",
            "Read bounded [Guild]-channel deltas from this Pod's physical Whiteboard since your last cursor.",
            json!({
                "type": "object",
                "properties": {
                    "cursor": { "type": "integer" }
                }
            }),
        ),
        tool_def(
            "board_post",
            "Post an update on this Pod's physical Guild Whiteboard.",
            json!({
                "type": "object",
                "properties": {
                    "message": { "type": "string" },
                    "mention_seat_ids": { "type": "array", "items": { "type": "string" } },
                    "root_id": { "type": "string" }
                },
                "required": ["message"]
            }),
        ),
        tool_def(
            "board_claim_task",
            "Claim a Quest card on the Pod Whiteboard using optimistic locking.",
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
            "Update a Quest card status (agent completion transitions to REVIEW for Guild Master verification).",
            json!({
                "type": "object",
                "properties": {
                    "task_id": { "type": "string" },
                    "status": { "type": "string", "enum": ["todo", "in_progress", "review", "blocked", "done"] },
                    "expected_version": { "type": "integer" }
                },
                "required": ["task_id", "status", "expected_version"]
            }),
        ),
        tool_def(
            "board_pin_artifact",
            "Pin an immutable SHA-256 content snapshot of a workspace file to the Pod Whiteboard.",
            json!({
                "type": "object",
                "properties": {
                    "title": { "type": "string" },
                    "rel_path": { "type": "string" },
                    "mime_type": { "type": "string" }
                },
                "required": ["title", "rel_path"]
            }),
        ),
    ]
}

/// Deterministic SHA-256 hash of the frozen `acr_world` tool manifest (CI prompt-cache guard, §6.2).
pub fn frozen_tool_schema_hash() -> String {
    let manifest = frozen_world_tool_manifest();
    let bytes = serde_json::to_vec(&manifest).unwrap_or_default();
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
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
    speak_rate: Mutex<HashMap<SeatId, Instant>>,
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
            speak_rate: Mutex::new(HashMap::new()),
            look_screenshot_rate: Mutex::new(HashMap::new()),
        }
    }

    pub async fn handle_call(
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

        if seat.autonomy_mode == AutonomyMode::Silent {
            return Ok(McpToolOutcome::denied(
                "silent_mode",
                "world_tools_disabled_for_seat",
            ));
        }

        let project = self.store.get_project(&seat.project_id).await?;
        let principal = Principal::SeatMcp {
            seat_id: seat.seat_id.clone(),
            connection_id: connection_id.to_string(),
        };

        match tool_name {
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
                    "gz": coord.1
                })))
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
                let peers: Vec<Value> = self
                    .store
                    .list_seats()
                    .await?
                    .into_iter()
                    .filter(|s| s.project_id == seat.project_id && s.seat_id != seat.seat_id)
                    .map(|s| {
                        json!({
                            "seatId": s.seat_id,
                            "displayName": s.display_name,
                            "role": s.seat_role,
                            "paused": s.user_paused
                        })
                    })
                    .collect();
                let stations: Vec<Value> = self
                    .store
                    .list_objects()
                    .await?
                    .into_iter()
                    .filter(|o| o.project_id.as_deref() == Some(project.id.as_str()))
                    .map(|o| json!({ "id": o.id, "kind": o.kind, "gx": o.gx, "gz": o.gz }))
                    .collect();
                Ok(McpToolOutcome::ok(json!({
                    "projectId": project.id,
                    "projectName": project.name,
                    "peers": peers,
                    "stations": stations,
                    "screenshotStatus": screenshot_note
                })))
            }
            "world_list_agents" => {
                let scope = args
                    .get("scope")
                    .and_then(Value::as_str)
                    .unwrap_or("project");
                let seats = self.store.list_seats().await?;
                if scope == "campus" {
                    // Anonymized availability only for cross-project peers (§6.3).
                    let anon: Vec<Value> = seats
                        .into_iter()
                        .map(|s| {
                            if s.project_id == seat.project_id {
                                json!({ "seatId": s.seat_id, "displayName": s.display_name, "sameProject": true })
                            } else {
                                json!({ "seatId": s.seat_id, "displayName": "Guild Peer (Other Pod)", "sameProject": false })
                            }
                        })
                        .collect();
                    Ok(McpToolOutcome::ok(
                        json!({ "scope": "campus", "agents": anon }),
                    ))
                } else {
                    let peers: Vec<Value> = seats
                        .into_iter()
                        .filter(|s| s.project_id == seat.project_id)
                        .map(|s| {
                            json!({
                                "seatId": s.seat_id,
                                "displayName": s.display_name,
                                "role": s.seat_role,
                                "modelFamily": s.canonical_model_family
                            })
                        })
                        .collect();
                    Ok(McpToolOutcome::ok(
                        json!({ "scope": "project", "agents": peers }),
                    ))
                }
            }
            "world_speak" => {
                if !check_rate_limit(&self.speak_rate, seat_id, Duration::from_secs(10)) {
                    return Ok(McpToolOutcome::denied(
                        "rate_limited",
                        "wait_10s_between_bubbles",
                    ));
                }
                let text = args
                    .get("text")
                    .and_then(Value::as_str)
                    .map(strip_bidi_overrides)
                    .unwrap_or_default();
                let emotion = args
                    .get("emotion")
                    .and_then(Value::as_str)
                    .map(ToString::to_string);
                let _ = self.events_tx.send(DaemonEvent::SeatSpeechBubble {
                    seat_id: seat.seat_id.clone(),
                    text: text.chars().take(240).collect(),
                    emotion,
                });
                Ok(McpToolOutcome::ok(json!({ "spoken": true })))
            }
            "world_emote" => {
                if !check_rate_limit(&self.speak_rate, seat_id, Duration::from_secs(10)) {
                    return Ok(McpToolOutcome::denied("rate_limited", "wait_10s"));
                }
                let emote = args
                    .get("emote")
                    .and_then(Value::as_str)
                    .unwrap_or("nod")
                    .to_string();
                let _ = self.events_tx.send(DaemonEvent::SeatEmote {
                    seat_id: seat.seat_id.clone(),
                    emote: emote.clone(),
                });
                Ok(McpToolOutcome::ok(json!({ "emote": emote })))
            }
            "world_move_to" => {
                if seat.autonomy_mode != AutonomyMode::Living {
                    return Ok(McpToolOutcome::denied(
                        "work_focused_mode",
                        "ask_guild_master_to_enable_living_mode",
                    ));
                }
                let target = args
                    .get("target")
                    .and_then(Value::as_str)
                    .unwrap_or("desk")
                    .to_string();
                let _ = self.events_tx.send(DaemonEvent::SeatMoveRequested {
                    seat_id: seat.seat_id.clone(),
                    target: target.clone(),
                });
                Ok(McpToolOutcome::ok(json!({ "movingTo": target })))
            }
            "world_get_my_stats" | "world_get_leaderboard" => {
                // Anti-reward-gaming invariant (§6.3, §8.2): strictly denied in Work-Focused!
                if seat.autonomy_mode != AutonomyMode::Living {
                    return Ok(McpToolOutcome::denied(
                        "work_focused_mode",
                        "stats_hidden_during_coding_focus",
                    ));
                }
                let careers = self.store.list_model_careers().await?;
                if tool_name == "world_get_my_stats" {
                    let mine = careers
                        .into_iter()
                        .find(|c| c.canonical_model_family == seat.canonical_model_family);
                    Ok(McpToolOutcome::ok(json!({ "career": mine })))
                } else {
                    Ok(McpToolOutcome::ok(json!({ "leaderboard": careers })))
                }
            }
            "world_message_agent" => {
                let to_seat_id = args
                    .get("to_seat_id")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                let message = args
                    .get("message")
                    .and_then(Value::as_str)
                    .map(strip_bidi_overrides)
                    .unwrap_or_default();
                let mode_str = args.get("mode").and_then(Value::as_str).unwrap_or("notify");
                let mode: MessageMode = match mode_str {
                    "ask" => MessageMode::Ask,
                    "handoff" => MessageMode::Handoff,
                    _ => MessageMode::Notify,
                };

                let target_seat = match self.store.get_seat(&to_seat_id).await {
                    Ok(s) => s,
                    Err(_) => {
                        return Ok(McpToolOutcome::denied(
                            "target_not_found",
                            "check_world_list_agents",
                        ))
                    }
                };

                // Confused-deputy defense (§6.5): cross-project requires one-shot atomic grant!
                if target_seat.project_id != seat.project_id {
                    let Some(grant_id) = args.get("grant_id").and_then(Value::as_str) else {
                        return Ok(McpToolOutcome::denied(
                            "cross_project_denied",
                            "ask_guild_master_for_one_shot_cross_project_grant",
                        ));
                    };
                    let mut hasher = Sha256::new();
                    hasher.update(message.as_bytes());
                    let digest = hex::encode(hasher.finalize());
                    if self
                        .store
                        .consume_cross_project_grant(
                            &grant_id.to_string(),
                            &seat.seat_id,
                            &target_seat.seat_id,
                            "world_message_agent",
                            &digest,
                            project.policy_revision,
                        )
                        .await
                        .is_err()
                    {
                        return Ok(McpToolOutcome::denied(
                            "cross_project_grant_invalid",
                            "request_fresh_one_shot_grant",
                        ));
                    }
                }

                // Causal wake budget check for `ask` / `handoff` (§6.4, G6).
                let mut wake_status = "passive_notify".to_string();
                if matches!(mode, MessageMode::Ask | MessageMode::Handoff) {
                    if let Some(root_id) = args.get("root_id").and_then(Value::as_str) {
                        let branch = CausalBranchContext {
                            root_id: root_id.to_string(),
                            parent_delivery_id: None,
                            branch_ancestors: vec![seat.seat_id.clone()],
                        };
                        let (decision, _) = self
                            .store
                            .reserve_causal_wake(
                                &branch,
                                &target_seat.seat_id,
                                DebouncePolicy::default(),
                            )
                            .await?;
                        match decision {
                            WakeDecision::AllowWake => wake_status = "wake_reserved".to_string(),
                            WakeDecision::DegradeToPassive { reason, .. } => {
                                wake_status = format!("degraded_to_passive:{reason}");
                            }
                        }
                    } else {
                        // Agent without server-minted root_id cannot mint a new wake root (§6.4).
                        wake_status = "passive_only_no_root_id".to_string();
                    }
                }

                // Persist the inter-agent delivery durably before reporting `delivered: true` (P1-06).
                let delivery_post = self
                    .store
                    .post_guild_message(
                        &target_seat.project_id,
                        Some(&seat.seat_id),
                        &seat.display_name,
                        &format!("[dm -> {}] {}", target_seat.display_name, message),
                        std::slice::from_ref(&target_seat.seat_id),
                        args.get("root_id")
                            .and_then(Value::as_str)
                            .map(|s| s.to_string())
                            .as_ref(),
                    )
                    .await?;
                let _ = self.events_tx.send(DaemonEvent::WhiteboardUpdated {
                    project_id: target_seat.project_id.clone(),
                });

                record_and_broadcast_activity(
                    &self.store,
                    &self.events_tx,
                    ActivityKind::WhiteboardUpdated,
                    Some(&target_seat.project_id),
                    Some(&target_seat.seat_id),
                    "Agent message delivered",
                    None,
                )
                .await;
                Ok(McpToolOutcome::ok(json!({
                    "delivered": true,
                    "deliveryPostId": delivery_post.post_id,
                    "toSeatId": target_seat.seat_id,
                    "mode": mode,
                    "wakeStatus": wake_status
                })))
            }
            "board_read" | "board_post" | "board_claim_task" | "board_update_task"
            | "board_pin_artifact" => {
                // Call-time physical Whiteboard gate (§6.3, §7.1).
                if !self
                    .store
                    .project_has_physical_whiteboard(&project.id)
                    .await?
                {
                    return Ok(McpToolOutcome::denied(
                        "no_whiteboard_in_pod",
                        "ask_guild_master_to_place_whiteboard",
                    ));
                }

                let is_write = tool_name != "board_read";
                if is_write {
                    // Collaboration Mode enforcement (§3.2, P1-8):
                    if project.collaboration_mode == CollaborationMode::NativeTeam {
                        return Ok(McpToolOutcome::denied(
                            "native_team_mode_board_writes_disabled",
                            "use_native_team_board_in_native_team_mode",
                        ));
                    }
                    if project.collaboration_mode == CollaborationMode::HybridIsolated
                        && seat.seat_role != SeatRole::Lead
                    {
                        return Ok(McpToolOutcome::denied(
                            "hybrid_isolated_lead_only",
                            "report_to_your_seat_lead_for_guild_board_bridge",
                        ));
                    }
                }

                match tool_name {
                    "board_read" => {
                        let cursor = args.get("cursor").and_then(Value::as_i64);
                        let page = self
                            .store
                            .read_guild_board_deltas(&project.id, &seat.seat_id, cursor, 30)
                            .await?;
                        Ok(McpToolOutcome::ok(serde_json::to_value(page)?))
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
                        let root_id = args
                            .get("root_id")
                            .and_then(Value::as_str)
                            .map(ToString::to_string);
                        let post = self
                            .store
                            .post_guild_message(
                                &project.id,
                                Some(&seat.seat_id),
                                &seat.display_name,
                                &msg,
                                &mentions,
                                root_id.as_ref(),
                            )
                            .await?;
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
                    "board_claim_task" => {
                        let task_id = args
                            .get("task_id")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_string();
                        let expected_version = args
                            .get("expected_version")
                            .and_then(Value::as_i64)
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
                            Err(acr_core::error::CoreError::Rejected { code, .. })
                                if code == acr_core::error::RejectionCode::Forbidden =>
                            {
                                Ok(McpToolOutcome::denied(
                                    "task_claimed_by_another_seat",
                                    "coordinate_with_current_assignee",
                                ))
                            }
                            Err(_) => Ok(McpToolOutcome::denied(
                                "version_conflict",
                                "re_read_board_tasks_and_retry",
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
                            .and_then(Value::as_i64)
                            .unwrap_or(0);
                        let status_str = args
                            .get("status")
                            .and_then(Value::as_str)
                            .unwrap_or("review");
                        let requested_status: WhiteboardTaskStatus = match status_str {
                            "todo" => WhiteboardTaskStatus::Todo,
                            "in_progress" => WhiteboardTaskStatus::InProgress,
                            "blocked" => WhiteboardTaskStatus::Blocked,
                            "done" => WhiteboardTaskStatus::Done,
                            _ => WhiteboardTaskStatus::Review,
                        };
                        match self
                            .store
                            .transition_whiteboard_task(
                                &principal,
                                Some(&project.id),
                                &task_id,
                                expected_version,
                                requested_status,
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
                            Err(acr_core::error::CoreError::Rejected { code, .. })
                                if code == acr_core::error::RejectionCode::Forbidden =>
                            {
                                Ok(McpToolOutcome::denied(
                                    "task_claimed_by_another_seat",
                                    "coordinate_with_current_assignee",
                                ))
                            }
                            Err(_) => Ok(McpToolOutcome::denied(
                                "version_conflict",
                                "re_read_board_tasks_and_retry",
                            )),
                        }
                    }
                    "board_pin_artifact" => {
                        let title = args
                            .get("title")
                            .and_then(Value::as_str)
                            .unwrap_or("Artifact");
                        let rel_path = args
                            .get("rel_path")
                            .and_then(Value::as_str)
                            .unwrap_or_default();
                        let mime_type = args
                            .get("mime_type")
                            .and_then(Value::as_str)
                            .unwrap_or("text/plain");
                        // Prefer the seat's bound out-of-repo worktree; refuse inactive/quarantined bindings
                        // rather than silently falling back to project.repo_path (P0-09).
                        let workspace_root =
                            match self.store.lookup_seat_workspace(&seat.seat_id).await? {
                                acr_core::sqlite::SeatWorkspaceLookup::ActiveWorktree(wt) => wt,
                                acr_core::sqlite::SeatWorkspaceLookup::InactiveWorktree {
                                    ..
                                } => {
                                    return Ok(McpToolOutcome::denied(
                                        "worktree_inactive",
                                        "seat_worktree_binding_is_quarantined_or_inactive",
                                    ));
                                }
                                acr_core::sqlite::SeatWorkspaceLookup::NoBinding => {
                                    match project.repo_path.as_deref() {
                                        Some(root) => root.to_string(),
                                        None => {
                                            return Ok(McpToolOutcome::denied(
                                                "no_repo_attached",
                                                "attach_repository_to_project_pod",
                                            ));
                                        }
                                    }
                                }
                            };
                        let blob = match read_contained_workspace_artifact(
                            Path::new(&workspace_root),
                            rel_path,
                            MAX_PINNED_ARTIFACT_BYTES,
                        ) {
                            Ok(b) => b,
                            Err(_) => {
                                return Ok(McpToolOutcome::denied(
                                    "artifact_containment_rejected",
                                    "file_must_be_regular_in_seat_workspace_under_size_cap",
                                ));
                            }
                        };
                        let blob_path =
                            content_addressed_blob_path(&self.blobs_dir, &blob.sha256_hex)?;
                        acr_core::artifact_fs::ensure_owner_dir(&self.blobs_dir)?;
                        if let Some(parent) = blob_path.parent() {
                            let created_shard = !parent.exists();
                            acr_core::artifact_fs::ensure_owner_dir(parent)?;
                            if created_shard {
                                acr_core::artifact_fs::sync_parent_dir(parent)?;
                            }
                        }
                        let expected_size = u64::try_from(blob.byte_size).map_err(|_| {
                            acr_core::error::CoreError::rejected(
                                acr_core::error::RejectionCode::InvalidInput,
                                "negative artifact byte size",
                            )
                        })?;
                        // Durable atomic blob publication + bounded handle-verified SHA-256 +
                        // universal parent directory durability sync BEFORE SQLite commit (P0-09).
                        if blob_path.exists() {
                            acr_core::artifact_fs::sync_parent_dir(&blob_path)?;
                            acr_core::artifact_fs::verify_regular_file_sha256(
                                &blob_path,
                                &blob.sha256_hex,
                                expected_size,
                                MAX_PINNED_ARTIFACT_BYTES,
                            )?;
                        } else {
                            let tmp_path = blob_path
                                .with_extension(format!("tmp-{}", uuid::Uuid::new_v4().simple()));
                            {
                                use std::io::Write;
                                let mut tmp_file = std::fs::OpenOptions::new()
                                    .write(true)
                                    .create_new(true)
                                    .open(&tmp_path)
                                    .map_err(|e| {
                                        acr_core::error::CoreError::Storage(format!(
                                            "failed creating staging artifact blob: {e}"
                                        ))
                                    })?;
                                tmp_file.write_all(&blob.bytes).map_err(|e| {
                                    acr_core::error::CoreError::Storage(format!(
                                        "failed writing artifact blob: {e}"
                                    ))
                                })?;
                                tmp_file.sync_all().map_err(|e| {
                                    acr_core::error::CoreError::Storage(format!(
                                        "failed syncing artifact blob: {e}"
                                    ))
                                })?;
                            }
                            let published = match acr_core::artifact_fs::publish_file_durable(
                                &tmp_path, &blob_path,
                            ) {
                                Ok(did_publish) => did_publish,
                                Err(err) => {
                                    let _ = std::fs::remove_file(&tmp_path);
                                    return Err(err);
                                }
                            };
                            if !published {
                                let _ = std::fs::remove_file(&tmp_path);
                                // Concurrent writer won; verify & flush existing blob before SQLite commit.
                                acr_core::artifact_fs::sync_parent_dir(&blob_path)?;
                            }
                            acr_core::artifact_fs::verify_regular_file_sha256(
                                &blob_path,
                                &blob.sha256_hex,
                                expected_size,
                                MAX_PINNED_ARTIFACT_BYTES,
                            )?;
                        }

                        let art = self
                            .store
                            .pin_whiteboard_artifact(
                                &project.id,
                                title,
                                &blob.sha256_hex,
                                blob.byte_size,
                                mime_type,
                                ArtifactProvenance::Repository {
                                    branch: "HEAD".to_string(),
                                    commit_sha: "workspace".to_string(),
                                    rel_path: blob.normalized_rel_path,
                                },
                                &blob_path.to_string_lossy(),
                                Some(&seat.seat_id),
                            )
                            .await?;
                        let _ = self.events_tx.send(DaemonEvent::WhiteboardUpdated {
                            project_id: project.id.clone(),
                        });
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
                        Ok(McpToolOutcome::ok(serde_json::to_value(art)?))
                    }
                    _ => Ok(McpToolOutcome::denied("unknown_tool", "call_tools_list")),
                }
            }
            _ => Ok(McpToolOutcome::denied("unknown_tool", "call_tools_list")),
        }
    }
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
