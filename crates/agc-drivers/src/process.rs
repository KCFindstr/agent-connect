//! Supervised child-process spawning, strict POSITIVE environment allowlisting (`P0.7`),
//! redacted async `stderr` draining, and zero-escape OS process-tree containment (`P0.2`).
//!
//! Security & containment invariants (`production_design_spec.md` §5.2, §6.1, Gates `G1`, `G8`):
//! - **Positive Environment Allowlist (`P0.7`):** Clears all inherited variables, restores only
//!   minimal OS runtime keys (no proxies by default, no loader/interpreter hooks like `LD_PRELOAD`
//!   or `NODE_OPTIONS`, no BYOK API keys, no `AGC_*` secrets!), and accepts only explicitly
//!   allowlisted per-seat override keys.
//! - **Windows Pre-Execution Job Object Containment (`P0.2`):** Spawns via `CreateProcessW` with
//!   `CREATE_SUSPENDED | CREATE_NO_WINDOW` and unique overlapped Named Pipe stdio handles, binds
//!   the owned `PROCESS_INFORMATION.hProcess` directly to a `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`
//!   Job Object **WITHOUT** `JOB_OBJECT_LIMIT_BREAKAWAY_OK` (Windows 10/11 nested jobs work
//!   without allowing breakaway escape!) BEFORE calling `ResumeThread(pi.hThread)`. Captures Win32
//!   `last_os_error()` before closing any handle. Verifies `ActiveProcesses == 0` before certifying
//!   `verified_dead = true`.
//! - **POSIX Process-Group Containment (`P0.2`):** Launches with `process_group(0)` (`setpgid`),
//!   terminates the entire process group via `kill(-pgid, SIGKILL)`, and certifies death via
//!   `kill(-pgid, 0) == -1 && errno == ESRCH` (portable across macOS and Linux!).

use std::collections::{BTreeMap, VecDeque};
use std::path::Path;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};

use agc_core::ids::{ConnectionId, RedactedSecret};
use agc_core::redaction::redact_sensitive_text;
use agc_core::runtime::SessionFence;
use chrono::Utc;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, ReadBuf};
use tokio::task::JoinHandle;

use crate::protocol::{DriverError, DriverResult, ProcessTreeTerminationProof};

/// Bounded stderr ring buffer capacity (`64 KiB`, fits 16 KiB `agy` OAuth URLs cleanly).
pub const STDERR_RING_CAPACITY: usize = 64 * 1024;

/// Minimal baseline host environment keys forwarded to native CLI seats (`P0.7`).
/// Deliberately excludes proxies, loader hooks (`LD_PRELOAD`, `NODE_OPTIONS`), BYOK keys, and `AGC_*`.
const BASE_ENV_ALLOWLIST: &[&str] = &[
    "PATH",
    "Path",
    "PATHEXT",
    "SYSTEMROOT",
    "SystemRoot",
    "WINDIR",
    "COMSPEC",
    "HOME",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "APPDATA",
    "LOCALAPPDATA",
    "TEMP",
    "TMP",
    "LANG",
    "LC_ALL",
    "TERM",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
];

/// Strict positive allowlist of per-seat override env keys accepted into CLI child processes (`P0.7`).
const OVERRIDE_ENV_ALLOWLIST: &[&str] = &[
    "NO_COLOR",
    "FORCE_COLOR",
    "RUST_LOG",
    "TZ",
    "LANG",
    "LC_ALL",
    "TERM",
    "COLORTERM",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS",
    "CODEX_HOME",
];

/// Builds a strictly positive-allowlisted child environment (`P0.7`, Gate `G8`).
/// Deduplicates keys case-insensitively on Windows so `CreateProcessW` never receives duplicate
/// `PATH`/`Path` or `SYSTEMROOT`/`SystemRoot` entries, and strips any entry containing embedded NULs.
pub fn build_sanitized_env(
    port_base: u16,
    overrides: &BTreeMap<String, RedactedSecret>,
) -> BTreeMap<String, String> {
    let mut env = BTreeMap::new();
    #[cfg(windows)]
    let mut seen_upper = std::collections::HashSet::<String>::new();

    for &key in BASE_ENV_ALLOWLIST {
        #[cfg(windows)]
        if !seen_upper.insert(key.to_ascii_uppercase()) {
            continue;
        }
        if let Ok(val) = std::env::var(key) {
            if !key.contains('\0') && !key.contains('=') && !val.contains('\0') {
                env.insert(key.to_string(), val);
            }
        }
    }
    env.insert("PORT_BASE".to_string(), port_base.to_string());
    env.insert("PYTHONUTF8".to_string(), "1".to_string());

    for (key, secret) in overrides {
        if key.is_empty()
            || key.contains('\0')
            || key.contains('=')
            || secret.expose_secret().contains('\0')
        {
            tracing::warn!(
                "rejected malformed environment override containing NUL or invalid key syntax"
            );
            continue;
        }
        if is_allowed_override_key(key) {
            #[cfg(windows)]
            {
                env.retain(|existing, _| !existing.eq_ignore_ascii_case(key));
            }
            env.insert(key.clone(), secret.expose_secret().to_string());
        } else {
            tracing::warn!(
                env_key = %key,
                "rejected non-allowlisted override key from harness child environment"
            );
        }
    }
    env
}

pub fn is_allowed_override_key(key: &str) -> bool {
    OVERRIDE_ENV_ALLOWLIST
        .iter()
        .any(|allowed| allowed.eq_ignore_ascii_case(key))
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
    /// Scrubs standalone tokens via `agc_core::redaction::redact_sensitive_text` AND embedded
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

/// Owned child process handle (Arc-retained Win32 `HANDLE` on Windows so blocking waits can NEVER
/// outlive their handle on timeout/cancellation `P0.N1`; `tokio::process::Child` on POSIX).
pub struct SupervisedChild {
    #[cfg(windows)]
    process_handle: Arc<OwnedWinHandle>,
    #[cfg(not(windows))]
    child: tokio::process::Child,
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
            self.child
                .wait()
                .await
                .map(|s| s.success())
                .unwrap_or(false)
        }
    }
}

/// Cross-platform handle to a zero-escape supervised process-tree containment boundary (`P0.2`).
pub struct ProcessTreeGuard {
    connection_id: ConnectionId,
    process_tree_id: Option<String>,
    #[cfg(windows)]
    job: WindowsJobObject,
    /// Retired atomically to `0` on teardown so `Drop` never re-signals a recycled PGID (`P0.2`).
    #[cfg(not(windows))]
    pgid: std::sync::atomic::AtomicI32,
}

#[cfg(not(windows))]
impl Drop for ProcessTreeGuard {
    fn drop(&mut self) {
        let pgid = self.pgid.swap(0, std::sync::atomic::Ordering::SeqCst);
        if pgid > 0 {
            unsafe {
                libc_kill(-pgid, 9);
            }
        }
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
            // Atomically retire the numeric PGID guard BEFORE signaling/waiting so a recycled
            // OS PGID can never be signaled later by `Drop` (`P0.2`).
            let pgid = self.pgid.swap(0, std::sync::atomic::Ordering::SeqCst);
            if pgid > 0 {
                unsafe {
                    libc_kill(-pgid, 9);
                }
            }
            // Bound BOTH kill and wait inside a single timeout (`P0.2`).
            let _ = tokio::time::timeout(std::time::Duration::from_secs(3), async {
                let _ = child.child.kill().await;
                let _ = child.child.wait().await;
            })
            .await;
            if pgid > 0 {
                for _ in 0..20 {
                    let rc = unsafe { libc_kill(-pgid, 0) };
                    let err = std::io::Error::last_os_error();
                    if rc != 0 && err.raw_os_error() == Some(3) {
                        break;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(25)).await;
                }
            }
            // Conservative whole-tree proof (`P0.2`): POSIX process-group absence (`ESRCH`)
            // cannot rule out a descendant that escaped via `setsid()`/`setpgid()`. Without
            // cgroup/Job containment, withhold whole-tree proof so the writer lease stays fenced.
            ProcessTreeTerminationProof {
                connection_id: self.connection_id.clone(),
                fence,
                process_tree_id: self.process_tree_id.clone(),
                verified_dead: false,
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
        #[cfg(not(windows))]
        {
            // Without cgroup/Job containment, POSIX cannot certify whole-tree death (`P0.2`).
            false
        }
    }
}

#[cfg(not(windows))]
extern "C" {
    #[link_name = "kill"]
    fn libc_kill(pid: i32, sig: i32) -> i32;
}

/// Running stdio harness process with separated async pipes, redacted stderr ring, and tree guard.
pub struct SupervisedStdioProcess {
    pub child: SupervisedChild,
    pub stdin: ChildStdinPipe,
    pub stdout: ChildStdoutPipe,
    pub stderr_ring: StderrRing,
    pub stderr_task: JoinHandle<bool>,
    pub tree_guard: ProcessTreeGuard,
}

/// Spawns a native executable over raw stdio pipes with strict positive env allowlisting,
/// pre-execution OS process-tree containment (`P0.2`), and async 64 KiB redacted `stderr` draining.
pub fn spawn_supervised_stdio(
    connection_id: ConnectionId,
    executable: &Path,
    args: &[String],
    cwd: &Path,
    port_base: u16,
    env_allowlist: &BTreeMap<String, RedactedSecret>,
) -> DriverResult<SupervisedStdioProcess> {
    let sanitized_env = build_sanitized_env(port_base, env_allowlist);

    #[cfg(windows)]
    {
        spawn_windows_suspended_in_job(connection_id, executable, args, cwd, &sanitized_env)
    }

    #[cfg(not(windows))]
    {
        use std::process::Stdio;
        let mut cmd = tokio::process::Command::new(executable);
        cmd.args(args)
            .current_dir(cwd)
            .env_clear()
            .envs(sanitized_env)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(unix)]
        {
            cmd.process_group(0);
        }
        let mut child = cmd.spawn().map_err(|err| {
            DriverError::Transport(format!(
                "failed to spawn `{}` in `{}`: {err}",
                executable.display(),
                cwd.display()
            ))
        })?;
        let pid = child.id().map(|p| p as i32);
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| DriverError::Transport("child stdin pipe unavailable".into()))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| DriverError::Transport("child stdout pipe unavailable".into()))?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| DriverError::Transport("child stderr pipe unavailable".into()))?;
        let (stderr_ring, stderr_task) = spawn_stderr_drainer(stderr);
        let tree_guard = ProcessTreeGuard {
            connection_id,
            process_tree_id: pid.map(|p| format!("posix-pgid-{p}")),
            pgid: std::sync::atomic::AtomicI32::new(pid.unwrap_or(0)),
        };
        Ok(SupervisedStdioProcess {
            child: SupervisedChild { child },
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
struct WindowsJobObject {
    handle: OwnedWinHandle,
}

#[cfg(windows)]
impl WindowsJobObject {
    fn create_strict() -> DriverResult<Self> {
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

    fn assign_process(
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

    fn terminate(&self, exit_code: u32) -> std::io::Result<()> {
        use windows_sys::Win32::System::JobObjects::TerminateJobObject;
        let ok = unsafe { TerminateJobObject(self.handle.raw(), exit_code) };
        if ok == 0 {
            Err(std::io::Error::last_os_error())
        } else {
            Ok(())
        }
    }

    fn active_process_count(&self) -> std::io::Result<u32> {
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
pub(crate) fn create_owner_only_dir(path: &Path) -> DriverResult<()> {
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

    let pipe_name = format!(r"\\.\pipe\agc-stdio-{}", uuid::Uuid::new_v4());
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
        PROC_THREAD_ATTRIBUTE_HANDLE_LIST, STARTF_USESTDHANDLES, STARTUPINFOEXW, STARTUPINFOW,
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
    if let Err(err) = job.assign_process(proc_handle.raw()) {
        let cleanup_note = terminate_and_await_failed_win_child(&proc_handle)
            .err()
            .map(|e| format!("; {e}"))
            .unwrap_or_default();
        return Err(DriverError::Transport(format!("{err}{cleanup_note}")));
    }

    let resume_rc = unsafe { ResumeThread(thread_handle.raw()) };
    if resume_rc != 1 {
        let err = std::io::Error::last_os_error();
        let cleanup_note = terminate_and_await_failed_win_child(&proc_handle)
            .err()
            .map(|e| format!("; {e}"))
            .unwrap_or_default();
        return Err(DriverError::Transport(format!(
            "ResumeThread returned unexpected suspend count {resume_rc} (expected 1; os_err={err}{cleanup_note})"
        )));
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

    #[test]
    fn env_builder_enforces_positive_allowlist_blocking_loader_hooks_and_secrets() {
        let mut overrides = BTreeMap::new();
        overrides.insert("AGC_AGENT_TOKEN".into(), RedactedSecret::new("leaked"));
        overrides.insert(
            "AGC_MCP_BOOTSTRAP_NONCE".into(),
            RedactedSecret::new("nonce"),
        );
        overrides.insert("LD_PRELOAD".into(), RedactedSecret::new("/evil.so"));
        overrides.insert("NODE_OPTIONS".into(), RedactedSecret::new("--require=evil"));
        overrides.insert("OPENAI_API_KEY".into(), RedactedSecret::new("sk-12345"));
        overrides.insert("NO_COLOR".into(), RedactedSecret::new("1"));

        let env = build_sanitized_env(4300, &overrides);
        assert!(!env.contains_key("AGC_AGENT_TOKEN"));
        assert!(!env.contains_key("AGC_MCP_BOOTSTRAP_NONCE"));
        assert!(!env.contains_key("LD_PRELOAD"));
        assert!(!env.contains_key("NODE_OPTIONS"));
        assert!(!env.contains_key("OPENAI_API_KEY"));
        assert_eq!(env.get("PORT_BASE").map(String::as_str), Some("4300"));
        assert_eq!(env.get("NO_COLOR").map(String::as_str), Some("1"));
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
}
