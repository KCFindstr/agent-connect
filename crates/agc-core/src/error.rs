use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Canonical typed rejection codes surfaced across IPC, HTTP, and MCP layers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum RejectionCode {
    StaleCatalog,
    PolicyDenied,
    UnavailableOnRemote,
    StaleConnGen,
    StaleExpectedTurn,
    AlreadyDecided,
    BudgetExhausted,
    CycleDetected,
    NoWhiteboardInPod,
    WorkFocusedMode,
    CrossProjectDenied,
    UntrustedWorkspace,
    WriterLeaseHeld,
    InvalidStateTransition,
    NotFound,
    Conflict,
}

/// Core error type for domain, storage, and state-machine invariants.
#[derive(Debug, Error)]
pub enum CoreError {
    #[error("rejected ({code:?}): {message}")]
    Rejected {
        code: RejectionCode,
        message: String,
    },

    #[error("invalid state transition: {0}")]
    InvalidTransition(String),

    #[error("storage error: {0}")]
    Storage(String),

    #[error("serialization error: {0}")]
    Serialization(#[from] serde_json::Error),

    #[error("not found: {0}")]
    NotFound(String),
}

pub type CoreResult<T> = Result<T, CoreError>;
