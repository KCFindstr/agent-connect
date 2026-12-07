use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::commands::PromptInputEnvelope;
use crate::domain::{ApprovalMode, DispatchTarget};
use crate::ids::{
    ApprovalId, ArtifactId, ClientRequestId, ConnGen, ConnectionId, DaemonEpoch, DeviceId,
    OperationId, PrincipalId, RootCausalId, SeatId,
};

/// Server-side caps for prompt-attached artifact mentions and P1.15 attributed context blocks.
pub const MAX_ARTIFACT_MENTIONS: usize = 10;
pub const MAX_ATTRIBUTED_BLOCKS: usize = 32;
pub const MAX_ATTRIBUTED_BLOCK_BYTES: usize = 16 * 1024;
pub const MAX_ATTRIBUTED_TOTAL_BYTES: usize = 64 * 1024;
use crate::runtime::{
    ApprovalChoice, ApprovalRiskClass, PendingRequestPayload, PendingRequestResolution,
};

/// Authenticated caller principal established server-side (never trusted from request body, P0-1 & P0-4).
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum Principal {
    Desktop,
    RemoteDevice {
        device_id: DeviceId,
        scopes: Vec<String>,
    },
    SeatMcp {
        seat_id: SeatId,
        connection_id: ConnectionId,
    },
    LocalUser {
        peer_pid: u32,
    },
}

impl Principal {
    /// Stable principal identifier used for per-principal `clientRequestId` deduplication.
    pub fn canonical_id(&self) -> PrincipalId {
        match self {
            Self::Desktop => "desktop".to_string(),
            Self::RemoteDevice { device_id, .. } => format!("device:{device_id}"),
            Self::SeatMcp { seat_id, .. } => format!("seat:{seat_id}"),
            Self::LocalUser { peer_pid } => format!("local-user:{peer_pid}"),
        }
    }

    pub fn resource_scopes(&self) -> (Option<Vec<String>>, Option<Vec<String>>) {
        let Self::RemoteDevice { scopes, .. } = self else {
            return (None, None);
        };
        let scoped = |prefix| {
            let resources: Vec<String> = scopes
                .iter()
                .filter_map(|scope| scope.strip_prefix(prefix).map(str::to_owned))
                .collect();
            (!resources.is_empty()).then_some(resources)
        };
        (scoped("project:"), scoped("seat:"))
    }

    pub fn is_remote(&self) -> bool {
        matches!(self, Self::RemoteDevice { .. })
    }
}

/// Unified durable operation admission request shared by Desktop IPC and Companion HTTP (P0-1, P2-2).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OperationAdmissionRequest {
    pub client_request_id: ClientRequestId,
    pub target: DispatchTarget,
    pub input: PromptInputEnvelope,
    /// Optional turn fence for steer operations (`STALE_EXPECTED_TURN` on mismatch).
    pub expected_turn_id: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub mentions: Vec<FileMention>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub artifact_mentions: Vec<ArtifactMention>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachment_ids: Vec<String>,
}

/// Unified idempotent acknowledgment returned only AFTER durable SQLite admission (P0-1, P2-2).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OperationAdmissionAck {
    pub accepted: bool,
    pub deduplicated: bool,
    pub operation_id: OperationId,
    pub client_request_id: ClientRequestId,
    pub root_causal_id: RootCausalId,
    pub delivery: PromptDelivery,
    pub queue_position: Option<u32>,
    #[serde(default)]
    pub attachments: Vec<crate::attachments::AttachmentReceipt>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FileMention {
    pub path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArtifactMention {
    pub artifact_id: ArtifactId,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PromptDelivery {
    Started,
    Queued,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PromptOrigin {
    User,
    Companion,
    Agent,
    Action,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PromptHold {
    Stopped,
    Asleep,
    WorkspaceBusy,
    UsageLimit,
    Approval,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PromptQueueOutcome {
    Updated,
    Cancelled,
    Steered,
    Started,
    Requeued,
    AlreadyStarted,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AttachmentKind {
    Image,
    Audio,
    Video,
    Pdf,
    Text,
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptAttachment {
    pub attachment_id: String,
    pub name: String,
    pub mime: String,
    pub kind: AttachmentKind,
    pub size_bytes: u64,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub available: bool,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueuedPrompt {
    pub operation_id: OperationId,
    pub seat_id: SeatId,
    pub text: String,
    pub attachments: Vec<PromptAttachment>,
    pub mentions: Vec<FileMention>,
    pub origin: PromptOrigin,
    pub position: u32,
    pub revision: i64,
    pub created_at: DateTime<Utc>,
    pub held: Option<PromptHold>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateQueuedPrompt {
    pub operation_id: OperationId,
    pub expected_revision: i64,
    pub text: String,
    pub attachment_ids: Vec<String>,
    pub mentions: Vec<FileMention>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SetSeatModelRequest {
    pub expected_daemon_epoch: DaemonEpoch,
    pub model_id: String,
    pub effort: Option<String>,
}

/// User-configurable Remote Companion approval policy (§10.2).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum RemoteApprovalPolicy {
    /// Routine workspace edits/tests can be approved remotely; high-risk requires desktop.
    #[default]
    LowAndMediumOnly,
    /// Full remote approvals (mandatory non-truncated view + optional step-up auth).
    AllowAll,
    /// Remote deny/interrupt/chat only; approvals stay on the desktop.
    ReadAndStopOnly,
}

impl RemoteApprovalPolicy {
    /// Checks whether a remote approval choice is permitted for a given risk class.
    pub fn permits_remote_choice(
        self,
        risk_class: ApprovalRiskClass,
        choice: ApprovalChoice,
    ) -> bool {
        // Deny / reject / cancel are always allowed remotely (§10.2).
        if matches!(
            choice,
            ApprovalChoice::RejectOnce | ApprovalChoice::RejectAlways | ApprovalChoice::Cancel
        ) {
            return true;
        }
        match self {
            Self::ReadAndStopOnly => false,
            Self::LowAndMediumOnly => matches!(
                risk_class,
                ApprovalRiskClass::Low | ApprovalRiskClass::Medium
            ),
            Self::AllowAll => true,
        }
    }
}

/// Transport mode for the Remote Companion server (disabled by default, §10.1).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum CompanionTransportMode {
    #[default]
    Disabled,
    LanHttps,
    TailscaleHttps,
    CloudflareNamedTunnel,
}

/// Companion authentication & transport configuration (no raw secrets stored here).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CompanionAuthConfig {
    pub transport_mode: CompanionTransportMode,
    pub bind_address: Option<String>,
    pub allowed_origin: Option<String>,
    pub password_configured: bool,
    pub webauthn_enabled: bool,
    pub cloudflare_access_aud: Option<String>,
    pub remote_approval_policy: RemoteApprovalPolicy,
    pub require_step_up_for_high_risk: bool,
}

/// Enrolled Companion device record (`device_grants`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceGrant {
    pub device_id: DeviceId,
    pub label: String,
    pub scopes: Vec<String>,
    pub has_webauthn_credential: bool,
    pub created_at: DateTime<Utc>,
    pub last_seen_at: Option<DateTime<Utc>>,
    pub revoked_at: Option<DateTime<Utc>>,
}

/// Server-owned single-use challenge record stored by daemon on authorized full-action read (P1-12, P1-14).
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteApprovalChallenge {
    pub challenge_token: String,
    pub approver_device_id: DeviceId,
    pub seat_id: SeatId,
    pub connection_id: ConnectionId,
    pub daemon_epoch: DaemonEpoch,
    pub conn_gen: ConnGen,
    pub approval_id: ApprovalId,
    pub canonical_action_digest: String,
    pub payload_byte_len: u32,
    pub expires_at: DateTime<Utc>,
}

impl std::fmt::Debug for RemoteApprovalChallenge {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RemoteApprovalChallenge")
            .field("challenge_token", &"[REDACTED]")
            .field("approver_device_id", &self.approver_device_id)
            .field("seat_id", &self.seat_id)
            .field("approval_id", &self.approval_id)
            .field("expires_at", &self.expires_at)
            .finish()
    }
}

/// Authorized full-action view returned to Companion before Approve activates (P1-12, P1-13, P1-14).
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalFullPayloadView {
    pub approval_id: ApprovalId,
    pub seat_id: SeatId,
    pub connection_id: ConnectionId,
    pub daemon_epoch: DaemonEpoch,
    pub conn_gen: ConnGen,
    pub title: String,
    pub canonical_payload: String,
    pub payload_byte_len: u32,
    pub canonical_action_digest: String,
    pub risk_class: ApprovalRiskClass,
    pub expires_at: Option<DateTime<Utc>>,
    /// Server-issued one-use token consumed atomically by `decide_approval` on remote calls.
    pub remote_challenge_token: String,
    /// Normalized allowed choices fallback when vendor offers no opaque choiceIds (FE-P0-06).
    #[serde(default)]
    pub allowed_choices: Vec<ApprovalChoice>,
    /// Tagged request variant preserving offered vendor `choiceId`s and `UserInputQuestions` (FE-P0-06).
    pub payload: PendingRequestPayload,
}

impl std::fmt::Debug for ApprovalFullPayloadView {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ApprovalFullPayloadView")
            .field("approval_id", &self.approval_id)
            .field("seat_id", &self.seat_id)
            .field("title", &self.title)
            .field("canonical_payload", &"[REDACTED]")
            .field("payload_byte_len", &self.payload_byte_len)
            .field("remote_challenge_token", &"[REDACTED]")
            .finish()
    }
}

/// Pending-request resolution submitted by Desktop IPC or Remote Companion POST (P0-3, P1-1, P1-12, P1-14).
/// Remote device identity and policy are derived strictly from the authenticated session,
/// never trusted from client-supplied claims.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalDecisionRequest {
    pub approval_id: ApprovalId,
    pub seat_id: SeatId,
    pub connection_id: ConnectionId,
    pub daemon_epoch: DaemonEpoch,
    pub conn_gen: ConnGen,
    pub choice: ApprovalChoice,
    pub resolution: Option<PendingRequestResolution>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    pub canonical_action_digest: String,
    /// Server-issued one-use token returned by full-payload read (required for remote approve).
    pub remote_challenge_token: Option<String>,
    pub client_request_id: ClientRequestId,
}

impl std::fmt::Debug for ApprovalDecisionRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ApprovalDecisionRequest")
            .field("approval_id", &self.approval_id)
            .field("seat_id", &self.seat_id)
            .field("connection_id", &self.connection_id)
            .field("daemon_epoch", &self.daemon_epoch)
            .field("conn_gen", &self.conn_gen)
            .field("choice", &self.choice)
            .field("resolution", &self.resolution)
            .field(
                "remote_challenge_token",
                &self.remote_challenge_token.as_ref().map(|_| "[REDACTED]"),
            )
            .field("client_request_id", &self.client_request_id)
            .finish()
    }
}

/// Typed Companion / Desktop control requests with explicit turn fencing & idempotency (P1-12).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SteerTurnRequest {
    pub client_request_id: ClientRequestId,
    pub target: DispatchTarget,
    pub expected_turn_id: String,
    pub input_text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InterruptTurnRequest {
    pub client_request_id: ClientRequestId,
    pub target: DispatchTarget,
    pub expected_turn_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetSeatApprovalModeRequest {
    pub client_request_id: ClientRequestId,
    pub approval_mode: ApprovalMode,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalModeAppliesFrom {
    Now,
    NextTurn,
    TurnInterrupted,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalModeOutcome {
    pub applies_from: ApprovalModeAppliesFrom,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProjectApprovalModeAppliesFrom {
    Now,
    NextTurn,
    TurnInterrupted,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProjectApprovalModeSkip {
    Untrusted,
    RemoteRaise,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSeatApprovalModeOutcome {
    pub seat_id: SeatId,
    pub approval_mode: ApprovalMode,
    pub applies_from: Option<ProjectApprovalModeAppliesFrom>,
    pub skipped: Option<ProjectApprovalModeSkip>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectApprovalModeOutcome<Pod = crate::domain::ProjectPod> {
    pub pod: Pod,
    pub seats: Vec<ProjectSeatApprovalModeOutcome>,
}
