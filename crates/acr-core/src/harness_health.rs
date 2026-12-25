use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::domain::HarnessKind;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HarnessInstallState {
    Ready,
    UntestedVersion,
    SignedOut,
    Outdated,
    HandshakeFailed,
    Blocked,
    Missing,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HarnessAuth {
    SignedIn,
    SignedOut,
    #[default]
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessQuotaWindow {
    pub label: String,
    pub used_percent: Option<f64>,
    pub window_minutes: Option<u32>,
    pub resets_at: Option<DateTime<Utc>>,
    #[serde(skip)]
    pub gate: QuotaGate,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct QuotaGate {
    pub limited: Option<bool>,
    pub using_overage: bool,
    pub model: Option<String>,
}

impl QuotaGate {
    pub fn applies_to(&self, model: Option<&str>) -> bool {
        self.model.as_ref().is_none_or(|scope| {
            model.is_some_and(|model| {
                let model = model.to_ascii_lowercase().replace('_', "-");
                let scope = scope.to_ascii_lowercase().replace('_', "-");
                model == scope
                    || model.split('-').any(|part| part == scope)
                    || model
                        .strip_suffix(&scope)
                        .is_some_and(|prefix| prefix.ends_with('-'))
            })
        })
    }

    pub fn from_status(
        window: &serde_json::Value,
        parent: &serde_json::Value,
        inferred_model: Option<&str>,
    ) -> Self {
        let overage = |v: &serde_json::Value| {
            [
                "isUsingOverage",
                "overageInUse",
                "is_using_overage",
                "isUsingCredits",
                "usingCredits",
            ]
            .iter()
            .any(|key| v.get(key).and_then(serde_json::Value::as_bool) == Some(true))
        };
        let status = window.get("status").and_then(serde_json::Value::as_str);
        Self {
            limited: match status {
                Some("rejected" | "limited") => Some(true),
                Some("allowed" | "allowed_warning") => Some(false),
                _ => None,
            },
            using_overage: overage(parent) || overage(window),
            model: ["model", "modelId", "modelSlug", "model_id"]
                .iter()
                .find_map(|key| window.get(key).and_then(serde_json::Value::as_str))
                .or(inferred_model)
                .map(str::to_owned),
        }
    }

    pub fn blocked(&self) -> bool {
        self.limited == Some(true) && !self.using_overage
    }

    pub fn auth_bucket(&self, bucket: &str) -> String {
        self.model.as_ref().map_or_else(
            || bucket.to_owned(),
            |model| format!("model/{model}/{bucket}"),
        )
    }
}

pub fn quota_bucket_applies(bucket: &str, model: Option<&str>) -> bool {
    let Some((scope, _)) = bucket
        .strip_prefix("model/")
        .and_then(|bucket| bucket.split_once('/'))
    else {
        return true;
    };
    QuotaGate {
        model: Some(scope.into()),
        ..Default::default()
    }
    .applies_to(model)
}

pub fn claude_quota_model(bucket: &str) -> Option<&str> {
    bucket
        .strip_prefix("seven_day_")
        .or_else(|| bucket.strip_prefix("five_hour_"))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessModelOption {
    /// The model an alias such as `opus` stands for right now, when the CLI says so.
    #[serde(
        rename = "resolvedModel",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub quota_model_slug: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub smart_approval: Option<crate::approval_modes::SmartApproval>,
    pub id: String,
    pub label: String,
    pub is_default: bool,
    pub efforts: Vec<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub efforts_unverified: bool,
    pub default_effort: Option<String>,
    pub description: Option<String>,
    pub inputs: Option<Vec<ModelInput>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attachment_support: Option<crate::attachments::AttachmentSupport>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ModelInput {
    Text,
    Image,
    Audio,
    Video,
    Pdf,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessHealth {
    pub harness: HarnessKind,
    pub approval_mode_effects: std::collections::BTreeMap<
        crate::domain::ApprovalMode,
        crate::approval_modes::ApprovalModeEffect,
    >,
    pub smart_approval: crate::approval_modes::SmartApproval,
    pub project_files_isolated: bool,
    pub windows_sandbox: crate::approval_modes::WindowsSandbox,
    pub display_name: String,
    pub state: HarnessInstallState,
    pub version: Option<String>,
    pub tested_version: Option<String>,
    pub minimum_version: Option<String>,
    pub display_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub executable_override: Option<String>,
    pub auth: HarnessAuth,
    pub account_label: Option<String>,
    pub quota: Vec<HarnessQuotaWindow>,
    pub models: Vec<HarnessModelOption>,
    #[serde(default)]
    pub attachment_support: crate::attachments::AttachmentSupport,
    #[serde(skip)]
    pub acp_attachment_capabilities: crate::attachments::AcpAttachmentCapabilities,
    #[serde(default)]
    pub model_change: crate::runtime::ModelChange,
    pub reason_code: Option<String>,
    pub checked_at: DateTime<Utc>,
}

impl HarnessHealth {
    pub fn quota_model<'a>(&'a self, requested: &'a str) -> Option<&'a str> {
        self.models
            .iter()
            .find(|model| model.id == requested || (requested.is_empty() && model.is_default))
            .map(|model| model.quota_model_slug.as_deref().unwrap_or(&model.id))
            .or_else(|| (!requested.is_empty()).then_some(requested))
    }

    pub fn new(harness: HarnessKind, state: HarnessInstallState) -> Self {
        let display_name = match harness {
            HarnessKind::Codex => "Codex",
            HarnessKind::ClaudeCode => "Claude Code",
            HarnessKind::Acp => "Antigravity (agy)",
            HarnessKind::Grok => "Grok (grok)",
            HarnessKind::Byok => "BYOK",
        };
        Self {
            harness,
            approval_mode_effects: crate::approval_modes::approval_mode_effects(harness),
            smart_approval: Default::default(),
            project_files_isolated: matches!(harness, HarnessKind::Codex | HarnessKind::ClaudeCode),
            windows_sandbox: if cfg!(windows) && harness == HarnessKind::Codex {
                crate::approval_modes::WindowsSandbox::Unknown
            } else {
                crate::approval_modes::WindowsSandbox::NotApplicable
            },
            display_name: display_name.into(),
            state,
            version: None,
            tested_version: None,
            minimum_version: None,
            display_path: None,
            executable_override: None,
            auth: HarnessAuth::Unknown,
            account_label: None,
            quota: Vec::new(),
            models: Vec::new(),
            attachment_support: crate::attachments::attachment_support(harness, None),
            acp_attachment_capabilities: Default::default(),
            model_change: Default::default(),
            reason_code: None,
            checked_at: Utc::now(),
        }
    }
}

pub const fn harness_sign_in_command(harness: HarnessKind) -> Option<&'static str> {
    match harness {
        HarnessKind::Codex => Some("codex login"),
        HarnessKind::ClaudeCode => Some("claude auth login"),
        HarnessKind::Acp => Some("agy acp --login"),
        HarnessKind::Grok => Some("grok login --oauth"),
        HarnessKind::Byok => None,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CliSignInSpec {
    pub args: &'static [&'static str],
    /// Official hostnames (exact or subdomain) recognized as this CLI's sign-in URL.
    /// Prevents docs, update, or troubleshooting links from auto-opening instead of the login page.
    pub auth_url_hosts: &'static [&'static str],
    /// Ask the app to open the detected sign-in URL in the default browser.
    pub auto_open_url: bool,
    /// Keep stdin open so the user can paste a callback/verification code from the browser.
    pub accepts_code_input: bool,
}

pub const fn cli_sign_in_spec(harness: HarnessKind) -> Option<CliSignInSpec> {
    match harness {
        HarnessKind::Codex => Some(CliSignInSpec {
            args: &["login"],
            auth_url_hosts: &["auth.openai.com", "auth0.openai.com", "chatgpt.com"],
            auto_open_url: false,
            accepts_code_input: false,
        }),
        HarnessKind::ClaudeCode => Some(CliSignInSpec {
            args: &["auth", "login"],
            auth_url_hosts: &["claude.ai", "console.anthropic.com", "platform.claude.com"],
            auto_open_url: true,
            accepts_code_input: true,
        }),
        HarnessKind::Acp => Some(CliSignInSpec {
            args: &["acp", "--login"],
            auth_url_hosts: &["accounts.google.com", "antigravity.google"],
            auto_open_url: true,
            accepts_code_input: true,
        }),
        HarnessKind::Grok => Some(CliSignInSpec {
            args: &["login", "--oauth"],
            auth_url_hosts: &["x.ai", "accounts.x.ai", "console.x.ai", "grok.com"],
            auto_open_url: true,
            accepts_code_input: true,
        }),
        HarnessKind::Byok => None,
    }
}

pub const fn harness_sign_in_args(harness: HarnessKind) -> Option<&'static [&'static str]> {
    match cli_sign_in_spec(harness) {
        Some(spec) => Some(spec.args),
        None => None,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HarnessSignInPhase {
    Starting,
    WaitingForBrowser,
    Finished,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HarnessSignInStatus {
    Succeeded,
    Cancelled,
    Failed,
    TimedOut,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessSignInResult {
    pub harness: HarnessKind,
    pub status: HarnessSignInStatus,
    pub auth_url: Option<String>,
    pub message: Option<String>,
    pub health: Vec<HarnessHealth>,
}

fn default_setup_schema_v1() -> u32 {
    1
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetupState {
    #[serde(default = "default_setup_schema_v1")]
    pub schema_version: u32,
    #[serde(default)]
    pub completed_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub last_step: Option<String>,
}

impl Default for SetupState {
    fn default() -> Self {
        Self {
            schema_version: default_setup_schema_v1(),
            completed_at: None,
            last_step: None,
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SetupStatePatch {
    #[serde(default, deserialize_with = "present")]
    pub completed_at: Option<Option<DateTime<Utc>>>,
    #[serde(default, deserialize_with = "present")]
    pub last_step: Option<Option<String>>,
}

fn present<'de, T: Deserialize<'de>, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Option<T>>, D::Error> {
    Option::deserialize(deserializer).map(Some)
}
