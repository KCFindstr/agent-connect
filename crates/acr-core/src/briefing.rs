use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::domain::{ApprovalMode, AutonomyMode, TrustProfile};
use crate::error::RejectionCode;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BriefingText {
    pub text: String,
    pub truncated: bool,
}

impl BriefingText {
    pub fn new(text: &str) -> Self {
        let mut end = text.len().min(32 * 1024);
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        Self {
            text: text[..end].to_owned(),
            truncated: end < text.len(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BriefingTool {
    pub name: String,
    pub description: String,
    pub needs_approval: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BriefingInstructionFile {
    pub relative_path: String,
    pub bytes: u64,
    pub loaded: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DriverLaunchDetails {
    pub executable_display_path: Option<String>,
    pub arguments: Vec<String>,
    pub environment_names: Vec<String>,
    pub approval_settings: BTreeMap<String, String>,
    pub sandbox: Option<String>,
    pub user_codex_mcp_servers: Vec<String>,
    pub user_claude_mcp_servers: Vec<String>,
    #[serde(skip)]
    pub smart_approval: crate::approval_modes::SmartApproval,
    #[serde(skip)]
    pub codex_sandbox_downgraded: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SeatBriefingSnapshot {
    pub persona_section: Option<BriefingText>,
    pub world_prompt: Option<BriefingText>,
    pub tools: Vec<BriefingTool>,
    pub working_folder: Option<String>,
    #[serde(flatten)]
    pub launch: DriverLaunchDetails,
    pub approval_mode: ApprovalMode,
    pub autonomy_mode: AutonomyMode,
    pub autonomy_settings: BTreeMap<String, String>,
    pub requested_model: Option<String>,
    pub effort: Option<String>,
    pub actual_model: Option<String>,
    pub actual_effort: Option<String>,
    pub native_session_id: Option<String>,
    pub project_instruction_files: Vec<BriefingInstructionFile>,
    pub trust_profile: TrustProfile,
    pub blocked_code: Option<RejectionCode>,
    pub asks_questions: crate::domain::AsksQuestions,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SeatBriefing {
    pub seat_id: String,
    pub current: Option<SeatBriefingSnapshot>,
    pub next_launch: SeatBriefingSnapshot,
}

/// A reviewed file's content fingerprint, retained only alongside the accepted workspace hash.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReviewedFile {
    pub bytes: u64,
    pub sha256: String,
}
