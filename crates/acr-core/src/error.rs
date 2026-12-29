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
    WorkspaceUnreadable,
    CodexProjectConfigActive,
    ApprovalModeDowngraded,
    WriterLeaseHeld,
    OwnWriterLeaseHeld,
    WorktreeLimit,
    QueueFull,
    AttachmentTooLarge,
    TooManyAttachments,
    AttachmentUnreadable,
    /// The upload stopped before all of the file arrived.
    AttachmentIncomplete,
    AttachmentStoreFull,
    FilesNotSteerable,
    CommandNotSteerable,
    RevisionConflict,
    InvalidPersona,
    SeatNotFound,
    InsufficientCoins,
    /// A layout import would charge more than the total the user confirmed.
    PriceChanged,
    InvalidStateTransition,
    InvalidInput,
    IdempotencyConflict,
    DuplicateRepoPath,
    StaleTrustHash,
    ReviewLimitExceeded,
    BelowMinimum,
    InvalidCliVersion,
    HandshakeFailed,
    HarnessSignedOut,
    UnsupportedModel,
    Indeterminate,
    Unauthorized,
    Forbidden,
    ServiceUnavailable,
    NotFound,
    Conflict,
}

/// Safe wire-serialized rejection payload shared across Tauri IPC and Companion HTTP (P2-2).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoreRejection {
    pub code: RejectionCode,
    pub message: String,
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

    /// The database needs a newer app. The message is written for users.
    #[error("{0}")]
    NewerDatabase(String),
}

impl CoreError {
    pub fn rejected(code: RejectionCode, message: impl Into<String>) -> Self {
        Self::Rejected {
            code,
            message: message.into(),
        }
    }

    pub fn to_wire_rejection(&self) -> CoreRejection {
        match self {
            Self::Rejected { code, message } => CoreRejection {
                code: *code,
                message: message.clone(),
            },
            Self::InvalidTransition(message) => CoreRejection {
                code: RejectionCode::InvalidStateTransition,
                message: message.clone(),
            },
            Self::NotFound(message) => CoreRejection {
                code: RejectionCode::NotFound,
                message: message.clone(),
            },
            Self::NewerDatabase(message) => CoreRejection {
                code: RejectionCode::ServiceUnavailable,
                message: message.clone(),
            },
            Self::Storage(_) => CoreRejection {
                code: RejectionCode::ServiceUnavailable,
                message: "internal storage error".to_string(),
            },
            Self::Serialization(_) => CoreRejection {
                code: RejectionCode::InvalidInput,
                message: "invalid request payload".to_string(),
            },
        }
    }
}

pub type CoreResult<T> = Result<T, CoreError>;
