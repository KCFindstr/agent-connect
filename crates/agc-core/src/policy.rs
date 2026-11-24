use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::ids::{ApprovalId, ConnGen, DaemonEpoch, DeviceId, ProjectId, SeatId};
use crate::runtime::ApprovalChoice;

/// User-configurable Remote Companion approval policy (§10.2).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum RemoteApprovalPolicy {
    /// Routine workspace edits/tests can be approved remotely; high-risk requires desktop.
    #[default]
    LowAndMediumOnly,
    /// Full remote approvals (mandatory non-truncated view + optional step-up auth).
    AllowAll,
    /// Remote deny/interrupt/chat only; all approvals remain Desktop-Only + Standing Grants.
    ReadAndStopOnly,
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

/// Desktop time-bounded Standing Grant (§10.2).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StandingGrant {
    pub grant_id: String,
    pub project_id: ProjectId,
    pub seat_id: Option<SeatId>,
    pub command_pattern: String,
    pub worktree_scoped: bool,
    pub created_at: DateTime<Utc>,
    pub expires_at: DateTime<Utc>,
    pub revoked_at: Option<DateTime<Utc>>,
}

/// Cryptographic action-digest binding required for every remote approval decision (§10.2).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionDigestBinding {
    pub approver_device_id: DeviceId,
    pub seat_id: SeatId,
    pub daemon_epoch: DaemonEpoch,
    pub conn_gen: ConnGen,
    pub session_id: Option<String>,
    pub approval_request_id: ApprovalId,
    pub canonical_action_digest: String,
    pub cwd: Option<String>,
    pub expires_at: DateTime<Utc>,
}

/// Approval resolution request submitted by Desktop IPC or Remote Companion POST.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalDecisionRequest {
    pub approval_id: ApprovalId,
    pub seat_id: SeatId,
    pub daemon_epoch: DaemonEpoch,
    pub conn_gen: ConnGen,
    pub choice: ApprovalChoice,
    pub canonical_action_digest: String,
    /// Must be true for long remote commands proving the user expanded full view (§10.2).
    pub full_payload_acknowledged: bool,
    pub client_request_id: String,
    pub remote_binding: Option<ActionDigestBinding>,
}
