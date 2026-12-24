//! Live daemon broadcast events pushed to Tauri desktop (`acr://event`) and Companion WS.

use acr_core::ids::{ApprovalId, DaemonEpoch, ProjectId, SeatId};
use acr_core::inbox::InboxKind;
use acr_core::runtime::DerivedAnimationState;
use serde::{Deserialize, Serialize};

/// Real-time event envelope emitted whenever authoritative daemon state changes.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum DaemonEvent {
    HarnessLaunchRejected {
        daemon_epoch: DaemonEpoch,
        seat_id: SeatId,
        rejection: acr_core::error::CoreRejection,
    },
    HarnessHealthUpdated {
        daemon_epoch: DaemonEpoch,
        health: Vec<acr_core::harness_health::HarnessHealth>,
    },
    HarnessSignInUpdated {
        daemon_epoch: DaemonEpoch,
        harness: acr_core::domain::HarnessKind,
        phase: acr_core::harness_health::HarnessSignInPhase,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        auth_url: Option<String>,
        #[serde(default)]
        auto_open_url: bool,
        #[serde(default)]
        accepts_code_input: bool,
        #[serde(default)]
        needs_input: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        input_prompt: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        user_code: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        message: Option<String>,
    },
    PromptQueueUpdated {
        daemon_epoch: DaemonEpoch,
        seat_id: SeatId,
        prompts: Vec<acr_core::policy::QueuedPrompt>,
    },
    CommandCatalogUpdated {
        daemon_epoch: DaemonEpoch,
        seat_id: SeatId,
        catalog_revision: acr_core::ids::CatalogRevision,
    },
    TurnChangesUpdated {
        daemon_epoch: DaemonEpoch,
        seat_id: SeatId,
        turn_id: String,
    },
    SeatRewound {
        daemon_epoch: DaemonEpoch,
        seat_id: SeatId,
        turn_id: String,
        conversation: bool,
        files: bool,
    },
    ChatUpsert {
        daemon_epoch: DaemonEpoch,
        thread_key: String,
        entries: Vec<acr_core::sqlite::chat::ChatEntry>,
    },
    ActivityLogged {
        entry: acr_core::activity::ActivityEntry,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        daemon_epoch: Option<DaemonEpoch>,
    },
    CampusUpdated {
        daemon_epoch: DaemonEpoch,
        reason: String,
    },
    SeatTaskListUpdated {
        seat_id: SeatId,
        task_list: Option<acr_core::runtime::LiveTaskList>,
    },
    BtwUpdated {
        daemon_epoch: DaemonEpoch,
        btw_id: String,
        seat_id: SeatId,
        phase: acr_core::btw::BtwPhase,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        delta_text: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        final_text: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tool_activity: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
        forked_from_session: bool,
    },
    SeatBackgroundTasksUpdated {
        seat_id: SeatId,
        tasks: Vec<acr_core::runtime::BackgroundTaskSummary>,
    },
    SeatRuntimeUpdated {
        seat_id: SeatId,
        derived_animation: DerivedAnimationState,
    },
    SeatSpeechBubble {
        daemon_epoch: DaemonEpoch,
        seat_id: SeatId,
        text: String,
        emotion: Option<String>,
    },
    SeatEmote {
        daemon_epoch: DaemonEpoch,
        seat_id: SeatId,
        emote: String,
    },
    /// `target` is `desk`, `object:<id>` or `seat:<id>`.
    SeatMoveRequested {
        daemon_epoch: DaemonEpoch,
        seat_id: SeatId,
        target: String,
    },
    AgentMessageSent {
        daemon_epoch: DaemonEpoch,
        from_seat_id: Option<SeatId>,
        to_seat_id: SeatId,
        mode: InboxKind,
        preview: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        text: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        inbox_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        inbox_state: Option<acr_core::inbox::InboxState>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        root_id: Option<String>,
    },
    ProjectActionsUpdated {
        daemon_epoch: DaemonEpoch,
        project_id: ProjectId,
    },
    ProjectActionRunUpdated {
        daemon_epoch: DaemonEpoch,
        run: acr_core::project_actions::ActionRun,
    },
    CausalChainUpdated {
        daemon_epoch: DaemonEpoch,
        chain: acr_core::inbox::CausalChain,
    },
    CausalChainLong {
        daemon_epoch: DaemonEpoch,
        root_id: String,
        project_id: ProjectId,
        turns: i64,
    },
    ApprovalRequested {
        approval_id: ApprovalId,
        seat_id: SeatId,
        title: String,
    },
    ApprovalResolved {
        approval_id: ApprovalId,
        seat_id: SeatId,
    },
    SeatNotice {
        daemon_epoch: DaemonEpoch,
        seat_id: SeatId,
        project_id: ProjectId,
        code: SeatNoticeCode,
        details: std::collections::BTreeMap<String, SeatNoticeDetail>,
    },
    TurnPolicyInterrupted {
        daemon_epoch: DaemonEpoch,
        seat_id: SeatId,
        connection_id: String,
        reason: acr_core::error::RejectionCode,
    },
    WhiteboardUpdated {
        project_id: ProjectId,
    },
    LedgerUpdated {
        ledger: String,
    },
    CoinsUpdated {
        daemon_epoch: DaemonEpoch,
        state: acr_core::coins::CoinState,
    },
    /// Sent instead of `CoinsUpdated` to Companion devices limited to a project or agent, which
    /// refetch their slice of the coin state.
    CoinsInvalidated {
        daemon_epoch: DaemonEpoch,
        revision: u64,
    },
    AgentOuting {
        daemon_epoch: DaemonEpoch,
        outing: acr_core::coins::AgentOuting,
    },
    TreatGiven {
        daemon_epoch: DaemonEpoch,
        treat: acr_core::coins::TreatRecord,
    },
    SettingsUpdated {
        daemon_epoch: DaemonEpoch,
    },
    SetupStateUpdated {
        daemon_epoch: DaemonEpoch,
    },
    DevicesUpdated {
        daemon_epoch: DaemonEpoch,
    },
    CustomPersonasUpdated {
        daemon_epoch: DaemonEpoch,
    },
    DaemonDraining,
}

#[cfg(test)]
mod tests {
    use super::*;
    use acr_core::activity::{ActivityEntry, ActivityKind};

    fn sample_entry() -> ActivityEntry {
        ActivityEntry {
            id: "act-1".into(),
            kind: ActivityKind::BuildEdited,
            created_at: serde_json::from_str("\"2026-12-01T12:00:00Z\"").unwrap(),
            project_id: Some("proj-1".into()),
            seat_id: Some("seat-1".into()),
            title: "Applied campus layout edit".into(),
            detail: None,
        }
    }

    #[test]
    fn activity_logged_serializes_optional_daemon_epoch() {
        let with_epoch = DaemonEvent::ActivityLogged {
            entry: sample_entry(),
            daemon_epoch: Some(7),
        };
        let encoded = serde_json::to_value(&with_epoch).unwrap();
        assert_eq!(encoded["kind"], "activity_logged");
        assert_eq!(encoded["daemonEpoch"], 7);

        let without_epoch = DaemonEvent::ActivityLogged {
            entry: sample_entry(),
            daemon_epoch: None,
        };
        let encoded_none = serde_json::to_value(&without_epoch).unwrap();
        assert!(encoded_none.get("daemonEpoch").is_none());

        let decoded: DaemonEvent = serde_json::from_value(encoded_none).unwrap();
        match decoded {
            DaemonEvent::ActivityLogged { daemon_epoch, .. } => assert_eq!(daemon_epoch, None),
            other => panic!("unexpected variant: {other:?}"),
        }
    }
}

#[derive(Debug, Clone, Copy, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SeatNoticeCode {
    SmartUnavailable,
    ProjectSettingsChanged,
    CodexReadOnlySandbox,
}

impl SeatNoticeCode {
    pub(crate) fn wire(self) -> &'static str {
        match self {
            Self::SmartUnavailable => "smart_unavailable",
            Self::ProjectSettingsChanged => "project_settings_changed",
            Self::CodexReadOnlySandbox => "codex_read_only_sandbox",
        }
    }
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(untagged)]
pub enum SeatNoticeDetail {
    Text(String),
    Files(Vec<String>),
}
