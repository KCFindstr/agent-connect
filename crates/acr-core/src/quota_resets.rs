//! Wire types for banked CLI usage-limit resets (`9ccc0bc9`).

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::domain::HarnessKind;

/// One banked usage-limit reset reported by a CLI.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaResetCredit {
    pub credit_id: String,
    pub title: Option<String>,
    pub description: Option<String>,
    /// What it resets, in the CLI's own words.
    pub reset_type: Option<String>,
    pub granted_at: Option<DateTime<Utc>>,
    /// `None` when the CLI names no expiry.
    pub expires_at: Option<DateTime<Utc>>,
}

/// Banked resets available for one CLI harness.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaResets {
    pub harness: HarnessKind,
    /// The CLI's own count. `credits` may hold fewer entries.
    pub available_count: u32,
    /// Soonest expiry first (`None` expires_at sorted last).
    pub credits: Vec<QuotaResetCredit>,
    /// True when the app can redeem a reset directly; false when only the count can be shown.
    pub usable: bool,
    pub observed_at: DateTime<Utc>,
}

/// Request to redeem one banked usage-limit reset on behalf of the user.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UseQuotaResetRequest {
    pub harness: HarnessKind,
    /// `None` lets the CLI pick, for a reset without details.
    pub credit_id: Option<String>,
    /// One per confirmed click. Sending the same key again never uses a second reset.
    pub idempotency_key: String,
}

/// Outcome of attempting to redeem a banked reset.
/// `Unknown`: the CLI gave no clear answer, so the reset may or may not have been used.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum UseQuotaResetOutcome {
    Reset,
    NothingToReset,
    NoCredit,
    AlreadyRedeemed,
    Unknown,
}

/// Result returned after attempting to redeem a banked usage-limit reset.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UseQuotaResetResult {
    pub outcome: UseQuotaResetOutcome,
    /// The state after the attempt, or `None` when it could not be read.
    pub resets: Option<QuotaResets>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quota_reset_wire_types_match_shared_contract() {
        let now = DateTime::parse_from_rfc3339("2026-12-28T00:00:00Z")
            .unwrap()
            .to_utc();
        let resets = QuotaResets {
            harness: HarnessKind::Codex,
            available_count: 2,
            credits: vec![QuotaResetCredit {
                credit_id: "cred-1".into(),
                title: Some("Weekly reset".into()),
                description: None,
                reset_type: Some("5h".into()),
                granted_at: Some(now),
                expires_at: None,
            }],
            usable: true,
            observed_at: now,
        };
        let value = serde_json::to_value(&resets).unwrap();
        assert_eq!(value["availableCount"], 2);
        assert_eq!(value["credits"][0]["creditId"], "cred-1");
        assert_eq!(value["credits"][0]["resetType"], "5h");
        assert!(value["credits"][0]["expiresAt"].is_null());

        for (outcome, wire) in [
            (UseQuotaResetOutcome::Reset, "reset"),
            (UseQuotaResetOutcome::NothingToReset, "nothing_to_reset"),
            (UseQuotaResetOutcome::NoCredit, "no_credit"),
            (UseQuotaResetOutcome::AlreadyRedeemed, "already_redeemed"),
            (UseQuotaResetOutcome::Unknown, "unknown"),
        ] {
            assert_eq!(serde_json::to_value(outcome).unwrap(), wire);
        }
    }
}
