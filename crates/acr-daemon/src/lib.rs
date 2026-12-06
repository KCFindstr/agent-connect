//! Pure-Rust Core Daemon library for Agent Connect: Re:Code.
//!
//! Can be embedded directly inside the Tauri v2 desktop shell OR launched
//! standalone via `acr-daemon` for headless/testing workflows.

mod activity;
pub mod auth;
mod briefing;
mod chains;
mod chat;
pub mod companion;
pub mod config;
pub mod diagnostics;
pub mod doctor;
pub mod events;
pub mod file_mentions;
pub mod harness_health;
mod history;
pub mod ipc;
pub mod ipc_transport;
#[cfg(any(windows, test))]
mod keep_awake;
mod management;
pub mod mcp_tools;
mod project_actions;
mod project_settings;
pub mod prompt_attachments;
pub mod repository_inspection;
mod review;
pub mod runtime_manager;
pub mod scheduler;
pub mod state;
mod transcript;
mod turn_changes;
pub mod vault;
mod workspace_trust;
pub mod workspaces;
pub mod worktree;
pub mod world_room;

pub use config::{DaemonConfig, DaemonConfigSummary, IpcEndpoint, SecretVaultKind};
pub use events::DaemonEvent;
pub use state::{DaemonHandle, FourLedgersSnapshot, WhiteboardSnapshot};

#[cfg(test)]
mod tests {
    use serde_json::json;

    use crate::companion::CompanionWsEvent;
    use crate::mcp_tools::{frozen_tool_schema_hash, frozen_world_tool_manifest};

    #[test]
    fn companion_ws_event_serializes_camel_case_fields() {
        let v = serde_json::to_value(CompanionWsEvent::Hello { daemon_epoch: 7 }).unwrap();
        assert_eq!(v, json!({ "kind": "hello", "daemonEpoch": 7 }));
    }

    #[test]
    fn frozen_mcp_tool_manifest_obeys_flat_lcd_schema_and_stable_hash() {
        let tools = frozen_world_tool_manifest();
        assert_eq!(tools.len(), 16);
        for t in &tools {
            let name = t.get("name").and_then(serde_json::Value::as_str).unwrap();
            assert!(
                format!("mcp__acr_world__{name}").len() < 64,
                "tool name too long: {name}"
            );
            let schema_str = serde_json::to_string(t.get("inputSchema").unwrap()).unwrap();
            assert!(!schema_str.contains("$ref"), "disallowed $ref in {name}");
            assert!(!schema_str.contains("anyOf"), "disallowed anyOf in {name}");
            assert!(!schema_str.contains("oneOf"), "disallowed oneOf in {name}");
        }
        // Golden pinned SHA-256 hash of the frozen 16-tool `acr_world` MCP manifest (P1-16).
        const GOLDEN_FROZEN_MCP_SCHEMA_HASH: &str =
            "f3fc8653389dde8d9cb9bae11c30ce0efb5dfa497e2d88555b894f21e8e559fe";
        let h1 = frozen_tool_schema_hash();
        assert_eq!(h1, GOLDEN_FROZEN_MCP_SCHEMA_HASH);
        assert_eq!(h1.len(), 64);
    }
}
