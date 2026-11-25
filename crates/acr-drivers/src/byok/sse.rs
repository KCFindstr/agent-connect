//! Byte-safe Server-Sent Events (SSE) parser & completion verifier for OpenAI, Anthropic,
//! and Gemini REST streams (`P0.7`, `P1.11`).
//!
//! Guarantees:
//! - Buffers raw `Vec<u8>` through `\n` before UTF-8 decoding so multi-byte UTF-8 code points
//!   split across TCP/TLS chunks NEVER produce U+FFFD replacement corruption.
//! - Enforces bounded `MAX_SSE_LINE_BYTES` (256 KiB) and `MAX_SSE_EVENT_BYTES` (1 MiB) limits.
//! - Strips at most ONE optional leading ASCII space after `data:`/`event:` per WHATWG SSE.
//! - Per WHATWG SSE: an unterminated trailing event (no blank-line separator before EOF) is
//!   NEVER dispatched as complete (`finish()` returns `Err` on incomplete trailing frame, `P1.11`).
//! - Fails closed on malformed JSON inside `data:` frames AND qualifies exact vendor finish
//!   reasons (`stop`/`tool_calls`/`length`, `message_stop`, `STOP`/`MAX_TOKENS`) while mapping
//!   provider errors strictly to bounded static categories (never forwarding raw prose, `P0.7`).

use serde_json::Value;

use crate::protocol::{DriverError, DriverResult};

/// Hard cap on a single SSE line (`256 KiB`).
pub const MAX_SSE_LINE_BYTES: usize = 256 * 1024;
/// Hard cap on accumulated `data:` bytes in a single SSE event (`1 MiB`).
pub const MAX_SSE_EVENT_BYTES: usize = 1024 * 1024;

/// Provider dialect for extracting incremental text deltas and completion markers from SSE frames.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum ByokVendor {
    OpenAi,
    Anthropic,
    Gemini,
}

impl ByokVendor {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::OpenAi => "openai",
            Self::Anthropic => "anthropic",
            Self::Gemini => "gemini",
        }
    }
}

/// Complete decoded SSE event frame (terminated by a blank line).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SseEvent {
    pub event_name: Option<String>,
    pub data: String,
}

/// Semantic interpretation of a vendor SSE event (`P1.11`).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct SseParsedEvent {
    pub delta: Option<String>,
    /// Vendor terminal stop reason (e.g. Anthropic `message_delta.delta.stop_reason`, `P1.11`).
    pub stop_reason: Option<String>,
    pub is_done: bool,
    pub error_reason: Option<String>,
}

/// Byte-safe incremental SSE parser handling arbitrary chunk boundaries without UTF-8 corruption.
#[derive(Debug, Default)]
pub struct SseFrameParser {
    raw_buf: Vec<u8>,
    current_event_name: Option<String>,
    current_data_lines: Vec<String>,
    current_event_bytes: usize,
}

impl SseFrameParser {
    /// Feeds raw bytes from the HTTP response body and returns any completed SSE events.
    pub fn push_bytes(&mut self, bytes: &[u8]) -> DriverResult<Vec<SseEvent>> {
        let mut completed = Vec::new();
        for &b in bytes {
            if b == b'\n' {
                if self.raw_buf.last() == Some(&b'\r') {
                    self.raw_buf.pop();
                }
                let line = std::str::from_utf8(&self.raw_buf)
                    .map_err(|err| {
                        DriverError::Protocol(format!("invalid UTF-8 in BYOK SSE line: {err}"))
                    })?
                    .to_string();
                self.raw_buf.clear();
                self.process_line(&line, &mut completed)?;
            } else {
                if self.raw_buf.len() >= MAX_SSE_LINE_BYTES {
                    return Err(DriverError::Protocol(format!(
                        "BYOK SSE line exceeded hard cap of {MAX_SSE_LINE_BYTES} bytes"
                    )));
                }
                self.raw_buf.push(b);
            }
        }
        Ok(completed)
    }

    /// Verifies EOF landed cleanly on a complete SSE event boundary (`P1.11`).
    /// Per WHATWG SSE, any unterminated trailing line or `data:` block without a terminating
    /// blank line is rejected as a truncated stream (NEVER dispatched as complete!).
    pub fn finish(&mut self) -> DriverResult<()> {
        if !self.raw_buf.is_empty() || !self.current_data_lines.is_empty() {
            self.raw_buf.clear();
            self.current_data_lines.clear();
            self.current_event_bytes = 0;
            return Err(DriverError::Protocol(
                "BYOK SSE stream ended mid-event before blank-line terminator".to_string(),
            ));
        }
        Ok(())
    }

    fn process_line(&mut self, raw_line: &str, completed: &mut Vec<SseEvent>) -> DriverResult<()> {
        if raw_line.is_empty() {
            if !self.current_data_lines.is_empty() {
                completed.push(SseEvent {
                    event_name: self.current_event_name.take(),
                    data: self.current_data_lines.join("\n"),
                });
                self.current_data_lines.clear();
                self.current_event_bytes = 0;
            } else {
                self.current_event_name = None;
            }
            return Ok(());
        }

        // Comment line (`: keepalive`)
        if raw_line.starts_with(':') {
            return Ok(());
        }

        if let Some(rest) = raw_line.strip_prefix("event:") {
            let trimmed = strip_single_optional_space(rest);
            self.current_event_name = Some(trimmed.to_string());
            return Ok(());
        }

        if let Some(rest) = raw_line.strip_prefix("data:") {
            let payload = strip_single_optional_space(rest);
            self.current_event_bytes = self.current_event_bytes.saturating_add(payload.len() + 1);
            if self.current_event_bytes > MAX_SSE_EVENT_BYTES {
                return Err(DriverError::Protocol(format!(
                    "BYOK SSE event exceeded hard cap of {MAX_SSE_EVENT_BYTES} bytes"
                )));
            }
            self.current_data_lines.push(payload.to_string());
        }
        Ok(())
    }
}

fn strip_single_optional_space(s: &str) -> &str {
    s.strip_prefix(' ').unwrap_or(s)
}

/// Maps any provider-supplied error code/type to a fixed bounded static category (`P0.7`) so
/// arbitrary provider prose is never forwarded into diagnostics.
fn classify_sse_error_category(raw: Option<&str>) -> &'static str {
    let Some(s) = raw else {
        return "provider_error";
    };
    let lower = s.to_ascii_lowercase();
    if lower.contains("rate_limit")
        || lower.contains("overloaded")
        || lower.contains("resource_exhausted")
    {
        "rate_limited"
    } else if lower.contains("auth")
        || lower.contains("permission")
        || lower.contains("unauthenticated")
    {
        "auth_error"
    } else if lower.contains("invalid") || lower.contains("bad_request") {
        "invalid_request"
    } else {
        "provider_error"
    }
}

/// Interprets one decoded SSE event for `vendor`, strictly validating JSON payloads, qualifying
/// exact vendor terminal finish reasons, and sanitizing provider error categories (`P0.7`, `P1.11`).
pub fn parse_vendor_sse_event(vendor: ByokVendor, event: &SseEvent) -> SseParsedEvent {
    let trimmed = event.data.trim();
    if trimmed.is_empty() {
        return SseParsedEvent::default();
    }
    if vendor == ByokVendor::OpenAi && trimmed == "[DONE]" {
        return SseParsedEvent {
            delta: None,
            stop_reason: None,
            is_done: true,
            error_reason: None,
        };
    }

    // P1.11: Fail closed on malformed JSON inside `data:` frames (never silently skip!).
    let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
        return SseParsedEvent {
            delta: None,
            stop_reason: None,
            is_done: false,
            error_reason: Some(format!(
                "BYOK ({}) malformed JSON in SSE frame",
                vendor.as_str()
            )),
        };
    };

    match vendor {
        ByokVendor::OpenAi => {
            if val.get("error").is_some() {
                let raw_code = val
                    .get("error")
                    .and_then(|e| e.get("type").or_else(|| e.get("code")))
                    .and_then(Value::as_str);
                return SseParsedEvent {
                    delta: None,
                    stop_reason: None,
                    is_done: false,
                    error_reason: Some(format!(
                        "OpenAI SSE error ({})",
                        classify_sse_error_category(raw_code)
                    )),
                };
            }
            let choice = val
                .get("choices")
                .and_then(Value::as_array)
                .and_then(|c| c.first());
            let delta = choice
                .and_then(|c| c.get("delta"))
                .and_then(|d| d.get("content"))
                .and_then(Value::as_str)
                .map(String::from);
            let finish_reason = choice
                .and_then(|c| c.get("finish_reason"))
                .and_then(Value::as_str);
            match finish_reason {
                Some(r @ ("stop" | "tool_calls" | "length" | "function_call")) => SseParsedEvent {
                    delta,
                    stop_reason: Some(r.to_string()),
                    is_done: true,
                    error_reason: None,
                },
                Some(_) => SseParsedEvent {
                    delta,
                    stop_reason: None,
                    is_done: false,
                    error_reason: Some(
                        "OpenAI SSE terminated with non-success finish_reason".into(),
                    ),
                },
                None => SseParsedEvent {
                    delta,
                    stop_reason: None,
                    is_done: false,
                    error_reason: None,
                },
            }
        }
        ByokVendor::Anthropic => {
            let ev_type = event
                .event_name
                .as_deref()
                .or_else(|| val.get("type").and_then(Value::as_str))
                .unwrap_or("");
            if ev_type == "error" || val.get("type").and_then(Value::as_str) == Some("error") {
                let raw_kind = val
                    .get("error")
                    .and_then(|e| e.get("type"))
                    .and_then(Value::as_str);
                return SseParsedEvent {
                    delta: None,
                    stop_reason: None,
                    is_done: false,
                    error_reason: Some(format!(
                        "Anthropic SSE error ({})",
                        classify_sse_error_category(raw_kind)
                    )),
                };
            }
            if ev_type == "message_delta"
                || val.get("type").and_then(Value::as_str) == Some("message_delta")
            {
                let stop_reason = val
                    .get("delta")
                    .and_then(|d| d.get("stop_reason"))
                    .and_then(Value::as_str)
                    .map(String::from);
                return SseParsedEvent {
                    delta: None,
                    stop_reason,
                    is_done: false,
                    error_reason: None,
                };
            }
            if ev_type == "message_stop"
                || val.get("type").and_then(Value::as_str) == Some("message_stop")
            {
                return SseParsedEvent {
                    delta: None,
                    stop_reason: None,
                    is_done: true,
                    error_reason: None,
                };
            }
            let delta = if val.get("type").and_then(Value::as_str) == Some("content_block_delta") {
                val.get("delta")
                    .and_then(|d| d.get("text"))
                    .and_then(Value::as_str)
                    .map(String::from)
            } else {
                None
            };
            SseParsedEvent {
                delta,
                stop_reason: None,
                is_done: false,
                error_reason: None,
            }
        }
        ByokVendor::Gemini => {
            if val.get("error").is_some() {
                let raw_status = val
                    .get("error")
                    .and_then(|e| e.get("status"))
                    .and_then(Value::as_str);
                return SseParsedEvent {
                    delta: None,
                    stop_reason: None,
                    is_done: false,
                    error_reason: Some(format!(
                        "Gemini SSE error ({})",
                        classify_sse_error_category(raw_status)
                    )),
                };
            }
            let cand = val
                .get("candidates")
                .and_then(Value::as_array)
                .and_then(|c| c.first());
            let delta = cand
                .and_then(|c| c.get("content"))
                .and_then(|c| c.get("parts"))
                .and_then(Value::as_array)
                .map(|parts| {
                    parts
                        .iter()
                        .filter_map(|p| p.get("text").and_then(Value::as_str))
                        .collect::<String>()
                })
                .filter(|s| !s.is_empty());
            let finish_reason = cand
                .and_then(|c| c.get("finishReason"))
                .and_then(Value::as_str);
            match finish_reason {
                Some(r @ ("STOP" | "MAX_TOKENS")) => SseParsedEvent {
                    delta,
                    stop_reason: Some(r.to_string()),
                    is_done: true,
                    error_reason: None,
                },
                Some(_) => SseParsedEvent {
                    delta,
                    stop_reason: None,
                    is_done: false,
                    error_reason: Some(
                        "Gemini SSE terminated with non-success finishReason".into(),
                    ),
                },
                None => SseParsedEvent {
                    delta,
                    stop_reason: None,
                    is_done: false,
                    error_reason: None,
                },
            }
        }
    }
}

/// Convenience helper extracting only text delta from one raw SSE data payload.
pub fn extract_sse_text_delta(vendor: ByokVendor, data: &str) -> Option<String> {
    parse_vendor_sse_event(
        vendor,
        &SseEvent {
            event_name: None,
            data: data.to_string(),
        },
    )
    .delta
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn handles_split_multibyte_utf8_across_chunks_without_corruption() {
        let mut parser = SseFrameParser::default();
        let payload =
            "data: {\"choices\":[{\"delta\":{\"content\":\"你好🚀\"}}]}\n\ndata: [DONE]\n\n";
        let mut events = Vec::new();
        for b in payload.as_bytes() {
            events.extend(parser.push_bytes(&[*b]).unwrap());
        }
        assert!(parser.finish().is_ok());
        assert_eq!(events.len(), 2);
        let p0 = parse_vendor_sse_event(ByokVendor::OpenAi, &events[0]);
        assert_eq!(p0.delta.as_deref(), Some("你好🚀"));
        assert!(!p0.is_done);
        let p1 = parse_vendor_sse_event(ByokVendor::OpenAi, &events[1]);
        assert!(p1.is_done);
    }

    #[test]
    fn rejects_unterminated_trailing_event_and_non_success_finish_reasons() {
        let mut parser = SseFrameParser::default();
        let _ = parser
            .push_bytes(b"data: {\"choices\":[{\"delta\":{\"content\":\"cut\"}}]}\n")
            .unwrap();
        // Missing terminating blank line -> finish() MUST fail closed!
        assert!(parser.finish().is_err());

        let filtered = parse_vendor_sse_event(
            ByokVendor::OpenAi,
            &SseEvent {
                event_name: None,
                data: r#"{"choices":[{"delta":{},"finish_reason":"content_filter"}]}"#.into(),
            },
        );
        assert!(!filtered.is_done);
        assert!(filtered.error_reason.is_some());

        let safety = parse_vendor_sse_event(
            ByokVendor::Gemini,
            &SseEvent {
                event_name: None,
                data: r#"{"candidates":[{"finishReason":"SAFETY"}]}"#.into(),
            },
        );
        assert!(!safety.is_done);
        assert!(safety.error_reason.is_some());

        let malformed = parse_vendor_sse_event(
            ByokVendor::OpenAi,
            &SseEvent {
                event_name: None,
                data: "{not-json".into(),
            },
        );
        assert!(malformed.error_reason.is_some());
    }

    #[test]
    fn preserves_intentional_leading_spaces_after_single_sse_space() {
        let mut parser = SseFrameParser::default();
        let events = parser.push_bytes(b"data:     indented\n\n").unwrap();
        assert_eq!(events[0].data, "    indented");
    }

    #[test]
    fn detects_anthropic_and_gemini_completion_markers() {
        let mut parser = SseFrameParser::default();
        let evs = parser
            .push_bytes(
                b"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"text\":\"Hi\"}}\n\nevent: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
            )
            .unwrap();
        assert_eq!(evs.len(), 2);
        assert_eq!(
            parse_vendor_sse_event(ByokVendor::Anthropic, &evs[0])
                .delta
                .as_deref(),
            Some("Hi")
        );
        assert!(parse_vendor_sse_event(ByokVendor::Anthropic, &evs[1]).is_done);

        let gem = SseEvent {
            event_name: None,
            data:
                r#"{"candidates":[{"content":{"parts":[{"text":"Done"}]},"finishReason":"STOP"}]}"#
                    .to_string(),
        };
        let parsed = parse_vendor_sse_event(ByokVendor::Gemini, &gem);
        assert_eq!(parsed.delta.as_deref(), Some("Done"));
        assert!(parsed.is_done);
    }
}
