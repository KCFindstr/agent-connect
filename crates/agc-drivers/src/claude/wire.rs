//! Exact Claude Code (`2.1.330`) raw stdio `stream-json` wire structs, pre-dispatch & runtime
//! Trust Verification Oracle (`P0.3`), live typed approval/multi-select validation (`P0.4`),
//! bounded orphan subagent buffer (`P1.4`), UUID-to-operation ledger (`P1.8`), and full
//! `unifiedWindows` rate-limit/recovery parsing (`P1.14`).

use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::ErrorKind;
use std::path::Path;

use agc_core::commands::{
    CommandArgSchema, CommandAvailability, CommandEntry, CommandExecClass, CommandSchedulingPolicy,
    CommandSource,
};
use agc_core::domain::{
    ApprovalMode, ChildAddressHandle, HarnessKind, SubagentAction, SubagentInteractionTier,
    TrustProfile,
};
use agc_core::ids::NativeRequestId;
use agc_core::ledgers::{AccountQuotaRecord, QuotaConfidence, UsageAccountingMode, UsageSample};
use agc_core::redaction::{redact_json_map, redact_sensitive_text};
use agc_core::runtime::{
    ApprovalChoice, ApprovalRiskClass, AuthState, InteractiveQuestion, InteractiveQuestionOption,
    OfferedApprovalChoice, SessionFence, ThreadScope,
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::discovery::sha256_hex;
use crate::protocol::{
    ApprovalRequestPayload, DriverError, DriverEvent, DriverResult, EventOrigin, FencedDriverEvent,
    SubagentEvent, TurnOutcome, UserInputRequestPayload,
};

const MAX_ORPHAN_KEYS: usize = 16;
const MAX_FRAMES_PER_ORPHAN: usize = 64;

/// Maps Guild per-seat `ApprovalMode` to `claude.exe 2.1.330` `--permission-mode`.
pub fn claude_permission_mode_flag(mode: ApprovalMode) -> &'static str {
    match mode {
        ApprovalMode::Manual => "manual",
        ApprovalMode::AutoWorkspace => "acceptEdits",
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
    McpStatus,
    SetPermissionMode { mode: String },
    SetModel { model: String },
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
    System(ClaudeSystemEvent),
    CommandLifecycle {
        command_uuid: String,
        state: String,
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
    },
    User {
        message: Value,
        parent_tool_use_id: Option<String>,
        session_id: Option<String>,
        uuid: Option<String>,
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
    },
    McpElicitation {
        server_name: Option<String>,
        message: Option<String>,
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
        plugins: Vec<Value>,
        #[serde(default)]
        capabilities: Vec<String>,
    },
    Status {
        status: Option<String>,
        session_id: Option<String>,
        #[serde(default)]
        user_message_uuids: Vec<String>,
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
    ApiRetry {
        attempt: u32,
        max_retries: u32,
        retry_delay_ms: u64,
        error_status: Option<u16>,
        error: Option<String>,
    },
    CompactBoundary {
        compact_metadata: Option<Value>,
        session_id: Option<String>,
    },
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
    pub duration_api_ms: Option<u64>,
    pub usage: Option<Value>,
    pub result: Option<String>,
}

const MAX_TRUST_FILE_BYTES: u64 = 4 * 1024 * 1024;
const MAX_PENDING_CLAUDE_REQUESTS: usize = 256;
const MAX_SEEN_CLAUDE_REQUEST_IDS: usize = 1024;
const CLAUDE_APPROVAL_TTL_SECS: i64 = 300;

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

/// Protected, hash-verified snapshot of workspace Claude configuration files (`P0.3`).
/// Materialized into an owner-only private directory with read-only permissions right after
/// verifying `approved_trust_settings_hash` so Claude NEVER re-opens mutable workspace files
/// independently (closing workspace TOCTOU). Cleaned up automatically on `Drop`.
#[derive(Debug)]
pub struct ClaudeVerifiedSnapshot {
    dir: std::path::PathBuf,
    pub settings_path: Option<std::path::PathBuf>,
    pub mcp_config_path: Option<std::path::PathBuf>,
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
        #[cfg(windows)]
        crate::discovery::verify_windows_owner_only_dacl(path)?;
    }
    Ok(())
}

#[cfg(unix)]
extern "C" {
    #[link_name = "geteuid"]
    fn claude_unix_geteuid() -> u32;
}

/// Ensures an owner-only private parent directory (`%LOCALAPPDATA%\agent-connect\claude-snapshots`
/// on Windows, `$HOME/.agent-connect/claude-snapshots` on Unix) exists AND verifies EVERY ancestor
/// component is symlink-free and properly owned/protected (`P0.3`), AND verifies the snapshot parent
/// itself is strictly owner-only (`0o077 == 0` + `uid == euid` on Unix; non-owner write/delete-child
/// rejected on Windows)!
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

    // Walk EVERY ancestor component of `parent` to verify NO symlinks and NO unsafe write/delete-child!
    let canonical_parent = std::fs::canonicalize(&parent).map_err(|err| {
        DriverError::VerificationFailed(format!(
            "failed canonicalizing Claude snapshot parent `{}`: {err}",
            parent.display()
        ))
    })?;
    let mut cur = std::path::PathBuf::new();
    for comp in canonical_parent.components() {
        cur.push(comp);
        if matches!(
            comp,
            std::path::Component::Prefix(_) | std::path::Component::RootDir
        ) {
            continue;
        }
        let meta = std::fs::symlink_metadata(&cur).map_err(|err| {
            DriverError::VerificationFailed(format!(
                "failed inspecting Claude snapshot ancestor `{}`: {err}",
                cur.display()
            ))
        })?;
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err(DriverError::VerificationFailed(format!(
                "Claude snapshot ancestor `{}` is a symlink or non-directory",
                cur.display()
            )));
        }
        #[cfg(windows)]
        crate::discovery::verify_windows_path_dacl(&cur)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let euid = unsafe { claude_unix_geteuid() };
            let uid = meta.uid();
            if uid != 0 && uid != euid {
                return Err(DriverError::VerificationFailed(format!(
                    "Claude snapshot ancestor `{}` is owned by another user",
                    cur.display()
                )));
            }
            if (meta.mode() & 0o022) != 0 {
                return Err(DriverError::VerificationFailed(format!(
                    "Claude snapshot ancestor `{}` is group- or world-writable",
                    cur.display()
                )));
            }
        }
    }
    // Enforce STRICT owner-only permissions on `claude-snapshots` itself (`P0.3`):
    // - Windows: reject ANY non-owner/non-SYSTEM/non-Administrators SID with write/delete-child!
    // - Unix: require `mode & 0o077 == 0` (rejects `0o755`!) and `uid == euid`!
    #[cfg(windows)]
    crate::discovery::verify_windows_owner_only_dacl(&canonical_parent)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let meta = std::fs::symlink_metadata(&canonical_parent).map_err(|err| {
            DriverError::VerificationFailed(format!(
                "failed inspecting Claude snapshot parent `{}`: {err}",
                canonical_parent.display()
            ))
        })?;
        let euid = unsafe { claude_unix_geteuid() };
        if meta.uid() != euid || (meta.mode() & 0o077) != 0 {
            return Err(DriverError::VerificationFailed(format!(
                "Claude snapshot parent `{}` must be owner-only (0700) and owned by current user",
                canonical_parent.display()
            )));
        }
    }
    Ok(canonical_parent)
}

/// Reads workspace `.claude/settings.json`, `.claude/settings.local.json`, and `.mcp.json` ONCE
/// via `read_non_symlink_bounded` (`O_NOFOLLOW | O_NONBLOCK`), verifies the exact SHA-256 hash
/// against `expected_hash`, and materializes protected read-only snapshot files (`P0.3`).
pub fn prepare_verified_claude_trust_snapshot(
    workspace_root: &Path,
    expected_hash: &str,
    base_mcp_config_path: Option<&Path>,
) -> DriverResult<ClaudeVerifiedSnapshot> {
    let mut payload = Vec::new();
    let mut captured: [Option<Vec<u8>>; 3] = [None, None, None];
    let rels = [
        ".claude/settings.json",
        ".claude/settings.local.json",
        ".mcp.json",
    ];
    for (idx, rel) in rels.iter().enumerate() {
        payload.extend_from_slice(rel.as_bytes());
        payload.push(0);
        if let Some(bytes) = read_non_symlink_bounded(workspace_root, rel)? {
            payload.extend_from_slice(&bytes);
            captured[idx] = Some(bytes);
        }
        payload.push(0xff);
    }
    let actual = sha256_hex(&payload);
    if actual != expected_hash {
        return Err(DriverError::VerificationFailed(
            "workspace Claude hooks/MCP hash drifted before spawn".into(),
        ));
    }

    let parent_root = ensure_verified_claude_snapshot_parent()?;
    let snap_dir = parent_root.join(format!("snap-{}", uuid::Uuid::new_v4()));
    #[cfg(windows)]
    {
        // P0.3: Create snapshot dir atomically under the verified owner-only parent with an
        // explicit protected owner-only Windows DACL (`D:P(A;OICI;GA;;;<current-user-sid>)`),
        // then strictly verify owner-only DACL immediately!
        crate::process::create_owner_only_dir(&snap_dir)?;
        crate::discovery::verify_windows_owner_only_dacl(&snap_dir)?;
    }
    #[cfg(not(windows))]
    {
        use std::os::unix::fs::{DirBuilderExt, MetadataExt};
        let mut builder = std::fs::DirBuilder::new();
        builder.mode(0o700);
        builder.create(&snap_dir).map_err(|err| {
            DriverError::VerificationFailed(format!(
                "failed creating private Claude snapshot dir: {err}"
            ))
        })?;
        // Verify newly created `snap-<uuid>` directory is non-symlink, owned by euid, and 0700!
        let meta = std::fs::symlink_metadata(&snap_dir).map_err(|err| {
            DriverError::VerificationFailed(format!(
                "failed verifying new Claude snapshot dir: {err}"
            ))
        })?;
        let euid = unsafe { claude_unix_geteuid() };
        if meta.file_type().is_symlink()
            || !meta.is_dir()
            || meta.uid() != euid
            || (meta.mode() & 0o077) != 0
        {
            let _ = std::fs::remove_dir_all(&snap_dir);
            return Err(DriverError::VerificationFailed(
                "new Claude snapshot dir failed owner-only (0700) verification".into(),
            ));
        }
    }

    let mut snap = ClaudeVerifiedSnapshot {
        dir: snap_dir.clone(),
        settings_path: None,
        mcp_config_path: None,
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
        let sp = snap_dir.join("settings.json");
        write_readonly_snapshot_json(&sp, &Value::Object(merged_settings))?;
        snap.settings_path = Some(sp);
    }

    // Merge verified workspace `.mcp.json` + host `request.mcp_config_path` (e.g. `agc_world`).
    let mut merged_servers = serde_json::Map::new();
    let mut has_mcp = false;
    if let Some(bytes) = captured[2].as_ref() {
        let val: Value = serde_json::from_slice(bytes).map_err(|err| {
            DriverError::VerificationFailed(format!("invalid JSON in `.mcp.json`: {err}"))
        })?;
        if let Some(servers) = val.get("mcpServers").and_then(Value::as_object) {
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
pub fn compute_workspace_claude_trust_hash(workspace_root: &Path) -> DriverResult<String> {
    let mut payload = Vec::new();
    for rel in [
        ".claude/settings.json",
        ".claude/settings.local.json",
        ".mcp.json",
    ] {
        payload.extend_from_slice(rel.as_bytes());
        payload.push(0);
        if let Some(bytes) = read_non_symlink_bounded(workspace_root, rel)? {
            payload.extend_from_slice(&bytes);
        }
        payload.push(0xff);
    }
    Ok(sha256_hex(&payload))
}

/// Validates that an Untrusted working directory is a real non-symlink directory with NO
/// `.claude/`, `.claude.json`, or `.mcp.json` anywhere in itself or any ancestor directory (`P0.3`).
/// Uses `symlink_metadata` so dangling symlinks and permission errors FAIL CLOSED.
pub fn verify_untrusted_cwd_isolated(cwd: &Path) -> DriverResult<()> {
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
    for ancestor in cwd.ancestors() {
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

/// Pre-dispatch Trust Oracle verified via zero-token `initialize` + `mcp_status` controls
/// BEFORE `spawn_session` returns and BEFORE any user prompt can ever be written (`P0.3`).
pub fn verify_pre_dispatch_controls_oracle(
    trust_profile: TrustProfile,
    expected_permission_mode: &str,
    approved_mcp_servers: &HashSet<String>,
    approved_plugins: &HashSet<String>,
    init_response: &Value,
    mcp_status_response: &Value,
) -> DriverResult<()> {
    // P0.3: Require AFFIRMATIVE permission-mode evidence in `initialize` (never silently pass if absent!).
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

    // P0.3: Require explicit well-formed `mcpServers` array (NEVER silently pass missing/malformed!).
    let servers = mcp_status_response
        .get("mcpServers")
        .and_then(Value::as_array)
        .ok_or_else(|| {
            DriverError::VerificationFailed(
                "Claude pre-dispatch oracle: mcp_status response missing required `mcpServers` array"
                    .into(),
            )
        })?;

    for server in servers {
        let Some(name) = server.get("name").and_then(Value::as_str) else {
            return Err(DriverError::VerificationFailed(
                "Claude pre-dispatch oracle: malformed MCP server entry missing `name`".into(),
            ));
        };
        let scope = server.get("scope").and_then(Value::as_str).unwrap_or("");
        if trust_profile == TrustProfile::Untrusted && scope == "project" {
            return Err(DriverError::VerificationFailed(format!(
                "Claude pre-dispatch oracle (Untrusted): project-scoped MCP server `{name}` detected"
            )));
        }
        if !approved_mcp_servers.contains(name) {
            return Err(DriverError::VerificationFailed(format!(
                "Claude pre-dispatch oracle ({trust_profile:?}): undeclared MCP server `{name}`"
            )));
        }
    }

    // P0.3: Require AFFIRMATIVE plugin/command inventory evidence from `initialize`.
    // Live `claude.exe 2.1.330` omits a top-level `plugins` key on `initialize` and instead
    // reports `commands[]` with `builtin: true` for built-ins vs plugin-namespaced / non-builtin
    // entries. Require at least one of `plugins` or `commands` as a valid JSON array, and fail
    // closed on any unapproved plugin or non-builtin plugin command!
    let has_plugins_field = init_response.get("plugins").is_some();
    let has_commands_field = init_response.get("commands").is_some();
    if !has_plugins_field && !has_commands_field {
        return Err(DriverError::VerificationFailed(
            "Claude pre-dispatch oracle: initialize response missing required `plugins`/`commands` inventory evidence"
                .into(),
        ));
    }

    if let Some(plugins_val) = init_response.get("plugins") {
        let Some(plugins) = plugins_val.as_array() else {
            return Err(DriverError::VerificationFailed(
                "Claude pre-dispatch oracle: malformed non-array `plugins` field".into(),
            ));
        };
        for plugin in plugins {
            let Some(name) = plugin
                .get("name")
                .and_then(Value::as_str)
                .or_else(|| plugin.as_str())
                .filter(|s| !s.is_empty())
            else {
                return Err(DriverError::VerificationFailed(
                    "Claude pre-dispatch oracle: malformed plugin entry missing name".into(),
                ));
            };
            if !approved_plugins.contains(name) {
                return Err(DriverError::VerificationFailed(format!(
                    "Claude pre-dispatch oracle ({trust_profile:?}): undeclared plugin `{name}`"
                )));
            }
        }
    }

    if let Some(commands_val) = init_response.get("commands") {
        let Some(commands) = commands_val.as_array() else {
            return Err(DriverError::VerificationFailed(
                "Claude pre-dispatch oracle: malformed non-array `commands` field".into(),
            ));
        };
        for cmd in commands {
            let Some(name) = cmd
                .get("name")
                .and_then(Value::as_str)
                .or_else(|| cmd.as_str())
                .filter(|s| !s.is_empty())
            else {
                return Err(DriverError::VerificationFailed(
                    "Claude pre-dispatch oracle: malformed command entry missing name".into(),
                ));
            };
            let is_builtin = cmd.get("builtin").and_then(Value::as_bool);
            let source = cmd.get("source").and_then(Value::as_str).unwrap_or("");
            if source.eq_ignore_ascii_case("plugin")
                || (is_builtin == Some(false) && trust_profile == TrustProfile::Untrusted)
            {
                let plugin_ns = name.split_once(':').map(|(ns, _)| ns).unwrap_or(name);
                if !approved_plugins.contains(plugin_ns) {
                    return Err(DriverError::VerificationFailed(format!(
                        "Claude pre-dispatch oracle ({trust_profile:?}): undeclared plugin/custom command `{name}`"
                    )));
                }
            }
            if let Some((ns, _)) = name.split_once(':') {
                if is_builtin != Some(true) && !approved_plugins.contains(ns) {
                    return Err(DriverError::VerificationFailed(format!(
                        "Claude pre-dispatch oracle ({trust_profile:?}): undeclared plugin-namespaced command `{name}`"
                    )));
                }
            }
        }
    }
    Ok(())
}

/// Mandatory `system:init` Verification Oracle (§3.6, `P0.3`, Gate `G7`).
///
/// Checks MCP servers, plugins (in BOTH Untrusted and UserTrusted — an empty `approved_plugins`
/// set permits ZERO plugins!), cwd, and version on every `system:init`.
#[allow(clippy::too_many_arguments)]
pub fn verify_system_init_oracle(
    trust_profile: TrustProfile,
    expected_cwd: Option<&str>,
    expected_version_prefix: Option<&str>,
    approved_mcp_servers: &HashSet<String>,
    approved_plugins: &HashSet<String>,
    observed_cwd: &str,
    observed_version: &str,
    mcp_servers: &[Value],
    plugins: &[Value],
) -> DriverResult<()> {
    if let Some(exp_ver) = expected_version_prefix {
        if !exp_ver.is_empty() && !observed_version.starts_with(exp_ver) {
            return Err(DriverError::VerificationFailed(format!(
                "system:init oracle: CLI version mismatch (expected `{exp_ver}*`, got `{observed_version}`)"
            )));
        }
    }
    if let Some(exp_cwd) = expected_cwd {
        if !exp_cwd.is_empty() && !paths_equivalent(exp_cwd, observed_cwd) {
            return Err(DriverError::VerificationFailed(format!(
                "system:init oracle: cwd mismatch (expected `{exp_cwd}`, got `{observed_cwd}`)"
            )));
        }
    }

    for server in mcp_servers {
        let name = server
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("<unnamed>");
        if !approved_mcp_servers.contains(name) {
            return Err(DriverError::VerificationFailed(format!(
                "system:init Verification Oracle aborted ({trust_profile:?}): undeclared MCP server `{name}`"
            )));
        }
    }

    // Strict plugin check for BOTH profiles: empty `approved_plugins` allows ZERO plugins (`P0.3`)!
    for plugin in plugins {
        let name = plugin
            .get("name")
            .and_then(Value::as_str)
            .or_else(|| plugin.as_str())
            .unwrap_or("<unnamed>");
        if !approved_plugins.contains(name) {
            return Err(DriverError::VerificationFailed(format!(
                "system:init Verification Oracle aborted ({trust_profile:?}): undeclared plugin `{name}`"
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

/// Live typed pending control request with expiry and lock-free revocation token (`P0.4`).
#[derive(Debug, Clone)]
pub struct PendingClaudeControlRequest {
    pub tool_name: String,
    pub original_input: Value,
    pub is_ask_user_question: bool,
    pub is_mcp_elicitation: bool,
    pub offered_choices: Vec<OfferedApprovalChoice>,
    pub question_multi_select: BTreeMap<String, bool>,
    /// Map of `question_id -> (offered_option_ids, allow_freeform)` (`P0.4`).
    pub question_options: BTreeMap<String, (Vec<String>, bool)>,
    pub expires_at: DateTime<Utc>,
    /// Lock-free atomic revocation flag flipped on turn terminal/interrupt/expiry (`P0.4`).
    pub revoked: std::sync::Arc<std::sync::atomic::AtomicBool>,
    pub claimed: bool,
}

/// Stateful per-session normalizer with bounded orphan buffering & byte cap (`P1.4`), bounded
/// pending requests with revocation (`P0.4`), multi-bucket quota tracking (`P1.14`), and explicit
/// UUID-to-operation ledger (`P1.8`).
#[derive(Debug, Default)]
pub struct ClaudeNormalizerState {
    pub trust_profile: TrustProfile,
    pub expected_cwd: Option<String>,
    pub expected_version: Option<String>,
    pub expected_permission_mode: Option<String>,
    pub approved_mcp_servers: HashSet<String>,
    pub approved_plugins: HashSet<String>,
    pub pre_dispatch_verified: bool,
    pub initial_init_verified: bool,
    pub observed_session_id: Option<String>,
    pub policy_revision: i64,
    pub model_slug: String,
    /// Human prompt & steer UUIDs pre-registered BEFORE stdin write (`P1.8`).
    pub in_flight_human_uuids: HashMap<String, String>, // prompt_uuid -> client_request_id
    /// UUIDs for which `TurnAcknowledged` was already emitted so `queued` never duplicates (`P1.8`).
    pub acknowledged_human_uuids: HashSet<String>,
    pub active_human_turn_uuid: Option<String>,
    /// True once wire frames (`CommandLifecycle`/`User` replay/assistant output) confirm the
    /// current `active_human_turn_uuid` has actually started executing (`P1.8`).
    pub human_turn_started_on_wire: bool,
    pub active_autonomous_wake_id: Option<String>,
    pub settled_result_uuids: HashSet<String>,
    pub last_settled_turn: Option<(String, TurnOutcome)>,
    pub known_subagents: HashMap<String, String>, // tool_use_id -> task_id
    pub orphan_child_frames: HashMap<String, Vec<ClaudeInboundFrame>>,
    pub retained_orphan_bytes: usize,
    pub pending_control_requests: HashMap<NativeRequestId, PendingClaudeControlRequest>,
    pub seen_control_request_ids: std::collections::VecDeque<NativeRequestId>,
    pub bucket_rate_limited: HashMap<String, bool>,
}

impl ClaudeNormalizerState {
    /// Atomically revokes all live pending control requests (marking their lock-free revocation
    /// flags so any reply still queued in the writer is blocked before OS pipe write, `P0.4`).
    pub fn revoke_all_pending_requests(&mut self) {
        for (_, pending) in self.pending_control_requests.drain() {
            pending
                .revoked
                .store(true, std::sync::atomic::Ordering::Release);
        }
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

    fn try_register_control_request(
        &mut self,
        native_id: NativeRequestId,
        req: PendingClaudeControlRequest,
    ) -> bool {
        if self.pending_control_requests.contains_key(&native_id)
            || self
                .seen_control_request_ids
                .iter()
                .any(|seen| seen == &native_id)
        {
            return false;
        }
        if self.pending_control_requests.len() >= MAX_PENDING_CLAUDE_REQUESTS {
            return false;
        }
        self.seen_control_request_ids.push_back(native_id.clone());
        while self.seen_control_request_ids.len() > MAX_SEEN_CLAUDE_REQUEST_IDS {
            self.seen_control_request_ids.pop_front();
        }
        self.pending_control_requests.insert(native_id, req);
        true
    }
}

/// Normalizes a single inbound `ClaudeInboundFrame` into `(is_control, FencedDriverEvent)`.
pub fn normalize_claude_frame(
    fence: &SessionFence,
    state: &mut ClaudeNormalizerState,
    frame: ClaudeInboundFrame,
) -> DriverResult<Vec<(bool, FencedDriverEvent)>> {
    let now = Utc::now();
    let mut out = Vec::new();

    match frame {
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
                    tool_name,
                    input,
                    blocked_path,
                    tool_use_id,
                    ..
                } => {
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
                        let expires_at = now + chrono::Duration::seconds(CLAUDE_APPROVAL_TTL_SECS);
                        if !state.try_register_control_request(
                            native_id.clone(),
                            PendingClaudeControlRequest {
                                tool_name,
                                original_input: input,
                                is_ask_user_question: true,
                                is_mcp_elicitation: false,
                                offered_choices: Vec::new(),
                                question_multi_select: q_multi,
                                question_options: q_opts,
                                expires_at,
                                revoked: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(
                                    false,
                                )),
                                claimed: false,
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
                                        title: "Claude asks a question".to_string(),
                                        questions,
                                        deadline_at: Some(expires_at),
                                    },
                                },
                            },
                        ));
                    } else {
                        let choices = standard_claude_choices();
                        let redacted_input = redact_claude_value(&input);
                        let canonical_payload = serde_json::to_string_pretty(&redacted_input)
                            .unwrap_or_else(|_| redacted_input.to_string());
                        let risk_class = classify_claude_tool_risk(&tool_name, &canonical_payload);
                        let expires_at = now + chrono::Duration::seconds(CLAUDE_APPROVAL_TTL_SECS);
                        if !state.try_register_control_request(
                            native_id.clone(),
                            PendingClaudeControlRequest {
                                tool_name: tool_name.clone(),
                                original_input: input,
                                is_ask_user_question: false,
                                is_mcp_elicitation: false,
                                offered_choices: choices.clone(),
                                question_multi_select: BTreeMap::new(),
                                question_options: BTreeMap::new(),
                                expires_at,
                                revoked: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(
                                    false,
                                )),
                                claimed: false,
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
                                        native_request_id: native_id,
                                        child_id: None,
                                        thread_id: fence.harness_session_id.clone(),
                                        turn_id: Some(state.current_turn_id()),
                                        item_id: tool_use_id,
                                        title: format!("Approve Claude tool `{tool_name}`"),
                                        canonical_payload,
                                        cwd: blocked_path,
                                        risk_class,
                                        offered_choices: choices,
                                        expires_at: Some(expires_at),
                                    },
                                },
                            },
                        ));
                    }
                }
                ClaudeInboundControlBody::McpElicitation {
                    server_name,
                    message,
                } => {
                    let choices = standard_claude_choices();
                    let expires_at = now + chrono::Duration::seconds(CLAUDE_APPROVAL_TTL_SECS);
                    if !state.try_register_control_request(
                        native_id.clone(),
                        PendingClaudeControlRequest {
                            tool_name: server_name.clone().unwrap_or_else(|| "mcp".to_string()),
                            original_input: Value::Null,
                            is_ask_user_question: false,
                            is_mcp_elicitation: true,
                            offered_choices: choices.clone(),
                            question_multi_select: BTreeMap::new(),
                            question_options: BTreeMap::new(),
                            expires_at,
                            revoked: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
                            claimed: false,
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
                                    native_request_id: native_id,
                                    child_id: None,
                                    thread_id: fence.harness_session_id.clone(),
                                    turn_id: Some(state.current_turn_id()),
                                    item_id: None,
                                    title: format!(
                                        "MCP Elicitation ({})",
                                        server_name.unwrap_or_else(|| "mcp".to_string())
                                    ),
                                    canonical_payload: message
                                        .unwrap_or_else(|| "MCP elicitation prompt".to_string()),
                                    cwd: None,
                                    risk_class: ApprovalRiskClass::Medium,
                                    offered_choices: choices,
                                    expires_at: Some(expires_at),
                                },
                            },
                        },
                    ));
                }
                ClaudeInboundControlBody::Other => {}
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
                plugins,
                ..
            } => {
                // Defense-in-depth Oracle check on EVERY `system:init` (`P0.3`).
                verify_system_init_oracle(
                    state.trust_profile,
                    state.expected_cwd.as_deref(),
                    state.expected_version.as_deref(),
                    &state.approved_mcp_servers,
                    &state.approved_plugins,
                    &cwd,
                    &claude_code_version,
                    &mcp_servers,
                    &plugins,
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
                state.model_slug = model;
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
                    let catalog = build_claude_command_catalog(
                        &slash_commands,
                        &terminal_slash_commands,
                        &skills,
                    );
                    if !catalog.is_empty() {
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
                } else if state.active_human_turn_uuid.is_none() {
                    // Repeated `system:init` with no human turn open -> autonomous background wake (`P1.8`).
                    state.active_autonomous_wake_id =
                        Some(format!("claude-wake-{}", now.timestamp_millis()));
                }
            }
            ClaudeSystemEvent::Status {
                status,
                user_message_uuids,
                ..
            } => {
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
            }
            ClaudeSystemEvent::TaskStarted {
                task_id,
                tool_use_id,
                description,
                subagent_type,
                spawn_depth,
                ..
            } => {
                let key = tool_use_id.clone().unwrap_or_else(|| task_id.clone());
                state.known_subagents.insert(key.clone(), task_id.clone());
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
                                nickname: description.unwrap_or_else(|| "Claude Subagent".into()),
                                role_label: subagent_type.unwrap_or_else(|| "local_agent".into()),
                                native_thread_id: None,
                                address_handle: ChildAddressHandle::ParentRelayOnly {
                                    tool_use_id: key.clone(),
                                },
                                interaction_tier: SubagentInteractionTier::SteerViaLead,
                                supported_actions: vec![
                                    SubagentAction::ApproveOrAnswer,
                                    SubagentAction::Cancel,
                                    SubagentAction::SteerViaLead,
                                ],
                                depth: spawn_depth.unwrap_or(1).min(u8::MAX as u32) as u8,
                            },
                        },
                    },
                ));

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
            ClaudeSystemEvent::TaskProgress {
                task_id,
                description,
                last_tool_name,
                ..
            } => {
                out.push((
                    false,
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
                            },
                        },
                    },
                ));
            }
            ClaudeSystemEvent::TaskNotification {
                task_id,
                tool_use_id,
                status,
                summary,
                ..
            } => {
                if let Some(tuid) = tool_use_id {
                    state.known_subagents.remove(&tuid);
                    if let Some(removed) = state.orphan_child_frames.remove(&tuid) {
                        let removed_bytes: usize =
                            removed.iter().map(estimate_claude_frame_bytes).sum();
                        state.retained_orphan_bytes =
                            state.retained_orphan_bytes.saturating_sub(removed_bytes);
                    }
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
                            event: SubagentEvent::Completed {
                                child_id: task_id,
                                summary: summary.or(Some(status)),
                            },
                        },
                    },
                ));
            }
            ClaudeSystemEvent::ApiRetry {
                error_status,
                error,
                ..
            } => {
                if error_status == Some(429) || error.as_deref() == Some("rate_limit") {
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
                                    bucket: "five_hour".to_string(),
                                    reset_at: None,
                                },
                            },
                        },
                    ));
                }
            }
            ClaudeSystemEvent::CompactBoundary { .. } | ClaudeSystemEvent::Other => {}
        },
        ClaudeInboundFrame::CommandLifecycle {
            command_uuid,
            state: lc_state,
            ..
        } => {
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
        } => {
            if let Some(ptui) = parent_tool_use_id.clone() {
                if !state.known_subagents.contains_key(&ptui) {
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
                        },
                    );
                    return Ok(out);
                }
            }
            if let Some(rl) = api_error_params
                .as_ref()
                .and_then(|p| p.get("rate_limit_info"))
            {
                for ev in
                    parse_claude_rate_limit_info(fence, rl, now, &mut state.bucket_rate_limited)
                {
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
            if let Some(blocks) = message.get("content").and_then(Value::as_array) {
                for block in blocks {
                    if block.get("type").and_then(Value::as_str) == Some("tool_use") {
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
                        let input = block
                            .get("input")
                            .map(redact_claude_value)
                            .unwrap_or(Value::Null);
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
                                },
                            },
                        ));
                    }
                }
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
            // P1.8: Correlate result accurately: if an autonomous wake is STILL active AND the
            // newly-dispatched human turn hasn't been observed executing on wire yet, settle the
            // autonomous wake first so a late same-session wake result never clobbers a newer turn!
            let (origin, turn_id) = if state.active_autonomous_wake_id.is_some()
                && (state.active_human_turn_uuid.is_none() || !state.human_turn_started_on_wire)
            {
                let wake_id = state
                    .active_autonomous_wake_id
                    .take()
                    .unwrap_or_else(|| format!("claude-wake-{}", now.timestamp_millis()));
                (EventOrigin::AutonomousWake, wake_id)
            } else if let Some(human_uuid) = state.active_human_turn_uuid.take() {
                state.human_turn_started_on_wire = false;
                state.in_flight_human_uuids.remove(&human_uuid);
                state.acknowledged_human_uuids.remove(&human_uuid);
                (EventOrigin::LiveTurn, human_uuid)
            } else {
                let wake_id = state
                    .active_autonomous_wake_id
                    .take()
                    .unwrap_or_else(|| format!("claude-wake-{}", now.timestamp_millis()));
                (EventOrigin::AutonomousWake, wake_id)
            };

            // Atomically revoke ALL pending control requests (flips lock-free revocation flags
            // so even replies queued under writer backpressure cannot transmit late, `P0.4`)!
            state.revoke_all_pending_requests();

            if let Some(usage) = &res.usage {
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
                out.push((
                    false,
                    FencedDriverEvent {
                        fence: fence.clone(),
                        thread_scope: ThreadScope::Lead,
                        origin,
                        emitted_at: now,
                        event: DriverEvent::UsageReported {
                            sample: UsageSample {
                                id: format!("claude-usage-g{}-{turn_id}", fence.conn_gen),
                                seat_id: fence.seat_id.clone(),
                                harness: HarnessKind::ClaudeCode,
                                model_slug: state.model_slug.clone(),
                                harness_turn_id: turn_id.clone(),
                                child_id: None,
                                child_key: String::new(),
                                source_frame_id: format!(
                                    "claude-res-g{}-{turn_id}",
                                    fence.conn_gen
                                ),
                                accounting_mode: UsageAccountingMode::Delta,
                                input_tokens,
                                output_tokens,
                                cache_read_tokens: cache_read,
                                cache_write_tokens: cache_write,
                                estimated_cost_usd: res.total_cost_usd,
                                is_cumulative: false,
                                observed_at: now,
                            },
                        },
                    },
                ));
            }

            let outcome = if res.is_error == Some(true)
                || res
                    .subtype
                    .as_deref()
                    .map(|s| s.starts_with("error"))
                    .unwrap_or(false)
            {
                TurnOutcome::Failed {
                    error_message: res
                        .result
                        .as_deref()
                        .map(redact_sensitive_text)
                        .unwrap_or_else(|| "Claude turn failed".to_string()),
                }
            } else if res.stop_reason.as_deref() == Some("interrupted")
                || res.subtype.as_deref() == Some("interrupted")
            {
                TurnOutcome::Interrupted
            } else {
                TurnOutcome::Completed
            };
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
        ClaudeInboundFrame::ControlResponse { .. }
        | ClaudeInboundFrame::User { .. }
        | ClaudeInboundFrame::Unknown => {}
    }

    Ok(out)
}

fn estimate_claude_frame_bytes(frame: &ClaudeInboundFrame) -> usize {
    match frame {
        ClaudeInboundFrame::StreamEvent { event, .. } => event.to_string().len() + 128,
        ClaudeInboundFrame::Assistant { message, .. } => message.to_string().len() + 128,
        _ => 256,
    }
}

fn buffer_orphan_frame(
    map: &mut HashMap<String, Vec<ClaudeInboundFrame>>,
    retained_bytes: &mut usize,
    ptui: &str,
    frame: ClaudeInboundFrame,
) {
    if !map.contains_key(ptui) && map.len() >= MAX_ORPHAN_KEYS {
        return;
    }
    let est = estimate_claude_frame_bytes(&frame);
    if retained_bytes.saturating_add(est) > crate::transport::MAX_RETAINED_INBOUND_BYTES {
        return;
    }
    let entry = map.entry(ptui.to_string()).or_default();
    if entry.len() < MAX_FRAMES_PER_ORPHAN {
        *retained_bytes = retained_bytes.saturating_add(est);
        entry.push(frame);
    }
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
            .map(|pct| (if pct > 1.0 { pct / 100.0 } else { pct }).clamp(0.0, 1.0));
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
) -> Vec<FencedDriverEvent> {
    let mut events = Vec::new();
    let status = info.get("status").and_then(Value::as_str).unwrap_or("");
    let account_id = format!("claude-seat-{}", fence.seat_id);

    if let Some(unified) = info.get("unifiedWindows").and_then(Value::as_object) {
        for (bucket, win) in unified {
            let util = win
                .get("utilization")
                .and_then(Value::as_f64)
                .map(|u| (if u > 1.0 { u / 100.0 } else { u }).clamp(0.0, 1.0));
            let resets_at = parse_timestamp(win.get("resetsAt").or_else(|| win.get("resets_at")));
            if let Some(u) = util {
                bucket_rate_limited.insert(bucket.clone(), u >= 1.0);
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
        .map(|u| (if u > 1.0 { u / 100.0 } else { u }).clamp(0.0, 1.0));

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

    let is_using_overage = info
        .get("isUsingOverage")
        .or_else(|| info.get("overageInUse"))
        .and_then(Value::as_bool)
        .unwrap_or(false);

    if status == "rejected" && !is_using_overage {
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
    } else if status == "allowed" || is_using_overage {
        bucket_rate_limited.insert(bucket, false);
        // P1.14: Emit account-wide `AuthState::Ok` ONLY when ALL tracked buckets have recovered!
        if !bucket_rate_limited.values().any(|&limited| limited) {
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
                question_id: q
                    .get("header")
                    .and_then(Value::as_str)
                    .map(String::from)
                    .unwrap_or_else(|| format!("q-{idx}")),
                prompt,
                options,
                multi_select: q
                    .get("multiSelect")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                allow_freeform: true,
                is_secret,
            }
        })
        .collect()
}

pub fn build_claude_command_catalog(
    slash_commands: &[String],
    terminal_slash_commands: &[String],
    skills: &[String],
) -> Vec<CommandEntry> {
    let term_set: HashSet<&str> = terminal_slash_commands.iter().map(String::as_str).collect();
    let mut entries = Vec::new();
    for cmd in slash_commands {
        let clean = cmd.trim_start_matches('/');
        if clean.is_empty() {
            continue;
        }
        let exec_class = if term_set.contains(clean)
            || matches!(
                clean,
                "login" | "config" | "doctor" | "terminal-setup" | "ide"
            ) {
            CommandExecClass::PtyOnly
        } else if matches!(clean, "model" | "stop") {
            CommandExecClass::MappedRpc
        } else {
            CommandExecClass::Passthrough
        };
        entries.push(CommandEntry {
            command_id: format!("claude:{clean}"),
            display_name: format!("/{clean}"),
            native_spelling: format!("/{clean}"),
            description: None,
            source: CommandSource::Claude,
            exec_class,
            availability: CommandAvailability::Available,
            arg_hint: None,
            arg_schema: CommandArgSchema::None,
            has_shell_pre_exec: false,
            unverified: false,
            scheduling_policy: match exec_class {
                CommandExecClass::PtyOnly => CommandSchedulingPolicy::ExclusivePtyLease,
                CommandExecClass::MappedRpc => CommandSchedulingPolicy::ImmediateControl,
                _ => CommandSchedulingPolicy::QueueOnTurnSlot,
            },
        });
    }
    for skill in skills {
        let clean = skill.trim_start_matches('/');
        if clean.is_empty() {
            continue;
        }
        entries.push(CommandEntry {
            command_id: format!("skill:{clean}"),
            display_name: format!("/{clean}"),
            native_spelling: format!("/{clean}"),
            description: Some("Claude skill".to_string()),
            source: CommandSource::Skill,
            exec_class: CommandExecClass::Passthrough,
            availability: CommandAvailability::Available,
            arg_hint: None,
            arg_schema: CommandArgSchema::None,
            has_shell_pre_exec: false,
            unverified: false,
            scheduling_policy: CommandSchedulingPolicy::QueueOnTurnSlot,
        });
    }
    entries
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
    }
    let body = if pending.is_mcp_elicitation {
        let action = match choice {
            ApprovalChoice::AllowOnce | ApprovalChoice::AllowAlways => "accept",
            ApprovalChoice::Cancel => "cancel",
            _ => "decline",
        };
        json!({ "action": action })
    } else {
        match choice {
            ApprovalChoice::AllowOnce | ApprovalChoice::AllowAlways => json!({
                "behavior": "allow",
                "updatedInput": pending.original_input.clone(),
            }),
            ApprovalChoice::Cancel => json!({
                "behavior": "deny",
                "message": "Cancelled by Guild Master",
                "interrupt": true,
            }),
            ApprovalChoice::RejectOnce | ApprovalChoice::RejectAlways => json!({
                "behavior": "deny",
                "message": "Denied by Guild Master",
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

/// Validates and builds the outbound `AskUserQuestion` reply preserving multi-select arrays
/// and validating offered option values (`P0.4`, `P2.3`).
pub fn build_validated_claude_user_input_reply(
    request_id: String,
    pending: &PendingClaudeControlRequest,
    answers: BTreeMap<String, Vec<String>>,
) -> DriverResult<ClaudeControlResponseOut> {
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
            answer_map.insert(
                k,
                Value::Array(vals.into_iter().map(Value::String).collect()),
            );
        } else {
            if vals.len() > 1 {
                return Err(DriverError::InvalidApprovalChoice(format!(
                    "single-select AskUserQuestion `{k}` received {} answers (refusing silent truncation)",
                    vals.len()
                )));
            }
            answer_map.insert(
                k,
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
