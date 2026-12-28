//! Capabilities and transient input for an optional, read-only next-message suggestion.
use acr_core::domain::TrustProfile;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PredictionMode {
    NativePush,
    NativeRequest,
    ForkedTurn,
    HelperSession,
}

impl PredictionMode {
    pub fn default_enabled(self) -> bool {
        !self.confirm_usage()
    }

    pub fn confirm_usage(self) -> bool {
        matches!(self, Self::HelperSession)
    }
}

/// Never an admitted operation, a user message, or a permission to run tools.
#[derive(Clone)]
pub struct PredictionRequest {
    pub seat_id: String,
    pub session_id: String,
    pub turn_id: String,
    pub model_slug: String,
    pub canonical_cwd: String,
    pub effort: Option<String>,
    pub port_base: u16,
    pub trust_profile: TrustProfile,
    pub prompt: String,
}
