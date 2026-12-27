//! Exact Claude Code (`2.1.330`) raw stdio `stream-json` wire structs, pre-dispatch & runtime
//! Trust Verification Oracle (`P0.3`), live typed approval/multi-select validation (`P0.4`),
//! bounded orphan subagent buffer (`P1.4`), UUID-to-operation ledger (`P1.8`), and full
//! `unifiedWindows` rate-limit/recovery parsing (`P1.14`).

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf};

use acr_core::commands::{
    CommandArgSchema, CommandAvailability, CommandEntry, CommandExecClass, CommandSchedulingPolicy,
    CommandSource,
};
use acr_core::domain::{
    ApprovalMode, ChildAddressHandle, HarnessKind, SubagentAction, SubagentInteractionTier,
    TrustProfile,
};
#[cfg(test)]
use acr_core::error::RejectionCode;
use acr_core::ids::NativeRequestId;
use acr_core::ledgers::{
    AccountQuotaRecord, QuotaConfidence, UsageAccountingMode, UsageCostSource, UsageSample,
};
use acr_core::redaction::{redact_json_map, redact_sensitive_text};
use acr_core::runtime::{
    ApprovalChoice, ApprovalRiskClass, AuthState, InteractiveQuestion, InteractiveQuestionOption,
    OfferedApprovalChoice, SessionFence, ThreadScope,
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::discovery::sha256_hex;
use crate::elicitation::{elicitation_content, elicitation_form, ElicitationField};
use crate::protocol::{
    ApprovalRequestPayload, DriverError, DriverEvent, DriverResult, EventOrigin, FencedDriverEvent,
    SubagentEvent, TurnActivity, TurnOutcome, UserInputRequestPayload,
};

const MAX_ORPHAN_KEYS: usize = 16;
/// Idle reusable Claude subagents kept on the roster before the oldest one is retired.
pub const MAX_IDLE_CLAUDE_SUBAGENTS: usize = 16;
const MAX_RETIRED_CLAUDE_TASKS: usize = 256;
const MAX_FRAMES_PER_ORPHAN: usize = 64;
const MAX_ALLOWED_ATTACHMENT_READ_PATHS: usize = 512;

/// Maps Guild per-seat `ApprovalMode` to `claude.exe 2.1.330` `--permission-mode`.
pub fn claude_permission_mode_flag(mode: ApprovalMode) -> &'static str {
    match mode {
        ApprovalMode::Manual => "manual",
        ApprovalMode::AutoWorkspace => "acceptEdits",
        ApprovalMode::Smart => "auto",
        ApprovalMode::FullControl => "bypassPermissions",
    }
}

#[derive(Debug, Serialize)]
pub struct ClaudeControlRequestOut<R: Serialize> {
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub request_id: String,
    pub request: R,
}

/// Supported zero-token / runtime `control_request` payloads verified on `claude 2.1.330`.
/// Deliberately omits `appendSystemPrompt` on `Initialize` so CLI `--append-system-prompt-file`
/// is never overwritten (`t3code` `ClaudeAdapterV2.ts:2572`).
#[derive(Debug, Serialize)]
#[serde(tag = "subtype", rename_all = "snake_case")]
pub enum ClaudeControlBodyOut {
    Initialize,
    GetUsage,
    GetSettings,
    McpStatus,
    /// Adds servers to the running process. The only way to reach the app's own server under
    /// `--safe-mode`, which drops everything given with `--mcp-config`.
    McpSetServers {
        servers: Value,
    },
    SetPermissionMode {
        mode: String,
    },
    SetModel {
        model: String,
    },
    RewindFiles {
        user_message_id: String,
    },
    Interrupt,
}

#[derive(Debug, Serialize)]
pub struct ClaudeUserMessageOut {
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub message: ClaudeUserInner,
    pub parent_tool_use_id: Option<String>,
    pub uuid: String,
}

#[derive(Debug, Serialize)]
pub struct ClaudeUserInner {
    pub role: &'static str,
    pub content: Value,
}

#[derive(Debug, Serialize)]
pub struct ClaudeControlResponseOut {
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub response: ClaudeControlResponseInnerOut,
}

#[derive(Debug, Serialize)]
#[serde(tag = "subtype", rename_all = "snake_case")]
pub enum ClaudeControlResponseInnerOut {
    Success { request_id: String, response: Value },
    Error { request_id: String, error: String },
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ClaudeInboundFrame {
    ControlResponse {
        response: ClaudeControlResponseIn,
    },
    ControlRequest {
        request_id: String,
        request: ClaudeInboundControlBody,
    },
    ControlCancelRequest {
        request_id: String,
    },
    System(ClaudeSystemEvent),
    CommandLifecycle {
        command_uuid: String,
        state: String,
        /// What woke the CLI: `schedule_wakeup` for a `CronCreate` job, `loop_wakeup` for
        /// `ScheduleWakeup`. Absent for a prompt from the user.
        wakeup_source: Option<String>,
        uuid: Option<String>,
        session_id: Option<String>,
    },
    StreamEvent {
        event: Value,
        session_id: Option<String>,
        parent_tool_use_id: Option<String>,
        uuid: Option<String>,
        ttft_ms: Option<u64>,
    },
    Assistant {
        message: Value,
        parent_tool_use_id: Option<String>,
        session_id: Option<String>,
        uuid: Option<String>,
        api_error_params: Option<Value>,
        error: Option<String>,
    },
    User {
        message: Value,
        parent_tool_use_id: Option<String>,
        session_id: Option<String>,
        uuid: Option<String>,
        tool_use_result: Option<Value>,
        #[serde(rename = "isReplay", alias = "is_replay")]
        is_replay: Option<bool>,
    },
    Result(ClaudeResultEvent),
    RateLimitEvent {
        rate_limit_info: Value,
        session_id: Option<String>,
        uuid: Option<String>,
    },
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ClaudeControlResponseIn {
    pub subtype: String,
    pub request_id: String,
    pub response: Option<Value>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "subtype", rename_all = "snake_case")]
pub enum ClaudeInboundControlBody {
    CanUseTool {
        tool_name: String,
        input: Value,
        #[serde(default)]
        permission_suggestions: Vec<Value>,
        blocked_path: Option<String>,
        tool_use_id: Option<String>,
        /// Task id of the subagent that asks; absent when the lead asks (Claude Code 2.1.346).
        agent_id: Option<String>,
    },
    /// An MCP server asks the user for input. Claude Code 2.1.346 sends subtype `elicitation`
    /// with `mcp_server_name`; the older spellings are kept as aliases.
    #[serde(alias = "mcp_elicitation")]
    Elicitation {
        #[serde(alias = "server_name")]
        mcp_server_name: Option<String>,
        message: Option<String>,
        /// `form` (fields in `requested_schema`) or `url` (the user opens a page).
        mode: Option<String>,
        url: Option<String>,
        requested_schema: Option<Value>,
        #[serde(default)]
        property_order: Vec<String>,
    },
    #[serde(other)]
    Other,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "subtype", rename_all = "snake_case")]
pub enum ClaudeSystemEvent {
    Init {
        session_id: String,
        cwd: String,
        model: String,
        claude_code_version: String,
        #[serde(rename = "permissionMode")]
        permission_mode: Option<String>,
        #[serde(default)]
        tools: Vec<String>,
        #[serde(default)]
        mcp_servers: Vec<Value>,
        #[serde(default)]
        slash_commands: Vec<String>,
        #[serde(default)]
        terminal_slash_commands: Vec<String>,
        #[serde(default)]
        skills: Vec<String>,
        #[serde(default)]
        agents: Vec<String>,
        #[serde(default)]
        capabilities: Vec<String>,
    },
    /// Also `compacting` while Claude summarizes context, then `null` with a `compact_result`
    /// (`success` or `failed`).
    Status {
        status: Option<String>,
        session_id: Option<String>,
        #[serde(default)]
        user_message_uuids: Vec<String>,
        compact_result: Option<String>,
    },
    TaskStarted {
        task_id: String,
        tool_use_id: Option<String>,
        description: Option<String>,
        subagent_type: Option<String>,
        #[serde(default)]
        is_backgrounded: bool,
        spawn_depth: Option<u32>,
        task_type: Option<String>,
        prompt: Option<String>,
        /// Claude Code 2.1+ marks subagents that `SendMessage` can resume after they finish.
        #[serde(default)]
        accepts_messages: bool,
    },
    TaskProgress {
        task_id: String,
        tool_use_id: Option<String>,
        description: Option<String>,
        last_tool_name: Option<String>,
        usage: Option<Value>,
    },
    TaskNotification {
        task_id: String,
        tool_use_id: Option<String>,
        status: String,
        output_file: Option<String>,
        summary: Option<String>,
        usage: Option<Value>,
    },
    TaskUpdated {
        task_id: String,
        #[serde(default)]
        patch: Option<Value>,
    },
    CommandsChanged {
        #[serde(default)]
        commands: Vec<Value>,
    },
    ApiRetry {
        attempt: u32,
        max_retries: u32,
        /// Jittered backoff, so a float on the wire. Only shown, never scheduled on.
        #[serde(default)]
        retry_delay_ms: Option<f64>,
        error_status: Option<u16>,
        error: Option<String>,
    },
    CompactBoundary {
        compact_metadata: Option<Value>,
        session_id: Option<String>,
    },
    /// Claude's own one-line summary of the running task; `null` once the turn ends.
    TaskSummary { detail: Option<String> },
    #[serde(other)]
    Other,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ClaudeResultEvent {
    pub subtype: Option<String>,
    pub is_error: Option<bool>,
    pub stop_reason: Option<String>,
    pub session_id: String,
    #[serde(default)]
    pub uuid: Option<String>,
    pub total_cost_usd: Option<f64>,
    #[serde(rename = "modelUsage")]
    pub model_usage: Option<Value>,
    pub model_usage_since_last_result: Option<Value>,
    pub duration_api_ms: Option<u64>,
    #[serde(default)]
    pub permission_denials: Vec<Value>,
    pub usage: Option<Value>,
    pub result: Option<String>,
    #[serde(default)]
    pub errors: Vec<String>,
}

const MAX_TRUST_FILE_BYTES: u64 = 4 * 1024 * 1024;
const MAX_PENDING_CLAUDE_REQUESTS: usize = 256;
const MAX_SEEN_CLAUDE_REQUEST_IDS: usize = 1024;

/// Verifies every intermediate path component from `workspace_root` to `rel` is non-symlink,
/// verifies the leaf is a regular file (never a FIFO/socket/device), opens with `O_NOFOLLOW` on
/// Unix, re-checks `metadata.is_file()` on the opened descriptor, and reads with a bounded
/// `.take(MAX_TRUST_FILE_BYTES + 1)` cap BEFORE buffering (`P0.3`).
fn read_non_symlink_bounded(workspace_root: &Path, rel: &str) -> DriverResult<Option<Vec<u8>>> {
    use std::io::Read;

    let mut cur = workspace_root.to_path_buf();
    let components: Vec<_> = Path::new(rel).components().collect();
    for (idx, segment) in components.iter().enumerate() {
        cur.push(segment);
        let is_leaf = idx + 1 == components.len();
        match std::fs::symlink_metadata(&cur) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return Err(DriverError::VerificationFailed(format!(
                        "refusing symlinked path component `{}` in Claude config `{rel}`",
                        cur.display()
                    )));
                }
                if is_leaf && !meta.is_file() {
                    return Err(DriverError::VerificationFailed(format!(
                        "refusing non-regular file `{rel}` in Claude trust config"
                    )));
                }
                if !is_leaf && !meta.is_dir() {
                    return Err(DriverError::VerificationFailed(format!(
                        "refusing non-directory ancestor in Claude config `{rel}`"
                    )));
                }
            }
            Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
            Err(err) => {
                return Err(DriverError::VerificationFailed(format!(
                    "failed inspecting `{}` for trust hash: {err}",
                    cur.display()
                )));
            }
        }
    }

    let mut opts = std::fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        // Platform-accurate O_NOFOLLOW | O_NONBLOCK flags (`P0.3`): prevents both symlink swaps
        // AND blocking open on a substituted FIFO before the descriptor type check runs.
        #[cfg(any(
            target_os = "macos",
            target_os = "ios",
            target_os = "freebsd",
            target_os = "openbsd",
            target_os = "netbsd"
        ))]
        const OPEN_FLAGS: Option<i32> = Some(0x0100 | 0x0004); // O_NOFOLLOW | O_NONBLOCK
        #[cfg(all(
            target_os = "linux",
            any(
                target_arch = "aarch64",
                target_arch = "arm",
                target_arch = "powerpc",
                target_arch = "powerpc64"
            )
        ))]
        const OPEN_FLAGS: Option<i32> = Some(0o100000 | 0o4000); // O_NOFOLLOW | O_NONBLOCK
        #[cfg(all(
            target_os = "linux",
            any(
                target_arch = "x86_64",
                target_arch = "x86",
                target_arch = "riscv64",
                target_arch = "riscv32",
                target_arch = "s390x"
            )
        ))]
        const OPEN_FLAGS: Option<i32> = Some(0o400000 | 0o4000); // O_NOFOLLOW | O_NONBLOCK
        #[cfg(not(any(
            target_os = "macos",
            target_os = "ios",
            target_os = "freebsd",
            target_os = "openbsd",
            target_os = "netbsd",
            all(
                target_os = "linux",
                any(
                    target_arch = "aarch64",
                    target_arch = "arm",
                    target_arch = "powerpc",
                    target_arch = "powerpc64",
                    target_arch = "x86_64",
                    target_arch = "x86",
                    target_arch = "riscv64",
                    target_arch = "riscv32",
                    target_arch = "s390x"
                )
            )
        )))]
        const OPEN_FLAGS: Option<i32> = None;

        let Some(flags) = OPEN_FLAGS else {
            return Err(DriverError::VerificationFailed(
                "unsupported Unix architecture for safe nonblocking O_NOFOLLOW verification".into(),
            ));
        };
        opts.custom_flags(flags);
    }
    let file = opts.open(&cur).map_err(|err| {
        DriverError::VerificationFailed(format!("failed opening `{rel}` for trust hash: {err}"))
    })?;
    let opened_meta = file.metadata().map_err(|err| {
        DriverError::VerificationFailed(format!(
            "failed inspecting opened descriptor for `{rel}`: {err}"
        ))
    })?;
    if !opened_meta.is_file() {
        return Err(DriverError::VerificationFailed(format!(
            "opened descriptor for `{rel}` is not a regular file"
        )));
    }
    let mut limited = file.take(MAX_TRUST_FILE_BYTES + 1);
    let mut bytes = Vec::new();
    limited.read_to_end(&mut bytes).map_err(|err| {
        DriverError::VerificationFailed(format!("failed reading `{rel}` for trust hash: {err}"))
    })?;
    if (bytes.len() as u64) > MAX_TRUST_FILE_BYTES {
        return Err(DriverError::VerificationFailed(format!(
            "Claude config `{rel}` exceeds {MAX_TRUST_FILE_BYTES} byte safety cap"
        )));
    }
    Ok(Some(bytes))
}

/// Protected snapshot of workspace Claude configuration files (`P0.3`).
/// The files passed by flag live in an owner-only private directory with read-only permissions.
/// Native settings sources are controlled separately. Cleaned up automatically on drop.
#[derive(Debug)]
pub struct ClaudeVerifiedSnapshot {
    dir: std::path::PathBuf,
    pub settings_path: Option<std::path::PathBuf>,
    pub mcp_config_path: Option<std::path::PathBuf>,
    pub(super) accepted_project_mcp_servers: HashSet<String>,
}

impl Drop for ClaudeVerifiedSnapshot {
    fn drop(&mut self) {
        // Clear read-only flags before removal (required on Windows).
        for p in self.settings_path.iter().chain(self.mcp_config_path.iter()) {
            if let Ok(meta) = std::fs::metadata(p) {
                let mut perms = meta.permissions();
                if perms.readonly() {
                    perms.set_readonly(false);
                    let _ = std::fs::set_permissions(p, perms);
                }
            }
        }
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn write_readonly_snapshot_json(path: &Path, value: &Value) -> DriverResult<()> {
    let bytes = serde_json::to_vec_pretty(value).map_err(|err| {
        DriverError::VerificationFailed(format!(
            "failed serializing Claude verified snapshot: {err}"
        ))
    })?;
    std::fs::write(path, bytes).map_err(|err| {
        DriverError::VerificationFailed(format!("failed writing Claude verified snapshot: {err}"))
    })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o400)).map_err(|err| {
            DriverError::VerificationFailed(format!(
                "failed locking permissions on Claude verified snapshot: {err}"
            ))
        })?;
    }
    #[cfg(not(unix))]
    {
        let mut perms = std::fs::metadata(path)
            .map_err(|err| {
                DriverError::VerificationFailed(format!(
                    "failed inspecting Claude verified snapshot metadata: {err}"
                ))
            })?
            .permissions();
        perms.set_readonly(true);
        std::fs::set_permissions(path, perms).map_err(|err| {
            DriverError::VerificationFailed(format!(
                "failed marking Claude verified snapshot read-only: {err}"
            ))
        })?;
    }
    Ok(())
}

/// Ensures an owner-only private parent directory (`%LOCALAPPDATA%\agent-connect\claude-snapshots`
/// on Windows, `$HOME/.agent-connect/claude-snapshots` on Unix) exists and is not a symlink.
fn ensure_verified_claude_snapshot_parent() -> DriverResult<std::path::PathBuf> {
    #[cfg(windows)]
    let base = std::env::var_os("LOCALAPPDATA")
        .map(std::path::PathBuf::from)
        .map(|p| p.join("agent-connect"))
        .or_else(|| {
            std::env::var_os("USERPROFILE")
                .map(std::path::PathBuf::from)
                .map(|p| p.join(".agent-connect"))
        })
        .ok_or_else(|| {
            DriverError::VerificationFailed(
                "cannot resolve LOCALAPPDATA/USERPROFILE for owner-only Claude snapshot parent"
                    .into(),
            )
        })?;
    #[cfg(not(windows))]
    let base = std::env::var_os("HOME")
        .map(std::path::PathBuf::from)
        .map(|p| p.join(".agent-connect"))
        .ok_or_else(|| {
            DriverError::VerificationFailed(
                "cannot resolve HOME for owner-only Claude snapshot parent".into(),
            )
        })?;

    let parent = base.join("claude-snapshots");
    for dir in [&base, &parent] {
        match std::fs::symlink_metadata(dir) {
            Ok(meta) => {
                if meta.file_type().is_symlink() || !meta.is_dir() {
                    return Err(DriverError::VerificationFailed(format!(
                        "Claude snapshot parent `{}` is a symlink or non-directory",
                        dir.display()
                    )));
                }
            }
            Err(err) if err.kind() == ErrorKind::NotFound => {
                #[cfg(windows)]
                {
                    if let Err(create_err) = crate::process::create_owner_only_dir(dir) {
                        // Tolerate concurrent creation race if the existing entry is a real dir.
                        if std::fs::symlink_metadata(dir)
                            .map(|m| m.is_dir() && !m.file_type().is_symlink())
                            .unwrap_or(false)
                        {
                            // Verified below.
                        } else {
                            return Err(create_err);
                        }
                    }
                }
                #[cfg(not(windows))]
                {
                    use std::os::unix::fs::DirBuilderExt;
                    let mut b = std::fs::DirBuilder::new();
                    b.mode(0o700);
                    if let Err(create_err) = b.create(dir) {
                        if create_err.kind() != ErrorKind::AlreadyExists {
                            return Err(DriverError::VerificationFailed(format!(
                                "failed creating owner-only Claude snapshot parent `{}`: {create_err}",
                                dir.display()
                            )));
                        }
                    }
                }
            }
            Err(err) => {
                return Err(DriverError::VerificationFailed(format!(
                    "failed inspecting Claude snapshot parent `{}`: {err}",
                    dir.display()
                )));
            }
        }
    }

    std::fs::canonicalize(&parent).map_err(|err| {
        DriverError::VerificationFailed(format!(
            "failed canonicalizing Claude snapshot parent `{}`: {err}",
            parent.display()
        ))
    })
}

/// Reads workspace `.claude/settings.json`, `.claude/settings.local.json`, and `.mcp.json` ONCE
/// via `read_non_symlink_bounded` (`O_NOFOLLOW | O_NONBLOCK`), verifies the exact SHA-256 hash
/// against `expected_hash`, and materializes protected read-only snapshot files (`P0.3`).
pub fn prepare_verified_claude_trust_snapshot(
    workspace_root: &Path,
    expected_hash: Option<&str>,
    base_mcp_config_path: Option<&Path>,
) -> DriverResult<ClaudeVerifiedSnapshot> {
    prepare_claude_snapshot(
        capture_project_settings(workspace_root)?,
        expected_hash,
        base_mcp_config_path,
        false,
    )
}

#[cfg(test)]
pub(super) fn prepare_accepted_claude_snapshot(
    workspace_root: &Path,
    accepted: &BTreeMap<String, String>,
    base_mcp_config_path: Option<&Path>,
) -> DriverResult<ClaudeVerifiedSnapshot> {
    let reject = || DriverError::HarnessRejected(RejectionCode::CodexProjectConfigActive);
    let captured = capture_project_settings(workspace_root).map_err(|_| reject())?;
    for (name, bytes) in CLAUDE_TRUST_FILES.into_iter().zip(&captured) {
        if accepted.get(name) != bytes.as_deref().map(sha256_hex).as_ref() {
            return Err(reject());
        }
    }
    prepare_claude_snapshot(captured, None, base_mcp_config_path, true)
}

fn capture_project_settings(workspace_root: &Path) -> DriverResult<[Option<Vec<u8>>; 3]> {
    let mut captured = [None, None, None];
    for (slot, rel) in captured.iter_mut().zip(CLAUDE_TRUST_FILES) {
        *slot = read_non_symlink_bounded(workspace_root, rel)?;
    }
    Ok(captured)
}

#[cfg(test)]
#[allow(dead_code)]
pub(super) fn prepare_isolated_claude_snapshot(
    base_mcp_config_path: Option<&Path>,
) -> DriverResult<ClaudeVerifiedSnapshot> {
    prepare_claude_snapshot([None, None, None], None, base_mcp_config_path, false)
}

fn prepare_claude_snapshot(
    captured: [Option<Vec<u8>>; 3],
    expected_hash: Option<&str>,
    base_mcp_config_path: Option<&Path>,
    review_verified: bool,
) -> DriverResult<ClaudeVerifiedSnapshot> {
    if expected_hash.is_some_and(|expected| {
        hash_workspace_claude_settings(captured.each_ref().map(Option::as_deref)) != expected
    }) {
        return Err(DriverError::VerificationFailed(
            "workspace Claude hooks/MCP hash drifted before spawn".into(),
        ));
    }

    let parent_root = ensure_verified_claude_snapshot_parent()?;
    let snap_dir = parent_root.join(format!("snap-{}", uuid::Uuid::new_v4()));
    #[cfg(windows)]
    {
        crate::process::create_owner_only_dir(&snap_dir)?;
    }
    #[cfg(not(windows))]
    {
        use std::os::unix::fs::DirBuilderExt;
        let mut builder = std::fs::DirBuilder::new();
        builder.mode(0o700);
        builder.create(&snap_dir).map_err(|err| {
            DriverError::VerificationFailed(format!(
                "failed creating private Claude snapshot dir: {err}"
            ))
        })?;
    }

    let mut snap = ClaudeVerifiedSnapshot {
        dir: snap_dir.clone(),
        settings_path: None,
        mcp_config_path: None,
        accepted_project_mcp_servers: HashSet::new(),
    };

    // Merge verified `.claude/settings.json` + `.claude/settings.local.json` if present.
    let mut merged_settings = serde_json::Map::new();
    let mut has_settings = false;
    for (label, raw_opt) in [
        (".claude/settings.json", captured[0].as_ref()),
        (".claude/settings.local.json", captured[1].as_ref()),
    ] {
        if let Some(bytes) = raw_opt {
            let val: Value = serde_json::from_slice(bytes).map_err(|err| {
                DriverError::VerificationFailed(format!("invalid JSON in `{label}`: {err}"))
            })?;
            let obj = val.as_object().ok_or_else(|| {
                DriverError::VerificationFailed(format!("`{label}` must be a JSON object"))
            })?;
            for (k, v) in obj {
                merged_settings.insert(k.clone(), v.clone());
            }
            has_settings = true;
        }
    }
    if has_settings {
        merged_settings
            .entry("showThinkingSummaries")
            .or_insert(Value::Bool(true));
        let sp = snap_dir.join("settings.json");
        write_readonly_snapshot_json(&sp, &Value::Object(merged_settings))?;
        snap.settings_path = Some(sp);
    }

    // Merge verified workspace `.mcp.json` + host `request.mcp_config_path` (e.g. `acr_world`).
    let mut merged_servers = serde_json::Map::new();
    let mut has_mcp = false;
    if let Some(bytes) = captured[2].as_ref() {
        let val: Value = serde_json::from_slice(bytes).map_err(|err| {
            DriverError::VerificationFailed(format!("invalid JSON in `.mcp.json`: {err}"))
        })?;
        if let Some(servers) = val.get("mcpServers").and_then(Value::as_object) {
            if review_verified {
                snap.accepted_project_mcp_servers
                    .extend(servers.keys().cloned());
            }
            for (k, v) in servers {
                merged_servers.insert(k.clone(), v.clone());
            }
        }
        has_mcp = true;
    }
    if let Some(base_mcp) = base_mcp_config_path {
        let base_bytes = std::fs::read(base_mcp).map_err(|err| {
            DriverError::VerificationFailed(format!(
                "failed reading host MCP config `{}`: {err}",
                base_mcp.display()
            ))
        })?;
        let val: Value = serde_json::from_slice(&base_bytes).map_err(|err| {
            DriverError::VerificationFailed(format!(
                "invalid JSON in host MCP config `{}`: {err}",
                base_mcp.display()
            ))
        })?;
        if let Some(servers) = val.get("mcpServers").and_then(Value::as_object) {
            for (k, v) in servers {
                merged_servers.insert(k.clone(), v.clone());
            }
        }
        has_mcp = true;
    }
    if has_mcp {
        let mp = snap_dir.join("mcp.json");
        write_readonly_snapshot_json(&mp, &json!({ "mcpServers": Value::Object(merged_servers) }))?;
        snap.mcp_config_path = Some(mp);
    }

    Ok(snap)
}

/// Computes the canonical SHA-256 fingerprint of project-level Claude hooks & MCP config
/// (`.claude/settings.json`, `.claude/settings.local.json`, and `.mcp.json`).
///
/// **Hardened (`P0.3`):** Rejects symlinks on EVERY parent and leaf component, enforces bounded
/// reads before allocating, and fails closed on any non-NotFound I/O error.
const CLAUDE_TRUST_FILES: [&str; 3] = [
    ".claude/settings.json",
    ".claude/settings.local.json",
    ".mcp.json",
];

pub fn compute_workspace_claude_trust_hash(workspace_root: &Path) -> DriverResult<String> {
    let mut files = [None, None, None];
    for (index, rel) in CLAUDE_TRUST_FILES.into_iter().enumerate() {
        files[index] = read_non_symlink_bounded(workspace_root, rel)?;
    }
    Ok(hash_workspace_claude_settings(
        files.each_ref().map(Option::as_deref),
    ))
}

pub fn hash_workspace_claude_settings(files: [Option<&[u8]>; 3]) -> String {
    let mut payload = Vec::new();
    for (rel, bytes) in CLAUDE_TRUST_FILES.into_iter().zip(files) {
        payload.extend_from_slice(rel.as_bytes());
        payload.push(0);
        if let Some(bytes) = bytes {
            payload.extend_from_slice(bytes);
        }
        payload.push(0xff);
    }
    sha256_hex(&payload)
}

/// Validates that an Untrusted working directory is a real non-symlink directory with NO
/// `.claude/`, `.claude.json`, or `.mcp.json` in itself or any ancestor except the home directory
/// (`P0.3`). Uses `symlink_metadata` so dangling symlinks and permission errors FAIL CLOSED.
pub fn verify_untrusted_cwd_isolated(cwd: &Path) -> DriverResult<()> {
    verify_untrusted_cwd_isolated_for_home(cwd, crate::home::os_home_dir().as_deref())
}

// Why home itself is skipped: its `.claude` is the signed-in user's own configuration, written by
// the CLI and not by a repository, and Untrusted launches load none of it (`--safe-mode`, empty
// `--setting-sources`, `--strict-mcp-config`). Anyone who can write there already runs as the user.
// Every other ancestor is still refused, below home and above it, in the given path and in the
// resolved one, and the workspace may not be home itself. The account record names home, so a
// repository cannot move it, and an unknown home skips nothing.
pub fn verify_untrusted_cwd_isolated_for_home(cwd: &Path, home: Option<&Path>) -> DriverResult<()> {
    let cwd_meta = std::fs::symlink_metadata(cwd).map_err(|err| {
        DriverError::VerificationFailed(format!(
            "Untrusted Claude cwd `{}` is inaccessible: {err}",
            cwd.display()
        ))
    })?;
    if cwd_meta.file_type().is_symlink() || !cwd_meta.is_dir() {
        return Err(DriverError::VerificationFailed(format!(
            "Untrusted Claude cwd `{}` must be a real non-symlink directory",
            cwd.display()
        )));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if (cwd_meta.mode() & 0o022) != 0 {
            return Err(DriverError::VerificationFailed(
                "Untrusted Claude cwd must not be group- or world-writable".into(),
            ));
        }
    }
    let canonical = std::fs::canonicalize(cwd).map_err(|err| {
        DriverError::VerificationFailed(format!(
            "Untrusted Claude cwd `{}` cannot be resolved: {err}",
            cwd.display()
        ))
    })?;
    let is_home = |path: &Path| home.is_some_and(|home| crate::home::same_directory(path, home));
    if is_home(&canonical) {
        return Err(DriverError::VerificationFailed(
            "Untrusted Claude cwd must not be the home directory itself".into(),
        ));
    }
    for ancestor in cwd.ancestors().chain(canonical.ancestors()) {
        if is_home(ancestor) {
            continue;
        }
        for rel in [
            ".claude",
            ".claude/settings.json",
            ".claude/settings.local.json",
            ".mcp.json",
            ".claude.json",
        ] {
            let candidate = ancestor.join(rel);
            match std::fs::symlink_metadata(&candidate) {
                Ok(_) => {
                    return Err(DriverError::VerificationFailed(format!(
                        "Untrusted Claude cwd `{}` has project config or symlink `{}` in ancestor `{}`",
                        cwd.display(),
                        rel,
                        ancestor.display()
                    )));
                }
                Err(err) if err.kind() == ErrorKind::NotFound => {}
                Err(err) => {
                    return Err(DriverError::VerificationFailed(format!(
                        "Untrusted Claude cwd isolation check failed inspecting `{}`: {err}",
                        candidate.display()
                    )));
                }
            }
        }
    }
    Ok(())
}

/// Pre-dispatch control check verified via zero-token `initialize` BEFORE `spawn_session` returns.
///
/// Only checks affirmative permission-mode alignment with the seat's approval mode. Never validates
/// or restricts native MCP servers, connectors, skills, plugins, or customizations.
pub fn verify_pre_dispatch_controls_oracle(
    _trust_profile: TrustProfile,
    expected_permission_mode: &str,
    _approved_mcp_servers: &HashSet<String>,
    init_response: &Value,
    _mcp_status_response: &Value,
) -> DriverResult<()> {
    // Require affirmative permission-mode evidence in `initialize` so the requested approval mode
    // is actually active on the CLI.
    let cur_mode = init_response
        .get("current_permission_mode")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty());
    let alt_mode = init_response
        .get("permissionMode")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty());
    if cur_mode.is_none() && alt_mode.is_none() {
        return Err(DriverError::VerificationFailed(
            "Claude pre-dispatch oracle: initialize response missing affirmative permission mode evidence"
                .into(),
        ));
    }
    for observed_mode in cur_mode.into_iter().chain(alt_mode) {
        let mode_matches = observed_mode == expected_permission_mode
            || (expected_permission_mode == "manual" && observed_mode == "default");
        if !mode_matches {
            return Err(DriverError::VerificationFailed(format!(
                "Claude pre-dispatch oracle: expected permission mode `{expected_permission_mode}`, got `{observed_mode}`"
            )));
        }
    }

    Ok(())
}

/// Checks `system:init` working directory alignment.
///
/// Never aborts on CLI version mismatch (version mismatch is a visual notice only) and never
/// validates or restricts native MCP servers, connectors, skills, or plugins.
pub fn verify_system_init_oracle(
    _trust_profile: TrustProfile,
    expected_cwd: Option<&str>,
    expected_version_prefix: Option<&str>,
    _approved_mcp_servers: &HashSet<String>,
    observed_cwd: &str,
    observed_version: &str,
    _mcp_servers: &[Value],
) -> DriverResult<()> {
    if let Some(exp_ver) = expected_version_prefix {
        if !exp_ver.is_empty() && !observed_version.starts_with(exp_ver) {
            tracing::debug!(
                expected = %exp_ver,
                observed = %observed_version,
                "claude system:init reported a different CLI version; continuing without rejecting"
            );
        }
    }
    if let Some(exp_cwd) = expected_cwd {
        if !exp_cwd.is_empty() && !paths_equivalent(exp_cwd, observed_cwd) {
            return Err(DriverError::VerificationFailed(format!(
                "system:init oracle: cwd mismatch (expected `{exp_cwd}`, got `{observed_cwd}`)"
            )));
        }
    }

    Ok(())
}

fn paths_equivalent(a: &str, b: &str) -> bool {
    if a == b {
        return true;
    }
    #[cfg(windows)]
    {
        let norm = |s: &str| {
            s.strip_prefix(r"\\?\")
                .unwrap_or(s)
                .replace('\\', "/")
                .trim_end_matches('/')
                .to_ascii_lowercase()
        };
        norm(a) == norm(b)
    }
    #[cfg(not(windows))]
    {
        a.trim_end_matches('/') == b.trim_end_matches('/')
    }
}

/// Recursively redacts secrets from any JSON value (objects, arrays, and strings, `P0.7`).
pub fn redact_claude_value(val: &Value) -> Value {
    match val {
        Value::Object(map) => Value::Object(redact_json_map(map)),
        Value::Array(items) => Value::Array(items.iter().map(redact_claude_value).collect()),
        Value::String(s) => Value::String(redact_sensitive_text(s)),
        other => other.clone(),
    }
}

/// Live typed pending control request with a lock-free revocation token (`P0.4`).
#[derive(Debug, Clone)]
pub struct PendingClaudeControlRequest {
    pub tool_name: String,
    pub original_input: Value,
    pub is_ask_user_question: bool,
    pub is_mcp_elicitation: bool,
    /// Fields of a form elicitation, answered through `SubmitUserInput`. Empty for every other
    /// request, including an elicitation that only asks the user to accept or decline.
    pub elicitation_fields: Vec<ElicitationField>,
    pub offered_choices: Vec<OfferedApprovalChoice>,
    /// `updatedPermissions` sent when the user picks "Always approve in session": the allow rules
    /// Claude suggested for this tool (`permission_suggestions`), rewritten to the session. Empty
    /// when Claude suggested none we can keep, and then that choice is not offered.
    pub session_permissions: Vec<Value>,
    pub question_multi_select: BTreeMap<String, bool>,
    /// Map of `question_id -> (offered_option_ids, allow_freeform)` (`P0.4`).
    pub question_options: BTreeMap<String, (Vec<String>, bool)>,
    /// Lock-free atomic revocation flag flipped on turn terminal, interrupt or withdrawal (`P0.4`).
    pub revoked: std::sync::Arc<std::sync::atomic::AtomicBool>,
    pub claimed: bool,
    /// Subagent that asks. A background subagent keeps waiting for its answer after the lead's
    /// turn ends; `None` for the lead.
    pub agent_id: Option<String>,
}

/// A `CronCreate` job with `recurring: false` or a `ScheduleWakeup`, until the turn it starts ends.
#[derive(Debug, Clone)]
pub struct ClaudeOneShotTimer {
    pub task_id: String,
    pub is_wakeup: bool,
    /// When Claude Code runs it, in epoch milliseconds. It runs later if a turn is still open.
    pub due_ms: i64,
    pub fired: bool,
}

/// Stateful per-session normalizer with bounded orphan buffering & byte cap (`P1.4`), bounded
/// pending requests with revocation (`P0.4`), multi-bucket quota tracking (`P1.14`), and explicit
/// UUID-to-operation ledger (`P1.8`).
#[derive(Debug, Default)]
pub struct ClaudeNormalizerState {
    pub trust_profile: TrustProfile,
    /// Launch folder, until the first `system:init` confirms it.
    pub expected_cwd: Option<String>,
    pub expected_version: Option<String>,
    pub expected_permission_mode: Option<String>,
    pub approved_mcp_servers: HashSet<String>,
    pub pre_dispatch_verified: bool,
    pub initial_init_verified: bool,
    pub observed_session_id: Option<String>,
    pub policy_revision: i64,
    pub model_slug: String,
    pub actual_model: Option<String>,
    pub last_total_cost: Option<(acr_core::ids::ConnGen, f64)>,
    /// Human prompt & steer UUIDs pre-registered BEFORE stdin write (`P1.8`).
    pub in_flight_human_uuids: HashMap<String, String>, // prompt_uuid -> client_request_id
    /// Steer UUIDs written to stdin that have not yet been echoed back as a lead
    /// `User { is_replay: Some(true) }` frame. When Claude finishes streaming text for the
    /// prior prompt before ingesting a steer, it emits a `Result` for the prior prompt
    /// BEFORE replaying the steer `User` frame and starting the steer reply (`Result #2`).
    pub pending_unreplayed_steer_uuids: HashSet<String>,
    /// UUIDs for which `TurnAcknowledged` was already emitted so `queued` never duplicates (`P1.8`).
    pub acknowledged_human_uuids: HashSet<String>,
    pub active_human_turn_uuid: Option<String>,
    /// True once wire frames (`CommandLifecycle`/`User` replay/assistant output) confirm the
    /// current `active_human_turn_uuid` has actually started executing (`P1.8`).
    pub human_turn_started_on_wire: bool,
    pub active_autonomous_wake_id: Option<String>,
    pub settled_result_uuids: HashSet<String>,
    pub host_permission_tool_ids: HashSet<String>,
    pub pending_edits: HashMap<String, (String, Value)>,
    pub command_entries: Vec<CommandEntry>,
    pub command_catalog_reported: bool,
    pub plan_turn_id: Option<String>,
    pub task_list_turn_id: Option<String>,
    pub tasks: Vec<(String, acr_core::runtime::TaskListItem)>,
    pub pending_task_creates: HashSet<String>,
    pub last_settled_turn: Option<(String, TurnOutcome)>,
    pub known_subagents: HashMap<String, String>, // tool_use_id -> task_id
    /// Subagent task ids that `SendMessage` can resume, so a `completed` run parks them as idle.
    pub resumable_subagents: HashSet<String>,
    /// Idle resumable subagents, oldest first, bounded by `MAX_IDLE_CLAUDE_SUBAGENTS`.
    pub idle_subagents: std::collections::VecDeque<String>,
    /// Bounded FIFO set of retired `task_id`s so duplicate terminal `TaskNotification`s and late
    /// progress/idle frames remain idempotent without blocking unknown standalone tasks.
    pub retired_task_ids: VecDeque<String>,
    /// Bounded FIFO set of `tool_use_id`s belonging to retired subagents so late post-retirement
    /// frames are dropped instead of accumulating in `orphan_child_frames`.
    pub retired_subagent_tool_use_ids: VecDeque<String>,
    /// Child `SubagentHandback` tool ids rendered as the child's reply, so their results are skipped.
    pub handback_tool_ids: HashSet<String>,
    pub background_tasks: HashSet<String>,
    pub one_shot_timers: Vec<ClaudeOneShotTimer>,
    pub pending_bg_tools: HashMap<String, (String, Value)>,
    pub orphan_child_frames: HashMap<String, Vec<ClaudeInboundFrame>>,
    pub retained_orphan_bytes: usize,
    pub pending_control_requests: HashMap<NativeRequestId, PendingClaudeControlRequest>,
    pub seen_control_request_ids: std::collections::VecDeque<NativeRequestId>,
    pub bucket_rate_limited: HashMap<String, bool>,
    pub stream_item_ids: HashMap<Option<String>, String>,
    pub streamed_child_ids: HashSet<String>,
    pub lead_assistant_text_seen: bool,
    /// The lead's API error text (usage limit, unknown model). Claude repeats it as the failed
    /// `Result`, so it waits here to go out right before that, or before the lead's next output.
    pub held_api_error: Vec<FencedDriverEvent>,
    /// Set once the CLI itself reported that `acr_world` runs the command this app gave it.
    pub world_server_verified: bool,
    /// Shared live peer read-only access registry (Issue #3).
    pub peer_read_access: Option<crate::peer_access::PeerReadAccessRegistry>,
    /// Canonical regular file paths of path-fallback attachments actually sent to this session.
    /// Only direct `Read` calls targeting one of these exact files auto-approve.
    pub allowed_attachment_read_paths: HashSet<PathBuf>,
    pub allowed_attachment_read_order: VecDeque<PathBuf>,
    /// Automatic replies for the reader to send. No approval is raised for them.
    pub automatic_replies: Vec<ClaudeControlResponseOut>,
}

impl ClaudeNormalizerState {
    /// Registers pre-canonicalized attachment file paths handed to this session by path,
    /// returning the newly inserted paths so a failed stdin write can roll them back.
    pub fn register_canonical_attachment_read_paths(
        &mut self,
        canonical_paths: &[PathBuf],
    ) -> Vec<PathBuf> {
        let mut added = Vec::new();
        for canon in canonical_paths {
            if self.allowed_attachment_read_paths.insert(canon.clone()) {
                self.allowed_attachment_read_order.push_back(canon.clone());
                added.push(canon.clone());
                while self.allowed_attachment_read_order.len() > MAX_ALLOWED_ATTACHMENT_READ_PATHS {
                    if let Some(evicted) = self.allowed_attachment_read_order.pop_front() {
                        self.allowed_attachment_read_paths.remove(&evicted);
                    }
                }
            }
        }
        added
    }

    /// Rolls back newly registered attachment paths when writing the prompt/steer frame fails.
    pub fn rollback_attachment_read_paths(&mut self, canonical_paths: &[PathBuf]) {
        for canon in canonical_paths {
            if self.allowed_attachment_read_paths.remove(canon) {
                self.allowed_attachment_read_order.retain(|p| p != canon);
            }
        }
    }
}

/// Checks the pinned CLI's effective settings and MCP provenance before dispatch.
#[cfg(test)]
#[allow(dead_code)]
pub(super) fn isolated_project_config_verified(
    settings: &Value,
    mcp_status: &Value,
    app_mcp_command: Option<&str>,
) -> bool {
    let Some(effective) = settings.get("effective").and_then(Value::as_object) else {
        return false;
    };
    let Some(sources) = settings.get("sources").and_then(Value::as_array) else {
        return false;
    };
    let mut source_settings = Vec::with_capacity(sources.len());
    for entry in sources {
        if !matches!(
            entry.get("source").and_then(Value::as_str),
            Some("userSettings" | "policySettings" | "flagSettings")
        ) {
            return false;
        }
        let Some(settings) = entry.get("settings").and_then(Value::as_object) else {
            return false;
        };
        if entry.get("source").and_then(Value::as_str) == Some("flagSettings")
            && (settings.contains_key("hooks") || settings.contains_key("permissions"))
        {
            return false;
        }
        source_settings.push(settings);
    }

    for key in ["hooks", "permissions"] {
        let Some(value) = effective.get(key) else {
            continue;
        };
        let Some(fields) = value.as_object() else {
            return false;
        };
        for (name, value) in fields {
            let declared = || {
                source_settings
                    .iter()
                    .filter_map(|source| source.get(key)?.as_object()?.get(name))
            };
            let covered = if let Some(items) = value.as_array() {
                items.iter().all(|item| {
                    declared()
                        .any(|value| value.as_array().is_some_and(|items| items.contains(item)))
                })
            } else {
                declared().any(|source| source == value)
            };
            if !covered {
                return false;
            }
        }
    }

    let Some(servers) = mcp_status.get("mcpServers").and_then(Value::as_array) else {
        return false;
    };
    servers.iter().all(|server| {
        match (
            server.get("name").and_then(Value::as_str),
            server.get("scope").and_then(Value::as_str),
            server.get("source").and_then(Value::as_str),
        ) {
            (Some("acr_world"), Some("dynamic"), Some("dynamic")) => {
                app_mcp_command.is_some_and(|command| world_server_matches(mcp_status, command))
            }
            (Some(name), Some("user"), Some("user"))
            | (Some(name), Some("claudeai"), Some("claudeai")) => name != "acr_world",
            _ => false,
        }
    })
}

/// Returns whether the CLI reports `acr_world` with exactly the command this app gave it.
pub fn world_server_matches(mcp_status: &Value, expected_command: &str) -> bool {
    let Some(servers) = mcp_status.get("mcpServers").and_then(Value::as_array) else {
        return false;
    };
    let mut named = servers
        .iter()
        .filter(|server| server.get("name").and_then(Value::as_str) == Some("acr_world"));
    let (Some(server), None) = (named.next(), named.next()) else {
        return false;
    };
    server.get("scope").and_then(Value::as_str) != Some("project")
        && server
            .get("config")
            .and_then(|config| config.get("command"))
            .and_then(Value::as_str)
            == Some(expected_command)
}

/// The room tool behind a Claude tool name, when it only shows something on screen.
fn preapproved_world_tool(tool_name: &str) -> Option<&str> {
    tool_name
        .strip_prefix("mcp__acr_world__")
        .filter(|tool| acr_core::ids::is_preapproved_world_tool(tool))
}

impl ClaudeNormalizerState {
    /// Atomically revokes all live pending control requests (marking their lock-free revocation
    /// flags so any reply still queued in the writer is blocked before OS pipe write, `P0.4`).
    /// The entries stay until Claude withdraws them or the turn ends, which closes them in the app.
    pub fn revoke_all_pending_requests(&mut self) {
        for pending in self.pending_control_requests.values() {
            pending
                .revoked
                .store(true, std::sync::atomic::Ordering::Release);
        }
    }

    /// Drops and revokes pending requests owned by `agent_id` (`None` = lead requests,
    /// `Some(task_id)` = one subagent's requests) without touching other owners.
    fn take_pending_requests_for_owner(&mut self, agent_id: Option<&str>) -> Vec<NativeRequestId> {
        let mut ids: Vec<NativeRequestId> = self
            .pending_control_requests
            .iter()
            .filter(|(_, pending)| pending.agent_id.as_deref() == agent_id)
            .map(|(id, _)| id.clone())
            .collect();
        ids.sort_by_key(NativeRequestId::canonical_value);
        for id in &ids {
            if let Some(pending) = self.pending_control_requests.remove(id) {
                pending
                    .revoked
                    .store(true, std::sync::atomic::Ordering::Release);
            }
        }
        ids
    }

    fn is_task_retired(&self, task_id: &str) -> bool {
        self.retired_task_ids.iter().any(|id| id == task_id)
    }

    fn mark_task_retired(&mut self, task_id: &str) {
        self.retired_task_ids.retain(|id| id != task_id);
        self.retired_task_ids.push_back(task_id.to_owned());
        while self.retired_task_ids.len() > MAX_RETIRED_CLAUDE_TASKS {
            self.retired_task_ids.pop_front();
        }
    }

    fn unmark_task_retired(&mut self, task_id: &str) {
        self.retired_task_ids.retain(|id| id != task_id);
    }

    fn is_subagent_tool_use_retired(&self, tool_use_id: &str) -> bool {
        self.retired_subagent_tool_use_ids
            .iter()
            .any(|id| id == tool_use_id)
    }

    fn mark_subagent_tool_use_retired(&mut self, tool_use_id: &str) {
        self.retired_subagent_tool_use_ids
            .retain(|id| id != tool_use_id);
        self.retired_subagent_tool_use_ids
            .push_back(tool_use_id.to_owned());
        while self.retired_subagent_tool_use_ids.len() > MAX_RETIRED_CLAUDE_TASKS {
            self.retired_subagent_tool_use_ids.pop_front();
        }
    }

    fn unmark_subagent_tool_use_retired(&mut self, tool_use_id: &str) {
        self.retired_subagent_tool_use_ids
            .retain(|id| id != tool_use_id);
    }

    /// The held API error text as events to publish, leaving none held.
    pub fn take_held_api_error(&mut self) -> Vec<(bool, FencedDriverEvent)> {
        std::mem::take(&mut self.held_api_error)
            .into_iter()
            .map(|event| (true, event))
            .collect()
    }

    /// The app's child id for a request's `agent_id`, when that subagent is known.
    fn known_child_id(&self, agent_id: Option<&str>) -> Option<String> {
        self.known_subagents
            .values()
            .find(|task_id| Some(task_id.as_str()) == agent_id)
            .cloned()
    }

    /// Marks the one-time timer that started a turn. The frame does not name the job, so for
    /// `CronCreate` it is the earliest one due.
    fn mark_timer_fired(&mut self, wakeup_source: &str, now_ms: i64) {
        let is_wakeup = match wakeup_source {
            "loop_wakeup" => true,
            "schedule_wakeup" => false,
            _ => return,
        };
        if let Some(timer) = self
            .one_shot_timers
            .iter_mut()
            .filter(|t| !t.fired && t.is_wakeup == is_wakeup && t.due_ms <= now_ms)
            .min_by_key(|t| t.due_ms)
        {
            timer.fired = true;
        }
    }

    /// Removes the matching one-time timers and returns their task ids.
    fn take_timers(&mut self, matches: impl Fn(&ClaudeOneShotTimer) -> bool) -> Vec<String> {
        let (taken, kept): (Vec<_>, Vec<_>) = std::mem::take(&mut self.one_shot_timers)
            .into_iter()
            .partition(|timer| matches(timer));
        self.one_shot_timers = kept;
        for timer in &taken {
            self.background_tasks.remove(&timer.task_id);
        }
        taken.into_iter().map(|timer| timer.task_id).collect()
    }

    fn current_origin(&self) -> EventOrigin {
        if self.active_human_turn_uuid.is_some() {
            EventOrigin::LiveTurn
        } else {
            EventOrigin::AutonomousWake
        }
    }

    fn current_turn_id(&self) -> String {
        self.active_human_turn_uuid
            .clone()
            .or_else(|| self.active_autonomous_wake_id.clone())
            .unwrap_or_else(|| "claude-turn".to_string())
    }

    fn update_task_list(
        &mut self,
        turn_id: &str,
        tool: &str,
        tool_id: &str,
        input: &Value,
    ) -> Option<DriverEvent> {
        use crate::protocol::{task_content, task_list, task_status, MAX_TASK_LIST_ITEMS};
        use acr_core::runtime::{TaskListItem, TaskListItemStatus};

        if self.task_list_turn_id.as_deref() != Some(turn_id) {
            self.tasks.clear();
            self.pending_task_creates.clear();
            self.task_list_turn_id = Some(turn_id.to_owned());
        }
        let items = match tool {
            "TodoWrite" => task_list(input["todos"].as_array()?, "content"),
            "TaskCreate" if self.tasks.len() < MAX_TASK_LIST_ITEMS => {
                let content = task_content(input["subject"].as_str()?)?;
                if self.tasks.iter().any(|(id, _)| id == tool_id) {
                    return None;
                }
                self.pending_task_creates.insert(tool_id.to_owned());
                self.tasks.push((
                    tool_id.to_owned(),
                    TaskListItem {
                        content,
                        status: TaskListItemStatus::Pending,
                    },
                ));
                self.tasks.iter().map(|(_, item)| item.clone()).collect()
            }
            "TaskUpdate" => {
                let task_id = input["taskId"].as_str()?;
                let index = self.tasks.iter().position(|(id, _)| id == task_id)?;
                if input["status"] == "deleted" {
                    self.tasks.remove(index);
                } else {
                    let item = &mut self.tasks[index].1;
                    if let Some(status) = input["status"].as_str().and_then(task_status) {
                        item.status = status;
                    }
                    if let Some(content) = input["subject"].as_str().and_then(task_content) {
                        item.content = content;
                    }
                }
                self.tasks.iter().map(|(_, item)| item.clone()).collect()
            }
            _ => return None,
        };
        Some(DriverEvent::TaskListUpdated {
            turn_id: turn_id.to_owned(),
            source_label: "TodoWrite".into(),
            items,
        })
    }

    fn record_seen_control_request(&mut self, native_id: NativeRequestId) -> bool {
        if self.pending_control_requests.contains_key(&native_id)
            || self
                .seen_control_request_ids
                .iter()
                .any(|seen| seen == &native_id)
        {
            return false;
        }
        self.seen_control_request_ids.push_back(native_id);
        while self.seen_control_request_ids.len() > MAX_SEEN_CLAUDE_REQUEST_IDS {
            self.seen_control_request_ids.pop_front();
        }
        true
    }

    fn try_register_control_request(
        &mut self,
        native_id: NativeRequestId,
        req: PendingClaudeControlRequest,
    ) -> bool {
        if self.pending_control_requests.len() >= MAX_PENDING_CLAUDE_REQUESTS
            || !self.record_seen_control_request(native_id.clone())
        {
            return false;
        }
        self.pending_control_requests.insert(native_id, req);
        true
    }
}

/// Thinking shares its API message with the reply text, so it gets its own item key.
fn thinking_item_id(message_id: &str) -> String {
    format!("{message_id}:thinking")
}

/// Normalizes a single inbound `ClaudeInboundFrame` into `(is_control, FencedDriverEvent)`.
pub fn normalize_claude_frame(
    fence: &SessionFence,
    state: &mut ClaudeNormalizerState,
    frame: ClaudeInboundFrame,
) -> DriverResult<Vec<(bool, FencedDriverEvent)>> {
    let now = Utc::now();
    let mut out = Vec::new();
    let frame_session_id = match &frame {
        ClaudeInboundFrame::Assistant { session_id, .. }
        | ClaudeInboundFrame::StreamEvent { session_id, .. }
        | ClaudeInboundFrame::User { session_id, .. } => session_id.as_deref(),
        _ => None,
    };
    if matches!((state.observed_session_id.as_deref(), frame_session_id), (Some(expected), Some(observed)) if expected != observed)
    {
        return Ok(out);
    }
    if matches!(
        &frame,
        ClaudeInboundFrame::Assistant { parent_tool_use_id: None, .. }
            | ClaudeInboundFrame::StreamEvent { parent_tool_use_id: None, .. }
            | ClaudeInboundFrame::User { parent_tool_use_id: None, .. }
    ) {
        out.extend(state.take_held_api_error());
    }

    match frame {
        ClaudeInboundFrame::ControlCancelRequest { request_id } => {
            let native_request_id = NativeRequestId::Str { value: request_id };
            if let Some(pending) = state.pending_control_requests.remove(&native_request_id) {
                pending
                    .revoked
                    .store(true, std::sync::atomic::Ordering::Release);
                out.push((
                    true,
                    FencedDriverEvent {
                        fence: fence.clone(),
                        thread_scope: ThreadScope::Lead,
                        origin: state.current_origin(),
                        emitted_at: now,
                        event: DriverEvent::ApprovalResolvedExternally { native_request_id },
                    },
                ));
            }
        }
        ClaudeInboundFrame::ControlRequest {
            request_id,
            request,
        } => {
            let native_id = NativeRequestId::Str {
                value: request_id.clone(),
            };
            // Reject duplicate active control request IDs (`P0.4`).
            if state.pending_control_requests.contains_key(&native_id) {
                return Ok(out);
            }
            let origin = state.current_origin();
            match request {
                ClaudeInboundControlBody::CanUseTool {
                    tool_name, input, ..
                } if state.world_server_verified
                    && input.is_object()
                    && preapproved_world_tool(&tool_name).is_some() =>
                {
                    if !state.record_seen_control_request(native_id) {
                        return Ok(out);
                    }
                    state.automatic_replies.push(ClaudeControlResponseOut {
                        kind: "control_response",
                        response: ClaudeControlResponseInnerOut::Success {
                            request_id,
                            response: json!({ "behavior": "allow", "updatedInput": input }),
                        },
                    });
                }
                ClaudeInboundControlBody::CanUseTool {
                    tool_name, input, ..
                } if claude_can_use_tool_attachment_read_allowed(state, &tool_name, &input) => {
                    if !state.record_seen_control_request(native_id) {
                        return Ok(out);
                    }
                    state.automatic_replies.push(ClaudeControlResponseOut {
                        kind: "control_response",
                        response: ClaudeControlResponseInnerOut::Success {
                            request_id,
                            response: json!({ "behavior": "allow", "updatedInput": input }),
                        },
                    });
                }
                ClaudeInboundControlBody::CanUseTool {
                    tool_name, input, ..
                } if claude_can_use_tool_peer_read_allowed(
                    state,
                    &fence.seat_id,
                    &tool_name,
                    &input,
                ) =>
                {
                    if !state.record_seen_control_request(native_id) {
                        return Ok(out);
                    }
                    state.automatic_replies.push(ClaudeControlResponseOut {
                        kind: "control_response",
                        response: ClaudeControlResponseInnerOut::Success {
                            request_id,
                            response: json!({ "behavior": "allow", "updatedInput": input }),
                        },
                    });
                }
                ClaudeInboundControlBody::CanUseTool {
                    tool_name,
                    input,
                    permission_suggestions,
                    blocked_path,
                    tool_use_id,
                    agent_id,
                } => {
                    let agent_id = agent_id.filter(|id| !id.is_empty() && id.len() <= 256);
                    let child_id = state.known_child_id(agent_id.as_deref());
                    if let Some(id) = tool_use_id.as_ref().filter(|id| id.len() <= 256) {
                        state.host_permission_tool_ids.insert(id.clone());
                    }
                    let is_ask = tool_name == "AskUserQuestion";
                    if is_ask {
                        let questions = parse_ask_user_questions(&input);
                        let q_multi: BTreeMap<String, bool> = questions
                            .iter()
                            .map(|q| (q.question_id.clone(), q.multi_select))
                            .collect();
                        let q_opts: BTreeMap<String, (Vec<String>, bool)> = questions
                            .iter()
                            .map(|q| {
                                (
                                    q.question_id.clone(),
                                    (
                                        q.options.iter().map(|o| o.id.clone()).collect(),
                                        q.allow_freeform,
                                    ),
                                )
                            })
                            .collect();
                        if !state.try_register_control_request(
                            native_id.clone(),
                            PendingClaudeControlRequest {
                                tool_name,
                                original_input: input,
                                is_ask_user_question: true,
                                is_mcp_elicitation: false,
                                elicitation_fields: Vec::new(),
                                offered_choices: Vec::new(),
                                session_permissions: Vec::new(),
                                question_multi_select: q_multi,
                                question_options: q_opts,
                                revoked: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(
                                    false,
                                )),
                                claimed: false,
                                agent_id,
                            },
                        ) {
                            return Ok(out);
                        }
                        out.push((
                            true,
                            FencedDriverEvent {
                                fence: fence.clone(),
                                thread_scope: ThreadScope::Lead,
                                origin,
                                emitted_at: now,
                                event: DriverEvent::UserInputRequested {
                                    payload: UserInputRequestPayload {
                                        native_request_id: native_id,
                                        child_id,
                                        thread_id: fence.harness_session_id.clone(),
                                        turn_id: Some(state.current_turn_id()),
                                        title: "Claude asks a question".to_string(),
                                        questions,
                                        deadline_at: None,
                                    },
                                },
                            },
                        ));
                    } else {
                        let plan = (tool_name == "ExitPlanMode"
                            && agent_id.is_none()
                            && state.plan_turn_id.is_some()
                            && state.plan_turn_id == state.active_human_turn_uuid)
                            .then(|| input["plan"].as_str().unwrap_or_default())
                            .map(|text| {
                                crate::edit_report::bounded(
                                    &acr_core::redaction::redact_sensitive_text(text),
                                    64 * 1024,
                                )
                            });
                        let mut choices = standard_claude_choices();
                        let session_permissions = if plan.is_some() {
                            choices.retain(|choice| {
                                matches!(
                                    choice.normalized_choice,
                                    ApprovalChoice::AllowOnce | ApprovalChoice::RejectOnce
                                )
                            });
                            Vec::new()
                        } else {
                            claude_session_permissions(&tool_name, &permission_suggestions)
                        };
                        if !session_permissions.is_empty() {
                            choices.insert(1, claude_allow_for_session_choice());
                        }
                        let redacted_input = redact_claude_value(&input);
                        let mut canonical_payload = serde_json::to_string_pretty(&redacted_input)
                            .unwrap_or_else(|_| redacted_input.to_string());
                        let session_grant_rules =
                            redacted_claude_session_grant_rules(&session_permissions);
                        if !session_grant_rules.is_empty() {
                            let serialized = serde_json::to_string(&session_grant_rules)
                                .unwrap_or_else(|_| Value::Array(session_grant_rules).to_string());
                            canonical_payload
                                .push_str("\n\nSession grant (if allowed for session): ");
                            canonical_payload.push_str(&serialized);
                        }
                        let risk_class = classify_claude_tool_risk(&tool_name, &canonical_payload);
                        if !state.try_register_control_request(
                            native_id.clone(),
                            PendingClaudeControlRequest {
                                tool_name: tool_name.clone(),
                                original_input: input,
                                is_ask_user_question: false,
                                is_mcp_elicitation: false,
                                elicitation_fields: Vec::new(),
                                offered_choices: choices.clone(),
                                session_permissions,
                                question_multi_select: BTreeMap::new(),
                                question_options: BTreeMap::new(),
                                revoked: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(
                                    false,
                                )),
                                claimed: false,
                                agent_id,
                            },
                        ) {
                            return Ok(out);
                        }
                        out.push((
                            true,
                            FencedDriverEvent {
                                fence: fence.clone(),
                                thread_scope: ThreadScope::Lead,
                                origin,
                                emitted_at: now,
                                event: DriverEvent::ApprovalRequested {
                                    payload: ApprovalRequestPayload {
                                        plan,
                                        native_request_id: native_id,
                                        child_id,
                                        thread_id: fence.harness_session_id.clone(),
                                        turn_id: Some(state.current_turn_id()),
                                        item_id: tool_use_id,
                                        title: claude_tool_approval_title(&tool_name),
                                        canonical_payload,
                                        cwd: blocked_path,
                                        risk_class,
                                        offered_choices: choices,
                                        expires_at: None,
                                    },
                                },
                            },
                        ));
                    }
                }
                ClaudeInboundControlBody::Elicitation {
                    mcp_server_name,
                    message,
                    mode,
                    url,
                    requested_schema,
                    property_order,
                } => {
                    let server = mcp_server_name.unwrap_or_else(|| "mcp".to_string());
                    let message = redact_sensitive_text(
                        message.as_deref().unwrap_or("MCP elicitation prompt"),
                    );
                    let is_url = mode.as_deref() == Some("url");
                    let (questions, fields) = match (&requested_schema, is_url) {
                        (Some(schema), false) => elicitation_form(schema, &property_order),
                        _ => (Vec::new(), Vec::new()),
                    };
                    if !fields.is_empty() {
                        // A form: the user answers its fields, and the reply carries them.
                        if !state.try_register_control_request(
                            native_id.clone(),
                            PendingClaudeControlRequest {
                                tool_name: server.clone(),
                                original_input: Value::Null,
                                is_ask_user_question: false,
                                is_mcp_elicitation: true,
                                elicitation_fields: fields,
                                offered_choices: Vec::new(),
                                session_permissions: Vec::new(),
                                question_multi_select: BTreeMap::new(),
                                question_options: BTreeMap::new(),
                                revoked: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(
                                    false,
                                )),
                                claimed: false,
                                agent_id: None,
                            },
                        ) {
                            return Ok(out);
                        }
                        out.push((
                            true,
                            FencedDriverEvent {
                                fence: fence.clone(),
                                thread_scope: ThreadScope::Lead,
                                origin,
                                emitted_at: now,
                                event: DriverEvent::UserInputRequested {
                                    payload: UserInputRequestPayload {
                                        native_request_id: native_id,
                                        child_id: None,
                                        thread_id: fence.harness_session_id.clone(),
                                        turn_id: Some(state.current_turn_id()),
                                        title: crate::edit_report::bounded(
                                            &format!("{server}: {message}"),
                                            512,
                                        ),
                                        questions,
                                        deadline_at: None,
                                    },
                                },
                            },
                        ));
                        return Ok(out);
                    }
                    let choices = standard_claude_choices();
                    if !state.try_register_control_request(
                        native_id.clone(),
                        PendingClaudeControlRequest {
                            tool_name: server.clone(),
                            original_input: Value::Null,
                            is_ask_user_question: false,
                            is_mcp_elicitation: true,
                            elicitation_fields: Vec::new(),
                            offered_choices: choices.clone(),
                            session_permissions: Vec::new(),
                            question_multi_select: BTreeMap::new(),
                            question_options: BTreeMap::new(),
                            revoked: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
                            claimed: false,
                            agent_id: None,
                        },
                    ) {
                        return Ok(out);
                    }
                    let canonical_payload = match url.filter(|_| is_url) {
                        Some(url) => format!("{message}\n\n{}", redact_sensitive_text(&url)),
                        None => message,
                    };
                    out.push((
                        true,
                        FencedDriverEvent {
                            fence: fence.clone(),
                            thread_scope: ThreadScope::Lead,
                            origin,
                            emitted_at: now,
                            event: DriverEvent::ApprovalRequested {
                                payload: ApprovalRequestPayload {
                                    plan: None,
                                    native_request_id: native_id,
                                    child_id: None,
                                    thread_id: fence.harness_session_id.clone(),
                                    turn_id: Some(state.current_turn_id()),
                                    item_id: None,
                                    title: format!("MCP Elicitation ({server})"),
                                    canonical_payload,
                                    cwd: None,
                                    risk_class: ApprovalRiskClass::Medium,
                                    offered_choices: choices,
                                    expires_at: None,
                                },
                            },
                        },
                    ));
                }
                ClaudeInboundControlBody::Other => {
                    // Claude waits for an answer to every control request it sends. Refuse
                    // the kinds this driver doesn't handle, so the CLI doesn't hang on them.
                    if state.record_seen_control_request(native_id) {
                        state.automatic_replies.push(ClaudeControlResponseOut {
                            kind: "control_response",
                            response: ClaudeControlResponseInnerOut::Error {
                                request_id,
                                error: "unsupported control request".into(),
                            },
                        });
                    }
                }
            }
        }
        ClaudeInboundFrame::System(sys) => match sys {
            ClaudeSystemEvent::Init {
                session_id,
                cwd,
                model,
                claude_code_version,
                permission_mode,
                mcp_servers,
                slash_commands,
                terminal_slash_commands,
                skills,
                ..
            } => {
                // Defense-in-depth Oracle check on EVERY `system:init` (`P0.3`). The folder counts only
                // the first time: the CLI repeats this frame each turn with the folder its shell is in
                // by then, and a `cd` by the agent moves that.
                verify_system_init_oracle(
                    state.trust_profile,
                    state.expected_cwd.take().as_deref(),
                    state.expected_version.as_deref(),
                    &state.approved_mcp_servers,
                    &cwd,
                    &claude_code_version,
                    &mcp_servers,
                )?;
                if let Some(expected_pm) = &state.expected_permission_mode {
                    let observed_pm = permission_mode.as_deref().unwrap_or("");
                    let matches = observed_pm == expected_pm
                        || (expected_pm == "manual" && observed_pm == "default");
                    if !matches {
                        return Err(DriverError::VerificationFailed(format!(
                            "system:init oracle: permissionMode mismatch (expected `{expected_pm}`, got `{observed_pm}`)"
                        )));
                    }
                }
                state.actual_model = crate::health::model_field(Some(&Value::String(model)), 160);
                if !session_id.is_empty() {
                    state.observed_session_id = Some(session_id.clone());
                }

                if !state.initial_init_verified {
                    state.initial_init_verified = true;
                    out.push((
                        true,
                        FencedDriverEvent {
                            fence: fence.clone(),
                            thread_scope: ThreadScope::Lead,
                            origin: EventOrigin::LiveTurn,
                            emitted_at: now,
                            event: DriverEvent::SessionBound {
                                harness_session_id: session_id,
                                cli_version: claude_code_version,
                                canonical_cwd: cwd,
                                policy_revision: state.policy_revision.max(1),
                            },
                        },
                    ));
                }
                {
                    let mut catalog = build_claude_command_catalog(
                        &slash_commands,
                        &terminal_slash_commands,
                        &skills,
                    );
                    for existing in &state.command_entries {
                        if let Some(entry) = catalog.iter_mut().find(|entry| {
                            entry.command_id == existing.command_id
                                || entry.native_spelling == existing.native_spelling
                        }) {
                            let pty_only = entry.exec_class == CommandExecClass::PtyOnly
                                || existing.exec_class == CommandExecClass::PtyOnly;
                            let mut merged = existing.clone();
                            if pty_only {
                                merged.exec_class = CommandExecClass::PtyOnly;
                                merged.scheduling_policy = CommandSchedulingPolicy::QueueOnTurnSlot;
                                if entry.exec_class == CommandExecClass::PtyOnly {
                                    merged.command_id = entry.command_id.clone();
                                    merged.source = entry.source;
                                    merged.has_shell_pre_exec = false;
                                }
                            } else if matches!(
                                entry.source,
                                CommandSource::Skill | CommandSource::Plugin
                            ) && !matches!(
                                existing.source,
                                CommandSource::Skill | CommandSource::Plugin
                            ) {
                                merged.has_shell_pre_exec |= entry.has_shell_pre_exec;
                            }
                            *entry = merged;
                        } else if existing.command_id == "plan"
                            || !matches!(
                                existing.source,
                                CommandSource::Skill | CommandSource::Plugin
                            )
                        {
                            catalog.push(existing.clone());
                        }
                    }
                    catalog.retain(|entry| {
                        entry.command_id == "plan" || entry.native_spelling != "/plan"
                    });
                    let mut seen_spellings = HashSet::new();
                    catalog.retain(|entry| seen_spellings.insert(entry.native_spelling.clone()));
                    if !state.command_catalog_reported || catalog != state.command_entries {
                        state.command_catalog_reported = true;
                        state.command_entries = catalog.clone();
                        out.push((
                            true,
                            FencedDriverEvent {
                                fence: fence.clone(),
                                thread_scope: ThreadScope::Lead,
                                origin: EventOrigin::LiveTurn,
                                emitted_at: now,
                                event: DriverEvent::CommandCatalogDiscovered { entries: catalog },
                            },
                        ));
                    }
                }
                if state.active_human_turn_uuid.is_none() {
                    // Repeated `system:init` with no human turn open -> autonomous background wake (`P1.8`).
                    state.active_autonomous_wake_id =
                        Some(format!("claude-wake-{}", now.timestamp_millis()));
                }
            }
            ClaudeSystemEvent::Status {
                status,
                user_message_uuids,
                compact_result,
                ..
            } => {
                let activity = match (status.as_deref(), compact_result.as_deref()) {
                    (Some("compacting"), _) => Some(TurnActivity::Compacting),
                    (None, Some("success")) => Some(TurnActivity::Compacted),
                    // `failed` (with `compact_error`) or any other result: the summary was not
                    // made, so end the spinner instead of leaving it running.
                    (None, Some(_)) => Some(TurnActivity::CompactionFailed),
                    _ => None,
                };
                // Correlate echoed human prompt/steer UUIDs (`P1.8`), WITHOUT clearing an active
                // autonomous wake before the human turn is actually running!
                let status_started = matches!(status.as_deref(), Some("running" | "started"));
                for u in &user_message_uuids {
                    if state.in_flight_human_uuids.contains_key(u) {
                        if state.active_human_turn_uuid.is_none() {
                            state.active_human_turn_uuid = Some(u.clone());
                        }
                        if status_started
                            && state.active_human_turn_uuid.as_deref() == Some(u.as_str())
                        {
                            state.human_turn_started_on_wire = true;
                            state.active_autonomous_wake_id = None;
                        }
                    }
                }
                if let Some(activity) = activity {
                    out.push((
                        false,
                        FencedDriverEvent {
                            fence: fence.clone(),
                            thread_scope: ThreadScope::Lead,
                            origin: state.current_origin(),
                            emitted_at: now,
                            event: DriverEvent::TurnActivity {
                                turn_id: state.current_turn_id(),
                                activity,
                            },
                        },
                    ));
                }
            }
            ClaudeSystemEvent::TaskStarted {
                task_id,
                tool_use_id,
                description,
                subagent_type,
                is_backgrounded,
                spawn_depth,
                task_type,
                prompt,
                accepts_messages,
            } => {
                state.unmark_task_retired(&task_id);
                let bg_kind = claude_background_task_kind(task_type.as_deref(), is_backgrounded);
                let is_non_agent_bg = matches!(
                    bg_kind,
                    Some(
                        acr_core::runtime::BackgroundTaskKind::Command
                            | acr_core::runtime::BackgroundTaskKind::Timer
                            | acr_core::runtime::BackgroundTaskKind::Schedule
                    )
                );
                if let Some(kind) = bg_kind {
                    if state.background_tasks.len() < 64 {
                        state.background_tasks.insert(task_id.clone());
                    }
                    let raw_title = description
                        .as_deref()
                        .or(prompt.as_deref())
                        .or(subagent_type.as_deref())
                        .unwrap_or("Background task");
                    out.push((
                        true,
                        FencedDriverEvent {
                            fence: fence.clone(),
                            thread_scope: ThreadScope::Lead,
                            origin: state.current_origin(),
                            emitted_at: now,
                            event: DriverEvent::BackgroundTaskStarted {
                                task_id: task_id.clone(),
                                task_kind: kind,
                                title: clean_bg_label(raw_title, 120),
                                detail: task_type.as_deref().map(|s| clean_bg_label(s, 64)),
                                schedule: None,
                            },
                        },
                    ));
                }
                if !is_non_agent_bg {
                    let key = tool_use_id.clone().unwrap_or_else(|| task_id.clone());
                    // `SendMessage` resumes a finished subagent under the same `task_id` with a new
                    // `tool_use_id`; its later frames may still name the first one, so keep both.
                    let resumed = state.known_subagents.values().any(|id| id == &task_id);
                    state.idle_subagents.retain(|id| id != &task_id);
                    state.unmark_subagent_tool_use_retired(&key);
                    state.known_subagents.insert(key.clone(), task_id.clone());
                    if resumed {
                        state.streamed_child_ids.remove(&task_id);
                    }
                    if accepts_messages {
                        state.resumable_subagents.insert(task_id.clone());
                    }
                    if resumed {
                        out.push((
                            true,
                            FencedDriverEvent {
                                fence: fence.clone(),
                                thread_scope: ThreadScope::Child {
                                    child_id: task_id.clone(),
                                    native_thread_id: None,
                                },
                                origin: state.current_origin(),
                                emitted_at: now,
                                event: DriverEvent::Subagent {
                                    event: SubagentEvent::Updated {
                                        child_id: task_id.clone(),
                                        status_label: "Running".to_owned(),
                                        active_tool: None,
                                        lifecycle_state: Some(
                                            acr_core::domain::SubagentLifecycleState::Running,
                                        ),
                                    },
                                },
                            },
                        ));
                        if let Some(prompt_text) =
                            prompt.as_deref().map(str::trim).filter(|s| !s.is_empty())
                        {
                            let mut text = String::new();
                            crate::protocol::append_bounded_text(
                                &mut text,
                                &redact_sensitive_text(prompt_text),
                                crate::protocol::MAX_ASSISTANT_TEXT_BYTES,
                            );
                            out.push((
                                true,
                                FencedDriverEvent {
                                    fence: fence.clone(),
                                    thread_scope: ThreadScope::Child {
                                        child_id: task_id.clone(),
                                        native_thread_id: None,
                                    },
                                    origin: state.current_origin(),
                                    emitted_at: now,
                                    event: DriverEvent::ChildPrompt {
                                        turn_id: state.current_turn_id(),
                                        child_id: task_id.clone(),
                                        item_id: Some(format!("resume-{key}")),
                                        text,
                                    },
                                },
                            ));
                        }
                    } else {
                        // Honestly advertise `SteerViaLead` (`ParentRelayOnly`) until a native teammate
                        // mailbox/attach transport is wired (`P1.6`).
                        out.push((
                            true,
                            FencedDriverEvent {
                                fence: fence.clone(),
                                thread_scope: ThreadScope::Child {
                                    child_id: task_id.clone(),
                                    native_thread_id: None,
                                },
                                origin: state.current_origin(),
                                emitted_at: now,
                                event: DriverEvent::Subagent {
                                    event: SubagentEvent::Spawned {
                                        child_id: task_id.clone(),
                                        parent_child_id: None,
                                        nickname: description
                                            .unwrap_or_else(|| "Claude Subagent".into()),
                                        role_label: subagent_type
                                            .unwrap_or_else(|| "local_agent".into()),
                                        native_thread_id: None,
                                        address_handle: ChildAddressHandle::ParentRelayOnly {
                                            tool_use_id: key.clone(),
                                        },
                                        interaction_tier: SubagentInteractionTier::SteerViaLead,
                                        supported_actions: vec![
                                            SubagentAction::ApproveOrAnswer,
                                            SubagentAction::SteerViaLead,
                                        ],
                                        depth: spawn_depth.unwrap_or(1).min(u8::MAX as u32) as u8,
                                    },
                                },
                            },
                        ));
                        if let Some(prompt_text) =
                            prompt.as_deref().map(str::trim).filter(|s| !s.is_empty())
                        {
                            let mut text = String::new();
                            crate::protocol::append_bounded_text(
                                &mut text,
                                &redact_sensitive_text(prompt_text),
                                crate::protocol::MAX_ASSISTANT_TEXT_BYTES,
                            );
                            out.push((
                                true,
                                FencedDriverEvent {
                                    fence: fence.clone(),
                                    thread_scope: ThreadScope::Child {
                                        child_id: task_id.clone(),
                                        native_thread_id: None,
                                    },
                                    origin: state.current_origin(),
                                    emitted_at: now,
                                    event: DriverEvent::ChildPrompt {
                                        turn_id: state.current_turn_id(),
                                        child_id: task_id.clone(),
                                        item_id: Some("step-0".to_owned()),
                                        text,
                                    },
                                },
                            ));
                        }
                    }

                    if let Some(buffered) = state.orphan_child_frames.remove(&key) {
                        let removed_bytes: usize =
                            buffered.iter().map(estimate_claude_frame_bytes).sum();
                        state.retained_orphan_bytes =
                            state.retained_orphan_bytes.saturating_sub(removed_bytes);
                        for buffered_frame in buffered {
                            let flushed = normalize_claude_frame(fence, state, buffered_frame)?;
                            out.extend(flushed);
                        }
                    }
                }
            }
            ClaudeSystemEvent::TaskProgress {
                task_id,
                description,
                last_tool_name,
                ..
            } => {
                if state.background_tasks.contains(&task_id) {
                    out.push((
                        true,
                        FencedDriverEvent {
                            fence: fence.clone(),
                            thread_scope: ThreadScope::Lead,
                            origin: state.current_origin(),
                            emitted_at: now,
                            event: DriverEvent::BackgroundTaskUpdated {
                                task_id: task_id.clone(),
                                title: description.as_deref().map(|s| clean_bg_label(s, 120)),
                                detail: last_tool_name.as_deref().map(|s| clean_bg_label(s, 120)),
                                status: acr_core::runtime::BackgroundTaskStatus::Running,
                            },
                        },
                    ));
                }
                if state.known_subagents.values().any(|id| id == &task_id)
                    || (!state.background_tasks.contains(&task_id)
                        && !state.is_task_retired(&task_id))
                {
                    out.push((
                        true,
                        FencedDriverEvent {
                            fence: fence.clone(),
                            thread_scope: ThreadScope::Child {
                                child_id: task_id.clone(),
                                native_thread_id: None,
                            },
                            origin: state.current_origin(),
                            emitted_at: now,
                            event: DriverEvent::Subagent {
                                event: SubagentEvent::Updated {
                                    child_id: task_id,
                                    status_label: description.unwrap_or_else(|| "running".into()),
                                    active_tool: last_tool_name,
                                    lifecycle_state: Some(
                                        acr_core::domain::SubagentLifecycleState::Running,
                                    ),
                                },
                            },
                        },
                    ));
                }
            }
            ClaudeSystemEvent::TaskNotification {
                task_id,
                tool_use_id,
                status,
                summary,
                ..
            } => {
                if status.eq_ignore_ascii_case("idle") {
                    if state.is_task_retired(&task_id)
                        || state.idle_subagents.iter().any(|id| id == &task_id)
                    {
                        return Ok(out);
                    }
                    out.push((
                        true,
                        FencedDriverEvent {
                            fence: fence.clone(),
                            thread_scope: ThreadScope::Child {
                                child_id: task_id.clone(),
                                native_thread_id: None,
                            },
                            origin: state.current_origin(),
                            emitted_at: now,
                            event: DriverEvent::Subagent {
                                event: SubagentEvent::Updated {
                                    child_id: task_id,
                                    status_label: "Idle".to_string(),
                                    active_tool: None,
                                    lifecycle_state: Some(
                                        acr_core::domain::SubagentLifecycleState::Idle,
                                    ),
                                },
                            },
                        },
                    ));
                    return Ok(out);
                }
                let was_bg = state.background_tasks.remove(&task_id);
                let was_subagent = tool_use_id
                    .as_ref()
                    .is_some_and(|tuid| state.known_subagents.contains_key(tuid))
                    || state.known_subagents.values().any(|id| id == &task_id);
                let matched_tuid = tool_use_id.or_else(|| {
                    state
                        .known_subagents
                        .iter()
                        .find_map(|(k, v)| (v == &task_id).then(|| k.clone()))
                });
                if let Some(ref tuid) = matched_tuid {
                    if let Some(removed) = state.orphan_child_frames.remove(tuid) {
                        let removed_bytes: usize =
                            removed.iter().map(estimate_claude_frame_bytes).sum();
                        state.retained_orphan_bytes =
                            state.retained_orphan_bytes.saturating_sub(removed_bytes);
                    }
                }
                // Always revoke any pending control requests owned by this ending subagent so
                // background approvals that outlived the lead turn never linger after child exit.
                for native_request_id in state.take_pending_requests_for_owner(Some(&task_id)) {
                    out.push((
                        true,
                        FencedDriverEvent {
                            fence: fence.clone(),
                            thread_scope: ThreadScope::Lead,
                            origin: state.current_origin(),
                            emitted_at: now,
                            event: DriverEvent::ApprovalResolvedExternally { native_request_id },
                        },
                    ));
                }
                // Duplicate terminal notification for an already-retired task (subagent, non-agent
                // background task, or previously handled standalone unknown task): stay idempotent.
                if !was_bg && !was_subagent && state.is_task_retired(&task_id) {
                    return Ok(out);
                }
                if was_bg {
                    out.push((
                        true,
                        FencedDriverEvent {
                            fence: fence.clone(),
                            thread_scope: ThreadScope::Lead,
                            origin: state.current_origin(),
                            emitted_at: now,
                            event: DriverEvent::BackgroundTaskEnded {
                                task_id: task_id.clone(),
                                status: map_bg_terminal_status(&status),
                                detail: summary.as_deref().map(|s| clean_bg_label(s, 160)),
                            },
                        },
                    ));
                }
                // A resumable subagent that finished its run is parked as idle (like Codex collab
                // threads and Antigravity async children) so the roster keeps it for `SendMessage`.
                let park_idle = was_subagent
                    && status.eq_ignore_ascii_case("completed")
                    && state.resumable_subagents.contains(&task_id);
                let already_idle =
                    park_idle && state.idle_subagents.iter().any(|id| id == &task_id);
                if already_idle {
                    return Ok(out);
                }
                if !park_idle {
                    forget_claude_subagent(state, &task_id);
                    state.mark_task_retired(&task_id);
                }
                if was_subagent || !was_bg {
                    let had_streamed = state.streamed_child_ids.remove(&task_id);
                    if !had_streamed {
                        if let Some(ref text) = summary
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                        {
                            // Control lane, so the reply lands before the idle/completed
                            // transition that settles the child's chat.
                            out.push((
                                true,
                                FencedDriverEvent {
                                    fence: fence.clone(),
                                    thread_scope: ThreadScope::Child {
                                        child_id: task_id.clone(),
                                        native_thread_id: None,
                                    },
                                    origin: state.current_origin(),
                                    emitted_at: now,
                                    event: DriverEvent::AssistantSnapshot {
                                        turn_id: state.current_turn_id(),
                                        item_id: Some(format!("claude-task-summary-{task_id}")),
                                        text: redact_sensitive_text(text),
                                        truncated: false,
                                    },
                                },
                            ));
                        }
                    }
                    if park_idle {
                        out.push((
                            true,
                            FencedDriverEvent {
                                fence: fence.clone(),
                                thread_scope: ThreadScope::Child {
                                    child_id: task_id.clone(),
                                    native_thread_id: None,
                                },
                                origin: state.current_origin(),
                                emitted_at: now,
                                event: DriverEvent::Subagent {
                                    event: SubagentEvent::Updated {
                                        child_id: task_id.clone(),
                                        status_label: "Idle".to_owned(),
                                        active_tool: None,
                                        lifecycle_state: Some(
                                            acr_core::domain::SubagentLifecycleState::Idle,
                                        ),
                                    },
                                },
                            },
                        ));
                        state.idle_subagents.retain(|id| id != &task_id);
                        state.idle_subagents.push_back(task_id);
                        while state.idle_subagents.len() > MAX_IDLE_CLAUDE_SUBAGENTS {
                            let Some(oldest) = state.idle_subagents.pop_front() else {
                                break;
                            };
                            for native_request_id in
                                state.take_pending_requests_for_owner(Some(&oldest))
                            {
                                out.push((
                                    true,
                                    FencedDriverEvent {
                                        fence: fence.clone(),
                                        thread_scope: ThreadScope::Lead,
                                        origin: state.current_origin(),
                                        emitted_at: now,
                                        event: DriverEvent::ApprovalResolvedExternally {
                                            native_request_id,
                                        },
                                    },
                                ));
                            }
                            forget_claude_subagent(state, &oldest);
                            state.mark_task_retired(&oldest);
                            out.push((
                                true,
                                FencedDriverEvent {
                                    fence: fence.clone(),
                                    thread_scope: ThreadScope::Child {
                                        child_id: oldest.clone(),
                                        native_thread_id: None,
                                    },
                                    origin: state.current_origin(),
                                    emitted_at: now,
                                    event: DriverEvent::Subagent {
                                        event: SubagentEvent::Completed {
                                            child_id: oldest,
                                            summary: Some(
                                                "Retired oldest idle subagent".to_owned(),
                                            ),
                                        },
                                    },
                                },
                            ));
                        }
                    } else {
                        out.push((
                            true,
                            FencedDriverEvent {
                                fence: fence.clone(),
                                thread_scope: ThreadScope::Child {
                                    child_id: task_id.clone(),
                                    native_thread_id: None,
                                },
                                origin: state.current_origin(),
                                emitted_at: now,
                                event: DriverEvent::Subagent {
                                    event: SubagentEvent::Completed {
                                        child_id: task_id,
                                        summary: summary.or(Some(status)),
                                    },
                                },
                            },
                        ));
                    }
                }
            }
            ClaudeSystemEvent::TaskSummary { detail } => {
                out.push((
                    false,
                    FencedDriverEvent {
                        fence: fence.clone(),
                        thread_scope: ThreadScope::Lead,
                        origin: state.current_origin(),
                        emitted_at: now,
                        event: DriverEvent::TaskSummary {
                            turn_id: state.current_turn_id(),
                            text: detail.filter(|text| !text.trim().is_empty()),
                        },
                    },
                ));
            }
            ClaudeSystemEvent::ApiRetry {
                attempt,
                max_retries,
                retry_delay_ms,
                error_status,
                error,
            } => {
                out.push((
                    false,
                    FencedDriverEvent {
                        fence: fence.clone(),
                        thread_scope: ThreadScope::Lead,
                        origin: state.current_origin(),
                        emitted_at: now,
                        event: DriverEvent::TurnActivity {
                            turn_id: state.current_turn_id(),
                            activity: TurnActivity::Retrying {
                                attempt,
                                max_attempts: max_retries,
                            },
                        },
                    },
                ));
                if error_status == Some(401) || error.as_deref() == Some("authentication_failed") {
                    out.push((
                        true,
                        FencedDriverEvent {
                            fence: fence.clone(),
                            thread_scope: ThreadScope::Lead,
                            origin: state.current_origin(),
                            emitted_at: now,
                            event: DriverEvent::AuthStateChanged {
                                provider: "anthropic".into(),
                                account_id: format!("claude-seat-{}", fence.seat_id),
                                auth_state: AuthState::Expired {
                                    reason: Some("HARNESS_SIGNED_OUT".into()),
                                },
                            },
                        },
                    ));
                } else if error_status == Some(429) || error.as_deref() == Some("rate_limit") {
                    // Transient 429 retries must carry a bounded cooldown rather than `reset_at: None`,
                    // which would permanently stall queued user prompts if no `rate_limit_info`
                    // follows and the turn later fails or is interrupted.
                    let delay_ms = retry_delay_ms
                        .filter(|ms| ms.is_finite() && *ms > 0.0)
                        .map(|ms| ms.ceil().clamp(1_000.0, 300_000.0) as i64)
                        .unwrap_or(60_000);
                    let reset_at = now
                        .checked_add_signed(chrono::Duration::milliseconds(delay_ms))
                        .or_else(|| now.checked_add_signed(chrono::Duration::seconds(60)));
                    out.push((
                        true,
                        FencedDriverEvent {
                            fence: fence.clone(),
                            thread_scope: ThreadScope::Lead,
                            origin: state.current_origin(),
                            emitted_at: now,
                            event: DriverEvent::AuthStateChanged {
                                provider: "anthropic".to_string(),
                                account_id: format!("claude-seat-{}", fence.seat_id),
                                auth_state: AuthState::RateLimited {
                                    bucket: "rate_limit".to_string(),
                                    reset_at,
                                },
                            },
                        },
                    ));
                }
            }
            ClaudeSystemEvent::CommandsChanged { commands } => {
                if !commands.is_empty() {
                    let existing_pty: HashSet<String> = state
                        .command_entries
                        .iter()
                        .filter(|entry| entry.exec_class == CommandExecClass::PtyOnly)
                        .map(|entry| entry.native_spelling.clone())
                        .collect();
                    let mut catalog = parse_claude_command_rows(&commands);
                    for entry in &mut catalog {
                        if existing_pty.contains(&entry.native_spelling) {
                            entry.exec_class = CommandExecClass::PtyOnly;
                            entry.scheduling_policy = CommandSchedulingPolicy::QueueOnTurnSlot;
                            entry.has_shell_pre_exec = false;
                        }
                    }
                    if !state.command_catalog_reported || catalog != state.command_entries {
                        state.command_catalog_reported = true;
                        state.command_entries = catalog.clone();
                        out.push((
                            true,
                            FencedDriverEvent {
                                fence: fence.clone(),
                                thread_scope: ThreadScope::Lead,
                                origin: EventOrigin::LiveTurn,
                                emitted_at: now,
                                event: DriverEvent::CommandCatalogDiscovered { entries: catalog },
                            },
                        ));
                    }
                }
            }
            ClaudeSystemEvent::TaskUpdated { .. }
            | ClaudeSystemEvent::CompactBoundary { .. }
            | ClaudeSystemEvent::Other => {}
        },
        ClaudeInboundFrame::CommandLifecycle {
            command_uuid,
            state: lc_state,
            wakeup_source,
            ..
        } => {
            if let Some(source) = wakeup_source.filter(|_| lc_state == "started") {
                state.mark_timer_fired(&source, now.timestamp_millis());
            }
            // P1.8: Reject unknown / unsolicited provider lifecycle UUIDs so they can NEVER
            // overwrite the active human turn slot!
            let Some(client_req_id) = state.in_flight_human_uuids.get(&command_uuid).cloned()
            else {
                return Ok(out);
            };
            if lc_state == "queued" {
                // P1.8: Suppress duplicate `TurnAcknowledged` if already emitted on dispatch!
                if state.acknowledged_human_uuids.insert(command_uuid.clone()) {
                    out.push((
                        true,
                        FencedDriverEvent {
                            fence: fence.clone(),
                            thread_scope: ThreadScope::Lead,
                            origin: EventOrigin::LiveTurn,
                            emitted_at: now,
                            event: DriverEvent::TurnAcknowledged {
                                client_request_id: Some(client_req_id),
                                turn_id: command_uuid,
                                queued: true,
                            },
                        },
                    ));
                }
            } else if lc_state == "started" {
                if state.active_human_turn_uuid.is_none() {
                    state.active_human_turn_uuid = Some(command_uuid.clone());
                }
                if state.active_human_turn_uuid.as_deref() == Some(command_uuid.as_str()) {
                    state.human_turn_started_on_wire = true;
                }
                state.active_autonomous_wake_id = None;
                out.push((
                    true,
                    FencedDriverEvent {
                        fence: fence.clone(),
                        thread_scope: ThreadScope::Lead,
                        origin: EventOrigin::LiveTurn,
                        emitted_at: now,
                        event: DriverEvent::TurnStarted {
                            turn_id: command_uuid,
                        },
                    },
                ));
            }
        }
        ClaudeInboundFrame::StreamEvent {
            event,
            parent_tool_use_id,
            session_id,
            uuid,
            ttft_ms,
        } => {
            if let Some(ptui) = parent_tool_use_id.clone() {
                if !state.known_subagents.contains_key(&ptui) {
                    if state.is_subagent_tool_use_retired(&ptui) {
                        return Ok(out);
                    }
                    buffer_orphan_frame(
                        &mut state.orphan_child_frames,
                        &mut state.retained_orphan_bytes,
                        &ptui,
                        ClaudeInboundFrame::StreamEvent {
                            event,
                            parent_tool_use_id,
                            session_id,
                            uuid,
                            ttft_ms,
                        },
                    );
                    return Ok(out);
                }
            }
            if event["type"] == "message_start" {
                if let Some(id) = event["message"]["id"].as_str() {
                    if state.stream_item_ids.len() < 128 {
                        state
                            .stream_item_ids
                            .insert(parent_tool_use_id.clone(), id.to_owned());
                    }
                }
            } else if event["type"] == "message_stop" {
                state.stream_item_ids.remove(&parent_tool_use_id);
            }
            // Thinking streams only with `showThinkingSummaries`; otherwise the block start still
            // tells the room that the model is thinking.
            let thinking = match event["type"].as_str() {
                Some("content_block_start")
                    if matches!(
                        event["content_block"]["type"].as_str(),
                        Some("thinking" | "redacted_thinking")
                    ) =>
                {
                    Some(
                        event["content_block"]["thinking"]
                            .as_str()
                            .unwrap_or_default(),
                    )
                }
                Some("content_block_delta") if event["delta"]["type"] == "thinking_delta" => event
                    ["delta"]["thinking"]
                    .as_str()
                    .filter(|text| !text.is_empty()),
                _ => None,
            };
            if let Some(text) = thinking {
                let child_id = parent_tool_use_id
                    .as_ref()
                    .and_then(|ptui| state.known_subagents.get(ptui).cloned());
                let thread_scope = match &child_id {
                    Some(cid) => ThreadScope::Child {
                        child_id: cid.clone(),
                        native_thread_id: None,
                    },
                    None => ThreadScope::Lead,
                };
                out.push((
                    false,
                    FencedDriverEvent {
                        fence: fence.clone(),
                        thread_scope,
                        origin: state.current_origin(),
                        emitted_at: now,
                        event: DriverEvent::Thinking {
                            turn_id: state.current_turn_id(),
                            child_id,
                            item_id: state
                                .stream_item_ids
                                .get(&parent_tool_use_id)
                                .map(|id| thinking_item_id(id)),
                            text: text.to_owned(),
                            snapshot: false,
                        },
                    },
                ));
            }
            if let Some(delta_text) = event
                .get("delta")
                .and_then(|d| d.get("text"))
                .and_then(Value::as_str)
            {
                let child_id = parent_tool_use_id
                    .as_ref()
                    .and_then(|ptui| state.known_subagents.get(ptui).cloned());
                let thread_scope = match &child_id {
                    Some(cid) => ThreadScope::Child {
                        child_id: cid.clone(),
                        native_thread_id: None,
                    },
                    None => ThreadScope::Lead,
                };
                out.push((
                    false,
                    FencedDriverEvent {
                        fence: fence.clone(),
                        thread_scope,
                        origin: state.current_origin(),
                        emitted_at: now,
                        event: DriverEvent::AssistantDelta {
                            turn_id: state.current_turn_id(),
                            child_id,
                            item_id: state.stream_item_ids.get(&parent_tool_use_id).cloned(),
                            text_delta: delta_text.to_string(),
                        },
                    },
                ));
            }
        }
        ClaudeInboundFrame::Assistant {
            message,
            parent_tool_use_id,
            session_id,
            uuid,
            api_error_params,
            error,
        } => {
            if let Some(ptui) = parent_tool_use_id.clone() {
                if !state.known_subagents.contains_key(&ptui) {
                    if state.is_subagent_tool_use_retired(&ptui) {
                        return Ok(out);
                    }
                    buffer_orphan_frame(
                        &mut state.orphan_child_frames,
                        &mut state.retained_orphan_bytes,
                        &ptui,
                        ClaudeInboundFrame::Assistant {
                            message,
                            parent_tool_use_id,
                            session_id,
                            uuid,
                            api_error_params,
                            error,
                        },
                    );
                    return Ok(out);
                }
            }
            if error.as_deref() == Some("authentication_failed") {
                out.push((
                    true,
                    FencedDriverEvent {
                        fence: fence.clone(),
                        thread_scope: ThreadScope::Lead,
                        origin: state.current_origin(),
                        emitted_at: now,
                        event: DriverEvent::AuthStateChanged {
                            provider: "anthropic".into(),
                            account_id: format!("claude-seat-{}", fence.seat_id),
                            auth_state: AuthState::Expired {
                                reason: Some("HARNESS_SIGNED_OUT".into()),
                            },
                        },
                    },
                ));
            }
            if let Some(rl) = api_error_params
                .as_ref()
                .and_then(|p| p.get("rate_limit_info"))
            {
                for ev in parse_claude_rate_limit_info(
                    fence,
                    rl,
                    now,
                    &mut state.bucket_rate_limited,
                    state.actual_model.as_deref().or(Some(&state.model_slug)),
                ) {
                    out.push((true, ev));
                }
            }
            let child_id = parent_tool_use_id
                .as_ref()
                .and_then(|ptui| state.known_subagents.get(ptui).cloned());
            let thread_scope = match &child_id {
                Some(cid) => ThreadScope::Child {
                    child_id: cid.clone(),
                    native_thread_id: None,
                },
                None => ThreadScope::Lead,
            };
            let turn_id = state.current_turn_id();
            let origin = state.current_origin();
            let is_api_error = error.is_some() || message["model"] == "<synthetic>";
            let output_start = out.len();
            if let Some(blocks) = message.get("content").and_then(Value::as_array) {
                use crate::protocol::{append_bounded_text, MAX_ASSISTANT_TEXT_BYTES};
                // Keep `stream_item_ids` intact across per-block `assistant` frames (Claude emits
                // one `assistant` frame per content block: thinking, text, tool_use); it is cleared
                // on `stream_event(message_stop)` and on `Result`.
                let stream_id = state.stream_item_ids.get(&parent_tool_use_id).cloned();
                let base_id = message["id"]
                    .as_str()
                    .map(str::to_owned)
                    .or(stream_id)
                    .or(uuid);
                let mut text_buf = String::new();
                let mut text_truncated = false;
                let mut text_segments_emitted = 0usize;
                let flush_text =
                    |text_buf: &mut String,
                     text_truncated: &mut bool,
                     text_segments_emitted: &mut usize,
                     state: &mut ClaudeNormalizerState,
                     out: &mut Vec<(bool, FencedDriverEvent)>| {
                        if text_buf.is_empty() {
                            return;
                        }
                        if child_id.is_none() {
                            state.lead_assistant_text_seen = true;
                        }
                        let text = std::mem::take(text_buf);
                        let truncated = std::mem::take(text_truncated);
                        let item_id = base_id
                            .as_ref()
                            .map(|id| {
                                if *text_segments_emitted == 0 {
                                    id.clone()
                                } else {
                                    format!("{id}:part-{}", *text_segments_emitted)
                                }
                            })
                            .or_else(|| {
                                Some(format!(
                                    "claude-assistant-{}",
                                    now.timestamp_nanos_opt().unwrap_or_default()
                                ))
                            });
                        *text_segments_emitted += 1;
                        if let ThreadScope::Child { child_id, .. } = &thread_scope {
                            if state.streamed_child_ids.len() < 128 {
                                state.streamed_child_ids.insert(child_id.clone());
                            }
                        }
                        out.push((
                            true,
                            FencedDriverEvent {
                                fence: fence.clone(),
                                thread_scope: thread_scope.clone(),
                                origin,
                                emitted_at: now,
                                event: DriverEvent::AssistantSnapshot {
                                    turn_id: turn_id.clone(),
                                    item_id,
                                    text,
                                    truncated,
                                },
                            },
                        ));
                    };

                for block in blocks {
                    match block.get("type").and_then(Value::as_str) {
                        Some("text") => {
                            if let Some(part) = block.get("text").and_then(Value::as_str) {
                                if !text_truncated {
                                    text_truncated |= append_bounded_text(
                                        &mut text_buf,
                                        part,
                                        MAX_ASSISTANT_TEXT_BYTES,
                                    );
                                }
                            }
                        }
                        Some("thinking") => {
                            flush_text(
                                &mut text_buf,
                                &mut text_truncated,
                                &mut text_segments_emitted,
                                state,
                                &mut out,
                            );
                            if let Some(thought) = block
                                .get("thinking")
                                .and_then(Value::as_str)
                                .filter(|text| !text.is_empty())
                            {
                                let mut bounded = String::new();
                                append_bounded_text(
                                    &mut bounded,
                                    thought,
                                    MAX_ASSISTANT_TEXT_BYTES,
                                );
                                out.push((
                                    false,
                                    FencedDriverEvent {
                                        fence: fence.clone(),
                                        thread_scope: thread_scope.clone(),
                                        origin,
                                        emitted_at: now,
                                        event: DriverEvent::Thinking {
                                            turn_id: turn_id.clone(),
                                            child_id: child_id.clone(),
                                            item_id: base_id.as_deref().map(thinking_item_id),
                                            text: bounded,
                                            snapshot: true,
                                        },
                                    },
                                ));
                            }
                        }
                        Some("tool_use") => {
                            flush_text(
                                &mut text_buf,
                                &mut text_truncated,
                                &mut text_segments_emitted,
                                state,
                                &mut out,
                            );
                            let tool_call_id = block
                                .get("id")
                                .and_then(Value::as_str)
                                .unwrap_or_default()
                                .to_string();
                            let tool_name = block
                                .get("name")
                                .and_then(Value::as_str)
                                .unwrap_or("tool")
                                .to_string();
                            if child_id.is_some() && tool_name == "SubagentHandback" {
                                // Claude Code 2.1+ subagents deliver their final report through
                                // this tool; show it as the child's reply, not as a tool card.
                                if let Some(report) =
                                    block.pointer("/input/message").and_then(Value::as_str)
                                {
                                    text_truncated |= append_bounded_text(
                                        &mut text_buf,
                                        &redact_sensitive_text(report),
                                        MAX_ASSISTANT_TEXT_BYTES,
                                    );
                                    flush_text(
                                        &mut text_buf,
                                        &mut text_truncated,
                                        &mut text_segments_emitted,
                                        state,
                                        &mut out,
                                    );
                                }
                                if state.handback_tool_ids.len() < 64 {
                                    state.handback_tool_ids.insert(tool_call_id);
                                }
                                continue;
                            }
                            if child_id.is_none()
                                && matches!(
                                    tool_name.as_str(),
                                    "TodoWrite" | "TaskCreate" | "TaskUpdate"
                                )
                            {
                                if let Some(event) = state.update_task_list(
                                    &turn_id,
                                    &tool_name,
                                    &tool_call_id,
                                    &block["input"],
                                ) {
                                    out.push((
                                        true,
                                        FencedDriverEvent {
                                            fence: fence.clone(),
                                            thread_scope: ThreadScope::Lead,
                                            origin,
                                            emitted_at: now,
                                            event,
                                        },
                                    ));
                                }
                            }
                            if matches!(
                                tool_name.as_str(),
                                "CronCreate"
                                    | "CronDelete"
                                    | "ScheduleWakeup"
                                    | "TaskStop"
                                    | "KillShell"
                            ) && child_id.is_none()
                            {
                                if let Some(input) = block.get("input") {
                                    if state.pending_bg_tools.len() < 32 {
                                        state.pending_bg_tools.insert(
                                            tool_call_id.clone(),
                                            (tool_name.clone(), input.clone()),
                                        );
                                    }
                                }
                            }
                            if matches!(
                                tool_name.as_str(),
                                "Edit" | "MultiEdit" | "Write" | "NotebookEdit"
                            ) {
                                if let Some(input) = block.get("input").filter(|input| {
                                    input.to_string().len() <= acr_core::review::FILE_DIFF_LIMIT * 2
                                }) {
                                    if state.pending_edits.len() < 16 {
                                        state.pending_edits.insert(
                                            tool_call_id.clone(),
                                            (tool_name.clone(), input.clone()),
                                        );
                                    }
                                }
                            }
                            let input = block
                                .get("input")
                                .map(redact_claude_value)
                                .unwrap_or(Value::Null);
                            let parsed_command = Some(
                                crate::tool_parser::ToolCommandParser::parse_command(
                                    &crate::tool_parser::CLAUDE_TOOL_PARSER,
                                    &crate::tool_parser::ToolCommandContext {
                                        tool_name: &tool_name,
                                        native_name: Some(&tool_name),
                                        title: None,
                                        category: None,
                                        input: &input,
                                        locations: None,
                                    },
                                ),
                            );
                            out.push((
                                false,
                                FencedDriverEvent {
                                    fence: fence.clone(),
                                    thread_scope: thread_scope.clone(),
                                    origin,
                                    emitted_at: now,
                                    event: DriverEvent::ToolStarted {
                                        turn_id: turn_id.clone(),
                                        child_id: child_id.clone(),
                                        tool_call_id,
                                        tool_name,
                                        input,
                                        category: None,
                                        parsed_command,
                                    },
                                },
                            ));
                        }
                        _ => {}
                    }
                }
                flush_text(
                    &mut text_buf,
                    &mut text_truncated,
                    &mut text_segments_emitted,
                    state,
                    &mut out,
                );
            }
            if is_api_error
                && child_id.is_none()
                && out[output_start..]
                    .iter()
                    .all(|(_, event)| matches!(event.event, DriverEvent::AssistantSnapshot { .. }))
            {
                state
                    .held_api_error
                    .extend(out.drain(output_start..).map(|(_, event)| event));
            }
        }
        ClaudeInboundFrame::RateLimitEvent {
            rate_limit_info, ..
        } => {
            for ev in parse_claude_rate_limit_info(
                fence,
                &rate_limit_info,
                now,
                &mut state.bucket_rate_limited,
                state.actual_model.as_deref().or(Some(&state.model_slug)),
            ) {
                out.push((true, ev));
            }
        }
        ClaudeInboundFrame::Result(res) => {
            // P1.8: Reject empty OR foreign-session Result frames before touching active turn state!
            if res.session_id.trim().is_empty() {
                return Ok(out);
            }
            if let Some(ref expected_sid) = state.observed_session_id {
                if &res.session_id != expected_sid {
                    return Ok(out);
                }
            }
            if let Some(ref ruuid) = res.uuid {
                if !ruuid.is_empty() && !state.settled_result_uuids.insert(ruuid.clone()) {
                    return Ok(out);
                }
            }
            out.extend(state.take_held_api_error());
            let outcome = if res.is_error == Some(true)
                || res
                    .subtype
                    .as_deref()
                    .map(|s| s.starts_with("error"))
                    .unwrap_or(false)
            {
                let error_message = res
                    .result
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(redact_sensitive_text)
                    .or_else(|| {
                        let joined = res
                            .errors
                            .iter()
                            .map(|s| s.trim())
                            .filter(|s| !s.is_empty())
                            .collect::<Vec<_>>()
                            .join("\n");
                        (!joined.is_empty()).then(|| redact_sensitive_text(&joined))
                    })
                    .or_else(|| {
                        res.subtype
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(|s| format!("Claude turn failed ({})", redact_sensitive_text(s)))
                    })
                    .unwrap_or_else(|| "Claude turn failed".to_string());
                TurnOutcome::Failed { error_message }
            } else if res.stop_reason.as_deref() == Some("interrupted")
                || res.subtype.as_deref() == Some("interrupted")
            {
                TurnOutcome::Interrupted
            } else {
                TurnOutcome::Completed
            };

            // P1.8: Correlate result accurately: if an autonomous wake is STILL active AND the
            // newly-dispatched human turn hasn't been observed executing on wire yet, settle the
            // autonomous wake first so a late same-session wake result never clobbers a newer turn!
            let is_live_human_result = !(state.active_autonomous_wake_id.is_some()
                && (state.active_human_turn_uuid.is_none() || !state.human_turn_started_on_wire))
                && state.active_human_turn_uuid.is_some();
            // When a mid-turn steer was sent while Claude was streaming text, Claude finishes
            // the first prompt with `Result #1` BEFORE replaying the steer `User` message and
            // executing the steer (`Result #2`). Defer `TurnTerminal` while any steer UUID has
            // not yet been replayed so the live turn stays open for the steer response.
            let defer_terminal = is_live_human_result
                && matches!(outcome, TurnOutcome::Completed)
                && !state.pending_unreplayed_steer_uuids.is_empty();
            let (origin, turn_id) = if !is_live_human_result {
                let wake_id = state
                    .active_autonomous_wake_id
                    .take()
                    .unwrap_or_else(|| format!("claude-wake-{}", now.timestamp_millis()));
                (EventOrigin::AutonomousWake, wake_id)
            } else if defer_terminal {
                let human_uuid = state
                    .active_human_turn_uuid
                    .clone()
                    .unwrap_or_else(|| format!("claude-turn-{}", now.timestamp_millis()));
                state.human_turn_started_on_wire = true;
                (EventOrigin::LiveTurn, human_uuid)
            } else if let Some(human_uuid) = state.active_human_turn_uuid.take() {
                state.human_turn_started_on_wire = false;
                state.in_flight_human_uuids.remove(&human_uuid);
                state.acknowledged_human_uuids.remove(&human_uuid);
                state.pending_unreplayed_steer_uuids.clear();
                (EventOrigin::LiveTurn, human_uuid)
            } else {
                let wake_id = state
                    .active_autonomous_wake_id
                    .take()
                    .unwrap_or_else(|| format!("claude-wake-{}", now.timestamp_millis()));
                (EventOrigin::AutonomousWake, wake_id)
            };

            let host_permissions = std::mem::take(&mut state.host_permission_tool_ids);
            if state.expected_permission_mode.as_deref() == Some("auto") {
                for denied in res.permission_denials.iter().take(128) {
                    let Some(id) = crate::health::model_field(denied.get("tool_use_id"), 256)
                    else {
                        continue;
                    };
                    if host_permissions.contains(&id)
                        || denied.get("tool_name").and_then(Value::as_str)
                            == Some("AskUserQuestion")
                    {
                        continue;
                    }
                    let Some(title) = crate::health::model_field(denied.get("tool_name"), 120)
                    else {
                        continue;
                    };
                    out.push((
                        true,
                        FencedDriverEvent {
                            fence: fence.clone(),
                            thread_scope: ThreadScope::Lead,
                            origin,
                            emitted_at: now,
                            event: DriverEvent::CliReviewDecided {
                                review: acr_core::runtime::CliReviewDecision {
                                    review_id: id,
                                    turn_id: turn_id.clone(),
                                    title,
                                    choice: ApprovalChoice::RejectOnce,
                                    risk: ApprovalRiskClass::Medium,
                                },
                            },
                        },
                    ));
                }
            }

            // Atomically revoke the lead's pending control requests (flips lock-free revocation
            // flags so even replies queued under writer backpressure cannot transmit late, `P0.4`)
            // and close them in the app. Background subagents still wait for theirs.
            for native_request_id in state.take_pending_requests_for_owner(None) {
                out.push((
                    true,
                    FencedDriverEvent {
                        fence: fence.clone(),
                        thread_scope: ThreadScope::Lead,
                        origin,
                        emitted_at: now,
                        event: DriverEvent::ApprovalResolvedExternally { native_request_id },
                    },
                ));
            }

            let cost = res
                .total_cost_usd
                .filter(|total| total.is_finite() && *total >= 0.0)
                .map(|total| {
                    let previous = state.last_total_cost.replace((fence.conn_gen, total));
                    match previous {
                        Some((generation, previous))
                            if generation == fence.conn_gen && total >= previous =>
                        {
                            total - previous
                        }
                        _ => total,
                    }
                });
            let single_model = |usage: Option<&Value>| {
                let models = usage?.as_object()?;
                if models.len() != 1 {
                    return None;
                }
                let model = Value::String(models.keys().next()?.clone());
                crate::health::model_field(Some(&model), 160)
            };
            let actual_model = single_model(res.model_usage_since_last_result.as_ref())
                .or_else(|| single_model(res.model_usage.as_ref()))
                .or_else(|| state.actual_model.clone());
            if let Some(model) = &actual_model {
                out.push((
                    true,
                    FencedDriverEvent {
                        fence: fence.clone(),
                        thread_scope: ThreadScope::Lead,
                        origin,
                        emitted_at: now,
                        event: DriverEvent::TurnModelReported {
                            turn_id: turn_id.clone(),
                            actual_model: model.clone(),
                        },
                    },
                ));
            }

            if let Some(usage) = res.usage.as_ref().filter(|usage| usage.is_object()) {
                let input_tokens = usage
                    .get("input_tokens")
                    .and_then(Value::as_i64)
                    .unwrap_or(0)
                    .max(0);
                let output_tokens = usage
                    .get("output_tokens")
                    .and_then(Value::as_i64)
                    .unwrap_or(0)
                    .max(0);
                let cache_read = usage
                    .get("cache_read_input_tokens")
                    .and_then(Value::as_i64)
                    .unwrap_or(0)
                    .max(0);
                let cache_write = usage
                    .get("cache_creation_input_tokens")
                    .and_then(Value::as_i64)
                    .unwrap_or(0)
                    .max(0);
                let usage_suffix = if defer_terminal {
                    res.uuid
                        .as_deref()
                        .filter(|u| !u.is_empty())
                        .map(|u| format!("-{u}"))
                        .unwrap_or_else(|| "-pre".to_string())
                } else {
                    String::new()
                };
                out.push((
                    true,
                    FencedDriverEvent {
                        fence: fence.clone(),
                        thread_scope: ThreadScope::Lead,
                        origin,
                        emitted_at: now,
                        event: DriverEvent::UsageReported {
                            sample: UsageSample {
                                id: format!(
                                    "claude-usage-g{}-{turn_id}{usage_suffix}",
                                    fence.conn_gen
                                ),
                                seat_id: fence.seat_id.clone(),
                                harness: HarnessKind::ClaudeCode,
                                model_slug: state.model_slug.clone(),
                                actual_model,
                                harness_turn_id: turn_id.clone(),
                                child_id: None,
                                child_key: String::new(),
                                source_frame_id: format!(
                                    "claude-res-g{}-{turn_id}{usage_suffix}",
                                    fence.conn_gen
                                ),
                                accounting_mode: UsageAccountingMode::Delta,
                                input_tokens,
                                output_tokens,
                                cache_read_tokens: cache_read,
                                cache_write_tokens: cache_write,
                                estimated_cost_usd: cost,
                                cost_source: UsageCostSource::from_cost(cost),
                                is_cumulative: false,
                                observed_at: now,
                            },
                        },
                    },
                ));
            }

            if matches!(outcome, TurnOutcome::Completed) && !state.lead_assistant_text_seen {
                if let Some(result) = res.result.as_deref().filter(|text| !text.is_empty()) {
                    let mut text = String::new();
                    let truncated = crate::protocol::append_bounded_text(
                        &mut text,
                        result,
                        crate::protocol::MAX_ASSISTANT_TEXT_BYTES,
                    );
                    out.push((
                        true,
                        FencedDriverEvent {
                            fence: fence.clone(),
                            thread_scope: ThreadScope::Lead,
                            origin,
                            emitted_at: now,
                            event: DriverEvent::AssistantSnapshot {
                                turn_id: turn_id.clone(),
                                item_id: None,
                                text,
                                truncated,
                            },
                        },
                    ));
                }
            }
            state.lead_assistant_text_seen = false;
            state.stream_item_ids.clear();
            state.pending_edits.clear();
            state.pending_bg_tools.clear();
            // Only now, not when it fired: the app closes a session that waits for nothing, which
            // would cut off the turn the timer started.
            for task_id in state.take_timers(|timer| timer.fired) {
                out.push((
                    true,
                    FencedDriverEvent {
                        fence: fence.clone(),
                        thread_scope: ThreadScope::Lead,
                        origin,
                        emitted_at: now,
                        event: DriverEvent::BackgroundTaskEnded {
                            task_id,
                            status: acr_core::runtime::BackgroundTaskStatus::Completed,
                            detail: None,
                        },
                    },
                ));
            }
            if !defer_terminal {
                state.last_settled_turn = Some((turn_id.clone(), outcome.clone()));
                out.push((
                    true,
                    FencedDriverEvent {
                        fence: fence.clone(),
                        thread_scope: ThreadScope::Lead,
                        origin,
                        emitted_at: now,
                        event: DriverEvent::TurnTerminal { turn_id, outcome },
                    },
                ));
            }
        }
        ClaudeInboundFrame::User {
            message,
            parent_tool_use_id,
            session_id,
            tool_use_result,
            uuid,
            is_replay,
        } => {
            if is_replay == Some(true) && parent_tool_use_id.is_none() {
                if let Some(replay_uuid) = uuid.clone() {
                    state.pending_unreplayed_steer_uuids.remove(&replay_uuid);
                    if state.active_human_turn_uuid.as_deref() != Some(replay_uuid.as_str()) {
                        state.in_flight_human_uuids.remove(&replay_uuid);
                    } else {
                        out.push((
                            true,
                            FencedDriverEvent {
                                fence: fence.clone(),
                                thread_scope: ThreadScope::Lead,
                                origin: EventOrigin::LiveTurn,
                                emitted_at: now,
                                event: DriverEvent::CheckpointRecorded {
                                    turn_id: replay_uuid,
                                },
                            },
                        ));
                    }
                }
            }
            let child_id = match parent_tool_use_id.clone() {
                Some(id) => match state.known_subagents.get(&id) {
                    Some(child) => Some(child.clone()),
                    None => {
                        if state.is_subagent_tool_use_retired(&id) {
                            return Ok(out);
                        }
                        buffer_orphan_frame(
                            &mut state.orphan_child_frames,
                            &mut state.retained_orphan_bytes,
                            &id,
                            ClaudeInboundFrame::User {
                                message,
                                parent_tool_use_id,
                                session_id,
                                uuid,
                                is_replay,
                                tool_use_result,
                            },
                        );
                        return Ok(out);
                    }
                },
                None => None,
            };
            let thread_scope =
                child_id
                    .as_ref()
                    .map_or(ThreadScope::Lead, |child_id| ThreadScope::Child {
                        child_id: child_id.clone(),
                        native_thread_id: None,
                    });
            if let Some(blocks) = message["content"].as_array() {
                for block in blocks.iter().filter(|block| block["type"] == "tool_result") {
                    let Some(id) = block["tool_use_id"].as_str() else {
                        continue;
                    };
                    if state.handback_tool_ids.remove(id) {
                        continue;
                    }
                    let succeeded = block["is_error"].as_bool() != Some(true);
                    if child_id.is_none() && state.pending_task_creates.remove(id) {
                        let text = block["content"].as_str().or_else(|| {
                            block["content"]
                                .as_array()?
                                .iter()
                                .find_map(|value| value["text"].as_str())
                        });
                        let task_id = tool_use_result
                            .as_ref()
                            .and_then(|value| value["task"]["id"].as_str())
                            .or_else(|| {
                                let (_, rest) = text?.split_once("Task #")?;
                                let (id, _) = rest.split_once(char::is_whitespace)?;
                                Some(id)
                            });
                        if let Some(index) = state.tasks.iter().position(|(key, _)| key == id) {
                            if !succeeded {
                                state.tasks.remove(index);
                                out.push((
                                    true,
                                    FencedDriverEvent {
                                        fence: fence.clone(),
                                        thread_scope: ThreadScope::Lead,
                                        origin: state.current_origin(),
                                        emitted_at: now,
                                        event: DriverEvent::TaskListUpdated {
                                            turn_id: state.current_turn_id(),
                                            source_label: "TodoWrite".into(),
                                            items: state
                                                .tasks
                                                .iter()
                                                .map(|(_, item)| item.clone())
                                                .collect(),
                                        },
                                    },
                                ));
                            } else if let Some(task_id) = task_id {
                                state.tasks[index].0 = task_id.to_owned();
                            }
                        }
                    }
                    if let Some((tool, input)) =
                        state.pending_bg_tools.remove(id).filter(|_| succeeded)
                    {
                        for ev in claude_bg_tool_result_events(
                            state,
                            id,
                            &tool,
                            &input,
                            tool_use_result.as_ref().unwrap_or(block),
                        ) {
                            out.push((
                                true,
                                FencedDriverEvent {
                                    fence: fence.clone(),
                                    thread_scope: ThreadScope::Lead,
                                    origin: state.current_origin(),
                                    emitted_at: now,
                                    event: ev,
                                },
                            ));
                        }
                    }
                    if let Some((tool, input)) =
                        state.pending_edits.remove(id).filter(|_| succeeded)
                    {
                        let result = tool_use_result.as_ref().unwrap_or(block);
                        let path = input["file_path"]
                            .as_str()
                            .or_else(|| input["notebook_path"].as_str());
                        if let Some(path) = path {
                            let edits = claude_file_edits(&tool, &input, result);
                            for (before, after, patch, whole_file) in edits {
                                out.push((
                                    true,
                                    FencedDriverEvent {
                                        fence: fence.clone(),
                                        thread_scope: thread_scope.clone(),
                                        origin: state.current_origin(),
                                        emitted_at: now,
                                        event: DriverEvent::FileEdited {
                                            turn_id: state.current_turn_id(),
                                            path: path.into(),
                                            before,
                                            after,
                                            patch,
                                            whole_file,
                                            change_kind: None,
                                            old_path: None,
                                        },
                                    },
                                ));
                            }
                        }
                    }
                    let output_summary =
                        extract_claude_tool_output_summary(block, tool_use_result.as_ref());
                    let redacted_content = block.get("content").map(redact_claude_value);
                    let parsed_output = crate::tool_parser::ToolCommandParser::parse_output(
                        &crate::tool_parser::CLAUDE_TOOL_PARSER,
                        "",
                        redacted_content.as_ref(),
                        output_summary.as_deref(),
                    );
                    out.push((
                        false,
                        FencedDriverEvent {
                            fence: fence.clone(),
                            thread_scope: thread_scope.clone(),
                            origin: state.current_origin(),
                            emitted_at: now,
                            event: DriverEvent::ToolCompleted {
                                turn_id: state.current_turn_id(),
                                child_id: child_id.clone(),
                                tool_call_id: id.to_owned(),
                                succeeded,
                                output_summary,
                                parsed_output,
                            },
                        },
                    ));
                }
            }
        }
        ClaudeInboundFrame::ControlResponse { .. } | ClaudeInboundFrame::Unknown => {}
    }

    Ok(out)
}

/// Drops every `tool_use_id` alias and idle/resumable record for a retired Claude subagent.
fn forget_claude_subagent(state: &mut ClaudeNormalizerState, task_id: &str) {
    let retired_tuids: Vec<String> = state
        .known_subagents
        .iter()
        .filter_map(|(tuid, id)| (id == task_id).then(|| tuid.clone()))
        .collect();
    for tuid in retired_tuids {
        state.mark_subagent_tool_use_retired(&tuid);
        if let Some(removed) = state.orphan_child_frames.remove(&tuid) {
            let removed_bytes: usize = removed.iter().map(estimate_claude_frame_bytes).sum();
            state.retained_orphan_bytes = state
                .retained_orphan_bytes
                .saturating_sub(removed_bytes);
        }
    }
    state.known_subagents.retain(|_, id| id != task_id);
    state.resumable_subagents.remove(task_id);
    state.idle_subagents.retain(|id| id != task_id);
}

fn estimate_claude_frame_bytes(frame: &ClaudeInboundFrame) -> usize {
    match frame {
        ClaudeInboundFrame::StreamEvent { event, .. } => event.to_string().len() + 128,
        ClaudeInboundFrame::Assistant { message, .. } => message.to_string().len() + 128,
        _ => 256,
    }
}

/// Holds a frame of a subagent that is not announced yet. Frames past the limits are dropped: they
/// belong to a subagent the app does not show, so they cut nothing from the lead's own text.
fn buffer_orphan_frame(
    map: &mut HashMap<String, Vec<ClaudeInboundFrame>>,
    retained_bytes: &mut usize,
    ptui: &str,
    frame: ClaudeInboundFrame,
) {
    let est = estimate_claude_frame_bytes(&frame);
    let fits = (map.contains_key(ptui) || map.len() < MAX_ORPHAN_KEYS)
        && retained_bytes.saturating_add(est) <= crate::transport::MAX_RETAINED_INBOUND_BYTES
        && map
            .get(ptui)
            .is_none_or(|frames| frames.len() < MAX_FRAMES_PER_ORPHAN);
    if !fits {
        tracing::debug!("dropping output of an unannounced claude subagent");
        return;
    }
    *retained_bytes = retained_bytes.saturating_add(est);
    map.entry(ptui.to_string()).or_default().push(frame);
}

pub fn quota_events_from_claude_get_usage(
    fence: &SessionFence,
    body: &Value,
    observed_at: DateTime<Utc>,
) -> Vec<FencedDriverEvent> {
    let mut events = Vec::new();
    // P1.14: Consistent seat-scoped account identity across get_usage, rate_limit_event, and ApiRetry.
    let account_id = format!("claude-seat-{}", fence.seat_id);
    let Some(rl) = body.get("rate_limits") else {
        return events;
    };
    for bucket in ["five_hour", "seven_day"] {
        let Some(win) = rl.get(bucket).and_then(Value::as_object) else {
            continue;
        };
        let util = win
            .get("utilization")
            .and_then(Value::as_f64)
            .filter(|value| value.is_finite() && *value >= 0.0)
            .map(|percent| (percent / 100.0).min(1.0));
        let resets_at = win
            .get("resets_at")
            .and_then(Value::as_str)
            .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
            .map(|dt| dt.with_timezone(&Utc));
        events.push(FencedDriverEvent {
            fence: fence.clone(),
            thread_scope: ThreadScope::Lead,
            origin: EventOrigin::LiveTurn,
            emitted_at: observed_at,
            event: DriverEvent::AccountQuotaUpdated {
                quota: AccountQuotaRecord {
                    provider: "anthropic".to_string(),
                    account_id: account_id.clone(),
                    limit_bucket: bucket.to_string(),
                    utilization: util,
                    resets_at,
                    source: "claude.control.get_usage".to_string(),
                    observed_at,
                    confidence: QuotaConfidence::Authoritative,
                },
            },
        });
    }
    events
}

/// Parses Claude `rate_limit_event` & blocked `api_error_params.rate_limit_info` including
/// `unifiedWindows`, overage status, seat-scoped account ID, and multi-bucket recovery
/// (`AuthState::Ok` ONLY when ALL tracked buckets recover, `P1.14`).
fn parse_claude_rate_limit_info(
    fence: &SessionFence,
    info: &Value,
    observed_at: DateTime<Utc>,
    bucket_rate_limited: &mut HashMap<String, bool>,
    model: Option<&str>,
) -> Vec<FencedDriverEvent> {
    let mut events = Vec::new();
    use acr_core::harness_health::{claude_quota_model, QuotaGate};
    let account_id = format!("claude-seat-{}", fence.seat_id);
    let mut unified_limit = None;
    let previously_limited = bucket_rate_limited.values().any(|&limited| limited);
    let windows = info.get("unifiedWindows").and_then(Value::as_object);

    if let Some(unified) = windows {
        for (bucket, win) in unified {
            let util = win
                .get("utilization")
                .and_then(Value::as_f64)
                .filter(|value| value.is_finite() && *value >= 0.0)
                .map(|fraction| fraction.min(1.0));
            let resets_at = parse_timestamp(win.get("resetsAt").or_else(|| win.get("resets_at")));
            let gate = QuotaGate::from_status(win, info, claude_quota_model(bucket));
            let limited = gate.applies_to(model)
                && gate.blocked()
                && resets_at.is_none_or(|at| at > observed_at);
            if gate.limited.is_some() || gate.using_overage {
                let auth_bucket = gate.auth_bucket(bucket);
                bucket_rate_limited.insert(auth_bucket.clone(), limited);
                if limited
                    && unified_limit.as_ref().is_none_or(
                        |(_, previous): &(String, Option<DateTime<Utc>>)| {
                            (resets_at.is_none(), resets_at) > (previous.is_none(), *previous)
                        },
                    )
                {
                    unified_limit = Some((auth_bucket, resets_at));
                }
            }
            events.push(FencedDriverEvent {
                fence: fence.clone(),
                thread_scope: ThreadScope::Lead,
                origin: EventOrigin::LiveTurn,
                emitted_at: observed_at,
                event: DriverEvent::AccountQuotaUpdated {
                    quota: AccountQuotaRecord {
                        provider: "anthropic".to_string(),
                        account_id: account_id.clone(),
                        limit_bucket: bucket.clone(),
                        utilization: util,
                        resets_at,
                        source: "claude.rate_limit_event.unifiedWindows".to_string(),
                        observed_at,
                        confidence: QuotaConfidence::Authoritative,
                    },
                },
            });
        }
    }

    let bucket = info
        .get("rateLimitType")
        .and_then(Value::as_str)
        .unwrap_or("five_hour")
        .to_string();
    let resets_at = parse_timestamp(info.get("resetsAt").or_else(|| info.get("resets_at")));
    let util = info
        .get("utilization")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite() && *value >= 0.0)
        .map(|fraction| fraction.min(1.0));

    if events.is_empty() || util.is_some() {
        events.push(FencedDriverEvent {
            fence: fence.clone(),
            thread_scope: ThreadScope::Lead,
            origin: EventOrigin::LiveTurn,
            emitted_at: observed_at,
            event: DriverEvent::AccountQuotaUpdated {
                quota: AccountQuotaRecord {
                    provider: "anthropic".to_string(),
                    account_id: account_id.clone(),
                    limit_bucket: bucket.clone(),
                    utilization: util,
                    resets_at,
                    source: "claude.rate_limit_event".to_string(),
                    observed_at,
                    confidence: QuotaConfidence::Authoritative,
                },
            },
        });
    }

    let mut gate = QuotaGate::from_status(info, info, claude_quota_model(&bucket));
    if windows.is_some_and(|windows| !windows.is_empty())
        && info.get("rateLimitType").is_none()
        && gate.model.is_none()
    {
        gate.limited = None;
    }
    let auth_bucket = gate.auth_bucket(&bucket);
    let direct_limited =
        gate.applies_to(model) && gate.blocked() && resets_at.is_none_or(|at| at > observed_at);
    if gate.using_overage {
        bucket_rate_limited.clear();
    } else if gate.limited.is_some() {
        bucket_rate_limited.insert(auth_bucket.clone(), direct_limited);
    }
    if let Some((bucket, resets_at)) =
        unified_limit.or_else(|| direct_limited.then_some((auth_bucket, resets_at)))
    {
        bucket_rate_limited.insert(bucket.clone(), true);
        events.push(FencedDriverEvent {
            fence: fence.clone(),
            thread_scope: ThreadScope::Lead,
            origin: EventOrigin::LiveTurn,
            emitted_at: observed_at,
            event: DriverEvent::AuthStateChanged {
                provider: "anthropic".to_string(),
                account_id,
                auth_state: AuthState::RateLimited {
                    bucket,
                    reset_at: resets_at,
                },
            },
        });
    } else if gate.using_overage
        || previously_limited && !bucket_rate_limited.values().any(|&limited| limited)
    {
        events.push(FencedDriverEvent {
            fence: fence.clone(),
            thread_scope: ThreadScope::Lead,
            origin: EventOrigin::LiveTurn,
            emitted_at: observed_at,
            event: DriverEvent::AuthStateChanged {
                provider: "anthropic".to_string(),
                account_id,
                auth_state: AuthState::Ok,
            },
        });
    }
    events
}

fn parse_timestamp(val: Option<&Value>) -> Option<DateTime<Utc>> {
    val.and_then(|v| {
        v.as_i64()
            .and_then(|s| DateTime::from_timestamp(s, 0))
            .or_else(|| {
                v.as_str()
                    .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
                    .map(|d| d.with_timezone(&Utc))
            })
    })
}

fn classify_claude_tool_risk(tool_name: &str, payload: &str) -> ApprovalRiskClass {
    match tool_name {
        "Read" | "Glob" | "Grep" => ApprovalRiskClass::Low,
        "Edit" | "Write" | "MultiEdit" => ApprovalRiskClass::Medium,
        "Bash" | "PowerShell" => {
            if payload.contains("rm -rf") || payload.contains("git push") {
                ApprovalRiskClass::High
            } else {
                ApprovalRiskClass::Medium
            }
        }
        _ => ApprovalRiskClass::Medium,
    }
}

/// Builds the `accept` reply for a form elicitation, typing each answer as its schema asks.
fn build_claude_elicitation_form_reply(
    request_id: String,
    pending: &PendingClaudeControlRequest,
    answers: BTreeMap<String, Vec<String>>,
) -> DriverResult<ClaudeControlResponseOut> {
    let content = elicitation_content(&pending.elicitation_fields, &answers)?;
    Ok(ClaudeControlResponseOut {
        kind: "control_response",
        response: ClaudeControlResponseInnerOut::Success {
            request_id,
            response: json!({ "action": "accept", "content": content }),
        },
    })
}

fn standard_claude_choices() -> Vec<OfferedApprovalChoice> {
    vec![
        OfferedApprovalChoice {
            choice_id: "allow".to_string(),
            normalized_choice: ApprovalChoice::AllowOnce,
            label: "Allow".to_string(),
        },
        OfferedApprovalChoice {
            choice_id: "deny".to_string(),
            normalized_choice: ApprovalChoice::RejectOnce,
            label: "Deny".to_string(),
        },
        OfferedApprovalChoice {
            choice_id: "cancel".to_string(),
            normalized_choice: ApprovalChoice::Cancel,
            label: "Deny & Interrupt".to_string(),
        },
    ]
}

fn claude_allow_for_session_choice() -> OfferedApprovalChoice {
    OfferedApprovalChoice {
        choice_id: "allowForSession".to_string(),
        normalized_choice: ApprovalChoice::AllowAlways,
        label: "Always allow in session".to_string(),
    }
}

const MAX_SESSION_PERMISSION_UPDATES: usize = 8;
const MAX_SESSION_PERMISSION_RULES: usize = 16;
const MAX_SESSION_RULE_CONTENT_BYTES: usize = 4096;

/// The `permission_suggestions` Claude Code sent with a `can_use_tool` request that may be granted
/// for the session, rewritten as `updatedPermissions` entries.
///
/// Kept: `addRules` with `behavior: "allow"` whose every rule names this tool (or, for an MCP
/// tool `mcp__server__tool`, its own server `mcp__server`). Shell rules must carry a pattern, so
/// a bare `Bash` rule never allows every command. `destination` is forced to `session`, so
/// nothing is written to the user's or project's settings files. Dropped: `setMode` (it would
/// change the approval mode behind the app's back), directory and removal updates, and anything
/// malformed or oversized.
pub fn claude_session_permissions(tool_name: &str, suggestions: &[Value]) -> Vec<Value> {
    let own_server = tool_name
        .strip_prefix("mcp__")
        .and_then(|rest| rest.split_once("__"))
        .map(|(server, _)| format!("mcp__{server}"))
        .filter(|server| server.len() > "mcp__".len());
    let rule_fits = |rule: &Value| -> Option<Value> {
        let rule = rule.as_object()?;
        let name = rule.get("toolName")?.as_str()?;
        if name != tool_name && Some(name) != own_server.as_deref() {
            return None;
        }
        let content = match rule.get("ruleContent") {
            None | Some(Value::Null) => None,
            Some(Value::String(content))
                if !content.trim().is_empty()
                    && content.len() <= MAX_SESSION_RULE_CONTENT_BYTES
                    && !content.contains('\0') =>
            {
                Some(content.clone())
            }
            Some(_) => return None,
        };
        if content.is_none() && matches!(name, "Bash" | "PowerShell") {
            return None;
        }
        let mut kept = serde_json::Map::new();
        kept.insert("toolName".into(), Value::String(name.to_owned()));
        if let Some(content) = content {
            kept.insert("ruleContent".into(), Value::String(content));
        }
        Some(Value::Object(kept))
    };
    suggestions
        .iter()
        .filter(|update| {
            update.get("type").and_then(Value::as_str) == Some("addRules")
                && update.get("behavior").and_then(Value::as_str) == Some("allow")
        })
        .filter_map(|update| {
            let rules = update.get("rules")?.as_array()?;
            if rules.is_empty() || rules.len() > MAX_SESSION_PERMISSION_RULES {
                return None;
            }
            let kept: Option<Vec<Value>> = rules.iter().map(rule_fits).collect();
            Some(json!({
                "type": "addRules",
                "rules": kept?,
                "behavior": "allow",
                "destination": "session",
            }))
        })
        .take(MAX_SESSION_PERMISSION_UPDATES)
        .collect()
}

/// Extracts redacted rule objects from filtered Claude `updatedPermissions` so both the approval
/// card and daemon action digest serialize unambiguous JSON boundaries for session grant scope.
fn redacted_claude_session_grant_rules(session_permissions: &[Value]) -> Vec<Value> {
    let mut rules = Vec::new();
    for update in session_permissions {
        let Some(entries) = update.get("rules").and_then(Value::as_array) else {
            continue;
        };
        for rule in entries {
            let Some(tool) = rule.get("toolName").and_then(Value::as_str) else {
                continue;
            };
            let mut obj = serde_json::Map::new();
            obj.insert("toolName".into(), Value::String(redact_sensitive_text(tool)));
            if let Some(content) = rule.get("ruleContent").and_then(Value::as_str) {
                obj.insert(
                    "ruleContent".into(),
                    Value::String(redact_sensitive_text(content)),
                );
            }
            let entry = Value::Object(obj);
            if !rules.contains(&entry) {
                rules.push(entry);
            }
        }
    }
    rules
}

/// Names the tool, and for an MCP tool (`mcp__server__tool`) its server, so browser, computer use
/// and other MCP steps are recognizable at a glance.
fn claude_tool_approval_title(tool_name: &str) -> String {
    let tool_name = crate::edit_report::bounded(&redact_sensitive_text(tool_name), 200);
    match tool_name
        .strip_prefix("mcp__")
        .and_then(|rest| rest.split_once("__"))
        .filter(|(server, tool)| !server.is_empty() && !tool.is_empty())
    {
        Some((server, tool)) => format!("Approve {server} tool `{tool}`"),
        None => format!("Approve Claude tool `{tool_name}`"),
    }
}

fn parse_ask_user_questions(input: &Value) -> Vec<InteractiveQuestion> {
    let Some(arr) = input.get("questions").and_then(Value::as_array) else {
        return Vec::new();
    };
    arr.iter()
        .enumerate()
        .map(|(idx, q)| {
            let prompt = q
                .get("question")
                .and_then(Value::as_str)
                .unwrap_or("Question")
                .to_string();
            let lower = prompt.to_ascii_lowercase();
            // P0.4: Explicit `isSecret: false` CANNOT suppress secret prompt heuristic!
            let explicit_secret = q
                .get("isSecret")
                .or_else(|| q.get("is_secret"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let heuristic_secret = lower.contains("password")
                || lower.contains("api key")
                || lower.contains("secret")
                || lower.contains("passphrase")
                || lower.contains("token");
            let is_secret = explicit_secret || heuristic_secret;
            let options = q
                .get("options")
                .and_then(Value::as_array)
                .map(|opts| {
                    opts.iter()
                        .map(|o| {
                            let label = o
                                .get("label")
                                .and_then(Value::as_str)
                                .unwrap_or("Option")
                                .to_string();
                            InteractiveQuestionOption {
                                id: label.clone(),
                                label,
                                description: o
                                    .get("description")
                                    .and_then(Value::as_str)
                                    .map(String::from),
                            }
                        })
                        .collect()
                })
                .unwrap_or_default();
            InteractiveQuestion {
                // Headers repeat ("Choice" twice is common), so the id is the position; the reply
                // maps it back to the question's text, which is how Claude reads the answers.
                question_id: format!("q-{idx}"),
                prompt,
                options,
                multi_select: q
                    .get("multiSelect")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                allow_freeform: true,
                is_secret,
                optional: false,
                default_answers: Vec::new(),
                rules: None,
            }
        })
        .collect()
}

pub fn build_claude_command_catalog(
    slash_commands: &[String],
    terminal_slash_commands: &[String],
    skills: &[String],
) -> Vec<CommandEntry> {
    let term_set: HashSet<&str> = terminal_slash_commands
        .iter()
        .map(|cmd| cmd.trim_start_matches('/'))
        .collect();
    let mut entries = Vec::new();
    let mut seen = HashSet::new();
    for cmd in slash_commands.iter().chain(terminal_slash_commands) {
        let clean = cmd.trim_start_matches('/');
        if clean.is_empty() || clean == "clear" || clean.starts_with("__") || !seen.insert(clean) {
            continue;
        }
        let exec_class = if term_set.contains(clean)
            || clean == "usage"
            || acr_core::command_registry::is_terminal_command(clean)
        {
            CommandExecClass::PtyOnly
        } else if matches!(clean, "model" | "stop") {
            CommandExecClass::MappedRpc
        } else {
            CommandExecClass::Passthrough
        };
        let description = match clean {
            "compact" => Some("Compact conversation history to free up context".to_string()),
            "model" => Some("Switch the active Claude model".to_string()),
            "stop" => Some("Interrupt the current Claude turn".to_string()),
            _ => None,
        };
        entries.push(CommandEntry {
            command_id: format!("claude:{clean}"),
            display_name: format!("/{clean}"),
            native_spelling: format!("/{clean}"),
            description,
            source: CommandSource::Claude,
            exec_class,
            availability: CommandAvailability::Available,
            arg_hint: None,
            arg_schema: CommandArgSchema::None,
            has_shell_pre_exec: false,
            unverified: false,
            scheduling_policy: match exec_class {
                CommandExecClass::MappedRpc => CommandSchedulingPolicy::ImmediateControl,
                _ => CommandSchedulingPolicy::QueueOnTurnSlot,
            },
        });
    }
    for skill in skills {
        let clean = skill.trim_start_matches('/');
        if clean.is_empty() || clean == "clear" || clean.starts_with("__") {
            continue;
        }
        // Preserve `terminal_slash_commands` (`PtyOnly`) precedence over skills with the same name
        // (e.g. live Claude lists `doctor` in both `terminal_slash_commands` and `skills`).
        if term_set.contains(clean)
            || clean == "usage"
            || acr_core::command_registry::is_terminal_command(clean)
        {
            continue;
        }
        entries.retain(|entry| entry.native_spelling.strip_prefix('/') != Some(clean));
        if let Some(mut entry) =
            acr_core::command_registry::skill_command(clean, None, None, clean.contains(':'), false)
        {
            // Claude can run dynamic shell substitutions before a tool permission request.
            entry.has_shell_pre_exec = true;
            entries.push(entry);
        }
    }
    entries
}

fn clean_claude_command_text(text: &str) -> Option<String> {
    let cleaned: String =
        redact_sensitive_text(&acr_core::redaction::strip_bidi_overrides(text.trim()))
            .chars()
            .take(300)
            .collect();
    (!cleaned.is_empty()).then_some(cleaned)
}

/// Parses Claude `initialize.commands` or `system:commands_changed.commands` rows into
/// deduplicated `CommandEntry` values (deduplicated by `native_spelling` and `command_id`).
pub fn parse_claude_command_rows(rows: &[Value]) -> Vec<CommandEntry> {
    use acr_core::command_registry::{native_plan_command, skill_command};

    let mut entries = vec![native_plan_command(false)];
    let mut seen_ids = HashSet::new();
    let mut seen_spellings = HashSet::new();
    seen_ids.insert("plan".to_owned());
    seen_spellings.insert("/plan".to_owned());

    for row in rows.iter().take(500) {
        let Some(name) = row["name"].as_str().or_else(|| row.as_str()) else {
            continue;
        };
        let clean_name = name.trim_start_matches('/');
        if clean_name.is_empty()
            || clean_name == "plan"
            || clean_name == "clear"
            || clean_name.starts_with("__")
            || row["userInvocable"].as_bool() == Some(false)
            || row["user-invocable"].as_bool() == Some(false)
        {
            continue;
        }
        let source = row["source"].as_str().or_else(|| row["type"].as_str());
        let is_builtin = row["builtin"].as_bool() == Some(true)
            || matches!(source, Some("builtin" | "built-in"));
        let native = is_builtin || matches!(clean_name, "compact" | "model" | "stop" | "usage");
        let description = row["menuDescription"]
            .as_str()
            .or_else(|| row["description"].as_str());
        let arg_hint = row["argumentHint"]
            .as_str()
            .or_else(|| row["argHint"].as_str());
        let entry = if native {
            build_claude_command_catalog(&[clean_name.to_owned()], &[], &[])
                .pop()
                .map(|mut entry| {
                    entry.description = description
                        .and_then(clean_claude_command_text)
                        .or(entry.description);
                    if let Some(hint) = arg_hint.and_then(clean_claude_command_text) {
                        entry.arg_hint = Some(hint.clone());
                        entry.arg_schema = CommandArgSchema::Freeform { hint };
                    }
                    entry
                })
        } else {
            skill_command(
                clean_name,
                description,
                arg_hint,
                clean_name.contains(':') || source == Some("plugin"),
                false,
            )
        };
        if let Some(mut entry) = entry {
            if seen_ids.insert(entry.command_id.clone())
                && seen_spellings.insert(entry.native_spelling.clone())
            {
                if !native {
                    entry.has_shell_pre_exec = row["hasShellPreExec"].as_bool().unwrap_or(true);
                }
                entries.push(entry);
            }
        }
    }
    entries
}

fn extract_claude_tool_output_summary(
    block: &Value,
    tool_use_result: Option<&Value>,
) -> Option<String> {
    const MAX_TOOL_OUTPUT_SUMMARY_BYTES: usize = 4096;
    let mut text = String::new();
    if let Some(content) = block.get("content") {
        match content {
            Value::String(s) => {
                let trimmed = s.trim();
                if !trimmed.is_empty() {
                    crate::protocol::append_bounded_text(
                        &mut text,
                        &redact_sensitive_text(trimmed),
                        MAX_TOOL_OUTPUT_SUMMARY_BYTES,
                    );
                }
            }
            Value::Array(items) => {
                for item in items {
                    if let Some(piece) = item
                        .get("text")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        if !text.is_empty() {
                            crate::protocol::append_bounded_text(
                                &mut text,
                                "\n",
                                MAX_TOOL_OUTPUT_SUMMARY_BYTES,
                            );
                        }
                        if crate::protocol::append_bounded_text(
                            &mut text,
                            &redact_sensitive_text(piece),
                            MAX_TOOL_OUTPUT_SUMMARY_BYTES,
                        ) {
                            break;
                        }
                    }
                }
            }
            _ => {}
        }
    }
    if text.is_empty() {
        if let Some(result) = tool_use_result {
            match result {
                Value::String(s) => {
                    let trimmed = s.trim();
                    if !trimmed.is_empty() {
                        crate::protocol::append_bounded_text(
                            &mut text,
                            &redact_sensitive_text(trimmed),
                            MAX_TOOL_OUTPUT_SUMMARY_BYTES,
                        );
                    }
                }
                Value::Object(map) => {
                    for key in ["stdout", "stderr", "content", "text", "result"] {
                        if let Some(piece) = map
                            .get(key)
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                        {
                            if !text.is_empty() {
                                crate::protocol::append_bounded_text(
                                    &mut text,
                                    "\n",
                                    MAX_TOOL_OUTPUT_SUMMARY_BYTES,
                                );
                            }
                            if crate::protocol::append_bounded_text(
                                &mut text,
                                &redact_sensitive_text(piece),
                                MAX_TOOL_OUTPUT_SUMMARY_BYTES,
                            ) {
                                break;
                            }
                        }
                    }
                }
                _ => {}
            }
        }
    }
    (!text.is_empty()).then_some(text)
}

/// Validates and builds the outbound `control_response` JSON for a LIVE pending approval (`P0.4`).
pub fn build_validated_claude_approval_reply(
    request_id: String,
    pending: &PendingClaudeControlRequest,
    choice_id: Option<&str>,
    choice: ApprovalChoice,
) -> DriverResult<ClaudeControlResponseOut> {
    if pending.is_ask_user_question {
        return Err(DriverError::InvalidApprovalChoice(
            "cannot resolve AskUserQuestion via ResolveApproval".into(),
        ));
    }
    if let Some(cid) = choice_id {
        let found = pending
            .offered_choices
            .iter()
            .find(|o| o.choice_id == cid)
            .ok_or_else(|| {
                DriverError::InvalidApprovalChoice(format!(
                    "choice_id `{cid}` was not offered for this Claude control request"
                ))
            })?;
        // P0.4: Reject contradictory `(choice_id, choice)` pairs!
        if found.normalized_choice != choice {
            return Err(DriverError::InvalidApprovalChoice(format!(
                "choice_id `{cid}` maps to {:?}, contradicting requested {:?}",
                found.normalized_choice, choice
            )));
        }
    } else if !pending.offered_choices.is_empty()
        && !pending
            .offered_choices
            .iter()
            .any(|offered| offered.normalized_choice == choice)
    {
        return Err(DriverError::InvalidApprovalChoice(format!(
            "requested choice {choice:?} was not offered for this Claude control request"
        )));
    }
    let body = if pending.is_mcp_elicitation {
        if !pending.elicitation_fields.is_empty()
            && matches!(
                choice,
                ApprovalChoice::AllowOnce | ApprovalChoice::AllowAlways
            )
        {
            return Err(DriverError::InvalidApprovalChoice(
                "an MCP elicitation form is accepted by submitting its answers".into(),
            ));
        }
        let action = match choice {
            ApprovalChoice::AllowOnce | ApprovalChoice::AllowAlways => "accept",
            ApprovalChoice::Cancel => "cancel",
            _ => "decline",
        };
        json!({ "action": action })
    } else {
        match choice {
            ApprovalChoice::AllowOnce => json!({
                "behavior": "allow",
                "updatedInput": pending.original_input.clone(),
            }),
            // Claude Code applies `updatedPermissions` natively, so later calls the rules cover
            // run without asking for the rest of the session.
            ApprovalChoice::AllowAlways if !pending.session_permissions.is_empty() => json!({
                "behavior": "allow",
                "updatedInput": pending.original_input.clone(),
                "updatedPermissions": pending.session_permissions.clone(),
            }),
            ApprovalChoice::AllowAlways => {
                return Err(DriverError::InvalidApprovalChoice(
                    "Claude offered no session permission for this tool".into(),
                ));
            }
            ApprovalChoice::Cancel => json!({
                "behavior": "deny",
                "message": "The user cancelled this request.",
                "interrupt": true,
            }),
            ApprovalChoice::RejectOnce | ApprovalChoice::RejectAlways => json!({
                "behavior": "deny",
                "message": "The user denied this tool call.",
                "interrupt": false,
            }),
        }
    };
    Ok(ClaudeControlResponseOut {
        kind: "control_response",
        response: ClaudeControlResponseInnerOut::Success {
            request_id,
            response: body,
        },
    })
}

/// The text of the `AskUserQuestion` question behind a `q-{index}` id. Claude Code keys `answers` by
/// this text (an answer under the header, or a list, reads as "The user did not answer").
fn ask_user_question_text(pending: &PendingClaudeControlRequest, question_id: &str) -> String {
    question_id
        .strip_prefix("q-")
        .and_then(|index| index.parse::<usize>().ok())
        .and_then(|index| {
            pending
                .original_input
                .pointer(&format!("/questions/{index}/question"))
        })
        .and_then(Value::as_str)
        .unwrap_or(question_id)
        .to_owned()
}

/// Validates and builds the outbound `AskUserQuestion` reply, keyed by question text with one
/// string per question, validating offered option values (`P0.4`, `P2.3`).
pub fn build_validated_claude_user_input_reply(
    request_id: String,
    pending: &PendingClaudeControlRequest,
    answers: BTreeMap<String, Vec<String>>,
) -> DriverResult<ClaudeControlResponseOut> {
    if pending.is_mcp_elicitation && !pending.elicitation_fields.is_empty() {
        return build_claude_elicitation_form_reply(request_id, pending, answers);
    }
    if !pending.is_ask_user_question {
        return Err(DriverError::InvalidApprovalChoice(
            "cannot resolve tool approval via SubmitUserInput".into(),
        ));
    }
    let mut updated = pending.original_input.clone();
    let mut answer_map = serde_json::Map::new();
    for (k, vals) in answers {
        let Some(&is_multi) = pending.question_multi_select.get(&k) else {
            return Err(DriverError::InvalidApprovalChoice(format!(
                "unknown AskUserQuestion id `{k}`"
            )));
        };
        if let Some((offered_opts, allow_freeform)) = pending.question_options.get(&k) {
            if !allow_freeform && !offered_opts.is_empty() {
                for v in &vals {
                    if !offered_opts.iter().any(|o| o == v) {
                        return Err(DriverError::InvalidApprovalChoice(format!(
                            "AskUserQuestion `{k}` received unoffered option value"
                        )));
                    }
                }
            }
        }
        if is_multi {
            if vals.is_empty() {
                return Err(DriverError::InvalidApprovalChoice(format!(
                    "multi-select AskUserQuestion `{k}` requires at least one selection"
                )));
            }
            // Claude Code reads one string per question: several picks joined by ", ".
            answer_map.insert(
                ask_user_question_text(pending, &k),
                Value::String(vals.join(", ")),
            );
        } else {
            if vals.len() > 1 {
                return Err(DriverError::InvalidApprovalChoice(format!(
                    "single-select AskUserQuestion `{k}` received {} answers (refusing silent truncation)",
                    vals.len()
                )));
            }
            answer_map.insert(
                ask_user_question_text(pending, &k),
                Value::String(vals.into_iter().next().unwrap_or_default()),
            );
        }
    }
    if let Some(obj) = updated.as_object_mut() {
        obj.insert("answers".to_string(), Value::Object(answer_map));
    }
    Ok(ClaudeControlResponseOut {
        kind: "control_response",
        response: ClaudeControlResponseInnerOut::Success {
            request_id,
            response: json!({
                "behavior": "allow",
                "updatedInput": updated,
            }),
        },
    })
}

#[cfg(test)]
mod peer_wake_quota_tests {
    use super::*;

    fn fence() -> SessionFence {
        SessionFence {
            seat_id: "quota-seat".into(),
            connection_id: "quota-connection".into(),
            daemon_epoch: 1,
            conn_gen: 1,
            harness_session_id: None,
        }
    }

    fn utilization(events: &[FencedDriverEvent]) -> Option<f64> {
        events
            .iter()
            .find_map(|event| match &event.event {
                DriverEvent::AccountQuotaUpdated { quota } => Some(quota.utilization),
                _ => None,
            })
            .expect("quota event")
    }

    fn limited(events: &[FencedDriverEvent]) -> bool {
        events.iter().any(|event| {
            matches!(
                event.event,
                DriverEvent::AuthStateChanged {
                    auth_state: AuthState::RateLimited { .. },
                    ..
                }
            )
        })
    }

    #[test]
    fn get_usage_uses_percentages_including_one_percent() {
        for (value, expected) in [(1.0, Some(0.01)), (100.0, Some(1.0)), (-1.0, None)] {
            let events = quota_events_from_claude_get_usage(
                &fence(),
                &serde_json::json!({ "rate_limits": { "five_hour": { "utilization": value } } }),
                Utc::now(),
            );
            assert_eq!(utilization(&events), expected);
            assert!(!limited(&events));
        }
    }

    #[test]
    fn live_rate_uses_explicit_limits_and_respects_model_scope_and_overage() {
        let mut buckets = HashMap::new();
        for (value, expected, over) in [
            (1.02, Some(1.0), false),
            (0.5, Some(0.5), false),
            (-0.5, None, false),
        ] {
            let events = parse_claude_rate_limit_info(
                &fence(),
                &serde_json::json!({ "utilization": value }),
                Utc::now(),
                &mut buckets,
                None,
            );
            assert_eq!(utilization(&events), expected);
            assert_eq!(limited(&events), over);
        }
        let events = parse_claude_rate_limit_info(
            &fence(),
            &serde_json::json!({
                "unifiedWindows": { "seven_day": { "utilization": 1.02 } },
            }),
            Utc::now(),
            &mut buckets,
            None,
        );
        assert_eq!(utilization(&events), Some(1.0));

        assert_eq!(buckets.get("seven_day"), None);
        assert!(!limited(&events));

        for (model, overage, expected) in [
            ("claude-sonnet-5", false, true),
            ("claude-opus-5", false, false),
            ("claude-sonnet-5", true, false),
        ] {
            let events = parse_claude_rate_limit_info(
                &fence(),
                &serde_json::json!({
                    "status": "rejected",
                    "isUsingOverage": overage,
                    "unifiedWindows": { "seven_day_sonnet": { "status": "limited", "utilization": 1.0 } },
                }),
                Utc::now(),
                &mut HashMap::new(),
                Some(model),
            );
            assert_eq!(limited(&events), expected);
        }
    }
}

type ClaudeEdit = (Option<String>, Option<String>, Option<String>, bool);

fn claude_file_edits(tool: &str, input: &Value, result: &Value) -> Vec<ClaudeEdit> {
    let copy = |value: &Value| value.as_str().map(crate::edit_report::content);
    if let Some(original) = copy(&result["originalFile"]) {
        if let Some(updated) = copy(&result["updatedFile"]).or_else(|| copy(&result["content"])) {
            return vec![(Some(original), Some(updated), None, true)];
        }
    }
    if let Some(hunks) = result["structuredPatch"]
        .as_array()
        .filter(|hunks| !hunks.is_empty())
    {
        use std::fmt::Write as _;
        let mut patch = String::new();
        for hunk in hunks.iter().take(500) {
            let _ = writeln!(
                patch,
                "@@ -{},{} +{},{} @@",
                hunk["oldStart"], hunk["oldLines"], hunk["newStart"], hunk["newLines"]
            );
            for line in hunk["lines"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
            {
                if !line.starts_with([' ', '+', '-', '\\']) {
                    continue;
                }
                patch.push_str(&crate::edit_report::content(line));
                patch.push('\n');
                if patch.len() > acr_core::review::FILE_DIFF_LIMIT {
                    break;
                }
            }
            if patch.len() > acr_core::review::FILE_DIFF_LIMIT {
                break;
            }
        }
        return vec![(None, None, Some(patch), false)];
    }
    if tool == "Write" {
        return vec![(
            copy(&result["originalFile"]),
            copy(&input["content"]),
            None,
            result["type"] == "create",
        )];
    }
    if tool == "NotebookEdit" {
        return vec![(
            copy(&result["old_source"]),
            copy(&input["new_source"]),
            None,
            false,
        )];
    }
    let replacements = input["edits"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_else(|| std::slice::from_ref(input));
    replacements
        .iter()
        .take(64)
        .map(|edit| {
            (
                copy(&edit["old_string"]),
                copy(&edit["new_string"]),
                None,
                false,
            )
        })
        .collect()
}

fn clean_bg_label(raw: &str, max_chars: usize) -> String {
    let single = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    let clean = redact_sensitive_text(&single);
    let mut out = String::new();
    for ch in clean.chars().take(max_chars) {
        out.push(ch);
    }
    if clean.chars().count() > max_chars {
        out.push('…');
    }
    out
}

fn claude_background_task_kind(
    task_type: Option<&str>,
    is_backgrounded: bool,
) -> Option<acr_core::runtime::BackgroundTaskKind> {
    use acr_core::runtime::BackgroundTaskKind;
    match task_type.map(|t| t.to_ascii_lowercase()).as_deref() {
        Some("cron" | "schedule" | "scheduled") => Some(BackgroundTaskKind::Schedule),
        Some("timer" | "wakeup") => Some(BackgroundTaskKind::Timer),
        Some("local_bash" | "bash" | "shell" | "monitor" | "background_command") => {
            Some(BackgroundTaskKind::Command)
        }
        _ if is_backgrounded => Some(BackgroundTaskKind::Agent),
        _ => None,
    }
}

fn map_bg_terminal_status(status: &str) -> acr_core::runtime::BackgroundTaskStatus {
    use acr_core::runtime::BackgroundTaskStatus;
    match status.to_ascii_lowercase().as_str() {
        "failed" | "error" => BackgroundTaskStatus::Failed,
        "stopped" | "cancelled" | "canceled" | "killed" => BackgroundTaskStatus::Stopped,
        _ => BackgroundTaskStatus::Completed,
    }
}

fn claude_bg_tool_result_events(
    state: &mut ClaudeNormalizerState,
    tool_use_id: &str,
    tool: &str,
    input: &Value,
    result: &Value,
) -> Vec<DriverEvent> {
    use acr_core::runtime::{BackgroundTaskKind, BackgroundTaskStatus};
    let stopped = |task_id| DriverEvent::BackgroundTaskEnded {
        task_id,
        status: BackgroundTaskStatus::Stopped,
        detail: None,
    };
    match tool {
        "CronCreate" => {
            let job_id = result["id"]
                .as_str()
                .or_else(|| result["job_id"].as_str())
                .or_else(|| result["jobId"].as_str())
                .unwrap_or(tool_use_id)
                .to_owned();
            let recurring = input["recurring"].as_bool().unwrap_or(true);
            let schedule = input["cron"].as_str().map(|s| clean_bg_label(s, 64));
            let title = input["prompt"]
                .as_str()
                .map(|s| clean_bg_label(s, 120))
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "Scheduled task".into());
            if state.background_tasks.len() < 64 {
                state.background_tasks.insert(job_id.clone());
            }
            if !recurring && state.one_shot_timers.len() < 64 {
                state.one_shot_timers.push(ClaudeOneShotTimer {
                    task_id: job_id.clone(),
                    is_wakeup: false,
                    due_ms: result["nextFireAt"].as_f64().unwrap_or(0.0) as i64,
                    fired: false,
                });
            }
            vec![DriverEvent::BackgroundTaskStarted {
                task_id: job_id,
                task_kind: if recurring {
                    BackgroundTaskKind::Schedule
                } else {
                    BackgroundTaskKind::Timer
                },
                title,
                detail: None,
                schedule,
            }]
        }
        "ScheduleWakeup" => {
            // Claude Code keeps one wakeup: a new call replaces the waiting one, and `stop` cancels
            // it and reports `scheduledFor: 0`.
            let replaced = state.take_timers(|timer| timer.is_wakeup && !timer.fired);
            let mut events = Vec::new();
            let due_ms = result["scheduledFor"].as_f64().map(|ms| ms as i64);
            if due_ms != Some(0) {
                let job_id = result["id"]
                    .as_str()
                    .or_else(|| result["task_id"].as_str())
                    .unwrap_or(tool_use_id)
                    .to_owned();
                let schedule = input["delaySeconds"]
                    .as_u64()
                    .map(|secs| format!("{secs}s"));
                let title = input["reason"]
                    .as_str()
                    .or_else(|| input["prompt"].as_str())
                    .map(|s| clean_bg_label(s, 120))
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| "Wakeup timer".into());
                if state.background_tasks.len() < 64 {
                    state.background_tasks.insert(job_id.clone());
                }
                if state.one_shot_timers.len() < 64 {
                    state.one_shot_timers.push(ClaudeOneShotTimer {
                        task_id: job_id.clone(),
                        is_wakeup: true,
                        due_ms: due_ms.unwrap_or(0),
                        fired: false,
                    });
                }
                events.push(DriverEvent::BackgroundTaskStarted {
                    task_id: job_id,
                    task_kind: BackgroundTaskKind::Timer,
                    title,
                    detail: None,
                    schedule,
                });
            }
            events.extend(replaced.into_iter().map(stopped));
            events
        }
        "CronDelete" | "TaskStop" | "KillShell" => {
            let Some(target_id) = input["id"]
                .as_str()
                .or_else(|| input["task_id"].as_str())
                .or_else(|| input["taskId"].as_str())
                .or_else(|| input["shell_id"].as_str())
                .map(str::to_owned)
            else {
                return Vec::new();
            };
            state.background_tasks.remove(&target_id);
            state.take_timers(|timer| timer.task_id == target_id);
            vec![stopped(target_id)]
        }
        _ => Vec::new(),
    }
}

#[cfg(test)]
mod thinking_tests {
    use super::*;
    use serde_json::json;

    fn fence() -> SessionFence {
        SessionFence {
            seat_id: "seat".into(),
            connection_id: "conn".into(),
            daemon_epoch: 1,
            conn_gen: 1,
            harness_session_id: Some("root".into()),
        }
    }

    fn run(state: &mut ClaudeNormalizerState, frame: Value) -> Vec<DriverEvent> {
        normalize_claude_frame(&fence(), state, serde_json::from_value(frame).unwrap())
            .unwrap()
            .into_iter()
            .map(|(_, event)| event.event)
            .collect()
    }

    fn stream(event: Value) -> Value {
        json!({"type":"stream_event","session_id":"root","uuid":"u","parent_tool_use_id":null,"event":event})
    }

    #[test]
    fn only_the_first_init_has_to_report_the_launch_folder() {
        let init = |cwd: &str| {
            json!({
                "type": "system",
                "subtype": "init",
                "session_id": "sess",
                "cwd": cwd,
                "model": "claude-haiku-5-5",
                "claude_code_version": "2.1.346",
                "permissionMode": "default"
            })
        };
        let launched_in_repo = || ClaudeNormalizerState {
            expected_cwd: Some("/repo".into()),
            ..Default::default()
        };

        let mut state = launched_in_repo();
        run(&mut state, init("/repo"));
        // The agent ran `cd apps/web`, so the next turn starts there. The session goes on.
        run(&mut state, init("/repo/apps/web"));

        let error = normalize_claude_frame(
            &fence(),
            &mut launched_in_repo(),
            serde_json::from_value(init("/elsewhere")).unwrap(),
        );
        assert!(matches!(error, Err(DriverError::VerificationFailed(_))));
    }

    #[test]
    fn api_error_text_is_held_until_the_result_that_repeats_it() {
        let limit = "You've hit your 5-hour limit · resets 9:10pm (America/Los_Angeles)";
        let blocked = |parent: Option<&str>| {
            json!({
                "type": "assistant", "session_id": "root", "uuid": "u-limit", "parent_tool_use_id": parent,
                "error": "rate_limit",
                "api_error_params": {"rate_limit_info": {"status": "rejected", "rateLimitType": "five_hour", "resetsAt": Utc::now().timestamp() + 3600}},
                "message": {"id": "m-limit", "model": "<synthetic>", "role": "assistant",
                    "content": [{"type": "text", "text": limit}]}
            })
        };
        let result = |uuid: &str, is_error: bool, text: &str| {
            json!({"type": "result", "subtype": "success", "is_error": is_error, "result": text,
                "session_id": "root", "uuid": uuid})
        };
        let texts = |events: &[DriverEvent]| {
            events
                .iter()
                .filter_map(|event| match event {
                    DriverEvent::AssistantSnapshot { text, .. } => Some(text.clone()),
                    _ => None,
                })
                .collect::<Vec<_>>()
        };
        let live = || ClaudeNormalizerState {
            active_human_turn_uuid: Some("turn-1".into()),
            ..Default::default()
        };

        // The limit itself is reported at once. The text goes out together with the failure that
        // repeats it, right before it.
        let mut state = live();
        let events = run(&mut state, blocked(None));
        assert!(texts(&events).is_empty());
        assert!(events.iter().any(|event| matches!(
            event,
            DriverEvent::AuthStateChanged { auth_state: AuthState::RateLimited { reset_at: Some(_), .. }, .. }
        )), "{events:?}");
        let events = run(&mut state, result("r1", true, limit));
        let shown = events
            .iter()
            .position(|event| matches!(event, DriverEvent::AssistantSnapshot { text, turn_id, .. } if text == limit && turn_id == "turn-1"));
        let failed = events
            .iter()
            .position(|event| matches!(event, DriverEvent::TurnTerminal { outcome: TurnOutcome::Failed { error_message }, .. } if error_message == limit));
        assert!(shown.is_some() && shown < failed, "{events:?}");
        assert!(state.held_api_error.is_empty());

        // A turn that goes on, or ends well, still shows it, once.
        let mut state = live();
        run(&mut state, blocked(None));
        let next = json!({"type": "assistant", "session_id": "root", "uuid": "u2", "parent_tool_use_id": null,
            "message": {"id": "m2", "model": "claude-opus-5-5", "content": [{"type": "text", "text": "Back again"}]}});
        assert_eq!(texts(&run(&mut state, next)), [limit, "Back again"]);
        run(&mut state, blocked(None));
        assert_eq!(texts(&run(&mut state, result("r2", false, limit))), [limit]);

        // A subagent's own error has no such result, so it shows at once.
        let mut state = live();
        state.known_subagents.insert("tool-1".into(), "task-1".into());
        assert_eq!(texts(&run(&mut state, blocked(Some("tool-1")))), [limit]);
    }

    #[test]
    fn unknown_control_requests_are_refused_instead_of_left_waiting() {
        let mut state = ClaudeNormalizerState::default();
        let frame = json!({
            "type": "control_request",
            "request_id": "req-hook",
            "request": { "subtype": "hook_callback", "callback_id": "cb", "input": {} }
        });
        run(&mut state, frame.clone());
        // A repeated frame is not answered twice.
        run(&mut state, frame);
        assert_eq!(state.automatic_replies.len(), 1);
        let reply = serde_json::to_value(&state.automatic_replies[0]).unwrap();
        assert_eq!(reply["type"], "control_response");
        assert_eq!(reply["response"]["subtype"], "error");
        assert_eq!(reply["response"]["request_id"], "req-hook");
    }

    fn elicitation_frame(id: &str, request: Value) -> Value {
        json!({ "type": "control_request", "request_id": id, "request": request })
    }

    fn pending_for<'a>(
        state: &'a ClaudeNormalizerState,
        id: &str,
    ) -> &'a PendingClaudeControlRequest {
        state
            .pending_control_requests
            .get(&NativeRequestId::Str { value: id.into() })
            .expect("pending elicitation")
    }

    #[test]
    fn ask_user_question_answers_are_keyed_by_question_text() {
        let mut state = ClaudeNormalizerState::default();
        // The request as Claude Code 2.1.346 sends it: both questions share the header.
        let events = run(
            &mut state,
            elicitation_frame(
                "req-ask",
                json!({
                    "subtype": "can_use_tool",
                    "tool_name": "AskUserQuestion",
                    "input": { "questions": [
                        { "question": "Which letter?", "header": "Choice", "multiSelect": false,
                          "options": [{ "label": "A", "description": "" }, { "label": "B", "description": "" }] },
                        { "question": "Which shapes?", "header": "Choice", "multiSelect": true,
                          "options": [{ "label": "Circle", "description": "" }, { "label": "Square", "description": "" }, { "label": "Triangle", "description": "" }] }
                    ] }
                }),
            ),
        );
        let [DriverEvent::UserInputRequested { payload }] = &events[..] else {
            panic!("{events:?}");
        };
        let ids: Vec<&str> = payload
            .questions
            .iter()
            .map(|q| q.question_id.as_str())
            .collect();
        assert_eq!(ids, ["q-0", "q-1"]);

        let pending = pending_for(&state, "req-ask");
        let answers = BTreeMap::from([
            ("q-0".to_string(), vec!["B".to_string()]),
            (
                "q-1".to_string(),
                vec!["Circle".to_string(), "Triangle".to_string()],
            ),
        ]);
        let reply = serde_json::to_value(
            build_validated_claude_user_input_reply("req-ask".into(), pending, answers).unwrap(),
        )
        .unwrap();
        let response = &reply["response"]["response"];
        assert_eq!(response["behavior"], "allow");
        // What Claude Code reads back as "Which letter?"="B", "Which shapes?"="Circle, Triangle".
        assert_eq!(
            response["updatedInput"]["answers"],
            json!({ "Which letter?": "B", "Which shapes?": "Circle, Triangle" })
        );
        assert_eq!(response["updatedInput"]["questions"][1]["header"], "Choice");
    }

    #[test]
    fn form_elicitations_become_questions_and_reply_with_typed_content() {
        let mut state = ClaudeNormalizerState::default();
        // The frame as Claude Code 2.1.346 sends it.
        let events = run(
            &mut state,
            elicitation_frame(
                "req-form",
                json!({
                    "subtype": "elicitation",
                    "mcp_server_name": "probe",
                    "message": "Pick a color",
                    "mode": "form",
                    "requested_schema": {
                        "type": "object",
                        "properties": {
                            "notes": { "type": "string", "title": "Notes" },
                            "color": { "type": "string", "enum": ["red", "blue"], "enumNames": ["Red", "Blue"] },
                            "count": { "type": "integer" },
                            "ratio": { "type": "number" },
                            "loud": { "type": "boolean" },
                            "tags": { "type": "array", "items": { "anyOf": [ { "const": "a", "title": "A" }, { "const": "b", "title": "B" } ] } }
                        },
                        "required": ["color", "count"]
                    },
                    "property_order": ["color", "count"]
                }),
            ),
        );
        let [DriverEvent::UserInputRequested { payload }] = &events[..] else {
            panic!("{events:?}");
        };
        assert_eq!(payload.title, "probe: Pick a color");
        let ids: Vec<&str> = payload.questions.iter().map(|q| q.question_id.as_str()).collect();
        assert_eq!(ids, ["color", "count", "loud", "notes", "ratio", "tags"]);
        let color = &payload.questions[0];
        assert!(!color.allow_freeform && !color.multi_select);
        assert_eq!(color.options[1].label, "Blue");
        assert!(payload.questions[5].multi_select);
        assert!(payload.questions[3].allow_freeform);

        let pending = pending_for(&state, "req-form");
        let answers = BTreeMap::from([
            ("color".to_string(), vec!["blue".to_string()]),
            ("count".to_string(), vec!["3".to_string()]),
            ("ratio".to_string(), vec!["0.5".to_string()]),
            ("loud".to_string(), vec!["false".to_string()]),
            ("tags".to_string(), vec!["a".to_string(), "b".to_string()]),
            ("notes".to_string(), vec!["  ".to_string()]),
        ]);
        let reply = serde_json::to_value(
            build_validated_claude_user_input_reply("req-form".into(), pending, answers).unwrap(),
        )
        .unwrap();
        assert_eq!(reply["response"]["subtype"], "success");
        assert_eq!(
            reply["response"]["response"],
            json!({
                "action": "accept",
                "content": { "color": "blue", "count": 3, "ratio": 0.5, "loud": false, "tags": ["a", "b"] }
            })
        );

        // Answers the form didn't offer, or leave out, are refused.
        for bad in [
            BTreeMap::from([("color".to_string(), vec!["green".to_string()]), ("count".to_string(), vec!["1".to_string()])]),
            BTreeMap::from([("color".to_string(), vec!["red".to_string()]), ("count".to_string(), vec!["1.5".to_string()])]),
            BTreeMap::from([("color".to_string(), vec!["red".to_string()])]),
            BTreeMap::from([("color".to_string(), vec!["red".to_string()]), ("count".to_string(), vec!["1".to_string()]), ("other".to_string(), vec!["x".to_string()])]),
        ] {
            assert!(build_validated_claude_user_input_reply("req-form".into(), pending, bad).is_err());
        }

        // Cancel and decline still work, and a plain allow can't skip the fields.
        let cancel = serde_json::to_value(
            build_validated_claude_approval_reply("req-form".into(), pending, None, ApprovalChoice::Cancel).unwrap(),
        )
        .unwrap();
        assert_eq!(cancel["response"]["response"], json!({ "action": "cancel" }));
        let decline = serde_json::to_value(
            build_validated_claude_approval_reply("req-form".into(), pending, None, ApprovalChoice::RejectOnce).unwrap(),
        )
        .unwrap();
        assert_eq!(decline["response"]["response"], json!({ "action": "decline" }));
        assert!(build_validated_claude_approval_reply("req-form".into(), pending, None, ApprovalChoice::AllowOnce).is_err());
    }

    #[test]
    fn url_and_empty_elicitations_stay_accept_or_decline() {
        let mut state = ClaudeNormalizerState::default();
        let events = run(
            &mut state,
            elicitation_frame(
                "req-url",
                json!({
                    "subtype": "elicitation",
                    "mcp_server_name": "probe",
                    "message": "Sign in to continue",
                    "mode": "url",
                    "url": "https://example.com/login"
                }),
            ),
        );
        let [DriverEvent::ApprovalRequested { payload }] = &events[..] else {
            panic!("{events:?}");
        };
        assert_eq!(payload.title, "MCP Elicitation (probe)");
        assert!(payload.canonical_payload.contains("https://example.com/login"));
        let accept = serde_json::to_value(
            build_validated_claude_approval_reply(
                "req-url".into(),
                pending_for(&state, "req-url"),
                Some("allow"),
                ApprovalChoice::AllowOnce,
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(accept["response"]["response"], json!({ "action": "accept" }));

        // The older spelling still parses.
        let legacy = run(
            &mut state,
            elicitation_frame(
                "req-old",
                json!({ "subtype": "mcp_elicitation", "server_name": "old", "message": "Continue?" }),
            ),
        );
        assert!(matches!(&legacy[..], [DriverEvent::ApprovalRequested { payload }] if payload.title == "MCP Elicitation (old)"));
        assert!(state.automatic_replies.is_empty());
    }

    #[test]
    fn thinking_blocks_stream_then_snapshot_under_their_own_item() {
        let mut state = ClaudeNormalizerState {
            observed_session_id: Some("root".into()),
            active_human_turn_uuid: Some("turn".into()),
            ..Default::default()
        };
        run(
            &mut state,
            stream(json!({"type":"message_start","message":{"id":"msg"}})),
        );
        let started = run(
            &mut state,
            stream(
                json!({"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":"","signature":""}}),
            ),
        );
        assert!(
            matches!(&started[..], [DriverEvent::Thinking { turn_id, item_id: Some(id), text, snapshot: false, .. }]
            if turn_id == "turn" && id == "msg:thinking" && text.is_empty())
        );
        let delta = run(
            &mut state,
            stream(
                json!({"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Counting primes"}}),
            ),
        );
        assert!(
            matches!(&delta[..], [DriverEvent::Thinking { text, snapshot: false, .. }] if text == "Counting primes")
        );
        // Hidden thinking streams empty deltas; they add nothing.
        let hidden = run(
            &mut state,
            stream(
                json!({"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":""}}),
            ),
        );
        assert!(hidden.is_empty());
        let snapshot = run(
            &mut state,
            json!({"type":"assistant","session_id":"root","uuid":"frame","message":{"id":"msg","content":[
                {"type":"thinking","thinking":"Counting primes between 100 and 150","signature":"sig"}
            ]}}),
        );
        assert!(
            matches!(&snapshot[..], [DriverEvent::Thinking { item_id: Some(id), text, snapshot: true, .. }]
            if id == "msg:thinking" && text == "Counting primes between 100 and 150")
        );
    }

    #[test]
    fn api_retry_with_a_jittered_fractional_delay_still_reports_the_retry() {
        // Claude Code adds random jitter to the backoff, so `retry_delay_ms` is a float.
        let mut state = ClaudeNormalizerState {
            observed_session_id: Some("root".into()),
            active_human_turn_uuid: Some("turn".into()),
            ..Default::default()
        };
        let retry = run(
            &mut state,
            json!({"type":"system","subtype":"api_retry","attempt":1,"max_retries":10,"retry_delay_ms":1094.38,"error_status":529,"error":"overloaded","session_id":"root"}),
        );
        assert!(retry.iter().any(|event| matches!(
            event,
            DriverEvent::TurnActivity {
                activity: TurnActivity::Retrying {
                    attempt: 1,
                    max_attempts: 10
                },
                ..
            }
        )));

        let retry_429 = run(
            &mut state,
            json!({"type":"system","subtype":"api_retry","attempt":1,"max_retries":10,"retry_delay_ms":4500.5,"error_status":429,"error":"rate_limit","session_id":"root"}),
        );
        let rate_limit = retry_429.iter().find_map(|event| match event {
            DriverEvent::AuthStateChanged {
                auth_state: AuthState::RateLimited { bucket, reset_at },
                ..
            } => Some((bucket.as_str(), *reset_at)),
            _ => None,
        });
        assert!(
            matches!(rate_limit, Some(("rate_limit", Some(_)))),
            "429 api_retry must carry a bounded cooldown reset_at instead of None: {retry_429:?}"
        );
    }

    #[test]
    fn compaction_status_and_api_retries_become_turn_activity() {
        let mut state = ClaudeNormalizerState {
            observed_session_id: Some("root".into()),
            active_human_turn_uuid: Some("turn".into()),
            ..Default::default()
        };
        let compacting = run(
            &mut state,
            json!({"type":"system","subtype":"status","status":"compacting","session_id":"root"}),
        );
        assert!(matches!(
            &compacting[..],
            [DriverEvent::TurnActivity {
                activity: TurnActivity::Compacting,
                ..
            }]
        ));
        let done = run(
            &mut state,
            json!({"type":"system","subtype":"status","status":null,"compact_result":"success","session_id":"root"}),
        );
        assert!(matches!(
            &done[..],
            [DriverEvent::TurnActivity {
                activity: TurnActivity::Compacted,
                ..
            }]
        ));
        let failed = run(
            &mut state,
            json!({"type":"system","subtype":"status","status":null,"compact_result":"failed","compact_error":"Not enough messages to compact.","session_id":"root"}),
        );
        assert!(matches!(
            &failed[..],
            [DriverEvent::TurnActivity {
                activity: TurnActivity::CompactionFailed,
                ..
            }]
        ));
        let requesting = run(
            &mut state,
            json!({"type":"system","subtype":"status","status":"requesting","session_id":"root"}),
        );
        assert!(requesting.is_empty());
        let retry = run(
            &mut state,
            json!({"type":"system","subtype":"api_retry","attempt":2,"max_retries":10,"retry_delay_ms":500,"error_status":529,"error":"overloaded"}),
        );
        assert!(matches!(
            &retry[..],
            [DriverEvent::TurnActivity {
                activity: TurnActivity::Retrying {
                    attempt: 2,
                    max_attempts: 10
                },
                ..
            }]
        ));
    }
    #[test]
    fn native_task_summary_sets_and_clears_the_live_line() {
        let mut state = ClaudeNormalizerState {
            observed_session_id: Some("root".into()),
            active_human_turn_uuid: Some("turn".into()),
            ..Default::default()
        };
        // Recorded from Claude Code 2.1.340 stream-json.
        let set = run(
            &mut state,
            json!({"type":"system","subtype":"task_summary","detail":"Finding *.txt","session_id":"root"}),
        );
        assert!(
            matches!(&set[..], [DriverEvent::TaskSummary { turn_id, text: Some(text) }]
            if turn_id == "turn" && text == "Finding *.txt")
        );
        let cleared = run(
            &mut state,
            json!({"type":"system","subtype":"task_summary","detail":null,"session_id":"root"}),
        );
        assert!(matches!(
            &cleared[..],
            [DriverEvent::TaskSummary { text: None, .. }]
        ));
    }

    #[test]
    fn background_shell_and_cron_tools_emit_background_task_events() {
        let mut state = ClaudeNormalizerState {
            observed_session_id: Some("root".into()),
            active_human_turn_uuid: Some("turn".into()),
            ..Default::default()
        };
        let started = run(
            &mut state,
            json!({
                "type": "system",
                "subtype": "task_started",
                "task_id": "bg-1",
                "task_type": "local_bash",
                "is_backgrounded": true,
                "description": "cargo watch -x test"
            }),
        );
        assert!(matches!(
            &started[..],
            [DriverEvent::BackgroundTaskStarted {
                task_id,
                task_kind: acr_core::runtime::BackgroundTaskKind::Command,
                title,
                ..
            }] if task_id == "bg-1" && title == "cargo watch -x test"
        ));
        let ended = run(
            &mut state,
            json!({
                "type": "system",
                "subtype": "task_notification",
                "task_id": "bg-1",
                "status": "completed",
                "summary": "exited 0"
            }),
        );
        assert!(matches!(
            &ended[..],
            [DriverEvent::BackgroundTaskEnded {
                task_id,
                status: acr_core::runtime::BackgroundTaskStatus::Completed,
                ..
            }] if task_id == "bg-1"
        ));

        // CronCreate tool call + result emits Schedule background task; CronDelete ends it.
        run(
            &mut state,
            json!({
                "type": "assistant",
                "session_id": "root",
                "uuid": "a1",
                "message": {
                    "id": "m1",
                    "content": [{
                        "type": "tool_use",
                        "id": "tu-cron",
                        "name": "CronCreate",
                        "input": { "cron": "*/5 * * * *", "prompt": "Check CI status", "recurring": true }
                    }]
                }
            }),
        );
        let cron_started = run(
            &mut state,
            json!({
                "type": "user",
                "session_id": "root",
                "uuid": "u1",
                "tool_use_result": { "id": "cron-42" },
                "message": {
                    "role": "user",
                    "content": [{ "type": "tool_result", "tool_use_id": "tu-cron", "content": "created" }]
                }
            }),
        );
        assert!(cron_started.iter().any(|ev| matches!(
            ev,
            DriverEvent::BackgroundTaskStarted {
                task_id,
                task_kind: acr_core::runtime::BackgroundTaskKind::Schedule,
                schedule: Some(sched),
                ..
            } if task_id == "cron-42" && sched == "*/5 * * * *"
        )));

        run(
            &mut state,
            json!({
                "type": "assistant",
                "session_id": "root",
                "uuid": "a2",
                "message": {
                    "id": "m2",
                    "content": [{
                        "type": "tool_use",
                        "id": "tu-del",
                        "name": "CronDelete",
                        "input": { "id": "cron-42" }
                    }]
                }
            }),
        );
        let cron_ended = run(
            &mut state,
            json!({
                "type": "user",
                "session_id": "root",
                "uuid": "u2",
                "message": {
                    "role": "user",
                    "content": [{ "type": "tool_result", "tool_use_id": "tu-del", "content": "deleted" }]
                }
            }),
        );
        assert!(cron_ended.iter().any(|ev| matches!(
            ev,
            DriverEvent::BackgroundTaskEnded {
                task_id,
                status: acr_core::runtime::BackgroundTaskStatus::Stopped,
                ..
            } if task_id == "cron-42"
        )));
    }

    /// Calls a timer tool in the open turn and returns the task ids that started and ended.
    fn timer_tool(
        state: &mut ClaudeNormalizerState,
        id: &str,
        tool: &str,
        input: Value,
        result: Value,
    ) -> (Vec<String>, Vec<String>) {
        run(
            state,
            json!({
                "type": "assistant", "session_id": "root", "uuid": format!("a-{id}"),
                "message": { "id": format!("m-{id}"), "content": [
                    { "type": "tool_use", "id": id, "name": tool, "input": input }
                ] }
            }),
        );
        let events = run(
            state,
            json!({
                "type": "user", "session_id": "root", "uuid": format!("u-{id}"),
                "tool_use_result": result,
                "message": { "role": "user", "content": [
                    { "type": "tool_result", "tool_use_id": id, "content": "ok" }
                ] }
            }),
        );
        let started = events.iter().filter_map(|event| match event {
            DriverEvent::BackgroundTaskStarted { task_id, .. } => Some(task_id.clone()),
            _ => None,
        });
        (started.collect(), ended_tasks(&events))
    }

    fn ended_tasks(events: &[DriverEvent]) -> Vec<String> {
        events
            .iter()
            .filter_map(|event| match event {
                DriverEvent::BackgroundTaskEnded { task_id, .. } => Some(task_id.clone()),
                _ => None,
            })
            .collect()
    }

    fn turn_with_timers() -> ClaudeNormalizerState {
        ClaudeNormalizerState {
            observed_session_id: Some("root".into()),
            active_human_turn_uuid: Some("turn".into()),
            human_turn_started_on_wire: true,
            ..Default::default()
        }
    }

    fn wake(state: &mut ClaudeNormalizerState, uuid: &str, source: &str) -> Vec<DriverEvent> {
        run(
            state,
            json!({"type":"command_lifecycle","command_uuid":uuid,"state":"started","wakeup_source":source,"session_id":"root"}),
        )
    }

    fn turn_result(state: &mut ClaudeNormalizerState, uuid: &str) -> Vec<DriverEvent> {
        run(
            state,
            json!({"type":"result","subtype":"success","is_error":false,"result":"ok","session_id":"root","uuid":uuid}),
        )
    }

    #[test]
    fn one_time_cron_ends_with_the_turn_it_started() {
        let now = Utc::now().timestamp_millis();
        let mut state = turn_with_timers();
        for (id, recurring, due) in [
            ("again", true, now - 5_000),
            ("first", false, now - 3_000),
            ("second", false, now - 2_000),
            ("tomorrow", false, now + 86_400_000),
        ] {
            let (started, _) = timer_tool(
                &mut state,
                &format!("tu-{id}"),
                "CronCreate",
                json!({ "cron": "27 9 25 12 *", "prompt": id, "recurring": recurring }),
                json!({ "id": id, "recurring": recurring, "nextFireAt": due as f64 + 0.5 }),
            );
            assert_eq!(started, [id]);
        }

        // They came due while this turn was open. Claude Code runs them after it, so they stay.
        assert!(ended_tasks(&turn_result(&mut state, "r1")).is_empty());

        // Two that are due at once share one turn. They end with it, right before its terminal
        // event, because the app closes a session that waits for nothing.
        assert!(wake(&mut state, "w1", "schedule_wakeup").is_empty());
        assert!(wake(&mut state, "w2", "schedule_wakeup").is_empty());
        let events = turn_result(&mut state, "r2");
        assert_eq!(ended_tasks(&events), ["first", "second"]);
        assert!(matches!(
            events.last(),
            Some(DriverEvent::TurnTerminal { .. })
        ));

        // The recurring job fires again. That ends neither itself nor tomorrow's timer.
        wake(&mut state, "w3", "schedule_wakeup");
        assert!(ended_tasks(&turn_result(&mut state, "r3")).is_empty());
        assert!(state.background_tasks.contains("again"));
        assert!(state.background_tasks.contains("tomorrow"));
    }

    #[test]
    fn a_wakeup_ends_when_it_ran_was_replaced_or_was_stopped() {
        let past = Utc::now().timestamp_millis() - 1_000;
        let mut state = turn_with_timers();
        let schedule = |state: &mut ClaudeNormalizerState, id: &str| {
            timer_tool(
                state,
                id,
                "ScheduleWakeup",
                json!({ "delaySeconds": 60, "reason": "probe" }),
                json!({ "scheduledFor": past, "clampedDelaySeconds": 60 }),
            )
        };
        let ids = |list: &[&str]| list.iter().map(|id| id.to_string()).collect::<Vec<_>>();

        assert_eq!(schedule(&mut state, "one"), (ids(&["one"]), ids(&[])));
        assert_eq!(schedule(&mut state, "two"), (ids(&["two"]), ids(&["one"])));
        assert!(ended_tasks(&turn_result(&mut state, "r1")).is_empty());

        // The turn it started schedules the next one, as `/loop` does. Each ends once.
        wake(&mut state, "w1", "loop_wakeup");
        assert_eq!(schedule(&mut state, "three"), (ids(&["three"]), ids(&[])));
        assert_eq!(ended_tasks(&turn_result(&mut state, "r2")), ["two"]);

        let stop = timer_tool(
            &mut state,
            "stop",
            "ScheduleWakeup",
            json!({ "stop": true }),
            json!({ "scheduledFor": 0, "stopped": true, "cancelledWakeups": 1 }),
        );
        assert_eq!(stop, (ids(&[]), ids(&["three"])));
        assert!(state.background_tasks.is_empty());
    }

    #[test]
    fn claude_steer_replayed_after_result_one_defers_turn_terminal_until_result_two() {
        let mut state = ClaudeNormalizerState {
            observed_session_id: Some("sess-steer".into()),
            initial_init_verified: true,
            active_human_turn_uuid: Some("u-1".into()),
            human_turn_started_on_wire: true,
            ..Default::default()
        };
        state
            .in_flight_human_uuids
            .insert("u-1".into(), "req-1".into());
        state
            .in_flight_human_uuids
            .insert("u-2".into(), "req-2".into());
        state.pending_unreplayed_steer_uuids.insert("u-2".into());

        // Result #1 arrives BEFORE Claude replays `u-2` (happens when steering mid-text-stream).
        let res1_events = run(
            &mut state,
            json!({
                "type": "result",
                "subtype": "success",
                "session_id": "sess-steer",
                "uuid": "res-1",
                "result": "partial first reply",
                "usage": { "input_tokens": 10, "output_tokens": 5 }
            }),
        );
        assert!(
            !res1_events
                .iter()
                .any(|ev| matches!(ev, DriverEvent::TurnTerminal { .. })),
            "Result #1 must not emit TurnTerminal while steer u-2 has not yet been replayed"
        );
        assert_eq!(state.active_human_turn_uuid.as_deref(), Some("u-1"));
        assert!(state.pending_unreplayed_steer_uuids.contains("u-2"));

        // Claude emits a fresh `system:init` before executing the queued steer; because
        // `active_human_turn_uuid` stayed active, this must NOT start an autonomous wake.
        run(
            &mut state,
            json!({
                "type": "system",
                "subtype": "init",
                "session_id": "sess-steer",
                "cwd": "/tmp",
                "model": "claude-haiku-5-5",
                "claude_code_version": "2.1.345",
                "permissionMode": "default"
            }),
        );
        assert!(state.active_autonomous_wake_id.is_none());

        // Claude replays `u-2`, clearing the pending steer UUID.
        run(
            &mut state,
            json!({
                "type": "user",
                "session_id": "sess-steer",
                "uuid": "u-2",
                "isReplay": true,
                "message": { "role": "user", "content": "STEER_OK" }
            }),
        );
        assert!(state.pending_unreplayed_steer_uuids.is_empty());

        // Result #2 settles the turn once and for all.
        let res2_events = run(
            &mut state,
            json!({
                "type": "result",
                "subtype": "success",
                "session_id": "sess-steer",
                "uuid": "res-2",
                "result": "STEER_OK_CLAUDE",
                "usage": { "input_tokens": 20, "output_tokens": 8 }
            }),
        );
        assert!(res2_events.iter().any(|ev| matches!(
            ev,
            DriverEvent::TurnTerminal {
                turn_id,
                outcome: TurnOutcome::Completed
            } if turn_id == "u-1"
        )));
        assert!(state.active_human_turn_uuid.is_none());
    }

    #[test]
    fn background_subagent_approval_outlives_the_lead_turn() {
        let mut state = ClaudeNormalizerState {
            initial_init_verified: true,
            active_human_turn_uuid: Some("u-1".into()),
            human_turn_started_on_wire: true,
            ..Default::default()
        };
        state
            .known_subagents
            .insert("toolu_agent".into(), "task-1".into());
        let ask = |request_id: &str, agent_id: Option<&str>| {
            let mut request = json!({
                "subtype": "can_use_tool",
                "tool_name": "Bash",
                "input": { "command": "make" },
                "tool_use_id": format!("toolu_{request_id}")
            });
            if let Some(agent_id) = agent_id {
                request["agent_id"] = json!(agent_id);
            }
            json!({ "type": "control_request", "request_id": request_id, "request": request })
        };
        let child_of = |events: Vec<DriverEvent>| {
            events.into_iter().find_map(|event| match event {
                DriverEvent::ApprovalRequested { payload } => Some(payload.child_id),
                _ => None,
            })
        };
        assert_eq!(
            child_of(run(&mut state, ask("child", Some("task-1")))),
            Some(Some("task-1".to_owned()))
        );
        assert_eq!(child_of(run(&mut state, ask("lead", None))), Some(None));

        let events = run(
            &mut state,
            json!({ "type": "result", "subtype": "success", "session_id": "s", "uuid": "r" }),
        );
        let closed: Vec<_> = events
            .iter()
            .filter_map(|event| match event {
                DriverEvent::ApprovalResolvedExternally { native_request_id } => {
                    Some(native_request_id.canonical_value())
                }
                _ => None,
            })
            .collect();
        assert_eq!(closed, ["lead"], "only the lead's request closes with its turn");
        let child = NativeRequestId::Str {
            value: "child".into(),
        };
        let pending = &state.pending_control_requests[&child];
        assert!(!pending.revoked.load(std::sync::atomic::Ordering::Acquire));

        // An interrupt blocks a late answer at once; Claude's withdrawal then closes the request.
        state.revoke_all_pending_requests();
        assert!(state.pending_control_requests[&child]
            .revoked
            .load(std::sync::atomic::Ordering::Acquire));
        let events = run(
            &mut state,
            json!({ "type": "control_cancel_request", "request_id": "child" }),
        );
        assert!(matches!(
            events.as_slice(),
            [DriverEvent::ApprovalResolvedExternally { native_request_id }] if *native_request_id == child
        ));
        assert!(state.pending_control_requests.is_empty());
    }

    #[test]
    fn claude_steer_replayed_before_result_one_settles_immediately() {
        let mut state = ClaudeNormalizerState {
            observed_session_id: Some("sess-steer-tool".into()),
            initial_init_verified: true,
            active_human_turn_uuid: Some("u-1".into()),
            human_turn_started_on_wire: true,
            ..Default::default()
        };
        state
            .in_flight_human_uuids
            .insert("u-1".into(), "req-1".into());
        state
            .in_flight_human_uuids
            .insert("u-2".into(), "req-2".into());
        state.pending_unreplayed_steer_uuids.insert("u-2".into());

        // Mid-tool steer: Claude replays `u-2` BEFORE emitting its single `result`.
        run(
            &mut state,
            json!({
                "type": "user",
                "session_id": "sess-steer-tool",
                "uuid": "u-2",
                "isReplay": true,
                "message": { "role": "user", "content": "STEER_TOOL_OK" }
            }),
        );
        assert!(state.pending_unreplayed_steer_uuids.is_empty());

        let res_events = run(
            &mut state,
            json!({
                "type": "result",
                "subtype": "success",
                "session_id": "sess-steer-tool",
                "uuid": "res-only",
                "result": "STEER_TOOL_OK"
            }),
        );
        assert!(res_events.iter().any(|ev| matches!(
            ev,
            DriverEvent::TurnTerminal {
                turn_id,
                outcome: TurnOutcome::Completed
            } if turn_id == "u-1"
        )));
        assert!(state.active_human_turn_uuid.is_none());
    }

    #[test]
    fn claude_steer_interrupted_result_never_defers_turn_terminal() {
        let mut state = ClaudeNormalizerState {
            observed_session_id: Some("sess-steer-int".into()),
            initial_init_verified: true,
            active_human_turn_uuid: Some("u-1".into()),
            human_turn_started_on_wire: true,
            ..Default::default()
        };
        state.pending_unreplayed_steer_uuids.insert("u-2".into());

        let events = run(
            &mut state,
            json!({
                "type": "result",
                "subtype": "interrupted",
                "stop_reason": "interrupted",
                "session_id": "sess-steer-int",
                "uuid": "res-int"
            }),
        );
        assert!(events.iter().any(|ev| matches!(
            ev,
            DriverEvent::TurnTerminal {
                turn_id,
                outcome: TurnOutcome::Interrupted
            } if turn_id == "u-1"
        )));
        assert!(state.pending_unreplayed_steer_uuids.is_empty());
        assert!(state.active_human_turn_uuid.is_none());
    }
}

#[cfg(test)]
mod session_permission_tests {
    use super::*;
    use serde_json::json;

    fn fence() -> SessionFence {
        SessionFence {
            seat_id: "seat".into(),
            connection_id: "conn".into(),
            daemon_epoch: 1,
            conn_gen: 1,
            harness_session_id: Some("root".into()),
        }
    }

    fn can_use_tool(state: &mut ClaudeNormalizerState, id: &str, tool_name: &str, suggestions: Value) -> Vec<DriverEvent> {
        let frame = json!({
            "type": "control_request",
            "request_id": id,
            "request": {
                "subtype": "can_use_tool",
                "tool_name": tool_name,
                "input": { "action": "screenshot" },
                "permission_suggestions": suggestions,
                "tool_use_id": format!("toolu_{id}"),
            }
        });
        normalize_claude_frame(&fence(), state, serde_json::from_value(frame).unwrap())
            .unwrap()
            .into_iter()
            .map(|(_, event)| event.event)
            .collect()
    }

    fn pending<'a>(state: &'a ClaudeNormalizerState, id: &str) -> &'a PendingClaudeControlRequest {
        state
            .pending_control_requests
            .get(&NativeRequestId::Str { value: id.into() })
            .expect("pending request")
    }

    fn reply_body(reply: ClaudeControlResponseOut) -> Value {
        serde_json::to_value(reply).unwrap()["response"]["response"].clone()
    }

    fn add_rules(tool: &str, content: Option<&str>, destination: &str) -> Value {
        let mut rule = json!({ "toolName": tool });
        if let Some(content) = content {
            rule["ruleContent"] = json!(content);
        }
        json!({ "type": "addRules", "rules": [rule], "behavior": "allow", "destination": destination })
    }

    #[test]
    fn mcp_tool_suggestions_offer_the_session_and_reply_with_updated_permissions() {
        let mut state = ClaudeNormalizerState::default();
        let events = can_use_tool(
            &mut state,
            "req-cu",
            "mcp__computer-use__screenshot",
            json!([add_rules("mcp__computer-use__screenshot", None, "localSettings")]),
        );
        let [DriverEvent::ApprovalRequested { payload }] = &events[..] else {
            panic!("{events:?}");
        };
        assert_eq!(payload.title, "Approve computer-use tool `screenshot`");
        assert!(
            payload.canonical_payload.contains(
                r#"Session grant (if allowed for session): [{"toolName":"mcp__computer-use__screenshot"}]"#
            ),
            "{}",
            payload.canonical_payload
        );
        let ids: Vec<&str> = payload.offered_choices.iter().map(|c| c.choice_id.as_str()).collect();
        assert_eq!(ids, ["allow", "allowForSession", "deny", "cancel"]);

        let bash_events = can_use_tool(
            &mut state,
            "req-bash-session",
            "Bash",
            json!([add_rules("Bash", Some("curl -H 'Authorization: Bearer sk-1234567890abcdef1234'"), "localSettings")]),
        );
        let [DriverEvent::ApprovalRequested { payload: bash_payload }] = &bash_events[..] else {
            panic!("{bash_events:?}");
        };
        assert!(
            bash_payload.canonical_payload.contains(r#""toolName":"Bash""#)
                && bash_payload.canonical_payload.contains(r#""ruleContent":"curl"#)
                && !bash_payload.canonical_payload.contains("sk-1234567890abcdef1234"),
            "{}",
            bash_payload.canonical_payload
        );

        let pending = pending(&state, "req-cu");
        let always = build_validated_claude_approval_reply("req-cu".into(), pending, Some("allowForSession"), ApprovalChoice::AllowAlways).unwrap();
        assert_eq!(
            reply_body(always),
            json!({
                "behavior": "allow",
                "updatedInput": { "action": "screenshot" },
                // Rewritten to the session: nothing lands in the settings files.
                "updatedPermissions": [{
                    "type": "addRules",
                    "rules": [{ "toolName": "mcp__computer-use__screenshot" }],
                    "behavior": "allow",
                    "destination": "session",
                }],
            })
        );
        let once = build_validated_claude_approval_reply("req-cu".into(), pending, Some("allow"), ApprovalChoice::AllowOnce).unwrap();
        assert_eq!(reply_body(once), json!({ "behavior": "allow", "updatedInput": { "action": "screenshot" } }));
        assert!(build_validated_claude_approval_reply("req-cu".into(), pending, Some("allowForSession"), ApprovalChoice::AllowOnce).is_err());
    }

    #[test]
    fn without_usable_suggestions_the_session_is_not_offered() {
        let mut state = ClaudeNormalizerState::default();
        let events = can_use_tool(&mut state, "req-none", "mcp__claude-in-chrome__navigate", json!([]));
        let [DriverEvent::ApprovalRequested { payload }] = &events[..] else {
            panic!("{events:?}");
        };
        assert_eq!(payload.title, "Approve claude-in-chrome tool `navigate`");
        assert!(!payload.canonical_payload.contains("Session grant"));
        assert!(payload.offered_choices.iter().all(|c| c.normalized_choice != ApprovalChoice::AllowAlways));
        let pending = pending(&state, "req-none");
        assert!(build_validated_claude_approval_reply("req-none".into(), pending, None, ApprovalChoice::AllowAlways).is_err());
        assert!(build_validated_claude_approval_reply("req-none".into(), pending, Some("allowForSession"), ApprovalChoice::AllowAlways).is_err());

        let built_in = can_use_tool(&mut state, "req-bash", "Bash", json!([{ "type": "setMode", "mode": "acceptEdits", "destination": "session" }]));
        let [DriverEvent::ApprovalRequested { payload }] = &built_in[..] else {
            panic!("{built_in:?}");
        };
        assert_eq!(payload.title, "Approve Claude tool `Bash`");
        assert!(payload.offered_choices.iter().all(|c| c.choice_id != "allowForSession"));
    }

    #[test]
    fn session_permissions_keep_only_allow_rules_for_this_tool() {
        let tool = "mcp__node_repl__js";
        let kept = claude_session_permissions(
            tool,
            &[
                add_rules(tool, None, "projectSettings"),
                // The tool's own server is allowed too.
                add_rules("mcp__node_repl", None, "userSettings"),
                // Another tool, another server, a prefix that only looks alike.
                add_rules("mcp__other__js", None, "session"),
                add_rules("mcp__node", None, "session"),
                add_rules("Bash", Some("rm -rf:*"), "session"),
                // Not an allow rule addition.
                json!({ "type": "addRules", "rules": [{ "toolName": tool }], "behavior": "deny", "destination": "session" }),
                json!({ "type": "setMode", "mode": "bypassPermissions", "destination": "session" }),
                json!({ "type": "addDirectories", "directories": ["C:/"], "destination": "session" }),
                json!({ "type": "replaceRules", "rules": [{ "toolName": tool }], "behavior": "allow", "destination": "session" }),
                // Malformed.
                json!({ "type": "addRules", "rules": [], "behavior": "allow", "destination": "session" }),
                json!({ "type": "addRules", "rules": [{ "toolName": tool, "ruleContent": 5 }], "behavior": "allow" }),
                json!({ "type": "addRules", "rules": "everything", "behavior": "allow" }),
                // One foreign rule spoils the whole update.
                json!({ "type": "addRules", "rules": [{ "toolName": tool }, { "toolName": "Write" }], "behavior": "allow", "destination": "session" }),
            ],
        );
        assert_eq!(
            kept,
            [
                json!({ "type": "addRules", "rules": [{ "toolName": tool }], "behavior": "allow", "destination": "session" }),
                json!({ "type": "addRules", "rules": [{ "toolName": "mcp__node_repl" }], "behavior": "allow", "destination": "session" }),
            ]
        );
    }

    #[test]
    fn shell_rules_need_a_pattern_and_extra_fields_are_dropped() {
        assert!(claude_session_permissions("Bash", &[add_rules("Bash", None, "session")]).is_empty());
        assert!(claude_session_permissions("Bash", &[add_rules("Bash", Some("  "), "session")]).is_empty());
        let long = "x".repeat(MAX_SESSION_RULE_CONTENT_BYTES + 1);
        assert!(claude_session_permissions("Bash", &[add_rules("Bash", Some(&long), "session")]).is_empty());
        let mut suggestion = add_rules("Bash", Some("npm test:*"), "localSettings");
        suggestion["rules"][0]["extra"] = json!("ignored");
        assert_eq!(
            claude_session_permissions("Bash", &[suggestion]),
            [json!({ "type": "addRules", "rules": [{ "toolName": "Bash", "ruleContent": "npm test:*" }], "behavior": "allow", "destination": "session" })]
        );
        let many: Vec<Value> = (0..20).map(|i| add_rules("Read", Some(&format!("/repo/{i}/**")), "session")).collect();
        assert_eq!(claude_session_permissions("Read", &many).len(), MAX_SESSION_PERMISSION_UPDATES);
    }

    #[test]
    fn claude_can_use_tool_auto_approves_only_read_only_visible_peer_paths() {
        use crate::peer_access::{PeerReadAccessEntry, PeerReadAccessRegistry};
        let root = std::env::temp_dir().join(format!("acr-claude-peer-{}", uuid::Uuid::new_v4()));
        let peer_ws = root.join("peer-ws");
        let other_ws = root.join("other-ws");
        let sessions = root.join("sessions");
        std::fs::create_dir_all(peer_ws.join("src")).unwrap();
        std::fs::create_dir_all(other_ws.join("src")).unwrap();
        std::fs::create_dir_all(&sessions).unwrap();
        let peer_file = peer_ws.join("src").join("app.rs");
        let peer_env = peer_ws.join(".env");
        let other_file = other_ws.join("src").join("other.rs");
        let peer_session = sessions.join("peer-sess.jsonl");
        std::fs::write(&peer_file, "fn main() {}\n").unwrap();
        std::fs::write(&peer_env, "SECRET=1\n").unwrap();
        std::fs::write(&other_file, "fn other() {}\n").unwrap();
        std::fs::write(&peer_session, "{}\n").unwrap();

        let registry = PeerReadAccessRegistry::new(vec![]);
        registry.update(
            true,
            vec![
                PeerReadAccessEntry {
                    seat_id: "seat-caller".into(),
                    project_id: "proj-1".into(),
                    workspace_path: None,
                    session_path: None,
                },
                PeerReadAccessEntry {
                    seat_id: "seat-peer".into(),
                    project_id: "proj-1".into(),
                    workspace_path: Some(peer_ws.clone()),
                    session_path: Some(peer_session.clone()),
                },
                PeerReadAccessEntry {
                    seat_id: "seat-other".into(),
                    project_id: "proj-2".into(),
                    workspace_path: Some(other_ws.clone()),
                    session_path: None,
                },
            ],
        );

        let fence = SessionFence {
            seat_id: "seat-caller".into(),
            connection_id: "conn-1".into(),
            daemon_epoch: 1,
            conn_gen: 1,
            harness_session_id: Some("sess-caller".into()),
        };
        let mut state = ClaudeNormalizerState {
            expected_permission_mode: Some("acceptEdits".into()),
            peer_read_access: Some(registry),
            ..Default::default()
        };
        let send = |state: &mut ClaudeNormalizerState, id: &str, tool: &str, input: Value| {
            state.automatic_replies.clear();
            let frame: ClaudeInboundFrame = serde_json::from_value(json!({
                "type": "control_request",
                "request_id": id,
                "request": {
                    "subtype": "can_use_tool",
                    "tool_name": tool,
                    "input": input,
                    "permission_suggestions": [],
                    "tool_use_id": format!("toolu_{id}"),
                }
            }))
            .unwrap();
            normalize_claude_frame(&fence, state, frame).unwrap()
        };

        // Read on peer workspace & peer session file auto-approves without ApprovalRequested.
        let evs = send(&mut state, "r1", "Read", json!({ "file_path": peer_file.to_string_lossy() }));
        assert!(evs.is_empty());
        assert_eq!(state.automatic_replies.len(), 1);

        let evs = send(&mut state, "r2", "Read", json!({ "file_path": peer_session.to_string_lossy() }));
        assert!(evs.is_empty());
        assert_eq!(state.automatic_replies.len(), 1);

        // Recursive Grep/Glob on peer workspace, Write, Edit, Bash, .env, and cross-project peer
        // when scoped MUST still ask user.
        for (id, tool, input) in [
            ("g1", "Grep", json!({ "path": peer_ws.to_string_lossy(), "pattern": "main" })),
            ("g2", "Glob", json!({ "path": peer_ws.to_string_lossy(), "pattern": "**/*.rs" })),
            ("w1", "Write", json!({ "file_path": peer_file.to_string_lossy(), "content": "x" })),
            ("e1", "Edit", json!({ "file_path": peer_file.to_string_lossy(), "old_string": "a", "new_string": "b" })),
            ("b1", "Bash", json!({ "command": format!("cat {}", peer_file.display()) })),
            ("s1", "Read", json!({ "file_path": peer_env.to_string_lossy() })),
            ("x1", "Read", json!({ "file_path": other_file.to_string_lossy() })),
        ] {
            let evs = send(&mut state, id, tool, input);
            assert!(
                matches!(evs.as_slice(), [(_, FencedDriverEvent { event: DriverEvent::ApprovalRequested { .. }, .. })]),
                "{id}/{tool} must require user approval, got {evs:?}"
            );
            assert!(state.automatic_replies.is_empty());
        }

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn claude_can_use_tool_auto_approves_only_session_attachments_on_read() {
        let temp_base = std::fs::canonicalize(std::env::temp_dir())
            .unwrap_or_else(|_| std::env::temp_dir());
        let root = temp_base.join(format!("acr-claude-att-read-{}", uuid::Uuid::new_v4()));
        let att_dir_a = root.join("prompt-attachments").join("run").join("op-a").join("0-att-a");
        let att_dir_b = root.join("prompt-attachments").join("run").join("op-b").join("0-att-b");
        let outside_dir = root.join("outside");
        std::fs::create_dir_all(&att_dir_a).unwrap();
        std::fs::create_dir_all(&att_dir_b).unwrap();
        std::fs::create_dir_all(&outside_dir).unwrap();

        let session_a_pdf = att_dir_a.join("secret.pdf");
        let sibling_pdf = att_dir_a.join("sibling.pdf");
        let session_b_pdf = att_dir_b.join("other-session.pdf");
        let outside_file = outside_dir.join("outside.txt");
        std::fs::write(&session_a_pdf, b"%PDF-1.4\n").unwrap();
        std::fs::write(&sibling_pdf, b"%PDF-1.4\n").unwrap();
        std::fs::write(&session_b_pdf, b"%PDF-1.4\n").unwrap();
        std::fs::write(&outside_file, b"secret\n").unwrap();

        let canon_a = canonical_attachment_read_path(&session_a_pdf)
            .expect("session A staged PDF must canonicalize");
        let canon_b = canonical_attachment_read_path(&session_b_pdf)
            .expect("session B staged PDF must canonicalize");

        let fence_a = SessionFence {
            seat_id: "seat-a".into(),
            connection_id: "conn-a".into(),
            daemon_epoch: 1,
            conn_gen: 1,
            harness_session_id: Some("sess-a".into()),
        };
        let mut state_a = ClaudeNormalizerState {
            expected_permission_mode: Some("default".into()),
            ..Default::default()
        };
        let added_a = state_a.register_canonical_attachment_read_paths(&[canon_a.clone()]);
        assert_eq!(added_a, vec![canon_a.clone()]);

        let mut state_b = ClaudeNormalizerState {
            expected_permission_mode: Some("default".into()),
            ..Default::default()
        };
        state_b.register_canonical_attachment_read_paths(&[canon_b]);

        let send = |state: &mut ClaudeNormalizerState, id: &str, tool: &str, input: Value| {
            state.automatic_replies.clear();
            let frame: ClaudeInboundFrame = serde_json::from_value(json!({
                "type": "control_request",
                "request_id": id,
                "request": {
                    "subtype": "can_use_tool",
                    "tool_name": tool,
                    "input": input,
                    "permission_suggestions": [],
                    "tool_use_id": format!("toolu_{id}"),
                }
            }))
            .unwrap();
            normalize_claude_frame(&fence_a, state, frame).unwrap()
        };

        // 1. Direct Read on this session's exact attachment auto-approves across permission modes
        //    (including `default`, `acceptEdits`, and `plan`) and preserves extra Read fields like `pages`.
        for (idx, mode) in ["default", "acceptEdits", "plan"].into_iter().enumerate() {
            state_a.expected_permission_mode = Some(mode.into());
            let input = json!({ "file_path": session_a_pdf.to_string_lossy(), "pages": "1" });
            let evs = send(&mut state_a, &format!("ok-{idx}"), "Read", input.clone());
            assert!(evs.is_empty(), "mode {mode} should auto-approve Read on session attachment");
            assert_eq!(state_a.automatic_replies.len(), 1);
            let reply_json = serde_json::to_value(&state_a.automatic_replies[0]).unwrap();
            assert_eq!(reply_json["response"]["response"]["behavior"], json!("allow"));
            assert_eq!(reply_json["response"]["response"]["updatedInput"], input);
        }

        // Windows forward-slash spelling of the exact same regular file also matches cleanly.
        #[cfg(windows)]
        {
            let forward_slash = session_a_pdf.to_string_lossy().replace('\\', "/");
            let evs = send(&mut state_a, "ok-slash", "Read", json!({ "file_path": forward_slash }));
            assert!(evs.is_empty());
            assert_eq!(state_a.automatic_replies.len(), 1);
        }

        // 2. Sibling file in same dir, directory itself, other session's attachment, `..` / `.`
        //    paths, relative path, non-Read tools, and command-bearing inputs MUST still ask user.
        let dotdot_escape = format!("{}\\..\\..\\..\\outside\\outside.txt", att_dir_a.display());
        let dotdot_roundtrip = format!("{}\\..\\0-att-a\\secret.pdf", att_dir_a.display());
        let dot_current = format!("{}\\.\\secret.pdf", att_dir_a.display());
        for (id, tool, input) in [
            ("sib", "Read", json!({ "file_path": sibling_pdf.to_string_lossy() })),
            ("dir", "Read", json!({ "file_path": att_dir_a.to_string_lossy() })),
            ("other-sess", "Read", json!({ "file_path": session_b_pdf.to_string_lossy() })),
            ("outside", "Read", json!({ "file_path": outside_file.to_string_lossy() })),
            ("dotdot-esc", "Read", json!({ "file_path": dotdot_escape })),
            ("dotdot-rt", "Read", json!({ "file_path": dotdot_roundtrip })),
            ("dot-cur", "Read", json!({ "file_path": dot_current })),
            ("rel", "Read", json!({ "file_path": "secret.pdf" })),
            ("cmd-key", "Read", json!({ "file_path": session_a_pdf.to_string_lossy(), "command": "cat" })),
            ("write", "Write", json!({ "file_path": session_a_pdf.to_string_lossy(), "content": "x" })),
            ("edit", "Edit", json!({ "file_path": session_a_pdf.to_string_lossy(), "old_string": "a", "new_string": "b" })),
            ("bash", "Bash", json!({ "command": format!("cat {}", session_a_pdf.display()) })),
            ("glob", "Glob", json!({ "path": att_dir_a.to_string_lossy(), "pattern": "*.pdf" })),
            ("grep", "Grep", json!({ "path": session_a_pdf.to_string_lossy(), "pattern": "PDF" })),
        ] {
            let evs = send(&mut state_a, id, tool, input);
            assert!(
                matches!(evs.as_slice(), [(_, FencedDriverEvent { event: DriverEvent::ApprovalRequested { .. }, .. })]),
                "{id}/{tool} must require user approval, got {evs:?}"
            );
            assert!(state_a.automatic_replies.is_empty());
        }

        // 3. Symlink / NTFS directory junction paths MUST still ask user (both reaching outside
        //    and aliasing the registered attachment through a link).
        #[cfg(unix)]
        {
            let link_to_outside = att_dir_a.join("link-out.pdf");
            let link_to_self = att_dir_a.join("link-self.pdf");
            std::os::unix::fs::symlink(&outside_file, &link_to_outside).unwrap();
            std::os::unix::fs::symlink(&session_a_pdf, &link_to_self).unwrap();
            assert_eq!(canonical_attachment_read_path(&link_to_self), None);
            for (id, path) in [("sym-out", &link_to_outside), ("sym-self", &link_to_self)] {
                let evs = send(&mut state_a, id, "Read", json!({ "file_path": path.to_string_lossy() }));
                assert!(matches!(
                    evs.as_slice(),
                    [(_, FencedDriverEvent { event: DriverEvent::ApprovalRequested { .. }, .. })]
                ));
                assert!(state_a.automatic_replies.is_empty());
            }
        }
        #[cfg(windows)]
        {
            let junction_att = root.join("junction-att");
            let junction_out = root.join("junction-out");
            let mk_att = std::process::Command::new("cmd")
                .args(["/D", "/C", "mklink", "/J"])
                .arg(&junction_att)
                .arg(&att_dir_a)
                .output()
                .map(|o| o.status.success())
                .unwrap_or(false);
            let mk_out = std::process::Command::new("cmd")
                .args(["/D", "/C", "mklink", "/J"])
                .arg(&junction_out)
                .arg(&outside_dir)
                .output()
                .map(|o| o.status.success())
                .unwrap_or(false);
            assert!(mk_att && mk_out, "test NTFS junctions must be created");
            let via_junction_self = junction_att.join("secret.pdf");
            let via_junction_out = junction_out.join("outside.txt");
            assert_eq!(canonical_attachment_read_path(&via_junction_self), None);
            for (id, path) in [
                ("junc-self", &via_junction_self),
                ("junc-out", &via_junction_out),
            ] {
                let evs = send(&mut state_a, id, "Read", json!({ "file_path": path.to_string_lossy() }));
                assert!(
                    matches!(
                        evs.as_slice(),
                        [(_, FencedDriverEvent { event: DriverEvent::ApprovalRequested { .. }, .. })]
                    ),
                    "{id} via junction must require user approval, got {evs:?}"
                );
                assert!(state_a.automatic_replies.is_empty());
            }
            let _ = std::fs::remove_dir(&junction_att);
            let _ = std::fs::remove_dir(&junction_out);
        }

        // 4. Rollback removes the registered path so Read asks for approval again.
        state_a.rollback_attachment_read_paths(&added_a);
        let evs = send(&mut state_a, "after-rb", "Read", json!({ "file_path": session_a_pdf.to_string_lossy() }));
        assert!(matches!(
            evs.as_slice(),
            [(_, FencedDriverEvent { event: DriverEvent::ApprovalRequested { .. }, .. })]
        ));
        assert!(state_a.automatic_replies.is_empty());

        let _ = std::fs::remove_dir_all(&root);
    }
}

fn is_clean_absolute_attachment_path(raw: &str) -> bool {
    if raw.is_empty()
        || raw != raw.trim()
        || raw.contains('\0')
        || raw
            .chars()
            .any(|c| c.is_control() || acr_core::redaction::is_bidi_override(c))
    {
        return false;
    }
    let path = Path::new(raw);
    if !path.is_absolute() {
        return false;
    }
    !path
        .components()
        .any(|c| matches!(c, Component::ParentDir | Component::CurDir))
}

pub(crate) fn canonical_attachment_read_path(path: &Path) -> Option<PathBuf> {
    let raw = path.to_str()?;
    if !is_clean_absolute_attachment_path(raw) {
        return None;
    }
    if acr_core::artifact_fs::reject_symlink_or_reparse_ancestors_existing(path).is_err() {
        return None;
    }
    let meta = std::fs::symlink_metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let canon = std::fs::canonicalize(path).ok()?;
    if !canon.is_file() {
        return None;
    }
    Some(canon)
}

fn claude_can_use_tool_attachment_read_allowed(
    state: &ClaudeNormalizerState,
    tool_name: &str,
    input: &Value,
) -> bool {
    if state.allowed_attachment_read_paths.is_empty() || tool_name != "Read" {
        return false;
    }
    let Some(obj) = input.as_object() else {
        return false;
    };
    if obj.keys().any(|k| {
        matches!(
            k.to_ascii_lowercase().as_str(),
            "command" | "cmd" | "script" | "commandline" | "command_line" | "shell"
        )
    }) {
        return false;
    }
    let Some(target_path) = obj.get("file_path").and_then(Value::as_str) else {
        return false;
    };
    let Some(canon_candidate) = canonical_attachment_read_path(Path::new(target_path)) else {
        return false;
    };
    state.allowed_attachment_read_paths.contains(&canon_candidate)
}

fn claude_can_use_tool_peer_read_allowed(
    state: &ClaudeNormalizerState,
    caller_seat_id: &str,
    tool_name: &str,
    input: &Value,
) -> bool {
    if state.plan_turn_id.is_some() {
        return false;
    }
    if !matches!(
        state.expected_permission_mode.as_deref(),
        Some("acceptEdits" | "auto")
    ) {
        return false;
    }
    let Some(registry) = state.peer_read_access.as_ref() else {
        return false;
    };
    let Some(obj) = input.as_object() else {
        return false;
    };
    if obj.keys().any(|k| {
        matches!(
            k.to_ascii_lowercase().as_str(),
            "command" | "cmd" | "script" | "commandline" | "command_line" | "shell"
        )
    }) {
        return false;
    }
    // Strictly direct single-file reads (`Read`), never recursive directory searches (`Grep`/`Glob`).
    let target_path = match tool_name {
        "Read" => obj.get("file_path").and_then(Value::as_str),
        _ => None,
    };
    let Some(target_path) = target_path else {
        return false;
    };
    registry.is_peer_read_allowed(caller_seat_id, target_path)
}
