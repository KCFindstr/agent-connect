use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::domain::{ApprovalMode, HarnessKind};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalAction {
    Edit,
    Command,
    Network,
    OutsideWorkspace,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalSandbox {
    ReadOnly,
    Workspace,
    None,
    CliDefault,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalReviewer {
    User,
    Cli,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalModeEffect {
    pub asks_for: Vec<ApprovalAction>,
    pub sandbox: ApprovalSandbox,
    pub network: bool,
    pub reviewer: ApprovalReviewer,
}

pub fn approval_mode_effects(harness: HarnessKind) -> BTreeMap<ApprovalMode, ApprovalModeEffect> {
    use ApprovalAction::{Command, Edit, Network, OutsideWorkspace};
    use ApprovalMode::{AutoWorkspace, FullControl, Manual, Smart};
    use ApprovalReviewer::{Cli, User};
    use ApprovalSandbox::{CliDefault, None, Workspace};

    let all = &[Edit, Command, Network, OutsideWorkspace][..];
    let restricted = &[Command, Network, OutsideWorkspace][..];
    let codex_request = &[Network, OutsideWorkspace][..];
    let empty = &[][..];
    let (manual, auto, smart, full) = match harness {
        HarnessKind::Codex => (
            (all, Workspace, false),
            (codex_request, Workspace, false),
            (codex_request, Workspace, false),
            (empty, None, true),
        ),
        HarnessKind::ClaudeCode => (
            (all, CliDefault, true),
            (restricted, CliDefault, true),
            (all, CliDefault, true),
            (empty, None, true),
        ),
        HarnessKind::Acp | HarnessKind::Grok => (
            (all, CliDefault, false),
            (restricted, CliDefault, false),
            (all, CliDefault, false),
            (empty, None, true),
        ),
        HarnessKind::Byok => (
            (empty, None, true),
            (empty, None, true),
            (empty, None, true),
            (empty, None, true),
        ),
    };
    [Manual, AutoWorkspace, Smart, FullControl]
        .into_iter()
        .zip([manual, auto, smart, full])
        .map(|(mode, (asks, sandbox, network))| {
            (
                mode,
                ApprovalModeEffect {
                    asks_for: asks.to_vec(),
                    sandbox,
                    network,
                    reviewer: if mode == Smart && harness != HarnessKind::Byok {
                        Cli
                    } else {
                        User
                    },
                },
            )
        })
        .collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SmartUnavailableReason {
    CliVersion,
    Model,
    Account,
    NotOffered,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SmartApproval {
    pub available: bool,
    pub reason: Option<SmartUnavailableReason>,
}

impl SmartApproval {
    pub const AVAILABLE: Self = Self {
        available: true,
        reason: None,
    };

    pub fn resolve_mode(self, mode: ApprovalMode) -> ApprovalMode {
        if mode == ApprovalMode::Smart && !self.available {
            ApprovalMode::AutoWorkspace
        } else {
            mode
        }
    }

    pub const fn unavailable(reason: SmartUnavailableReason) -> Self {
        Self {
            available: false,
            reason: Some(reason),
        }
    }
}

impl Default for SmartApproval {
    fn default() -> Self {
        Self::unavailable(SmartUnavailableReason::NotOffered)
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WindowsSandbox {
    Ready,
    Missing,
    Unknown,
    #[default]
    NotApplicable,
}
