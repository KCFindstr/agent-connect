//! Pure-Rust Core Daemon library for Agent Connect: Re:Code.
//!
//! Can be embedded directly inside the Tauri v2 desktop shell OR launched
//! standalone via `acr-daemon` for headless/testing workflows.

mod activity;
pub mod artifact_preview;
pub mod auth;
mod briefing;
mod chains;
mod chat;
pub mod cli_env;
pub mod coins;
pub mod companion;
pub mod companion_config;
mod companion_desktop;
pub mod config;
pub mod dev_log;
pub mod diagnostics;
pub mod doctor;
pub mod downloads;
pub mod events;
pub mod file_mentions;
pub mod git_actions;
pub mod harness_health;
mod history;
pub mod ipc;
pub mod ipc_transport;
#[cfg(any(windows, test))]
mod keep_awake;
mod management;
pub mod mcp_tools;
pub mod path_completion;
mod project_actions;
mod project_settings;
pub mod prompt_attachments;
pub mod repository_inspection;
mod review;
pub mod runtime_manager;
pub mod scheduler;
pub mod settings_registry;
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
    use crate::mcp_tools::frozen_world_tool_manifest;

    #[test]
    fn companion_ws_event_serializes_camel_case_fields() {
        let v = serde_json::to_value(CompanionWsEvent::Hello {
            daemon_epoch: 7,
            api_version: 1,
            daemon_version: "0.1.0".into(),
            web_asset_hash: Some("deadbeef".into()),
        })
        .unwrap();
        assert_eq!(
            v,
            json!({
                "kind": "hello",
                "daemonEpoch": 7,
                "apiVersion": 1,
                "daemonVersion": "0.1.0",
                "webAssetHash": "deadbeef"
            })
        );
        let hb = serde_json::to_value(CompanionWsEvent::Heartbeat { ts: 12345 }).unwrap();
        assert_eq!(hb, json!({ "kind": "heartbeat", "ts": 12345 }));
    }

    #[test]
    fn frozen_mcp_tool_manifest_obeys_flat_lcd_schema() {
        let tools = frozen_world_tool_manifest();
        assert_eq!(tools.len(), acr_core::ids::FROZEN_WORLD_TOOL_NAMES.len());
        assert_eq!(tools.len(), 20);
        for t in &tools {
            let name = t.get("name").and_then(serde_json::Value::as_str).unwrap();
            assert!(
                format!("mcp__acr_world__{name}").len() < 64,
                "tool name too long: {name}"
            );
            let description = t
                .get("description")
                .and_then(serde_json::Value::as_str)
                .unwrap();
            assert!(
                !description.trim().is_empty(),
                "empty description in {name}"
            );
            let schema = t.get("inputSchema").unwrap();
            let schema_str = serde_json::to_string(schema).unwrap();
            assert!(!schema_str.contains("$ref"), "disallowed $ref in {name}");
            assert!(!schema_str.contains("anyOf"), "disallowed anyOf in {name}");
            assert!(!schema_str.contains("oneOf"), "disallowed oneOf in {name}");
            let props = schema
                .get("properties")
                .and_then(serde_json::Value::as_object)
                .unwrap();
            let spec = acr_core::ids::world_tool_arg_spec(name);
            assert_eq!(
                props.len(),
                spec.len(),
                "manifest properties drifted from acr_core::ids::world_tool_arg_spec for {name}"
            );
            for (prop_name, _) in props {
                assert!(
                    spec.iter().any(|(spec_name, _)| spec_name == prop_name),
                    "manifest property `{prop_name}` missing from world_tool_arg_spec for {name}"
                );
            }
        }
    }
}
