//! Cross-agent peer workspace & session transcript path resolution and read-only access policy.
//!
//! Enables collaborating agents to read visible peers' workspaces and conversation transcript
//! files directly while strictly enforcing:
//! - `scope_agents_to_projects` (live toggle; cross-project peers are denied when scoped)
//! - Read-only access only (never write/edit/delete/exec/MCP)
//! - Exact-file matching for peer `sessionPath` (never parent dirs or sibling config/auth files)
//! - Canonical containment + symlink/reparse rejection + `artifact_fs` credential/config blocklist.

use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, RwLock};

use acr_core::artifact_fs::{
    check_remote_host_file_allowed_with_context,
    check_remote_host_file_allowed_with_data_dirs_and_allowed_subroots,
    normalize_windows_verbatim_prefix, reject_symlink_or_reparse_ancestors_existing,
    PinnedContainmentRoot,
};
use acr_core::domain::HarnessKind;
use acr_core::ids::SeatId;

const MAX_SESSION_ID_LEN: usize = 128;
const MAX_SCAN_DIRS: usize = 512;
const MAX_SCAN_FILES: usize = 4096;

/// Visible workspace and transcript file paths for one active peer seat.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PeerReadAccessEntry {
    pub seat_id: SeatId,
    pub project_id: String,
    pub workspace_path: Option<PathBuf>,
    pub session_path: Option<PathBuf>,
}

/// Live snapshot of peer read-only access state shared between the daemon and drivers.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PeerReadAccessSnapshot {
    pub scope_agents_to_projects: bool,
    pub blocked_roots: Vec<PathBuf>,
    /// Validated workspace subroots under `data_dir` (e.g. `worktrees`, `workspaces`) that are
    /// exempted from the parent `data_dir` block while keeping sensitive daemon data blocked.
    pub allowed_data_subroots: Vec<PathBuf>,
    pub peers: Vec<PeerReadAccessEntry>,
}

/// Thread-safe live registry consulted by Claude `CanUseTool` and ACP `evaluate_acp_permission`
/// to auto-approve strictly read-only file reads on visible peer workspaces and session transcripts.
#[derive(Debug, Clone, Default)]
pub struct PeerReadAccessRegistry {
    inner: Arc<RwLock<PeerReadAccessSnapshot>>,
}

impl PeerReadAccessRegistry {
    pub fn new(blocked_roots: Vec<PathBuf>) -> Self {
        Self::new_with_allowed_data_subroots(blocked_roots, Vec::new())
    }

    pub fn new_with_allowed_data_subroots(
        blocked_roots: Vec<PathBuf>,
        allowed_data_subroots: Vec<PathBuf>,
    ) -> Self {
        Self {
            inner: Arc::new(RwLock::new(PeerReadAccessSnapshot {
                scope_agents_to_projects: true,
                blocked_roots,
                allowed_data_subroots,
                peers: Vec::new(),
            })),
        }
    }

    /// Replaces the active peer set and project-scoping flag atomically.
    pub fn update(&self, scope_agents_to_projects: bool, peers: Vec<PeerReadAccessEntry>) {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        guard.scope_agents_to_projects = scope_agents_to_projects;
        guard.peers = peers;
    }

    /// Immediately updates the project-scoping flag without waiting for path discovery.
    pub fn set_scope_agents_to_projects(&self, scope_agents_to_projects: bool) {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        guard.scope_agents_to_projects = scope_agents_to_projects;
    }

    /// Returns a cloned snapshot (primarily for inspection and tests).
    pub fn snapshot(&self) -> PeerReadAccessSnapshot {
        self.inner
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// Returns `true` iff `candidate_raw` is an existing, regular, non-symlink-escaped,
    /// non-sensitive absolute file path safely inside a validated visible peer's `workspace_path`
    /// OR equal to a visible peer's exact `session_path` for `caller_seat_id`.
    pub fn is_peer_read_allowed(&self, caller_seat_id: &str, candidate_raw: &str) -> bool {
        self.is_peer_read_allowed_inner(caller_seat_id, candidate_raw, None)
    }

    #[cfg(test)]
    fn is_peer_read_allowed_with_homes(
        &self,
        caller_seat_id: &str,
        candidate_raw: &str,
        home_dirs: &[PathBuf],
    ) -> bool {
        self.is_peer_read_allowed_inner(caller_seat_id, candidate_raw, Some(home_dirs))
    }

    fn is_peer_read_allowed_inner(
        &self,
        caller_seat_id: &str,
        candidate_raw: &str,
        override_home_dirs: Option<&[PathBuf]>,
    ) -> bool {
        if !is_clean_absolute_candidate(candidate_raw) {
            return false;
        }
        let candidate_path = Path::new(candidate_raw);
        if reject_symlink_or_reparse_ancestors_existing(candidate_path).is_err() {
            return false;
        }
        let Ok(canon_candidate) = std::fs::canonicalize(candidate_path) else {
            return false;
        };
        if !canon_candidate.is_file() {
            return false;
        }

        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        let matched_allowed_subroot = guard.allowed_data_subroots.iter().find_map(|subroot| {
            if !subroot.is_dir() {
                return None;
            }
            if reject_symlink_or_reparse_ancestors_existing(subroot).is_err() {
                return None;
            }
            let canon_sub = std::fs::canonicalize(subroot).ok()?;
            if canon_candidate.starts_with(&canon_sub) {
                Some(canon_sub)
            } else {
                None
            }
        });
        let allowed_subroots: Vec<PathBuf> = matched_allowed_subroot.into_iter().collect();
        let host_check = match override_home_dirs {
            Some(homes) => {
                acr_core::artifact_fs::check_remote_host_file_allowed_with_context_and_subroots(
                    &canon_candidate,
                    homes,
                    &guard.blocked_roots,
                    &allowed_subroots,
                )
            }
            None => check_remote_host_file_allowed_with_data_dirs_and_allowed_subroots(
                &canon_candidate,
                &guard.blocked_roots,
                &allowed_subroots,
            ),
        };
        if host_check.is_err() {
            return false;
        }
        if is_protected_peer_config_path(&canon_candidate) {
            return false;
        }

        let Some(caller_project_id) = guard
            .peers
            .iter()
            .find(|entry| entry.seat_id == caller_seat_id)
            .map(|entry| entry.project_id.as_str())
        else {
            return false;
        };

        for entry in &guard.peers {
            if entry.seat_id == caller_seat_id {
                continue;
            }
            if guard.scope_agents_to_projects && entry.project_id != caller_project_id {
                continue;
            }
            if let Some(session_path) = entry.session_path.as_deref() {
                if reject_symlink_or_reparse_ancestors_existing(session_path).is_ok()
                    && std::fs::canonicalize(session_path).ok().as_ref() == Some(&canon_candidate)
                {
                    return true;
                }
            }
            if let Some(workspace_path) = entry.workspace_path.as_deref() {
                if is_validated_peer_workspace_root(workspace_path)
                    && crate::acp::wire::is_path_contained_in_worktree(
                        workspace_path,
                        candidate_raw,
                    )
                {
                    return true;
                }
            }
        }
        false
    }
}

fn is_validated_peer_workspace_root(workspace_path: &Path) -> bool {
    if !workspace_path.is_dir() {
        return false;
    }
    if reject_symlink_or_reparse_ancestors_existing(workspace_path).is_err() {
        return false;
    }
    let Ok(canon) = std::fs::canonicalize(workspace_path) else {
        return false;
    };
    let Ok(norm_canon) = normalize_windows_verbatim_prefix(&canon) else {
        return false;
    };
    let Ok(norm_stored) = normalize_windows_verbatim_prefix(workspace_path) else {
        return false;
    };
    #[cfg(windows)]
    {
        norm_canon
            .to_string_lossy()
            .eq_ignore_ascii_case(&norm_stored.to_string_lossy())
    }
    #[cfg(not(windows))]
    {
        norm_canon == norm_stored
    }
}

/// Resolves the validated local conversation transcript file path for `(harness, session_id)`
/// using the OS account home directory and harness defaults.
pub fn resolve_seat_session_transcript_path(
    harness: HarnessKind,
    session_id: &str,
    canonical_cwd: Option<&Path>,
) -> Option<PathBuf> {
    let home = crate::home::os_home_dir();
    let codex_home = codex_home_root(std::env::var_os("CODEX_HOME").as_deref(), home.as_deref());
    let agy_brain = crate::acp::subagent_transcript::antigravity_brain_dir();
    let claude_config_dir = crate::claude::resolve_claude_config_dir();
    resolve_seat_session_transcript_path_with_roots(
        harness,
        session_id,
        canonical_cwd,
        home.as_deref(),
        claude_config_dir.as_deref(),
        codex_home.as_deref(),
        agy_brain.as_deref(),
        &[],
    )
}

/// Codex's home exactly as the Codex driver resolves it: an absolute, non-empty `CODEX_HOME`,
/// otherwise `<home>/.codex` (a relative value would search under the daemon's working directory).
fn codex_home_root(
    host_codex_home: Option<&std::ffi::OsStr>,
    home_dir: Option<&Path>,
) -> Option<PathBuf> {
    crate::codex::resolve_codex_home_from(host_codex_home, || home_dir.map(Path::to_path_buf))
}

/// Testable variant allowing explicit home/harness roots and blocked data directories.
#[allow(clippy::too_many_arguments)]
pub fn resolve_seat_session_transcript_path_with_roots(
    harness: HarnessKind,
    session_id: &str,
    canonical_cwd: Option<&Path>,
    home_dir: Option<&Path>,
    claude_config_dir: Option<&Path>,
    codex_home: Option<&Path>,
    antigravity_brain_dir: Option<&Path>,
    blocked_roots: &[PathBuf],
) -> Option<PathBuf> {
    let trimmed = session_id.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_SESSION_ID_LEN {
        return None;
    }

    let resolved = match harness {
        HarnessKind::ClaudeCode => {
            let config_dir = claude_config_dir?;
            crate::claude::transcript::find_session_path(config_dir, trimmed)?
        }
        HarnessKind::Acp => {
            let brain = antigravity_brain_dir?;
            crate::acp::subagent_transcript::safe_transcript_path(brain, trimmed)?
        }
        HarnessKind::Codex => {
            let codex = codex_home?;
            find_codex_session_path(codex, trimmed)?
        }
        HarnessKind::Grok => {
            let home = home_dir?;
            let cwd = canonical_cwd?;
            return resolve_grok_session_transcript_path(home, trimmed, cwd, blocked_roots);
        }
        HarnessKind::Byok => return None,
    };

    validate_resolved_transcript_path(&resolved, home_dir, blocked_roots)
}

/// Extensible helper for resolving Grok CLI session transcripts
/// (`~/.grok/sessions/<url-encoded-cwd>/<session_id>/chat_history.jsonl`).
pub fn resolve_grok_session_transcript_path(
    home_dir: &Path,
    session_id: &str,
    canonical_cwd: &Path,
    blocked_roots: &[PathBuf],
) -> Option<PathBuf> {
    let trimmed = session_id.trim();
    if !is_safe_session_token(trimmed) {
        return None;
    }
    let encoded_cwd = percent_encode_cwd(&canonical_cwd.to_string_lossy());
    if encoded_cwd.is_empty() {
        return None;
    }
    let sessions_root = home_dir.join(".grok").join("sessions");
    let root = PinnedContainmentRoot::open(&sessions_root).ok()?;
    let rel = [
        encoded_cwd.clone(),
        trimmed.to_string(),
        "chat_history.jsonl".to_string(),
    ];
    let (_file, _) = root.open_contained_regular_file(&rel).ok()?;
    let path = sessions_root
        .join(&encoded_cwd)
        .join(trimmed)
        .join("chat_history.jsonl");
    validate_resolved_transcript_path(&path, Some(home_dir), blocked_roots)
}

fn validate_resolved_transcript_path(
    path: &Path,
    home_dir: Option<&Path>,
    blocked_roots: &[PathBuf],
) -> Option<PathBuf> {
    if !path.is_file() {
        return None;
    }
    if reject_symlink_or_reparse_ancestors_existing(path).is_err() {
        return None;
    }
    let canonical = std::fs::canonicalize(path).ok()?;
    let mut homes = Vec::new();
    if let Some(h) = home_dir {
        homes.push(h.canonicalize().unwrap_or_else(|_| h.to_path_buf()));
    }
    for var in ["HOME", "USERPROFILE"] {
        if let Ok(val) = std::env::var(var) {
            let t = val.trim();
            if !t.is_empty() {
                let p = PathBuf::from(t);
                let c = p.canonicalize().unwrap_or(p);
                if !homes.contains(&c) {
                    homes.push(c);
                }
            }
        }
    }
    if check_remote_host_file_allowed_with_context(&canonical, &homes, blocked_roots).is_err() {
        return None;
    }
    if is_protected_peer_config_path(&canonical) {
        return None;
    }
    Some(path.to_path_buf())
}

fn is_codex_rollout_timestamp(prefix: &str) -> bool {
    prefix.len() >= 10
        && prefix.contains('T')
        && prefix
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'-' | b'T'))
}

fn find_codex_session_path(codex_home: &Path, session_id: &str) -> Option<PathBuf> {
    if !is_safe_session_token(session_id) || uuid::Uuid::parse_str(session_id).is_err() {
        return None;
    }
    let rollout_suffix = format!("-{session_id}.jsonl");
    let exact_name = format!("{session_id}.jsonl");
    let matches_name = |name: &str| {
        name == exact_name
            || name
                .strip_prefix("rollout-")
                .and_then(|rest| rest.strip_suffix(&rollout_suffix))
                .is_some_and(is_codex_rollout_timestamp)
    };

    // 1. Primary `${CODEX_HOME}/sessions/YYYY/MM/DD/rollout-*-<session_id>.jsonl`
    let sessions_root = codex_home.join("sessions");
    if let Ok(sessions) = PinnedContainmentRoot::open(&sessions_root) {
        if let Ok(mut years) = sessions.child_names_bounded(MAX_SCAN_DIRS) {
            years.sort_by(|a, b| b.cmp(a));
            for year in years {
                let Ok(year_dir) = sessions.open_child_dir(&year) else {
                    continue;
                };
                let Ok(mut months) = year_dir.child_names_bounded(MAX_SCAN_DIRS) else {
                    continue;
                };
                months.sort_by(|a, b| b.cmp(a));
                for month in months {
                    let Ok(month_dir) = year_dir.open_child_dir(&month) else {
                        continue;
                    };
                    let Ok(mut days) = month_dir.child_names_bounded(MAX_SCAN_DIRS) else {
                        continue;
                    };
                    days.sort_by(|a, b| b.cmp(a));
                    for day in days {
                        let Ok(day_dir) = month_dir.open_child_dir(&day) else {
                            continue;
                        };
                        let Ok(mut files) = day_dir.child_names_bounded(MAX_SCAN_FILES) else {
                            continue;
                        };
                        files.sort_by(|a, b| b.cmp(a));
                        for file in files {
                            if !matches_name(&file) {
                                continue;
                            }
                            if day_dir
                                .open_contained_regular_file(std::slice::from_ref(&file))
                                .is_ok()
                            {
                                return Some(
                                    sessions_root
                                        .join(&year)
                                        .join(&month)
                                        .join(&day)
                                        .join(&file),
                                );
                            }
                        }
                    }
                }
            }
        }
    }

    // 2. Fallback `${CODEX_HOME}/archived_sessions/rollout-*-<session_id>.jsonl`
    let archived_root = codex_home.join("archived_sessions");
    if let Ok(archived) = PinnedContainmentRoot::open(&archived_root) {
        if let Ok(mut files) = archived.child_names_bounded(MAX_SCAN_FILES) {
            files.sort_by(|a, b| b.cmp(a));
            for file in files {
                if !matches_name(&file) {
                    continue;
                }
                if archived
                    .open_contained_regular_file(std::slice::from_ref(&file))
                    .is_ok()
                {
                    return Some(archived_root.join(&file));
                }
            }
        }
    }

    None
}

fn is_safe_session_token(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_SESSION_ID_LEN
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn is_clean_absolute_candidate(raw: &str) -> bool {
    if raw.is_empty()
        || raw != raw.trim()
        || raw.contains('\0')
        || raw.chars().any(|c| c.is_control())
    {
        return false;
    }
    let path = Path::new(raw);
    if !path.is_absolute() {
        return false;
    }
    !path
        .components()
        .any(|c| matches!(c, Component::ParentDir))
}

fn is_protected_peer_config_path(path: &Path) -> bool {
    let raw = path.to_string_lossy();
    let parts: Vec<String> = raw
        .split(['/', '\\'])
        .filter(|s| !s.is_empty())
        .map(|s| s.to_ascii_lowercase())
        .collect();
    let Some(last) = parts.last().map(String::as_str) else {
        return true;
    };
    if matches!(
        last,
        ".claude.json" | "auth.json" | ".mcp.json" | "mcp_config.json" | "vault.json"
    ) {
        return true;
    }
    if parts.windows(2).any(|w| {
        (w[0] == ".claude" && w[1].starts_with("settings") && w[1].ends_with(".json"))
            || (w[0] == ".codex" && w[1] == "config.toml")
            || (w[0] == ".gemini" && w[1] == "settings.json")
            || (w[0] == ".git" && w[1] == "config")
    }) {
        return true;
    }
    false
}

fn percent_encode_cwd(cwd: &str) -> String {
    let mut out = String::with_capacity(cwd.len());
    for byte in cwd.as_bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(*byte as char);
        } else {
            use std::fmt::Write;
            let _ = write!(out, "%{byte:02X}");
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    #[test]
    fn relative_codex_home_falls_back_to_the_account_codex_dir() {
        let home = std::env::temp_dir().join("acr-peer-codex-home");
        let fallback = Some(home.join(".codex"));
        for host in [".codex", "rel/codex", ""] {
            let host = Some(std::ffi::OsStr::new(host));
            assert_eq!(codex_home_root(host, Some(&home)), fallback);
        }
        let absolute = home.join("custom-codex");
        assert_eq!(
            codex_home_root(Some(absolute.as_os_str()), Some(&home)),
            Some(absolute)
        );
    }

    fn temp_dir(prefix: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("{prefix}-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn resolves_claude_acp_and_codex_transcripts_and_rejects_traversal_and_credentials() {
        let root = temp_dir("acr-peer-transcripts");
        let home = root.join("home");
        let codex_home = home.join(".codex");
        let agy_brain = home.join(".gemini").join("antigravity-cli").join("brain");

        // Claude session file
        let claude_sid = Uuid::new_v4().to_string();
        let claude_dir = home.join(".claude").join("projects").join("repo-slug");
        std::fs::create_dir_all(&claude_dir).unwrap();
        let claude_file = claude_dir.join(format!("{claude_sid}.jsonl"));
        std::fs::write(&claude_file, "{\"type\":\"user\"}\n").unwrap();

        let resolved_claude = resolve_seat_session_transcript_path_with_roots(
            HarnessKind::ClaudeCode,
            &claude_sid,
            None,
            Some(&home),
            Some(&home.join(".claude")),
            Some(&codex_home),
            Some(&agy_brain),
            &[],
        );
        assert_eq!(resolved_claude.as_deref(), Some(claude_file.as_path()));

        // Antigravity ACP transcript
        let agy_sid = Uuid::new_v4().to_string();
        let agy_logs = agy_brain.join(&agy_sid).join(".system_generated").join("logs");
        std::fs::create_dir_all(&agy_logs).unwrap();
        let agy_file = agy_logs.join("transcript.jsonl");
        std::fs::write(&agy_file, "{}\n").unwrap();

        let resolved_agy = resolve_seat_session_transcript_path_with_roots(
            HarnessKind::Acp,
            &agy_sid,
            None,
            Some(&home),
            Some(&home.join(".claude")),
            Some(&codex_home),
            Some(&agy_brain),
            &[],
        );
        assert_eq!(resolved_agy.as_deref(), Some(agy_file.as_path()));

        // Codex rollout transcript under sessions/YYYY/MM/DD/
        let codex_sid = "019a2b3c-4d5e-7f80-9a0b-1c2d3e4f5a6b";
        let codex_day = codex_home.join("sessions").join("2026").join("12").join("19");
        std::fs::create_dir_all(&codex_day).unwrap();
        let codex_file = codex_day.join(format!("rollout-2026-12-19T12-00-00-{codex_sid}.jsonl"));
        std::fs::write(&codex_file, "{}\n").unwrap();
        // Also place auth.json & config.toml to prove they are never returned.
        std::fs::write(codex_home.join("auth.json"), "{\"token\":\"secret\"}").unwrap();
        std::fs::write(codex_home.join("config.toml"), "model = \"gpt-5\"").unwrap();

        let resolved_codex = resolve_seat_session_transcript_path_with_roots(
            HarnessKind::Codex,
            codex_sid,
            None,
            Some(&home),
            Some(&home.join(".claude")),
            Some(&codex_home),
            Some(&agy_brain),
            &[],
        );
        assert_eq!(resolved_codex.as_deref(), Some(codex_file.as_path()));

        // Short suffix of a Codex session UUID must NEVER match.
        assert_eq!(
            resolve_seat_session_transcript_path_with_roots(
                HarnessKind::Codex,
                "1c2d3e4f5a6b",
                None,
                Some(&home),
                Some(&home.join(".claude")),
                Some(&codex_home),
                Some(&agy_brain),
                &[],
            ),
            None
        );

        // Codex fallback in archived_sessions/ (requires full UUID)
        let archived_sid = "019a2b3c-4d5e-7f80-9a0b-999999999999";
        let archived_dir = codex_home.join("archived_sessions");
        std::fs::create_dir_all(&archived_dir).unwrap();
        let archived_file =
            archived_dir.join(format!("rollout-2026-11-01T00-00-00-{archived_sid}.jsonl"));
        std::fs::write(&archived_file, "{}\n").unwrap();
        let resolved_archived = resolve_seat_session_transcript_path_with_roots(
            HarnessKind::Codex,
            archived_sid,
            None,
            Some(&home),
            Some(&home.join(".claude")),
            Some(&codex_home),
            Some(&agy_brain),
            &[],
        );
        assert_eq!(resolved_archived.as_deref(), Some(archived_file.as_path()));

        // Traversal / credential IDs must always return None.
        for bad in ["../auth.json", "../../config.toml", "a/b", "a\\b", "..", ""] {
            assert_eq!(
                resolve_seat_session_transcript_path_with_roots(
                    HarnessKind::Codex,
                    bad,
                    None,
                    Some(&home),
                    Some(&home.join(".claude")),
                    Some(&codex_home),
                    Some(&agy_brain),
                    &[],
                ),
                None
            );
            assert_eq!(
                resolve_seat_session_transcript_path_with_roots(
                    HarnessKind::ClaudeCode,
                    bad,
                    None,
                    Some(&home),
                    Some(&home.join(".claude")),
                    Some(&codex_home),
                    Some(&agy_brain),
                    &[],
                ),
                None
            );
        }

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn peer_read_access_enforces_project_scope_exact_session_and_blocked_secrets() {
        let root = temp_dir("acr-peer-registry");
        let peer_a_ws = root.join("peer-a-ws");
        let peer_b_ws = root.join("peer-b-ws");
        let sessions_dir = root.join("sessions");
        std::fs::create_dir_all(peer_a_ws.join("src")).unwrap();
        std::fs::create_dir_all(peer_a_ws.join(".claude")).unwrap();
        std::fs::create_dir_all(peer_b_ws.join("src")).unwrap();
        std::fs::create_dir_all(&sessions_dir).unwrap();

        let peer_a_file = peer_a_ws.join("src").join("lib.rs");
        let peer_a_env = peer_a_ws.join(".env");
        let peer_a_claude_cfg = peer_a_ws.join(".claude").join("settings.json");
        let peer_b_file = peer_b_ws.join("src").join("main.rs");
        let peer_a_session = sessions_dir.join("sess-a.jsonl");
        let sibling_session = sessions_dir.join("sess-other.jsonl");
        let auth_json = sessions_dir.join("auth.json");
        std::fs::write(&peer_a_file, "pub fn ok() {}\n").unwrap();
        std::fs::write(&peer_a_env, "SECRET=1\n").unwrap();
        std::fs::write(&peer_a_claude_cfg, "{}\n").unwrap();
        std::fs::write(&peer_b_file, "fn main() {}\n").unwrap();
        std::fs::write(&peer_a_session, "{}\n").unwrap();
        std::fs::write(&sibling_session, "{}\n").unwrap();
        std::fs::write(&auth_json, "{}\n").unwrap();

        let registry = PeerReadAccessRegistry::new(vec![]);
        let peers = vec![
            PeerReadAccessEntry {
                seat_id: "seat-caller".into(),
                project_id: "proj-1".into(),
                workspace_path: None,
                session_path: None,
            },
            PeerReadAccessEntry {
                seat_id: "seat-peer-a".into(),
                project_id: "proj-1".into(),
                workspace_path: Some(peer_a_ws.clone()),
                session_path: Some(peer_a_session.clone()),
            },
            PeerReadAccessEntry {
                seat_id: "seat-peer-b".into(),
                project_id: "proj-2".into(),
                workspace_path: Some(peer_b_ws.clone()),
                session_path: None,
            },
        ];

        // Scoped to projects: same-project allowed, cross-project denied.
        registry.update(true, peers.clone());
        assert!(registry.is_peer_read_allowed("seat-caller", &peer_a_file.to_string_lossy()));
        assert!(registry.is_peer_read_allowed("seat-caller", &peer_a_session.to_string_lossy()));
        assert!(!registry.is_peer_read_allowed("seat-caller", &peer_b_file.to_string_lossy()));
        // Sibling transcript, parent dir, .env, .claude/settings.json, and auth.json are ALL denied.
        assert!(!registry.is_peer_read_allowed("seat-caller", &sibling_session.to_string_lossy()));
        assert!(!registry.is_peer_read_allowed("seat-caller", &sessions_dir.to_string_lossy()));
        assert!(!registry.is_peer_read_allowed("seat-caller", &peer_a_env.to_string_lossy()));
        assert!(!registry.is_peer_read_allowed("seat-caller", &peer_a_claude_cfg.to_string_lossy()));
        assert!(!registry.is_peer_read_allowed("seat-caller", &auth_json.to_string_lossy()));

        // Unscoped across projects: cross-project peer workspace now allowed.
        registry.update(false, peers);
        assert!(registry.is_peer_read_allowed("seat-caller", &peer_b_file.to_string_lossy()));
        // Unknown/retired caller always fails closed.
        assert!(!registry.is_peer_read_allowed("seat-retired", &peer_a_file.to_string_lossy()));
        // Peer directory itself is never auto-approved (only direct regular files).
        assert!(!registry.is_peer_read_allowed("seat-caller", &peer_a_ws.to_string_lossy()));

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn peer_read_access_allows_managed_worktrees_under_data_dir_while_blocking_daemon_files() {
        let root = temp_dir("acr-peer-datadir");
        let data_dir = root.join("data");
        let worktrees_dir = data_dir.join("worktrees");
        let workspaces_dir = data_dir.join("workspaces");
        let blobs_dir = data_dir.join("blobs");
        let wt_ws = worktrees_dir.join("proj-1").join("seat-peer");
        let app_ws = workspaces_dir.join("proj-2");
        std::fs::create_dir_all(wt_ws.join("src")).unwrap();
        std::fs::create_dir_all(&app_ws).unwrap();
        std::fs::create_dir_all(&blobs_dir).unwrap();

        let wt_file = wt_ws.join("src").join("lib.rs");
        let app_file = app_ws.join("notes.md");
        let db_file = data_dir.join("guild.sqlite");
        let blob_file = blobs_dir.join("artifact.txt");
        std::fs::write(&wt_file, "pub fn ok() {}\n").unwrap();
        std::fs::write(&app_file, "# notes\n").unwrap();
        std::fs::write(&db_file, "sqlite").unwrap();
        std::fs::write(&blob_file, "blob").unwrap();

        let registry = PeerReadAccessRegistry::new_with_allowed_data_subroots(
            vec![data_dir.clone(), blobs_dir.clone()],
            vec![worktrees_dir.clone(), workspaces_dir.clone()],
        );
        registry.update(
            false,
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
                    workspace_path: Some(wt_ws.clone()),
                    session_path: None,
                },
                PeerReadAccessEntry {
                    seat_id: "seat-app".into(),
                    project_id: "proj-2".into(),
                    workspace_path: Some(app_ws.clone()),
                    session_path: None,
                },
            ],
        );

        assert!(registry.is_peer_read_allowed("seat-caller", &wt_file.to_string_lossy()));
        assert!(registry.is_peer_read_allowed("seat-caller", &app_file.to_string_lossy()));
        assert!(!registry.is_peer_read_allowed("seat-caller", &db_file.to_string_lossy()));
        assert!(!registry.is_peer_read_allowed("seat-caller", &blob_file.to_string_lossy()));

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn peer_read_access_allows_default_home_dot_agent_connect_worktrees_while_blocking_secrets() {
        let home = temp_dir("acr-peer-default-home");
        let data_dir = home.join(".agent-connect");
        let worktrees_dir = data_dir.join("worktrees");
        let workspaces_dir = data_dir.join("workspaces");
        let wt_ws = worktrees_dir.join("proj-1").join("seat-peer");
        std::fs::create_dir_all(wt_ws.join("src")).unwrap();
        std::fs::create_dir_all(&workspaces_dir).unwrap();

        let allowed_file = wt_ws.join("src").join("main.rs");
        let wt_auth_file = wt_ws.join("auth.json");
        let wt_env_file = wt_ws.join(".env");
        let db_file = data_dir.join("guild.sqlite");
        std::fs::write(&allowed_file, "fn main() {}\n").unwrap();
        std::fs::write(&wt_auth_file, "{\"token\":\"secret\"}\n").unwrap();
        std::fs::write(&wt_env_file, "SECRET=1\n").unwrap();
        std::fs::write(&db_file, "sqlite").unwrap();

        let registry = PeerReadAccessRegistry::new_with_allowed_data_subroots(
            vec![data_dir.clone()],
            vec![worktrees_dir.clone(), workspaces_dir.clone()],
        );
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
                    workspace_path: Some(wt_ws.clone()),
                    session_path: None,
                },
            ],
        );

        let homes = vec![std::fs::canonicalize(&home).unwrap()];
        assert!(
            registry.is_peer_read_allowed_with_homes(
                "seat-caller",
                &allowed_file.to_string_lossy(),
                &homes,
            ),
            "validated worktree under ~/.agent-connect/worktrees must be readable by peers"
        );
        assert!(
            !registry.is_peer_read_allowed_with_homes(
                "seat-caller",
                &db_file.to_string_lossy(),
                &homes,
            ),
            "~/.agent-connect/guild.sqlite must remain blocked"
        );
        assert!(
            !registry.is_peer_read_allowed_with_homes(
                "seat-caller",
                &wt_auth_file.to_string_lossy(),
                &homes,
            ),
            "auth.json inside a managed worktree must remain blocked"
        );
        assert!(
            !registry.is_peer_read_allowed_with_homes(
                "seat-caller",
                &wt_env_file.to_string_lossy(),
                &homes,
            ),
            ".env inside a managed worktree must remain blocked"
        );

        let _ = std::fs::remove_dir_all(&home);
    }
}
