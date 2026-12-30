//! Symlink & reparse-point-safe workspace file reader for immutable artifact pinning (P0-09, G7).
//!
//! Defends against:
//! - Path traversal (`..`, absolute paths, Windows drive/ADS prefixes)
//! - Symlinks / directory junctions / reparse points targeting `~/.ssh` or outside the workspace
//! - Intermediate parent-directory swap TOCTOU races:
//!   - Unix: component-by-component `openat` with `libc::O_NOFOLLOW | libc::O_CLOEXEC` relative to a
//!     trusted root directory descriptor (`O_DIRECTORY` on every parent segment).
//!   - Windows: opens the trusted root directory handle AND the target file handle with
//!     `FILE_FLAG_OPEN_REPARSE_POINT`, resolves both handles with growth-retry
//!     `GetFinalPathNameByHandleW`, explicitly qualifies DOS / UNC namespaces (rejecting raw
//!     `\\?\Volume{...}` and device namespaces), and checks containment on the opened handles.
//! - Memory exhaustion (OOM) on multi-GB files via hard streaming byte ceiling.

use std::fs;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use sha2::{Digest, Sha256};

use crate::error::{CoreError, CoreResult, RejectionCode};

/// Default hard ceiling for pinned Whiteboard artifacts (10 MiB, prevents 2 GB OOM in G7).
pub const MAX_PINNED_ARTIFACT_BYTES: u64 = 10 * 1024 * 1024;

/// Verified immutable artifact read result ready to persist into content-addressed blob storage.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedArtifactBlob {
    pub normalized_rel_path: String,
    pub sha256_hex: String,
    pub byte_size: i64,
    pub bytes: Vec<u8>,
}

/// Bounded containment-verified workspace file prefix read result (allows clean truncation).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContainedWorkspaceFilePrefix {
    pub normalized_rel_path: String,
    pub total_byte_size: i64,
    pub truncated: bool,
    pub bytes: Vec<u8>,
}

/// Validates that a canonicalized host file path is not inside a sensitive credential/key
/// directory or obvious secret file before allowing Remote PC (`companion:desktop`) read-only
/// access outside the bound project workspace.
///
/// Callers MUST pass an already-canonicalized path (after resolving symlinks/junctions) so
/// symlinks targeting blocked directories cannot bypass this check.
pub fn check_remote_host_file_allowed(canonical_path: &Path) -> CoreResult<()> {
    check_remote_host_file_allowed_with_data_dirs(canonical_path, &[])
}

/// Validates that a canonicalized host file path is not inside `extra_blocked_roots`
/// (e.g. ACR's configured `data_dir` / `blobs_dir`), sensitive user/CLI credential paths,
/// OS credential stores, shell histories, or secret files before allowing Remote PC
/// (`companion:desktop`) read-only access outside the bound project workspace.
pub fn check_remote_host_file_allowed_with_data_dirs(
    canonical_path: &Path,
    extra_blocked_roots: &[PathBuf],
) -> CoreResult<()> {
    let mut homes = Vec::new();
    for var in ["HOME", "USERPROFILE"] {
        if let Ok(val) = std::env::var(var) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                let p = PathBuf::from(trimmed);
                let canon = p.canonicalize().unwrap_or(p);
                if !homes.contains(&canon) {
                    homes.push(canon);
                }
            }
        }
    }
    check_remote_host_file_allowed_with_context_and_subroots(
        canonical_path,
        &homes,
        extra_blocked_roots,
        &[],
    )
}

/// Checks remote host file policy while allowing validated managed workspace subroots (e.g.
/// `~/.agent-connect/worktrees` and `~/.agent-connect/workspaces`) inside ACR's data directory,
/// while still enforcing all non-workspace daemon data blocks and all sensitive-file leaf checks.
pub fn check_remote_host_file_allowed_with_data_dirs_and_allowed_subroots(
    canonical_path: &Path,
    extra_blocked_roots: &[PathBuf],
    allowed_data_subroots: &[PathBuf],
) -> CoreResult<()> {
    let mut homes: Vec<PathBuf> = Vec::new();
    for var in ["HOME", "USERPROFILE"] {
        if let Ok(val) = std::env::var(var) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                let p = PathBuf::from(trimmed);
                let canon = p.canonicalize().unwrap_or(p);
                if !homes.contains(&canon) {
                    homes.push(canon);
                }
            }
        }
    }
    check_remote_host_file_allowed_with_context_and_subroots(
        canonical_path,
        &homes,
        extra_blocked_roots,
        allowed_data_subroots,
    )
}

/// Testable core for `check_remote_host_file_allowed` with injectable user home directories.
pub fn check_remote_host_file_allowed_with_homes(
    canonical_path: &Path,
    home_dirs: &[PathBuf],
) -> CoreResult<()> {
    check_remote_host_file_allowed_with_context_and_subroots(canonical_path, home_dirs, &[], &[])
}

/// Full testable core for remote host file blocklist checks with injectable home directories
/// and explicit blocked roots (such as `config.data_dir` / custom `ACR_DATA_DIR`).
pub fn check_remote_host_file_allowed_with_context(
    canonical_path: &Path,
    home_dirs: &[PathBuf],
    extra_blocked_roots: &[PathBuf],
) -> CoreResult<()> {
    check_remote_host_file_allowed_with_context_and_subroots(
        canonical_path,
        home_dirs,
        extra_blocked_roots,
        &[],
    )
}

/// Full testable core for remote host file blocklist checks with injectable home directories,
/// explicit blocked roots, and narrowly exempted validated managed workspace subroots.
pub fn check_remote_host_file_allowed_with_context_and_subroots(
    canonical_path: &Path,
    home_dirs: &[PathBuf],
    extra_blocked_roots: &[PathBuf],
    allowed_data_subroots: &[PathBuf],
) -> CoreResult<()> {
    let blocked = |reason: &str| {
        CoreError::rejected(
            RejectionCode::Forbidden,
            format!("remote host file access blocked for sensitive path: {reason}"),
        )
    };

    let normalized_str = normalize_blocklist_path(canonical_path)?;
    let segments: Vec<&str> = normalized_str
        .split('/')
        .filter(|seg| !seg.is_empty())
        .collect();
    if segments.is_empty() {
        return Err(blocked("empty path"));
    }

    let matched_allowed_subroot_segs: Option<Vec<String>> =
        allowed_data_subroots.iter().find_map(|subroot| {
            let sub_norm = normalize_blocklist_path(subroot).ok()?;
            let sub_segs: Vec<String> = sub_norm
                .split('/')
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect();
            if !sub_segs.is_empty()
                && segments.len() > sub_segs.len()
                && segments
                    .iter()
                    .zip(sub_segs.iter())
                    .all(|(a, b)| *a == b.as_str())
            {
                Some(sub_segs)
            } else {
                None
            }
        });
    let in_allowed_data_subroot = matched_allowed_subroot_segs.is_some();

    // 0. Block ACR's entire configured data/blobs roots outright (covers `ACR_DATA_DIR`,
    // `run/local-user.token`, `run/dev-http.token`, `run/mcp-seat-*.json`, `vault.json`,
    // `guild.sqlite*`, etc. regardless of filename or directory layout), exempting ONLY the
    // ancestor container of a validated managed workspace subroot.
    for root in extra_blocked_roots {
        if let Ok(root_norm) = normalize_blocklist_path(root) {
            let root_segs: Vec<&str> = root_norm.split('/').filter(|s| !s.is_empty()).collect();
            if !root_segs.is_empty() && segments.starts_with(&root_segs) {
                let exempt_container = matched_allowed_subroot_segs.as_ref().is_some_and(|sub| {
                    sub.len() > root_segs.len()
                        && sub
                            .iter()
                            .zip(root_segs.iter())
                            .all(|(s, r)| s.as_str() == *r)
                });
                if !exempt_container {
                    return Err(blocked("application data directory"));
                }
            }
        }
    }

    // Strip optional leading Windows drive segment (`c:`) for OS-level path matching.
    let (has_drive, after_drive): (bool, &[&str]) = if segments[0].len() == 2
        && segments[0].as_bytes()[0].is_ascii_alphabetic()
        && segments[0].as_bytes()[1] == b':'
    {
        (true, &segments[1..])
    } else {
        (false, &segments[..])
    };

    // Reject Windows NTFS Alternate Data Streams (`C:\path\file.txt:stream`) or any stray colon
    // after the leading drive segment.
    if after_drive.iter().any(|seg| seg.contains(':')) {
        return Err(blocked("NTFS alternate data stream or device colon"));
    }

    // 1. OS-level system credential / registry / secret paths.
    const BLOCKED_UNIX_PREFIXES: &[&[&str]] = &[
        &["etc", "shadow"],
        &["etc", "gshadow"],
        &["etc", "sudoers"],
        &["etc", "sudoers.d"],
        &["etc", "ssl", "private"],
        &["etc", "security"],
        &["private", "etc", "shadow"],
        &["private", "etc", "sudoers"],
        &["private", "etc", "sudoers.d"],
        &["private", "etc", "ssl", "private"],
        &["private", "etc", "security"],
        &["private", "var", "root"],
        &["var", "root"],
        &["root", ".ssh"],
        &["root", ".gnupg"],
        &["root", ".aws"],
        &["root", ".kube"],
    ];
    const BLOCKED_UNIX_ACR_DATA_PREFIXES: &[&[&str]] = &[&["root", ".agent-connect"]];
    const BLOCKED_WIN_PREFIXES: &[&[&str]] = &[
        &["windows", "system32", "config"],
        &["windows", "repair"],
        &["windows", "ntds"],
        &["programdata", "microsoft", "crypto"],
        &["programdata", "microsoft", "vault"],
    ];
    if !has_drive {
        for prefix in BLOCKED_UNIX_PREFIXES {
            if after_drive.starts_with(prefix) {
                return Err(blocked("system credential path"));
            }
        }
        if !in_allowed_data_subroot {
            for prefix in BLOCKED_UNIX_ACR_DATA_PREFIXES {
                if after_drive.starts_with(prefix) {
                    return Err(blocked("system credential path"));
                }
            }
        }
        if matches!(after_drive.first(), Some(&"proc") | Some(&"sys")) {
            return Err(blocked("kernel procfs/sysfs pseudo-filesystem"));
        }
    } else {
        for prefix in BLOCKED_WIN_PREFIXES {
            if after_drive.starts_with(prefix) {
                return Err(blocked("Windows system credential store"));
            }
        }
    }

    // 2. Home-relative sensitive credential / key / browser-secret / ACR data directories.
    const BLOCKED_ACR_DATA_HOME_PREFIXES: &[&[&str]] = &[
        // ACR's entire default data directory (tokens, vault, SQLite + WAL/SHM, MCP configs).
        &[".agent-connect"],
        &["appdata", "roaming", "agent-connect"],
        &["appdata", "local", "agent-connect"],
        &["library", "application support", "agent-connect"],
        &[".local", "share", "agent-connect"],
        &[".config", "agent-connect"],
    ];
    const BLOCKED_HOME_PREFIXES: &[&[&str]] = &[
        // Cloud, SSH, GPG, container, VCS, package manager, and IaC credentials.
        &[".ssh"],
        &[".gnupg"],
        &[".aws"],
        &[".kube"],
        &[".azure"],
        &[".gcloud"],
        &[".cloudflared"],
        &[".config", "gcloud"],
        &["appdata", "roaming", "gcloud"],
        &[".docker"],
        &[".config", "gh"],
        &[".config", "git", "credentials"],
        &["appdata", "roaming", "github cli"],
        &["appdata", "local", "github cli"],
        &[".cargo", "credentials"],
        &[".cargo", "credentials.toml"],
        &[".terraform.d"],
        &["appdata", "roaming", "terraform.d"],
        &[".composer", "auth.json"],
        &["appdata", "roaming", "composer", "auth.json"],
        &[".gem", "credentials"],
        &[".nuget", "nuget.config"],
        &["appdata", "roaming", "nuget", "nuget.config"],
        &[".m2", "settings.xml"],
        &[".m2", "settings-security.xml"],
        &[".gradle", "gradle.properties"],
        &[".vault-token"],
        &[".claude.json"],
        &[".claude", "settings.json"],
        &[".codex", "config.toml"],
        &[".gemini", "settings.json"],
        &[".config", "opencode", "auth.json"],
        &[".local", "share", "opencode", "auth.json"],
        // Shell startup scripts that frequently export API keys.
        &[".bashrc"],
        &[".bash_profile"],
        &[".zshrc"],
        &[".zprofile"],
        &[".profile"],
        // Password managers & OS keyrings/keychains.
        &[".password-store"],
        &[".1password"],
        &[".config", "1password"],
        &[".bitwarden"],
        &[".config", "bitwarden"],
        &[".local", "share", "keyrings"],
        &["library", "keychains"],
        &["appdata", "local", "microsoft", "credentials"],
        &["appdata", "roaming", "microsoft", "credentials"],
        &["appdata", "roaming", "microsoft", "protect"],
        &["appdata", "local", "microsoft", "vault"],
        &["appdata", "roaming", "microsoft", "vault"],
        &["appdata", "roaming", "microsoft", "systemcertificates"],
        &["appdata", "roaming", "microsoft", "crypto"],
        // PowerShell PSReadLine command history.
        &[
            "appdata",
            "roaming",
            "microsoft",
            "windows",
            "powershell",
            "psreadline",
        ],
        // Browser credential / cookie profiles.
        &["appdata", "local", "google", "chrome", "user data"],
        &["appdata", "local", "microsoft", "edge", "user data"],
        &["appdata", "local", "bravesoftware", "brave-browser", "user data"],
        &["appdata", "roaming", "mozilla", "firefox", "profiles"],
        &["library", "application support", "google", "chrome"],
        &["library", "application support", "firefox", "profiles"],
        &[".config", "google-chrome"],
        &[".config", "chromium"],
        &[".mozilla", "firefox"],
    ];

    let check_home_rel = |rel: &[&str]| -> CoreResult<()> {
        if !in_allowed_data_subroot {
            for prefix in BLOCKED_ACR_DATA_HOME_PREFIXES {
                if rel.starts_with(prefix) {
                    return Err(blocked("sensitive user credential directory"));
                }
            }
        }
        for prefix in BLOCKED_HOME_PREFIXES {
            if rel.starts_with(prefix) {
                return Err(blocked("sensitive user credential directory"));
            }
        }
        // Protect agent CLI credential/auth/token files under `.claude`, `.codex`, `.gemini`,
        // and `.opencode`, while continuing to allow non-secret artifacts such as
        // `.gemini/antigravity-cli/brain/...` screenshots and `.claude/projects/...` transcripts.
        if let Some(&first) = rel.first() {
            if matches!(first, ".claude" | ".codex" | ".gemini" | ".opencode") {
                let leaf = rel.last().copied().unwrap_or("");
                if matches!(
                    leaf,
                    ".credentials.json"
                        | "credentials.json"
                        | "auth.json"
                        | "oauth_creds.json"
                        | "google_accounts.json"
                        | "accounts.json"
                        | "tokens.json"
                        | "token.json"
                        | "api_key"
                        | "api_keys.json"
                ) || leaf.contains("credential")
                    || leaf.contains("oauth")
                    || leaf.contains("secret")
                    || leaf.starts_with("auth.")
                    || leaf.ends_with(".token")
                {
                    return Err(blocked("agent CLI credential file"));
                }
            }
        }
        Ok(())
    };

    // Match against explicit configured home directories.
    for home in home_dirs {
        if let Ok(home_norm) = normalize_blocklist_path(home) {
            let home_segs: Vec<&str> = home_norm.split('/').filter(|s| !s.is_empty()).collect();
            if !home_segs.is_empty() && segments.starts_with(&home_segs) {
                check_home_rel(&segments[home_segs.len()..])?;
            }
        }
    }
    // Also match standard multi-user home layouts (`/home/<user>/...`, `/Users/<user>/...`, `<drive>:/users/<user>/...`).
    if after_drive.len() >= 3 && matches!(after_drive[0], "home" | "users") {
        check_home_rel(&after_drive[2..])?;
    }

    // 3. Standalone private keys, keystores, `.env*` secret files, shell histories, and
    // credential filenames anywhere outside the bound workspace.
    if let Some(&file_name) = after_drive.last() {
        const BLOCKED_EXACT_NAMES: &[&str] = &[
            "id_rsa",
            "id_ed25519",
            "id_ecdsa",
            "id_dsa",
            "id_ed25519_sk",
            "id_ecdsa_sk",
            ".netrc",
            "_netrc",
            ".npmrc",
            ".pypirc",
            ".git-credentials",
            ".pgpass",
            "pgpass.conf",
            ".dockercfg",
            ".vault-token",
            ".credentials.json",
            "credentials.json",
            "credentials.tfrc.json",
            "oauth_creds.json",
            "google_accounts.json",
            "application_default_credentials.json",
            "login data",
            "logins.json",
            "key4.db",
            "cookies.sqlite",
            "ntds.dit",
            // Shell & REPL histories.
            ".bash_history",
            ".zsh_history",
            ".sh_history",
            ".fish_history",
            ".csh_history",
            ".tcsh_history",
            ".python_history",
            ".node_repl_history",
            ".psql_history",
            ".mysql_history",
            ".sqlite_history",
            ".irb_history",
            "consolehost_history.txt",
        ];
        const BLOCKED_EXTENSIONS: &[&str] = &[
            ".p12",
            ".pfx",
            ".pem",
            ".key",
            ".pkcs8",
            ".age",
            ".tfstate",
            ".tfstate.backup",
            ".kdbx",
            ".keychain",
            ".keychain-db",
            ".jks",
            ".keystore",
            ".ppk",
        ];
        let is_dotenv_secret = file_name == ".env"
            || (file_name.starts_with(".env.")
                && !matches!(
                    file_name,
                    ".env.example"
                        | ".env.sample"
                        | ".env.template"
                        | ".env.dist"
                        | ".env.defaults"
                ));
        if is_dotenv_secret
            || BLOCKED_EXACT_NAMES.contains(&file_name)
            || BLOCKED_EXTENSIONS.iter().any(|ext| file_name.ends_with(ext))
        {
            return Err(blocked("private key, secret env, history, or credential file"));
        }
    }

    Ok(())
}

/// Validates that a canonicalized directory is safe to bind as a project `repoPath`, rejecting:
/// - Filesystem roots (`/` or `C:\`)
/// - User home directory itself (`$HOME` / `%USERPROFILE%`)
/// - ACR's `data_dir` / `blobs_dir` or any ancestor/descendant of them (preventing a Remote PC
///   user from binding `~/` or `data_dir` as a project to bypass the host file blocklist!)
/// - Any sensitive directory covered by the remote host blocklist.
pub fn check_project_repo_root_allowed(
    canonical_repo: &Path,
    extra_blocked_roots: &[PathBuf],
) -> CoreResult<()> {
    let mut homes = Vec::new();
    for var in ["HOME", "USERPROFILE"] {
        if let Ok(val) = std::env::var(var) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                let p = PathBuf::from(trimmed);
                let canon = p.canonicalize().unwrap_or(p);
                if !homes.contains(&canon) {
                    homes.push(canon);
                }
            }
        }
    }
    check_project_repo_root_allowed_with_context(canonical_repo, &homes, extra_blocked_roots)
}

pub fn check_project_repo_root_allowed_with_context(
    canonical_repo: &Path,
    home_dirs: &[PathBuf],
    extra_blocked_roots: &[PathBuf],
) -> CoreResult<()> {
    let normalized = normalize_blocklist_path(canonical_repo)?;
    let segments: Vec<&str> = normalized.split('/').filter(|s| !s.is_empty()).collect();
    let after_drive: &[&str] = if segments.first().is_some_and(|s| {
        s.len() == 2 && s.as_bytes()[0].is_ascii_alphabetic() && s.as_bytes()[1] == b':'
    }) {
        &segments[1..]
    } else {
        &segments[..]
    };
    if after_drive.is_empty() {
        return Err(CoreError::rejected(
            RejectionCode::Forbidden,
            "cannot bind a filesystem root as a project folder",
        ));
    }
    for home in home_dirs {
        if let Ok(home_norm) = normalize_blocklist_path(home) {
            let home_segs: Vec<&str> = home_norm.split('/').filter(|s| !s.is_empty()).collect();
            if !home_segs.is_empty() && segments == home_segs {
                return Err(CoreError::rejected(
                    RejectionCode::Forbidden,
                    "cannot bind the user home directory itself as a project folder",
                ));
            }
        }
    }
    for root in extra_blocked_roots {
        if let Ok(root_norm) = normalize_blocklist_path(root) {
            let root_segs: Vec<&str> = root_norm.split('/').filter(|s| !s.is_empty()).collect();
            if !root_segs.is_empty()
                && (segments.starts_with(&root_segs) || root_segs.starts_with(&segments))
            {
                return Err(CoreError::rejected(
                    RejectionCode::Forbidden,
                    "project folder cannot overlap the Agent Connect data directory",
                ));
            }
        }
    }
    check_remote_host_file_allowed_with_context(canonical_repo, home_dirs, extra_blocked_roots)
}

fn normalize_blocklist_path(path: &Path) -> CoreResult<String> {
    let raw = path.to_string_lossy();
    let trimmed = if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
        return Err(CoreError::rejected(
            RejectionCode::Forbidden,
            format!("UNC network paths are blocked for remote file access: {rest}"),
        ));
    } else if let Some(rest) = raw.strip_prefix(r"\\?\") {
        rest
    } else if raw.starts_with(r"\\") {
        return Err(CoreError::rejected(
            RejectionCode::Forbidden,
            "UNC or device namespace paths are blocked for remote file access",
        ));
    } else {
        raw.as_ref()
    };
    Ok(trimmed.replace('\\', "/").to_ascii_lowercase())
}

/// Validates and normalizes a relative workspace artifact path into clean non-traversal segments.
pub fn validate_relative_artifact_segments(rel_path: &str) -> CoreResult<Vec<String>> {
    let rel = Path::new(rel_path);
    if rel.is_absolute() {
        return Err(CoreError::rejected(
            RejectionCode::Forbidden,
            "artifact relative path must not be absolute",
        ));
    }

    let mut clean_segments: Vec<String> = Vec::new();
    for component in rel.components() {
        match component {
            Component::Normal(seg) => {
                let seg_str = seg.to_str().ok_or_else(|| {
                    CoreError::rejected(
                        RejectionCode::InvalidInput,
                        "artifact path contains non-UTF-8 segment",
                    )
                })?;
                if seg_str.is_empty() || seg_str.contains('\0') {
                    return Err(CoreError::rejected(
                        RejectionCode::InvalidInput,
                        "artifact path segment is invalid",
                    ));
                }
                if seg_str.contains(':') {
                    return Err(CoreError::rejected(
                        RejectionCode::Forbidden,
                        "artifact path cannot contain drive/ADS colons",
                    ));
                }
                clean_segments.push(seg_str.to_string());
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(CoreError::rejected(
                    RejectionCode::Forbidden,
                    "artifact path traversal outside workspace root is forbidden",
                ));
            }
        }
    }

    if clean_segments.is_empty() {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "artifact relative path must reference a file",
        ));
    }
    Ok(clean_segments)
}

/// Validates and normalizes a safe relative filename for a generated in-memory artifact.
pub fn sanitize_generated_artifact_filename(filename: &str) -> CoreResult<String> {
    let trimmed = filename.trim();
    if trimmed.is_empty() || trimmed.len() > 255 {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "generated artifact filename must be 1..=255 bytes",
        ));
    }
    if trimmed.chars().any(char::is_control) {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "generated artifact filename cannot contain control characters",
        ));
    }
    if trimmed.starts_with('/') || trimmed.starts_with('\\') {
        return Err(CoreError::rejected(
            RejectionCode::Forbidden,
            "generated artifact filename must be relative",
        ));
    }
    let normalized_input = trimmed.replace('\\', "/");
    let segments = validate_relative_artifact_segments(&normalized_input)?;
    let joined = segments.join("/");
    if joined.len() > 255 {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "generated artifact filename exceeds 255 bytes",
        ));
    }
    Ok(joined)
}

/// Resolves and streams a relative file strictly inside `workspace_root`, rejecting every
/// symlink/reparse point along the path and aborting cleanly if size exceeds `max_bytes`.
pub fn read_contained_workspace_artifact(
    workspace_root: &Path,
    rel_path: &str,
    max_bytes: u64,
) -> CoreResult<VerifiedArtifactBlob> {
    if !workspace_root.is_absolute() {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "workspace_root must be an absolute path",
        ));
    }

    let clean_segments = validate_relative_artifact_segments(rel_path)?;

    let mut file = open_contained_regular_file(workspace_root, &clean_segments)?;
    let opened_meta = file
        .metadata()
        .map_err(|e| CoreError::Storage(format!("failed to stat opened artifact handle: {e}")))?;
    if !opened_meta.is_file() || is_symlink_or_reparse(&opened_meta) {
        return Err(CoreError::rejected(
            RejectionCode::Forbidden,
            "opened artifact handle is not a regular non-reparse file",
        ));
    }
    if opened_meta.len() > max_bytes {
        return Err(CoreError::rejected(
            RejectionCode::PolicyDenied,
            format!(
                "opened artifact size ({} bytes) exceeds maximum allowed ceiling ({max_bytes} bytes)",
                opened_meta.len()
            ),
        ));
    }

    let mut hasher = Sha256::new();
    let mut bytes = Vec::with_capacity((opened_meta.len() as usize).min(65536));
    let mut chunk = [0u8; 16384];
    let mut total: u64 = 0;

    loop {
        let n = file
            .read(&mut chunk)
            .map_err(|e| CoreError::Storage(format!("failed reading artifact: {e}")))?;
        if n == 0 {
            break;
        }
        total = total.saturating_add(n as u64);
        if total > max_bytes {
            return Err(CoreError::rejected(
                RejectionCode::PolicyDenied,
                format!("artifact stream exceeded ceiling ({max_bytes} bytes) while reading"),
            ));
        }
        hasher.update(&chunk[..n]);
        bytes.extend_from_slice(&chunk[..n]);
    }

    let sha256_hex = hex::encode(hasher.finalize());
    let byte_size = i64::try_from(total).map_err(|_| {
        CoreError::rejected(RejectionCode::InvalidInput, "artifact byte size overflow")
    })?;

    Ok(VerifiedArtifactBlob {
        normalized_rel_path: clean_segments.join("/"),
        sha256_hex,
        byte_size,
        bytes,
    })
}

/// Resolves a relative file strictly inside `workspace_root` (rejecting traversal, symlinks,
/// and reparse points) and reads up to `max_bytes` bytes cleanly, reporting `truncated = true`
/// when the file exceeds `max_bytes`.
pub fn read_contained_workspace_prefix(
    workspace_root: &Path,
    rel_path: &str,
    max_bytes: u64,
) -> CoreResult<ContainedWorkspaceFilePrefix> {
    read_contained_workspace_prefix_verified(workspace_root, rel_path, max_bytes, |_| Ok(()))
}

/// Like [`read_contained_workspace_prefix`], but runs `verify_opened_path` against the live
/// opened OS file handle's resolved final path BEFORE reading any bytes (eliminates symlink-swap
/// TOCTOU races between path validation and file read).
pub fn read_contained_workspace_prefix_verified<F>(
    workspace_root: &Path,
    rel_path: &str,
    max_bytes: u64,
    verify_opened_path: F,
) -> CoreResult<ContainedWorkspaceFilePrefix>
where
    F: FnOnce(&Path) -> CoreResult<()>,
{
    let ContainedWorkspaceFile {
        normalized_rel_path,
        mut file,
        byte_size,
    } = open_contained_workspace_file(workspace_root, rel_path, verify_opened_path)?;

    let max_usize = usize::try_from(max_bytes).unwrap_or(usize::MAX);
    let mut bytes = Vec::with_capacity((byte_size as usize).min(max_usize).min(65536));
    let mut chunk = [0u8; 16384];
    let mut truncated = byte_size > max_bytes;
    let mut total_read: u64 = 0;

    loop {
        let remaining = max_bytes.saturating_sub(total_read);
        let to_read = if remaining == 0 {
            1
        } else {
            (chunk.len() as u64).min(remaining.saturating_add(1)) as usize
        };
        let n = file
            .read(&mut chunk[..to_read])
            .map_err(|e| CoreError::Storage(format!("failed reading workspace file: {e}")))?;
        if n == 0 {
            break;
        }
        let n_u64 = n as u64;
        if total_read.saturating_add(n_u64) > max_bytes {
            let take = max_bytes.saturating_sub(total_read) as usize;
            if take > 0 {
                bytes.extend_from_slice(&chunk[..take]);
            }
            truncated = true;
            break;
        }
        bytes.extend_from_slice(&chunk[..n]);
        total_read = total_read.saturating_add(n_u64);
    }

    let total_byte_size = i64::try_from(byte_size.max(total_read)).map_err(|_| {
        CoreError::rejected(
            RejectionCode::InvalidInput,
            "workspace file byte size overflow",
        )
    })?;

    Ok(ContainedWorkspaceFilePrefix {
        normalized_rel_path,
        total_byte_size,
        truncated,
        bytes,
    })
}

/// A workspace file opened after the containment check, for callers that read it in pieces.
#[derive(Debug)]
pub struct ContainedWorkspaceFile {
    pub normalized_rel_path: String,
    pub file: fs::File,
    pub byte_size: u64,
}

/// Opens a relative file strictly inside `workspace_root` (rejecting traversal, symlinks and reparse
/// points) and runs `verify_opened_path` against the opened handle's resolved final path before
/// anything is read from it.
pub fn open_contained_workspace_file<F>(
    workspace_root: &Path,
    rel_path: &str,
    verify_opened_path: F,
) -> CoreResult<ContainedWorkspaceFile>
where
    F: FnOnce(&Path) -> CoreResult<()>,
{
    if !workspace_root.is_absolute() {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "workspace_root must be an absolute path",
        ));
    }
    let clean_segments = validate_relative_artifact_segments(rel_path)?;
    let file = open_contained_regular_file(workspace_root, &clean_segments)?;
    let opened_meta = file
        .metadata()
        .map_err(|e| CoreError::Storage(format!("failed to stat opened workspace handle: {e}")))?;
    if !is_regular_disk_file(&file, &opened_meta) {
        return Err(CoreError::rejected(
            RejectionCode::Forbidden,
            "opened workspace handle is not a regular non-reparse file",
        ));
    }
    let opened_final_path = resolved_path_for_opened_file(&file, workspace_root, &clean_segments)?;
    verify_opened_path(&opened_final_path)?;
    Ok(ContainedWorkspaceFile {
        normalized_rel_path: clean_segments.join("/"),
        file,
        byte_size: opened_meta.len(),
    })
}

fn resolved_path_for_opened_file(
    file: &fs::File,
    workspace_root: &Path,
    clean_segments: &[String],
) -> CoreResult<PathBuf> {
    #[cfg(windows)]
    {
        let _ = (workspace_root, clean_segments);
        final_path_for_handle(file)
    }
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::io::AsRawFd;
        let proc_fd = PathBuf::from(format!("/proc/self/fd/{}", file.as_raw_fd()));
        if let Ok(target) = fs::read_link(&proc_fd) {
            return Ok(target);
        }
        let canonical_root = fs::canonicalize(workspace_root).map_err(|e| {
            CoreError::rejected(
                RejectionCode::NotFound,
                format!("cannot canonicalize file root: {e}"),
            )
        })?;
        Ok(canonical_root.join(clean_segments.join("/")))
    }
    #[cfg(target_os = "macos")]
    {
        use std::ffi::OsString;
        use std::os::unix::ffi::OsStringExt;
        use std::os::unix::io::AsRawFd;
        let mut buf = vec![0u8; libc::PATH_MAX as usize];
        let rc = unsafe { libc::fcntl(file.as_raw_fd(), libc::F_GETPATH, buf.as_mut_ptr()) };
        if rc != -1 {
            let len = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
            if len > 0 {
                buf.truncate(len);
                return Ok(PathBuf::from(OsString::from_vec(buf)));
            }
        }
        let canonical_root = fs::canonicalize(workspace_root).map_err(|e| {
            CoreError::rejected(
                RejectionCode::NotFound,
                format!("cannot canonicalize file root: {e}"),
            )
        })?;
        Ok(canonical_root.join(clean_segments.join("/")))
    }
    #[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
    {
        let _ = file;
        let canonical_root = fs::canonicalize(workspace_root).map_err(|e| {
            CoreError::rejected(
                RejectionCode::NotFound,
                format!("cannot canonicalize file root: {e}"),
            )
        })?;
        Ok(canonical_root.join(clean_segments.join("/")))
    }
}

/// Checks containment and regular-file status for a workspace path without reading file contents.
pub fn check_contained_workspace_file(workspace_root: &Path, rel_path: &str) -> CoreResult<String> {
    if !workspace_root.is_absolute() {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "workspace_root must be an absolute path",
        ));
    }
    let clean_segments = validate_relative_artifact_segments(rel_path)?;
    let file = open_contained_regular_file(workspace_root, &clean_segments)?;
    let opened_meta = file
        .metadata()
        .map_err(|e| CoreError::Storage(format!("failed to stat opened workspace handle: {e}")))?;
    if !opened_meta.is_file() || is_symlink_or_reparse(&opened_meta) {
        return Err(CoreError::rejected(
            RejectionCode::Forbidden,
            "opened workspace handle is not a regular non-reparse file",
        ));
    }
    Ok(clean_segments.join("/"))
}

/// What a containment-verified workspace path names.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ContainedEntryKind {
    File,
    Directory,
}

/// Opens a directory strictly below `root_dir` one pinned handle at a time. Every component is
/// opened relative to its parent's handle without following symlinks, junctions or other reparse
/// points, so the result can never escape `root_dir`.
fn open_contained_directory(
    root_dir: &Path,
    clean_segments: &[String],
) -> CoreResult<PinnedContainmentRoot> {
    validate_clean_relative_segments(clean_segments)?;
    if !root_dir.is_absolute() {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "workspace_root must be an absolute path",
        ));
    }
    let mut current = PinnedContainmentRoot::open(root_dir)?;
    for seg in clean_segments {
        current = current.open_child_dir(seg)?;
    }
    Ok(current)
}

/// Checks containment for a workspace directory without listing or reading it, returning its
/// normalized relative path. Uses the same trusted-root model as [`check_contained_workspace_file`].
pub fn check_contained_workspace_dir(workspace_root: &Path, rel_path: &str) -> CoreResult<String> {
    let clean_segments = validate_relative_artifact_segments(rel_path)?;
    let canonical_root = fs::canonicalize(workspace_root).map_err(|e| {
        CoreError::rejected(
            RejectionCode::NotFound,
            format!("cannot canonicalize workspace root: {e}"),
        )
    })?;
    open_contained_directory(&canonical_root, &clean_segments)?;
    Ok(clean_segments.join("/"))
}

/// Checks a workspace path that may name a regular file or a directory. Directories come back with
/// a trailing `/` (`src/features/`) so batch callers can tell them apart from files.
pub fn check_contained_workspace_entry(
    workspace_root: &Path,
    rel_path: &str,
) -> CoreResult<String> {
    match check_contained_workspace_file(workspace_root, rel_path) {
        Ok(path) => Ok(path),
        Err(file_err) => match check_contained_workspace_dir(workspace_root, rel_path) {
            Ok(dir) => Ok(format!("{dir}/")),
            Err(_) => Err(file_err),
        },
    }
}

/// Absolute display path of a pinned directory handle, mirroring the file branch below.
fn resolved_contained_dir_path(
    _dir: &PinnedContainmentRoot,
    workspace_root: &Path,
    segments: &[String],
) -> CoreResult<PathBuf> {
    #[cfg(windows)]
    {
        let _ = (workspace_root, segments);
        normalize_windows_verbatim_prefix(&final_path_for_handle(&_dir.root_handle)?)
    }
    #[cfg(not(windows))]
    {
        let root = workspace_root
            .canonicalize()
            .map_err(|error| CoreError::Storage(error.to_string()))?;
        let candidate = root.join(segments.join("/"));
        reject_symlink_or_reparse_ancestors_inner(&candidate, true)?;
        Ok(candidate)
    }
}

/// Resolves a regular workspace file or a directory after a fresh no-follow containment check,
/// returning its absolute path and kind. Files keep priority: a directory is only tried when the
/// path does not open as a regular file, and the file error is reported when neither matches.
pub fn resolve_contained_workspace_entry(
    workspace_root: &Path,
    rel_path: &str,
) -> CoreResult<(String, ContainedEntryKind)> {
    reject_symlink_or_reparse_ancestors_inner(workspace_root, true)?;
    let segments = validate_relative_artifact_segments(rel_path)?;
    let (path, kind) = match open_contained_regular_file_checked(workspace_root, &segments) {
        Ok((_file, _meta)) => {
            #[cfg(windows)]
            let path = normalize_windows_verbatim_prefix(&final_path_for_handle(&_file)?)?;
            #[cfg(not(windows))]
            let path = {
                let root = workspace_root
                    .canonicalize()
                    .map_err(|error| CoreError::Storage(error.to_string()))?;
                let candidate = root.join(segments.join("/"));
                reject_symlink_or_reparse_ancestors_inner(&candidate, true)?;
                candidate
            };
            (path, ContainedEntryKind::File)
        }
        Err(file_err) => {
            let Ok(dir) = open_contained_directory(workspace_root, &segments) else {
                return Err(file_err);
            };
            (
                resolved_contained_dir_path(&dir, workspace_root, &segments)?,
                ContainedEntryKind::Directory,
            )
        }
    };
    let path = path.into_os_string().into_string().map_err(|_| {
        CoreError::rejected(RejectionCode::InvalidInput, "workspace path is not Unicode")
    })?;
    Ok((path, kind))
}

/// Resolves a regular workspace file or directory after a fresh no-follow containment check.
pub fn resolve_contained_workspace_path(
    workspace_root: &Path,
    rel_path: &str,
) -> CoreResult<String> {
    resolve_contained_workspace_entry(workspace_root, rel_path).map(|(path, _)| path)
}

/// Returns true when the resolved MIME type represents UTF-8 displayable text/code/markup.
pub fn is_text_artifact_mime(mime: &str) -> bool {
    let base = mime
        .split(';')
        .next()
        .unwrap_or(mime)
        .trim()
        .to_ascii_lowercase();
    base.starts_with("text/")
        || matches!(
            base.as_str(),
            "application/json"
                | "application/xml"
                | "application/xhtml+xml"
                | "application/sql"
                | "application/javascript"
                | "application/typescript"
                | "application/x-sh"
                | "application/toml"
                | "application/yaml"
                | "image/svg+xml"
        )
}

/// Durably publishes bytes into `blobs_dir/<sha256[0..2]>/<sha256>` using atomic temp+fsync+publish
/// and verifies the resulting regular file SHA-256 before returning its blob path (P0-09).
pub fn publish_content_addressed_blob(
    blobs_dir: &Path,
    bytes: &[u8],
    sha256_hex: &str,
    max_bytes: u64,
) -> CoreResult<PathBuf> {
    static TMP_COUNTER: AtomicU64 = AtomicU64::new(0);
    let expected_size = u64::try_from(bytes.len()).map_err(|_| {
        CoreError::rejected(RejectionCode::InvalidInput, "artifact byte size overflow")
    })?;
    if expected_size > max_bytes {
        return Err(CoreError::rejected(
            RejectionCode::PolicyDenied,
            format!("artifact size ({expected_size} bytes) exceeds maximum allowed ceiling ({max_bytes} bytes)"),
        ));
    }
    let blob_path = content_addressed_blob_path(blobs_dir, sha256_hex)?;
    ensure_owner_dir(blobs_dir)?;
    if let Some(parent) = blob_path.parent() {
        let created_shard = !parent.exists();
        ensure_owner_dir(parent)?;
        if created_shard {
            sync_parent_dir(parent)?;
        }
    }
    if blob_path.exists() {
        sync_parent_dir(&blob_path)?;
        verify_regular_file_sha256(&blob_path, sha256_hex, expected_size, max_bytes)?;
        return Ok(blob_path);
    }

    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let pid = std::process::id();
    let mut created: Option<(PathBuf, fs::File)> = None;
    for _ in 0..8 {
        let seq = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let tmp_path = blob_path.with_extension(format!("tmp-{pid}-{nanos}-{seq}"));
        match fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)
        {
            Ok(f) => {
                created = Some((tmp_path, f));
                break;
            }
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(err) => {
                return Err(CoreError::Storage(format!(
                    "failed creating staging artifact blob: {err}"
                )));
            }
        }
    }
    let (tmp_path, mut tmp_file) = created.ok_or_else(|| {
        CoreError::Storage("failed allocating unique staging artifact blob path".into())
    })?;

    if let Err(err) = tmp_file.write_all(bytes).and_then(|_| tmp_file.sync_all()) {
        drop(tmp_file);
        let _ = fs::remove_file(&tmp_path);
        return Err(CoreError::Storage(format!(
            "failed writing or syncing artifact blob: {err}"
        )));
    }
    drop(tmp_file);

    let published = match publish_file_durable(&tmp_path, &blob_path) {
        Ok(did_publish) => did_publish,
        Err(err) => {
            let _ = fs::remove_file(&tmp_path);
            return Err(err);
        }
    };
    if !published {
        let _ = fs::remove_file(&tmp_path);
        sync_parent_dir(&blob_path)?;
    }
    verify_regular_file_sha256(&blob_path, sha256_hex, expected_size, max_bytes)?;
    Ok(blob_path)
}

/// Infers a stable MIME type for a workspace artifact from its extension, falling back to content sniffing.
pub fn infer_artifact_mime_type(rel_path: &str, bytes: &[u8]) -> &'static str {
    let ext = Path::new(rel_path)
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase);
    if let Some(ext) = ext.as_deref() {
        let from_ext = match ext {
            "html" | "htm" => Some("text/html"),
            "xhtml" => Some("application/xhtml+xml"),
            "md" | "markdown" | "mdx" => Some("text/markdown"),
            "css" => Some("text/css"),
            "js" | "mjs" | "cjs" => Some("text/javascript"),
            "ts" | "tsx" => Some("text/typescript"),
            "jsx" => Some("text/jsx"),
            "json" => Some("application/json"),
            "yaml" | "yml" => Some("text/yaml"),
            "toml" => Some("application/toml"),
            "xml" => Some("application/xml"),
            "csv" => Some("text/csv"),
            "rs" => Some("text/x-rust"),
            "py" => Some("text/x-python"),
            "sh" => Some("text/x-shellscript"),
            "sql" => Some("application/sql"),
            "svg" => Some("image/svg+xml"),
            "png" => Some("image/png"),
            "jpg" | "jpeg" => Some("image/jpeg"),
            "gif" => Some("image/gif"),
            "webp" => Some("image/webp"),
            "bmp" => Some("image/bmp"),
            "ico" => Some("image/x-icon"),
            "mp4" | "m4v" => Some("video/mp4"),
            "webm" => Some("video/webm"),
            "mov" => Some("video/quicktime"),
            "mp3" => Some("audio/mpeg"),
            "wav" => Some("audio/wav"),
            "ogg" | "opus" => Some("audio/ogg"),
            "flac" => Some("audio/flac"),
            "m4a" => Some("audio/mp4"),
            "pdf" => Some("application/pdf"),
            "txt" | "log" => Some("text/plain"),
            _ => None,
        };
        if let Some(mime) = from_ext {
            return mime;
        }
    }

    let detected = crate::attachments::detect(bytes).mime;
    if detected == "text/plain" && looks_like_html_document(bytes) {
        return "text/html";
    }
    detected
}

/// Resolves the MIME type to store or serve for an artifact, preferring a valid explicit MIME
/// and inferring from path/bytes when omitted, blank, malformed, or generic `application/octet-stream`.
pub fn resolve_artifact_mime_type(provided: Option<&str>, rel_path: &str, bytes: &[u8]) -> String {
    if let Some(raw) = provided {
        let trimmed = raw.trim();
        let base = trimmed
            .split(';')
            .next()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        let valid_syntax = !trimmed.is_empty()
            && !trimmed.bytes().any(|b| b.is_ascii_control())
            && base.contains('/')
            && !base.starts_with('/')
            && !base.ends_with('/');
        if valid_syntax && base != "application/octet-stream" {
            return trimmed.to_string();
        }
    }
    infer_artifact_mime_type(rel_path, bytes).to_string()
}

fn looks_like_html_document(bytes: &[u8]) -> bool {
    let Ok(text) = std::str::from_utf8(bytes) else {
        return false;
    };
    let trimmed = text.trim_start_matches('\u{feff}').trim_start();
    let prefix: String = trimmed.chars().take(16).collect();
    let lower = prefix.to_ascii_lowercase();
    lower.starts_with("<!doctype html") || lower.starts_with("<html")
}

/// Computes the deterministic blob storage path under `blobs_dir/<sha256[0..2]>/<sha256>`.
pub fn content_addressed_blob_path(blobs_dir: &Path, sha256_hex: &str) -> CoreResult<PathBuf> {
    if sha256_hex.len() != 64 || !sha256_hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "invalid SHA-256 hex digest",
        ));
    }
    Ok(blobs_dir.join(&sha256_hex[..2]).join(sha256_hex))
}

/// Ensures an owner-controlled directory exists (`0700` on Unix) before blob publication (P0-09).
pub fn ensure_owner_dir(dir: &Path) -> CoreResult<()> {
    fs::create_dir_all(dir)
        .map_err(|e| CoreError::Storage(format!("failed creating directory: {e}")))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700)).map_err(|e| {
            CoreError::Storage(format!(
                "failed setting owner-only directory permissions: {e}"
            ))
        })?;
    }
    Ok(())
}

/// Publishes a synced staging blob to its immutable content-addressed destination with a
/// write-through directory-entry durability barrier on Windows (`MOVEFILE_WRITE_THROUGH`)
/// and `rename` + `sync_parent_dir` on Unix (P0-09).
///
/// Returns `Ok(true)` if this call published the new file, or `Ok(false)` if another writer
/// concurrently published `dst` first (`AlreadyExists`).
pub fn publish_file_durable(src_tmp: &Path, dst: &Path) -> CoreResult<bool> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Foundation::{ERROR_ALREADY_EXISTS, ERROR_FILE_EXISTS};
        use windows_sys::Win32::Storage::FileSystem::{MoveFileExW, MOVEFILE_WRITE_THROUGH};

        let src_w: Vec<u16> = src_tmp
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let dst_w: Vec<u16> = dst
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let ok = unsafe { MoveFileExW(src_w.as_ptr(), dst_w.as_ptr(), MOVEFILE_WRITE_THROUGH) };
        if ok == 0 {
            let err = std::io::Error::last_os_error();
            let raw = err.raw_os_error().map(|c| c as u32);
            if raw == Some(ERROR_ALREADY_EXISTS) || raw == Some(ERROR_FILE_EXISTS) {
                return Ok(false);
            }
            return Err(CoreError::Storage(format!(
                "MoveFileExW(MOVEFILE_WRITE_THROUGH) failed publishing `{}`: {err}",
                dst.display()
            )));
        }
        sync_parent_dir(dst)?;
        Ok(true)
    }
    #[cfg(not(windows))]
    {
        match fs::hard_link(src_tmp, dst) {
            Ok(()) => {
                let _ = fs::remove_file(src_tmp);
                sync_parent_dir(dst)?;
                Ok(true)
            }
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => Ok(false),
            Err(_) => {
                fs::rename(src_tmp, dst).map_err(|e| {
                    CoreError::Storage(format!("failed publishing `{}`: {e}", dst.display()))
                })?;
                sync_parent_dir(dst)?;
                Ok(true)
            }
        }
    }
}

/// Flushes directory/file durability barriers before committing SQLite metadata so a power-loss
/// crash cannot leave committed metadata pointing to an unpersisted blob or missing directory
/// entry (P0-09). Never silently swallows open or flush I/O errors.
pub fn sync_parent_dir(path: &Path) -> CoreResult<()> {
    let Some(parent) = path.parent() else {
        return Ok(());
    };
    #[cfg(unix)]
    {
        let dir = fs::File::open(parent).map_err(|e| {
            CoreError::Storage(format!(
                "failed opening parent directory for durability sync: {e}"
            ))
        })?;
        dir.sync_all().map_err(|e| {
            CoreError::Storage(format!("failed syncing parent directory entry: {e}"))
        })?;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Foundation::HANDLE;
        use windows_sys::Win32::Storage::FileSystem::{
            FlushFileBuffers, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
        };

        // 1. Fail closed if the parent directory itself cannot be opened cleanly.
        let _parent_dir = fs::OpenOptions::new()
            .read(true)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .open(parent)
            .map_err(|e| {
                CoreError::Storage(format!(
                    "failed opening Windows parent directory `{}` for durability verification: {e}",
                    parent.display()
                ))
            })?;

        // 2. If `path` is a published regular file, open it no-follow with write access and
        //    enforce `FlushFileBuffers` directly on its NTFS MFT/data stream (never swallowed!).
        let meta = fs::symlink_metadata(path).map_err(|e| {
            CoreError::Storage(format!(
                "failed inspecting durability target `{}`: {e}",
                path.display()
            ))
        })?;
        if meta.file_type().is_file() {
            let file = fs::OpenOptions::new()
                .read(true)
                .write(true)
                .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
                .open(path)
                .map_err(|e| {
                    CoreError::Storage(format!(
                        "failed opening Windows file `{}` for durability flush: {e}",
                        path.display()
                    ))
                })?;
            let ok = unsafe { FlushFileBuffers(file.as_raw_handle() as HANDLE) };
            if ok == 0 {
                let err = std::io::Error::last_os_error();
                return Err(CoreError::Storage(format!(
                    "FlushFileBuffers failed for Windows file `{}`: {err}",
                    path.display()
                )));
            }
        }
    }
    Ok(())
}

/// Verifies an existing content-addressed blob file by opening with no-follow, confirming
/// it is a regular non-reparse file within `max_bytes` matching `expected_size`, and streaming
/// its bounded SHA-256 to match `expected_sha256_hex` (P0-09).
pub fn verify_regular_file_sha256(
    path: &Path,
    expected_sha256_hex: &str,
    expected_size: u64,
    max_bytes: u64,
) -> CoreResult<()> {
    check_blob(path, expected_sha256_hex, expected_size, max_bytes, None)
}

/// Reads a blob that must be a regular file of exactly `expected_size` bytes with the given digest.
pub fn read_verified_blob(
    path: &Path,
    expected_sha256_hex: &str,
    expected_size: u64,
    max_bytes: u64,
) -> CoreResult<Vec<u8>> {
    let mut bytes = Vec::new();
    check_blob(
        path,
        expected_sha256_hex,
        expected_size,
        max_bytes,
        Some(&mut bytes),
    )?;
    Ok(bytes)
}

/// The checks behind both: hashes in a fixed buffer, and keeps the bytes only when `out` is given.
fn check_blob(
    path: &Path,
    expected_sha256_hex: &str,
    expected_size: u64,
    max_bytes: u64,
    mut out: Option<&mut Vec<u8>>,
) -> CoreResult<()> {
    if expected_size > max_bytes {
        return Err(CoreError::rejected(
            RejectionCode::PolicyDenied,
            "expected blob size exceeds ceiling",
        ));
    }
    let mut open_opts = fs::OpenOptions::new();
    open_opts.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        open_opts.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        open_opts.custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC);
    }
    let mut file = open_opts
        .open(path)
        .map_err(|e| CoreError::Storage(format!("failed opening blob for verification: {e}")))?;
    let meta = file
        .metadata()
        .map_err(|e| CoreError::Storage(format!("failed stating blob handle: {e}")))?;
    if !meta.is_file() || is_symlink_or_reparse(&meta) {
        return Err(CoreError::rejected(
            RejectionCode::Forbidden,
            "existing blob destination is not a regular file",
        ));
    }
    if meta.len() > max_bytes || meta.len() != expected_size {
        return Err(CoreError::rejected(
            RejectionCode::Conflict,
            "existing blob size mismatch or exceeds ceiling",
        ));
    }
    let mut hasher = Sha256::new();
    if let Some(out) = out.as_deref_mut() {
        out.reserve(usize::try_from(expected_size).unwrap_or(0));
    }
    let mut buf = [0u8; 16384];
    let mut total: u64 = 0;
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| CoreError::Storage(format!("failed hashing blob: {e}")))?;
        if n == 0 {
            break;
        }
        total = total.saturating_add(n as u64);
        if total > max_bytes || total > expected_size {
            return Err(CoreError::rejected(
                RejectionCode::Conflict,
                "existing blob stream exceeded expected size ceiling",
            ));
        }
        hasher.update(&buf[..n]);
        if let Some(out) = out.as_deref_mut() {
            out.extend_from_slice(&buf[..n]);
        }
    }
    if total != expected_size {
        return Err(CoreError::rejected(
            RejectionCode::Conflict,
            "existing blob truncated relative to expected size",
        ));
    }
    let actual = hex::encode(hasher.finalize());
    if actual != expected_sha256_hex {
        return Err(CoreError::rejected(
            RejectionCode::Conflict,
            "existing blob content digest mismatch",
        ));
    }
    Ok(())
}

/// Unix component-by-component `openat(O_NOFOLLOW | O_CLOEXEC)` containment walk (P0-09).
#[cfg(unix)]
fn open_contained_regular_file(
    workspace_root: &Path,
    clean_segments: &[String],
) -> CoreResult<fs::File> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::io::{AsRawFd, FromRawFd, OwnedFd};

    let canonical_root = fs::canonicalize(workspace_root).map_err(|e| {
        CoreError::rejected(
            RejectionCode::NotFound,
            format!("cannot canonicalize workspace root: {e}"),
        )
    })?;
    let c_root = CString::new(canonical_root.as_os_str().as_bytes()).map_err(|_| {
        CoreError::rejected(
            RejectionCode::InvalidInput,
            "workspace root contains NUL byte",
        )
    })?;
    let root_fd = unsafe {
        libc::open(
            c_root.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if root_fd < 0 {
        return Err(CoreError::rejected(
            RejectionCode::NotFound,
            format!(
                "failed opening trusted workspace root: {}",
                std::io::Error::last_os_error()
            ),
        ));
    }
    let mut current_dir = unsafe { OwnedFd::from_raw_fd(root_fd) };

    let last_idx = clean_segments.len() - 1;
    for (idx, seg) in clean_segments.iter().enumerate() {
        let c_seg = CString::new(seg.as_bytes()).map_err(|_| {
            CoreError::rejected(
                RejectionCode::InvalidInput,
                "artifact segment contains NUL byte",
            )
        })?;
        let is_last = idx == last_idx;
        // Use `O_NONBLOCK` on the leaf open so a workspace FIFO cannot block a worker thread (P0-09).
        let flags = if is_last {
            libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK
        } else {
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC
        };
        let next_fd = unsafe { libc::openat(current_dir.as_raw_fd(), c_seg.as_ptr(), flags) };
        if next_fd < 0 {
            let err = std::io::Error::last_os_error();
            let raw = err.raw_os_error();
            if raw == Some(libc::ELOOP) || raw == Some(libc::ENOTDIR) {
                return Err(CoreError::rejected(
                    RejectionCode::Forbidden,
                    format!("blocked symlink/non-directory escape at segment `{seg}`"),
                ));
            }
            return Err(CoreError::rejected(
                RejectionCode::NotFound,
                format!("artifact path component `{seg}` could not be opened: {err}"),
            ));
        }
        let owned = unsafe { OwnedFd::from_raw_fd(next_fd) };
        if is_last {
            return Ok(fs::File::from(owned));
        }
        current_dir = owned;
    }

    Err(CoreError::rejected(
        RejectionCode::InvalidInput,
        "artifact relative path must reference a file",
    ))
}

/// Windows handle-verified containment open with trusted root handle, growth-retry
/// `GetFinalPathNameByHandleW`, and explicit DOS/UNC/Volume namespace qualification (P0-09).
#[cfg(windows)]
fn open_contained_regular_file(
    workspace_root: &Path,
    clean_segments: &[String],
) -> CoreResult<fs::File> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
    };

    let canonical_root = fs::canonicalize(workspace_root).map_err(|e| {
        CoreError::rejected(
            RejectionCode::NotFound,
            format!("cannot canonicalize workspace root: {e}"),
        )
    })?;

    // Open a live OS handle to the trusted workspace root directory and qualify its namespace.
    let root_handle = fs::OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(&canonical_root)
        .map_err(|e| {
            CoreError::rejected(
                RejectionCode::NotFound,
                format!("failed opening trusted workspace root handle: {e}"),
            )
        })?;
    let root_meta = root_handle
        .metadata()
        .map_err(|e| CoreError::Storage(format!("failed stating workspace root handle: {e}")))?;
    if !root_meta.is_dir() || is_symlink_or_reparse(&root_meta) {
        return Err(CoreError::rejected(
            RejectionCode::Forbidden,
            "workspace root handle is not a non-reparse directory",
        ));
    }
    let root_final = qualify_windows_final_path(&final_path_for_handle(&root_handle)?)?;

    // Walk segments checking each component for reparse points before opening the leaf.
    let mut current = canonical_root.clone();
    for seg in clean_segments {
        current.push(seg);
        let meta = fs::symlink_metadata(&current).map_err(|e| {
            CoreError::rejected(
                RejectionCode::NotFound,
                format!("artifact path component not found: {e}"),
            )
        })?;
        if is_symlink_or_reparse(&meta) {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                format!("blocked symlink/reparse point escape at `{seg}`"),
            ));
        }
    }

    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(&current)
        .map_err(|e| CoreError::Storage(format!("failed to open contained artifact file: {e}")))?;
    let opened_meta = file
        .metadata()
        .map_err(|e| CoreError::Storage(format!("failed to stat opened artifact handle: {e}")))?;
    if !opened_meta.is_file() || is_symlink_or_reparse(&opened_meta) {
        return Err(CoreError::rejected(
            RejectionCode::Forbidden,
            "opened artifact handle is not a regular non-reparse file",
        ));
    }

    // Verify the OPENED file handle resolves strictly inside the OPENED root handle in the same
    // qualified namespace (closes intermediate parent-directory swap TOCTOU race, P0-09).
    let file_final = qualify_windows_final_path(&final_path_for_handle(&file)?)?;
    if !windows_qualified_contains(&root_final, &file_final) {
        return Err(CoreError::rejected(
            RejectionCode::Forbidden,
            "opened artifact handle escaped workspace root via directory swap",
        ));
    }

    // Keep root_handle alive until after handle containment check completes.
    drop(root_handle);
    Ok(file)
}

#[cfg(windows)]
#[derive(Debug, Clone, PartialEq, Eq)]
enum WindowsQualifiedPath {
    DosDrive {
        drive_upper: u8,
        components: Vec<String>,
    },
    Unc {
        server_lower: String,
        share_lower: String,
        components: Vec<String>,
    },
}

#[cfg(windows)]
fn final_path_for_handle(file: &fs::File) -> CoreResult<PathBuf> {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::HANDLE;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFinalPathNameByHandleW, FILE_NAME_NORMALIZED,
    };

    let handle = file.as_raw_handle() as HANDLE;
    // Bounded growth-retry loop in case a concurrent rename lengthens the path between sizing & read.
    let mut cap: u32 = 260;
    for _ in 0..4 {
        let mut wide = vec![0u16; cap as usize];
        let written = unsafe {
            GetFinalPathNameByHandleW(handle, wide.as_mut_ptr(), cap, FILE_NAME_NORMALIZED)
        };
        if written == 0 {
            return Err(CoreError::Storage(format!(
                "GetFinalPathNameByHandleW failed: {}",
                std::io::Error::last_os_error()
            )));
        }
        if written < cap {
            return Ok(PathBuf::from(OsString::from_wide(
                &wide[..written as usize],
            )));
        }
        cap = written.saturating_add(16);
    }
    Err(CoreError::Storage(
        "GetFinalPathNameByHandleW exceeded bounded growth retries".into(),
    ))
}

#[cfg(windows)]
fn qualify_windows_final_path(path: &Path) -> CoreResult<WindowsQualifiedPath> {
    let raw = path.to_str().ok_or_else(|| {
        CoreError::rejected(
            RejectionCode::Forbidden,
            "Windows final path is not valid UTF-8",
        )
    })?;

    // Explicitly reject raw Volume GUID, NT device, and Win32 device namespaces (P0-09).
    if raw.starts_with(r"\\?\Volume{")
        || raw.starts_with(r"\\.\")
        || raw.starts_with(r"\Device\")
        || raw.starts_with(r"\??\")
    {
        return Err(CoreError::rejected(
            RejectionCode::Forbidden,
            "unsupported Windows volume/device namespace in artifact path",
        ));
    }

    if let Some(rest) = raw
        .strip_prefix(r"\\?\UNC\")
        .or_else(|| raw.strip_prefix(r"\\?\unc\"))
    {
        let mut parts = rest.split('\\').filter(|s| !s.is_empty());
        let server = parts.next().ok_or_else(|| {
            CoreError::rejected(RejectionCode::Forbidden, "malformed UNC final path")
        })?;
        let share = parts.next().ok_or_else(|| {
            CoreError::rejected(RejectionCode::Forbidden, "malformed UNC share path")
        })?;
        // Preserve exact on-disk NTFS casing returned by `FILE_NAME_NORMALIZED` so case-sensitive
        // NTFS directories (`Foo` vs `foo`) are never conflated (P0-09).
        let components = parts.map(ToString::to_string).collect();
        return Ok(WindowsQualifiedPath::Unc {
            server_lower: server.to_lowercase(),
            share_lower: share.to_lowercase(),
            components,
        });
    }

    if let Some(rest) = raw.strip_prefix(r"\\?\") {
        let bytes = rest.as_bytes();
        if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
            let drive_upper = bytes[0].to_ascii_uppercase();
            let tail = &rest[2..];
            let components = tail
                .split('\\')
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .collect();
            return Ok(WindowsQualifiedPath::DosDrive {
                drive_upper,
                components,
            });
        }
    }

    Err(CoreError::rejected(
        RejectionCode::Forbidden,
        "unrecognized Windows path namespace for artifact handle",
    ))
}

#[cfg(windows)]
fn windows_qualified_contains(root: &WindowsQualifiedPath, child: &WindowsQualifiedPath) -> bool {
    match (root, child) {
        (
            WindowsQualifiedPath::DosDrive {
                drive_upper: r_drv,
                components: r_parts,
            },
            WindowsQualifiedPath::DosDrive {
                drive_upper: c_drv,
                components: c_parts,
            },
        ) => r_drv == c_drv && c_parts.len() > r_parts.len() && c_parts.starts_with(r_parts),
        (
            WindowsQualifiedPath::Unc {
                server_lower: r_srv,
                share_lower: r_shr,
                components: r_parts,
            },
            WindowsQualifiedPath::Unc {
                server_lower: c_srv,
                share_lower: c_shr,
                components: c_parts,
            },
        ) => {
            r_srv == c_srv
                && r_shr == c_shr
                && c_parts.len() > r_parts.len()
                && c_parts.starts_with(r_parts)
        }
        _ => false,
    }
}

pub fn is_symlink_or_reparse(meta: &fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        if (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return true;
        }
    }
    false
}

fn is_win_sep(b: u8) -> bool {
    b == b'\\' || b == b'/'
}

fn validate_unc_server_and_share(unc_body: &str, original: &Path) -> CoreResult<()> {
    let mut parts = unc_body.split(['\\', '/']);
    let server = parts.next().unwrap_or("");
    let share = parts.next().unwrap_or("");
    let bad_server = server.is_empty()
        || server == "."
        || server == ".."
        || server == "?"
        || server.contains(':')
        || server.chars().any(char::is_control);
    let bad_share =
        share.is_empty() || share == "." || share == ".." || share.chars().any(char::is_control);
    if bad_server || bad_share {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            format!("invalid or disallowed UNC path `{}`", original.display()),
        ));
    }
    Ok(())
}

/// Normalizes a verbatim Windows path while preserving valid UNC shares (`\\?\UNC\s\sh` -> `\\s\sh`,
/// `\\?\C:\...` -> `C:\...`) and failing closed on ALL device/volume GUID namespaces regardless of
/// slash spelling (`\\?\Volume{...}`, `//?/Volume{...}`, `\\.\...`, `//./...`, `\\?\UNC\.\...`,
/// etc.) so they can NEVER be downgraded into relative or device paths (R5 P1 #2, R7/R8 P2).
pub fn normalize_windows_verbatim_prefix(path: &Path) -> CoreResult<PathBuf> {
    let raw = path.to_string_lossy();
    let bytes = raw.as_bytes();

    // 1. Verbatim prefix: `<sep><sep>?<sep>...` (both `\\?\` and `//?/`, mixed slashes included).
    if bytes.len() >= 4
        && is_win_sep(bytes[0])
        && is_win_sep(bytes[1])
        && bytes[2] == b'?'
        && is_win_sep(bytes[3])
    {
        let rest = &raw[4..];
        let rest_bytes = rest.as_bytes();
        if rest_bytes.len() >= 4
            && rest_bytes[..3].eq_ignore_ascii_case(b"UNC")
            && is_win_sep(rest_bytes[3])
        {
            let unc_body = &rest[4..];
            validate_unc_server_and_share(unc_body, path)?;
            return Ok(PathBuf::from(format!(r"\\{unc_body}")));
        }
        let is_drive_root = rest_bytes.len() >= 2
            && rest_bytes[0].is_ascii_alphabetic()
            && rest_bytes[1] == b':'
            && (rest_bytes.len() == 2 || is_win_sep(rest_bytes[2]));
        if is_drive_root {
            return Ok(PathBuf::from(rest));
        }
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            format!(
                "unsupported Windows verbatim device/volume path `{}`",
                path.display()
            ),
        ));
    }

    // 2. Win32 device namespace: `<sep><sep>.<sep>...` or `<sep><sep>.` (`\\.\`, `//./`, etc.)
    //    or `<sep><sep>?` bare prefix.
    if bytes.len() >= 3
        && is_win_sep(bytes[0])
        && is_win_sep(bytes[1])
        && (bytes[2] == b'.' || bytes[2] == b'?')
        && (bytes.len() == 3 || is_win_sep(bytes[3]))
    {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            format!("unsupported Windows device path `{}`", path.display()),
        ));
    }

    // 3. Standard UNC path (`\\server\share` or `//server/share`): validate server/share.
    if bytes.len() >= 2 && is_win_sep(bytes[0]) && is_win_sep(bytes[1]) {
        validate_unc_server_and_share(&raw[2..], path)?;
    }

    Ok(path.to_path_buf())
}

fn reject_symlink_or_reparse_ancestors_inner(path: &Path, require_exists: bool) -> CoreResult<()> {
    let normalized = normalize_windows_verbatim_prefix(path)?;
    let mut cur = PathBuf::new();
    let mut checked_any = false;
    for comp in normalized.components() {
        cur.push(comp.as_os_str());
        if matches!(
            comp,
            Component::Prefix(_) | Component::RootDir | Component::CurDir
        ) {
            continue;
        }
        checked_any = true;
        match fs::symlink_metadata(&cur) {
            Ok(meta) => {
                if is_symlink_or_reparse(&meta) {
                    return Err(CoreError::rejected(
                        RejectionCode::InvalidInput,
                        format!(
                            "blocked symlink/reparse point component at `{}`",
                            cur.display()
                        ),
                    ));
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                if require_exists {
                    return Err(CoreError::NotFound(format!(
                        "path component `{}`",
                        cur.display()
                    )));
                }
                break;
            }
            Err(err) => {
                return Err(CoreError::Storage(format!(
                    "failed inspecting path component `{}`: {err}",
                    cur.display()
                )));
            }
        }
    }
    // R8 P2: Root-only paths (e.g. `Z:\` or `\\server\share`) have no `Normal` components,
    // so verify root metadata explicitly when `require_exists` is set!
    if require_exists && !checked_any {
        match fs::symlink_metadata(&normalized) {
            Ok(meta) => {
                if is_symlink_or_reparse(&meta) {
                    return Err(CoreError::rejected(
                        RejectionCode::InvalidInput,
                        format!(
                            "blocked symlink/reparse point root at `{}`",
                            normalized.display()
                        ),
                    ));
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                return Err(CoreError::NotFound(format!(
                    "path root `{}`",
                    normalized.display()
                )));
            }
            Err(err) => {
                return Err(CoreError::Storage(format!(
                    "failed inspecting path root `{}`: {err}",
                    normalized.display()
                )));
            }
        }
    }
    Ok(())
}

/// Walks every existing prefix component of `path` (for paths that may not exist yet, e.g.
/// directories about to be created) and rejects any symlink or Windows reparse point (#3, #16, R5).
pub fn reject_symlink_or_reparse_ancestors(path: &Path) -> CoreResult<()> {
    reject_symlink_or_reparse_ancestors_inner(path, false)
}

/// Walks every prefix component of an existing `path` and fails closed on BOTH symlink/reparse
/// points AND missing (`NotFound`) components (R7 P2).
pub fn reject_symlink_or_reparse_ancestors_existing(path: &Path) -> CoreResult<()> {
    reject_symlink_or_reparse_ancestors_inner(path, true)
}

/// Opens `path` without following symlinks/reparse points (using handle-relative `openat` +
/// `O_NOFOLLOW | O_NONBLOCK` on Unix so FIFOs never block and parents cannot be swapped mid-walk),
/// confirms the opened handle is a regular non-reparse file, and reads at most `max_bytes` from
/// that exact handle (`Read::take`, #16, R3 P1 #3).
pub fn read_no_follow_bounded(path: &Path, max_bytes: usize) -> CoreResult<Vec<u8>> {
    use std::io::Read;

    let file = open_file_no_follow_walk(path)?;
    let meta = file.metadata().map_err(|err| {
        CoreError::Storage(format!(
            "failed inspecting opened file `{}`: {err}",
            path.display()
        ))
    })?;
    if !meta.is_file() || is_symlink_or_reparse(&meta) {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            format!("`{}` is not a regular non-reparse file", path.display()),
        ));
    }
    let limit = u64::try_from(max_bytes).unwrap_or(u64::MAX);
    let mut buf = Vec::new();
    file.take(limit.saturating_add(1))
        .read_to_end(&mut buf)
        .map_err(|err| CoreError::Storage(format!("failed reading `{}`: {err}", path.display())))?;
    if buf.len() > max_bytes {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            format!(
                "`{}` exceeds maximum allowed size of {max_bytes} bytes",
                path.display()
            ),
        ));
    }
    Ok(buf)
}

#[cfg(unix)]
fn open_file_no_follow_walk(path: &Path) -> CoreResult<fs::File> {
    use std::ffi::CString;
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::os::unix::ffi::OsStrExt;

    let mut segments: Vec<CString> = Vec::new();
    let mut is_abs = false;
    for comp in path.components() {
        match comp {
            Component::RootDir => is_abs = true,
            Component::CurDir => {}
            Component::ParentDir => {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    format!(
                        "parent traversal `..` disallowed in no-follow read `{}`",
                        path.display()
                    ),
                ));
            }
            Component::Normal(seg) => {
                let c = CString::new(seg.as_bytes()).map_err(|_| {
                    CoreError::rejected(
                        RejectionCode::InvalidInput,
                        "path component contains NUL byte",
                    )
                })?;
                segments.push(c);
            }
            Component::Prefix(_) => {}
        }
    }
    if segments.is_empty() {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            format!("path `{}` must name a file", path.display()),
        ));
    }

    let root_c = CString::new(if is_abs { "/" } else { "." })
        .map_err(|e| CoreError::Storage(e.to_string()))?;
    let root_fd = unsafe {
        libc::open(
            root_c.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC,
        )
    };
    if root_fd < 0 {
        let err = std::io::Error::last_os_error();
        return Err(CoreError::Storage(format!(
            "failed opening base directory for `{}`: {err}",
            path.display()
        )));
    }
    let mut current_dir = unsafe { OwnedFd::from_raw_fd(root_fd) };
    let last_idx = segments.len() - 1;
    for (idx, c_seg) in segments.iter().enumerate() {
        let is_last = idx == last_idx;
        let flags = if is_last {
            libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK
        } else {
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC
        };
        let next_fd = unsafe { libc::openat(current_dir.as_raw_fd(), c_seg.as_ptr(), flags) };
        if next_fd < 0 {
            let err = std::io::Error::last_os_error();
            let raw = err.raw_os_error();
            if err.kind() == std::io::ErrorKind::NotFound {
                return Err(CoreError::NotFound(format!("file `{}`", path.display())));
            }
            if raw == Some(libc::ELOOP) || raw == Some(libc::ENOTDIR) {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    format!(
                        "blocked symlink/non-directory component in `{}`",
                        path.display()
                    ),
                ));
            }
            return Err(CoreError::Storage(format!(
                "failed opening `{}` without following links: {err}",
                path.display()
            )));
        }
        let owned = unsafe { OwnedFd::from_raw_fd(next_fd) };
        if is_last {
            return Ok(fs::File::from(owned));
        }
        current_dir = owned;
    }
    Err(CoreError::rejected(
        RejectionCode::InvalidInput,
        format!("path `{}` must name a file", path.display()),
    ))
}

#[cfg(windows)]
fn open_file_no_follow_walk(path: &Path) -> CoreResult<fs::File> {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
    };

    #[repr(C)]
    struct UnicodeString {
        length: u16,
        maximum_length: u16,
        buffer: *mut u16,
    }
    #[repr(C)]
    struct ObjectAttributes {
        length: u32,
        root_directory: *mut c_void,
        object_name: *mut UnicodeString,
        attributes: u32,
        security_descriptor: *mut c_void,
        security_quality_of_service: *mut c_void,
    }
    #[repr(C)]
    struct IoStatusBlock {
        status_or_pointer: usize,
        information: usize,
    }
    #[link(name = "ntdll")]
    extern "system" {
        fn NtCreateFile(
            file_handle: *mut *mut c_void,
            desired_access: u32,
            object_attributes: *mut ObjectAttributes,
            io_status_block: *mut IoStatusBlock,
            allocation_size: *const i64,
            file_attributes: u32,
            share_access: u32,
            create_disposition: u32,
            create_options: u32,
            ea_buffer: *mut c_void,
            ea_length: u32,
        ) -> i32;
    }

    const OBJ_CASE_INSENSITIVE: u32 = 0x0000_0040;
    const FILE_OPEN: u32 = 1;
    const FILE_READ_DATA_AND_ATTRS: u32 = 0x0010_0081; // FILE_READ_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE
    const FILE_SHARE_ALL: u32 = 0x0000_0007; // READ | WRITE | DELETE
    const FILE_DIRECTORY_FILE: u32 = 0x0000_0001;
    const FILE_SYNCHRONOUS_IO_NONALERT: u32 = 0x0000_0020;
    const FILE_NON_DIRECTORY_FILE: u32 = 0x0000_0040;
    const FILE_OPEN_REPARSE_POINT_NT: u32 = 0x0020_0000;
    const STATUS_OBJECT_NAME_NOT_FOUND: i32 = -1073741772; // 0xC0000034
    const STATUS_OBJECT_PATH_NOT_FOUND: i32 = -1073741766; // 0xC000003A
    const STATUS_FILE_IS_A_DIRECTORY: i32 = -1073741638; // 0xC00000BA
    const STATUS_NOT_A_DIRECTORY: i32 = -1073741565; // 0xC0000103

    // Reject unsupported Windows device/volume GUID namespaces consistently before walking (R7 P2).
    let _ = normalize_windows_verbatim_prefix(path)?;

    // Walk component-by-component relative to each verified parent handle via `NtCreateFile` +
    // `FILE_OPEN_REPARSE_POINT` (R5 P1 #2): zero preflight-to-open race, preserves verbatim/UNC!
    let mut root_path = PathBuf::new();
    let mut segments: Vec<std::ffi::OsString> = Vec::new();
    for comp in path.components() {
        match comp {
            Component::Prefix(p) => root_path.push(p.as_os_str()),
            Component::RootDir => root_path.push(comp.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    format!(
                        "parent traversal `..` disallowed in no-follow read `{}`",
                        path.display()
                    ),
                ));
            }
            Component::Normal(seg) => segments.push(seg.to_os_string()),
        }
    }
    if segments.is_empty() {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            format!("path `{}` must name a file", path.display()),
        ));
    }
    if root_path.as_os_str().is_empty() {
        root_path.push(".");
    }

    let mut current_dir = fs::OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(&root_path)
        .map_err(|err| {
            if err.kind() == std::io::ErrorKind::NotFound {
                CoreError::NotFound(format!("root `{}`", root_path.display()))
            } else {
                CoreError::Storage(format!(
                    "failed opening base directory `{}` for no-follow walk: {err}",
                    root_path.display()
                ))
            }
        })?;
    let root_meta = current_dir.metadata().map_err(|err| {
        CoreError::Storage(format!(
            "failed stating base directory `{}`: {err}",
            root_path.display()
        ))
    })?;
    if !root_meta.is_dir() || is_symlink_or_reparse(&root_meta) {
        return Err(CoreError::rejected(
            RejectionCode::Forbidden,
            format!(
                "base directory `{}` is not a non-reparse directory",
                root_path.display()
            ),
        ));
    }

    let last_idx = segments.len() - 1;
    for (idx, seg) in segments.iter().enumerate() {
        let is_last = idx == last_idx;
        let mut utf16: Vec<u16> = seg.encode_wide().collect();
        let byte_len = u16::try_from(utf16.len().saturating_mul(2)).map_err(|_| {
            CoreError::rejected(
                RejectionCode::InvalidInput,
                "path component exceeds NT UNICODE_STRING length",
            )
        })?;
        let mut uni = UnicodeString {
            length: byte_len,
            maximum_length: byte_len,
            buffer: utf16.as_mut_ptr(),
        };
        let mut obj_attr = ObjectAttributes {
            length: std::mem::size_of::<ObjectAttributes>() as u32,
            root_directory: current_dir.as_raw_handle() as *mut c_void,
            object_name: &mut uni,
            attributes: OBJ_CASE_INSENSITIVE,
            security_descriptor: std::ptr::null_mut(),
            security_quality_of_service: std::ptr::null_mut(),
        };
        let mut iosb = IoStatusBlock {
            status_or_pointer: 0,
            information: 0,
        };
        let mut raw_handle: *mut c_void = std::ptr::null_mut();
        let create_options = if is_last {
            FILE_NON_DIRECTORY_FILE | FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT_NT
        } else {
            FILE_DIRECTORY_FILE | FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT_NT
        };
        let status = unsafe {
            NtCreateFile(
                &mut raw_handle,
                FILE_READ_DATA_AND_ATTRS,
                &mut obj_attr,
                &mut iosb,
                std::ptr::null(),
                0,
                FILE_SHARE_ALL,
                FILE_OPEN,
                create_options,
                std::ptr::null_mut(),
                0,
            )
        };
        if status < 0 || raw_handle.is_null() {
            if status == STATUS_OBJECT_NAME_NOT_FOUND || status == STATUS_OBJECT_PATH_NOT_FOUND {
                return Err(CoreError::NotFound(format!("file `{}`", path.display())));
            }
            if status == STATUS_FILE_IS_A_DIRECTORY || status == STATUS_NOT_A_DIRECTORY {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    format!(
                        "path component `{}` in `{}` has invalid file/directory type",
                        seg.to_string_lossy(),
                        path.display()
                    ),
                ));
            }
            return Err(CoreError::Storage(format!(
                "NtCreateFile failed at `{}` in `{}` (NTSTATUS=0x{:08x})",
                seg.to_string_lossy(),
                path.display(),
                status as u32
            )));
        }
        let owned = unsafe { OwnedHandle::from_raw_handle(raw_handle as _) };
        let opened = fs::File::from(owned);
        let meta = opened.metadata().map_err(|err| {
            CoreError::Storage(format!(
                "failed inspecting handle for `{}`: {err}",
                seg.to_string_lossy()
            ))
        })?;
        if is_symlink_or_reparse(&meta) {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                format!(
                    "blocked symlink/reparse point component `{}` in `{}`",
                    seg.to_string_lossy(),
                    path.display()
                ),
            ));
        }
        if is_last {
            if !meta.is_file() {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    format!("`{}` is not a regular file", path.display()),
                ));
            }
            return Ok(opened);
        }
        if !meta.is_dir() {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                format!(
                    "ancestor component `{}` in `{}` is not a directory",
                    seg.to_string_lossy(),
                    path.display()
                ),
            ));
        }
        current_dir = opened;
    }

    Err(CoreError::rejected(
        RejectionCode::InvalidInput,
        format!("path `{}` must name a file", path.display()),
    ))
}

#[cfg(unix)]
fn open_dir_no_follow_walk(
    dir: &Path,
    _share_delete: bool,
) -> CoreResult<std::os::unix::io::OwnedFd> {
    use std::ffi::CString;
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::os::unix::ffi::OsStrExt;

    let mut segments: Vec<CString> = Vec::new();
    let mut is_abs = false;
    for comp in dir.components() {
        match comp {
            Component::RootDir => is_abs = true,
            Component::CurDir => {}
            Component::ParentDir => {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    format!(
                        "parent traversal `..` disallowed in no-follow directory walk `{}`",
                        dir.display()
                    ),
                ));
            }
            Component::Normal(seg) => {
                let c = CString::new(seg.as_bytes()).map_err(|_| {
                    CoreError::rejected(
                        RejectionCode::InvalidInput,
                        "directory path component contains NUL byte",
                    )
                })?;
                segments.push(c);
            }
            Component::Prefix(_) => {}
        }
    }

    let root_c = CString::new(if is_abs { "/" } else { "." })
        .map_err(|e| CoreError::Storage(e.to_string()))?;
    let root_fd = unsafe {
        libc::open(
            root_c.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC,
        )
    };
    if root_fd < 0 {
        let err = std::io::Error::last_os_error();
        return Err(CoreError::rejected(
            RejectionCode::NotFound,
            format!(
                "failed opening base directory for `{}`: {err}",
                dir.display()
            ),
        ));
    }
    let mut current_dir = unsafe { OwnedFd::from_raw_fd(root_fd) };
    for c_seg in &segments {
        let next_fd = unsafe {
            libc::openat(
                current_dir.as_raw_fd(),
                c_seg.as_ptr(),
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            )
        };
        if next_fd < 0 {
            let err = std::io::Error::last_os_error();
            let raw = err.raw_os_error();
            if err.kind() == std::io::ErrorKind::NotFound {
                return Err(CoreError::rejected(
                    RejectionCode::NotFound,
                    format!("directory `{}` not found", dir.display()),
                ));
            }
            if raw == Some(libc::ELOOP) || raw == Some(libc::ENOTDIR) {
                return Err(CoreError::rejected(
                    RejectionCode::Forbidden,
                    format!(
                        "blocked symlink/non-directory component in `{}`",
                        dir.display()
                    ),
                ));
            }
            return Err(CoreError::Storage(format!(
                "failed opening directory `{}` without following links: {err}",
                dir.display()
            )));
        }
        current_dir = unsafe { OwnedFd::from_raw_fd(next_fd) };
    }
    Ok(current_dir)
}

#[cfg(windows)]
fn open_dir_no_follow_walk(dir: &Path, share_delete: bool) -> CoreResult<fs::File> {
    walk_windows_directories(dir, share_delete, false).map(|(parent, _)| parent)
}

#[cfg(windows)]
fn walk_windows_directories(
    dir: &Path,
    share_delete: bool,
    pin_ancestors: bool,
) -> CoreResult<(fs::File, Vec<fs::File>)> {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_DELETE,
        FILE_SHARE_READ, FILE_SHARE_WRITE,
    };

    #[repr(C)]
    struct UnicodeString {
        length: u16,
        maximum_length: u16,
        buffer: *mut u16,
    }
    #[repr(C)]
    struct ObjectAttributes {
        length: u32,
        root_directory: *mut c_void,
        object_name: *mut UnicodeString,
        attributes: u32,
        security_descriptor: *mut c_void,
        security_quality_of_service: *mut c_void,
    }
    #[repr(C)]
    struct IoStatusBlock {
        status_or_pointer: usize,
        information: usize,
    }
    #[link(name = "ntdll")]
    extern "system" {
        fn NtCreateFile(
            file_handle: *mut *mut c_void,
            desired_access: u32,
            object_attributes: *mut ObjectAttributes,
            io_status_block: *mut IoStatusBlock,
            allocation_size: *const i64,
            file_attributes: u32,
            share_access: u32,
            create_disposition: u32,
            create_options: u32,
            ea_buffer: *mut c_void,
            ea_length: u32,
        ) -> i32;
    }

    const OBJ_CASE_INSENSITIVE: u32 = 0x0000_0040;
    const FILE_OPEN: u32 = 1;
    const FILE_DIR_READ_TRAVERSE: u32 = 0x0010_00A1; // FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE
    const FILE_SHARE_RW: u32 = 0x0000_0003; // READ | WRITE
    const FILE_SHARE_ALL: u32 = 0x0000_0007; // READ | WRITE | DELETE
    const FILE_DIRECTORY_FILE: u32 = 0x0000_0001;
    const FILE_SYNCHRONOUS_IO_NONALERT: u32 = 0x0000_0020;
    const FILE_OPEN_REPARSE_POINT_NT: u32 = 0x0020_0000;
    const STATUS_OBJECT_NAME_NOT_FOUND: i32 = -1_073_741_772;
    const STATUS_OBJECT_PATH_NOT_FOUND: i32 = -1_073_741_766;
    const STATUS_NOT_A_DIRECTORY: i32 = -1_073_741_565;

    let normalized = normalize_windows_verbatim_prefix(dir)?;

    let mut root_path = PathBuf::new();
    let mut segments: Vec<std::ffi::OsString> = Vec::new();
    for comp in normalized.components() {
        match comp {
            Component::Prefix(p) => root_path.push(p.as_os_str()),
            Component::RootDir => root_path.push(comp.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    format!(
                        "parent traversal `..` disallowed in no-follow directory walk `{}`",
                        dir.display()
                    ),
                ));
            }
            Component::Normal(seg) => segments.push(seg.to_os_string()),
        }
    }
    if root_path.as_os_str().is_empty() {
        root_path.push(".");
    }

    let root_share = if pin_ancestors || (segments.is_empty() && !share_delete) {
        FILE_SHARE_READ | FILE_SHARE_WRITE
    } else {
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE
    };
    let mut current_dir = fs::OpenOptions::new()
        .read(true)
        .share_mode(root_share)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(&root_path)
        .map_err(|err| {
            if err.kind() == std::io::ErrorKind::NotFound {
                CoreError::rejected(
                    RejectionCode::NotFound,
                    format!("directory `{}` not found", dir.display()),
                )
            } else {
                CoreError::Storage(format!(
                    "failed opening base directory `{}` for no-follow walk: {err}",
                    root_path.display()
                ))
            }
        })?;
    let root_meta = current_dir.metadata().map_err(|err| {
        CoreError::Storage(format!(
            "failed stating base directory `{}`: {err}",
            root_path.display()
        ))
    })?;
    if !root_meta.is_dir() || is_symlink_or_reparse(&root_meta) {
        return Err(CoreError::rejected(
            RejectionCode::Forbidden,
            format!(
                "base directory `{}` is not a regular non-reparse directory",
                root_path.display()
            ),
        ));
    }

    let mut ancestors = Vec::new();
    let last_idx = segments.len().saturating_sub(1);
    for (idx, seg) in segments.iter().enumerate() {
        let is_last = idx == last_idx;
        let mut utf16: Vec<u16> = seg.encode_wide().collect();
        let byte_len = u16::try_from(utf16.len().saturating_mul(2)).map_err(|_| {
            CoreError::rejected(
                RejectionCode::InvalidInput,
                "directory component exceeds NT UNICODE_STRING length",
            )
        })?;
        let mut uni = UnicodeString {
            length: byte_len,
            maximum_length: byte_len,
            buffer: utf16.as_mut_ptr(),
        };
        let mut obj_attr = ObjectAttributes {
            length: std::mem::size_of::<ObjectAttributes>() as u32,
            root_directory: current_dir.as_raw_handle() as *mut c_void,
            object_name: &mut uni,
            attributes: OBJ_CASE_INSENSITIVE,
            security_descriptor: std::ptr::null_mut(),
            security_quality_of_service: std::ptr::null_mut(),
        };
        let mut iosb = IoStatusBlock {
            status_or_pointer: 0,
            information: 0,
        };
        let mut raw_handle: *mut c_void = std::ptr::null_mut();
        let share_access = if pin_ancestors || (is_last && !share_delete) {
            FILE_SHARE_RW
        } else {
            FILE_SHARE_ALL
        };
        let status = unsafe {
            NtCreateFile(
                &mut raw_handle,
                FILE_DIR_READ_TRAVERSE,
                &mut obj_attr,
                &mut iosb,
                std::ptr::null(),
                0,
                share_access,
                FILE_OPEN,
                FILE_DIRECTORY_FILE | FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT_NT,
                std::ptr::null_mut(),
                0,
            )
        };
        if status < 0 || raw_handle.is_null() {
            if status == STATUS_OBJECT_NAME_NOT_FOUND || status == STATUS_OBJECT_PATH_NOT_FOUND {
                return Err(CoreError::rejected(
                    RejectionCode::NotFound,
                    format!("directory `{}` not found", dir.display()),
                ));
            }
            if status == STATUS_NOT_A_DIRECTORY {
                return Err(CoreError::rejected(
                    RejectionCode::Forbidden,
                    format!(
                        "component `{}` in `{}` is not a directory",
                        seg.to_string_lossy(),
                        dir.display()
                    ),
                ));
            }
            return Err(CoreError::Storage(format!(
                "NtCreateFile failed opening directory component `{}` in `{}` (NTSTATUS=0x{:08x})",
                seg.to_string_lossy(),
                dir.display(),
                status as u32
            )));
        }
        let owned = unsafe { OwnedHandle::from_raw_handle(raw_handle as _) };
        let opened = fs::File::from(owned);
        let meta = opened.metadata().map_err(|err| {
            CoreError::Storage(format!(
                "failed inspecting directory handle `{}`: {err}",
                seg.to_string_lossy()
            ))
        })?;
        if !meta.is_dir() || is_symlink_or_reparse(&meta) {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                format!(
                    "blocked symlink/reparse or non-directory component `{}` in `{}`",
                    seg.to_string_lossy(),
                    dir.display()
                ),
            ));
        }
        let previous = std::mem::replace(&mut current_dir, opened);
        if pin_ancestors {
            ancestors.push(previous);
        }
    }

    Ok((current_dir, ancestors))
}

/// Pinned root directory handle validating every relative pack/asset open strictly relative
/// to the kernel object opened at mount time (zero per-request root re-canonicalization or
/// intermediate pathname TOCTOU on both Windows and Unix).
pub struct PinnedContainmentRoot {
    #[cfg(windows)]
    root_handle: fs::File,
    #[cfg(unix)]
    root_fd: std::os::unix::io::OwnedFd,
}

impl PinnedContainmentRoot {
    /// Opens and pins a validated regular non-symlink/non-reparse root directory once at mount time,
    /// walking all ancestor components without following symlinks or reparse points.
    pub fn open(root_dir: &Path) -> CoreResult<Self> {
        #[cfg(windows)]
        {
            let root_handle = open_dir_no_follow_walk(root_dir, true)?;
            Ok(Self { root_handle })
        }

        #[cfg(unix)]
        {
            let root_fd = open_dir_no_follow_walk(root_dir, true)?;
            Ok(Self { root_fd })
        }
    }

    /// Returns the identity of this pinned directory without reopening its pathname.
    pub fn identity(&self) -> CoreResult<FileIdentity> {
        #[cfg(windows)]
        let identity = file_identity_from_handle(&self.root_handle);
        #[cfg(unix)]
        let identity = {
            use std::os::fd::AsRawFd;
            file_identity_from_fd(self.root_fd.as_raw_fd())
        };
        identity.map_err(|error| CoreError::Storage(error.to_string()))
    }

    /// Returns the identity of a regular file opened below this pinned directory.
    pub fn contained_file_identity(&self, segments: &[String]) -> CoreResult<FileIdentity> {
        let (file, _) = self.open_contained_regular_file(segments)?;
        #[cfg(windows)]
        let identity = file_identity_from_handle(&file);
        #[cfg(unix)]
        let identity = {
            use std::os::fd::AsRawFd;
            file_identity_from_fd(file.as_raw_fd())
        };
        identity.map_err(|error| CoreError::Storage(error.to_string()))
    }

    /// Opens a direct child directory strictly relative to this pinned handle without following
    /// symlinks or reparse points, returning a new pinned root handle for that child.
    pub fn open_child_dir(&self, child_name: &str) -> CoreResult<Self> {
        let single = [child_name.to_owned()];
        validate_clean_relative_segments(&single)?;

        #[cfg(windows)]
        {
            use std::ffi::c_void;
            use std::os::windows::ffi::OsStrExt;
            use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};

            #[repr(C)]
            struct UnicodeString {
                length: u16,
                maximum_length: u16,
                buffer: *mut u16,
            }
            #[repr(C)]
            struct ObjectAttributes {
                length: u32,
                root_directory: *mut c_void,
                object_name: *mut UnicodeString,
                attributes: u32,
                security_descriptor: *mut c_void,
                security_quality_of_service: *mut c_void,
            }
            #[repr(C)]
            struct IoStatusBlock {
                status_or_pointer: usize,
                information: usize,
            }
            #[link(name = "ntdll")]
            extern "system" {
                fn NtCreateFile(
                    file_handle: *mut *mut c_void,
                    desired_access: u32,
                    object_attributes: *mut ObjectAttributes,
                    io_status_block: *mut IoStatusBlock,
                    allocation_size: *const i64,
                    file_attributes: u32,
                    share_access: u32,
                    create_disposition: u32,
                    create_options: u32,
                    ea_buffer: *mut c_void,
                    ea_length: u32,
                ) -> i32;
            }

            const OBJ_CASE_INSENSITIVE: u32 = 0x0000_0040;
            const FILE_OPEN: u32 = 0x0000_0001;
            const FILE_DIRECTORY_FILE: u32 = 0x0000_0001;
            const FILE_SYNCHRONOUS_IO_NONALERT: u32 = 0x0000_0020;
            const FILE_OPEN_REPARSE_POINT_NT: u32 = 0x0020_0000;
            const FILE_DIR_READ_TRAVERSE: u32 = 0x0010_00A1;
            const FILE_SHARE_ALL: u32 = 0x0000_0007;
            const STATUS_OBJECT_NAME_NOT_FOUND: i32 = -1_073_741_772;
            const STATUS_OBJECT_PATH_NOT_FOUND: i32 = -1_073_741_766;

            let mut utf16: Vec<u16> = std::ffi::OsStr::new(child_name).encode_wide().collect();
            let byte_len = u16::try_from(utf16.len().saturating_mul(2)).map_err(|_| {
                CoreError::rejected(
                    RejectionCode::InvalidInput,
                    "child name exceeds NT UNICODE_STRING length",
                )
            })?;
            let mut uni = UnicodeString {
                length: byte_len,
                maximum_length: byte_len,
                buffer: utf16.as_mut_ptr(),
            };
            let mut obj_attr = ObjectAttributes {
                length: std::mem::size_of::<ObjectAttributes>() as u32,
                root_directory: self.root_handle.as_raw_handle() as *mut c_void,
                object_name: &mut uni,
                attributes: OBJ_CASE_INSENSITIVE,
                security_descriptor: std::ptr::null_mut(),
                security_quality_of_service: std::ptr::null_mut(),
            };
            let mut iosb = IoStatusBlock {
                status_or_pointer: 0,
                information: 0,
            };
            let mut raw_handle: *mut c_void = std::ptr::null_mut();
            let status = unsafe {
                NtCreateFile(
                    &mut raw_handle,
                    FILE_DIR_READ_TRAVERSE,
                    &mut obj_attr,
                    &mut iosb,
                    std::ptr::null(),
                    0,
                    FILE_SHARE_ALL,
                    FILE_OPEN,
                    FILE_DIRECTORY_FILE | FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT_NT,
                    std::ptr::null_mut(),
                    0,
                )
            };
            if status < 0 || raw_handle.is_null() {
                let code = if status == STATUS_OBJECT_NAME_NOT_FOUND
                    || status == STATUS_OBJECT_PATH_NOT_FOUND
                {
                    RejectionCode::NotFound
                } else {
                    RejectionCode::Forbidden
                };
                return Err(CoreError::rejected(
                    code,
                    format!("child pack directory `{child_name}` rejected"),
                ));
            }
            let owned = unsafe { OwnedHandle::from_raw_handle(raw_handle as _) };
            let opened = fs::File::from(owned);
            let meta = opened.metadata().map_err(|e| {
                CoreError::Storage(format!("failed stating child pack dir `{child_name}`: {e}"))
            })?;
            if !meta.is_dir() || is_symlink_or_reparse(&meta) {
                return Err(CoreError::rejected(
                    RejectionCode::Forbidden,
                    format!("child pack directory `{child_name}` is a symlink/reparse point"),
                ));
            }
            Ok(Self {
                root_handle: opened,
            })
        }

        #[cfg(unix)]
        {
            use std::ffi::CString;
            use std::os::unix::io::{AsRawFd, FromRawFd, OwnedFd};

            let c_seg = CString::new(child_name.as_bytes()).map_err(|_| {
                CoreError::rejected(RejectionCode::InvalidInput, "child name contains NUL byte")
            })?;
            let next_fd = unsafe {
                libc::openat(
                    self.root_fd.as_raw_fd(),
                    c_seg.as_ptr(),
                    libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                )
            };
            if next_fd < 0 {
                let err = std::io::Error::last_os_error();
                let code = if err.kind() == std::io::ErrorKind::NotFound {
                    RejectionCode::NotFound
                } else {
                    RejectionCode::Forbidden
                };
                return Err(CoreError::rejected(
                    code,
                    format!("child pack directory `{child_name}` rejected: {err}"),
                ));
            }
            Ok(Self {
                root_fd: unsafe { OwnedFd::from_raw_fd(next_fd) },
            })
        }
    }

    /// Returns `Ok(true)` if ANY direct child entry named `child_name` exists inside this pinned
    /// directory (including symlinks/junctions/files), `Ok(false)` only when absent, failing closed
    /// on unexpected OS errors.
    pub fn has_any_child_entry(&self, child_name: &str) -> CoreResult<bool> {
        let single = [child_name.to_owned()];
        validate_clean_relative_segments(&single)?;

        #[cfg(windows)]
        {
            use std::ffi::c_void;
            use std::os::windows::ffi::OsStrExt;
            use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};

            #[repr(C)]
            struct UnicodeString {
                length: u16,
                maximum_length: u16,
                buffer: *mut u16,
            }
            #[repr(C)]
            struct ObjectAttributes {
                length: u32,
                root_directory: *mut c_void,
                object_name: *mut UnicodeString,
                attributes: u32,
                security_descriptor: *mut c_void,
                security_quality_of_service: *mut c_void,
            }
            #[repr(C)]
            struct IoStatusBlock {
                status_or_pointer: usize,
                information: usize,
            }
            #[link(name = "ntdll")]
            extern "system" {
                fn NtCreateFile(
                    file_handle: *mut *mut c_void,
                    desired_access: u32,
                    object_attributes: *mut ObjectAttributes,
                    io_status_block: *mut IoStatusBlock,
                    allocation_size: *const i64,
                    file_attributes: u32,
                    share_access: u32,
                    create_disposition: u32,
                    create_options: u32,
                    ea_buffer: *mut c_void,
                    ea_length: u32,
                ) -> i32;
            }

            const OBJ_CASE_INSENSITIVE: u32 = 0x0000_0040;
            const FILE_OPEN: u32 = 0x0000_0001;
            const FILE_SYNCHRONOUS_IO_NONALERT: u32 = 0x0000_0020;
            const FILE_OPEN_REPARSE_POINT_NT: u32 = 0x0020_0000;
            const FILE_READ_ATTRS_SYNC: u32 = 0x0010_0080;
            const FILE_SHARE_ALL: u32 = 0x0000_0007;
            const STATUS_OBJECT_NAME_NOT_FOUND: i32 = -1_073_741_772;
            const STATUS_OBJECT_PATH_NOT_FOUND: i32 = -1_073_741_766;

            let mut utf16: Vec<u16> = std::ffi::OsStr::new(child_name).encode_wide().collect();
            let byte_len = u16::try_from(utf16.len().saturating_mul(2)).map_err(|_| {
                CoreError::rejected(
                    RejectionCode::InvalidInput,
                    "child name exceeds NT UNICODE_STRING length",
                )
            })?;
            let mut uni = UnicodeString {
                length: byte_len,
                maximum_length: byte_len,
                buffer: utf16.as_mut_ptr(),
            };
            let mut obj_attr = ObjectAttributes {
                length: std::mem::size_of::<ObjectAttributes>() as u32,
                root_directory: self.root_handle.as_raw_handle() as *mut c_void,
                object_name: &mut uni,
                attributes: OBJ_CASE_INSENSITIVE,
                security_descriptor: std::ptr::null_mut(),
                security_quality_of_service: std::ptr::null_mut(),
            };
            let mut iosb = IoStatusBlock {
                status_or_pointer: 0,
                information: 0,
            };
            let mut raw_handle: *mut c_void = std::ptr::null_mut();
            let status = unsafe {
                NtCreateFile(
                    &mut raw_handle,
                    FILE_READ_ATTRS_SYNC,
                    &mut obj_attr,
                    &mut iosb,
                    std::ptr::null(),
                    0,
                    FILE_SHARE_ALL,
                    FILE_OPEN,
                    FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT_NT,
                    std::ptr::null_mut(),
                    0,
                )
            };
            if status >= 0 && !raw_handle.is_null() {
                let _owned = unsafe { OwnedHandle::from_raw_handle(raw_handle as _) };
                return Ok(true);
            }
            if status == STATUS_OBJECT_NAME_NOT_FOUND || status == STATUS_OBJECT_PATH_NOT_FOUND {
                return Ok(false);
            }
            Err(CoreError::Storage(format!(
                "failed probing child `{child_name}` (NTSTATUS=0x{:08x})",
                status as u32
            )))
        }

        #[cfg(unix)]
        {
            use std::ffi::CString;
            use std::os::unix::io::AsRawFd;

            let c_seg = CString::new(child_name.as_bytes()).map_err(|_| {
                CoreError::rejected(RejectionCode::InvalidInput, "child name contains NUL byte")
            })?;
            let mut st: libc::stat = unsafe { std::mem::zeroed() };
            let rc = unsafe {
                libc::fstatat(
                    self.root_fd.as_raw_fd(),
                    c_seg.as_ptr(),
                    &mut st,
                    libc::AT_SYMLINK_NOFOLLOW,
                )
            };
            if rc == 0 {
                return Ok(true);
            }
            let err = std::io::Error::last_os_error();
            if err.kind() == std::io::ErrorKind::NotFound {
                return Ok(false);
            }
            Err(CoreError::Storage(format!(
                "failed probing child `{child_name}`: {err}"
            )))
        }
    }

    /// Returns `true` iff a direct regular non-symlink file `child_name` can be opened strictly
    /// relative to this pinned root handle.
    pub fn has_regular_file(&self, child_name: &str) -> bool {
        self.open_contained_regular_file(&[child_name.to_owned()])
            .is_ok()
    }

    /// Scans direct child entries strictly through this pinned directory handle (never re-opening
    /// by pathname) and returns `Ok(true)` if ANY entry (directory, file, symlink, or junction)
    /// has a name whose ASCII-lowercased form starts with `prefix_ascii_lower`.
    pub fn has_any_child_with_prefix(&self, prefix_ascii_lower: &str) -> CoreResult<bool> {
        self.visit_children(|name| {
            name.get(..prefix_ascii_lower.len())
                .is_some_and(|start| start.eq_ignore_ascii_case(prefix_ascii_lower.as_bytes()))
        })
    }

    /// Lists a bounded number of direct children without reopening the directory by path.
    pub fn child_names_bounded(&self, max_entries: usize) -> CoreResult<Vec<String>> {
        let mut names = Vec::new();
        let mut invalid_filename = false;
        let exceeded = self.visit_children(|name| {
            let Ok(name) = std::str::from_utf8(name) else {
                invalid_filename = true;
                return true;
            };
            if names.len() >= max_entries {
                return true;
            }
            names.push(name.to_owned());
            false
        })?;
        if exceeded {
            return Err(CoreError::rejected(
                if invalid_filename {
                    RejectionCode::InvalidInput
                } else {
                    RejectionCode::ReviewLimitExceeded
                },
                "workspace directory exceeds the review limit or contains an invalid filename",
            ));
        }
        names.sort_unstable();
        Ok(names)
    }

    fn visit_children(&self, mut visit: impl FnMut(&[u8]) -> bool) -> CoreResult<bool> {
        #[cfg(windows)]
        {
            use std::ffi::c_void;
            use std::os::windows::io::AsRawHandle;

            #[repr(C)]
            struct IoStatusBlock {
                status_or_pointer: usize,
                information: usize,
            }
            #[repr(C)]
            struct FileNamesInfoHeader {
                next_entry_offset: u32,
                file_index: u32,
                file_name_length: u32,
                first_wchar: u16,
            }
            #[link(name = "ntdll")]
            extern "system" {
                fn NtQueryDirectoryFile(
                    file_handle: *mut c_void,
                    event: *mut c_void,
                    apc_routine: *mut c_void,
                    apc_context: *mut c_void,
                    io_status_block: *mut IoStatusBlock,
                    file_information: *mut c_void,
                    length: u32,
                    file_information_class: u32,
                    return_single_entry: u8,
                    file_name: *mut c_void,
                    restart_scan: u8,
                ) -> i32;
            }

            const FILE_NAMES_INFORMATION: u32 = 12;
            const STATUS_NO_MORE_FILES: i32 = -2_147_483_642; // 0x80000006
            const STATUS_NO_SUCH_FILE: i32 = -1_073_741_809; // 0xC000000F

            let name_offset = std::mem::offset_of!(FileNamesInfoHeader, first_wchar);
            let mut aligned_buf = vec![0usize; 2048];
            let buf_bytes = aligned_buf.len() * std::mem::size_of::<usize>();
            let mut restart = 1u8;
            loop {
                let mut iosb = IoStatusBlock {
                    status_or_pointer: 0,
                    information: 0,
                };
                let status = unsafe {
                    NtQueryDirectoryFile(
                        self.root_handle.as_raw_handle() as *mut c_void,
                        std::ptr::null_mut(),
                        std::ptr::null_mut(),
                        std::ptr::null_mut(),
                        &mut iosb,
                        aligned_buf.as_mut_ptr().cast::<c_void>(),
                        buf_bytes as u32,
                        FILE_NAMES_INFORMATION,
                        0,
                        std::ptr::null_mut(),
                        restart,
                    )
                };
                restart = 0;
                if status == STATUS_NO_MORE_FILES || status == STATUS_NO_SUCH_FILE {
                    return Ok(false);
                }
                if status < 0 {
                    return Err(CoreError::Storage(format!(
                        "NtQueryDirectoryFile failed scanning pinned root (NTSTATUS=0x{:08x})",
                        status as u32
                    )));
                }
                let bytes_read = iosb.information.min(buf_bytes);
                if bytes_read < name_offset {
                    return Ok(false);
                }
                let base_ptr = aligned_buf.as_ptr().cast::<u8>();
                let mut offset = 0usize;
                while offset + name_offset <= bytes_read {
                    let hdr = unsafe { &*(base_ptr.add(offset).cast::<FileNamesInfoHeader>()) };
                    let name_len = hdr.file_name_length as usize;
                    if offset + name_offset + name_len <= bytes_read && name_len % 2 == 0 {
                        let wchar_count = name_len / 2;
                        let mut wide = Vec::with_capacity(wchar_count);
                        let name_ptr = unsafe { base_ptr.add(offset + name_offset) };
                        for i in 0..wchar_count {
                            let lo = unsafe { *name_ptr.add(i * 2) };
                            let hi = unsafe { *name_ptr.add(i * 2 + 1) };
                            wide.push(u16::from_le_bytes([lo, hi]));
                        }
                        let entry_name = String::from_utf16_lossy(&wide);
                        if entry_name != "." && entry_name != ".." && visit(entry_name.as_bytes()) {
                            return Ok(true);
                        }
                    }
                    if hdr.next_entry_offset == 0 {
                        break;
                    }
                    offset = offset.saturating_add(hdr.next_entry_offset as usize);
                }
            }
        }

        #[cfg(unix)]
        {
            use std::ffi::CStr;
            use std::os::unix::io::AsRawFd;

            let dup_fd = unsafe {
                libc::openat(
                    self.root_fd.as_raw_fd(),
                    c".".as_ptr(),
                    libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC | libc::O_NOFOLLOW,
                )
            };
            if dup_fd < 0 {
                return Err(CoreError::Storage(format!(
                    "openat failed scanning pinned root: {}",
                    std::io::Error::last_os_error()
                )));
            }
            let dir_ptr = unsafe { libc::fdopendir(dup_fd) };
            if dir_ptr.is_null() {
                let err = std::io::Error::last_os_error();
                unsafe {
                    libc::close(dup_fd);
                }
                return Err(CoreError::Storage(format!(
                    "fdopendir failed scanning pinned root: {err}"
                )));
            }
            let mut found = false;
            let mut read_err: Option<std::io::Error> = None;
            loop {
                // Clear errno immediately before each `readdir` call so EOF (`errno == 0`) is
                // strictly distinguished from `readdir` errors (e.g. `EIO`), failing closed across
                // all supported Unix libc targets!
                unsafe {
                    #[cfg(any(target_os = "linux", target_os = "dragonfly"))]
                    {
                        *libc::__errno_location() = 0;
                    }
                    #[cfg(any(
                        target_os = "android",
                        target_os = "netbsd",
                        target_os = "openbsd",
                        target_os = "cygwin"
                    ))]
                    {
                        *libc::__errno() = 0;
                    }
                    #[cfg(any(target_os = "macos", target_os = "ios", target_os = "freebsd"))]
                    {
                        *libc::__error() = 0;
                    }
                    #[cfg(any(target_os = "solaris", target_os = "illumos"))]
                    {
                        *libc::___errno() = 0;
                    }
                }
                let ent = unsafe { libc::readdir(dir_ptr) };
                if ent.is_null() {
                    let err = std::io::Error::last_os_error();
                    if err.raw_os_error().unwrap_or(0) != 0 {
                        read_err = Some(err);
                    }
                    break;
                }
                let name_bytes = unsafe { CStr::from_ptr((*ent).d_name.as_ptr()).to_bytes() };
                if name_bytes == b"." || name_bytes == b".." {
                    continue;
                }
                if visit(name_bytes) {
                    found = true;
                    break;
                }
            }
            unsafe {
                libc::closedir(dir_ptr);
            }
            if let Some(err) = read_err {
                return Err(CoreError::Storage(format!(
                    "readdir failed scanning pinned root: {err}"
                )));
            }
            Ok(found)
        }
    }

    /// Opens a regular non-reparse file strictly relative to the pinned root kernel handle,
    /// walking component-by-component with zero root re-canonicalization.
    pub fn open_contained_regular_file(
        &self,
        clean_segments: &[String],
    ) -> CoreResult<(fs::File, fs::Metadata)> {
        validate_clean_relative_segments(clean_segments)?;

        #[cfg(windows)]
        {
            use std::ffi::c_void;
            use std::os::windows::ffi::OsStrExt;
            use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};

            #[repr(C)]
            struct UnicodeString {
                length: u16,
                maximum_length: u16,
                buffer: *mut u16,
            }
            #[repr(C)]
            struct ObjectAttributes {
                length: u32,
                root_directory: *mut c_void,
                object_name: *mut UnicodeString,
                attributes: u32,
                security_descriptor: *mut c_void,
                security_quality_of_service: *mut c_void,
            }
            #[repr(C)]
            struct IoStatusBlock {
                status_or_pointer: usize,
                information: usize,
            }
            #[link(name = "ntdll")]
            extern "system" {
                fn NtCreateFile(
                    file_handle: *mut *mut c_void,
                    desired_access: u32,
                    object_attributes: *mut ObjectAttributes,
                    io_status_block: *mut IoStatusBlock,
                    allocation_size: *const i64,
                    file_attributes: u32,
                    share_access: u32,
                    create_disposition: u32,
                    create_options: u32,
                    ea_buffer: *mut c_void,
                    ea_length: u32,
                ) -> i32;
            }

            const OBJ_CASE_INSENSITIVE: u32 = 0x0000_0040;
            const FILE_OPEN: u32 = 0x0000_0001;
            const FILE_DIRECTORY_FILE: u32 = 0x0000_0001;
            const FILE_NON_DIRECTORY_FILE: u32 = 0x0000_0040;
            const FILE_SYNCHRONOUS_IO_NONALERT: u32 = 0x0000_0020;
            const FILE_OPEN_REPARSE_POINT_NT: u32 = 0x0020_0000;
            const FILE_DIR_READ_TRAVERSE: u32 = 0x0010_00A1; // FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE
            const FILE_READ_DATA_AND_ATTRS: u32 = 0x0012_0089;
            const FILE_SHARE_ALL: u32 = 0x0000_0007;
            const STATUS_OBJECT_NAME_NOT_FOUND: i32 = -1_073_741_772;
            const STATUS_OBJECT_PATH_NOT_FOUND: i32 = -1_073_741_766;
            const STATUS_FILE_IS_A_DIRECTORY: i32 = -1_073_741_638;
            const STATUS_NOT_A_DIRECTORY: i32 = -1_073_741_565;

            let mut owned_dir: Option<fs::File> = None;
            let last_idx = clean_segments.len() - 1;
            for (idx, seg) in clean_segments.iter().enumerate() {
                let is_last = idx == last_idx;
                let parent_raw = match owned_dir.as_ref() {
                    Some(dir) => dir.as_raw_handle() as *mut c_void,
                    None => self.root_handle.as_raw_handle() as *mut c_void,
                };
                let mut utf16: Vec<u16> = std::ffi::OsStr::new(seg).encode_wide().collect();
                let byte_len = u16::try_from(utf16.len().saturating_mul(2)).map_err(|_| {
                    CoreError::rejected(
                        RejectionCode::InvalidInput,
                        "path component exceeds NT UNICODE_STRING length",
                    )
                })?;
                let mut uni = UnicodeString {
                    length: byte_len,
                    maximum_length: byte_len,
                    buffer: utf16.as_mut_ptr(),
                };
                let mut obj_attr = ObjectAttributes {
                    length: std::mem::size_of::<ObjectAttributes>() as u32,
                    root_directory: parent_raw,
                    object_name: &mut uni,
                    attributes: OBJ_CASE_INSENSITIVE,
                    security_descriptor: std::ptr::null_mut(),
                    security_quality_of_service: std::ptr::null_mut(),
                };
                let mut iosb = IoStatusBlock {
                    status_or_pointer: 0,
                    information: 0,
                };
                let mut raw_handle: *mut c_void = std::ptr::null_mut();
                let create_options = if is_last {
                    FILE_NON_DIRECTORY_FILE
                        | FILE_SYNCHRONOUS_IO_NONALERT
                        | FILE_OPEN_REPARSE_POINT_NT
                } else {
                    FILE_DIRECTORY_FILE | FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT_NT
                };
                let desired_access = if is_last {
                    FILE_READ_DATA_AND_ATTRS
                } else {
                    FILE_DIR_READ_TRAVERSE
                };
                let status = unsafe {
                    NtCreateFile(
                        &mut raw_handle,
                        desired_access,
                        &mut obj_attr,
                        &mut iosb,
                        std::ptr::null(),
                        0,
                        FILE_SHARE_ALL,
                        FILE_OPEN,
                        create_options,
                        std::ptr::null_mut(),
                        0,
                    )
                };
                if status < 0 || raw_handle.is_null() {
                    if status == STATUS_OBJECT_NAME_NOT_FOUND
                        || status == STATUS_OBJECT_PATH_NOT_FOUND
                    {
                        return Err(CoreError::rejected(
                            RejectionCode::NotFound,
                            format!("asset component `{seg}` not found"),
                        ));
                    }
                    if status == STATUS_FILE_IS_A_DIRECTORY || status == STATUS_NOT_A_DIRECTORY {
                        return Err(CoreError::rejected(
                            RejectionCode::Forbidden,
                            format!("blocked non-regular component `{seg}`"),
                        ));
                    }
                    return Err(CoreError::rejected(
                        RejectionCode::Forbidden,
                        format!(
                            "blocked component `{seg}` (NTSTATUS=0x{:08x})",
                            status as u32
                        ),
                    ));
                }
                let owned = unsafe { OwnedHandle::from_raw_handle(raw_handle as _) };
                let opened = fs::File::from(owned);
                let meta = opened.metadata().map_err(|e| {
                    CoreError::Storage(format!("failed stating opened component `{seg}`: {e}"))
                })?;
                if is_symlink_or_reparse(&meta) {
                    return Err(CoreError::rejected(
                        RejectionCode::Forbidden,
                        format!("blocked symlink/reparse point escape at `{seg}`"),
                    ));
                }
                if is_last {
                    if !is_regular_disk_file(&opened, &meta) {
                        return Err(CoreError::rejected(
                            RejectionCode::Forbidden,
                            "opened asset handle is not a regular disk file",
                        ));
                    }
                    return Ok((opened, meta));
                }
                if !meta.is_dir() {
                    return Err(CoreError::rejected(
                        RejectionCode::Forbidden,
                        format!("ancestor component `{seg}` is not a directory"),
                    ));
                }
                owned_dir = Some(opened);
            }
            Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "relative file path must not be empty",
            ))
        }

        #[cfg(unix)]
        {
            use std::ffi::CString;
            use std::os::unix::io::{AsRawFd, FromRawFd, OwnedFd};

            let mut owned_dir: Option<OwnedFd> = None;
            let last_idx = clean_segments.len() - 1;
            for (idx, seg) in clean_segments.iter().enumerate() {
                let c_seg = CString::new(seg.as_bytes()).map_err(|_| {
                    CoreError::rejected(
                        RejectionCode::InvalidInput,
                        "asset segment contains NUL byte",
                    )
                })?;
                let is_last = idx == last_idx;
                let parent_fd = match owned_dir.as_ref() {
                    Some(fd) => fd.as_raw_fd(),
                    None => self.root_fd.as_raw_fd(),
                };
                let flags = if is_last {
                    libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK
                } else {
                    libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC
                };
                let next_fd = unsafe { libc::openat(parent_fd, c_seg.as_ptr(), flags) };
                if next_fd < 0 {
                    let err = std::io::Error::last_os_error();
                    let raw = err.raw_os_error();
                    if raw == Some(libc::ELOOP) || raw == Some(libc::ENOTDIR) {
                        return Err(CoreError::rejected(
                            RejectionCode::Forbidden,
                            format!("blocked symlink/non-directory escape at `{seg}`"),
                        ));
                    }
                    return Err(CoreError::rejected(
                        RejectionCode::NotFound,
                        format!("asset component `{seg}` not found: {err}"),
                    ));
                }
                let owned = unsafe { OwnedFd::from_raw_fd(next_fd) };
                if is_last {
                    let file = fs::File::from(owned);
                    let meta = file.metadata().map_err(|e| {
                        CoreError::Storage(format!("failed stating opened file handle: {e}"))
                    })?;
                    if !is_regular_disk_file(&file, &meta) {
                        return Err(CoreError::rejected(
                            RejectionCode::Forbidden,
                            "opened asset handle is not a regular disk file",
                        ));
                    }
                    return Ok((file, meta));
                }
                owned_dir = Some(owned);
            }
            Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "relative file path must not be empty",
            ))
        }
    }
}

fn validate_clean_relative_segments(clean_segments: &[String]) -> CoreResult<()> {
    if clean_segments.is_empty() {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "relative file path must not be empty",
        ));
    }
    for seg in clean_segments {
        if seg.is_empty()
            || seg == "."
            || seg == ".."
            || seg.contains('/')
            || seg.contains('\\')
            || seg.contains('\0')
            || seg.contains(':')
            || seg.chars().any(char::is_control)
            || seg.ends_with('.')
            || seg.ends_with(' ')
        {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                "invalid or disallowed path segment",
            ));
        }
    }
    Ok(())
}

/// Opens a regular, non-symlink/non-reparse file strictly contained within `root_dir`,
/// validating every relative segment at open time using a pinned root handle.
pub fn open_contained_regular_file_checked(
    root_dir: &Path,
    clean_segments: &[String],
) -> CoreResult<(fs::File, fs::Metadata)> {
    if !root_dir.is_absolute() {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "pack root directory must be an absolute path",
        ));
    }
    let pinned = PinnedContainmentRoot::open(root_dir)?;
    pinned.open_contained_regular_file(clean_segments)
}

/// Returns `true` iff the opened handle is a regular non-reparse disk file (rejects directories,
/// symlinks, reparse points, FIFOs, named pipes, consoles, and character devices).
pub fn is_regular_disk_file(file: &fs::File, meta: &fs::Metadata) -> bool {
    if !meta.is_file() || is_symlink_or_reparse(meta) {
        return false;
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Foundation::HANDLE;
        use windows_sys::Win32::Storage::FileSystem::{GetFileType, FILE_TYPE_DISK};
        let kind = unsafe { GetFileType(file.as_raw_handle() as HANDLE) };
        if kind != FILE_TYPE_DISK {
            return false;
        }
    }
    #[cfg(not(windows))]
    {
        let _ = file;
    }
    true
}

/// Opens `path` component-by-component without following symlinks or reparse points in ANY
/// ancestor directory or the final leaf (non-blocking on Unix so FIFOs cannot stall), confirms
/// the opened handle is a regular non-reparse disk file, and reads at most `max_bytes` directly
/// from that handle.
pub fn read_regular_file_bounded(path: &Path, max_bytes: usize) -> CoreResult<Vec<u8>> {
    let (file, meta) = open_regular_file_no_follow(path)?;
    let cap = (max_bytes as u64).saturating_add(1);
    let mut bytes = Vec::with_capacity((meta.len() as usize).min(max_bytes));
    file.take(cap).read_to_end(&mut bytes).map_err(|err| {
        CoreError::rejected(
            RejectionCode::InvalidInput,
            format!("failed reading file `{}`: {err}", path.display()),
        )
    })?;
    if bytes.len() > max_bytes {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            format!("file exceeds maximum allowed size of {max_bytes} bytes"),
        ));
    }
    Ok(bytes)
}

/// Opens `path` the way [`read_regular_file_bounded`] does, for callers that read it in pieces.
pub fn open_regular_file_no_follow(path: &Path) -> CoreResult<(fs::File, fs::Metadata)> {
    let file = open_file_no_follow_walk(path)?;
    let meta = file.metadata().map_err(|err| {
        CoreError::rejected(
            RejectionCode::InvalidInput,
            format!("failed inspecting file `{}`: {err}", path.display()),
        )
    })?;
    if !is_regular_disk_file(&file, &meta) {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "source path must be a regular non-symlink file",
        ));
    }
    Ok((file, meta))
}

/// Compares two single filename components using OS filename equivalence rules:
/// - On Windows, trims trailing `.` and `' '` from raw UTF-16 code units and uses native
///   `CompareStringOrdinal(..., bIgnoreCase = TRUE)` so NTFS case folding matches the OS.
/// - On Unix, compares exact raw OS byte sequences plus simple case folding for UTF-8 names.
pub fn os_filenames_equivalent(a: &std::ffi::OsStr, b: &std::ffi::OsStr) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;

        #[link(name = "kernel32")]
        extern "system" {
            fn CompareStringOrdinal(
                lp_string1: *const u16,
                cch_count1: i32,
                lp_string2: *const u16,
                cch_count2: i32,
                b_ignore_case: i32,
            ) -> i32;
        }
        const CSTR_EQUAL: i32 = 2;

        fn trim_win_trailing(u: &[u16]) -> &[u16] {
            let mut end = u.len();
            while end > 0 && matches!(u[end - 1], 0x002E | 0x0020) {
                end -= 1;
            }
            &u[..end]
        }

        let a_wide: Vec<u16> = a.encode_wide().collect();
        let b_wide: Vec<u16> = b.encode_wide().collect();
        let a_trimmed = trim_win_trailing(&a_wide);
        let b_trimmed = trim_win_trailing(&b_wide);
        let (Ok(len_a), Ok(len_b)) = (
            i32::try_from(a_trimmed.len()),
            i32::try_from(b_trimmed.len()),
        ) else {
            return false;
        };
        unsafe {
            CompareStringOrdinal(a_trimmed.as_ptr(), len_a, b_trimmed.as_ptr(), len_b, 1)
                == CSTR_EQUAL
        }
    }
    #[cfg(not(windows))]
    {
        if a == b {
            return true;
        }
        match (a.to_str(), b.to_str()) {
            (Some(sa), Some(sb)) => sa.to_lowercase() == sb.to_lowercase(),
            _ => false,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct FileIdentity {
    #[cfg(windows)]
    volume: u32,
    #[cfg(windows)]
    index_high: u32,
    #[cfg(windows)]
    index_low: u32,
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
}

impl FileIdentity {
    /// Stable, platform-specific representation used for persisted directory identity.
    pub fn storage_key(self) -> String {
        #[cfg(windows)]
        {
            format!(
                "windows:{:08x}:{:08x}{:08x}",
                self.volume, self.index_high, self.index_low
            )
        }
        #[cfg(unix)]
        {
            format!("unix:{:016x}:{:016x}", self.dev, self.ino)
        }
    }
}

#[cfg(windows)]
fn file_identity_from_handle(file: &fs::File) -> std::io::Result<FileIdentity> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::HANDLE;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
    };

    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    let ok = unsafe { GetFileInformationByHandle(file.as_raw_handle() as HANDLE, &mut info) };
    if ok == 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(FileIdentity {
        volume: info.dwVolumeSerialNumber,
        index_high: info.nFileIndexHigh,
        index_low: info.nFileIndexLow,
    })
}

#[cfg(unix)]
fn file_identity_from_fd(fd: std::os::unix::io::RawFd) -> std::io::Result<FileIdentity> {
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    let rc = unsafe { libc::fstat(fd, &mut st) };
    if rc != 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(FileIdentity {
        dev: st.st_dev as u64,
        ino: st.st_ino as u64,
    })
}

/// Captures a directory identity without traversing links or reparse points.
pub fn directory_identity_no_follow(path: &Path) -> CoreResult<FileIdentity> {
    let directory = open_dir_no_follow_walk(path, true)?;
    #[cfg(windows)]
    let identity = file_identity_from_handle(&directory);
    #[cfg(unix)]
    let identity = {
        use std::os::fd::AsRawFd;
        file_identity_from_fd(directory.as_raw_fd())
    };
    identity.map_err(|error| {
        CoreError::Storage(format!(
            "failed reading project directory identity: {error}"
        ))
    })
}

/// Inspects `path` via component-by-component no-follow walk (rejecting symlinks/reparse points)
/// and returns its OS `FileIdentity` WITHOUT opening an extra Unix fd on the target file itself
/// (so closing a probe fd can NEVER release POSIX `fcntl` advisory locks held by SQLite).
pub fn file_identity_no_follow(path: &Path) -> CoreResult<FileIdentity> {
    #[cfg(windows)]
    {
        let file = open_file_no_follow_walk(path)?;
        file_identity_from_handle(&file).map_err(|err| {
            CoreError::Storage(format!(
                "failed reading OS file identity for `{}`: {err}",
                path.display()
            ))
        })
    }
    #[cfg(unix)]
    {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        use std::os::unix::io::AsRawFd;

        let file_name = path.file_name().ok_or_else(|| {
            CoreError::rejected(
                RejectionCode::InvalidInput,
                format!("path `{}` must name a file", path.display()),
            )
        })?;
        let parent = path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        let parent_fd = open_dir_no_follow_walk(parent, true)?;
        let c_name = CString::new(file_name.as_bytes()).map_err(|_| {
            CoreError::rejected(RejectionCode::InvalidInput, "filename contains NUL byte")
        })?;
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        let rc = unsafe {
            libc::fstatat(
                parent_fd.as_raw_fd(),
                c_name.as_ptr(),
                &mut st,
                libc::AT_SYMLINK_NOFOLLOW,
            )
        };
        if rc != 0 {
            let err = std::io::Error::last_os_error();
            if err.kind() == std::io::ErrorKind::NotFound {
                return Err(CoreError::rejected(
                    RejectionCode::NotFound,
                    format!("file `{}` not found", path.display()),
                ));
            }
            return Err(CoreError::Storage(format!(
                "failed stating `{}` without following links: {err}",
                path.display()
            )));
        }
        let mode_type = st.st_mode & libc::S_IFMT;
        if mode_type == libc::S_IFLNK {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                format!("blocked symlink at `{}`", path.display()),
            ));
        }
        if mode_type != libc::S_IFREG {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                format!("path `{}` is not a regular file", path.display()),
            ));
        }
        Ok(FileIdentity {
            dev: st.st_dev as u64,
            ino: st.st_ino as u64,
        })
    }
}

/// Writes layout export bytes via a sibling temp file + atomic rename, refusing to overwrite
/// the SQLite database file or its `-wal`, `-shm`, `-journal`, or `.lock` siblings.
pub fn write_layout_export_atomic(dest: &Path, db_path: &Path, bytes: &[u8]) -> CoreResult<()> {
    use std::io::Write;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

    let dest_name = dest.file_name().ok_or_else(|| {
        CoreError::rejected(RejectionCode::InvalidInput, "output path must name a file")
    })?;
    if dest_name
        .to_str()
        .is_some_and(|s| s.trim_end_matches(['.', ' ']).is_empty())
    {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "output filename is invalid",
        ));
    }
    if let Ok(meta) = fs::symlink_metadata(dest) {
        if is_symlink_or_reparse(&meta) || !meta.is_file() {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                format!(
                    "refusing to overwrite symlink or non-regular path `{}`",
                    dest.display()
                ),
            ));
        }
    }

    let dest_parent = dest
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let canon_dest_parent = fs::canonicalize(dest_parent).map_err(|err| {
        CoreError::rejected(
            RejectionCode::InvalidInput,
            format!(
                "failed resolving output directory `{}`: {err}",
                dest_parent.display()
            ),
        )
    })?;

    let db_parent = db_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    if let (Ok(canon_db_parent), Some(db_name)) = (fs::canonicalize(db_parent), db_path.file_name())
    {
        if canon_dest_parent == canon_db_parent {
            let mut protected = vec![db_name.to_os_string()];
            for suffix in ["-wal", "-shm", "-journal"] {
                let mut sidecar = db_name.to_os_string();
                sidecar.push(suffix);
                protected.push(sidecar);
            }
            if let Some(lock_name) = db_path.with_extension("lock").file_name() {
                protected.push(lock_name.to_os_string());
            }
            if protected
                .iter()
                .any(|name| os_filenames_equivalent(dest_name, name))
            {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    "layout output would overwrite the database or one of its SQLite sidecar files",
                ));
            }
        }
    }

    let publish_dir =
        normalize_windows_verbatim_prefix(&canon_dest_parent).unwrap_or(canon_dest_parent);
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path = publish_dir.join(format!(
        ".acr-layout-export-{}-{seq}.tmp",
        std::process::id()
    ));
    let write_result = (|| -> std::io::Result<()> {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        Ok(())
    })();
    if let Err(err) = write_result {
        let _ = fs::remove_file(&tmp_path);
        return Err(CoreError::Storage(format!(
            "failed staging layout export `{}`: {err}",
            dest.display()
        )));
    }
    let final_dest = publish_dir.join(dest_name);
    if let Err(err) = fs::rename(&tmp_path, &final_dest) {
        let _ = fs::remove_file(&tmp_path);
        return Err(CoreError::Storage(format!(
            "failed publishing layout export `{}`: {err}",
            dest.display()
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    struct TempDirGuard(PathBuf);

    impl TempDirGuard {
        fn new(prefix: &str) -> Self {
            static SEQ: AtomicU64 = AtomicU64::new(0);
            let id = SEQ.fetch_add(1, Ordering::Relaxed);
            let dir = std::env::temp_dir().join(format!("{prefix}-{}-{id}", std::process::id()));
            fs::create_dir_all(&dir).expect("create temp test dir");
            Self(dir)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn infers_and_resolves_html_and_common_artifact_mime_types() {
        let html_bytes = b"<!DOCTYPE html><html><body><h1>Report</h1></body></html>";

        assert_eq!(
            infer_artifact_mime_type("reports/summary.html", html_bytes),
            "text/html"
        );
        assert_eq!(
            infer_artifact_mime_type("reports/legacy.HTM", html_bytes),
            "text/html"
        );
        assert_eq!(
            infer_artifact_mime_type("reports/doc.xhtml", html_bytes),
            "application/xhtml+xml"
        );
        assert_eq!(
            infer_artifact_mime_type("docs/spec.md", b"# Spec"),
            "text/markdown"
        );
        assert_eq!(
            infer_artifact_mime_type("src/lib.rs", b"pub fn main() {}"),
            "text/x-rust"
        );
        assert_eq!(
            infer_artifact_mime_type("assets/icon.webp", b"RIFF"),
            "image/webp"
        );
        assert_eq!(
            infer_artifact_mime_type("assets/chart.svg", b"<svg></svg>"),
            "image/svg+xml"
        );

        // Extensionless or unknown extension falls back to content sniffing, including HTML documents.
        assert_eq!(
            infer_artifact_mime_type("reports/output", html_bytes),
            "text/html"
        );
        assert_eq!(
            infer_artifact_mime_type(
                "reports/fragment.custom",
                b"\xEF\xBB\xBF  <HTML><body>ok</body></html>"
            ),
            "text/html"
        );
        assert_eq!(
            infer_artifact_mime_type("notes/plain.custom", b"just plain text"),
            "text/plain"
        );
        assert_eq!(
            infer_artifact_mime_type("raw/blob.bin", &[0x00, 0xFF, 0x10, 0x20]),
            "application/octet-stream"
        );

        // Resolution keeps explicit valid MIME types and infers when omitted, blank, malformed, or generic.
        assert_eq!(
            resolve_artifact_mime_type(None, "reports/summary.html", html_bytes),
            "text/html"
        );
        assert_eq!(
            resolve_artifact_mime_type(Some("   "), "reports/summary.htm", html_bytes),
            "text/html"
        );
        assert_eq!(
            resolve_artifact_mime_type(
                Some("application/octet-stream"),
                "reports/summary.html",
                html_bytes
            ),
            "text/html"
        );
        assert_eq!(
            resolve_artifact_mime_type(
                Some("invalid-no-slash"),
                "reports/summary.html",
                html_bytes
            ),
            "text/html"
        );
        assert_eq!(
            resolve_artifact_mime_type(
                Some("text/html; charset=utf-8"),
                "reports/summary.html",
                html_bytes
            ),
            "text/html; charset=utf-8"
        );
        assert_eq!(
            resolve_artifact_mime_type(Some("text/plain"), "notes/raw.txt", b"hello"),
            "text/plain"
        );
    }

    #[test]
    fn reads_publishes_and_verifies_html_workspace_artifacts() {
        let root = TempDirGuard::new("acr-html-artifact");
        let workspace = root.path().join("workspace");
        let blobs_dir = root.path().join("blobs");
        fs::create_dir_all(workspace.join("reports")).expect("create reports dir");
        ensure_owner_dir(&blobs_dir).expect("create blobs dir");

        let html = b"<!doctype html><html><head><title>Metrics</title></head><body><main>OK</main></body></html>";
        fs::write(workspace.join("reports").join("metrics.html"), html).expect("write html");
        fs::write(workspace.join("reports").join("legacy.htm"), html).expect("write htm");

        for rel in ["reports/metrics.html", "reports/legacy.htm"] {
            let verified =
                read_contained_workspace_artifact(&workspace, rel, MAX_PINNED_ARTIFACT_BYTES)
                    .expect("read contained html artifact");
            assert_eq!(verified.normalized_rel_path, rel);
            assert_eq!(verified.byte_size, html.len() as i64);
            assert_eq!(verified.bytes, html);
            assert_eq!(
                resolve_artifact_mime_type(None, &verified.normalized_rel_path, &verified.bytes),
                "text/html"
            );

            let blob_path =
                content_addressed_blob_path(&blobs_dir, &verified.sha256_hex).expect("blob path");
            ensure_owner_dir(blob_path.parent().expect("shard dir")).expect("create shard dir");
            if !blob_path.exists() {
                let tmp = blob_path.with_extension("tmp");
                fs::write(&tmp, &verified.bytes).expect("write staging blob");
                publish_file_durable(&tmp, &blob_path).expect("publish blob");
            }
            let read_back = read_verified_blob(
                &blob_path,
                &verified.sha256_hex,
                verified.byte_size as u64,
                MAX_PINNED_ARTIFACT_BYTES,
            )
            .expect("verify html blob");
            assert_eq!(read_back, html);
        }
    }

    #[test]
    fn remote_host_file_blocklist_allows_normal_and_blocks_sensitive_paths() {
        let home = PathBuf::from(r"C:\Users\alice");
        let unix_home = PathBuf::from("/home/alice");
        let homes = vec![home.clone(), unix_home.clone()];
        let extra_roots = vec![PathBuf::from(r"D:\CustomAcrData")];

        // Allowed normal host files (including CLI artifact/brain screenshots, transcripts, and env templates).
        for allowed in [
            r"\\?\C:\Users\alice\.gemini\antigravity-cli\brain\sess-1\shot-01.png",
            r"C:\Users\alice\.gemini\antigravity-cli\brain\sess-1\plan.md",
            r"C:\Users\alice\Documents\notes.txt",
            r"D:\Projects\other-repo\src\main.rs",
            r"D:\Projects\other-repo\.env.example",
            r"D:\CustomAcrData-other\README.md",
            "/home/alice/.claude/projects/demo/transcript.jsonl",
            "/tmp/build-output.log",
        ] {
            assert!(
                check_remote_host_file_allowed_with_context(
                    Path::new(allowed),
                    &homes,
                    &extra_roots
                )
                .is_ok(),
                "expected allowed host path: {allowed}"
            );
        }

        // Blocked sensitive directories, ACR data roots, CLI credentials, shell histories,
        // `.env*`, OS credential hives, browser profiles, and private keys.
        for blocked in [
            r"\\?\C:\Users\alice\.ssh\id_ed25519",
            r"C:\Users\alice\.ssh\config",
            r"C:\Users\alice\.aws\credentials",
            r"C:\Users\alice\.gnupg\secring.gpg",
            r"C:\Users\alice\.kube\config",
            r"C:\Users\alice\AppData\Roaming\Microsoft\Credentials\DFBE70A7",
            r"C:\Users\alice\AppData\Local\Google\Chrome\User Data\Default\Login Data",
            // ACR's own secrets (default `~/.agent-connect` AND custom `ACR_DATA_DIR`).
            r"C:\Users\alice\.agent-connect\acr.db",
            r"C:\Users\alice\.agent-connect\guild.sqlite-wal",
            r"C:\Users\alice\.agent-connect\guild.sqlite-shm",
            r"C:\Users\alice\.agent-connect\vault.json",
            r"C:\Users\alice\.agent-connect\run\local-user.token",
            r"C:\Users\alice\.agent-connect\run\dev-http.token",
            r"C:\Users\alice\.agent-connect\run\mcp-seat-gemini-lead.json",
            r"D:\CustomAcrData\run\local-user.token",
            r"\\?\D:\CustomAcrData\vault.json",
            // Agent CLI credentials.
            r"C:\Users\alice\.claude\.credentials.json",
            r"C:\Users\alice\.codex\auth.json",
            r"C:\Users\alice\.gemini\oauth_creds.json",
            r"C:\Users\alice\.gemini\google_accounts.json",
            "/home/alice/.local/share/opencode/auth.json",
            // Developer CLI credentials, histories, and `.env` files.
            "/home/alice/.config/gh/hosts.yml",
            r"C:\Users\alice\AppData\Roaming\GitHub CLI\hosts.yml",
            "/home/alice/.cargo/credentials.toml",
            "/home/alice/.terraform.d/credentials.tfrc.json",
            "/home/alice/.bash_history",
            "/home/alice/.zsh_history",
            r"C:\Users\alice\AppData\Roaming\Microsoft\Windows\PowerShell\PSReadLine\ConsoleHost_history.txt",
            r"D:\Projects\other-repo\.env",
            r"D:\Projects\other-repo\.env.local",
            r"D:\Projects\other-repo\.env.production",
            // OS hives, network UNC, private keys, keystores.
            r"C:\Windows\System32\config\SAM",
            r"\\server\share\secret.txt",
            "/home/alice/.ssh/known_hosts",
            "/Users/bob/Library/Keychains/login.keychain-db",
            "/etc/shadow",
            "/private/etc/shadow",
            "/var/root/.ssh/id_rsa",
            "/proc/1/environ",
            "/proc/self/cmdline",
            "/sys/class/dmi/id/product_uuid",
            "/home/alice/.claude.json",
            "/home/alice/.claude/settings.json",
            "/home/alice/.codex/config.toml",
            "/home/alice/.gemini/settings.json",
            "/home/alice/.cloudflared/cert.pem",
            "/home/alice/.config/git/credentials",
            "/home/alice/.bashrc",
            "/home/alice/.zshrc",
            r"D:\Scratch\id_rsa",
            r"D:\Scratch\server.pem",
            r"D:\Scratch\private.key",
            r"D:\Scratch\terraform.tfstate",
            r"D:\Scratch\notes.txt:secret",
            r"D:\Scratch\.git-credentials",
            r"D:\Scratch\secrets.kdbx",
            r"D:\Scratch\cert.pfx",
        ] {
            let err = check_remote_host_file_allowed_with_context(
                Path::new(blocked),
                &homes,
                &extra_roots,
            )
            .expect_err(&format!("expected blocked sensitive path: {blocked}"));
            assert_eq!(
                err.to_wire_rejection().code,
                RejectionCode::Forbidden,
                "blocked path must return Forbidden: {blocked}"
            );
        }

        // Verify handle-level re-check rejects blocked files before reading bytes.
        let tmp = TempDirGuard::new("acr-remote-host-blocklist");
        let secret_file = tmp.0.join("vault.json");
        fs::write(&secret_file, b"top-secret").expect("write vault.json");
        let blocked_root = tmp.0.canonicalize().unwrap_or_else(|_| tmp.0.clone());
        let err = read_contained_workspace_prefix_verified(
            &tmp.0,
            "vault.json",
            1024,
            |opened| check_remote_host_file_allowed_with_data_dirs(opened, &[blocked_root.clone()]),
        )
        .expect_err("opened handle inside blocked data_dir must be rejected");
        assert_eq!(err.to_wire_rejection().code, RejectionCode::Forbidden);
    }

    fn link_dir_for_test(link_path: &Path, target_dir: &Path) {
        #[cfg(windows)]
        {
            let status = std::process::Command::new("cmd")
                .args([
                    "/D",
                    "/C",
                    "mklink",
                    "/J",
                    &link_path.to_string_lossy(),
                    &target_dir.to_string_lossy(),
                ])
                .stdout(std::process::Stdio::null())
                .status()
                .expect("mklink /J must execute on Windows");
            assert!(status.success(), "mklink /J must succeed");
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(target_dir, link_path).expect("create dir symlink");
        }
    }

    #[test]
    fn resolves_contained_directories_with_the_same_containment_as_files() {
        let tmp = TempDirGuard::new("acr-contained-dir");
        let root = tmp.path().join("repo");
        let outside = tmp.path().join("outside");
        fs::create_dir_all(root.join("src/features")).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(root.join("src/main.rs"), b"fn main() {}").unwrap();
        fs::write(outside.join("leak.txt"), b"nope").unwrap();
        link_dir_for_test(&root.join("escape"), &outside);

        let canonical_root = root.canonicalize().unwrap();
        let (dir_path, dir_kind) = resolve_contained_workspace_entry(&root, "src/features").unwrap();
        assert_eq!(dir_kind, ContainedEntryKind::Directory);
        assert_eq!(
            Path::new(&dir_path).canonicalize().unwrap(),
            canonical_root.join("src").join("features")
        );
        assert!(!dir_path.starts_with(r"\\?\"), "display path drops the verbatim prefix");

        let (file_path, file_kind) = resolve_contained_workspace_entry(&root, "src/main.rs").unwrap();
        assert_eq!(file_kind, ContainedEntryKind::File);
        assert_eq!(
            Path::new(&file_path).canonicalize().unwrap(),
            canonical_root.join("src").join("main.rs")
        );
        assert_eq!(
            resolve_contained_workspace_path(&root, "src/features/").unwrap(),
            dir_path,
            "a trailing slash still names the directory"
        );

        // A symlink / junction to a directory outside the root is never followed, as a leaf or as
        // an ancestor, and traversal or an empty path never resolves to the root itself.
        for rejected in ["escape", "escape/", "escape/leak.txt", "../outside", "..", ".", "", "src/missing"] {
            assert!(
                resolve_contained_workspace_entry(&root, rejected).is_err(),
                "`{rejected}` must not resolve"
            );
            assert!(
                check_contained_workspace_entry(&root, rejected).is_err(),
                "`{rejected}` must not check out"
            );
        }

        assert_eq!(check_contained_workspace_entry(&root, "src/main.rs").unwrap(), "src/main.rs");
        assert_eq!(check_contained_workspace_entry(&root, "./src/features").unwrap(), "src/features/");
        assert_eq!(check_contained_workspace_dir(&root, "src").unwrap(), "src");
        assert!(check_contained_workspace_dir(&root, "src/main.rs").is_err(), "a file is not a directory");
        assert!(check_contained_workspace_file(&root, "src/features").is_err(), "a directory is not a file");
    }
}
