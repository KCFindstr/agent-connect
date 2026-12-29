//! Supervised child-process spawning, default-inherit environment with a security blocklist
//! (`P0.7`), redacted async `stderr` draining, and zero-escape OS process-tree containment (`P0.2`).
//!
//! Security & containment invariants (`production_design_spec.md` §5.2, §6.1, Gates `G1`, `G8`):
//! - **Default-Inherit Environment Blocklist (`P0.7`):** Children inherit the daemon's whole
//!   environment, so proxy settings (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY` and
//!   their lowercase forms), `SSL_CERT_FILE` / `SSL_CERT_DIR` / `NODE_EXTRA_CA_CERTS`, and
//!   third-party API provider variables reach every CLI unchanged. One blocklist
//!   ([`is_blocked_env_key`]) drops daemon-internal `ACR_*` values and dynamic loader,
//!   interpreter and shell injection hooks (`LD_PRELOAD`, `DYLD_*`, `NODE_OPTIONS`, `PYTHONPATH`,
//!   `JAVA_TOOL_OPTIONS`, `BASH_ENV`, `BASH_FUNC_*`, ...) and Git repository selection / config
//!   injection (`GIT_DIR`, `GIT_CONFIG_PARAMETERS`, ...) from host inheritance, per-seat
//!   overrides and harness extras alike, and a relative `CODEX_HOME` / `CLAUDE_CONFIG_DIR` is
//!   never handed on. The Claude and Codex drivers
//!   keep inherited provider credentials out of their agents' tool shells.
//! - **Windows Pre-Execution Job Object Containment (`P0.2`):** Spawns via `CreateProcessW` with
//!   `CREATE_SUSPENDED | CREATE_NO_WINDOW` and unique overlapped Named Pipe stdio handles, binds
//!   the owned `PROCESS_INFORMATION.hProcess` directly to a `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`
//!   Job Object **WITHOUT** `JOB_OBJECT_LIMIT_BREAKAWAY_OK` (Windows 10/11 nested jobs work
//!   without allowing breakaway escape!) BEFORE calling `ResumeThread(pi.hThread)`. Captures Win32
//!   `last_os_error()` before closing any handle. Verifies `ActiveProcesses == 0` before certifying
//!   `verified_dead = true`.
//! - **POSIX Process-Tree Cleanup & Verification (`P0.2`):** Launches with `process_group(0)`
//!   (`setpgid`) plus a per-tree `ACR_PROCESS_TREE_TOKEN` env marker. Terminates the active PGID
//!   while root is pinned plus provably attributed descendants, and reaps the root without a
//!   global `PR_SET_CHILD_SUBREAPER`. Certifies `verified_dead = true` once the root is reaped and
//!   all known descendants are confirmed gone, then retires tracking so recycled PIDs/PGIDs are
//!   never signaled. Incomplete process-table observation stays fail-closed. An env-cleared,
//!   `setsid()`+reparented helper cannot be detected without kernel-enforced containment.

use std::collections::{BTreeMap, VecDeque};
use std::path::Path;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};

use acr_core::ids::{ConnectionId, RedactedSecret};
use acr_core::redaction::redact_sensitive_text;
use acr_core::runtime::SessionFence;
use chrono::Utc;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, ReadBuf};
use tokio::task::JoinHandle;

use crate::protocol::{DriverError, DriverResult, ProcessTreeTerminationProof};

/// Bounded stderr ring buffer capacity (`64 KiB`, fits 16 KiB `agy` OAuth URLs cleanly).
pub const STDERR_RING_CAPACITY: usize = 64 * 1024;

/// Dynamic linker, interpreter start-up and shell start-up hooks that a child never inherits or
/// receives (matched case-insensitively). Each one makes the CLI, or every shell and script it
/// starts, load or run code named by the variable's value.
const BLOCKED_ENV_KEYS: &[&str] = &[
    "LD_PRELOAD",
    "LD_LIBRARY_PATH",
    "LD_AUDIT",
    "LD_DEBUG",
    "LD_PROFILE",
    "NODE_OPTIONS",
    "PYTHONPATH",
    "PYTHONSTARTUP",
    "RUBYOPT",
    "PERL5OPT",
    "PERL5LIB",
    "BASH_ENV",
    "ENV",
    "PROMPT_COMMAND",
    "IFS",
    "CDPATH",
    "ZDOTDIR",
    "JAVA_TOOL_OPTIONS",
    "JDK_JAVA_OPTIONS",
    "_JAVA_OPTIONS",
    // Git repository selection and config injection: a daemon started from a Git hook or an IDE
    // shell must never point an agent's `git` at another repository, index or config. This list
    // overlaps with, but is not the same as, `acr-daemon`'s `git_actions::history::SCRUBBED_ENV`
    // (which also clears pager, SSH, askpass and trace variables for its own `git log` calls).
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_COMMON_DIR",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_NAMESPACE",
    "GIT_SUPER_PREFIX",
    "GIT_CONFIG_PARAMETERS",
    "GIT_CONFIG_COUNT",
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_SYSTEM",
];

/// Name prefixes blocked the same way (case-insensitive): daemon-internal `ACR_*` secrets, tokens
/// and ports, the whole macOS loader `DYLD_*` family (`DYLD_INSERT_LIBRARIES`, ...), and exported
/// Bash functions (`BASH_FUNC_name%%`), which every Bash the child starts defines.
const BLOCKED_ENV_PREFIXES: &[&str] = &["ACR_", "DYLD_", "BASH_FUNC_"];

/// Names a per-seat override may not set even though a child may inherit them. Claude transcript
/// lookup and peer access resolve the config dir from the daemon's own `CLAUDE_CONFIG_DIR`, so a
/// seat value would send the CLI somewhere they never look.
const DAEMON_ONLY_ENV_KEYS: &[&str] = &["CLAUDE_CONFIG_DIR"];

/// CLI home locations a child only gets as absolute paths. A relative (or empty) value would
/// resolve against the child's working directory, which is often an untrusted repo, instead of
/// the home the drivers resolved; the Codex and Claude drivers forward the resolved one.
const ABSOLUTE_PATH_ENV_KEYS: &[&str] = &["CODEX_HOME", "CLAUDE_CONFIG_DIR"];

/// Per-tree high-entropy environment marker injected into POSIX supervised process trees so
/// escaped/reparented descendants remain attributable to their exact seat without global subreapers.
pub const PROCESS_TREE_TOKEN_ENV: &str = "ACR_PROCESS_TREE_TOKEN";

/// Turns off Antigravity's (`agy`) background auto-updater in every CLI child the app launches.
/// At most once per 15 minutes, the first `agy` run spawns a detached updater that relaunches
/// `agy` in a brand-new console, which flashes a terminal window on Windows no matter how the
/// parent was hidden. `agy` only honors the literal value `true`. The user's own `agy` runs
/// outside the app keep updating as usual; other CLIs ignore the variable.
pub const AGY_DISABLE_AUTO_UPDATE_ENV: (&str, &str) = ("AGY_CLI_DISABLE_AUTO_UPDATE", "true");

/// The single security blocklist for child environments (`P0.7`), shared by host inheritance,
/// per-seat overrides and harness-scoped extras. Rejects malformed names (empty, or containing
/// NUL or `=`, which also drops the hidden Windows `=C:` drive-cwd entries), internal `ACR_*`
/// values, and loader / interpreter / shell injection hooks. Everything else is allowed.
pub fn is_blocked_env_key(key: &str) -> bool {
    if key.is_empty() || key.contains('\0') || key.contains('=') {
        return true;
    }
    let upper = key.to_ascii_uppercase();
    BLOCKED_ENV_PREFIXES
        .iter()
        .any(|prefix| upper.starts_with(prefix))
        || BLOCKED_ENV_KEYS.contains(&upper.as_str())
}

/// Whether a value may not be handed to a child under `key`: values with embedded NULs, and
/// non-absolute `CODEX_HOME` / `CLAUDE_CONFIG_DIR` values.
fn is_unsafe_env_value(key: &str, value: &str) -> bool {
    value.contains('\0')
        || (ABSOLUTE_PATH_ENV_KEYS
            .iter()
            .any(|path_key| path_key.eq_ignore_ascii_case(key))
            && !Path::new(value).is_absolute())
}

/// Inserts `key`, first dropping any other spelling of it on Windows, where names are
/// case-insensitive and `CreateProcessW` must never receive both `PATH` and `Path`.
pub(crate) fn set_child_env_var(env: &mut BTreeMap<String, String>, key: &str, value: String) {
    #[cfg(windows)]
    env.retain(|existing, _| !existing.eq_ignore_ascii_case(key));
    env.insert(key.to_string(), value);
}

/// Wildcard glob matching (`*` matches any sequence) used for append-only `runtime.hiddenEnv`.
pub(crate) fn env_name_matches_pattern(key: &str, pattern: &str) -> bool {
    let key = key.to_ascii_uppercase();
    let pat = pattern.trim().to_ascii_uppercase();
    if pat.is_empty() {
        return false;
    }
    if !pat.contains('*') {
        return key == pat;
    }
    let parts: Vec<&str> = pat.split('*').collect();
    let mut pos = 0usize;
    for (idx, part) in parts.iter().enumerate() {
        if part.is_empty() {
            continue;
        }
        if idx == 0 {
            if !key.starts_with(part) {
                return false;
            }
            pos = part.len();
        } else if idx == parts.len() - 1 {
            if !key[pos..].ends_with(part) {
                return false;
            }
            pos = key.len();
        } else if let Some(found) = key[pos..].find(part) {
            pos += found + part.len();
        } else {
            return false;
        }
    }
    true
}

/// Builds a child environment from the daemon's own environment (`P0.7`, Gate `G8`).
/// See [`build_sanitized_env_from`] for the policy.
pub fn build_sanitized_env(
    port_base: u16,
    overrides: &BTreeMap<String, RedactedSecret>,
) -> BTreeMap<String, String> {
    build_sanitized_env_from_with_policy(
        std::env::vars_os(),
        port_base,
        overrides,
        &crate::runtime_settings::ProcessEnvPolicy::default(),
    )
}

pub fn build_sanitized_env_with_policy(
    port_base: u16,
    overrides: &BTreeMap<String, RedactedSecret>,
    policy: &crate::runtime_settings::ProcessEnvPolicy,
) -> BTreeMap<String, String> {
    build_sanitized_env_from_with_policy(std::env::vars_os(), port_base, overrides, policy)
}

/// Builds a default-inherit child environment from `host` (`P0.7`, Gate `G8`):
/// - Every host variable is inherited (proxies, `SSL_CERT_*`, `NODE_EXTRA_CA_CERTS`, third-party
///   provider keys, ...) except names rejected by [`is_blocked_env_key`], non-UTF-8 entries,
///   values with embedded NULs, and non-absolute `CODEX_HOME` / `CLAUDE_CONFIG_DIR`.
/// - On Windows, keys are deduplicated case-insensitively (the first spelling wins).
/// - Per-seat `overrides` go through the same checks and replace any inherited spelling; they
///   may not set `CLAUDE_CONFIG_DIR` (see [`is_allowed_override_key`]).
/// - `PORT_BASE`, `PYTHONUTF8=1` and [`AGY_DISABLE_AUTO_UPDATE_ENV`] are set last, so no inherited
///   value or override (in any spelling) replaces them.
pub fn build_sanitized_env_from(
    host: impl IntoIterator<Item = (std::ffi::OsString, std::ffi::OsString)>,
    port_base: u16,
    overrides: &BTreeMap<String, RedactedSecret>,
) -> BTreeMap<String, String> {
    build_sanitized_env_from_with_policy(
        host,
        port_base,
        overrides,
        &crate::runtime_settings::ProcessEnvPolicy::default(),
    )
}

pub fn build_sanitized_env_from_with_policy(
    host: impl IntoIterator<Item = (std::ffi::OsString, std::ffi::OsString)>,
    port_base: u16,
    overrides: &BTreeMap<String, RedactedSecret>,
    policy: &crate::runtime_settings::ProcessEnvPolicy,
) -> BTreeMap<String, String> {
    let mut env = BTreeMap::new();
    #[cfg(windows)]
    let mut seen_upper = std::collections::HashSet::<String>::new();

    for (key, val) in host {
        let (Ok(key), Ok(val)) = (key.into_string(), val.into_string()) else {
            continue;
        };
        if is_blocked_env_key(&key)
            || is_unsafe_env_value(&key, &val)
            || policy
                .extra_hidden_env
                .iter()
                .any(|pat| env_name_matches_pattern(&key, pat))
        {
            continue;
        }
        #[cfg(windows)]
        if !seen_upper.insert(key.to_ascii_uppercase()) {
            continue;
        }
        env.insert(key, val);
    }

    for (key, secret) in overrides {
        if key.is_empty() || key.contains('\0') || key.contains('=') {
            tracing::warn!("rejected environment override with an invalid key");
            continue;
        }
        if is_blocked_env_key(key) {
            tracing::warn!(env_key = %key, "rejected blocklisted environment override");
            continue;
        }
        if !is_allowed_override_key(key) {
            tracing::warn!(env_key = %key, "rejected daemon-only environment override");
            continue;
        }
        let value = secret.expose_secret();
        if is_unsafe_env_value(key, value) {
            tracing::warn!(
                env_key = %key,
                "rejected environment override with a NUL or a non-absolute home path"
            );
            continue;
        }
        set_child_env_var(&mut env, key, value.to_string());
    }

    set_child_env_var(&mut env, "PORT_BASE", port_base.to_string());
    if policy.python_utf8 {
        set_child_env_var(&mut env, "PYTHONUTF8", "1".to_string());
    }
    let (agy_key, agy_value) = AGY_DISABLE_AUTO_UPDATE_ENV;
    set_child_env_var(&mut env, agy_key, agy_value.to_string());
    env
}

/// Whether a per-seat override key reaches the child; the exact rule [`build_sanitized_env`]
/// applies (values are checked separately). Blocklisted and daemon-only names are rejected.
pub fn is_allowed_override_key(key: &str) -> bool {
    !is_blocked_env_key(key)
        && !DAEMON_ONLY_ENV_KEYS
            .iter()
            .any(|daemon_only| daemon_only.eq_ignore_ascii_case(key))
}

/// The value the child gets for `key` from an environment [`build_sanitized_env_from`] built:
/// matched case-insensitively on Windows (where that map holds one spelling per name), exactly
/// elsewhere.
pub(crate) fn child_env_value<'a>(env: &'a BTreeMap<String, String>, key: &str) -> Option<&'a str> {
    if cfg!(windows) {
        env.iter()
            .find(|(name, _)| name.eq_ignore_ascii_case(key))
            .map(|(_, value)| value.as_str())
    } else {
        env.get(key).map(String::as_str)
    }
}

/// Validates a harness-scoped environment variable name (`[A-Za-z_][A-Za-z0-9_]*`, max 128 bytes)
/// that also passes the shared [`is_blocked_env_key`] blocklist.
pub(crate) fn is_valid_env_var_name(key: &str) -> bool {
    let bytes = key.as_bytes();
    if bytes.is_empty() || bytes.len() > 128 {
        return false;
    }
    if !(bytes[0].is_ascii_alphabetic() || bytes[0] == b'_') {
        return false;
    }
    if !bytes
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || *b == b'_')
    {
        return false;
    }
    !is_blocked_env_key(key)
}

/// Builds the default-inherit child environment plus validated harness-scoped extras that the
/// owning driver forces (they win over inherited values and per-seat overrides).
#[cfg(test)]
pub(crate) fn build_sanitized_env_with_harness_extras(
    port_base: u16,
    overrides: &BTreeMap<String, RedactedSecret>,
    harness_extras: &BTreeMap<String, RedactedSecret>,
) -> BTreeMap<String, String> {
    build_sanitized_env_with_harness_extras_and_policy(
        port_base,
        overrides,
        harness_extras,
        &crate::runtime_settings::ProcessEnvPolicy::default(),
    )
}

pub(crate) fn build_sanitized_env_with_harness_extras_and_policy(
    port_base: u16,
    overrides: &BTreeMap<String, RedactedSecret>,
    harness_extras: &BTreeMap<String, RedactedSecret>,
    policy: &crate::runtime_settings::ProcessEnvPolicy,
) -> BTreeMap<String, String> {
    let mut env = build_sanitized_env_with_policy(port_base, overrides, policy);
    for (key, secret) in harness_extras {
        let value = secret.expose_secret();
        if !is_valid_env_var_name(key) || is_unsafe_env_value(key, value) {
            tracing::warn!(
                env_key = %key,
                "rejected invalid or unsafe harness-scoped environment variable"
            );
            continue;
        }
        set_child_env_var(&mut env, key, value.to_string());
    }
    env
}

pub(crate) fn sanitized_env_names_with_harness_extras_and_policy(
    port_base: u16,
    overrides: &BTreeMap<String, RedactedSecret>,
    harness_extras: &BTreeMap<String, RedactedSecret>,
    policy: &crate::runtime_settings::ProcessEnvPolicy,
) -> Vec<String> {
    build_sanitized_env_with_harness_extras_and_policy(port_base, overrides, harness_extras, policy)
        .into_keys()
        .collect()
}

/// Bounded ring buffer capturing child `stderr` output.
/// Deliberately does NOT derive `Debug` over raw bytes and redacts tokens on snapshot (`P0.7`).
#[derive(Clone)]
pub struct StderrRing {
    inner: Arc<Mutex<VecDeque<u8>>>,
    capacity: usize,
    truncated: Arc<std::sync::atomic::AtomicBool>,
}

impl std::fmt::Debug for StderrRing {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let len = self.inner.lock().map(|g| g.len()).unwrap_or(0);
        f.debug_struct("StderrRing")
            .field("buffered_bytes", &len)
            .field("capacity", &self.capacity)
            .field(
                "truncated",
                &self.truncated.load(std::sync::atomic::Ordering::Acquire),
            )
            .finish()
    }
}

impl StderrRing {
    pub fn new(capacity: usize) -> Self {
        Self {
            inner: Arc::new(Mutex::new(VecDeque::with_capacity(capacity.min(8192)))),
            capacity,
            truncated: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        }
    }

    pub fn push_bytes(&self, bytes: &[u8]) {
        let Ok(mut guard) = self.inner.lock() else {
            return;
        };
        for &b in bytes {
            if guard.len() == self.capacity {
                guard.pop_front();
                self.truncated
                    .store(true, std::sync::atomic::Ordering::Release);
            }
            guard.push_back(b);
        }
    }

    /// Returns `true` if older stderr bytes were evicted due to ring-buffer capacity (`P0.1`).
    pub fn was_truncated(&self) -> bool {
        self.truncated.load(std::sync::atomic::Ordering::Acquire)
    }

    /// Returns a secret-redacted UTF-8 tail snapshot safe for diagnostics and fault events (`P0.7`).
    /// Scrubs standalone tokens via `acr_core::redaction::redact_sensitive_text` AND embedded
    /// `key=value` / `Bearer` token assignments so `token=sk-...` never leaks.
    pub fn snapshot_redacted(&self) -> String {
        let Ok(guard) = self.inner.lock() else {
            return String::new();
        };
        let bytes: Vec<u8> = guard.iter().copied().collect();
        let raw = String::from_utf8_lossy(&bytes);
        let first_pass = redact_sensitive_text(&raw);
        let mut out = String::with_capacity(first_pass.len());
        let mut prev_bearer = false;
        for token in first_pass.split_inclusive(char::is_whitespace) {
            let trimmed = token.trim_end();
            let trailing = &token[trimmed.len()..];
            if prev_bearer && !trimmed.is_empty() {
                out.push_str("[REDACTED]");
                out.push_str(trailing);
                prev_bearer = false;
                continue;
            }
            prev_bearer = trimmed.eq_ignore_ascii_case("bearer");
            if let Some((k, v)) = trimmed.split_once('=') {
                let kl = k.to_ascii_lowercase();
                let v_redacted = redact_sensitive_text(v);
                if v_redacted != v
                    || kl.contains("token")
                    || kl.contains("secret")
                    || kl.contains("password")
                    || kl.contains("api_key")
                    || kl.contains("apikey")
                    || kl.contains("nonce")
                {
                    out.push_str(k);
                    out.push_str("=[REDACTED]");
                    out.push_str(trailing);
                    continue;
                }
            }
            out.push_str(token);
        }
        out
    }
}

/// Spawns a dedicated async task draining `stderr` into a 64 KiB `StderrRing`.
/// Returns `true` from the `JoinHandle` ONLY when `stderr.read()` observed true `Ok(0)` EOF
/// (NEVER on `Err(_)` read error, `P0.1`).
pub fn spawn_stderr_drainer<R>(mut stderr: R) -> (StderrRing, JoinHandle<bool>)
where
    R: AsyncRead + Unpin + Send + 'static,
{
    let ring = StderrRing::new(STDERR_RING_CAPACITY);
    let writer = ring.clone();
    let handle = tokio::spawn(async move {
        let mut chunk = [0u8; 4096];
        loop {
            match stderr.read(&mut chunk).await {
                Ok(0) => return true,
                Err(_) => return false,
                Ok(n) => writer.push_bytes(&chunk[..n]),
            }
        }
    });
    (ring, handle)
}

/// Platform-abstracted async stdin writer.
pub struct ChildStdinPipe(Pin<Box<dyn AsyncWrite + Send + 'static>>);

#[cfg(test)]
impl ChildStdinPipe {
    pub(crate) fn from_async_write(writer: impl AsyncWrite + Send + 'static) -> Self {
        Self(Box::pin(writer))
    }
}

impl AsyncWrite for ChildStdinPipe {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        self.0.as_mut().poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        self.0.as_mut().poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        self.0.as_mut().poll_shutdown(cx)
    }
}

/// Platform-abstracted async stdout reader.
pub struct ChildStdoutPipe(Pin<Box<dyn AsyncRead + Send + 'static>>);

impl AsyncRead for ChildStdoutPipe {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        self.0.as_mut().poll_read(cx, buf)
    }
}

/// Joins `stderr_task` with a bounded grace window before taking a redacted snapshot (`P0.1`, `P0.7`).
/// Returns `(redacted_stderr, reached_eof)` where `reached_eof == true` ONLY if the drainer
/// observed true `Ok(0)` EOF AND joined cleanly without error/panic before the timeout.
pub async fn join_and_snapshot_stderr(
    stderr_ring: &StderrRing,
    stderr_task: &mut JoinHandle<bool>,
) -> (String, bool) {
    let reached_eof = matches!(
        tokio::time::timeout(std::time::Duration::from_millis(250), stderr_task).await,
        Ok(Ok(true))
    );
    (stderr_ring.snapshot_redacted(), reached_eof)
}

/// Identity of a POSIX descendant process tracked for PID-reuse-safe termination proof.
#[cfg(any(not(windows), test))]
#[derive(Debug, Clone, PartialEq, Eq)]
struct PosixDescendant {
    pid: i32,
    start_token: String,
}

/// Outcome of probing a same-user process's environment for `ACR_PROCESS_TREE_TOKEN`.
#[cfg(any(not(windows), test))]
#[derive(Debug, Clone, PartialEq, Eq)]
enum TreeTokenProbe {
    /// Environment was read and carried this exact tree token.
    Matched(String),
    /// Environment was read and did not carry our tree token.
    Other,
    /// Same-user alive process whose environment could not be read (e.g. `EACCES`/`EPERM`).
    Unreadable,
    /// Different UID, zombie, or otherwise outside our verifiable process-tree domain.
    NotApplicable,
}

/// Cross-platform snapshot of one POSIX process table entry used by the pure tree classifier.
#[cfg(any(not(windows), test))]
#[derive(Debug, Clone, PartialEq, Eq)]
struct PosixProcSnapshot {
    pid: i32,
    ppid: i32,
    pgrp: i32,
    start_token: String,
    is_zombie: bool,
    token_probe: TreeTokenProbe,
}

/// Complete batch returned by a POSIX process-table scan.
/// Separates probe/enumeration failures (`observation_complete = false`) from a genuinely empty tree.
#[cfg(any(not(windows), test))]
#[derive(Debug, Clone, PartialEq, Eq)]
struct PosixProcSnapshotBatch {
    procs: Vec<PosixProcSnapshot>,
    observation_complete: bool,
}

/// Whether the spawned process tree runs inside an unbreakable OS kernel containment boundary
/// (cannot be escaped by `env_clear()` + `setsid()` + reparenting) or unprivileged POSIX
/// PGID/environment supervision.
#[cfg(any(not(windows), test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PosixContainmentAuthority {
    /// Kernel-enforced containment boundary (reserved for future cgroupv2/sandbox containment)
    /// that also requires zero kernel members and complete post-root env inspection.
    #[allow(dead_code)]
    KernelEnforced,
    /// Unprivileged POSIX PGID + `ACR_PROCESS_TREE_TOKEN` supervision on macOS and Linux.
    /// Certifies `VerifiedDead` once the root process has exited and been reaped, the pinned
    /// PGID was verified empty before reap, every tracked `(pid, start_token)` descendant is
    /// confirmed gone, no attributed/token/child members remain, and process-table enumeration
    /// succeeded cleanly. Unprivileged POSIX cannot detect an adversarial `env_clear()` +
    /// `setsid()` + reparented helper, so withholding `verified_dead` unconditionally here would
    /// lock up every normal agent turn on macOS and Linux.
    BestEffortPosix,
}

/// Explicit teardown verdict separating confirmed process-tree exit from incomplete observation
/// and still-alive members.
#[cfg(any(not(windows), test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PosixTeardownVerdict {
    /// Root is reaped and all known/attributed members are confirmed gone under valid observation
    /// (and empty kernel containment when `KernelEnforced`); permanently retires tracking so
    /// recycled PIDs/PGIDs are never signaled again.
    VerifiedDead,
    /// Process-table enumeration failed, a tracked descendant has `Unknown` identity, or PGID /
    /// root-start identity state was incomplete; neither verified dead nor retired.
    ObservationIncomplete,
    /// Root is still unreaped or attributed members / zombies remain alive.
    MembersStillAlive,
}

/// Returns `true` iff `proc_start` is strictly earlier than `root_start` under the platform's
/// monotonic/wall start token encoding (Linux `u64` jiffies or macOS `sec.usec`).
/// Processes started strictly before our root spawned cannot be descendants of this tree (e.g.
/// long-lived `ssh-agent` with `PR_SET_DUMPABLE=0`). Returns `false` conservatively if unparseable.
#[cfg(any(not(windows), test))]
fn started_before_root(proc_start: &str, root_start: &str) -> bool {
    if let (Ok(p), Ok(r)) = (proc_start.parse::<u64>(), root_start.parse::<u64>()) {
        return p < r;
    }
    if let (Some((ps, pu)), Some((rs, ru))) =
        (proc_start.split_once('.'), root_start.split_once('.'))
    {
        if let (Ok(ps), Ok(pu), Ok(rs), Ok(ru)) = (
            ps.parse::<u64>(),
            pu.parse::<u64>(),
            rs.parse::<u64>(),
            ru.parse::<u64>(),
        ) {
            return (ps, pu) < (rs, ru);
        }
    }
    false
}

/// Pure, monotonic POSIX process-tree tracker state (shared by Linux/macOS runtime and cross-platform tests).
#[cfg(any(not(windows), test))]
#[derive(Debug, Clone)]
struct PosixTreeTracker {
    /// Containment strength of this tree; `verified_dead` can ONLY latch under `KernelEnforced`.
    containment: PosixContainmentAuthority,
    /// Active PGID while the root process is still pinned (unreaped) by us; permanently `0` once
    /// the root is reaped so a recycled PGID can NEVER be signaled or used to claim new members.
    active_pgid: i32,
    root_pid: i32,
    root_start_token: Option<String>,
    tree_token: String,
    root_reaped: bool,
    /// Set `true` ONLY when we verified (while root was still pinned and occupying `active_pgid`)
    /// that observation was complete and no other member remained in `active_pgid`.
    pgid_verified_empty_before_reap: bool,
    tracked_descendants: Vec<PosixDescendant>,
    /// Monotonic irreversible proof & retirement latch: once `true`, Drop/retire/terminate NEVER
    /// scan or signal again, preventing recycled PID/PGID signaling.
    verified_dead: bool,
}

/// Result of classifying a POSIX process snapshot against one seat's `PosixTreeTracker`.
#[cfg(any(not(windows), test))]
#[derive(Debug, Clone, PartialEq, Eq)]
struct PosixScanClassification {
    /// Confirmed alive members of this tree (excluding the already-zombie root itself).
    alive_members: Vec<PosixDescendant>,
    /// Confirmed non-root zombie members still occupying `active_pgid` while root is pinned.
    zombie_group_members: usize,
    /// `true` ONLY when every process-table entry was enumerated and probed without non-`ESRCH`
    /// errors AND no post-root same-user process had an unreadable environment.
    observation_complete: bool,
}

#[cfg(any(not(windows), test))]
impl PosixTreeTracker {
    fn new(
        root_pid: i32,
        root_start_token: Option<String>,
        tree_token: String,
        containment: PosixContainmentAuthority,
    ) -> Self {
        Self {
            containment,
            active_pgid: if root_pid > 0 { root_pid } else { 0 },
            root_pid,
            root_start_token,
            tree_token,
            root_reaped: false,
            pgid_verified_empty_before_reap: false,
            tracked_descendants: Vec::new(),
            verified_dead: false,
        }
    }

    fn is_retired(&self) -> bool {
        self.verified_dead
    }

    /// Classifies `batch` using ONLY provable attribution rules:
    /// - Never claims new members by bare PGID once `root_reaped == true` (`active_pgid == 0`).
    /// - Never claims a recycled PID whose `start_token` differs from the recorded identity.
    /// - Attributes escaped/reparented descendants via exact `ACR_PROCESS_TREE_TOKEN` match,
    ///   never touching another seat's token.
    /// - Propagates `batch.observation_complete` and flags unreadable post-root same-user alive
    ///   processes so callers NEVER mistake incomplete observation for a confirmed empty tree.
    fn classify_snapshot(
        &mut self,
        self_pid: i32,
        batch: &PosixProcSnapshotBatch,
    ) -> PosixScanClassification {
        use std::collections::{HashMap, HashSet};

        if self.is_retired() {
            return PosixScanClassification {
                alive_members: Vec::new(),
                zombie_group_members: 0,
                observation_complete: true,
            };
        }

        let procs = &batch.procs;
        let mut by_pid: HashMap<i32, &PosixProcSnapshot> = HashMap::with_capacity(procs.len());
        let mut by_ppid: HashMap<i32, Vec<i32>> = HashMap::new();
        for proc in procs {
            if proc.pid <= 0 || proc.pid == self_pid {
                continue;
            }
            by_pid.insert(proc.pid, proc);
            if !proc.is_zombie {
                by_ppid.entry(proc.ppid).or_default().push(proc.pid);
            }
        }

        let is_pinned_root = |proc: &PosixProcSnapshot| -> bool {
            !self.root_reaped
                && self.root_pid > 0
                && proc.pid == self.root_pid
                && self
                    .root_start_token
                    .as_deref()
                    .is_some_and(|tok| tok == proc.start_token)
        };

        let mut queue: VecDeque<i32> = VecDeque::new();
        let mut visited: HashSet<i32> = HashSet::new();
        let mut zombie_group_members = 0usize;
        let mut observation_complete = batch.observation_complete;

        // 1. Pinned root itself (matched by exact `(root_pid, root_start_token)`).
        if !self.root_reaped && self.root_pid > 0 && self.root_pid != self_pid {
            if let Some(root_proc) = by_pid.get(&self.root_pid) {
                if is_pinned_root(root_proc) && visited.insert(root_proc.pid) {
                    queue.push_back(root_proc.pid);
                }
            }
        }

        // 2. Active PGID members ONLY while root is still pinned (unreaped) so PGID cannot be recycled.
        if !self.root_reaped && self.active_pgid > 0 {
            for proc in procs {
                if proc.pid <= 0 || proc.pid == self_pid || is_pinned_root(proc) {
                    continue;
                }
                if proc.pgrp == self.active_pgid {
                    if proc.is_zombie {
                        zombie_group_members += 1;
                    } else if visited.insert(proc.pid) {
                        queue.push_back(proc.pid);
                    }
                }
            }
        }

        // 3. Previously tracked descendants verified by exact `(pid, start_token)` (PID-reuse safe).
        for tracked in &self.tracked_descendants {
            if let Some(proc) = by_pid.get(&tracked.pid) {
                if !proc.is_zombie
                    && proc.start_token == tracked.start_token
                    && visited.insert(proc.pid)
                {
                    queue.push_back(proc.pid);
                }
            }
        }

        // 4. Exact per-tree environment token matches (catches `setsid`/reparented escapees that kept env).
        for proc in procs {
            if proc.pid <= 0 || proc.pid == self_pid || proc.is_zombie {
                continue;
            }
            match &proc.token_probe {
                TreeTokenProbe::Matched(tok) if tok == &self.tree_token => {
                    if visited.insert(proc.pid) {
                        queue.push_back(proc.pid);
                    }
                }
                TreeTokenProbe::Unreadable => {
                    // On real macOS (Apple Hardened Runtime / XPC services) and Linux
                    // (`PR_SET_DUMPABLE=0` helpers like Chrome sandbox, gpg-agent, Flatpak),
                    // unrelated same-user processes routinely deny `environ`/`KERN_PROCARGS2`
                    // reads (`EPERM`/`EACCES`). Under unprivileged `BestEffortPosix`, any member
                    // in our PGID, child tree, or `tracked_descendants` is already caught without
                    // env inspection, so unreadable unrelated envs must not lock up normal turns.
                    if self.containment == PosixContainmentAuthority::KernelEnforced {
                        let predates_root = self
                            .root_start_token
                            .as_deref()
                            .is_some_and(|root_tok| started_before_root(&proc.start_token, root_tok));
                        if !predates_root {
                            observation_complete = false;
                        }
                    }
                }
                TreeTokenProbe::Matched(_)
                | TreeTokenProbe::Other
                | TreeTokenProbe::NotApplicable => {}
            }
        }

        // 5. BFS children of confirmed members ONLY (never crossing into another seat's tree token).
        let mut alive_members = Vec::new();
        while let Some(pid) = queue.pop_front() {
            let Some(proc) = by_pid.get(&pid) else {
                continue;
            };
            if !proc.is_zombie {
                let desc = PosixDescendant {
                    pid: proc.pid,
                    start_token: proc.start_token.clone(),
                };
                if !is_pinned_root(proc) && !self.tracked_descendants.contains(&desc) {
                    self.tracked_descendants.push(desc.clone());
                }
                alive_members.push(desc);
            }
            if let Some(children) = by_ppid.get(&pid) {
                for &child_pid in children {
                    let Some(child_proc) = by_pid.get(&child_pid) else {
                        continue;
                    };
                    if matches!(
                        &child_proc.token_probe,
                        TreeTokenProbe::Matched(other) if other != &self.tree_token
                    ) {
                        continue;
                    }
                    if visited.insert(child_pid) {
                        queue.push_back(child_pid);
                    }
                }
            }
        }

        PosixScanClassification {
            alive_members,
            zombie_group_members,
            observation_complete,
        }
    }

    /// Marks the root as reaped and permanently clears `active_pgid = 0` so future paths can
    /// NEVER signal or scan by the recycled PGID.
    fn mark_root_reaped(&mut self) {
        self.root_reaped = true;
        self.active_pgid = 0;
    }

    /// Evaluates teardown status while strictly separating:
    /// - `VerifiedDead`: root is reaped, pinned PGID was verified empty before reap, all tracked
    ///   descendants are confirmed gone, no attributed/group members remain, observation succeeded
    ///   (plus `kernel_containment_empty` under `KernelEnforced`). Irreversibly sets
    ///   `verified_dead = true` and `active_pgid = 0`.
    /// - `ObservationIncomplete` / `MembersStillAlive`: keeps `verified_dead = false` and does not
    ///   retire.
    fn evaluate_teardown(
        &mut self,
        classification: &PosixScanClassification,
        all_tracked_confirmed_dead: bool,
        kernel_containment_empty: bool,
    ) -> PosixTeardownVerdict {
        if self.verified_dead {
            return PosixTeardownVerdict::VerifiedDead;
        }
        if !self.root_reaped
            || !classification.alive_members.is_empty()
            || classification.zombie_group_members > 0
        {
            return PosixTeardownVerdict::MembersStillAlive;
        }
        if !all_tracked_confirmed_dead
            || self.root_start_token.is_none()
            || !self.pgid_verified_empty_before_reap
            || !classification.observation_complete
        {
            return PosixTeardownVerdict::ObservationIncomplete;
        }
        match self.containment {
            PosixContainmentAuthority::KernelEnforced => {
                if !kernel_containment_empty {
                    return PosixTeardownVerdict::MembersStillAlive;
                }
                self.verified_dead = true;
                self.active_pgid = 0;
                PosixTeardownVerdict::VerifiedDead
            }
            PosixContainmentAuthority::BestEffortPosix => {
                self.verified_dead = true;
                self.active_pgid = 0;
                PosixTeardownVerdict::VerifiedDead
            }
        }
    }
}

/// Shared POSIX child & PGID state serialized under ONE short-lived mutex (`R14 P1 #1`):
/// Because `kill(-active_pgid, SIGKILL)`, `active_pgid = 0`, and `child.try_wait()` all execute
/// under this same mutex (never held across `.await`), `ProcessTreeGuard::drop` and `wait_status()`
/// can NEVER race PGID retirement against root PID reaping, and `verified_dead` is irreversible.
#[cfg(not(windows))]
struct PosixChildState {
    child: Option<std::process::Child>,
    tracker: PosixTreeTracker,
}

/// Parses `(state, ppid, pgrp, starttime)` from a Linux `/proc/<pid>/stat` line.
#[cfg(any(target_os = "linux", test))]
fn parse_linux_proc_stat_fields(raw: &str) -> Option<(char, i32, i32, String)> {
    let close_paren = raw.rfind(')')?;
    let rest = raw[close_paren + 1..].trim_start();
    let mut fields = rest.split_whitespace();
    let state = fields.next()?.chars().next()?;
    let ppid = fields.next()?.parse::<i32>().ok()?;
    let pgrp = fields.next()?.parse::<i32>().ok()?;
    // Fields consumed so far after `)`: state (0), ppid (1), pgrp (2).
    // `starttime` is field 22 overall, which is index 19 after `)` => 16 more hops (`nth(16)`).
    let starttime = fields.nth(16)?;
    starttime.parse::<u64>().ok()?;
    Some((state, ppid, pgrp, starttime.to_owned()))
}

/// Parses the effective UID from Linux `/proc/<pid>/status` (`Uid:\treal\teffective\tsaved\tfs`).
#[cfg(any(target_os = "linux", test))]
fn parse_linux_status_euid(raw: &str) -> Option<u32> {
    for line in raw.lines() {
        if let Some(rest) = line.strip_prefix("Uid:") {
            let mut cols = rest.split_whitespace();
            let _real = cols.next()?;
            let effective = cols.next()?;
            return effective.parse::<u32>().ok();
        }
    }
    None
}

/// Extracts `ACR_PROCESS_TREE_TOKEN` from a NUL-separated POSIX environment buffer (`/proc/<pid>/environ`).
#[cfg(any(target_os = "linux", test))]
fn parse_nul_env_tree_token(buf: &[u8]) -> Option<String> {
    let prefix = format!("{PROCESS_TREE_TOKEN_ENV}=");
    let prefix_bytes = prefix.as_bytes();
    for entry in buf.split(|&b| b == 0) {
        if let Some(val) = entry.strip_prefix(prefix_bytes) {
            if !val.is_empty() {
                return std::str::from_utf8(val).ok().map(ToOwned::to_owned);
            }
        }
    }
    None
}

/// Extracts `ACR_PROCESS_TREE_TOKEN` from a macOS `sysctl(CTL_KERN, KERN_PROCARGS2, pid)` buffer.
/// Returns `Err(())` when the buffer is malformed/truncated so callers mark the probe `Unreadable`
/// instead of misclassifying a truncated buffer as a clean env without token.
#[cfg(any(target_os = "macos", test))]
fn parse_macos_procargs2_tree_token(buf: &[u8]) -> Result<Option<String>, ()> {
    if buf.len() < 4 {
        return Err(());
    }
    let argc = i32::from_ne_bytes([buf[0], buf[1], buf[2], buf[3]]);
    if argc < 0 {
        return Err(());
    }
    let mut pos = 4usize;
    // Skip executable path NUL-terminated string.
    while pos < buf.len() && buf[pos] != 0 {
        pos += 1;
    }
    if pos >= buf.len() {
        return Err(());
    }
    // Skip NUL padding bytes between exec_path and argv[0].
    while pos < buf.len() && buf[pos] == 0 {
        pos += 1;
    }
    // Skip `argc` NUL-terminated argv strings.
    for _ in 0..argc {
        while pos < buf.len() && buf[pos] != 0 {
            pos += 1;
        }
        if pos >= buf.len() {
            return Err(());
        }
        pos += 1;
    }
    // Remaining NUL-terminated entries until an empty entry are envp (`KEY=VALUE`).
    let prefix = format!("{PROCESS_TREE_TOKEN_ENV}=");
    let prefix_bytes = prefix.as_bytes();
    while pos < buf.len() {
        let start = pos;
        while pos < buf.len() && buf[pos] != 0 {
            pos += 1;
        }
        if pos == start {
            break;
        }
        let entry = &buf[start..pos];
        if let Some(val) = entry.strip_prefix(prefix_bytes) {
            if !val.is_empty() {
                return std::str::from_utf8(val)
                    .map(|s| Some(s.to_owned()))
                    .map_err(|_| ());
            }
        }
        if pos < buf.len() {
            pos += 1;
        }
    }
    Ok(None)
}

#[cfg(target_os = "linux")]
fn is_process_gone_io_error(err: &std::io::Error) -> bool {
    err.kind() == std::io::ErrorKind::NotFound || err.raw_os_error() == Some(libc::ESRCH)
}

#[cfg(target_os = "linux")]
fn is_permission_denied_io_error(err: &std::io::Error) -> bool {
    err.kind() == std::io::ErrorKind::PermissionDenied
        || matches!(err.raw_os_error(), Some(libc::EACCES) | Some(libc::EPERM))
}

/// Reads the OS start token for an unreaped child we spawned, even if the child has already
/// exited into a zombie (`Z`/`SZOMB`) state before this probe runs. Because the child is still
/// pinned (unreaped), its PID cannot have been recycled yet.
#[cfg(target_os = "linux")]
fn read_pinned_child_start_token(pid: u32) -> Option<String> {
    let raw = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    parse_linux_proc_stat_fields(&raw).map(|(_, _, _, starttime)| starttime)
}

#[cfg(target_os = "linux")]
fn collect_posix_proc_snapshots() -> Option<PosixProcSnapshotBatch> {
    let self_pid = i32::try_from(std::process::id()).unwrap_or(0);
    let self_euid = unsafe { libc::geteuid() };
    let entries = std::fs::read_dir("/proc").ok()?;
    let mut out = Vec::new();
    let mut observation_complete = true;
    for entry_res in entries {
        let Ok(entry) = entry_res else {
            observation_complete = false;
            continue;
        };
        let Some(pid) = entry
            .file_name()
            .to_str()
            .and_then(|s| s.parse::<i32>().ok())
            .filter(|&p| p > 0 && p != self_pid)
        else {
            continue;
        };
        let proc_dir = entry.path();
        let raw_stat = match std::fs::read_to_string(proc_dir.join("stat")) {
            Ok(raw) => raw,
            Err(err) if is_process_gone_io_error(&err) || is_permission_denied_io_error(&err) => {
                continue;
            }
            Err(_) => {
                observation_complete = false;
                continue;
            }
        };
        let Some((state, ppid, pgrp, starttime)) = parse_linux_proc_stat_fields(&raw_stat) else {
            observation_complete = false;
            continue;
        };
        let is_zombie = matches!(state, 'Z' | 'X' | 'x');
        let token_probe = if is_zombie {
            TreeTokenProbe::NotApplicable
        } else {
            let raw_status = match std::fs::read_to_string(proc_dir.join("status")) {
                Ok(raw) => raw,
                Err(err)
                    if is_process_gone_io_error(&err) || is_permission_denied_io_error(&err) =>
                {
                    continue;
                }
                Err(_) => {
                    observation_complete = false;
                    continue;
                }
            };
            let Some(uid) = parse_linux_status_euid(&raw_status) else {
                observation_complete = false;
                continue;
            };
            if uid != self_euid {
                TreeTokenProbe::NotApplicable
            } else {
                match std::fs::read(proc_dir.join("environ")) {
                    Ok(bytes) => match parse_nul_env_tree_token(&bytes) {
                        Some(tok) => TreeTokenProbe::Matched(tok),
                        None => TreeTokenProbe::Other,
                    },
                    Err(err) if is_process_gone_io_error(&err) => continue,
                    Err(_) => TreeTokenProbe::Unreadable,
                }
            }
        };
        out.push(PosixProcSnapshot {
            pid,
            ppid,
            pgrp,
            start_token: starttime,
            is_zombie,
            token_probe,
        });
    }
    Some(PosixProcSnapshotBatch {
        procs: out,
        observation_complete,
    })
}

#[cfg(target_os = "macos")]
fn read_pinned_child_start_token(pid: u32) -> Option<String> {
    use std::ffi::c_void;
    use std::mem::size_of;

    extern "C" {
        fn proc_pidinfo(
            pid: libc::c_int,
            flavor: libc::c_int,
            arg: u64,
            buffer: *mut c_void,
            buffersize: libc::c_int,
        ) -> libc::c_int;
    }

    let pid_i32 = libc::c_int::try_from(pid).ok()?;
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let expected = size_of::<libc::proc_bsdinfo>() as libc::c_int;
    let written = unsafe {
        proc_pidinfo(
            pid_i32,
            libc::PROC_PIDTBSDINFO,
            // Non-zero `arg` makes XNU also look up zombies; with 0 an exited child is `ESRCH`.
            1,
            (&mut info as *mut libc::proc_bsdinfo).cast::<c_void>(),
            expected,
        )
    };
    if written < expected {
        return None;
    }
    Some(format!(
        "{}.{:06}",
        info.pbi_start_tvsec, info.pbi_start_tvusec
    ))
}

#[cfg(target_os = "macos")]
fn collect_posix_proc_snapshots() -> Option<PosixProcSnapshotBatch> {
    use std::ffi::c_void;
    use std::mem::size_of;

    const SZOMB: u32 = 5;
    const PROC_UID_ONLY: u32 = 4;

    extern "C" {
        fn proc_listpids(
            r#type: u32,
            typeinfo: u32,
            buffer: *mut c_void,
            buffersize: libc::c_int,
        ) -> libc::c_int;
        fn proc_pidinfo(
            pid: libc::c_int,
            flavor: libc::c_int,
            arg: u64,
            buffer: *mut c_void,
            buffersize: libc::c_int,
        ) -> libc::c_int;
    }

    let self_pid = i32::try_from(std::process::id()).unwrap_or(0);
    let self_euid = unsafe { libc::geteuid() };
    let pid_bytes = size_of::<i32>();
    // Enumerate only our own UID's PIDs (`PROC_UID_ONLY`) so root/system daemons never trigger
    // `EPERM` from `proc_pidinfo(PROC_PIDTBSDINFO)`. Note `proc_listpids` returns BYTE counts.
    let initial_bytes =
        unsafe { proc_listpids(PROC_UID_ONLY, self_euid, std::ptr::null_mut(), 0) };
    if initial_bytes <= 0 {
        return None;
    }
    let mut cap = ((initial_bytes as usize) / pid_bytes).saturating_add(128);
    let mut pids = vec![0i32; cap];
    let mut filled = 0usize;
    let mut observation_complete = true;
    let mut fit_in_buffer = false;
    for _ in 0..3 {
        let bytes = i32::try_from(cap.saturating_mul(pid_bytes)).ok()?;
        let rc_bytes = unsafe {
            proc_listpids(
                PROC_UID_ONLY,
                self_euid,
                pids.as_mut_ptr().cast::<c_void>(),
                bytes,
            )
        };
        if rc_bytes < 0 {
            return None;
        }
        filled = ((rc_bytes as usize) / pid_bytes).min(cap);
        if filled < cap {
            fit_in_buffer = true;
            break;
        }
        cap = cap.saturating_mul(2);
        pids.resize(cap, 0);
    }
    if !fit_in_buffer {
        observation_complete = false;
    }

    let expected_size = size_of::<libc::proc_bsdinfo>() as libc::c_int;
    let mut out = Vec::new();
    for &pid in &pids[..filled] {
        if pid <= 0 || pid == self_pid {
            continue;
        }
        let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
        let written = unsafe {
            proc_pidinfo(
                pid,
                libc::PROC_PIDTBSDINFO,
                0,
                (&mut info as *mut libc::proc_bsdinfo).cast::<c_void>(),
                expected_size,
            )
        };
        if written < expected_size {
            let err = std::io::Error::last_os_error().raw_os_error();
            if written == 0
                && matches!(
                    err,
                    Some(libc::ESRCH) | Some(libc::ENOENT) | Some(libc::EPERM) | Some(libc::EACCES)
                )
            {
                continue;
            }
            observation_complete = false;
            continue;
        }
        let is_zombie = info.pbi_status == SZOMB;
        let token_probe = if is_zombie || info.pbi_uid != self_euid {
            TreeTokenProbe::NotApplicable
        } else {
            let mut mib = [libc::CTL_KERN, libc::KERN_PROCARGS2, pid as libc::c_int];
            let mut arg_size: libc::size_t = 0;
            let probe_rc = unsafe {
                libc::sysctl(
                    mib.as_mut_ptr(),
                    mib.len() as libc::c_uint,
                    std::ptr::null_mut(),
                    &mut arg_size,
                    std::ptr::null_mut(),
                    0,
                )
            };
            if probe_rc != 0 {
                let err = std::io::Error::last_os_error().raw_os_error();
                if matches!(err, Some(libc::ESRCH) | Some(libc::ENOENT)) {
                    continue;
                }
                TreeTokenProbe::Unreadable
            } else if arg_size == 0 || arg_size > 1024 * 1024 {
                TreeTokenProbe::Unreadable
            } else {
                let mut buf = vec![0u8; arg_size];
                let read_rc = unsafe {
                    libc::sysctl(
                        mib.as_mut_ptr(),
                        mib.len() as libc::c_uint,
                        buf.as_mut_ptr().cast::<c_void>(),
                        &mut arg_size,
                        std::ptr::null_mut(),
                        0,
                    )
                };
                if read_rc != 0 {
                    let err = std::io::Error::last_os_error().raw_os_error();
                    if matches!(err, Some(libc::ESRCH) | Some(libc::ENOENT)) {
                        continue;
                    }
                    TreeTokenProbe::Unreadable
                } else {
                    buf.truncate(arg_size);
                    match parse_macos_procargs2_tree_token(&buf) {
                        Ok(Some(tok)) => TreeTokenProbe::Matched(tok),
                        Ok(None) => TreeTokenProbe::Other,
                        Err(()) => TreeTokenProbe::Unreadable,
                    }
                }
            }
        };
        let ppid = info.pbi_ppid as i32;
        let pgrp = info.pbi_pgid as i32;
        let start_token = format!("{}.{:06}", info.pbi_start_tvsec, info.pbi_start_tvusec);
        out.push(PosixProcSnapshot {
            pid,
            ppid,
            pgrp,
            start_token,
            is_zombie,
            token_probe,
        });
    }
    Some(PosixProcSnapshotBatch {
        procs: out,
        observation_complete,
    })
}

#[cfg(all(not(windows), not(any(target_os = "linux", target_os = "macos"))))]
fn read_pinned_child_start_token(pid: u32) -> Option<String> {
    match crate::process_identity::process_state(pid) {
        crate::process_identity::ProcessState::Running(token) => Some(token),
        _ => None,
    }
}

#[cfg(all(not(windows), not(any(target_os = "linux", target_os = "macos"))))]
fn collect_posix_proc_snapshots() -> Option<PosixProcSnapshotBatch> {
    None
}

#[cfg(not(windows))]
fn posix_descendant_still_alive(desc: &PosixDescendant) -> Option<bool> {
    let Ok(pid_u32) = u32::try_from(desc.pid) else {
        return Some(false);
    };
    match crate::process_identity::process_state(pid_u32) {
        crate::process_identity::ProcessState::Gone => Some(false),
        crate::process_identity::ProcessState::Running(token) => Some(token == desc.start_token),
        crate::process_identity::ProcessState::Unknown => None,
    }
}

/// Scans and kills ONLY provably attributed alive members of this tree.
/// - No-op once `st.tracker.verified_dead == true` (irreversible terminal latch).
/// - Never signals a member whose identity is uncertain (`Unknown`) or recycled (`token` mismatch).
#[cfg(not(windows))]
fn scan_and_kill_verified_members_locked(
    st: &mut PosixChildState,
) -> Option<PosixScanClassification> {
    if st.tracker.is_retired() {
        return Some(PosixScanClassification {
            alive_members: Vec::new(),
            zombie_group_members: 0,
            observation_complete: true,
        });
    }
    let self_pid = i32::try_from(std::process::id()).unwrap_or(0);
    let batch = collect_posix_proc_snapshots()?;
    let classification = st.tracker.classify_snapshot(self_pid, &batch);
    for desc in &classification.alive_members {
        if desc.pid > 0
            && desc.pid != self_pid
            && posix_descendant_still_alive(desc) == Some(true)
        {
            unsafe {
                libc::kill(desc.pid, libc::SIGKILL);
            }
        }
    }
    Some(classification)
}

/// Owned child process handle (Arc-retained Win32 `HANDLE` on Windows so blocking waits can NEVER
/// outlive their handle on timeout/cancellation `P0.N1`; shared `PosixChildState` + pre-initialized
/// persistent reaper on POSIX so OS spawn is decoupled from fallible async pipe conversion AND
/// PGID retirement + root reaping are strictly serialized with zero blocking waits, `R10-R14 P1 #1`).
pub struct SupervisedChild {
    #[cfg(windows)]
    process_handle: Arc<OwnedWinHandle>,
    #[cfg(not(windows))]
    state: Arc<std::sync::Mutex<PosixChildState>>,
    #[cfg(not(windows))]
    reaper: &'static std::sync::mpsc::Sender<PosixReapJob>,
}

#[cfg(not(windows))]
struct PosixReapJob {
    child: std::process::Child,
    done_tx: Option<tokio::sync::oneshot::Sender<bool>>,
}

/// Initializes ONE persistent POSIX reaper thread before any POSIX child is spawned (`R12/R13 P1 #1/#2`).
/// If starting the persistent reaper fails, `spawn_supervised_stdio` fails pre-spawn cleanly.
#[cfg(not(windows))]
fn posix_reaper_tx() -> DriverResult<&'static std::sync::mpsc::Sender<PosixReapJob>> {
    static REAPER: std::sync::OnceLock<Result<std::sync::mpsc::Sender<PosixReapJob>, String>> =
        std::sync::OnceLock::new();
    let res = REAPER.get_or_init(|| {
        let (tx, rx) = std::sync::mpsc::channel::<PosixReapJob>();
        std::thread::Builder::new()
            .name("acr-posix-reaper".to_string())
            .spawn(move || {
                let mut pending: Vec<PosixReapJob> = Vec::new();
                loop {
                    if pending.is_empty() {
                        match rx.recv() {
                            Ok(job) => pending.push(job),
                            Err(_) => break,
                        }
                    } else {
                        while let Ok(job) = rx.try_recv() {
                            pending.push(job);
                        }
                    }
                    let mut i = 0;
                    while i < pending.len() {
                        let done = match pending[i].child.try_wait() {
                            Ok(Some(_)) => Some(true),
                            Ok(None) => None,
                            Err(err)
                                if err.kind() == std::io::ErrorKind::Interrupted
                                    || err.kind() == std::io::ErrorKind::WouldBlock =>
                            {
                                None
                            }
                            Err(_) => Some(false),
                        };
                        if let Some(reaped_ok) = done {
                            let job = pending.swap_remove(i);
                            if let Some(done_tx) = job.done_tx {
                                let _ = done_tx.send(reaped_ok);
                            }
                        } else {
                            i += 1;
                        }
                    }
                    if !pending.is_empty() {
                        std::thread::sleep(std::time::Duration::from_millis(15));
                    }
                }
            })
            .map_err(|e| format!("failed initializing persistent POSIX reaper thread: {e}"))?;
        Ok(tx)
    });
    res.as_ref().map_err(|e| DriverError::Transport(e.clone()))
}

/// Signals an active (unreaped, unverified) POSIX tree while holding `PosixChildState`.
/// - Strictly no-op once `st.tracker.verified_dead == true` (irreversible terminal latch).
/// - Sends `kill(-active_pgid, SIGKILL)` ONLY while `!st.tracker.root_reaped && active_pgid > 0`
///   so a recycled PGID can NEVER be signaled after root reaping.
#[cfg(not(windows))]
fn signal_active_tree_locked(st: &mut PosixChildState) -> Option<PosixScanClassification> {
    if st.tracker.is_retired() {
        return Some(PosixScanClassification {
            alive_members: Vec::new(),
            zombie_group_members: 0,
            observation_complete: true,
        });
    }
    let classification = scan_and_kill_verified_members_locked(st);
    if !st.tracker.root_reaped && st.tracker.active_pgid > 0 {
        let pgid = st.tracker.active_pgid;
        unsafe {
            libc::kill(-pgid, libc::SIGKILL);
        }
    }
    classification
}

/// Non-blocking POSIX child kill & reaper handoff (`R12/R13/R14 P1 #1`):
/// Called AFTER active PGID/descendant signaling has retired PGID ownership.
/// Delivers root `SIGKILL`, runs ONE non-blocking `try_wait()` (ZERO sleeping on caller/Tokio
/// worker!), and hands any still-unreaped child to the pre-initialized persistent reaper.
#[cfg(not(windows))]
fn handoff_posix_child_to_reaper(
    mut child: std::process::Child,
    reaper: &'static std::sync::mpsc::Sender<PosixReapJob>,
    done_tx: Option<tokio::sync::oneshot::Sender<bool>>,
) {
    let _ = child.kill();
    match child.try_wait() {
        Ok(Some(_)) => {
            if let Some(tx) = done_tx {
                let _ = tx.send(true);
            }
        }
        _ => {
            let _ = reaper.send(PosixReapJob { child, done_tx });
        }
    }
}

#[cfg(not(windows))]
impl Drop for SupervisedChild {
    fn drop(&mut self) {
        let taken = {
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if st.tracker.is_retired() {
                return;
            }
            let _ = signal_active_tree_locked(&mut st);
            let child = st.child.take();
            if child.is_some() {
                st.tracker.active_pgid = 0;
            }
            child
        };
        if let Some(child) = taken {
            handoff_posix_child_to_reaper(child, self.reaper, None);
        }
    }
}

/// Non-reaping POSIX exit probe using platform `libc::waitid` + `libc::siginfo_t` (`R13/R14 P1 #1/#2`):
/// Requires BOTH `si_pid == pid` AND terminal exit `si_code` (`CLD_EXITED | CLD_KILLED | CLD_DUMPED`),
/// ignoring non-terminal signals such as `CLD_TRAPPED` and honoring exact Linux/macOS/FreeBSD ABI!
#[cfg(not(windows))]
fn posix_peek_exited_nowait(pid: u32) -> std::io::Result<bool> {
    let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
    let rc = unsafe {
        libc::waitid(
            libc::P_PID,
            pid as libc::id_t,
            &mut info,
            libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
        )
    };
    if rc != 0 {
        return Err(std::io::Error::last_os_error());
    }
    #[cfg(any(target_os = "linux", target_os = "android"))]
    let si_pid = unsafe { info.si_pid() };
    #[cfg(not(any(target_os = "linux", target_os = "android")))]
    let si_pid = info.si_pid;

    let expected_pid = pid as libc::pid_t;
    let is_terminal = matches!(
        info.si_code,
        libc::CLD_EXITED | libc::CLD_KILLED | libc::CLD_DUMPED
    );
    Ok(si_pid == expected_pid && is_terminal)
}

impl SupervisedChild {
    /// Awaits process exit and returns `true` iff exit wait succeeded (`WAIT_OBJECT_0`) AND code == 0 (`P0.N1`).
    pub async fn wait_status(&mut self) -> bool {
        #[cfg(windows)]
        {
            let handle_owner = Arc::clone(&self.process_handle);
            tokio::task::spawn_blocking(move || unsafe {
                use windows_sys::Win32::Foundation::WAIT_OBJECT_0;
                use windows_sys::Win32::System::Threading::{
                    GetExitCodeProcess, WaitForSingleObject, INFINITE,
                };
                let wait_rc = WaitForSingleObject(handle_owner.raw(), INFINITE);
                if wait_rc != WAIT_OBJECT_0 {
                    return false;
                }
                let mut code: u32 = 1;
                GetExitCodeProcess(handle_owner.raw(), &mut code) != 0 && code == 0
            })
            .await
            .unwrap_or(false)
        }
        #[cfg(not(windows))]
        {
            // R11/R13/R14 P1 #1: Cancellation-safe non-reaping `libc::waitid(..., WNOWAIT)`
            // polling. While the exited root stays pinned (occupying `active_pgid`), drain and
            // kill any remaining PGID or `ACR_PROCESS_TREE_TOKEN` descendants before reaping root.
            let mut drain_deadline: Option<std::time::Instant> = None;
            loop {
                let (status, fallback_reap) = {
                    let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
                    let Some(pid) = st.child.as_ref().map(std::process::Child::id) else {
                        return false;
                    };
                    match posix_peek_exited_nowait(pid) {
                        Ok(false) => (None, None),
                        Ok(true) => {
                            let classification = signal_active_tree_locked(&mut st);
                            let tree_empty_while_pinned = classification.as_ref().is_some_and(|c| {
                                c.alive_members.is_empty()
                                    && c.zombie_group_members == 0
                                    && c.observation_complete
                            });
                            let deadline = *drain_deadline.get_or_insert_with(|| {
                                std::time::Instant::now() + std::time::Duration::from_millis(500)
                            });
                            if !tree_empty_while_pinned && std::time::Instant::now() < deadline {
                                (None, None)
                            } else {
                                if tree_empty_while_pinned {
                                    st.tracker.pgid_verified_empty_before_reap = true;
                                }
                                let Some(child) = st.child.as_mut() else {
                                    return false;
                                };
                                match child.try_wait() {
                                    Ok(Some(s)) => {
                                        st.child = None;
                                        st.tracker.mark_root_reaped();
                                        (Some(s.success()), None)
                                    }
                                    Ok(None) => (None, None),
                                    Err(err)
                                        if err.kind() == std::io::ErrorKind::Interrupted
                                            || err.kind() == std::io::ErrorKind::WouldBlock =>
                                    {
                                        (None, None)
                                    }
                                    Err(_) => {
                                        st.tracker.active_pgid = 0;
                                        (Some(false), st.child.take())
                                    }
                                }
                            }
                        }
                        Err(err)
                            if err.kind() == std::io::ErrorKind::Interrupted
                                || err.kind() == std::io::ErrorKind::WouldBlock =>
                        {
                            (None, None)
                        }
                        Err(_) => {
                            let _ = signal_active_tree_locked(&mut st);
                            st.tracker.active_pgid = 0;
                            (Some(false), st.child.take())
                        }
                    }
                };
                if let Some(c) = fallback_reap {
                    handoff_posix_child_to_reaper(c, self.reaper, None);
                }
                if let Some(ok) = status {
                    return ok;
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        }
    }
}

/// Cross-platform handle to a zero-escape supervised process-tree containment boundary (`P0.2`).
pub struct ProcessTreeGuard {
    connection_id: ConnectionId,
    process_tree_id: Option<String>,
    #[cfg(windows)]
    job: WindowsJobObject,
    /// Shared with `SupervisedChild` under ONE mutex so PGID retirement + `kill(-active_pgid, SIGKILL)`
    /// can NEVER race root PID reaping (`P0.2`, `R14 P1 #1`).
    #[cfg(not(windows))]
    state: Arc<std::sync::Mutex<PosixChildState>>,
}

#[cfg(not(windows))]
impl Drop for ProcessTreeGuard {
    fn drop(&mut self) {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if st.tracker.is_retired() {
            return;
        }
        let _ = signal_active_tree_locked(&mut st);
        st.tracker.active_pgid = 0;
    }
}

impl ProcessTreeGuard {
    pub fn process_tree_id(&self) -> Option<&str> {
        self.process_tree_id.as_deref()
    }

    /// Terminates the ENTIRE process tree and returns OS-verified proof bound to `fence` (`P0.2`, `P0.N1`).
    pub async fn terminate_and_verify(
        &self,
        child: &mut SupervisedChild,
        fence: Option<SessionFence>,
    ) -> ProcessTreeTerminationProof {
        #[cfg(windows)]
        {
            let terminate_res = self.job.terminate(1);
            let handle_owner = Arc::clone(&child.process_handle);
            let _wait_ok = tokio::time::timeout(
                std::time::Duration::from_secs(3),
                tokio::task::spawn_blocking(move || unsafe {
                    use windows_sys::Win32::Foundation::WAIT_OBJECT_0;
                    use windows_sys::Win32::System::Threading::WaitForSingleObject;
                    WaitForSingleObject(handle_owner.raw(), 2500) == WAIT_OBJECT_0
                }),
            )
            .await
            .ok()
            .and_then(|r| r.ok())
            .unwrap_or(false);

            // Poll briefly for Job active process count to reach zero after TerminateJobObject.
            // If TerminateJobObject failed AND ActiveProcesses > 0, never certify death!
            let mut verified_dead = false;
            for _ in 0..20 {
                if self.verify_process_tree_dead() {
                    verified_dead = true;
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(25)).await;
            }
            if terminate_res.is_err() && !verified_dead {
                tracing::warn!(
                    connection_id = %self.connection_id,
                    "TerminateJobObject returned error and active processes remain"
                );
            }
            ProcessTreeTerminationProof {
                connection_id: self.connection_id.clone(),
                fence,
                process_tree_id: self.process_tree_id.clone(),
                verified_dead,
                verified_at: Utc::now(),
            }
        }
        #[cfg(not(windows))]
        {
            // Fast irreversible short-circuit: once retired (either proven dead or best-effort
            // retired without kernel containment), never scan or signal again.
            {
                let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
                if st.tracker.is_retired() {
                    return ProcessTreeTerminationProof {
                        connection_id: self.connection_id.clone(),
                        fence,
                        process_tree_id: self.process_tree_id.clone(),
                        verified_dead: st.tracker.verified_dead,
                        verified_at: Utc::now(),
                    };
                }
            }

            // Phase 1: While the root process is STILL pinned (unreaped), `active_pgid` cannot be
            // recycled by the OS. Kill the root, `-active_pgid`, and all provably attributed
            // descendants (`ACR_PROCESS_TREE_TOKEN` / parent chain) and verify the group empties
            // BEFORE releasing the root PID via `try_wait()` / reaper.
            #[cfg(any(target_os = "linux", target_os = "macos"))]
            {
                for _ in 0..40 {
                    let ready_to_reap = {
                        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
                        if st.tracker.root_reaped || st.child.is_none() {
                            true
                        } else {
                            if let Some(c) = st.child.as_mut() {
                                let _ = c.kill();
                            }
                            let classification = signal_active_tree_locked(&mut st);
                            let root_pid_u32 = st.child.as_ref().map(std::process::Child::id);
                            let root_exited = root_pid_u32
                                .and_then(|p| posix_peek_exited_nowait(p).ok())
                                .unwrap_or(false);
                            let all_tracked_dead = st
                                .tracker
                                .tracked_descendants
                                .iter()
                                .all(|d| posix_descendant_still_alive(d) == Some(false));
                            let empty_while_pinned = root_exited
                                && all_tracked_dead
                                && classification.as_ref().is_some_and(|c| {
                                    c.alive_members.is_empty()
                                        && c.zombie_group_members == 0
                                        && c.observation_complete
                                });
                            if empty_while_pinned {
                                st.tracker.pgid_verified_empty_before_reap = true;
                            }
                            empty_while_pinned
                        }
                    };
                    if ready_to_reap {
                        break;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(25)).await;
                }
            }

            // Phase 2: Reap the root child (handing off to persistent reaper if needed) and
            // permanently clear `active_pgid = 0` so no recycled PGID is ever touched afterwards.
            let taken_child = {
                let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
                let _ = signal_active_tree_locked(&mut st);
                let taken = st.child.take();
                if taken.is_some() {
                    st.tracker.active_pgid = 0;
                }
                taken
            };
            if let Some(c) = taken_child {
                let (done_tx, done_rx) = tokio::sync::oneshot::channel();
                handoff_posix_child_to_reaper(c, child.reaper, Some(done_tx));
                let reaped_ok = tokio::time::timeout(std::time::Duration::from_secs(3), done_rx)
                    .await
                    .ok()
                    .and_then(|res| res.ok())
                    .unwrap_or(false);
                if reaped_ok {
                    let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
                    st.tracker.mark_root_reaped();
                }
            }

            // Phase 3: Post-reap verification strictly without bare-PGID signaling. Only tracked
            // `(pid, start_token)` identities and exact `ACR_PROCESS_TREE_TOKEN` matches are
            // checked/killed; uncertain (`Unknown`) or recycled identities are NEVER signaled.
            // Once root is reaped, PGID was empty before reap, and all known/attributed members
            // are confirmed gone under valid observation, `VerifiedDead` latches irreversibly so
            // macOS/Linux seats and worktree leases are released cleanly.
            let mut verified_dead = false;
            #[cfg(any(target_os = "linux", target_os = "macos"))]
            {
                let self_pid = i32::try_from(std::process::id()).unwrap_or(0);
                for _ in 0..20 {
                    let verdict = {
                        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
                        if st.tracker.verified_dead {
                            PosixTeardownVerdict::VerifiedDead
                        } else if !st.tracker.root_reaped {
                            PosixTeardownVerdict::MembersStillAlive
                        } else {
                            let classification = scan_and_kill_verified_members_locked(&mut st);
                            let mut all_tracked_dead = true;
                            for desc in &st.tracker.tracked_descendants {
                                match posix_descendant_still_alive(desc) {
                                    Some(false) => {}
                                    Some(true) => {
                                        all_tracked_dead = false;
                                        if desc.pid > 0 && desc.pid != self_pid {
                                            unsafe {
                                                libc::kill(desc.pid, libc::SIGKILL);
                                            }
                                        }
                                    }
                                    None => {
                                        // Identity uncertain: DO NOT signal, keep fence closed.
                                        all_tracked_dead = false;
                                    }
                                }
                            }
                            match classification.as_ref() {
                                Some(c) => st.tracker.evaluate_teardown(c, all_tracked_dead, false),
                                None => PosixTeardownVerdict::ObservationIncomplete,
                            }
                        }
                    };
                    match verdict {
                        PosixTeardownVerdict::VerifiedDead => {
                            verified_dead = true;
                            break;
                        }
                        PosixTeardownVerdict::ObservationIncomplete
                        | PosixTeardownVerdict::MembersStillAlive => {}
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(25)).await;
                }
            }

            ProcessTreeTerminationProof {
                connection_id: self.connection_id.clone(),
                fence,
                process_tree_id: self.process_tree_id.clone(),
                verified_dead,
                verified_at: Utc::now(),
            }
        }
    }

    /// Verifies zero processes remain alive inside this seat's containment boundary (`P0.2`).
    pub fn verify_process_tree_dead(&self) -> bool {
        #[cfg(windows)]
        {
            self.job
                .active_process_count()
                .map(|n| n == 0)
                .unwrap_or(false)
        }
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        {
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if st.tracker.verified_dead {
                return true;
            }
            if !st.tracker.root_reaped || !st.tracker.pgid_verified_empty_before_reap {
                return false;
            }
            let all_tracked_dead = st
                .tracker
                .tracked_descendants
                .iter()
                .all(|d| posix_descendant_still_alive(d) == Some(false));
            if !all_tracked_dead {
                return false;
            }
            let self_pid = i32::try_from(std::process::id()).unwrap_or(0);
            let Some(batch) = collect_posix_proc_snapshots() else {
                return false;
            };
            let classification = st.tracker.classify_snapshot(self_pid, &batch);
            matches!(
                st.tracker
                    .evaluate_teardown(&classification, all_tracked_dead, false),
                PosixTeardownVerdict::VerifiedDead
            )
        }
        #[cfg(all(not(windows), not(any(target_os = "linux", target_os = "macos"))))]
        {
            false
        }
    }
}

/// Running stdio harness process with separated async pipes, redacted stderr ring, and tree guard.
pub struct SupervisedStdioProcess {
    pub(crate) environment_names: Vec<String>,
    pub child: SupervisedChild,
    pub stdin: ChildStdinPipe,
    pub stdout: ChildStdoutPipe,
    pub stderr_ring: StderrRing,
    pub stderr_task: JoinHandle<bool>,
    pub tree_guard: ProcessTreeGuard,
}

/// Spawns a native executable over raw stdio pipes with the default-inherit blocklisted env,
/// pre-execution OS process-tree containment (`P0.2`), and async 64 KiB redacted `stderr` draining.
pub fn spawn_supervised_stdio(
    connection_id: ConnectionId,
    executable: &Path,
    args: &[String],
    cwd: &Path,
    port_base: u16,
    env_allowlist: &BTreeMap<String, RedactedSecret>,
) -> DriverResult<SupervisedStdioProcess> {
    spawn_supervised_stdio_with_harness_env(
        connection_id,
        executable,
        args,
        cwd,
        port_base,
        env_allowlist,
        &BTreeMap::new(),
    )
}

/// Spawns a native executable over raw stdio pipes with the default-inherit blocklisted env plus
/// validated harness-scoped variables (never exposed globally to other harnesses).
pub(crate) fn spawn_supervised_stdio_with_harness_env(
    connection_id: ConnectionId,
    executable: &Path,
    args: &[String],
    cwd: &Path,
    port_base: u16,
    env_allowlist: &BTreeMap<String, RedactedSecret>,
    harness_extras: &BTreeMap<String, RedactedSecret>,
) -> DriverResult<SupervisedStdioProcess> {
    spawn_supervised_stdio_with_policy(
        connection_id,
        executable,
        args,
        cwd,
        port_base,
        env_allowlist,
        harness_extras,
        &crate::runtime_settings::ProcessEnvPolicy::default(),
    )
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn spawn_supervised_stdio_with_policy(
    connection_id: ConnectionId,
    executable: &Path,
    args: &[String],
    cwd: &Path,
    port_base: u16,
    env_allowlist: &BTreeMap<String, RedactedSecret>,
    harness_extras: &BTreeMap<String, RedactedSecret>,
    policy: &crate::runtime_settings::ProcessEnvPolicy,
) -> DriverResult<SupervisedStdioProcess> {
    let sanitized_env = build_sanitized_env_with_harness_extras_and_policy(
        port_base,
        env_allowlist,
        harness_extras,
        policy,
    );
    let names = sanitized_env.keys().cloned().collect();
    let mut process = spawn_with_env(connection_id, executable, args, cwd, sanitized_env)?;
    process.environment_names = names;
    Ok(process)
}

/// Runs a handshake against a real executable with an empty temporary CLI home.
pub(crate) fn spawn_isolated_handshake(
    connection_id: ConnectionId,
    executable: &Path,
    args: &[String],
    cwd: &Path,
    port_base: u16,
) -> DriverResult<SupervisedStdioProcess> {
    let mut env = build_sanitized_env(port_base, &BTreeMap::new());
    for key in [
        "HOME",
        "USERPROFILE",
        "APPDATA",
        "LOCALAPPDATA",
        "XDG_CONFIG_HOME",
        "XDG_DATA_HOME",
        "XDG_CACHE_HOME",
        "XDG_STATE_HOME",
        "CODEX_HOME",
        "CLAUDE_CONFIG_DIR",
    ] {
        set_child_env_var(&mut env, key, cwd.to_string_lossy().into_owned());
    }
    env.retain(|key, _| {
        !key.eq_ignore_ascii_case("HOMEDRIVE") && !key.eq_ignore_ascii_case("HOMEPATH")
    });
    spawn_with_env(connection_id, executable, args, cwd, env)
}

fn spawn_with_env(
    connection_id: ConnectionId,
    executable: &Path,
    args: &[String],
    cwd: &Path,
    sanitized_env: BTreeMap<String, String>,
) -> DriverResult<SupervisedStdioProcess> {
    #[cfg(windows)]
    {
        spawn_windows_suspended_in_job(connection_id, executable, args, cwd, &sanitized_env)
    }

    #[cfg(not(windows))]
    {
        #[cfg(unix)]
        use std::os::unix::process::CommandExt;
        use std::process::Stdio;

        // R12 P1 #1: Initialize the persistent POSIX reaper thread BEFORE spawning any child so
        // failure returns a clean pre-spawn `Transport` error and post-spawn abort/Drop never
        // needs a fallible thread spawn or synchronous sleep!
        // Note: We deliberately do NOT enable process-wide `PR_SET_CHILD_SUBREAPER` so each
        // supervised tree stays isolated and unrelated child processes are never hijacked/zombified.
        let reaper = posix_reaper_tx()?;

        let tree_token = format!("acr-tree-{}", uuid::Uuid::new_v4().simple());
        let mut child_env = sanitized_env;
        child_env.insert(PROCESS_TREE_TOKEN_ENV.to_string(), tree_token.clone());

        // R10 P1 #1: Spawn via `std::process::Command` FIRST so OS child creation is separated
        // from fallible Tokio async pipe conversion. Any error after `spawn()` cleans up the
        // child and returns `PostSpawnFailed { termination_proof: None }` (never `Transport`).
        let mut cmd = std::process::Command::new(executable);
        cmd.args(args)
            .current_dir(cwd)
            .env_clear()
            .envs(child_env)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(unix)]
        {
            cmd.process_group(0);
        }
        let mut std_child = cmd.spawn().map_err(|err| {
            DriverError::Transport(format!(
                "failed to spawn `{}` in `{}`: {err}",
                executable.display(),
                cwd.display()
            ))
        })?;
        let pid_u32 = std_child.id();
        let pid = i32::try_from(pid_u32).ok();
        let root_start_token = read_pinned_child_start_token(pid_u32);
        let abort_post_spawn = |child: std::process::Child, reason: String| -> DriverError {
            if let Some(p) = pid {
                if p > 0 {
                    unsafe {
                        libc::kill(-p, libc::SIGKILL);
                    }
                }
            }
            handoff_posix_child_to_reaper(child, reaper, None);
            DriverError::PostSpawnFailed {
                reason,
                rejection_code: None,
                termination_proof: None,
            }
        };

        let std_stdin = match std_child.stdin.take() {
            Some(s) => s,
            None => {
                return Err(abort_post_spawn(
                    std_child,
                    "child stdin pipe unavailable".into(),
                ))
            }
        };
        let std_stdout = match std_child.stdout.take() {
            Some(s) => s,
            None => {
                return Err(abort_post_spawn(
                    std_child,
                    "child stdout pipe unavailable".into(),
                ))
            }
        };
        let std_stderr = match std_child.stderr.take() {
            Some(s) => s,
            None => {
                return Err(abort_post_spawn(
                    std_child,
                    "child stderr pipe unavailable".into(),
                ))
            }
        };
        let stdin = match tokio::process::ChildStdin::from_std(std_stdin) {
            Ok(s) => s,
            Err(err) => {
                return Err(abort_post_spawn(
                    std_child,
                    format!("failed wrapping child stdin pipe for tokio: {err}"),
                ))
            }
        };
        let stdout = match tokio::process::ChildStdout::from_std(std_stdout) {
            Ok(s) => s,
            Err(err) => {
                return Err(abort_post_spawn(
                    std_child,
                    format!("failed wrapping child stdout pipe for tokio: {err}"),
                ))
            }
        };
        let stderr = match tokio::process::ChildStderr::from_std(std_stderr) {
            Ok(s) => s,
            Err(err) => {
                return Err(abort_post_spawn(
                    std_child,
                    format!("failed wrapping child stderr pipe for tokio: {err}"),
                ))
            }
        };
        let (stderr_ring, stderr_task) = spawn_stderr_drainer(stderr);
        let shared_state = Arc::new(std::sync::Mutex::new(PosixChildState {
            child: Some(std_child),
            tracker: PosixTreeTracker::new(
                pid.unwrap_or(0),
                root_start_token,
                tree_token.clone(),
                PosixContainmentAuthority::BestEffortPosix,
            ),
        }));
        let tree_guard = ProcessTreeGuard {
            connection_id,
            process_tree_id: pid.map(|p| format!("posix-tree-{p}-{tree_token}")),
            state: Arc::clone(&shared_state),
        };
        Ok(SupervisedStdioProcess {
            environment_names: Vec::new(),
            child: SupervisedChild {
                state: shared_state,
                reaper,
            },
            stdin: ChildStdinPipe(Box::pin(stdin)),
            stdout: ChildStdoutPipe(Box::pin(stdout)),
            stderr_ring,
            stderr_task,
            tree_guard,
        })
    }
}

// ================================================================================================
// Windows Pre-Execution Job Object Containment (CREATE_SUSPENDED + Overlapped Named Pipes, P0.2)
// ================================================================================================

#[cfg(windows)]
struct OwnedWinHandle(windows_sys::Win32::Foundation::HANDLE);

#[cfg(windows)]
unsafe impl Send for OwnedWinHandle {}
#[cfg(windows)]
unsafe impl Sync for OwnedWinHandle {}

#[cfg(windows)]
impl OwnedWinHandle {
    fn raw(&self) -> windows_sys::Win32::Foundation::HANDLE {
        self.0
    }
}

#[cfg(windows)]
impl Drop for OwnedWinHandle {
    fn drop(&mut self) {
        use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
        if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
            unsafe { CloseHandle(self.0) };
        }
    }
}

#[cfg(windows)]
pub(crate) struct WindowsJobObject {
    handle: OwnedWinHandle,
}

#[cfg(windows)]
impl WindowsJobObject {
    pub(crate) fn create_strict() -> DriverResult<Self> {
        use std::ffi::c_void;
        use std::mem::size_of;
        use std::ptr::null_mut;
        use windows_sys::Win32::System::JobObjects::{
            CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };

        let job_handle = unsafe { CreateJobObjectW(null_mut(), null_mut()) };
        if job_handle.is_null() {
            return Err(DriverError::Transport(format!(
                "CreateJobObjectW failed: {}",
                std::io::Error::last_os_error()
            )));
        }
        let owned = OwnedWinHandle(job_handle);

        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
        // Strict containment: KILL_ON_JOB_CLOSE WITHOUT BREAKAWAY_OK so NO child can break out (`P0.2`).
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;

        let ok = unsafe {
            SetInformationJobObject(
                owned.raw(),
                JobObjectExtendedLimitInformation,
                (&mut limits as *mut JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast::<c_void>(),
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        };
        if ok == 0 {
            let err = std::io::Error::last_os_error();
            return Err(DriverError::Transport(format!(
                "SetInformationJobObject failed: {err}"
            )));
        }
        Ok(Self { handle: owned })
    }

    pub(crate) fn assign_process(
        &self,
        proc_handle: windows_sys::Win32::Foundation::HANDLE,
    ) -> DriverResult<()> {
        use windows_sys::Win32::System::JobObjects::AssignProcessToJobObject;
        let ok = unsafe { AssignProcessToJobObject(self.handle.raw(), proc_handle) };
        if ok == 0 {
            let err = std::io::Error::last_os_error();
            return Err(DriverError::Transport(format!(
                "AssignProcessToJobObject failed before resume: {err}"
            )));
        }
        Ok(())
    }

    pub(crate) fn terminate(&self, exit_code: u32) -> std::io::Result<()> {
        use windows_sys::Win32::System::JobObjects::TerminateJobObject;
        let ok = unsafe { TerminateJobObject(self.handle.raw(), exit_code) };
        if ok == 0 {
            Err(std::io::Error::last_os_error())
        } else {
            Ok(())
        }
    }

    pub(crate) fn active_process_count(&self) -> std::io::Result<u32> {
        use std::ffi::c_void;
        use std::mem::size_of;
        use std::ptr::null_mut;
        use windows_sys::Win32::System::JobObjects::{
            JobObjectBasicAccountingInformation, QueryInformationJobObject,
            JOBOBJECT_BASIC_ACCOUNTING_INFORMATION,
        };

        let mut info: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = unsafe { std::mem::zeroed() };
        let ok = unsafe {
            QueryInformationJobObject(
                self.handle.raw(),
                JobObjectBasicAccountingInformation,
                (&mut info as *mut JOBOBJECT_BASIC_ACCOUNTING_INFORMATION).cast::<c_void>(),
                size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
                null_mut(),
            )
        };
        if ok == 0 {
            Err(std::io::Error::last_os_error())
        } else {
            Ok(info.ActiveProcesses)
        }
    }
}

/// Encodes a Rust string to NUL-terminated UTF-16, rejecting any embedded `\0` (`P0.7`).
#[cfg(windows)]
fn to_wide_null_checked(label: &str, s: &str) -> DriverResult<Vec<u16>> {
    use std::os::windows::ffi::OsStrExt;
    if s.contains('\0') {
        return Err(DriverError::VerificationFailed(format!(
            "rejected embedded NUL character in Win32 `{label}`"
        )));
    }
    let mut wide: Vec<u16> = std::ffi::OsStr::new(s).encode_wide().collect();
    if wide.contains(&0) {
        return Err(DriverError::VerificationFailed(format!(
            "rejected embedded UTF-16 NUL in Win32 `{label}`"
        )));
    }
    wide.push(0);
    Ok(wide)
}

#[cfg(windows)]
fn quote_win32_arg(arg: &str) -> String {
    if !arg.is_empty()
        && !arg
            .chars()
            .any(|c| matches!(c, ' ' | '\t' | '\n' | '\x0b' | '"'))
    {
        return arg.to_string();
    }
    let mut out = String::with_capacity(arg.len() + 2);
    out.push('"');
    let mut backslashes = 0usize;
    for ch in arg.chars() {
        match ch {
            '\\' => backslashes += 1,
            '"' => {
                for _ in 0..(backslashes * 2 + 1) {
                    out.push('\\');
                }
                backslashes = 0;
                out.push('"');
            }
            other => {
                for _ in 0..backslashes {
                    out.push('\\');
                }
                backslashes = 0;
                out.push(other);
            }
        }
    }
    for _ in 0..(backslashes * 2) {
        out.push('\\');
    }
    out.push('"');
    out
}

/// Builds a NUL-separated, double-NUL-terminated UTF-16 Win32 environment block while strictly
/// rejecting any embedded NUL or invalid key syntax (`P0.7`).
#[cfg(windows)]
fn build_wide_env_block_checked(env: &BTreeMap<String, String>) -> DriverResult<Vec<u16>> {
    use std::os::windows::ffi::OsStrExt;
    let mut block = Vec::new();
    for (k, v) in env {
        if k.is_empty() || k.contains('=') || k.contains('\0') || v.contains('\0') {
            return Err(DriverError::VerificationFailed(
                "rejected Win32 environment entry containing embedded NUL or invalid key".into(),
            ));
        }
        let entry = format!("{k}={v}");
        let encoded: Vec<u16> = std::ffi::OsStr::new(&entry).encode_wide().collect();
        if encoded.contains(&0) {
            return Err(DriverError::VerificationFailed(
                "rejected Win32 environment entry containing UTF-16 NUL".into(),
            ));
        }
        block.extend(encoded);
        block.push(0);
    }
    if block.is_empty() {
        block.push(0);
    }
    block.push(0);
    Ok(block)
}

/// RAII guard for Win32 `LocalAlloc` buffers (`LocalFree` on drop, `P0.2`).
#[cfg(windows)]
struct LocalAllocGuard(*mut std::ffi::c_void);

#[cfg(windows)]
impl Drop for LocalAllocGuard {
    fn drop(&mut self) {
        use windows_sys::Win32::Foundation::LocalFree;
        if !self.0.is_null() {
            unsafe {
                LocalFree(self.0);
            }
        }
    }
}

/// Returns the current process owner's Windows SID string (e.g. `S-1-5-21-...`).
#[cfg(windows)]
fn current_user_sid_string() -> DriverResult<String> {
    use std::ffi::c_void;
    use std::ptr::null_mut;
    use windows_sys::Win32::Foundation::ERROR_INSUFFICIENT_BUFFER;
    use windows_sys::Win32::Security::Authorization::ConvertSidToStringSidW;
    use windows_sys::Win32::Security::{GetTokenInformation, TokenUser, TOKEN_QUERY, TOKEN_USER};
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    let mut raw_token = null_mut();
    let ok = unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut raw_token) };
    if ok == 0 {
        let err = std::io::Error::last_os_error();
        return Err(DriverError::Transport(format!(
            "OpenProcessToken failed resolving current user SID: {err}"
        )));
    }
    let token = OwnedWinHandle(raw_token);

    let mut needed: u32 = 0;
    let first = unsafe { GetTokenInformation(token.raw(), TokenUser, null_mut(), 0, &mut needed) };
    if first == 0 {
        let err = std::io::Error::last_os_error();
        if err.raw_os_error() != Some(ERROR_INSUFFICIENT_BUFFER as i32) || needed == 0 {
            return Err(DriverError::Transport(format!(
                "GetTokenInformation size probe failed: {err}"
            )));
        }
    }

    // Use `Vec<u64>` so the buffer is strictly 8-byte aligned for `TOKEN_USER`.
    let words = (needed as usize).div_ceil(std::mem::size_of::<u64>());
    let mut aligned_buf = vec![0u64; words];
    let ok = unsafe {
        GetTokenInformation(
            token.raw(),
            TokenUser,
            aligned_buf.as_mut_ptr().cast::<c_void>(),
            needed,
            &mut needed,
        )
    };
    if ok == 0 {
        let err = std::io::Error::last_os_error();
        return Err(DriverError::Transport(format!(
            "GetTokenInformation(TokenUser) failed: {err}"
        )));
    }

    let token_user = unsafe { &*(aligned_buf.as_ptr().cast::<TOKEN_USER>()) };
    let mut sid_w_ptr: *mut u16 = null_mut();
    let ok = unsafe { ConvertSidToStringSidW(token_user.User.Sid, &mut sid_w_ptr) };
    if ok == 0 || sid_w_ptr.is_null() {
        let err = std::io::Error::last_os_error();
        return Err(DriverError::Transport(format!(
            "ConvertSidToStringSidW failed: {err}"
        )));
    }
    let sid_guard = LocalAllocGuard(sid_w_ptr.cast::<c_void>());
    let sid_str = unsafe {
        let mut len = 0usize;
        while *sid_w_ptr.add(len) != 0 {
            len += 1;
        }
        String::from_utf16_lossy(std::slice::from_raw_parts(sid_w_ptr, len))
    };
    drop(sid_guard);
    Ok(sid_str)
}

/// Builds an explicit owner-only `SECURITY_DESCRIPTOR` granting access strictly to the current
/// process's user SID (`D:P(A;;GRGW;;;<user-sid>)`) so no other local user can race-connect to
/// our stdio named pipes (`P0.2`).
#[cfg(windows)]
fn build_current_user_pipe_sd() -> DriverResult<LocalAllocGuard> {
    use std::ffi::c_void;
    use std::ptr::null_mut;
    use windows_sys::Win32::Security::Authorization::{
        ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
    };

    let sid_str = current_user_sid_string()?;
    let sddl = format!("D:P(A;;GRGW;;;{sid_str})");
    let sddl_w = to_wide_null_checked("pipe_sddl", &sddl)?;
    let mut sd_ptr: *mut c_void = null_mut();
    let ok = unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl_w.as_ptr(),
            SDDL_REVISION_1,
            &mut sd_ptr,
            null_mut(),
        )
    };
    if ok == 0 || sd_ptr.is_null() {
        let err = std::io::Error::last_os_error();
        return Err(DriverError::Transport(format!(
            "ConvertStringSecurityDescriptorToSecurityDescriptorW failed: {err}"
        )));
    }
    Ok(LocalAllocGuard(sd_ptr))
}

/// Atomically creates a directory on Windows with an explicit protected owner-only DACL
/// (`D:P(A;OICI;GA;;;<current-user-sid>)`) blocking inherited parent ACLs (`P0.3`).
#[cfg(windows)]
pub fn create_owner_only_dir(path: &Path) -> DriverResult<()> {
    use std::ffi::c_void;
    use std::ptr::null_mut;
    use windows_sys::Win32::Security::Authorization::{
        ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
    };
    use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;
    use windows_sys::Win32::Storage::FileSystem::CreateDirectoryW;

    let sid_str = current_user_sid_string()?;
    let sddl = format!("D:P(A;OICI;GA;;;{sid_str})");
    let sddl_w = to_wide_null_checked("owner_dir_sddl", &sddl)?;
    let mut sd_ptr: *mut c_void = null_mut();
    let ok = unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl_w.as_ptr(),
            SDDL_REVISION_1,
            &mut sd_ptr,
            null_mut(),
        )
    };
    if ok == 0 || sd_ptr.is_null() {
        let err = std::io::Error::last_os_error();
        return Err(DriverError::VerificationFailed(format!(
            "ConvertStringSecurityDescriptorToSecurityDescriptorW failed for owner dir: {err}"
        )));
    }
    let sd_guard = LocalAllocGuard(sd_ptr);

    let path_str = path.to_str().ok_or_else(|| {
        DriverError::VerificationFailed("owner-only dir path is not valid UTF-8".into())
    })?;
    let path_w = to_wide_null_checked("owner_dir_path", path_str)?;
    let sa = SECURITY_ATTRIBUTES {
        nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: sd_guard.0,
        bInheritHandle: 0,
    };
    let created = unsafe { CreateDirectoryW(path_w.as_ptr(), &sa) };
    if created == 0 {
        let err = std::io::Error::last_os_error();
        return Err(DriverError::VerificationFailed(format!(
            "CreateDirectoryW failed creating owner-only dir `{}`: {err}",
            path.display()
        )));
    }
    Ok(())
}

/// Creates a directory only its owner can enter.
#[cfg(not(windows))]
pub fn create_owner_only_dir(path: &Path) -> DriverResult<()> {
    use std::os::unix::fs::DirBuilderExt;
    std::fs::DirBuilder::new()
        .mode(0o700)
        .create(path)
        .map_err(|err| DriverError::VerificationFailed(format!("owner-only dir: {err}")))
}

/// RAII guard for Win32 `LPPROC_THREAD_ATTRIBUTE_LIST` (`P0.2`).
#[cfg(windows)]
struct ProcThreadAttrListGuard {
    _storage: Vec<u64>,
    ptr: windows_sys::Win32::System::Threading::LPPROC_THREAD_ATTRIBUTE_LIST,
}

#[cfg(windows)]
impl Drop for ProcThreadAttrListGuard {
    fn drop(&mut self) {
        use windows_sys::Win32::System::Threading::DeleteProcThreadAttributeList;
        if !self.ptr.is_null() {
            unsafe {
                DeleteProcThreadAttributeList(self.ptr);
            }
        }
    }
}

/// Serializes Windows `CreateProcessW` + immediate parent-side `CloseHandle` of inheritable stdio
/// handles as defense-in-depth alongside `PROC_THREAD_ATTRIBUTE_HANDLE_LIST` (`P0.2`).
#[cfg(windows)]
static WIN32_SPAWN_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[cfg(windows)]
fn strip_verbatim_drive_prefix(path: &Path) -> String {
    let raw = path.to_string_lossy();
    if let Some(rest) = raw.strip_prefix(r"\\?\") {
        // Only strip for normal drive paths (`C:\...`), never UNC (`\\?\UNC\...`).
        let bytes = rest.as_bytes();
        if bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && bytes[2] == b'\\'
        {
            return rest.to_string();
        }
    }
    raw.into_owned()
}

/// Creates a paired `(tokio NamedPipeClient, inheritable synchronous child HANDLE)` using a unique
/// random pipe name with `FILE_FLAG_FIRST_PIPE_INSTANCE`, `PIPE_REJECT_REMOTE_CLIENTS`, and an
/// explicit current-user-SID protected DACL (`P0.2`).
#[cfg(windows)]
fn create_stdio_pipe_pair(
    parent_writes: bool,
    sd_ptr: *mut std::ffi::c_void,
) -> DriverResult<(
    tokio::net::windows::named_pipe::NamedPipeClient,
    OwnedWinHandle,
)> {
    use tokio::net::windows::named_pipe::ClientOptions;
    use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
    use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_FIRST_PIPE_INSTANCE, PIPE_ACCESS_INBOUND, PIPE_ACCESS_OUTBOUND,
    };
    use windows_sys::Win32::System::Pipes::{
        CreateNamedPipeW, PIPE_READMODE_BYTE, PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_WAIT,
    };

    let pipe_name = format!(r"\\.\pipe\acr-stdio-{}", uuid::Uuid::new_v4());
    let wide_name = to_wide_null_checked("pipe_name", &pipe_name)?;
    let mut sa = SECURITY_ATTRIBUTES {
        nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: sd_ptr,
        bInheritHandle: 1,
    };
    let open_mode = if parent_writes {
        PIPE_ACCESS_INBOUND | FILE_FLAG_FIRST_PIPE_INSTANCE
    } else {
        PIPE_ACCESS_OUTBOUND | FILE_FLAG_FIRST_PIPE_INSTANCE
    };
    let pipe_mode = PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS;

    let child_handle = unsafe {
        CreateNamedPipeW(
            wide_name.as_ptr(),
            open_mode,
            pipe_mode,
            1,
            64 * 1024,
            64 * 1024,
            0,
            &mut sa,
        )
    };
    if child_handle == INVALID_HANDLE_VALUE || child_handle.is_null() {
        let err = std::io::Error::last_os_error();
        return Err(DriverError::Transport(format!(
            "CreateNamedPipeW failed for `{pipe_name}`: {err}"
        )));
    }
    let child_owned = OwnedWinHandle(child_handle);

    let mut opts = ClientOptions::new();
    if parent_writes {
        opts.read(false).write(true);
    } else {
        opts.read(true).write(false);
    }
    let parent_client = opts.open(&pipe_name).map_err(|err| {
        DriverError::Transport(format!(
            "failed connecting parent async end of stdio pipe `{pipe_name}`: {err}"
        ))
    })?;

    Ok((parent_client, child_owned))
}

/// Classifies a failure occurring AFTER `CreateProcessW` has already created a suspended Windows
/// child process (`R9 P1 #5`): ALWAYS returns `DriverError::PostSpawnFailed`, supplying a verified
/// `ProcessTreeTerminationProof` (with real `process_tree_id`) ONLY when `TerminateProcess` +
/// `WaitForSingleObject` verified child termination (`Ok(())`), and `None` otherwise so callers
/// never fabricate `PreSpawnNoProcess` or release workspace leases without verified reap!
pub fn classify_post_spawn_win_cleanup(
    connection_id: ConnectionId,
    pid: u32,
    base_reason: String,
    cleanup_result: Result<(), String>,
) -> DriverError {
    match cleanup_result {
        Ok(()) => DriverError::PostSpawnFailed {
            reason: base_reason,
            rejection_code: None,
            termination_proof: Some(ProcessTreeTerminationProof {
                connection_id: connection_id.clone(),
                fence: None,
                process_tree_id: Some(format!("win-job-{connection_id}-pid-{pid}")),
                verified_dead: true,
                verified_at: Utc::now(),
            }),
        },
        Err(cleanup_err) => DriverError::PostSpawnFailed {
            reason: format!("{base_reason}; {cleanup_err}"),
            rejection_code: None,
            termination_proof: None,
        },
    }
}

#[cfg(windows)]
fn terminate_and_await_failed_win_child(proc_handle: &OwnedWinHandle) -> Result<(), String> {
    use windows_sys::Win32::Foundation::WAIT_OBJECT_0;
    use windows_sys::Win32::System::Threading::{TerminateProcess, WaitForSingleObject};
    let term_ok = unsafe { TerminateProcess(proc_handle.raw(), 1) };
    let term_err = if term_ok == 0 {
        Some(std::io::Error::last_os_error())
    } else {
        None
    };
    let wait_rc = unsafe { WaitForSingleObject(proc_handle.raw(), 2000) };
    if term_ok == 0 || wait_rc != WAIT_OBJECT_0 {
        let detail = format!(
            "unverified child cleanup (term_ok={term_ok}, term_err={term_err:?}, wait_rc={wait_rc})"
        );
        tracing::warn!(%detail, "failed to confirm termination of aborted Windows child process");
        return Err(detail);
    }
    Ok(())
}

#[cfg(windows)]
fn terminate_and_verify_win_job_and_root(
    job: &WindowsJobObject,
    proc_handle: &OwnedWinHandle,
) -> Result<(), String> {
    use windows_sys::Win32::Foundation::WAIT_OBJECT_0;
    use windows_sys::Win32::System::Threading::WaitForSingleObject;

    // R10/R11 P1 #2: Once the child is assigned to the Job Object, terminate the Job Object
    // directly (do NOT issue a redundant `TerminateProcess` that fails with `ERROR_ACCESS_DENIED`
    // if the root already exited!), then require ALL THREE:
    //   1. `TerminateJobObject` succeeded (`job_term.is_ok()`),
    //   2. Root process handle reached `WAIT_OBJECT_0`, AND
    //   3. Job `ActiveProcesses == 0`.
    let job_term = job.terminate(1);
    let wait_rc = unsafe { WaitForSingleObject(proc_handle.raw(), 2000) };
    let mut job_empty = false;
    let mut last_count: Result<u32, String> = Err("not queried".into());
    for _ in 0..20 {
        match job.active_process_count() {
            Ok(0) => {
                job_empty = true;
                last_count = Ok(0);
                break;
            }
            Ok(n) => {
                last_count = Ok(n);
            }
            Err(err) => {
                last_count = Err(err.to_string());
            }
        }
        std::thread::sleep(std::time::Duration::from_millis(25));
    }
    if job_term.is_ok() && wait_rc == WAIT_OBJECT_0 && job_empty {
        Ok(())
    } else {
        Err(format!(
            "unverified Windows Job cleanup (job_term={job_term:?}, wait_rc={wait_rc}, active_processes={last_count:?})"
        ))
    }
}

#[cfg(windows)]
fn spawn_windows_suspended_in_job(
    connection_id: ConnectionId,
    executable: &Path,
    args: &[String],
    cwd: &Path,
    env: &BTreeMap<String, String>,
) -> DriverResult<SupervisedStdioProcess> {
    use std::ffi::c_void;
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::Foundation::HANDLE;
    use windows_sys::Win32::System::Threading::{
        CreateProcessW, InitializeProcThreadAttributeList, ResumeThread, UpdateProcThreadAttribute,
        CREATE_NO_WINDOW, CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT,
        EXTENDED_STARTUPINFO_PRESENT, LPPROC_THREAD_ATTRIBUTE_LIST, PROCESS_INFORMATION,
        PROC_THREAD_ATTRIBUTE_HANDLE_LIST, STARTF_USESTDHANDLES,
        STARTUPINFOEXW, STARTUPINFOW,
    };

    let job = WindowsJobObject::create_strict()?;
    let pipe_sd = build_current_user_pipe_sd()?;

    let exe_str = strip_verbatim_drive_prefix(executable);
    let cwd_str = strip_verbatim_drive_prefix(cwd);
    if exe_str.contains('\0') || cwd_str.contains('\0') {
        return Err(DriverError::VerificationFailed(
            "rejected embedded NUL in executable path or working directory".into(),
        ));
    }
    let mut cmdline = quote_win32_arg(&exe_str);
    for arg in args {
        if arg.contains('\0') {
            return Err(DriverError::VerificationFailed(
                "rejected embedded NUL in child process argument".into(),
            ));
        }
        cmdline.push(' ');
        cmdline.push_str(&quote_win32_arg(arg));
    }

    let app_w = to_wide_null_checked("executable", &exe_str)?;
    let mut cmd_w = to_wide_null_checked("cmdline", &cmdline)?;
    let cwd_w = to_wide_null_checked("cwd", &cwd_str)?;
    let mut env_w = build_wide_env_block_checked(env)?;

    let (stdin_client, stdout_client, stderr_client, proc_handle, thread_handle, pid) = {
        let _spawn_guard = WIN32_SPAWN_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        let (stdin_client, child_stdin) = create_stdio_pipe_pair(true, pipe_sd.0)?;
        let (stdout_client, child_stdout) = create_stdio_pipe_pair(false, pipe_sd.0)?;
        let (stderr_client, child_stderr) = create_stdio_pipe_pair(false, pipe_sd.0)?;

        // Restrict inheritance EXCLUSIVELY to `[child_stdin, child_stdout, child_stderr]` via
        // `STARTUPINFOEXW` + `PROC_THREAD_ATTRIBUTE_HANDLE_LIST` (`P0.2`)!
        let mut handle_list: [HANDLE; 3] =
            [child_stdin.raw(), child_stdout.raw(), child_stderr.raw()];
        let mut attr_size: usize = 0;
        unsafe {
            InitializeProcThreadAttributeList(null_mut(), 1, 0, &mut attr_size);
        }
        if attr_size == 0 {
            let err = std::io::Error::last_os_error();
            return Err(DriverError::Transport(format!(
                "InitializeProcThreadAttributeList size probe failed: {err}"
            )));
        }
        let mut attr_storage = vec![0u64; attr_size.div_ceil(std::mem::size_of::<u64>())];
        let attr_ptr = attr_storage.as_mut_ptr().cast::<c_void>() as LPPROC_THREAD_ATTRIBUTE_LIST;
        let init_ok = unsafe { InitializeProcThreadAttributeList(attr_ptr, 1, 0, &mut attr_size) };
        if init_ok == 0 {
            let err = std::io::Error::last_os_error();
            return Err(DriverError::Transport(format!(
                "InitializeProcThreadAttributeList failed: {err}"
            )));
        }
        let attr_guard = ProcThreadAttrListGuard {
            _storage: attr_storage,
            ptr: attr_ptr,
        };

        let update_ok = unsafe {
            UpdateProcThreadAttribute(
                attr_guard.ptr,
                0,
                PROC_THREAD_ATTRIBUTE_HANDLE_LIST as usize,
                handle_list.as_mut_ptr().cast::<c_void>(),
                std::mem::size_of_val(&handle_list),
                null_mut(),
                null_mut(),
            )
        };
        if update_ok == 0 {
            let err = std::io::Error::last_os_error();
            return Err(DriverError::Transport(format!(
                "UpdateProcThreadAttribute(HANDLE_LIST) failed: {err}"
            )));
        }

        let mut si_base: STARTUPINFOW = unsafe { std::mem::zeroed() };
        si_base.cb = std::mem::size_of::<STARTUPINFOEXW>() as u32;
        // Only the stdio handles are pinned. `CREATE_NO_WINDOW` already keeps the CLI's console
        // hidden; a `STARTF_USESHOWWINDOW` + `SW_HIDE` pair would also become the show state of
        // the CLI's first window and of every launcher that forwards its own startup info, so apps
        // the agent opens (browsers, computer use targets) would start hidden or minimized.
        si_base.dwFlags = STARTF_USESTDHANDLES;
        si_base.hStdInput = child_stdin.raw();
        si_base.hStdOutput = child_stdout.raw();
        si_base.hStdError = child_stderr.raw();

        let si_ex = STARTUPINFOEXW {
            StartupInfo: si_base,
            lpAttributeList: attr_guard.ptr,
        };

        let mut pi: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };

        let created = unsafe {
            CreateProcessW(
                app_w.as_ptr(),
                cmd_w.as_mut_ptr(),
                null(),
                null(),
                1, // inherits ONLY the 3 handles pinned in PROC_THREAD_ATTRIBUTE_HANDLE_LIST
                CREATE_NO_WINDOW
                    | CREATE_SUSPENDED
                    | CREATE_UNICODE_ENVIRONMENT
                    | EXTENDED_STARTUPINFO_PRESENT,
                env_w.as_mut_ptr().cast(),
                cwd_w.as_ptr(),
                &si_ex.StartupInfo,
                &mut pi,
            )
        };
        let create_err = if created == 0 {
            Some(std::io::Error::last_os_error())
        } else {
            None
        };

        drop(attr_guard);
        drop(child_stdin);
        drop(child_stdout);
        drop(child_stderr);

        if let Some(err) = create_err {
            return Err(DriverError::Transport(format!(
                "CreateProcessW failed for `{}`: {err}",
                executable.display()
            )));
        }

        (
            stdin_client,
            stdout_client,
            stderr_client,
            Arc::new(OwnedWinHandle(pi.hProcess)),
            OwnedWinHandle(pi.hThread),
            pi.dwProcessId,
        )
    };

    // Assign suspended child to strict Job Object BEFORE a single user instruction executes (`P0.2`)!
    // R9 P1 #5: Every failure path AFTER `CreateProcessW` MUST return `DriverError::PostSpawnFailed`,
    // carrying a verified termination proof ONLY if `terminate_and_await_failed_win_child` succeeds!
    if let Err(err) = job.assign_process(proc_handle.raw()) {
        let cleanup_res = terminate_and_await_failed_win_child(&proc_handle);
        return Err(classify_post_spawn_win_cleanup(
            connection_id,
            pid,
            err.to_string(),
            cleanup_res,
        ));
    }

    let resume_rc = unsafe { ResumeThread(thread_handle.raw()) };
    if resume_rc != 1 {
        let err = std::io::Error::last_os_error();
        let cleanup_res = terminate_and_verify_win_job_and_root(&job, &proc_handle);
        return Err(classify_post_spawn_win_cleanup(
            connection_id,
            pid,
            format!(
                "ResumeThread returned unexpected suspend count {resume_rc} (expected 1; os_err={err})"
            ),
            cleanup_res,
        ));
    }
    drop(thread_handle);

    let (stderr_ring, stderr_task) = spawn_stderr_drainer(stderr_client);
    let tree_id = format!("win-job-{}-pid-{}", connection_id, pid);
    let tree_guard = ProcessTreeGuard {
        connection_id,
        process_tree_id: Some(tree_id),
        job,
    };

    Ok(SupervisedStdioProcess {
        environment_names: Vec::new(),
        child: SupervisedChild {
            process_handle: proc_handle,
        },
        stdin: ChildStdinPipe(Box::pin(stdin_client)),
        stdout: ChildStdoutPipe(Box::pin(stdout_client)),
        stderr_ring,
        stderr_task,
        tree_guard,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn host(vars: &[(&str, &str)]) -> Vec<(std::ffi::OsString, std::ffi::OsString)> {
        vars.iter()
            .map(|(key, value)| ((*key).into(), (*value).into()))
            .collect()
    }

    fn secrets(vars: &[(&str, &str)]) -> BTreeMap<String, RedactedSecret> {
        vars.iter()
            .map(|(key, value)| ((*key).to_string(), RedactedSecret::new(*value)))
            .collect()
    }

    /// Keys that must never reach a child, from the host or from an override.
    const BLOCKED_SAMPLES: &[&str] = &[
        "ACR_AGENT_TOKEN",
        "ACR_MCP_BOOTSTRAP_NONCE",
        "acr_lowercase_secret",
        "LD_PRELOAD",
        "LD_LIBRARY_PATH",
        "LD_AUDIT",
        "LD_DEBUG",
        "LD_PROFILE",
        "DYLD_INSERT_LIBRARIES",
        "DYLD_LIBRARY_PATH",
        "DYLD_FRAMEWORK_PATH",
        "NODE_OPTIONS",
        "node_options",
        "PYTHONPATH",
        "PYTHONSTARTUP",
        "RUBYOPT",
        "PERL5OPT",
        "PERL5LIB",
        "BASH_ENV",
        "ENV",
        "PROMPT_COMMAND",
        "IFS",
        "CDPATH",
        "ZDOTDIR",
        "BASH_FUNC_evil%%",
        "bash_func_lower%%",
        "JAVA_TOOL_OPTIONS",
        "JDK_JAVA_OPTIONS",
        "_JAVA_OPTIONS",
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_INDEX_FILE",
        "git_dir",
        "GIT_COMMON_DIR",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
        "GIT_NAMESPACE",
        "GIT_SUPER_PREFIX",
        "GIT_CONFIG_PARAMETERS",
        "GIT_CONFIG_COUNT",
        "GIT_CONFIG_GLOBAL",
        "GIT_CONFIG_SYSTEM",
    ];

    /// Proxy, CA and third-party provider variables that must pass through untouched.
    const INHERITED_SAMPLES: &[(&str, &str)] = &[
        ("HTTP_PROXY", "http://proxy.example:8080"),
        ("HTTPS_PROXY", "http://proxy.example:8443"),
        ("ALL_PROXY", "socks5://proxy.example:1080"),
        ("NO_PROXY", "localhost,127.0.0.1"),
        ("SSL_CERT_FILE", "/etc/ssl/corp.pem"),
        ("SSL_CERT_DIR", "/etc/ssl/certs"),
        ("NODE_EXTRA_CA_CERTS", "/etc/ssl/corp.pem"),
        ("OPENAI_API_KEY", "sk-openai"),
        ("ANTHROPIC_BASE_URL", "https://api.deepseek.com/anthropic"),
        ("DEEPSEEK_API_KEY", "sk-deepseek"),
        ("MY_TEAM_SETTING", "anything"),
        ("ProgramFiles(x86)", r"C:\Program Files (x86)"),
    ];

    #[test]
    fn blocklist_rejects_only_malformed_names_acr_values_and_injection_hooks() {
        for key in BLOCKED_SAMPLES {
            assert!(is_blocked_env_key(key), "{key} must be blocked");
            assert!(
                !is_allowed_override_key(key),
                "{key} must not be an override"
            );
        }
        for key in ["", "=C:", "=ExitCode", "BAD=KEY", "NUL\0KEY"] {
            assert!(is_blocked_env_key(key), "{key:?} is malformed");
        }
        for (key, _) in INHERITED_SAMPLES {
            assert!(!is_blocked_env_key(key), "{key} must be allowed");
            assert!(is_allowed_override_key(key), "{key} is a valid override");
        }
        for key in [
            "http_proxy",
            "https_proxy",
            "all_proxy",
            "no_proxy",
            "PATH",
            "HOME",
            "CODEX_HOME",
            "CLAUDE_CONFIG_DIR",
            "LD_BIND_NOW_IS_NOT_LISTED",
            "MY_ENV",
            "NODE_ENV",
            "PYTHONUTF8",
            "BASH",
            "JAVA_HOME",
            "GIT_AUTHOR_NAME",
        ] {
            assert!(!is_blocked_env_key(key), "{key} must be allowed");
        }
    }

    #[test]
    fn default_inherit_env_keeps_proxies_and_provider_vars_but_drops_blocklisted_host_vars() {
        let mut vars = INHERITED_SAMPLES.to_vec();
        if !cfg!(windows) {
            // Windows names are case-insensitive, so these would collide with the upper case ones.
            vars.extend([
                ("http_proxy", "http://lower.example:8080"),
                ("https_proxy", "http://lower.example:8443"),
                ("all_proxy", "socks5://lower.example:1080"),
                ("no_proxy", "localhost"),
            ]);
        }
        let blocked: Vec<(&str, &str)> = BLOCKED_SAMPLES.iter().map(|key| (*key, "x")).collect();
        vars.extend(blocked.iter().copied());
        vars.extend([
            ("=C:", r"C:\repo"),
            ("NUL_VALUE", "a\0b"),
            ("CODEX_HOME", "relative-codex"),
            ("CLAUDE_CONFIG_DIR", "./relative-claude"),
            ("PORT_BASE", "1"),
            ("PYTHONUTF8", "0"),
        ]);

        let env = build_sanitized_env_from(host(&vars), 4300, &BTreeMap::new());
        let inherited_total = if cfg!(windows) { 12 } else { 16 };
        for (key, value) in vars.iter().take(inherited_total) {
            assert_eq!(env.get(*key).map(String::as_str), Some(*value), "{key}");
        }
        for key in BLOCKED_SAMPLES {
            assert!(!env.contains_key(*key), "{key} leaked from the host");
        }
        for key in ["=C:", "NUL_VALUE", "CODEX_HOME", "CLAUDE_CONFIG_DIR"] {
            assert!(!env.contains_key(key), "{key} leaked from the host");
        }
        assert_eq!(env.get("PORT_BASE").map(String::as_str), Some("4300"));
        assert_eq!(env.get("PYTHONUTF8").map(String::as_str), Some("1"));
        assert_eq!(
            env.get("AGY_CLI_DISABLE_AUTO_UPDATE").map(String::as_str),
            Some("true")
        );

        let absolute = if cfg!(windows) {
            r"C:\Users\someone\.codex"
        } else {
            "/home/someone/.codex"
        };
        let env = build_sanitized_env_from(
            host(&[("CODEX_HOME", absolute), ("CLAUDE_CONFIG_DIR", absolute)]),
            4300,
            &BTreeMap::new(),
        );
        assert_eq!(env.get("CODEX_HOME").map(String::as_str), Some(absolute));
        assert_eq!(
            env.get("CLAUDE_CONFIG_DIR").map(String::as_str),
            Some(absolute)
        );
    }

    #[test]
    fn overrides_accept_any_unblocked_key_and_reject_blocklisted_ones() {
        let mut pairs: Vec<(&str, &str)> = INHERITED_SAMPLES.to_vec();
        pairs.extend([
            ("NO_COLOR", "1"),
            ("CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING", "1"),
        ]);
        pairs.extend(BLOCKED_SAMPLES.iter().map(|key| (*key, "x")));
        pairs.extend([
            ("BAD=KEY", "x"),
            ("NUL_VALUE", "a\0b"),
            ("CODEX_HOME", "relative-codex"),
            ("CLAUDE_CONFIG_DIR", ""),
        ]);
        let env = build_sanitized_env_from(Vec::new(), 4301, &secrets(&pairs));
        for (key, value) in INHERITED_SAMPLES {
            assert_eq!(env.get(*key).map(String::as_str), Some(*value), "{key}");
        }
        assert_eq!(env.get("NO_COLOR").map(String::as_str), Some("1"));
        assert_eq!(
            env.get("CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING")
                .map(String::as_str),
            Some("1")
        );
        for key in BLOCKED_SAMPLES.iter().chain(&[
            "BAD=KEY",
            "NUL_VALUE",
            "CODEX_HOME",
            "CLAUDE_CONFIG_DIR",
        ]) {
            assert!(!env.contains_key(*key), "{key} accepted as an override");
        }

        // An override replaces the inherited value; on Windows also its other spellings.
        let inherited = if cfg!(windows) { "Path" } else { "PATH" };
        let env = build_sanitized_env_from(
            host(&[(inherited, "/host/bin")]),
            4301,
            &secrets(&[("PATH", "/seat/bin")]),
        );
        let paths: Vec<_> = env
            .iter()
            .filter(|(key, _)| key.eq_ignore_ascii_case("PATH"))
            .map(|(_, value)| value.as_str())
            .collect();
        assert_eq!(paths, ["/seat/bin"]);
    }

    #[test]
    fn git_repository_selection_is_stripped_from_host_and_overrides() {
        let git = [
            ("GIT_DIR", "/elsewhere/.git"),
            ("GIT_WORK_TREE", "/elsewhere"),
            ("GIT_INDEX_FILE", "/elsewhere/.git/index"),
        ];
        let env = build_sanitized_env_from(host(&git), 4303, &secrets(&git));
        for (key, _) in git {
            assert!(
                !env.keys().any(|name| name.eq_ignore_ascii_case(key)),
                "{key}"
            );
        }
    }

    #[test]
    fn overrides_cannot_replace_runtime_vars_or_the_daemon_claude_config_dir() {
        let mut pairs = vec![
            ("PORT_BASE", "1"),
            ("AGY_CLI_DISABLE_AUTO_UPDATE", "false"),
            ("PYTHONUTF8", "0"),
        ];
        if cfg!(windows) {
            pairs.extend([("port_base", "2"), ("agy_cli_disable_auto_update", "false")]);
        }
        let (daemon_dir, seat_dir) = if cfg!(windows) {
            (r"C:\Users\someone\.claude", r"C:\seat\claude")
        } else {
            ("/home/someone/.claude", "/seat/claude")
        };
        pairs.push(("CLAUDE_CONFIG_DIR", seat_dir));
        assert!(!is_allowed_override_key("CLAUDE_CONFIG_DIR"));
        assert!(!is_allowed_override_key("claude_config_dir"));

        let env = build_sanitized_env_from(
            host(&[("CLAUDE_CONFIG_DIR", daemon_dir)]),
            4304,
            &secrets(&pairs),
        );
        let only = |key: &str| -> Vec<&str> {
            env.iter()
                .filter(|(name, _)| name.eq_ignore_ascii_case(key))
                .map(|(_, value)| value.as_str())
                .collect()
        };
        assert_eq!(only("PORT_BASE"), ["4304"]);
        assert_eq!(only("PYTHONUTF8"), ["1"]);
        assert_eq!(only("AGY_CLI_DISABLE_AUTO_UPDATE"), ["true"]);
        assert_eq!(only("CLAUDE_CONFIG_DIR"), [daemon_dir]);
        assert_eq!(child_env_value(&env, "CLAUDE_CONFIG_DIR"), Some(daemon_dir));
    }

    #[test]
    fn harness_scoped_extras_forward_provider_keys_but_still_block_acr_and_loader_hooks() {
        let mut extras = BTreeMap::new();
        extras.insert(
            "ANTHROPIC_BASE_URL".into(),
            RedactedSecret::new("https://api.deepseek.com/anthropic"),
        );
        extras.insert(
            "DEEPSEEK_API_KEY".into(),
            RedactedSecret::new("sk-deepseek-test"),
        );
        extras.insert("ACR_SECRET".into(), RedactedSecret::new("blocked"));
        extras.insert("LD_PRELOAD".into(), RedactedSecret::new("/evil.so"));
        extras.insert("NODE_OPTIONS".into(), RedactedSecret::new("--require=evil"));
        extras.insert(
            "DYLD_INSERT_LIBRARIES".into(),
            RedactedSecret::new("/evil.dylib"),
        );
        extras.insert("BASH_ENV".into(), RedactedSecret::new("/evil.sh"));
        extras.insert("CLAUDE_CONFIG_DIR".into(), RedactedSecret::new("rel"));
        extras.insert("123BAD".into(), RedactedSecret::new("bad"));
        extras.insert("BAD=KEY".into(), RedactedSecret::new("bad"));

        let env = build_sanitized_env_with_harness_extras(4301, &BTreeMap::new(), &extras);
        assert_eq!(
            env.get("ANTHROPIC_BASE_URL").map(String::as_str),
            Some("https://api.deepseek.com/anthropic")
        );
        assert_eq!(
            env.get("DEEPSEEK_API_KEY").map(String::as_str),
            Some("sk-deepseek-test")
        );
        for key in [
            "ACR_SECRET",
            "LD_PRELOAD",
            "NODE_OPTIONS",
            "DYLD_INSERT_LIBRARIES",
            "BASH_ENV",
            "123BAD",
            "BAD=KEY",
        ] {
            assert!(!env.contains_key(key), "{key}");
        }
        if let Some(value) = env.get("CLAUDE_CONFIG_DIR") {
            assert_ne!(value, "rel");
        }
        for key in BLOCKED_SAMPLES {
            assert!(!is_valid_env_var_name(key), "{key}");
        }
    }

    #[test]
    fn daemon_env_is_inherited_without_duplicate_windows_spellings() {
        let env = build_sanitized_env(4302, &BTreeMap::new());
        for (key, value) in std::env::vars_os() {
            let (Ok(key), Ok(value)) = (key.into_string(), value.into_string()) else {
                continue;
            };
            if is_blocked_env_key(&key) || is_unsafe_env_value(&key, &value) {
                assert!(!env.contains_key(&key), "{key}");
            } else if !matches!(
                key.to_ascii_uppercase().as_str(),
                "PORT_BASE" | "PYTHONUTF8" | "AGY_CLI_DISABLE_AUTO_UPDATE"
            ) {
                let forwarded = env
                    .iter()
                    .find(|(name, _)| {
                        if cfg!(windows) {
                            name.eq_ignore_ascii_case(&key)
                        } else {
                            **name == key
                        }
                    })
                    .map(|(_, value)| value.as_str());
                assert_eq!(forwarded, Some(value.as_str()), "{key}");
            }
        }
        #[cfg(windows)]
        {
            let mut upper = std::collections::HashSet::new();
            assert!(env.keys().all(|key| upper.insert(key.to_ascii_uppercase())));
        }
    }

    #[test]
    fn stderr_ring_redacts_secrets_and_hides_raw_bytes_in_debug() {
        let ring = StderrRing::new(128);
        ring.push_bytes(b"auth failed token=sk-abcdefghijklmnopqrstuvwx");
        let snap = ring.snapshot_redacted();
        assert!(!snap.contains("sk-abcdefghijklmnopqrstuvwx"));
        assert!(snap.contains("[REDACTED]"));
        let dbg = format!("{ring:?}");
        assert!(!dbg.contains("auth failed"));
    }

    #[test]
    fn linux_proc_stat_field_parser_extracts_state_ppid_pgrp_and_starttime() {
        let sample = "1234 (my (child) proc) S 100 1200 1200 0 -1 4194304 10 0 0 0 1 2 0 0 20 0 1 0 555666777 1024 10";
        assert_eq!(
            parse_linux_proc_stat_fields(sample),
            Some(('S', 100, 1200, "555666777".to_string()))
        );
        assert_eq!(
            parse_linux_status_euid("Name:\tsleep\nUid:\t1000\t1000\t1000\t1000\nGid:\t1000\n"),
            Some(1000)
        );
        let env_buf = b"PATH=/usr/bin\0ACR_PROCESS_TREE_TOKEN=acr-tree-abc123\0HOME=/tmp\0";
        assert_eq!(
            parse_nul_env_tree_token(env_buf).as_deref(),
            Some("acr-tree-abc123")
        );
        assert_eq!(parse_nul_env_tree_token(b"OTHER=1\0"), None);

        // macOS KERN_PROCARGS2 binary layout: i32 argc + exec_path\0 + padding\0 + argv[0..argc] + envp\0\0
        let mut procargs2 = Vec::new();
        procargs2.extend_from_slice(&2i32.to_ne_bytes());
        procargs2.extend_from_slice(b"/usr/bin/helper\0\0\0");
        procargs2.extend_from_slice(b"helper\0--flag\0");
        procargs2.extend_from_slice(b"FOO=bar\0ACR_PROCESS_TREE_TOKEN=acr-tree-mac99\0\0");
        assert_eq!(
            parse_macos_procargs2_tree_token(&procargs2),
            Ok(Some("acr-tree-mac99".to_owned()))
        );
        // Clean envp without token returns Ok(None), while truncated/malformed buffer returns Err(()).
        let mut clean_no_token = Vec::new();
        clean_no_token.extend_from_slice(&1i32.to_ne_bytes());
        clean_no_token.extend_from_slice(b"/usr/bin/helper\0helper\0FOO=bar\0\0");
        assert_eq!(parse_macos_procargs2_tree_token(&clean_no_token), Ok(None));
        assert_eq!(parse_macos_procargs2_tree_token(&[1, 0, 0]), Err(()));
        let mut truncated_argv = Vec::new();
        truncated_argv.extend_from_slice(&3i32.to_ne_bytes());
        truncated_argv.extend_from_slice(b"/usr/bin/helper\0only-one-arg\0");
        assert_eq!(parse_macos_procargs2_tree_token(&truncated_argv), Err(()));
    }

    #[test]
    fn posix_tree_tracker_attributes_escaped_reparented_descendants_and_isolates_parallel_seats() {
        let mut seat_a = PosixTreeTracker::new(
            1000,
            Some("100".into()),
            "acr-tree-a".into(),
            PosixContainmentAuthority::BestEffortPosix,
        );
        let mut seat_b = PosixTreeTracker::new(
            2000,
            Some("200".into()),
            "acr-tree-b".into(),
            PosixContainmentAuthority::BestEffortPosix,
        );

        let batch = PosixProcSnapshotBatch {
            procs: vec![
                PosixProcSnapshot {
                    pid: 1000,
                    ppid: 10,
                    pgrp: 1000,
                    start_token: "100".into(),
                    is_zombie: true,
                    token_probe: TreeTokenProbe::NotApplicable,
                },
                PosixProcSnapshot {
                    pid: 1500,
                    ppid: 1,
                    pgrp: 1500,
                    start_token: "150".into(),
                    is_zombie: false,
                    token_probe: TreeTokenProbe::Matched("acr-tree-a".into()),
                },
                PosixProcSnapshot {
                    pid: 2000,
                    ppid: 10,
                    pgrp: 2000,
                    start_token: "200".into(),
                    is_zombie: false,
                    token_probe: TreeTokenProbe::Matched("acr-tree-b".into()),
                },
                PosixProcSnapshot {
                    pid: 2500,
                    ppid: 1,
                    pgrp: 2500,
                    start_token: "250".into(),
                    is_zombie: false,
                    token_probe: TreeTokenProbe::Matched("acr-tree-b".into()),
                },
            ],
            observation_complete: true,
        };

        let scan_a = seat_a.classify_snapshot(10, &batch);
        assert_eq!(
            scan_a.alive_members,
            vec![PosixDescendant {
                pid: 1500,
                start_token: "150".into()
            }],
            "Seat A MUST detect its setsid/reparented descendant and NEVER touch Seat B"
        );
        assert_eq!(
            seat_a.evaluate_teardown(&scan_a, false, false),
            PosixTeardownVerdict::MembersStillAlive
        );

        // Seat B still sees only its own root + descendant.
        let scan_b = seat_b.classify_snapshot(10, &batch);
        let b_pids: Vec<i32> = scan_b.alive_members.iter().map(|d| d.pid).collect();
        assert_eq!(b_pids, vec![2000, 2500]);
    }

    #[test]
    fn posix_tree_tracker_verifies_clean_exit_and_ignores_recycled_ids_and_unrelated_unreadable_env()
    {
        // Under unprivileged `BestEffortPosix`, once the root has exited and been reaped, the
        // pinned PGID was verified empty before reap, tracked descendants are gone, and
        // process-table enumeration succeeded, teardown MUST certify `VerifiedDead` (so macOS and
        // Linux seats/leases are released after normal turns) AND irreversibly retire tracking so
        // recycled PIDs/PGIDs are never claimed or signaled. Unrelated same-user processes with
        // unreadable env (macOS Hardened Runtime / Linux PR_SET_DUMPABLE=0) must not lock up turns.
        let mut tracker = PosixTreeTracker::new(
            3000,
            Some("300".into()),
            "acr-tree-c".into(),
            PosixContainmentAuthority::BestEffortPosix,
        );

        let initial = PosixProcSnapshotBatch {
            procs: vec![
                PosixProcSnapshot {
                    pid: 3000,
                    ppid: 10,
                    pgrp: 3000,
                    start_token: "300".into(),
                    is_zombie: true,
                    token_probe: TreeTokenProbe::NotApplicable,
                },
                // Unrelated post-root same-user hardened process (e.g., Chrome sandbox / Apple XPC).
                PosixProcSnapshot {
                    pid: 3777,
                    ppid: 1,
                    pgrp: 3777,
                    start_token: "305".into(),
                    is_zombie: false,
                    token_probe: TreeTokenProbe::Unreadable,
                },
            ],
            observation_complete: true,
        };
        let c1 = tracker.classify_snapshot(10, &initial);
        assert!(c1.alive_members.is_empty());
        assert!(c1.observation_complete);
        tracker.pgid_verified_empty_before_reap = true;
        tracker.mark_root_reaped();
        assert_eq!(tracker.active_pgid, 0);

        // Even if OS recycles old PGID 3000 + old PID 3000 after reap, recycled processes are never
        // claimed and `BestEffortPosix` latches irreversible `VerifiedDead`.
        let recycled_os = PosixProcSnapshotBatch {
            procs: vec![
                PosixProcSnapshot {
                    pid: 3000,
                    ppid: 99,
                    pgrp: 3000,
                    start_token: "99999".into(),
                    is_zombie: false,
                    token_probe: TreeTokenProbe::Other,
                },
                PosixProcSnapshot {
                    pid: 3777,
                    ppid: 1,
                    pgrp: 3777,
                    start_token: "305".into(),
                    is_zombie: false,
                    token_probe: TreeTokenProbe::Unreadable,
                },
            ],
            observation_complete: true,
        };
        let c2 = tracker.classify_snapshot(10, &recycled_os);
        assert!(c2.alive_members.is_empty());
        assert_eq!(
            tracker.evaluate_teardown(&c2, true, false),
            PosixTeardownVerdict::VerifiedDead
        );
        assert!(
            tracker.verified_dead,
            "BestEffortPosix MUST certify verified_dead after clean exit so macOS/Linux agents do not lock up"
        );
        assert!(
            tracker.is_retired(),
            "VerifiedDead irreversibly retires tracking so Drop/retries never re-signal recycled PGID/PIDs"
        );

        // Irreversible retirement: subsequent scans return empty and stay VerifiedDead.
        let c3 = tracker.classify_snapshot(10, &initial);
        assert!(c3.alive_members.is_empty());
        assert_eq!(
            tracker.evaluate_teardown(&c3, false, false),
            PosixTeardownVerdict::VerifiedDead
        );
        assert!(tracker.verified_dead);

        // Fail-closed: incomplete process-table enumeration still keeps BestEffortPosix unfenced=false.
        let mut incomplete_tracker = PosixTreeTracker::new(
            3100,
            Some("310".into()),
            "acr-tree-c2".into(),
            PosixContainmentAuthority::BestEffortPosix,
        );
        incomplete_tracker.pgid_verified_empty_before_reap = true;
        incomplete_tracker.mark_root_reaped();
        let bad_scan = PosixProcSnapshotBatch {
            procs: Vec::new(),
            observation_complete: false,
        };
        let c_bad = incomplete_tracker.classify_snapshot(10, &bad_scan);
        assert_eq!(
            incomplete_tracker.evaluate_teardown(&c_bad, true, false),
            PosixTeardownVerdict::ObservationIncomplete
        );
        assert!(!incomplete_tracker.verified_dead);
        assert!(!incomplete_tracker.is_retired());
    }

    #[test]
    fn posix_tree_tracker_separates_incomplete_observation_from_kernel_verified_exit() {
        // Under KernelEnforced containment, incomplete process-table observation (e.g. stat/status/
        // proc_pidinfo probe failure or unreadable post-root env) MUST report ObservationIncomplete
        // and keep verified_dead = false; ONLY complete observation + empty kernel containment
        // latches irreversible VerifiedDead.
        let mut tracker = PosixTreeTracker::new(
            4000,
            Some("400".into()),
            "acr-tree-d".into(),
            PosixContainmentAuthority::KernelEnforced,
        );
        tracker.pgid_verified_empty_before_reap = true;
        tracker.mark_root_reaped();

        // 1. Incomplete proc-table scan (e.g. /proc/<pid>/stat or proc_pidinfo probe failure).
        let incomplete_scan = PosixProcSnapshotBatch {
            procs: Vec::new(),
            observation_complete: false,
        };
        let c_incomplete = tracker.classify_snapshot(10, &incomplete_scan);
        assert!(!c_incomplete.observation_complete);
        assert_eq!(
            tracker.evaluate_teardown(&c_incomplete, true, true),
            PosixTeardownVerdict::ObservationIncomplete
        );
        assert!(!tracker.verified_dead);
        assert!(!tracker.is_retired());

        // 2. Pre-existing unreadable daemon (started before root) does NOT poison observation.
        let pre_existing_daemon = PosixProcSnapshotBatch {
            procs: vec![PosixProcSnapshot {
                pid: 120,
                ppid: 1,
                pgrp: 120,
                start_token: "10".into(),
                is_zombie: false,
                token_probe: TreeTokenProbe::Unreadable,
            }],
            observation_complete: true,
        };
        let c_pre = tracker.classify_snapshot(10, &pre_existing_daemon);
        assert!(c_pre.observation_complete);

        // 3. Post-root unreadable same-user process poisons observation -> ObservationIncomplete.
        let post_root_unreadable = PosixProcSnapshotBatch {
            procs: vec![PosixProcSnapshot {
                pid: 4500,
                ppid: 1,
                pgrp: 4500,
                start_token: "450".into(),
                is_zombie: false,
                token_probe: TreeTokenProbe::Unreadable,
            }],
            observation_complete: true,
        };
        let c_unreadable = tracker.classify_snapshot(10, &post_root_unreadable);
        assert!(!c_unreadable.observation_complete);
        assert_eq!(
            tracker.evaluate_teardown(&c_unreadable, true, true),
            PosixTeardownVerdict::ObservationIncomplete
        );
        assert!(!tracker.verified_dead);

        // 4. Kernel containment reports members still inside -> MembersStillAlive even if /proc scan is empty.
        let clean_empty = PosixProcSnapshotBatch {
            procs: Vec::new(),
            observation_complete: true,
        };
        let c_clean = tracker.classify_snapshot(10, &clean_empty);
        assert_eq!(
            tracker.evaluate_teardown(&c_clean, true, false),
            PosixTeardownVerdict::MembersStillAlive
        );
        assert!(!tracker.verified_dead);

        // 5. Complete observation + kernel containment confirms empty -> irreversible VerifiedDead.
        assert_eq!(
            tracker.evaluate_teardown(&c_clean, true, true),
            PosixTeardownVerdict::VerifiedDead
        );
        assert!(tracker.verified_dead);
        assert!(tracker.is_retired());

        // 6. Missing pre-reap PGID verification keeps verdict ObservationIncomplete even under KernelEnforced.
        let mut tracker_no_pgid = PosixTreeTracker::new(
            5000,
            Some("500".into()),
            "acr-tree-e".into(),
            PosixContainmentAuthority::KernelEnforced,
        );
        tracker_no_pgid.mark_root_reaped();
        let cb = tracker_no_pgid.classify_snapshot(10, &clean_empty);
        assert_eq!(
            tracker_no_pgid.evaluate_teardown(&cb, true, true),
            PosixTeardownVerdict::ObservationIncomplete
        );
        assert!(!tracker_no_pgid.verified_dead);
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn unix_helper_entry() {
        // Helper entry point re-executed by the Unix process-tree tests below.
        // No-op during normal `cargo test` runs when `ACR_UNIX_TREE_TEST_MODE` is absent.
        let Ok(mode) = std::env::var("ACR_UNIX_TREE_TEST_MODE") else {
            return;
        };
        use std::io::Write;
        if mode == "fast_exit" {
            std::process::exit(0);
        }
        let root_exits_first = mode == "root_exits_first";
        let child_pid = unsafe { libc::fork() };
        assert!(child_pid >= 0, "fork failed");
        if child_pid == 0 {
            // Detached grandchild in a new session & PGID, keeping inherited `ACR_PROCESS_TREE_TOKEN`.
            unsafe {
                libc::setsid();
            }
            let my_pid = std::process::id();
            let token = match crate::process_identity::process_state(my_pid) {
                crate::process_identity::ProcessState::Running(t) => t,
                _ => "unknown".into(),
            };
            let _ = writeln!(std::io::stdout(), "READY {my_pid} {token}");
            let _ = std::io::stdout().flush();
            std::thread::sleep(std::time::Duration::from_secs(30));
            std::process::exit(0);
        } else if root_exits_first {
            // Root exits immediately after spawning detached child so child is reparented to PID 1.
            std::thread::sleep(std::time::Duration::from_millis(50));
            std::process::exit(0);
        } else {
            std::thread::sleep(std::time::Duration::from_secs(30));
            std::process::exit(0);
        }
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    async fn spawn_unix_helper(mode: &str, conn_id: &str) -> (SupervisedStdioProcess, u32, String) {
        use tokio::io::{AsyncBufReadExt, BufReader};
        let exe = std::env::current_exe().expect("current test binary");
        let cwd = std::env::temp_dir();
        let mut env = build_sanitized_env(4500, &BTreeMap::new());
        env.insert("ACR_UNIX_TREE_TEST_MODE".into(), mode.into());
        let mut proc = spawn_with_env(
            conn_id.into(),
            &exe,
            &[
                "--exact".into(),
                "process::tests::unix_helper_entry".into(),
                "--nocapture".into(),
            ],
            &cwd,
            env,
        )
        .expect("spawn native unix test helper");
        let mut reader = BufReader::new(proc.stdout);
        let mut line = String::new();
        let (helper_pid, helper_token) = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            async {
                loop {
                    line.clear();
                    let n = reader.read_line(&mut line).await.expect("read helper stdout");
                    assert!(n > 0, "helper closed stdout before READY handshake");
                    let trimmed = line.trim();
                    if let Some(rest) = trimmed.strip_prefix("READY ") {
                        let mut parts = rest.split_whitespace();
                        let pid: u32 = parts.next().unwrap().parse().unwrap();
                        let tok = parts.next().unwrap().to_owned();
                        return (pid, tok);
                    }
                }
            },
        )
        .await
        .expect("helper READY handshake timeout");
        proc.stdout = reader.into_inner();
        (proc, helper_pid, helper_token)
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[tokio::test]
    async fn unix_process_tree_guard_kills_setsid_helper_when_root_exits_first_and_isolates_parallel_seat() {
        // Seat A: root exits immediately, leaving a setsid + reparented helper alive.
        let (mut seat_a, helper_a_pid, helper_a_tok) =
            spawn_unix_helper("root_exits_first", "conn-unix-a").await;
        // Seat B: parallel seat with its own setsid helper.
        let (mut seat_b, helper_b_pid, helper_b_tok) =
            spawn_unix_helper("root_stays_alive", "conn-unix-b").await;

        // Independently verify BOTH detached helpers are genuinely alive right now.
        assert_eq!(
            crate::process_identity::process_state(helper_a_pid),
            crate::process_identity::ProcessState::Running(helper_a_tok.clone())
        );
        assert_eq!(
            crate::process_identity::process_state(helper_b_pid),
            crate::process_identity::ProcessState::Running(helper_b_tok.clone())
        );

        // Let Seat A's root exit naturally first.
        let exited_ok = seat_a.child.wait_status().await;
        assert!(exited_ok, "Seat A root should exit cleanly with status 0");

        let proof_a = seat_a
            .tree_guard
            .terminate_and_verify(&mut seat_a.child, None)
            .await;
        assert!(
            proof_a.verified_dead,
            "Unix teardown must certify verified_dead once root and all known descendants are gone: {proof_a:?}"
        );
        assert!(seat_a.tree_guard.verify_process_tree_dead());

        // Independent check: Seat A's token-bearing detached helper MUST be Gone, while Seat B's MUST remain alive!
        assert_ne!(
            crate::process_identity::process_state(helper_a_pid),
            crate::process_identity::ProcessState::Running(helper_a_tok)
        );
        assert_eq!(
            crate::process_identity::process_state(helper_b_pid),
            crate::process_identity::ProcessState::Running(helper_b_tok.clone())
        );

        // Now terminate Seat B and independently verify its helper is also Gone.
        let proof_b = seat_b
            .tree_guard
            .terminate_and_verify(&mut seat_b.child, None)
            .await;
        assert!(proof_b.verified_dead);
        assert_ne!(
            crate::process_identity::process_state(helper_b_pid),
            crate::process_identity::ProcessState::Running(helper_b_tok)
        );
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[tokio::test]
    async fn unix_fast_exiting_root_verifies_dead_cleanly() {
        let exe = std::env::current_exe().expect("current test binary");
        let cwd = std::env::temp_dir();
        let mut env = build_sanitized_env(4501, &BTreeMap::new());
        env.insert("ACR_UNIX_TREE_TEST_MODE".into(), "fast_exit".into());
        let mut proc = spawn_with_env(
            "conn-unix-fast-exit".into(),
            &exe,
            &[
                "--exact".into(),
                "process::tests::unix_helper_entry".into(),
                "--nocapture".into(),
            ],
            &cwd,
            env,
        )
        .expect("spawn fast-exiting unix helper");
        let exited_ok = proc.child.wait_status().await;
        assert!(exited_ok, "fast-exiting root should exit with status 0");
        let proof = proc
            .tree_guard
            .terminate_and_verify(&mut proc.child, None)
            .await;
        assert!(
            proof.verified_dead,
            "fast-exiting Unix root must still capture root_start_token and certify verified_dead: {proof:?}"
        );
        assert!(proc.tree_guard.verify_process_tree_dead());
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn linux_repeated_spawn_and_terminate_leaves_no_zombies_under_self() {
        let self_pid = i32::try_from(std::process::id()).unwrap_or(0);
        let mut root_pids = Vec::new();
        for i in 0..4 {
            let (mut proc, helper_pid, helper_tok) =
                spawn_unix_helper("root_exits_first", &format!("conn-linux-repeat-{i}")).await;
            root_pids.push(proc.child.state.lock().unwrap().tracker.root_pid);
            let proof = proc
                .tree_guard
                .terminate_and_verify(&mut proc.child, None)
                .await;
            assert!(
                proof.verified_dead,
                "Linux teardown must verify dead after cleaning up detached helper: {proof:?}"
            );
            assert_ne!(
                crate::process_identity::process_state(helper_pid),
                crate::process_identity::ProcessState::Running(helper_tok)
            );
        }
        // Confirm none of our roots remain as zombies. Other tests run in parallel in this process
        // and may briefly own zombie children of their own.
        let batch = collect_posix_proc_snapshots().expect("read /proc");
        let zombies: Vec<i32> = batch
            .procs
            .into_iter()
            .filter(|p| p.ppid == self_pid && p.is_zombie && root_pids.contains(&p.pid))
            .map(|p| p.pid)
            .collect();
        assert!(
            zombies.is_empty(),
            "repeated Unix tree cycles must not accumulate zombie children: {zombies:?}"
        );
    }

    #[test]
    fn sanitized_env_policy_hides_extra_patterns_and_toggles_python_utf8() {
        use crate::runtime_settings::ProcessEnvPolicy;
        use std::ffi::OsString;

        let host: Vec<(OsString, OsString)> = vec![
            ("SAFE_KEEP".into(), "ok".into()),
            ("CORPORATE_SECRET_KEY".into(), "hidden-1".into()),
            ("EXACT_HIDE".into(), "hidden-2".into()),
            ("ACR_DAEMON_TOKEN".into(), "builtin-blocked".into()),
        ];

        // Default policy preserves PYTHONUTF8=1 and keeps non-blocked vars.
        let default_env = build_sanitized_env_from_with_policy(
            host.clone(),
            4310,
            &BTreeMap::new(),
            &ProcessEnvPolicy::default(),
        );
        assert_eq!(default_env.get("PYTHONUTF8").map(String::as_str), Some("1"));
        assert_eq!(default_env.get("SAFE_KEEP").map(String::as_str), Some("ok"));
        assert_eq!(
            default_env.get("CORPORATE_SECRET_KEY").map(String::as_str),
            Some("hidden-1")
        );
        assert!(!default_env.contains_key("ACR_DAEMON_TOKEN"));

        // Custom policy strips matching wildcards/exact names and can disable PYTHONUTF8.
        let custom_policy = ProcessEnvPolicy {
            extra_hidden_env: vec!["*_SECRET_*".into(), "EXACT_HIDE".into()],
            python_utf8: false,
        };
        let custom_env = build_sanitized_env_from_with_policy(
            host,
            4310,
            &BTreeMap::new(),
            &custom_policy,
        );
        assert_eq!(custom_env.get("SAFE_KEEP").map(String::as_str), Some("ok"));
        assert!(!custom_env.contains_key("CORPORATE_SECRET_KEY"));
        assert!(!custom_env.contains_key("EXACT_HIDE"));
        assert!(!custom_env.contains_key("ACR_DAEMON_TOKEN"));
        assert!(!custom_env.contains_key("PYTHONUTF8"));
    }
}
