//! Daemon Command Registry Engine (§4.1–§4.4, P1-5, P1-6, G5).
//!
//! Owns:
//! - Five-class command classification (`Passthrough`, `MappedRpc`, `GuildReimplemented`, `PtyOnly`, `Blocked`)
//! - `!`-bash pre-execution & `allowed-tools` markdown scanner
//! - Reserved namespace guard (`guild`, `agc`)
//! - Human index-0 `/` parser with explicit plain-text escape (never triggered by untrusted text)
//! - UTF-16 offset completion builder
//! - Exclusive `PtyOnly` handoff lease state machine

use std::collections::HashMap;

use chrono::{Duration, Utc};

use crate::commands::{
    CommandArgSchema, CommandAvailability, CommandEntry, CommandExecClass, CommandSchedulingPolicy,
    CommandSource, CompletionCandidate, PtyHandoffState, TerminalHandoffLease,
};
use crate::domain::HarnessKind;
use crate::error::{CoreError, CoreResult, RejectionCode};
use crate::ids::SeatId;

/// Reserved host namespaces rejected if claimed by third-party plugins (§4.4).
pub const RESERVED_NAMESPACES: &[&str] = &["guild", "agc"];

/// Parses a human composer input at index 0 ONLY.
/// Returns `Some((command_token, arg_tail))` when input begins with `/` and `send_as_plain_text == false`.
/// Inter-agent messages, whiteboard posts, and repo excerpts MUST NEVER call this parser (G5).
pub fn parse_human_slash_input(input: &str, send_as_plain_text: bool) -> Option<(String, String)> {
    if send_as_plain_text || !input.starts_with('/') {
        return None;
    }
    let trimmed = input.trim_end();
    if trimmed.len() <= 1 {
        return None;
    }
    // Reject leading whitespace tricks or invisible Unicode bidi overrides.
    if trimmed.chars().any(crate::redaction::is_bidi_override) {
        return None;
    }
    let mut parts = trimmed.splitn(2, char::is_whitespace);
    let head = parts.next()?.to_string();
    let tail = parts.next().unwrap_or("").trim().to_string();

    // Alias `/g <name>` -> `/guild:<name>` (§4.4).
    if head == "/g" {
        let mut g_parts = tail.splitn(2, char::is_whitespace);
        let sub = g_parts.next().unwrap_or("");
        if sub.is_empty() {
            return None;
        }
        let rest = g_parts.next().unwrap_or("").trim().to_string();
        return Some((format!("/guild:{sub}"), rest));
    }

    Some((head, tail))
}

/// Validates that a third-party plugin does not hijack reserved `guild` or `agc` namespaces (§4.4).
pub fn validate_plugin_namespace(plugin_name: &str) -> CoreResult<()> {
    let lower = plugin_name.trim().to_ascii_lowercase();
    if RESERVED_NAMESPACES.iter().any(|&r| r == lower) {
        return Err(CoreError::rejected(
            RejectionCode::PolicyDenied,
            format!("plugin namespace `{plugin_name}` is reserved by Agent Connect"),
        ));
    }
    Ok(())
}

/// Scans Claude/skill markdown command files for `!` shell pre-execution (`!`backtick) or
/// `allowed-tools` frontmatter directives that execute before `can_use_tool` (§4.4).
pub fn scan_shell_pre_exec(markdown_content: &str) -> bool {
    if markdown_content.contains("!`") {
        return true;
    }
    for line in markdown_content.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("allowed-tools:") || trimmed.starts_with("allowed_tools:") {
            return true;
        }
        if trimmed.starts_with("! ") || trimmed.starts_with("!\t") {
            return true;
        }
    }
    false
}

/// Classifies a command into the 5-class versioned table (§4.2).
/// Unknown commands default to `Passthrough` with `unverified = true`.
pub fn classify_command(
    harness: HarnessKind,
    native_spelling: &str,
    is_terminal_slash: bool,
) -> (CommandExecClass, CommandSchedulingPolicy, bool) {
    let normalized = native_spelling.trim().trim_start_matches('/');
    if is_terminal_slash
        || matches!(
            normalized,
            "login"
                | "config"
                | "terminal-setup"
                | "ide"
                | "doctor"
                | "color"
                | "focus"
                | "reload-plugins"
        )
    {
        return (
            CommandExecClass::PtyOnly,
            CommandSchedulingPolicy::ExclusivePtyLease,
            false,
        );
    }

    if matches!(
        normalized,
        "resume" | "mcp" | "cost" | "context" | "permissions" | "clear"
    ) {
        return (
            CommandExecClass::GuildReimplemented,
            CommandSchedulingPolicy::ImmediateControl,
            false,
        );
    }

    match (harness, normalized) {
        (HarnessKind::Codex, "review" | "compact" | "model" | "fork" | "revert" | "stop") => (
            CommandExecClass::MappedRpc,
            if normalized == "stop" {
                CommandSchedulingPolicy::ImmediateControl
            } else {
                CommandSchedulingPolicy::QueueOnTurnSlot
            },
            false,
        ),
        (HarnessKind::ClaudeCode, "model" | "stop") => (
            CommandExecClass::MappedRpc,
            CommandSchedulingPolicy::ImmediateControl,
            false,
        ),
        (HarnessKind::ClaudeCode, "compact") => (
            CommandExecClass::Passthrough,
            CommandSchedulingPolicy::QueueOnTurnSlot,
            false,
        ),
        (HarnessKind::Acp, "model" | "mode" | "stop") => (
            CommandExecClass::MappedRpc,
            CommandSchedulingPolicy::ImmediateControl,
            false,
        ),
        _ => (
            CommandExecClass::Passthrough,
            CommandSchedulingPolicy::QueueOnTurnSlot,
            true,
        ),
    }
}

/// Built-in `/guild:*` host commands available on every seat (§4.4).
pub fn builtin_guild_commands() -> Vec<CommandEntry> {
    vec![
        CommandEntry {
            command_id: "guild:reward".to_string(),
            display_name: "/guild:reward".to_string(),
            native_spelling: "/guild:reward".to_string(),
            description: Some(
                "Award Guild Coins or Mana Snacks to this seat's model family".to_string(),
            ),
            source: CommandSource::Guild,
            exec_class: CommandExecClass::GuildReimplemented,
            availability: CommandAvailability::Available,
            arg_hint: Some("<amount> [note]".to_string()),
            arg_schema: CommandArgSchema::Freeform {
                hint: "<amount> [note]".to_string(),
            },
            has_shell_pre_exec: false,
            unverified: false,
            scheduling_policy: CommandSchedulingPolicy::ImmediateControl,
        },
        CommandEntry {
            command_id: "guild:whiteboard".to_string(),
            display_name: "/guild:whiteboard".to_string(),
            native_spelling: "/guild:whiteboard".to_string(),
            description: Some("Open the Project Pod's full-screen Guild Whiteboard".to_string()),
            source: CommandSource::Guild,
            exec_class: CommandExecClass::GuildReimplemented,
            availability: CommandAvailability::Available,
            arg_hint: None,
            arg_schema: CommandArgSchema::None,
            has_shell_pre_exec: false,
            unverified: false,
            scheduling_policy: CommandSchedulingPolicy::ImmediateControl,
        },
        CommandEntry {
            command_id: "guild:clear".to_string(),
            display_name: "/guild:clear".to_string(),
            native_spelling: "/clear".to_string(),
            description: Some(
                "Archive current session history in SQLite and start a fresh session".to_string(),
            ),
            source: CommandSource::Guild,
            exec_class: CommandExecClass::GuildReimplemented,
            availability: CommandAvailability::Available,
            arg_hint: None,
            arg_schema: CommandArgSchema::None,
            has_shell_pre_exec: false,
            unverified: false,
            scheduling_policy: CommandSchedulingPolicy::ImmediateControl,
        },
    ]
}

/// Computes UTF-16 code unit completion candidates matching a prefix (P1-5).
pub fn complete_entries_utf16(
    entries: &[CommandEntry],
    arg_text: &str,
    cursor_utf16: u32,
) -> Vec<CompletionCandidate> {
    let clamped_end = (cursor_utf16 as usize).min(arg_text.encode_utf16().count()) as u32;
    let needle = arg_text.trim().to_ascii_lowercase();
    entries
        .iter()
        .filter(|e| e.exec_class != CommandExecClass::Blocked)
        .filter(|e| {
            needle.is_empty()
                || e.display_name.to_ascii_lowercase().contains(&needle)
                || e.command_id.to_ascii_lowercase().contains(&needle)
        })
        .map(|e| CompletionCandidate {
            value: e.display_name.clone(),
            label: e.display_name.clone(),
            detail: e.description.clone(),
            replace_start: 0,
            replace_end: clamped_end,
        })
        .collect()
}

/// Manages exclusive `PtyOnly` session handoff leases so two writers never collide (P1-6).
#[derive(Default)]
pub struct PtyLeaseManager {
    leases: HashMap<String, TerminalHandoffLease>,
    active_by_seat: HashMap<SeatId, String>,
}

impl PtyLeaseManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn request_lease(
        &mut self,
        lease_id: String,
        seat_id: SeatId,
        command_id: String,
        same_session_supported: bool,
        ttl_seconds: i64,
    ) -> CoreResult<TerminalHandoffLease> {
        if let Some(existing_id) = self.active_by_seat.get(&seat_id) {
            if let Some(existing) = self.leases.get(existing_id) {
                if !matches!(
                    existing.state,
                    PtyHandoffState::Completed | PtyHandoffState::Aborted
                ) && existing.expires_at > Utc::now()
                {
                    return Err(CoreError::rejected(
                        RejectionCode::Conflict,
                        format!("seat `{seat_id}` already holds active PTY lease `{existing_id}`"),
                    ));
                }
            }
        }
        let lease = TerminalHandoffLease {
            lease_id: lease_id.clone(),
            seat_id: seat_id.clone(),
            command_id,
            state: PtyHandoffState::AwaitingTerminalBoundary,
            same_session_supported,
            expires_at: Utc::now() + Duration::seconds(ttl_seconds.max(30)),
        };
        self.active_by_seat.insert(seat_id, lease_id.clone());
        self.leases.insert(lease_id, lease.clone());
        Ok(lease)
    }

    pub fn transition_lease(
        &mut self,
        lease_id: &str,
        next: PtyHandoffState,
    ) -> CoreResult<TerminalHandoffLease> {
        let lease = self
            .leases
            .get_mut(lease_id)
            .ok_or_else(|| CoreError::NotFound(format!("PTY lease `{lease_id}`")))?;
        let allowed = matches!(
            (lease.state, next),
            (
                PtyHandoffState::AwaitingTerminalBoundary,
                PtyHandoffState::ReadyToAttach | PtyHandoffState::Aborted
            ) | (
                PtyHandoffState::ReadyToAttach,
                PtyHandoffState::ActivePty | PtyHandoffState::Aborted
            ) | (
                PtyHandoffState::ActivePty,
                PtyHandoffState::Reconciling | PtyHandoffState::Aborted
            ) | (
                PtyHandoffState::Reconciling,
                PtyHandoffState::Completed | PtyHandoffState::Aborted
            )
        );
        if !allowed {
            return Err(CoreError::InvalidTransition(format!(
                "invalid PTY lease transition {:?} -> {:?}",
                lease.state, next
            )));
        }
        lease.state = next;
        let updated = lease.clone();
        if matches!(next, PtyHandoffState::Completed | PtyHandoffState::Aborted) {
            self.active_by_seat.remove(&updated.seat_id);
        }
        Ok(updated)
    }
}
