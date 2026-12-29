//! Developer-mode log wire contracts matching `packages/shared-types/src/devLog.ts` (`d56c988f`).

use std::collections::BTreeMap;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

/// Maximum number of client log entries accepted in one `report_client_log` call.
pub const MAX_CLIENT_LOG_ENTRIES: usize = 50;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DevLogLevel {
    Error,
    Warn,
    Info,
    Debug,
}

impl DevLogLevel {
    /// Higher value means more severe (`Error` = 3, `Debug` = 0).
    pub const fn severity(self) -> u8 {
        match self {
            Self::Debug => 0,
            Self::Info => 1,
            Self::Warn => 2,
            Self::Error => 3,
        }
    }

    /// Returns true when `self` is at least as severe as `threshold`.
    pub const fn passes_threshold(self, threshold: Self) -> bool {
        self.severity() >= threshold.severity()
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Error => "error",
            Self::Warn => "warn",
            Self::Info => "info",
            Self::Debug => "debug",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "error" => Some(Self::Error),
            "warn" | "warning" => Some(Self::Warn),
            "info" => Some(Self::Info),
            "debug" | "trace" => Some(Self::Debug),
            _ => None,
        }
    }

    pub const fn from_u8(raw: u8) -> Self {
        match raw {
            0 => Self::Debug,
            1 => Self::Info,
            2 => Self::Warn,
            _ => Self::Error,
        }
    }
}

/// `daemon`: backend log. `request`: one HTTP request the daemon answered. `client`: reported by a page.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DevLogSource {
    Daemon,
    Request,
    Client,
}

/// Scalar field value allowed in `DevLogEntry.fields` (`string | number | boolean | null`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum DevLogFieldValue {
    Bool(bool),
    Int(i64),
    Float(f64),
    String(String),
    Null,
}

impl DevLogFieldValue {
    pub fn text(value: impl Into<String>) -> Self {
        Self::String(value.into())
    }
}

/// One developer-mode log entry. Never holds message bodies, keys, or cookies.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DevLogEntry {
    /// Grows by one per entry and starts over with each daemon start.
    pub seq: u64,
    pub at: DateTime<Utc>,
    pub level: DevLogLevel,
    pub source: DevLogSource,
    /// Module, route template, or client area.
    pub target: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub fields: BTreeMap<String, DevLogFieldValue>,
}

/// Query parameters for `read_dev_log` and `GET /api/v1/dev-log`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DevLogQuery {
    /// Only entries after this one; used while following the log.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after_seq: Option<u64>,
    /// Only entries before this one; used to page back.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before_seq: Option<u64>,
    /// This level and the more severe ones.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub level: Option<DevLogLevel>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<DevLogSource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
}

/// Paginated response from `read_dev_log`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DevLogPage {
    /// Oldest first.
    pub entries: Vec<DevLogEntry>,
    /// Older entries exist.
    pub has_more: bool,
}

/// An entry a page reports. The daemon adds `seq`, `at`, and `source`, and redacts it again.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientLogEntry {
    /// When it happened on the device.
    pub occurred_at: DateTime<Utc>,
    pub level: DevLogLevel,
    pub target: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub fields: BTreeMap<String, DevLogFieldValue>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn dev_log_wire_types_roundtrip_strictly() {
        let now = DateTime::parse_from_rfc3339("2026-12-28T01:00:00Z")
            .unwrap()
            .to_utc();
        let mut fields = BTreeMap::new();
        fields.insert("status".into(), DevLogFieldValue::Int(202));
        fields.insert("finished".into(), DevLogFieldValue::Bool(true));
        fields.insert("httpVersion".into(), DevLogFieldValue::text("HTTP/2"));
        fields.insert("note".into(), DevLogFieldValue::Null);

        let entry = DevLogEntry {
            seq: 7,
            at: now,
            level: DevLogLevel::Info,
            source: DevLogSource::Request,
            target: "/api/v1/operations".into(),
            message: "POST /api/v1/operations -> 202".into(),
            fields,
        };
        let wire = serde_json::to_value(&entry).unwrap();
        assert_eq!(wire["seq"], json!(7));
        assert_eq!(wire["level"], json!("info"));
        assert_eq!(wire["source"], json!("request"));
        assert_eq!(wire["fields"]["status"], json!(202));
        assert_eq!(wire["fields"]["finished"], json!(true));
        assert_eq!(wire["fields"]["httpVersion"], json!("HTTP/2"));
        assert!(wire["fields"]["note"].is_null());

        let back: DevLogEntry = serde_json::from_value(wire).unwrap();
        assert_eq!(back, entry);

        // Nested objects are rejected by DevLogFieldValue.
        let bad = json!({
            "occurredAt": "2026-12-28T01:00:00Z",
            "level": "error",
            "target": "http",
            "message": "failed",
            "fields": { "nested": { "a": 1 } }
        });
        assert!(serde_json::from_value::<ClientLogEntry>(bad).is_err());

        assert!(DevLogLevel::Error.passes_threshold(DevLogLevel::Warn));
        assert!(DevLogLevel::Warn.passes_threshold(DevLogLevel::Warn));
        assert!(!DevLogLevel::Info.passes_threshold(DevLogLevel::Warn));
    }
}
