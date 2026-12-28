use acr_core::domain::{HarnessKind, SubagentInteractionTier};
use serde::{Deserialize, Serialize};

/// Compatibility verdict after inspecting a harness binary's version & schema (§3.4, G10).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum SchemaCompatibility {
    Verified {
        cli_version: String,
        schema_hash: String,
    },
    Refused {
        cli_version: Option<String>,
        reason: String,
    },
}

/// Static + negotiated capabilities advertised by a driver adapter (P1-4).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DriverCapabilities {
    pub supports_structured_approvals: bool,
    pub supports_concurrent_approvals: bool,
    pub supports_turn_steer: bool,
    pub supports_mid_turn_prompt_steer: bool,
    pub supports_turn_interrupt: bool,
    pub supports_session_load: bool,
    pub supports_session_resume: bool,
    pub supports_native_slash_commands: bool,
    pub supports_rate_limit_events: bool,
    pub default_subagent_tier: SubagentInteractionTier,
}

/// Versioned adapter manifest recorded on every harness spawn (§3.4).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DriverManifest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prediction: Option<crate::prediction::PredictionMode>,
    pub driver_id: String,
    pub harness: HarnessKind,
    pub display_name: String,
    pub pinned_cli_version: String,
    pub schema_hash: String,
    pub executable_candidates_windows: Vec<String>,
    pub executable_candidates_macos: Vec<String>,
    pub executable_candidates_linux: Vec<String>,
    pub capabilities: DriverCapabilities,
}
