//! Pure-Rust Core Daemon library for Agent Connect: Re:Code.
//!
//! Can be embedded directly inside the Tauri v2 desktop shell OR launched
//! standalone via `acr-daemon` for headless/testing workflows.

mod activity;
pub mod auth;
pub mod companion;
pub mod config;
pub mod events;
pub mod ipc;
pub mod ipc_transport;
pub mod mcp_tools;
pub mod runtime_manager;
pub mod scheduler;
pub mod state;
pub mod vault;
pub mod worktree;

pub use config::{DaemonConfig, DaemonConfigSummary, IpcEndpoint};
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
        assert_eq!(tools.len(), 14);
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
        // Golden pinned SHA-256 hash of the frozen 14-tool `acr_world` MCP manifest (P1-16).
        const GOLDEN_FROZEN_MCP_SCHEMA_HASH: &str =
            "9d85ee2cd0c8e51d87555ec3fdf1377435cbfdd2b09b5f5afdcba42a13f7942b";
        let h1 = frozen_tool_schema_hash();
        assert_eq!(h1, GOLDEN_FROZEN_MCP_SCHEMA_HASH);
        assert_eq!(h1.len(), 64);
    }
}
