use std::collections::HashMap;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;

use acr_core::artifact_fs::{
    is_symlink_or_reparse, normalize_windows_verbatim_prefix,
    reject_symlink_or_reparse_ancestors_existing,
};
use acr_core::error::{CoreError, CoreResult, RejectionCode};
use acr_core::review::{GitAction, GitActionResult, GitBranchInfo, GitDiscardScope, GitPushTarget};
use tokio::io::AsyncReadExt;

use crate::file_mentions::path_segments;
use crate::repository_inspection::{git_binary, parse_porcelain_v1_z};

#[cfg(windows)]
const DISABLED_HOOKS_PATH: &str = "NUL";
#[cfg(not(windows))]
const DISABLED_HOOKS_PATH: &str = "/dev/null";

const MAX_GIT_OUTPUT_BYTES: usize = 512 * 1024;

static GIT_TIMEOUT_SECS: AtomicU64 = AtomicU64::new(15);
static GIT_LONG_TIMEOUT_SECS: AtomicU64 = AtomicU64::new(120);
static GIT_PUSH_TAGS: AtomicBool = AtomicBool::new(false);

/// Synchronizes `git.timeoutSeconds`, `git.longTimeoutSeconds`, and `git.pushTags` live.
pub fn sync_git_action_settings(settings: &acr_core::settings::GuildSettings) {
    let short = settings
        .effective_u64("git.timeoutSeconds", None)
        .clamp(5, 300);
    let long = settings
        .effective_u64("git.longTimeoutSeconds", None)
        .clamp(30, 900);
    GIT_TIMEOUT_SECS.store(short, Ordering::Relaxed);
    GIT_LONG_TIMEOUT_SECS.store(long, Ordering::Relaxed);
    GIT_PUSH_TAGS.store(
        settings.effective_bool("git.pushTags", None),
        Ordering::Relaxed,
    );
}

pub(crate) fn git_timeout() -> Duration {
    Duration::from_secs(GIT_TIMEOUT_SECS.load(Ordering::Relaxed))
}

pub(crate) fn git_long_timeout() -> Duration {
    Duration::from_secs(GIT_LONG_TIMEOUT_SECS.load(Ordering::Relaxed))
}

pub(crate) fn git_push_tags() -> bool {
    GIT_PUSH_TAGS.load(Ordering::Relaxed)
}

fn invalid_input(message: impl Into<String>) -> CoreError {
    CoreError::rejected(RejectionCode::InvalidInput, message)
}

fn conflict(message: impl Into<String>) -> CoreError {
    CoreError::rejected(RejectionCode::Conflict, message)
}

fn unavailable(message: impl Into<String>) -> CoreError {
    CoreError::rejected(RejectionCode::ServiceUnavailable, message)
}

fn summarize_git_error(stderr: &str, stdout: &str, fallback: &str) -> String {
    let raw = if !stderr.trim().is_empty() {
        stderr.trim()
    } else if !stdout.trim().is_empty() {
        stdout.trim()
    } else {
        fallback
    };
    let mut summary: String = raw.chars().take(500).collect();
    if raw.chars().count() > 500 {
        summary.push_str("...");
    }
    summary
}

fn validate_local_dir(input: &Path) -> CoreResult<(PathBuf, PathBuf)> {
    let text = input.to_string_lossy();
    if !input.is_absolute() || (text.starts_with(r"\\") && !text.starts_with(r"\\?\")) {
        return Err(invalid_input(
            "Repository path must be a local absolute path",
        ));
    }
    #[cfg(windows)]
    if !matches!(
        input.components().next(),
        Some(std::path::Component::Prefix(prefix))
            if matches!(
                prefix.kind(),
                std::path::Prefix::Disk(_) | std::path::Prefix::VerbatimDisk(_)
            )
    ) {
        return Err(invalid_input("Repository path must be on a local disk"));
    }
    let canonical = fs::canonicalize(input)
        .map_err(|_| invalid_input("Repository path could not be resolved"))?;
    #[cfg(windows)]
    if !matches!(
        canonical.components().next(),
        Some(std::path::Component::Prefix(prefix))
            if matches!(
                prefix.kind(),
                std::path::Prefix::Disk(_) | std::path::Prefix::VerbatimDisk(_)
            )
    ) {
        return Err(invalid_input(
            "Repository path must resolve to a local disk",
        ));
    }
    if !canonical.is_dir() {
        return Err(invalid_input("Repository path is not a directory"));
    }
    let normalized = normalize_windows_verbatim_prefix(&canonical)
        .map_err(|_| invalid_input("Repository path could not be normalized"))?;
    Ok((canonical, normalized))
}

async fn read_bounded<R>(mut reader: R, limit: usize) -> CoreResult<Vec<u8>>
where
    R: tokio::io::AsyncRead + Unpin,
{
    let mut buf = Vec::new();
    (&mut reader)
        .take(limit as u64 + 1)
        .read_to_end(&mut buf)
        .await
        .map_err(|_| unavailable("Failed to read Git command output"))?;
    if buf.len() > limit {
        return Err(unavailable("Git command output exceeded 512 KiB limit"));
    }
    Ok(buf)
}

/// A Git process rooted at `normalized_root`; the caller appends the subcommand and its arguments.
fn git_process(
    normalized_root: &Path,
    restricted_readonly: bool,
) -> CoreResult<tokio::process::Command> {
    let exe = git_binary()?;
    let mut command = tokio::process::Command::new(&exe);
    command.current_dir(normalized_root).args([
        "-c",
        "safe.directory=*",
        "--no-pager",
        "--literal-pathspecs",
    ]);
    if restricted_readonly {
        command.args([
            "-c",
            &format!("core.hooksPath={DISABLED_HOOKS_PATH}"),
            "-c",
            "core.fsmonitor=false",
            "-c",
            "diff.external=",
            "-c",
            "protocol.ext.allow=never",
            "-c",
            "core.sshCommand=false",
            "-c",
            "credential.helper=",
            "-c",
            "commit.gpgsign=false",
            "-c",
            "tag.gpgsign=false",
        ]);
    }
    command
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_EDITOR", "true")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    Ok(command)
}

async fn exec_git_bytes(
    normalized_root: &Path,
    args: &[&str],
    timeout: Duration,
    restricted_readonly: bool,
) -> CoreResult<(Option<i32>, Vec<u8>, Vec<u8>)> {
    let mut command = git_process(normalized_root, restricted_readonly)?;
    command.args(args);
    tokio::time::timeout(timeout, async move {
        let mut child = command
            .spawn()
            .map_err(|_| unavailable("Failed to launch Git process"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| unavailable("Missing Git stdout pipe"))?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| unavailable("Missing Git stderr pipe"))?;
        let (stdout_bytes, stderr_bytes) = tokio::try_join!(
            read_bounded(stdout, MAX_GIT_OUTPUT_BYTES),
            read_bounded(stderr, MAX_GIT_OUTPUT_BYTES),
        )?;
        let status = child
            .wait()
            .await
            .map_err(|_| unavailable("Failed waiting for Git process"))?;
        Ok((status.code(), stdout_bytes, stderr_bytes))
    })
    .await
    .map_err(|_| unavailable("Git command timed out"))?
}

async fn exec_git_text(
    normalized_root: &Path,
    args: &[&str],
    timeout: Duration,
    restricted_readonly: bool,
) -> CoreResult<(Option<i32>, String, String)> {
    let (code, stdout_bytes, stderr_bytes) =
        exec_git_bytes(normalized_root, args, timeout, restricted_readonly).await?;
    let stdout = String::from_utf8_lossy(&stdout_bytes).into_owned();
    let stderr = String::from_utf8_lossy(&stderr_bytes).into_owned();
    Ok((code, stdout, stderr))
}

async fn exec_git_with_code(
    normalized_root: &Path,
    args: &[&str],
    timeout: Duration,
) -> CoreResult<(Option<i32>, String, String)> {
    exec_git_text(normalized_root, args, timeout, true).await
}

async fn exec_git_for_trust(
    normalized_root: &Path,
    args: &[&str],
    timeout: Duration,
    trusted: bool,
) -> CoreResult<(Option<i32>, String, String)> {
    exec_git_text(normalized_root, args, timeout, !trusted).await
}

async fn validate_git_repo_root(repo_root: &Path) -> CoreResult<(PathBuf, PathBuf)> {
    let repo_root = repo_root.to_path_buf();
    let (canonical, normalized) =
        tokio::task::spawn_blocking(move || validate_local_dir(&repo_root))
            .await
            .map_err(|_| unavailable("Failed to inspect repository directory"))??;
    let (code, stdout, stderr) = exec_git_with_code(
        &normalized,
        &["rev-parse", "--show-toplevel"],
        git_timeout(),
    )
    .await?;
    if code != Some(0) {
        return Err(invalid_input(summarize_git_error(
            &stderr,
            &stdout,
            "Directory is not a Git working tree",
        )));
    }
    let toplevel = stdout.trim().to_owned();
    let canonical_check = canonical.clone();
    let matches_root = tokio::task::spawn_blocking(move || {
        fs::canonicalize(Path::new(&toplevel))
            .map(|resolved| resolved == canonical_check)
            .unwrap_or(false)
    })
    .await
    .map_err(|_| unavailable("Failed to verify Git working tree root"))?;
    if !matches_root {
        return Err(invalid_input(
            "Repository path does not match Git working tree root",
        ));
    }
    Ok((canonical, normalized))
}

pub(crate) async fn run_repo_git(
    repo_root: &Path,
    args: &[&str],
    timeout: Duration,
) -> CoreResult<(bool, String, String)> {
    let (_, normalized) = validate_git_repo_root(repo_root).await?;
    let (code, stdout, stderr) = exec_git_with_code(&normalized, args, timeout).await?;
    Ok((code == Some(0), stdout, stderr))
}

async fn has_head(normalized_root: &Path) -> CoreResult<bool> {
    let (code, _, _) = exec_git_with_code(
        normalized_root,
        &["rev-parse", "--verify", "HEAD"],
        git_timeout(),
    )
    .await?;
    Ok(code == Some(0))
}

async fn path_exists_in_head(normalized_root: &Path, path: &str) -> CoreResult<bool> {
    let spec = format!("HEAD:{path}");
    let (code, _, _) = exec_git_with_code(
        normalized_root,
        &["cat-file", "-e", &spec],
        git_timeout(),
    )
    .await?;
    Ok(code == Some(0))
}

fn validate_contained_relative_paths(
    canonical_root: &Path,
    paths: &[String],
) -> CoreResult<Vec<String>> {
    if paths.is_empty() {
        return Err(invalid_input("At least one file path is required"));
    }
    let mut validated = Vec::with_capacity(paths.len());
    for raw in paths {
        if raw.trim().is_empty() {
            return Err(invalid_input("File path cannot be empty"));
        }
        let segments = path_segments(raw)?;
        let mut cursor = canonical_root.to_path_buf();
        for (idx, seg) in segments.iter().enumerate() {
            cursor.push(seg);
            if idx + 1 < segments.len() {
                match fs::symlink_metadata(&cursor) {
                    Ok(meta) if is_symlink_or_reparse(&meta) => {
                        return Err(invalid_input(
                            "Path traverses a symlink or reparse point inside repository",
                        ));
                    }
                    Ok(_) => {}
                    Err(err) if err.kind() == ErrorKind::NotFound => {}
                    Err(_) => {
                        return Err(invalid_input("Could not inspect path inside repository"));
                    }
                }
            }
        }
        validated.push(segments.join("/"));
    }
    Ok(validated)
}

fn reject_symlinks_recursive(dir: &Path) -> CoreResult<()> {
    let entries =
        fs::read_dir(dir).map_err(|_| invalid_input("Could not read directory for removal"))?;
    for entry in entries {
        let entry = entry.map_err(|_| invalid_input("Could not inspect directory entry"))?;
        let path = entry.path();
        let meta = fs::symlink_metadata(&path)
            .map_err(|_| invalid_input("Could not inspect file metadata"))?;
        if is_symlink_or_reparse(&meta) {
            return Err(invalid_input(
                "Refusing to delete symlink or reparse point inside repository",
            ));
        }
        if meta.is_dir() {
            reject_symlinks_recursive(&path)?;
        }
    }
    Ok(())
}

fn safe_delete_contained_path(canonical_root: &Path, rel_path: &str) -> CoreResult<()> {
    let segments = path_segments(rel_path)?;
    let target = segments
        .iter()
        .fold(canonical_root.to_path_buf(), |acc, part| acc.join(part));
    if !target.starts_with(canonical_root) {
        return Err(invalid_input("Path escapes repository root"));
    }
    let meta = match fs::symlink_metadata(&target) {
        Ok(meta) => meta,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err(invalid_input("Could not inspect target path")),
    };
    if is_symlink_or_reparse(&meta) {
        return Err(invalid_input(
            "Refusing to delete symlink or reparse point inside repository",
        ));
    }
    reject_symlink_or_reparse_ancestors_existing(&target)
        .map_err(|_| invalid_input("Path ancestor is a symlink or reparse point"))?;
    if meta.is_file() {
        fs::remove_file(&target)
            .map_err(|err| conflict(format!("Failed to delete file {rel_path}: {err}")))?;
        Ok(())
    } else if meta.is_dir() {
        reject_symlinks_recursive(&target)?;
        fs::remove_dir_all(&target)
            .map_err(|err| conflict(format!("Failed to delete directory {rel_path}: {err}")))?;
        Ok(())
    } else {
        Err(invalid_input("Unsupported filesystem entry type"))
    }
}

#[derive(Default)]
struct StatusEntry {
    staged: Option<u8>,
    staged_old_path: Option<String>,
    unstaged: Option<u8>,
    unstaged_old_path: Option<String>,
    untracked: bool,
    conflicted: bool,
}

fn parse_porcelain_status_map(bytes: &[u8]) -> HashMap<String, StatusEntry> {
    let mut map: HashMap<String, StatusEntry> = HashMap::new();
    for record in parse_porcelain_v1_z(bytes) {
        let entry = map.entry(record.path.to_owned()).or_default();
        if record.is_untracked() {
            entry.untracked = true;
        } else if record.is_conflicted() {
            entry.conflicted = true;
        } else {
            let [x, y] = record.code;
            if x != b' ' && x != b'?' {
                entry.staged = Some(x);
                if matches!(x, b'R' | b'C') {
                    entry.staged_old_path = record.old_path.map(str::to_owned);
                }
            }
            if y != b' ' && y != b'?' {
                entry.unstaged = Some(y);
                if matches!(y, b'R' | b'C') {
                    entry.unstaged_old_path = record.old_path.map(str::to_owned);
                }
            }
        }
    }
    map
}

pub async fn list_git_branches(repo_root: PathBuf) -> CoreResult<Vec<GitBranchInfo>> {
    let (ok, stdout, stderr) = run_repo_git(
        &repo_root,
        &[
            "for-each-ref",
            "--sort=-committerdate",
            "--format=%(HEAD)%09%(refname:short)",
            "refs/heads",
        ],
        git_timeout(),
    )
    .await?;
    if !ok {
        return Err(conflict(summarize_git_error(
            &stderr,
            &stdout,
            "Failed to list Git branches",
        )));
    }
    let mut branches = Vec::new();
    for line in stdout.lines() {
        if line.is_empty() {
            continue;
        }
        let Some((head, name)) = line.split_once('\t') else {
            continue;
        };
        branches.push(GitBranchInfo {
            name: name.to_owned(),
            is_current: head.trim() == "*",
        });
    }
    Ok(branches)
}

mod history;
mod push;

pub(crate) use history::{
    git_commit_detail, git_commit_diff_file_contents, git_commit_file_diff, list_git_commits,
};

async fn delete_contained_async(
    canonical_root: &Path,
    rel: &str,
    err_msg: &'static str,
) -> CoreResult<()> {
    let root = canonical_root.to_path_buf();
    let rel = rel.to_owned();
    tokio::task::spawn_blocking(move || safe_delete_contained_path(&root, &rel))
        .await
        .map_err(|_| unavailable(err_msg))?
}

async fn git_rm_cached(normalized_root: &Path, path: &str, fallback_err: &str) -> CoreResult<()> {
    let (code, stdout, stderr) = exec_git_with_code(
        normalized_root,
        &["rm", "--cached", "-f", "--ignore-unmatch", "--", path],
        git_timeout(),
    )
    .await?;
    if code != Some(0) {
        return Err(conflict(summarize_git_error(&stderr, &stdout, fallback_err)));
    }
    Ok(())
}

async fn git_checkout_head(
    normalized_root: &Path,
    path: &str,
    fallback_err: &str,
) -> CoreResult<()> {
    let (code, stdout, stderr) = exec_git_with_code(
        normalized_root,
        &["checkout", "HEAD", "--", path],
        git_timeout(),
    )
    .await?;
    if code != Some(0) {
        return Err(conflict(summarize_git_error(&stderr, &stdout, fallback_err)));
    }
    Ok(())
}

async fn discard_unstaged(
    canonical_root: &Path,
    normalized_root: &Path,
    validated: &[String],
    status_map: &HashMap<String, StatusEntry>,
) -> CoreResult<GitActionResult> {
    enum Op<'a> {
        DeleteUntracked(&'a str),
        CheckoutIndex(&'a str),
    }

    let mut ops = Vec::with_capacity(validated.len());
    for path in validated {
        match status_map.get(path) {
            Some(entry) if entry.conflicted => {
                return Err(conflict(format!(
                    "Cannot discard only unstaged changes on conflicted file {path}"
                )));
            }
            Some(entry) if entry.untracked => ops.push(Op::DeleteUntracked(path)),
            Some(entry) if entry.unstaged.is_some() => ops.push(Op::CheckoutIndex(path)),
            _ => {
                return Err(CoreError::rejected(
                    RejectionCode::NotFound,
                    format!("No unstaged changes found for {path}"),
                ));
            }
        }
    }

    for op in ops {
        match op {
            Op::DeleteUntracked(path) => {
                delete_contained_async(canonical_root, path, "Failed to delete untracked path")
                    .await?;
            }
            Op::CheckoutIndex(path) => {
                let (code, stdout, stderr) = exec_git_with_code(
                    normalized_root,
                    &["checkout", "--", path],
                    git_timeout(),
                )
                .await?;
                if code != Some(0) {
                    return Err(conflict(summarize_git_error(
                        &stderr,
                        &stdout,
                        "Failed to discard unstaged file changes",
                    )));
                }
            }
        }
    }

    Ok(GitActionResult {
        push: None,
        ok: true,
        message: format!("Discarded unstaged changes in {} file(s)", validated.len()),
        commit_sha: None,
        branch: None,
    })
}

async fn discard_all(
    canonical_root: &Path,
    normalized_root: &Path,
    validated: &[String],
    status_map: &HashMap<String, StatusEntry>,
) -> CoreResult<GitActionResult> {
    let head_exists = has_head(normalized_root).await?;

    for path in validated {
        match status_map.get(path) {
            Some(entry) if entry.untracked && entry.staged.is_none() && !entry.conflicted => {
                delete_contained_async(canonical_root, path, "Failed to delete untracked path")
                    .await?;
            }
            Some(entry) if entry.untracked && entry.staged.is_some() => {
                delete_contained_async(canonical_root, path, "Failed to delete untracked path")
                    .await?;
                if head_exists && path_exists_in_head(normalized_root, path).await? {
                    git_checkout_head(normalized_root, path, "Failed to restore tracked file")
                        .await?;
                } else {
                    git_rm_cached(normalized_root, path, "Failed to clear index entry").await?;
                }
            }
            Some(entry) if !head_exists || entry.staged == Some(b'A') => {
                git_rm_cached(normalized_root, path, "Failed to unstage new file").await?;
                if !head_exists || !path_exists_in_head(normalized_root, path).await? {
                    delete_contained_async(canonical_root, path, "Failed to delete new file")
                        .await?;
                } else {
                    git_checkout_head(normalized_root, path, "Failed to restore tracked file")
                        .await?;
                }
            }
            Some(entry)
                if (matches!(entry.staged, Some(b'R' | b'C'))
                    || matches!(entry.unstaged, Some(b'R' | b'C')))
                    && (entry.staged_old_path.is_some() || entry.unstaged_old_path.is_some()) =>
            {
                let raw_old = entry
                    .staged_old_path
                    .as_deref()
                    .or(entry.unstaged_old_path.as_deref())
                    .unwrap_or("")
                    .to_owned();
                let root = canonical_root.to_path_buf();
                let validated_old = tokio::task::spawn_blocking(move || {
                    validate_contained_relative_paths(&root, &[raw_old])
                })
                .await
                .map_err(|_| unavailable("Failed to validate renamed source path"))??;
                let old_path = &validated_old[0];
                git_rm_cached(normalized_root, path, "Failed to unstage renamed file").await?;
                git_checkout_head(
                    normalized_root,
                    old_path,
                    "Failed to restore renamed source file",
                )
                .await?;
                if path != old_path {
                    if !path_exists_in_head(normalized_root, path).await? {
                        delete_contained_async(
                            canonical_root,
                            path,
                            "Failed to remove renamed target file",
                        )
                        .await?;
                    } else {
                        git_checkout_head(
                            normalized_root,
                            path,
                            "Failed to restore overwritten target file",
                        )
                        .await?;
                    }
                }
            }
            Some(entry) => {
                if entry.conflicted && !path_exists_in_head(normalized_root, path).await? {
                    git_rm_cached(
                        normalized_root,
                        path,
                        "Failed to clear conflicted index entry",
                    )
                    .await?;
                    delete_contained_async(
                        canonical_root,
                        path,
                        "Failed to delete conflicted new file",
                    )
                    .await?;
                } else {
                    git_checkout_head(
                        normalized_root,
                        path,
                        "Failed to discard tracked file changes",
                    )
                    .await?;
                }
            }
            None => {
                if head_exists {
                    git_checkout_head(normalized_root, path, "Failed to discard file").await?;
                } else {
                    return Err(CoreError::rejected(
                        RejectionCode::NotFound,
                        format!("No changes found for {path}"),
                    ));
                }
            }
        }
    }

    Ok(GitActionResult {
        push: None,
        ok: true,
        message: format!("Discarded all changes in {} file(s)", validated.len()),
        commit_sha: None,
        branch: None,
    })
}

pub async fn run_git_action_with_trust(
    repo_root: PathBuf,
    action: GitAction,
    trusted: bool,
) -> CoreResult<GitActionResult> {
    let (canonical_root, normalized_root) = validate_git_repo_root(&repo_root).await?;
    match action {
        GitAction::PreviewPush => push::run(&normalized_root, None, trusted).await,
        GitAction::Push { target } => push::run(&normalized_root, Some(target), trusted).await,
        GitAction::StageFiles { paths } => {
            let root = canonical_root.clone();
            let validated = tokio::task::spawn_blocking(move || {
                validate_contained_relative_paths(&root, &paths)
            })
            .await
            .map_err(|_| unavailable("Failed to validate paths"))??;
            let mut args: Vec<&str> = Vec::with_capacity(validated.len() + 2);
            args.push("add");
            args.push("--");
            for path in &validated {
                args.push(path.as_str());
            }
            let (code, stdout, stderr) =
                exec_git_for_trust(&normalized_root, &args, git_timeout(), trusted).await?;
            if code != Some(0) {
                return Err(conflict(summarize_git_error(
                    &stderr,
                    &stdout,
                    "Failed to stage files",
                )));
            }
            Ok(GitActionResult {
                push: None,
                ok: true,
                message: format!("Staged {} file(s)", validated.len()),
                commit_sha: None,
                branch: None,
            })
        }
        GitAction::UnstageFiles { paths } => {
            let root = canonical_root.clone();
            let validated = tokio::task::spawn_blocking(move || {
                validate_contained_relative_paths(&root, &paths)
            })
            .await
            .map_err(|_| unavailable("Failed to validate paths"))??;
            let head_exists = has_head(&normalized_root).await?;
            let mut args: Vec<&str> = Vec::with_capacity(validated.len() + 4);
            if head_exists {
                args.extend(["reset", "HEAD", "--"]);
            } else {
                args.extend(["rm", "--cached", "--ignore-unmatch", "--"]);
            }
            for path in &validated {
                args.push(path.as_str());
            }
            let (code, stdout, stderr) =
                exec_git_for_trust(&normalized_root, &args, git_timeout(), trusted).await?;
            if code != Some(0) {
                return Err(conflict(summarize_git_error(
                    &stderr,
                    &stdout,
                    "Failed to unstage files",
                )));
            }
            Ok(GitActionResult {
                push: None,
                ok: true,
                message: format!("Unstaged {} file(s)", validated.len()),
                commit_sha: None,
                branch: None,
            })
        }
        GitAction::StageAll => {
            let (code, stdout, stderr) = exec_git_for_trust(
                &normalized_root,
                &["add", "-A"],
                git_timeout(),
                trusted,
            )
            .await?;
            if code != Some(0) {
                return Err(conflict(summarize_git_error(
                    &stderr,
                    &stdout,
                    "Failed to stage all changes",
                )));
            }
            Ok(GitActionResult {
                push: None,
                ok: true,
                message: "Staged all changes".to_owned(),
                commit_sha: None,
                branch: None,
            })
        }
        GitAction::UnstageAll => {
            let head_exists = has_head(&normalized_root).await?;
            let args: &[&str] = if head_exists {
                &["reset", "HEAD"]
            } else {
                &["rm", "-r", "--cached", "--ignore-unmatch", "--", "."]
            };
            let (code, stdout, stderr) =
                exec_git_for_trust(&normalized_root, args, git_timeout(), trusted).await?;
            if code != Some(0) {
                return Err(conflict(summarize_git_error(
                    &stderr,
                    &stdout,
                    "Failed to unstage all changes",
                )));
            }
            Ok(GitActionResult {
                push: None,
                ok: true,
                message: "Unstaged all changes".to_owned(),
                commit_sha: None,
                branch: None,
            })
        }
        GitAction::DiscardFiles { paths, scope } => {
            let root = canonical_root.clone();
            let validated = tokio::task::spawn_blocking(move || {
                validate_contained_relative_paths(&root, &paths)
            })
            .await
            .map_err(|_| unavailable("Failed to validate paths"))??;
            let (status_code, status_bytes, status_stderr) = exec_git_bytes(
                &normalized_root,
                &[
                    "status",
                    "--porcelain=v1",
                    "-z",
                    "--untracked-files=all",
                    "--ignore-submodules=all",
                ],
                git_timeout(),
                true,
            )
            .await?;
            if status_code != Some(0) {
                let err_text = String::from_utf8_lossy(&status_stderr);
                return Err(conflict(summarize_git_error(
                    &err_text,
                    "",
                    "Failed to inspect repository status",
                )));
            }
            let status_map = parse_porcelain_status_map(&status_bytes);

            match scope {
                GitDiscardScope::Unstaged => {
                    discard_unstaged(&canonical_root, &normalized_root, &validated, &status_map)
                        .await
                }
                GitDiscardScope::All => {
                    discard_all(&canonical_root, &normalized_root, &validated, &status_map).await
                }
            }
        }
        GitAction::Commit { message } => {
            let trimmed = message.trim();
            if trimmed.is_empty() {
                return Err(invalid_input("Commit message cannot be empty"));
            }
            let (diff_code, diff_stdout, diff_stderr) = exec_git_with_code(
                &normalized_root,
                &["diff", "--cached", "--quiet"],
                git_timeout(),
            )
            .await?;
            match diff_code {
                Some(0) => return Err(invalid_input("No staged changes to commit")),
                Some(1) => {}
                _ => {
                    return Err(conflict(summarize_git_error(
                        &diff_stderr,
                        &diff_stdout,
                        "Failed to check staged changes",
                    )));
                }
            }
            let (commit_code, commit_stdout, commit_stderr) = exec_git_for_trust(
                &normalized_root,
                &["commit", "-m", trimmed],
                git_timeout(),
                trusted,
            )
            .await?;
            if commit_code != Some(0) {
                return Err(conflict(summarize_git_error(
                    &commit_stderr,
                    &commit_stdout,
                    "Git commit failed",
                )));
            }
            let (sha_code, sha_stdout, sha_stderr) = exec_git_with_code(
                &normalized_root,
                &["rev-parse", "--short", "HEAD"],
                git_timeout(),
            )
            .await?;
            if sha_code != Some(0) {
                return Err(conflict(summarize_git_error(
                    &sha_stderr,
                    &sha_stdout,
                    "Commit succeeded but reading commit SHA failed",
                )));
            }
            let sha = sha_stdout.trim().to_owned();
            let (branch_code, branch_stdout, _) = exec_git_with_code(
                &normalized_root,
                &["branch", "--show-current"],
                git_timeout(),
            )
            .await?;
            let branch = if branch_code == Some(0) {
                let name = branch_stdout.trim();
                (!name.is_empty()).then(|| name.to_owned())
            } else {
                None
            };
            Ok(GitActionResult {
                push: None,
                ok: true,
                message: format!("Committed {sha}"),
                commit_sha: Some(sha),
                branch,
            })
        }
        GitAction::CheckoutBranch { name, create } => {
            let trimmed = name.trim();
            if trimmed.is_empty()
                || trimmed.starts_with('-')
                || trimmed == "HEAD"
                || trimmed.chars().any(|c| c.is_control() || c.is_whitespace())
            {
                return Err(invalid_input("Invalid branch name"));
            }
            let (check_code, _, _) = exec_git_with_code(
                &normalized_root,
                &["check-ref-format", "--branch", trimmed],
                git_timeout(),
            )
            .await?;
            if check_code != Some(0) {
                return Err(invalid_input(format!("Invalid branch name: {trimmed}")));
            }
            let args: &[&str] = if create {
                &["checkout", "-b", trimmed]
            } else {
                &["checkout", trimmed]
            };
            let (code, stdout, stderr) =
                exec_git_for_trust(&normalized_root, args, git_timeout(), trusted).await?;
            if code != Some(0) {
                return Err(conflict(summarize_git_error(
                    &stderr,
                    &stdout,
                    "Git checkout failed",
                )));
            }
            Ok(GitActionResult {
                push: None,
                ok: true,
                message: if create {
                    format!("Created and switched to branch {trimmed}")
                } else {
                    format!("Switched to branch {trimmed}")
                },
                commit_sha: None,
                branch: Some(trimmed.to_owned()),
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::repository_inspection::{ReviewGit, Scratch};

    async fn run_git_action(repo_root: PathBuf, action: GitAction) -> CoreResult<GitActionResult> {
        run_git_action_with_trust(repo_root, action, true).await
    }

    async fn init_temp_repo() -> (Scratch, PathBuf) {
        let scratch = Scratch::new().unwrap();
        let repo = scratch.path().join("repo");
        fs::create_dir(&repo).unwrap();
        let normalized =
            normalize_windows_verbatim_prefix(&fs::canonicalize(&repo).unwrap()).unwrap();
        let (code, _, stderr) = exec_git_with_code(
            &normalized,
            &["init", "--initial-branch=main"],
            git_timeout(),
        )
        .await
        .unwrap();
        assert_eq!(code, Some(0), "git init failed: {stderr}");
        for args in [
            &["config", "--local", "user.name", "Test User"][..],
            &["config", "--local", "user.email", "test@example.com"][..],
            // Git for Windows may turn this on globally, which would change the bytes tests compare.
            &["config", "--local", "core.autocrlf", "false"][..],
        ] {
            let (code, _, stderr) = exec_git_with_code(&normalized, args, git_timeout())
                .await
                .unwrap();
            assert_eq!(code, Some(0), "git config failed: {stderr}");
        }
        (scratch, repo)
    }

    #[tokio::test]
    async fn push_publishes_only_the_reviewed_tip_and_rechecks_destination() {
        let (scratch, repo) = init_temp_repo().await;
        let remote = scratch.path().join("destination.git");
        let git = async |args: &[&str]| {
            let (status, out, err) = exec_git_with_code(&repo, args, git_timeout())
                .await
                .unwrap();
            assert_eq!(status, Some(0), "{args:?}: {err}");
            out.trim().to_owned()
        };
        git(&["init", "--bare", remote.to_str().unwrap()]).await;
        git(&["remote", "add", "origin", remote.to_str().unwrap()]).await;
        git(&["commit", "--allow-empty", "-m", "first"]).await;
        let preview = async || {
            run_git_action(repo.clone(), GitAction::PreviewPush)
                .await
                .unwrap()
                .push
                .unwrap()
        };
        let initial = preview().await;
        assert!(initial.publish);
        git(&["commit", "--allow-empty", "-m", "second"]).await;
        assert!(
            run_git_action(repo.clone(), GitAction::Push { target: initial })
                .await
                .is_err()
        );
        let next = preview().await;
        assert_eq!(next.destination, "main");
        run_git_action(
            repo.clone(),
            GitAction::Push {
                target: next.clone(),
            },
        )
        .await
        .unwrap();
        assert_eq!(git(&["rev-parse", "@{upstream}"]).await, next.commit);
        git(&["branch", "-m", "renamed"]).await;
        let renamed = preview().await;
        assert_eq!(renamed.destination, "main");
        assert!(!renamed.publish);
        git(&[
            "remote",
            "set-url",
            "--push",
            "origin",
            "https://user:secret@example.invalid/path?token=secret",
        ])
        .await;
        assert_eq!(preview().await.repository, "example.invalid/path");
        assert!(
            run_git_action(repo.clone(), GitAction::Push { target: renamed })
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn stage_unstage_stage_all_unstage_all_and_commit() {
        let (_scratch, repo) = init_temp_repo().await;
        fs::write(repo.join("a.txt"), "alpha\n").unwrap();
        fs::write(repo.join("b.txt"), "beta\n").unwrap();

        // Unborn repo: stage single file
        let res = run_git_action(
            repo.clone(),
            GitAction::StageFiles {
                paths: vec!["a.txt".into()],
            },
        )
        .await
        .unwrap();
        assert!(res.ok);

        let changes = ReviewGit::open(repo.clone())
            .await
            .unwrap()
            .unwrap()
            .changes()
            .await
            .unwrap();
        let a = changes.files.iter().find(|f| f.path == "a.txt").unwrap();
        let b = changes.files.iter().find(|f| f.path == "b.txt").unwrap();
        assert!(a.staged);
        assert!(!a.unstaged);
        assert!(!b.staged);
        assert!(b.unstaged);

        // Unstage in unborn repo
        let res = run_git_action(
            repo.clone(),
            GitAction::UnstageFiles {
                paths: vec!["a.txt".into()],
            },
        )
        .await
        .unwrap();
        assert!(res.ok);
        let changes = ReviewGit::open(repo.clone())
            .await
            .unwrap()
            .unwrap()
            .changes()
            .await
            .unwrap();
        let a = changes.files.iter().find(|f| f.path == "a.txt").unwrap();
        assert!(!a.staged);
        assert!(a.unstaged);

        // Stage all
        run_git_action(repo.clone(), GitAction::StageAll)
            .await
            .unwrap();
        let changes = ReviewGit::open(repo.clone())
            .await
            .unwrap()
            .unwrap()
            .changes()
            .await
            .unwrap();
        assert_eq!(changes.files.len(), 2);
        assert!(changes.files.iter().all(|f| f.staged && !f.unstaged));

        // Unstage all in unborn repo
        run_git_action(repo.clone(), GitAction::UnstageAll)
            .await
            .unwrap();
        let changes = ReviewGit::open(repo.clone())
            .await
            .unwrap()
            .unwrap()
            .changes()
            .await
            .unwrap();
        assert!(changes.files.iter().all(|f| !f.staged && f.unstaged));

        // Stage all and commit initial commit
        run_git_action(repo.clone(), GitAction::StageAll)
            .await
            .unwrap();
        let commit_res = run_git_action(
            repo.clone(),
            GitAction::Commit {
                message: "  initial commit  ".into(),
            },
        )
        .await
        .unwrap();
        assert!(commit_res.ok);
        assert!(commit_res
            .commit_sha
            .as_deref()
            .is_some_and(|s| !s.is_empty()));
        assert_eq!(commit_res.branch.as_deref(), Some("main"));

        // Modify both, stage one, unstage with HEAD present, stage again, commit
        fs::write(repo.join("a.txt"), "alpha2\n").unwrap();
        fs::write(repo.join("b.txt"), "beta2\n").unwrap();
        run_git_action(
            repo.clone(),
            GitAction::StageFiles {
                paths: vec!["a.txt".into()],
            },
        )
        .await
        .unwrap();
        let changes = ReviewGit::open(repo.clone())
            .await
            .unwrap()
            .unwrap()
            .changes()
            .await
            .unwrap();
        let a = changes.files.iter().find(|f| f.path == "a.txt").unwrap();
        let b = changes.files.iter().find(|f| f.path == "b.txt").unwrap();
        assert!(a.staged);
        assert!(!a.unstaged);
        assert!(!b.staged);
        assert!(b.unstaged);

        run_git_action(
            repo.clone(),
            GitAction::UnstageFiles {
                paths: vec!["a.txt".into()],
            },
        )
        .await
        .unwrap();
        let changes = ReviewGit::open(repo.clone())
            .await
            .unwrap()
            .unwrap()
            .changes()
            .await
            .unwrap();
        assert!(changes.files.iter().all(|f| !f.staged && f.unstaged));

        run_git_action(repo.clone(), GitAction::StageAll)
            .await
            .unwrap();
        run_git_action(repo.clone(), GitAction::UnstageAll)
            .await
            .unwrap();
        let changes = ReviewGit::open(repo.clone())
            .await
            .unwrap()
            .unwrap()
            .changes()
            .await
            .unwrap();
        assert!(changes.files.iter().all(|f| !f.staged && f.unstaged));

        run_git_action(
            repo.clone(),
            GitAction::StageFiles {
                paths: vec!["a.txt".into()],
            },
        )
        .await
        .unwrap();
        let second = run_git_action(
            repo.clone(),
            GitAction::Commit {
                message: "second commit".into(),
            },
        )
        .await
        .unwrap();
        assert!(second.commit_sha.is_some());
        assert_ne!(second.commit_sha, commit_res.commit_sha);
    }

    #[tokio::test]
    async fn discard_tracked_and_untracked_and_reject_traversal() {
        let (_scratch, repo) = init_temp_repo().await;
        fs::write(repo.join("tracked.txt"), "original\n").unwrap();
        run_git_action(repo.clone(), GitAction::StageAll)
            .await
            .unwrap();
        run_git_action(
            repo.clone(),
            GitAction::Commit {
                message: "init".into(),
            },
        )
        .await
        .unwrap();

        fs::write(repo.join("tracked.txt"), "modified\n").unwrap();
        fs::write(repo.join("untracked.txt"), "temp\n").unwrap();
        fs::write(repo.join("staged_new.txt"), "new\n").unwrap();
        run_git_action(
            repo.clone(),
            GitAction::StageFiles {
                paths: vec!["staged_new.txt".into()],
            },
        )
        .await
        .unwrap();

        let err = run_git_action(
            repo.clone(),
            GitAction::DiscardFiles {
                paths: vec!["../outside".into()],
                scope: GitDiscardScope::Unstaged,
            },
        )
        .await
        .unwrap_err();
        assert_eq!(err.to_wire_rejection().code, RejectionCode::InvalidInput);

        let err_empty = run_git_action(
            repo.clone(),
            GitAction::DiscardFiles {
                paths: vec![],
                scope: GitDiscardScope::Unstaged,
            },
        )
        .await
        .unwrap_err();
        assert_eq!(
            err_empty.to_wire_rejection().code,
            RejectionCode::InvalidInput
        );

        let res = run_git_action(
            repo.clone(),
            GitAction::DiscardFiles {
                paths: vec![
                    "tracked.txt".into(),
                    "untracked.txt".into(),
                    "staged_new.txt".into(),
                ],
                scope: GitDiscardScope::All,
            },
        )
        .await
        .unwrap();
        assert!(res.ok);
        assert_eq!(
            fs::read_to_string(repo.join("tracked.txt")).unwrap(),
            "original\n"
        );
        assert!(!repo.join("untracked.txt").exists());
        assert!(!repo.join("staged_new.txt").exists());

        let changes = ReviewGit::open(repo.clone())
            .await
            .unwrap()
            .unwrap()
            .changes()
            .await
            .unwrap();
        assert!(changes.files.is_empty());
    }

    #[tokio::test]
    async fn discard_unstaged_preserves_staged_index_for_dual_modified_added_and_deleted_files() {
        let (_scratch, repo) = init_temp_repo().await;
        fs::write(repo.join("dual.txt"), "base\n").unwrap();
        fs::write(repo.join("recreated.txt"), "base\n").unwrap();
        run_git_action(repo.clone(), GitAction::StageAll)
            .await
            .unwrap();
        run_git_action(
            repo.clone(),
            GitAction::Commit {
                message: "init".into(),
            },
        )
        .await
        .unwrap();

        fs::write(repo.join("dual.txt"), "staged\n").unwrap();
        run_git_action(
            repo.clone(),
            GitAction::StageFiles {
                paths: vec!["dual.txt".into()],
            },
        )
        .await
        .unwrap();
        fs::write(repo.join("dual.txt"), "staged\nunstaged\n").unwrap();

        fs::write(repo.join("added.txt"), "staged-new\n").unwrap();
        run_git_action(
            repo.clone(),
            GitAction::StageFiles {
                paths: vec!["added.txt".into()],
            },
        )
        .await
        .unwrap();
        fs::write(repo.join("added.txt"), "staged-new\nunstaged-extra\n").unwrap();

        fs::remove_file(repo.join("recreated.txt")).unwrap();
        run_git_action(
            repo.clone(),
            GitAction::StageFiles {
                paths: vec!["recreated.txt".into()],
            },
        )
        .await
        .unwrap();
        fs::write(repo.join("recreated.txt"), "untracked-replacement\n").unwrap();

        run_git_action(
            repo.clone(),
            GitAction::DiscardFiles {
                paths: vec![
                    "dual.txt".into(),
                    "added.txt".into(),
                    "recreated.txt".into(),
                ],
                scope: GitDiscardScope::Unstaged,
            },
        )
        .await
        .unwrap();

        assert_eq!(
            fs::read_to_string(repo.join("dual.txt")).unwrap(),
            "staged\n"
        );
        assert_eq!(
            fs::read_to_string(repo.join("added.txt")).unwrap(),
            "staged-new\n"
        );
        assert!(!repo.join("recreated.txt").exists());

        let changes = ReviewGit::open(repo.clone())
            .await
            .unwrap()
            .unwrap()
            .changes()
            .await
            .unwrap();
        assert_eq!(changes.files.len(), 3);
        for file in &changes.files {
            assert!(file.staged, "expected {} to remain staged", file.path);
            assert!(
                !file.unstaged,
                "expected {} to have no unstaged changes",
                file.path
            );
        }

        let err = run_git_action(
            repo.clone(),
            GitAction::DiscardFiles {
                paths: vec!["dual.txt".into()],
                scope: GitDiscardScope::Unstaged,
            },
        )
        .await
        .unwrap_err();
        assert_eq!(err.to_wire_rejection().code, RejectionCode::NotFound);
        assert_eq!(
            fs::read_to_string(repo.join("dual.txt")).unwrap(),
            "staged\n"
        );

        run_git_action(
            repo.clone(),
            GitAction::DiscardFiles {
                paths: vec![
                    "dual.txt".into(),
                    "added.txt".into(),
                    "recreated.txt".into(),
                ],
                scope: GitDiscardScope::All,
            },
        )
        .await
        .unwrap();
        assert_eq!(fs::read_to_string(repo.join("dual.txt")).unwrap(), "base\n");
        assert!(!repo.join("added.txt").exists());
        assert_eq!(
            fs::read_to_string(repo.join("recreated.txt")).unwrap(),
            "base\n"
        );
        let after_all = ReviewGit::open(repo.clone())
            .await
            .unwrap()
            .unwrap()
            .changes()
            .await
            .unwrap();
        assert!(after_all.files.is_empty());
    }

    #[tokio::test]
    async fn list_and_checkout_branches_and_reject_invalid_names() {
        let (_scratch, repo) = init_temp_repo().await;
        fs::write(repo.join("file.txt"), "v1\n").unwrap();
        run_git_action(repo.clone(), GitAction::StageAll)
            .await
            .unwrap();
        run_git_action(
            repo.clone(),
            GitAction::Commit {
                message: "init".into(),
            },
        )
        .await
        .unwrap();

        let branches = list_git_branches(repo.clone()).await.unwrap();
        assert_eq!(
            branches,
            vec![GitBranchInfo {
                name: "main".into(),
                is_current: true,
            }]
        );

        let created = run_git_action(
            repo.clone(),
            GitAction::CheckoutBranch {
                name: "feature/test".into(),
                create: true,
            },
        )
        .await
        .unwrap();
        assert!(created.ok);
        assert_eq!(created.branch.as_deref(), Some("feature/test"));

        let branches = list_git_branches(repo.clone()).await.unwrap();
        assert_eq!(branches.len(), 2);
        assert!(branches
            .iter()
            .any(|b| b.name == "feature/test" && b.is_current));
        assert!(branches.iter().any(|b| b.name == "main" && !b.is_current));

        let switched = run_git_action(
            repo.clone(),
            GitAction::CheckoutBranch {
                name: "main".into(),
                create: false,
            },
        )
        .await
        .unwrap();
        assert_eq!(switched.branch.as_deref(), Some("main"));

        for bad in ["--evil", "bad..name", "   ", "with space"] {
            let err = run_git_action(
                repo.clone(),
                GitAction::CheckoutBranch {
                    name: bad.into(),
                    create: true,
                },
            )
            .await
            .unwrap_err();
            assert_eq!(
                err.to_wire_rejection().code,
                RejectionCode::InvalidInput,
                "expected InvalidInput for {bad:?}"
            );
        }
    }

    #[tokio::test]
    async fn commit_rejected_when_empty_message_or_nothing_staged() {
        let (_scratch, repo) = init_temp_repo().await;
        fs::write(repo.join("file.txt"), "v1\n").unwrap();

        let empty_msg = run_git_action(
            repo.clone(),
            GitAction::Commit {
                message: "   \n ".into(),
            },
        )
        .await
        .unwrap_err();
        assert_eq!(
            empty_msg.to_wire_rejection().code,
            RejectionCode::InvalidInput
        );

        let nothing_staged = run_git_action(
            repo.clone(),
            GitAction::Commit {
                message: "valid message".into(),
            },
        )
        .await
        .unwrap_err();
        assert_eq!(
            nothing_staged.to_wire_rejection().code,
            RejectionCode::InvalidInput
        );

        let non_git = Scratch::new().unwrap();
        let err = run_repo_git(non_git.path(), &["status"], git_timeout())
            .await
            .unwrap_err();
        assert_eq!(err.to_wire_rejection().code, RejectionCode::InvalidInput);
    }

    #[tokio::test]
    async fn literal_pathspecs_prevent_wildcard_glob_matching_other_files() {
        let (_scratch, repo) = init_temp_repo().await;
        fs::write(repo.join("a.txt"), "orig-a\n").unwrap();
        fs::write(repo.join("[ab].txt"), "orig-glob\n").unwrap();
        run_git_action(repo.clone(), GitAction::StageAll)
            .await
            .unwrap();
        run_git_action(
            repo.clone(),
            GitAction::Commit {
                message: "add literal files".into(),
            },
        )
        .await
        .unwrap();

        fs::write(repo.join("a.txt"), "edited-a\n").unwrap();
        fs::write(repo.join("[ab].txt"), "edited-glob\n").unwrap();

        run_git_action(
            repo.clone(),
            GitAction::DiscardFiles {
                paths: vec!["[ab].txt".into()],
                scope: GitDiscardScope::Unstaged,
            },
        )
        .await
        .unwrap();

        assert_eq!(
            fs::read_to_string(repo.join("[ab].txt")).unwrap(),
            "orig-glob\n"
        );
        assert_eq!(
            fs::read_to_string(repo.join("a.txt")).unwrap(),
            "edited-a\n",
            "discarding [ab].txt must not glob-match and revert a.txt"
        );
    }

    #[tokio::test]
    async fn discard_unstaged_validates_entire_batch_before_mutating() {
        let (_scratch, repo) = init_temp_repo().await;
        fs::write(repo.join("dirty.txt"), "base\n").unwrap();
        fs::write(repo.join("staged_only.txt"), "base\n").unwrap();
        run_git_action(repo.clone(), GitAction::StageAll)
            .await
            .unwrap();
        run_git_action(
            repo.clone(),
            GitAction::Commit {
                message: "init".into(),
            },
        )
        .await
        .unwrap();

        fs::write(repo.join("dirty.txt"), "modified\n").unwrap();
        fs::write(repo.join("staged_only.txt"), "staged\n").unwrap();
        run_git_action(
            repo.clone(),
            GitAction::StageFiles {
                paths: vec!["staged_only.txt".into()],
            },
        )
        .await
        .unwrap();

        let err = run_git_action(
            repo.clone(),
            GitAction::DiscardFiles {
                paths: vec!["dirty.txt".into(), "staged_only.txt".into()],
                scope: GitDiscardScope::Unstaged,
            },
        )
        .await
        .unwrap_err();
        assert_eq!(err.to_wire_rejection().code, RejectionCode::NotFound);
        assert_eq!(
            fs::read_to_string(repo.join("dirty.txt")).unwrap(),
            "modified\n",
            "earlier valid files must remain untouched when a later path fails validation"
        );
    }

    #[tokio::test]
    async fn untrusted_repos_allow_mutations_without_hooks_while_trusted_repos_run_hooks() {
        let (scratch, repo) = init_temp_repo().await;
        let remote = scratch.path().join("remote.git");
        for args in [
            vec!["init", "--bare", remote.to_str().unwrap()],
            vec!["remote", "add", "origin", remote.to_str().unwrap()],
        ] {
            let (code, _, stderr) = exec_git_with_code(&repo, &args, git_timeout())
                .await
                .unwrap();
            assert_eq!(code, Some(0), "{args:?}: {stderr}");
        }

        fs::write(repo.join("a.txt"), "v1\n").unwrap();
        run_git_action_with_trust(repo.clone(), GitAction::StageAll, true)
            .await
            .unwrap();
        run_git_action_with_trust(
            repo.clone(),
            GitAction::Commit {
                message: "initial".into(),
            },
            true,
        )
        .await
        .unwrap();

        let hooks_dir = repo.join(".git").join("hooks");
        fs::create_dir_all(&hooks_dir).unwrap();
        let install_failing_hook = |name: &str| {
            let path = hooks_dir.join(name);
            fs::write(&path, "#!/bin/sh\necho blocked-by-hook >&2\nexit 1\n").unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
            }
        };
        install_failing_hook("pre-commit");
        install_failing_hook("pre-push");

        let post_commit_marker = scratch.path().join("post-commit-ran");
        let post_commit_hook = hooks_dir.join("post-commit");
        fs::write(
            &post_commit_hook,
            format!(
                "#!/bin/sh\necho ran > \"{}\"\n",
                post_commit_marker.to_string_lossy().replace('\\', "/")
            ),
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&post_commit_hook, fs::Permissions::from_mode(0o755)).unwrap();
        }

        // Untrusted repos still allow mutations, with repo hooks disabled.
        fs::write(repo.join("a.txt"), "v2\n").unwrap();
        run_git_action_with_trust(repo.clone(), GitAction::StageAll, false)
            .await
            .unwrap();
        run_git_action_with_trust(
            repo.clone(),
            GitAction::Commit {
                message: "untrusted commit".into(),
            },
            false,
        )
        .await
        .unwrap();
        assert!(!post_commit_marker.exists());

        let preview = run_git_action_with_trust(repo.clone(), GitAction::PreviewPush, false)
            .await
            .unwrap()
            .push
            .unwrap();
        run_git_action_with_trust(
            repo.clone(),
            GitAction::Push {
                target: preview.clone(),
            },
            false,
        )
        .await
        .unwrap();

        // Trusted repos run normal Git including repo hooks.
        fs::write(repo.join("a.txt"), "v3\n").unwrap();
        run_git_action_with_trust(repo.clone(), GitAction::StageAll, true)
            .await
            .unwrap();
        let commit_err = run_git_action_with_trust(
            repo.clone(),
            GitAction::Commit {
                message: "trusted commit".into(),
            },
            true,
        )
        .await
        .unwrap_err();
        assert_eq!(commit_err.to_wire_rejection().code, RejectionCode::Conflict);
        assert!(commit_err.to_string().contains("blocked-by-hook"));

        let trusted_preview = run_git_action_with_trust(repo.clone(), GitAction::PreviewPush, true)
            .await
            .unwrap()
            .push
            .unwrap();
        let push_err = run_git_action_with_trust(
            repo.clone(),
            GitAction::Push {
                target: trusted_preview,
            },
            true,
        )
        .await
        .unwrap_err();
        assert_eq!(push_err.to_wire_rejection().code, RejectionCode::Conflict);
        assert!(
            push_err.to_string().contains("Push failed"),
            "unexpected push error: {push_err}"
        );
    }
}
