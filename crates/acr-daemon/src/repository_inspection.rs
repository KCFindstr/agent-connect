use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use acr_core::artifact_fs::PinnedContainmentRoot;
use acr_core::error::{CoreError, CoreResult, RejectionCode};
use serde::Serialize;
use sha2::{Digest, Sha256};
use tokio::io::AsyncReadExt;

const MAX_METADATA: u64 = 16 * 1024 * 1024;
const STATUS_OUTPUT: u64 = 1024 * 1024;
const STATUS_PATH_LIMIT: usize = 5000;
const DEFAULT_MAX_CHANGED_FILES: usize = 500;
static MAX_CHANGED_FILES: AtomicUsize = AtomicUsize::new(DEFAULT_MAX_CHANGED_FILES);

/// Updates the maximum number of changed files returned per working-tree listing
/// (`git.maxChangedFiles`, 100..=5000).
pub fn set_max_changed_files(limit: usize) {
    MAX_CHANGED_FILES.store(limit.clamp(100, 5000), Ordering::Relaxed);
}

/// Returns the active working-tree changed-file listing cap.
pub fn max_changed_files() -> usize {
    MAX_CHANGED_FILES.load(Ordering::Relaxed)
}
/// Inside the 6 second limit of the whole inspection, so a slow status still leaves the rest.
const STATUS_TIMEOUT: Duration = Duration::from_secs(4);
/// Worktree cleanup/status verification runs explicitly on demand and may scan larger Windows repos.
const WORKTREE_STATUS_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepositoryInspection {
    pub is_git: bool,
    pub branch: Option<String>,
    /// `None` when the status could not be read within the limits.
    pub dirty: Option<bool>,
    pub remote_host: Option<String>,
    pub display_name: String,
    #[serde(skip)]
    contents_token: Option<String>,
}

fn invalid() -> CoreError {
    CoreError::rejected(
        RejectionCode::InvalidInput,
        "repository path or Git metadata could not be inspected safely",
    )
}

fn unavailable() -> CoreError {
    CoreError::rejected(
        RejectionCode::ServiceUnavailable,
        "bounded local Git inspection failed",
    )
}

fn local_path(input: &Path) -> CoreResult<PathBuf> {
    let text = input.to_string_lossy();
    if !input.is_absolute() || text.starts_with(r"\\") && !text.starts_with(r"\\?\") {
        return Err(invalid());
    }
    #[cfg(windows)]
    if !matches!(input.components().next(), Some(std::path::Component::Prefix(prefix))
        if matches!(prefix.kind(), std::path::Prefix::Disk(_) | std::path::Prefix::VerbatimDisk(_)))
    {
        return Err(invalid());
    }
    let canonical = fs::canonicalize(input).map_err(|_| invalid())?;
    #[cfg(windows)]
    if !matches!(canonical.components().next(), Some(std::path::Component::Prefix(prefix))
        if matches!(prefix.kind(), std::path::Prefix::Disk(_) | std::path::Prefix::VerbatimDisk(_)))
    {
        return Err(invalid());
    }
    Ok(canonical)
}

/// Git adds forward slashes to the paths it is given, which the verbatim prefix does not allow.
fn for_git(path: &Path) -> CoreResult<PathBuf> {
    acr_core::artifact_fs::normalize_windows_verbatim_prefix(path).map_err(|_| invalid())
}

/// Joins a path Git wrote. Windows does not resolve `..` behind its verbatim prefix.
pub(crate) fn resolve(base: &Path, target: &str) -> PathBuf {
    let target = Path::new(target);
    if target.is_absolute() {
        return target.to_path_buf();
    }
    let mut path = base.to_path_buf();
    for part in target.components() {
        match part {
            std::path::Component::ParentDir => {
                path.pop();
            }
            std::path::Component::CurDir => {}
            other => path.push(other),
        }
    }
    path
}

fn read(root: &Path, relative: &str) -> CoreResult<Option<Vec<u8>>> {
    match fs::symlink_metadata(root.join(relative)) {
        Ok(_) => {}
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(invalid()),
    }
    let root = PinnedContainmentRoot::open(root).map_err(|_| invalid())?;
    let parts: Vec<_> = relative.split('/').map(str::to_owned).collect();
    let (file, _) = root
        .open_contained_regular_file(&parts)
        .map_err(|_| invalid())?;
    let mut bytes = Vec::new();
    file.take(MAX_METADATA + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| invalid())?;
    if bytes.len() as u64 > MAX_METADATA {
        return Err(invalid());
    }
    Ok(Some(bytes))
}

fn text(bytes: &[u8]) -> CoreResult<&str> {
    std::str::from_utf8(bytes)
        .map(str::trim)
        .map_err(|_| invalid())
}

fn clean_ref(reference: &str) -> bool {
    reference.starts_with("refs/")
        && reference.len() <= 512
        && !reference.contains("..")
        && !reference
            .chars()
            .any(|ch| ch.is_control() || ch.is_whitespace() || "~^:?*[\\@".contains(ch))
        && reference
            .split('/')
            .all(|part| !part.is_empty() && !part.starts_with('.') && !part.ends_with(".lock"))
}

fn valid_oid(oid: &str) -> bool {
    matches!(oid.len(), 40 | 64) && oid.bytes().all(|b| b.is_ascii_hexdigit())
}

fn head_oid(git_dir: &Path, common_dir: &Path, head: &str) -> CoreResult<Option<String>> {
    let Some(reference) = head.strip_prefix("ref: ") else {
        return valid_oid(head)
            .then(|| Some(head.to_owned()))
            .ok_or_else(invalid);
    };
    if !clean_ref(reference) {
        return Err(invalid());
    }
    let loose = read(common_dir, reference)?.or(read(git_dir, reference)?);
    if let Some(loose) = loose {
        let oid = text(&loose)?;
        return valid_oid(oid)
            .then(|| Some(oid.to_owned()))
            .ok_or_else(invalid);
    }
    let packed = read(common_dir, "packed-refs")?.unwrap_or_default();
    Ok(text(&packed)?
        .lines()
        .filter_map(|line| line.split_once(' '))
        .find(|(oid, name)| *name == reference && valid_oid(oid))
        .map(|(oid, _)| oid.to_owned()))
}

pub(crate) struct Scratch(PathBuf);

impl Scratch {
    pub(crate) fn path(&self) -> &Path {
        &self.0
    }

    pub(crate) fn new() -> CoreResult<Self> {
        let dir = std::env::temp_dir().join(format!("acr-repo-inspect-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).map_err(|_| unavailable())?;
        Ok(Self(dir))
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

pub(crate) fn git_binary() -> CoreResult<PathBuf> {
    let candidate = acr_drivers::discovery::search_path("git").ok_or_else(unavailable)?;
    acr_drivers::discovery::validate_executable(&candidate)
        .map(|exe| exe.canonical_path)
        .map_err(|_| unavailable())
}

fn git_command(exe: &Path, scratch: &Path) -> tokio::process::Command {
    let mut command = tokio::process::Command::new(exe);
    command
        .current_dir(scratch)
        .env_clear()
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", scratch.join("no-global-config"))
        .env("GIT_ALLOW_PROTOCOL", "")
        .env("GIT_NO_LAZY_FETCH", "1")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_ATTR_NOSYSTEM", "1")
        .args([
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.untrackedCache=false",
            "-c",
            "safe.directory=*",
            #[cfg(windows)]
            "-c",
            #[cfg(windows)]
            "core.longpaths=true",
        ])
        .arg("-c")
        .arg(format!(
            "core.hooksPath={}",
            scratch.join("disabled-hooks").display()
        ))
        .kill_on_drop(true)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null());
    #[cfg(windows)]
    {
        for key in ["SystemRoot", "SystemDrive", "ProgramData"] {
            if let Some(val) = std::env::var_os(key) {
                command.env(key, val);
            }
        }
        command.creation_flags(0x08000000);
    }
    command
}

enum GitOutput {
    Finished(bool, Vec<u8>),
    TooLong(Vec<u8>),
}

pub(crate) async fn run_git(
    command: tokio::process::Command,
    limit: u64,
) -> CoreResult<(bool, Vec<u8>)> {
    match run_git_bounded(command, limit).await? {
        GitOutput::Finished(ok, bytes) => Ok((ok, bytes)),
        GitOutput::TooLong(_) => Err(unavailable()),
    }
}

async fn run_git_bounded(
    mut command: tokio::process::Command,
    limit: u64,
) -> CoreResult<GitOutput> {
    let mut child = command.spawn().map_err(|_| unavailable())?;
    let mut stdout = child.stdout.take().ok_or_else(unavailable)?.take(limit + 1);
    let mut bytes = Vec::new();
    stdout
        .read_to_end(&mut bytes)
        .await
        .map_err(|_| unavailable())?;
    if bytes.len() as u64 > limit {
        bytes.truncate(bytes.len().min(8 * 1024));
        let _ = child.start_kill();
        let _ = child.wait().await;
        return Ok(GitOutput::TooLong(bytes));
    }
    let status = child.wait().await.map_err(|_| unavailable())?;
    Ok(GitOutput::Finished(status.success(), bytes))
}

fn remote_host(url: &str) -> Option<String> {
    let host = if let Some((scheme, location)) = url.split_once("://") {
        if !matches!(scheme, "https" | "http" | "ssh" | "git") {
            return None;
        }
        let authority = location.split(['/', '?', '#']).next()?;
        let host_port = authority.rsplit('@').next()?;
        if host_port.starts_with('[') {
            let (host, port) = host_port.split_once(']')?;
            if !port.is_empty()
                && !port
                    .strip_prefix(':')
                    .is_some_and(|p| p.parse::<u16>().is_ok())
            {
                return None;
            }
            return host
                .strip_prefix('[')?
                .parse::<std::net::Ipv6Addr>()
                .ok()
                .map(|host| host.to_string());
        }
        host_port.split(':').next()?
    } else {
        let (host, location) = url.split_once(':')?;
        if host.len() <= 1 || location.contains('\\') {
            return None;
        }
        host.rsplit('@').next()?
    };
    (!host.is_empty()
        && host.len() <= 253
        && host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b".-".contains(&b)))
    .then(|| host.to_ascii_lowercase())
}

pub(crate) async fn list_project_files(root: &Path) -> CoreResult<Option<(Vec<u8>, bool)>> {
    let root = root.to_string_lossy().into_owned();
    let prepared = tokio::task::spawn_blocking(move || prepare(&root))
        .await
        .map_err(|_| unavailable())??;
    let Some(PreparedGit {
        scratch,
        workspace,
        objects,
        exe,
        ..
    }) = prepared.git
    else {
        return Ok(None);
    };
    let Some(objects) = objects else {
        return Err(unavailable());
    };
    let mut command = git_command(&exe, scratch.path());
    command
        .arg("--no-pager")
        .arg("--git-dir")
        .arg(scratch.path())
        .arg("--work-tree")
        .arg(for_git(&workspace)?)
        .env("GIT_OBJECT_DIRECTORY", for_git(&objects)?)
        .args(["ls-files", "-co", "--exclude-standard", "-z"]);
    file_catalog_output(run_git_bounded(command, 32 * 1024 * 1024).await?)
}

fn file_catalog_output(output: GitOutput) -> CoreResult<Option<(Vec<u8>, bool)>> {
    match output {
        GitOutput::Finished(true, bytes) => Ok(Some((bytes, false))),
        GitOutput::TooLong(_) => Ok(None),
        GitOutput::Finished(false, _) => Err(unavailable()),
    }
}

#[cfg(test)]
#[test]
fn oversized_git_file_list_selects_folder_walk() {
    assert!(file_catalog_output(GitOutput::TooLong(Vec::new()))
        .unwrap()
        .is_none());
}

pub async fn inspect_repository(input: &str) -> CoreResult<RepositoryInspection> {
    inspect_bounded(input, STATUS_TIMEOUT, false).await
}

pub(crate) async fn inspect_worktree_status(input: &str) -> (Option<bool>, Option<String>) {
    match inspect_bounded(input, WORKTREE_STATUS_TIMEOUT, true).await {
        Ok(status) if status.is_git => {
            if status.dirty.is_none() {
                tracing::warn!(
                    path = %input,
                    "git worktree status inspection returned unknown dirty state"
                );
            }
            (status.dirty, status.contents_token)
        }
        Ok(_) => {
            tracing::warn!(
                path = %input,
                "git worktree status inspection did not recognize directory as a Git worktree"
            );
            (None, None)
        }
        Err(err) => {
            tracing::warn!(
                path = %input,
                error = %err,
                "git worktree status inspection failed"
            );
            (None, None)
        }
    }
}

/// Bounded fingerprint of a Git workspace combining HEAD OID and working-tree status/mtime token.
/// Returns `None` for non-Git folders or if bounded inspection cannot complete.
pub(crate) async fn workspace_tree_fingerprint(input: &str) -> Option<String> {
    let status = inspect_bounded(input, WORKTREE_STATUS_TIMEOUT, true)
        .await
        .ok()?;
    if !status.is_git {
        return None;
    }
    status.contents_token
}

async fn inspect_bounded(
    input: &str,
    status_timeout: Duration,
    include_token: bool,
) -> CoreResult<RepositoryInspection> {
    if input.len() > 4096 || input.chars().any(char::is_control) {
        return Err(invalid());
    }
    let input = input.to_owned();
    let total_timeout = status_timeout.saturating_add(Duration::from_secs(5));
    tokio::time::timeout(total_timeout, async move {
        let prepared = tokio::task::spawn_blocking(move || prepare(&input))
            .await
            .map_err(|_| unavailable())??;
        let Some(PreparedGit {
            scratch,
            workspace,
            objects,
            exe,
            config,
            ..
        }) = prepared.git
        else {
            return Ok(prepared.result);
        };
        let mut result = prepared.result;
        let mut command = git_command(&exe, &scratch.0);
        for entry in user_line_ending_config(&exe, &scratch.0).await {
            command.arg("-c").arg(entry);
        }
        if config {
            let mut config_command = git_command(&exe, &scratch.0);
            config_command.args([
                "config",
                "--file",
                "source-config",
                "--no-includes",
                "-z",
                "--get-regexp",
                r"^(remote\.origin\.url|core\.(autocrlf|eol|filemode|ignorecase|symlinks))$",
            ]);
            if let Ok((true, output)) = run_git(config_command, 16 * 1024).await {
                for entry in output.split(|&byte| byte == 0) {
                    let Ok(entry) = std::str::from_utf8(entry) else {
                        continue;
                    };
                    let Some((key, value)) = entry.split_once('\n') else {
                        continue;
                    };
                    match key {
                        "remote.origin.url" => result.remote_host = remote_host(value),
                        "core.autocrlf" if matches!(value, "true" | "false" | "input") => {
                            command.arg("-c").arg(format!("{key}={value}"));
                        }
                        "core.eol" if matches!(value, "lf" | "crlf" | "native") => {
                            command.arg("-c").arg(format!("{key}={value}"));
                        }
                        "core.filemode" | "core.ignorecase" | "core.symlinks"
                            if matches!(value, "true" | "false") =>
                        {
                            command.arg("-c").arg(format!("{key}={value}"));
                        }
                        _ => {}
                    }
                }
            }
        }
        let Some(objects) = objects else {
            return Ok(result);
        };
        command
            .arg("--git-dir")
            .arg(&scratch.0)
            .arg("--work-tree")
            .arg(for_git(&workspace)?)
            .env("GIT_OBJECT_DIRECTORY", for_git(&objects)?)
            .args(["status", "--porcelain=v1", "--ignore-submodules=all"]);
        if include_token {
            command.args(["-z", "--untracked-files=all"]);
        } else {
            command.arg("--untracked-files=normal");
        }
        let status =
            tokio::time::timeout(status_timeout, run_git_bounded(command, STATUS_OUTPUT)).await;
        result.dirty = match status {
            Ok(Ok(GitOutput::Finished(true, output))) => {
                let dirty = !output.is_empty();
                if include_token {
                    let head_marker = fs::read_to_string(scratch.0.join("HEAD")).ok();
                    result.contents_token = tokio::task::spawn_blocking(move || {
                        contents_token(&workspace, &output, head_marker.as_deref())
                    })
                    .await
                    .ok()
                    .flatten();
                }
                Some(dirty)
            }
            // Any listed change is a change, however long the list.
            Ok(Ok(GitOutput::TooLong(_))) => Some(true),
            _ => None,
        };
        Ok(result)
    })
    .await
    .map_err(|_| unavailable())?
}

fn contents_token(workspace: &Path, status: &[u8], head_marker: Option<&str>) -> Option<String> {
    let mut digest = Sha256::new();
    if let Some(head) = head_marker {
        digest.update(head.as_bytes());
        digest.update(b"\0");
    }
    digest.update(status);
    if status.is_empty() {
        return Some(hex::encode(digest.finalize()));
    }
    let mut entries = status.strip_suffix(b"\0")?.split(|&byte| byte == 0);
    let mut paths = 0;
    while let Some(entry) = entries.next() {
        let [x, y, b' ', name @ ..] = entry else {
            return None;
        };
        let original = if matches!(x, b'R' | b'C') || matches!(y, b'R' | b'C') {
            Some(entries.next()?)
        } else {
            None
        };
        for name in std::iter::once(name).chain(original) {
            paths += 1;
            if paths > STATUS_PATH_LIMIT {
                return None;
            }
            #[cfg(unix)]
            let relative =
                Path::new(<std::ffi::OsStr as std::os::unix::ffi::OsStrExt>::from_bytes(name));
            #[cfg(not(unix))]
            let relative = Path::new(std::str::from_utf8(name).ok()?);
            if name.is_empty()
                || !relative
                    .components()
                    .all(|part| matches!(part, std::path::Component::Normal(_)))
            {
                return None;
            }
            match workspace.join(relative).symlink_metadata() {
                Ok(meta) => {
                    let modified = meta.modified().ok()?;
                    let nanos = match modified.duration_since(std::time::UNIX_EPOCH) {
                        Ok(duration) => duration.as_nanos() as i128,
                        Err(err) => -(err.duration().as_nanos() as i128),
                    };
                    digest.update([1]);
                    digest.update(meta.len().to_le_bytes());
                    digest.update(nanos.to_le_bytes());
                }
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => digest.update([0]),
                Err(_) => return None,
            }
        }
    }
    Some(hex::encode(digest.finalize()))
}

struct Prepared {
    result: RepositoryInspection,
    git: Option<PreparedGit>,
}

struct PreparedGit {
    scratch: Scratch,
    workspace: PathBuf,
    /// Absent when the status cannot be read inside the isolation rules (object alternates, or an
    /// index over the metadata limit). The other fields are still reported.
    objects: Option<PathBuf>,
    exe: PathBuf,
    config: bool,
    has_head: bool,
}

fn prepare(input: &str) -> CoreResult<Prepared> {
    let directory = local_path(Path::new(input))?;
    if !directory.is_dir() {
        return Err(invalid());
    }
    let marker = directory.join(".git");
    let mut result = RepositoryInspection {
        is_git: false,
        branch: None,
        dirty: Some(false),
        contents_token: None,
        remote_host: None,
        display_name: directory
            .file_name()
            .map(|name| name.to_string_lossy())
            .unwrap_or_default()
            .chars()
            .filter(|ch| !ch.is_control())
            .take(160)
            .collect(),
    };
    let marker_type = match fs::symlink_metadata(&marker) {
        Ok(meta) => meta.file_type(),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Ok(Prepared { result, git: None })
        }
        Err(_) => return Err(invalid()),
    };
    let git_dir = if marker_type.is_dir() {
        PinnedContainmentRoot::open(&directory)
            .map_err(|_| invalid())?
            .open_child_dir(".git")
            .map_err(|_| invalid())?;
        marker
    } else {
        let content = read(&directory, ".git")?.ok_or_else(invalid)?;
        let target = text(&content)?
            .strip_prefix("gitdir: ")
            .ok_or_else(invalid)?;
        local_path(&resolve(&directory, target))?
    };
    let common_dir = match read(&git_dir, "commondir")? {
        Some(relative) => local_path(&resolve(&git_dir, text(&relative)?))?,
        None => git_dir.clone(),
    };
    let objects = local_path(&common_dir.join("objects"))?;
    let has_alternates = match fs::symlink_metadata(objects.join("info/alternates")) {
        Ok(_) => true,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => false,
        Err(_) => return Err(invalid()),
    };
    let index_too_large =
        fs::symlink_metadata(git_dir.join("index")).is_ok_and(|meta| meta.len() > MAX_METADATA);
    let bounded = !has_alternates && !index_too_large;
    let head_bytes = read(&git_dir, "HEAD")?.ok_or_else(invalid)?;
    let head = text(&head_bytes)?;
    let oid = head_oid(&git_dir, &common_dir, head)?;
    result.is_git = true;
    result.dirty = None;
    result.branch = head.strip_prefix("ref: refs/heads/").map(str::to_owned);
    let scratch = Scratch::new()?;
    let write = |name: &str, bytes: &[u8]| {
        fs::write(scratch.0.join(name), bytes).map_err(|_| unavailable())
    };
    fs::create_dir_all(scratch.0.join("refs")).map_err(|_| unavailable())?;
    fs::create_dir(scratch.0.join("objects")).map_err(|_| unavailable())?;
    write("HEAD", oid.as_deref().unwrap_or(head).as_bytes())?;
    if let Some(excludes) = read(&common_dir, "info/exclude")? {
        fs::create_dir(scratch.0.join("info")).map_err(|_| unavailable())?;
        write("info/exclude", &excludes)?;
    }
    let config = read(&common_dir, "config")?;
    let sha256 = oid.as_ref().is_some_and(|oid| oid.len() == 64);
    write(
        "config",
        if sha256 {
            b"[core]\nrepositoryformatversion=1\n[extensions]\nobjectformat=sha256\n"
        } else {
            b"[core]\nrepositoryformatversion=0\n"
        },
    )?;
    if bounded {
        if let Some(index) = read(&git_dir, "index")? {
            write("index", &index)?;
        }
    }
    if let Some(config) = &config {
        write("source-config", config)?;
    }
    // Git receives only a new config and bounded read-only snapshots of metadata.
    Ok(Prepared {
        result,
        git: Some(PreparedGit {
            scratch,
            workspace: directory,
            objects: bounded.then_some(objects),
            exe: git_binary()?,
            config: config.is_some(),
            has_head: oid.is_some(),
        }),
    })
}

/// Line-ending settings from the user's own system and global git configuration, system first so
/// global wins, as `-c` entries. Worktrees and checkouts are written with these settings while
/// every other inspection command ignores both files, so without them a file whose line endings
/// were converted on checkout (Git for Windows sets `core.autocrlf=true` system-wide) reads as
/// modified whenever git re-reads it. Repository settings, added after these, still win.
async fn user_line_ending_config(exe: &Path, scratch: &Path) -> Vec<String> {
    let read = |scope: &'static str| {
        let mut command = git_command(exe, scratch);
        command
            .env_remove("GIT_CONFIG_NOSYSTEM")
            .env_remove("GIT_CONFIG_GLOBAL");
        for name in [
            "HOME",
            "USERPROFILE",
            "HOMEDRIVE",
            "HOMEPATH",
            "XDG_CONFIG_HOME",
        ] {
            if let Some(value) = std::env::var_os(name) {
                command.env(name, value);
            }
        }
        command.args([
            "config",
            scope,
            "--includes",
            "-z",
            "--get-regexp",
            r"^core\.(autocrlf|eol)$",
        ]);
        async move {
            match tokio::time::timeout(Duration::from_secs(1), run_git(command, 16 * 1024)).await {
                Ok(Ok((true, output))) => safe_config_entries(&output),
                _ => Vec::new(),
            }
        }
    };
    let (system, global) = tokio::join!(read("--system"), read("--global"));
    system.into_iter().chain(global).collect()
}

async fn safe_core_config(git: &PreparedGit) -> Vec<String> {
    let mut entries = user_line_ending_config(&git.exe, git.scratch.path()).await;
    if !git.config {
        return entries;
    }
    let mut command = git_command(&git.exe, git.scratch.path());
    command.args([
        "config",
        "--file",
        "source-config",
        "--no-includes",
        "-z",
        "--get-regexp",
        r"^core\.(autocrlf|eol|filemode|ignorecase|symlinks)$",
    ]);
    if let Ok(Ok((true, output))) =
        tokio::time::timeout(Duration::from_secs(1), run_git(command, 16 * 1024)).await
    {
        entries.extend(safe_config_entries(&output));
    }
    entries
}

/// Keeps only the line-ending and file-mode settings with a known value, as `key=value`.
fn safe_config_entries(output: &[u8]) -> Vec<String> {
    output
        .split(|&byte| byte == 0)
        .filter_map(|entry| {
            let (key, value) = std::str::from_utf8(entry).ok()?.split_once('\n')?;
            let safe = match key {
                "core.autocrlf" => matches!(value, "true" | "false" | "input"),
                "core.eol" => matches!(value, "lf" | "crlf" | "native"),
                "core.filemode" | "core.ignorecase" | "core.symlinks" => {
                    matches!(value, "true" | "false")
                }
                _ => false,
            };
            safe.then(|| format!("{key}={value}"))
        })
        .collect()
}

pub(crate) struct ReviewGit {
    git: PreparedGit,
    branch: Option<String>,
    config: Vec<String>,
}

impl ReviewGit {
    pub(crate) async fn open(folder: PathBuf) -> CoreResult<Option<Self>> {
        let prepared = tokio::task::spawn_blocking(move || {
            let input = folder.to_str().ok_or_else(invalid)?;
            prepare(input)
        })
        .await
        .map_err(|_| unavailable())??;
        let Some(git) = prepared.git else {
            return Ok(None);
        };
        let config = safe_core_config(&git).await;
        Ok(Some(Self {
            git,
            branch: prepared.result.branch,
            config,
        }))
    }

    fn command(&self) -> CoreResult<tokio::process::Command> {
        let git = &self.git;
        let objects = git.objects.as_ref().ok_or_else(unavailable)?;
        let mut command = git_command(&git.exe, git.scratch.path());
        for entry in &self.config {
            command.arg("-c").arg(entry);
        }
        command
            .args(["--no-pager", "--no-optional-locks", "--literal-pathspecs"])
            .arg("--git-dir")
            .arg(git.scratch.path())
            .arg("--work-tree")
            .arg(for_git(&git.workspace)?)
            .env("GIT_OBJECT_DIRECTORY", for_git(objects)?);
        Ok(command)
    }

    async fn output(
        &self,
        command: tokio::process::Command,
        bytes: u64,
    ) -> CoreResult<Option<Vec<u8>>> {
        match tokio::time::timeout(Duration::from_secs(2), run_git_bounded(command, bytes)).await {
            Ok(Ok(GitOutput::Finished(true, data))) => Ok(Some(data)),
            Ok(Ok(GitOutput::TooLong(_))) => Ok(None),
            _ => Err(unavailable()),
        }
    }

    async fn cat_file_blob(&self, spec: &str) -> CoreResult<crate::review::BoundedBlob> {
        use crate::review::{is_binary_bytes, BoundedBlob};
        use acr_core::review::MAX_DIFF_FILE_CONTENT_BYTES;
        let mut command = self.command()?;
        command.args(["cat-file", "blob", spec]);
        match tokio::time::timeout(
            Duration::from_secs(5),
            run_git_bounded(command, MAX_DIFF_FILE_CONTENT_BYTES as u64),
        )
        .await
        {
            Ok(Ok(GitOutput::Finished(true, bytes))) => Ok(BoundedBlob::Bytes(bytes)),
            Ok(Ok(GitOutput::Finished(false, _))) => Ok(BoundedBlob::Missing),
            Ok(Ok(GitOutput::TooLong(prefix))) => Ok(BoundedBlob::Truncated {
                binary: is_binary_bytes(&prefix),
            }),
            _ => Err(unavailable()),
        }
    }

    async fn status(&self) -> CoreResult<Option<Vec<u8>>> {
        let mut command = self.command()?;
        command.args([
            "status",
            "--porcelain=v1",
            "-z",
            "--untracked-files=all",
            "--ignore-submodules=all",
        ]);
        self.output(command, 1024 * 1024).await
    }

    fn diff_command(&self) -> CoreResult<tokio::process::Command> {
        let mut command = self.command()?;
        command.args([
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--ignore-submodules=all",
            "--no-color",
            "--find-renames",
            "--src-prefix=a/",
            "--dst-prefix=b/",
        ]);
        Ok(command)
    }

    pub(crate) async fn changes(&self) -> CoreResult<acr_core::review::WorkingTreeChanges> {
        use acr_core::review::{WorkingTreeChanges, WorkingTreeStatus};
        let mut result = WorkingTreeChanges {
            git: true,
            branch: self.branch.clone(),
            files: Vec::new(),
            truncated: false,
        };
        if self.git.objects.is_none() {
            result.truncated = true;
            return Ok(result);
        }
        let mut staged_diff = self.diff_command()?;
        staged_diff.args(["--cached", "--numstat", "-z"]);
        let mut unstaged_diff = self.diff_command()?;
        unstaged_diff.args(["--numstat", "-z"]);
        let (status, staged_stats, unstaged_stats) = tokio::try_join!(
            self.status(),
            self.output(staged_diff, 1024 * 1024),
            self.output(unstaged_diff, 1024 * 1024),
        )?;
        let Some(status) = status else {
            result.truncated = true;
            return Ok(result);
        };
        result.files = parse_review_status(&status);
        if let Some(stats) = staged_stats {
            apply_numstat(&mut result.files, &stats, true);
        } else {
            result.truncated = true;
        }
        if let Some(stats) = unstaged_stats {
            apply_numstat(&mut result.files, &stats, false);
        } else {
            result.truncated = true;
        }
        let max_files = max_changed_files();
        if result.files.len() > max_files {
            result.files.truncate(max_files);
            result.truncated = true;
        }
        let root = self.git.workspace.clone();
        tokio::task::spawn_blocking(move || {
            let mut read_budget = acr_core::review::TURN_DIFF_LIMIT;
            for file in &mut result.files {
                let is_untracked = file
                    .unstaged_change
                    .as_ref()
                    .is_some_and(|change| change.status == WorkingTreeStatus::Untracked);
                if is_untracked {
                    if read_budget < acr_core::review::FILE_DIFF_LIMIT {
                        result.truncated = true;
                        break;
                    }
                    if let Ok(content) = crate::review::untracked_content(&root, &file.path) {
                        let (added, binary, diff) =
                            crate::review::untracked_diff(&file.path, content.as_deref());
                        read_budget =
                            read_budget.saturating_sub(content.as_ref().map_or(0, Vec::len));
                        if let Some(change) = file.unstaged_change.as_mut() {
                            change.additions = added;
                            change.binary = binary;
                        }
                        result.truncated |= diff.truncated;
                    }
                }
                sync_summary_stats(file);
            }
            result
        })
        .await
        .map_err(|_| unavailable())
    }

    pub(crate) async fn file_diff(
        &self,
        path: &str,
        scope: acr_core::review::WorkingTreeDiffScope,
        ignore_whitespace: bool,
        context_lines: Option<u32>,
    ) -> CoreResult<acr_core::review::FileDiff> {
        use acr_core::review::{
            effective_diff_context_lines, WorkingTreeDiffScope, WorkingTreeStatus, FILE_DIFF_LIMIT,
        };
        let unified_arg = format!("--unified={}", effective_diff_context_lines(context_lines));
        let status = self.status().await?.ok_or_else(unavailable)?;
        let file = parse_review_status(&status)
            .into_iter()
            .find(|file| file.path == path)
            .ok_or_else(crate::review::file_not_found)?;
        match scope {
            WorkingTreeDiffScope::Staged => {
                let Some(staged_change) = &file.staged_change else {
                    return Err(crate::review::file_not_found());
                };
                let mut command = self.diff_command()?;
                command.args(["--cached", unified_arg.as_str(), "--patch"]);
                if ignore_whitespace {
                    command.arg("-w");
                }
                command.arg("--").arg(&file.path);
                if let Some(old_path) = &staged_change.old_path {
                    command.arg(old_path);
                }
                self.bounded_diff(command, FILE_DIFF_LIMIT).await
            }
            WorkingTreeDiffScope::Unstaged => {
                let Some(unstaged_change) = &file.unstaged_change else {
                    return Err(crate::review::file_not_found());
                };
                if unstaged_change.status == WorkingTreeStatus::Untracked {
                    let root = self.git.workspace.clone();
                    let rel_path = file.path.clone();
                    return tokio::task::spawn_blocking(move || {
                        let content = crate::review::untracked_content(&root, &rel_path)?;
                        Ok(crate::review::untracked_diff(&rel_path, content.as_deref()).2)
                    })
                    .await
                    .map_err(|_| unavailable())?;
                }
                let mut command = self.diff_command()?;
                command.args([unified_arg.as_str(), "--patch"]);
                if ignore_whitespace {
                    command.arg("-w");
                }
                command.arg("--").arg(&file.path);
                if let Some(old_path) = &unstaged_change.old_path {
                    command.arg(old_path);
                }
                self.bounded_diff(command, FILE_DIFF_LIMIT).await
            }
            WorkingTreeDiffScope::Combined => {
                if !file.staged
                    && file
                        .unstaged_change
                        .as_ref()
                        .is_some_and(|c| c.status == WorkingTreeStatus::Untracked)
                {
                    let root = self.git.workspace.clone();
                    let rel_path = file.path.clone();
                    return tokio::task::spawn_blocking(move || {
                        let content = crate::review::untracked_content(&root, &rel_path)?;
                        Ok(crate::review::untracked_diff(&rel_path, content.as_deref()).2)
                    })
                    .await
                    .map_err(|_| unavailable())?;
                }
                let mut command = self.diff_command()?;
                if !self.git.has_head {
                    command.arg("--cached");
                }
                command.args([unified_arg.as_str(), "--patch"]);
                if ignore_whitespace {
                    command.arg("-w");
                }
                if self.git.has_head {
                    command.arg("HEAD");
                }
                command.arg("--").arg(&file.path);
                if let Some(old_path) = &file.old_path {
                    command.arg(old_path);
                }
                self.bounded_diff(command, FILE_DIFF_LIMIT).await
            }
        }
    }

    pub(crate) async fn diff_file_contents(
        &self,
        path: &str,
        old_path: Option<&str>,
        scope: acr_core::review::WorkingTreeDiffScope,
    ) -> CoreResult<acr_core::review::DiffFileContents> {
        use crate::review::{finalize_diff_file_contents, read_working_tree_blob, BoundedBlob};
        use acr_core::review::WorkingTreeDiffScope;
        let old_ref_path = old_path.unwrap_or(path);
        let read_worktree = |rel_path: String| {
            let root = self.git.workspace.clone();
            async move {
                tokio::task::spawn_blocking(move || read_working_tree_blob(&root, &rel_path))
                    .await
                    .map_err(|_| unavailable())?
            }
        };
        match scope {
            WorkingTreeDiffScope::Staged => {
                let old = if self.git.has_head {
                    self.cat_file_blob(&format!("HEAD:{old_ref_path}")).await?
                } else {
                    BoundedBlob::Missing
                };
                let new = self.cat_file_blob(&format!(":{path}")).await?;
                Ok(finalize_diff_file_contents(
                    old,
                    new,
                    "HEAD".to_owned(),
                    "Index".to_owned(),
                ))
            }
            WorkingTreeDiffScope::Unstaged => {
                let old = self.cat_file_blob(&format!(":{old_ref_path}")).await?;
                let new = read_worktree(path.to_owned()).await?;
                Ok(finalize_diff_file_contents(
                    old,
                    new,
                    "Index".to_owned(),
                    "Working Tree".to_owned(),
                ))
            }
            WorkingTreeDiffScope::Combined => {
                if self.git.has_head {
                    let old = self.cat_file_blob(&format!("HEAD:{old_ref_path}")).await?;
                    let new = read_worktree(path.to_owned()).await?;
                    Ok(finalize_diff_file_contents(
                        old,
                        new,
                        "HEAD".to_owned(),
                        "Working Tree".to_owned(),
                    ))
                } else {
                    // On an unborn branch, `file_diff(..., Combined)` diffs staged files via
                    // `git diff --cached` and falls back to disk only for untracked files.
                    let index_blob = self.cat_file_blob(&format!(":{path}")).await?;
                    if !matches!(index_blob, BoundedBlob::Missing) {
                        Ok(finalize_diff_file_contents(
                            BoundedBlob::Missing,
                            index_blob,
                            "HEAD".to_owned(),
                            "Index".to_owned(),
                        ))
                    } else {
                        let new = read_worktree(path.to_owned()).await?;
                        Ok(finalize_diff_file_contents(
                            BoundedBlob::Missing,
                            new,
                            "HEAD".to_owned(),
                            "Working Tree".to_owned(),
                        ))
                    }
                }
            }
        }
    }

    async fn bounded_diff(
        &self,
        command: tokio::process::Command,
        limit: usize,
    ) -> CoreResult<acr_core::review::FileDiff> {
        use acr_core::review::FileDiff;
        Ok(match self.output(command, limit as u64).await? {
            Some(bytes) => FileDiff::bound(String::from_utf8_lossy(&bytes).into_owned(), limit),
            None => FileDiff {
                diff: String::new(),
                truncated: true,
                pruned: false,
            },
        })
    }
}

fn side_status(code: u8) -> acr_core::review::WorkingTreeStatus {
    use acr_core::review::WorkingTreeStatus::*;
    match code {
        b'A' => Added,
        b'D' => Deleted,
        b'R' | b'C' => Renamed,
        b'?' => Untracked,
        _ => Modified,
    }
}

fn summary_status(
    staged: Option<&acr_core::review::WorkingTreeSideChange>,
    unstaged: Option<&acr_core::review::WorkingTreeSideChange>,
) -> acr_core::review::WorkingTreeStatus {
    use acr_core::review::WorkingTreeStatus::*;
    match (staged.map(|c| c.status), unstaged.map(|c| c.status)) {
        (_, Some(Conflicted)) | (Some(Conflicted), _) => Conflicted,
        (Some(status), None) => status,
        (None, Some(status)) => status,
        (Some(s), Some(u)) => {
            if s == Renamed || u == Renamed {
                Renamed
            } else if s == Deleted || u == Deleted {
                Deleted
            } else if s == Added || u == Added {
                Added
            } else {
                Modified
            }
        }
        (None, None) => Modified,
    }
}

fn sync_summary_stats(file: &mut acr_core::review::WorkingTreeFile) {
    let staged = file.staged_change.as_ref();
    let unstaged = file.unstaged_change.as_ref();
    file.additions = staged.map_or(0, |c| c.additions) + unstaged.map_or(0, |c| c.additions);
    file.deletions = staged.map_or(0, |c| c.deletions) + unstaged.map_or(0, |c| c.deletions);
    file.binary = staged.is_some_and(|c| c.binary) || unstaged.is_some_and(|c| c.binary);
    file.status = summary_status(staged, unstaged);
    file.old_path = staged
        .and_then(|c| c.old_path.clone())
        .or_else(|| unstaged.and_then(|c| c.old_path.clone()));
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PorcelainStatusRecord<'a> {
    pub path: &'a str,
    pub old_path: Option<&'a str>,
    pub code: [u8; 2],
}

impl PorcelainStatusRecord<'_> {
    pub(crate) fn is_untracked(&self) -> bool {
        self.code == *b"??"
    }

    pub(crate) fn is_conflicted(&self) -> bool {
        matches!(
            self.code,
            [b'D', b'D']
                | [b'A', b'A']
                | [b'A', b'U']
                | [b'U', b'D']
                | [b'U', b'A']
                | [b'D', b'U']
                | [b'U', b'U']
        )
    }
}

pub(crate) fn parse_porcelain_v1_z(bytes: &[u8]) -> Vec<PorcelainStatusRecord<'_>> {
    let mut records = Vec::new();
    let mut parts = bytes.split(|byte| *byte == 0);
    while let Some(record) = parts.next().filter(|part| part.len() >= 4) {
        let code = [record[0], record[1]];
        if code == *b"!!" {
            continue;
        }
        let is_rename_or_copy = matches!(code[0], b'R' | b'C') || matches!(code[1], b'R' | b'C');
        let old_path = if is_rename_or_copy {
            parts.next().and_then(|p| std::str::from_utf8(p).ok())
        } else {
            None
        };
        let Ok(path) = std::str::from_utf8(&record[3..]) else {
            continue;
        };
        records.push(PorcelainStatusRecord {
            path,
            old_path,
            code,
        });
    }
    records
}

fn parse_review_status(bytes: &[u8]) -> Vec<acr_core::review::WorkingTreeFile> {
    use acr_core::review::{WorkingTreeFile, WorkingTreeSideChange, WorkingTreeStatus::*};
    let mut rows: Vec<WorkingTreeFile> = Vec::new();
    let mut index_by_path: std::collections::HashMap<String, usize> =
        std::collections::HashMap::new();
    for record in parse_porcelain_v1_z(bytes) {
        let path = record.path;
        let old_path = record.old_path;
        if crate::file_mentions::path_segments(path).is_err()
            || old_path.is_some_and(|old| crate::file_mentions::path_segments(old).is_err())
        {
            continue;
        }
        let (staged_change, unstaged_change) = if record.is_untracked() {
            (
                None,
                Some(WorkingTreeSideChange {
                    status: Untracked,
                    old_path: None,
                    additions: 0,
                    deletions: 0,
                    binary: false,
                }),
            )
        } else if record.is_conflicted() {
            (
                None,
                Some(WorkingTreeSideChange {
                    status: Conflicted,
                    old_path: None,
                    additions: 0,
                    deletions: 0,
                    binary: false,
                }),
            )
        } else {
            let [x, y] = record.code;
            let staged = (x != b' ' && x != b'?').then(|| WorkingTreeSideChange {
                status: side_status(x),
                old_path: matches!(x, b'R' | b'C')
                    .then(|| old_path.map(str::to_owned))
                    .flatten(),
                additions: 0,
                deletions: 0,
                binary: false,
            });
            let unstaged = (y != b' ' && y != b'?').then(|| WorkingTreeSideChange {
                status: side_status(y),
                old_path: matches!(y, b'R' | b'C')
                    .then(|| old_path.map(str::to_owned))
                    .flatten(),
                additions: 0,
                deletions: 0,
                binary: false,
            });
            (staged, unstaged)
        };
        if let Some(&idx) = index_by_path.get(path) {
            let existing = &mut rows[idx];
            if let Some(sc) = staged_change {
                existing.staged = true;
                existing.staged_change = Some(sc);
            }
            if let Some(uc) = unstaged_change {
                existing.unstaged = true;
                existing.unstaged_change = Some(uc);
            }
            sync_summary_stats(existing);
        } else {
            let mut file = WorkingTreeFile {
                path: path.into(),
                old_path: old_path.map(str::to_owned),
                status: summary_status(staged_change.as_ref(), unstaged_change.as_ref()),
                additions: 0,
                deletions: 0,
                binary: false,
                staged: staged_change.is_some(),
                unstaged: unstaged_change.is_some(),
                staged_change,
                unstaged_change,
            };
            sync_summary_stats(&mut file);
            index_by_path.insert(path.to_owned(), rows.len());
            rows.push(file);
        }
    }
    rows
}

fn apply_numstat(files: &mut [acr_core::review::WorkingTreeFile], bytes: &[u8], staged: bool) {
    let mut by_path = files
        .iter_mut()
        .map(|file| (file.path.clone(), file))
        .collect::<std::collections::HashMap<_, _>>();
    let mut records = bytes.split(|byte| *byte == 0);
    while let Some(record) = records.next() {
        let Ok(record) = std::str::from_utf8(record) else {
            continue;
        };
        let mut parts = record.splitn(3, '\t');
        let (Some(added), Some(removed), Some(path)) = (parts.next(), parts.next(), parts.next())
        else {
            continue;
        };
        let path = if path.is_empty() {
            let _ = records.next();
            records
                .next()
                .and_then(|path| std::str::from_utf8(path).ok())
                .unwrap_or("")
        } else {
            path
        };
        if let Some(file) = by_path.get_mut(path) {
            let target = if staged {
                file.staged_change.as_mut()
            } else {
                file.unstaged_change.as_mut()
            };
            if let Some(change) = target {
                change.binary = added == "-" || removed == "-";
                change.additions = added.parse().unwrap_or_default();
                change.deletions = removed.parse().unwrap_or_default();
            }
            sync_summary_stats(file);
        }
    }
}

#[cfg(test)]
mod tests {
    use std::io::Write as _;

    #[test]
    fn worktree_status_token_counts_renames_and_bounds_the_number_of_paths() {
        let root = super::Scratch::new().unwrap();
        let path = root.path();
        let status = b"R  new name\0old name\0";
        std::fs::write(path.join("new name"), "file").unwrap();
        let token = super::contents_token(path, status, None).unwrap();
        std::fs::write(path.join("old name"), "recreated source path").unwrap();
        assert_ne!(super::contents_token(path, status, None).unwrap(), token);
        let too_many = b"?? absent\0".repeat(super::STATUS_PATH_LIMIT + 1);
        assert_eq!(super::contents_token(path, &too_many, None), None);
    }
    use super::*;

    #[tokio::test]
    async fn review_uses_an_isolated_repository_and_never_refreshes_the_user_index() {
        let root = Scratch::new().unwrap();
        let workspace = root.path().join("review");
        std::fs::create_dir(&workspace).unwrap();
        let exe = git_binary().unwrap();
        let mut init = git_command(&exe, root.path());
        init.args(["init", "--initial-branch=main"]).arg(&workspace);
        assert!(run_git(init, 4096).await.unwrap().0);
        std::fs::write(workspace.join("untracked.txt"), "alpha\nbeta\n").unwrap();
        let before = std::fs::read(workspace.join(".git/config")).unwrap();
        std::fs::OpenOptions::new().append(true).open(workspace.join(".git/config")).unwrap()
            .write_all(b"\n[diff]\nexternal = path-that-must-never-execute\n[core]\nfsmonitor = path-that-must-never-execute\n").unwrap();
        let git = ReviewGit::open(workspace.clone()).await.unwrap().unwrap();
        let changes = git.changes().await.unwrap();
        assert!(changes.git);
        assert_eq!(changes.files.len(), 1);
        assert_eq!(
            changes.files[0].status,
            acr_core::review::WorkingTreeStatus::Untracked
        );
        assert_eq!(changes.files[0].additions, 2);
        assert!(!changes.files[0].staged);
        assert!(changes.files[0].unstaged);
        assert!(git
            .file_diff(
                "untracked.txt",
                acr_core::review::WorkingTreeDiffScope::Unstaged,
                false,
                None,
            )
            .await
            .unwrap()
            .diff
            .contains("+beta"));
        assert!(git
            .file_diff(
                "untracked.txt",
                acr_core::review::WorkingTreeDiffScope::Staged,
                false,
                None,
            )
            .await
            .is_err());
        assert!(git
            .file_diff(
                "../outside",
                acr_core::review::WorkingTreeDiffScope::Unstaged,
                false,
                None,
            )
            .await
            .is_err());
        assert!(!workspace.join(".git/index").exists());
        assert!(std::fs::read(workspace.join(".git/config"))
            .unwrap()
            .starts_with(&before));
    }

    #[test]
    fn origin_never_returns_userinfo_path_port_or_credentials() {
        assert_eq!(
            remote_host("https://user:secret@Example.COM:443/private"),
            Some("example.com".into())
        );
        assert_eq!(
            remote_host("git@example.com:private/repo"),
            Some("example.com".into())
        );
        assert_eq!(
            remote_host("ssh://git@[2001:db8::1]:22/private"),
            Some("2001:db8::1".into())
        );
        assert_eq!(remote_host("file:///tmp/repo"), None);
        assert_eq!(remote_host(r"C:\private\repo"), None);
    }

    #[tokio::test]
    async fn repository_status_uses_isolated_config_and_reports_untracked_files() {
        let exe = git_binary()
            .expect("verified Git installation required for repository inspection fixture");
        let scratch = Scratch::new().unwrap();
        let workspace = scratch.0.join("workspace");
        fs::create_dir(&workspace).unwrap();
        let empty = inspect_repository(workspace.to_str().unwrap())
            .await
            .unwrap();
        assert!(!empty.is_git);
        let mut init = git_command(&exe, &scratch.0);
        init.args(["init", "--initial-branch=main"]).arg(&workspace);
        assert!(run_git(init, 4096).await.unwrap().0);
        let clean = inspect_repository(workspace.to_str().unwrap())
            .await
            .unwrap();
        assert!(clean.is_git);
        assert_eq!(clean.dirty, Some(false));
        assert_eq!(clean.branch.as_deref(), Some("main"));
        fs::write(workspace.join("tracked.txt"), "fixture").unwrap();
        for args in [&["add", "."][..], &["commit", "--quiet", "-m", "first"][..]] {
            let mut step = git_command(&exe, &scratch.0);
            step.arg("-C")
                .arg(&workspace)
                .args(["-c", "user.name=Test", "-c", "user.email=test@example.test"])
                .args(args);
            assert!(run_git(step, 4096).await.unwrap().0);
        }
        let committed = inspect_repository(workspace.to_str().unwrap())
            .await
            .unwrap();
        assert_eq!(committed.dirty, Some(false));
        fs::write(workspace.join("tracked.txt"), "changed fixture").unwrap();
        let changed = inspect_repository(workspace.to_str().unwrap())
            .await
            .unwrap();
        assert_eq!(changed.dirty, Some(true));
        fs::write(workspace.join("tracked.txt"), "fixture").unwrap();
        fs::write(workspace.join("untracked.txt"), "fixture").unwrap();
        let mut origin = git_command(&exe, &scratch.0);
        origin.arg("-C").arg(&workspace).args([
            "config",
            "--local",
            "remote.origin.url",
            "https://user:secret@example.test/private",
        ]);
        assert!(run_git(origin, 4096).await.unwrap().0);
        let dirty = inspect_repository(workspace.to_str().unwrap())
            .await
            .unwrap();
        assert_eq!(dirty.dirty, Some(true));
        assert_eq!(dirty.remote_host.as_deref(), Some("example.test"));
        assert_eq!(dirty.display_name, "workspace");

        let unbounded = |inspection: &RepositoryInspection| {
            inspection.is_git
                && inspection.dirty.is_none()
                && inspection.branch.as_deref() == Some("main")
                && inspection.remote_host.as_deref() == Some("example.test")
                && inspection.display_name == "workspace"
        };
        let slow = inspect_bounded(workspace.to_str().unwrap(), Duration::ZERO, false)
            .await
            .unwrap();
        assert!(unbounded(&slow), "a slow status leaves the rest: {slow:?}");

        let alternates = workspace.join(".git/objects/info/alternates");
        fs::create_dir_all(alternates.parent().unwrap()).unwrap();
        fs::write(&alternates, "C:/elsewhere\n").unwrap();
        let shared = inspect_repository(workspace.to_str().unwrap())
            .await
            .unwrap();
        assert!(unbounded(&shared), "alternates leave the rest: {shared:?}");
        fs::remove_file(&alternates).unwrap();

        let index = fs::File::create(workspace.join(".git/index")).unwrap();
        index.set_len(MAX_METADATA + 1).unwrap();
        drop(index);
        let large = inspect_repository(workspace.to_str().unwrap())
            .await
            .unwrap();
        assert!(
            unbounded(&large),
            "a large index leaves the rest: {large:?}"
        );
    }

    #[tokio::test]
    async fn more_changes_than_the_output_limit_still_count_as_changes() {
        let exe = git_binary()
            .expect("verified Git installation required for repository inspection fixture");
        let scratch = Scratch::new().unwrap();
        fs::write(scratch.0.join("a"), "1").unwrap();
        let mut init = git_command(&exe, &scratch.0);
        init.args(["init", "--initial-branch=main"]).arg(&scratch.0);
        assert!(run_git(init, 4096).await.unwrap().0);
        let mut status = git_command(&exe, &scratch.0);
        status.args(["status", "--porcelain=v1"]);
        assert!(matches!(
            run_git_bounded(status, 1).await.unwrap(),
            GitOutput::TooLong(_)
        ));
    }

    #[test]
    fn parse_review_status_tracks_staged_and_unstaged_flags() {
        let raw = b"?? untracked.txt\0M  staged.txt\0 M unstaged.txt\0MM both.txt\0A  added.txt\0R  renamed.txt\0original.txt\0";
        let files = parse_review_status(raw);
        assert_eq!(files.len(), 6);

        assert_eq!(files[0].path, "untracked.txt");
        assert!(!files[0].staged);
        assert!(files[0].unstaged);

        assert_eq!(files[1].path, "staged.txt");
        assert!(files[1].staged);
        assert!(!files[1].unstaged);

        assert_eq!(files[2].path, "unstaged.txt");
        assert!(!files[2].staged);
        assert!(files[2].unstaged);

        assert_eq!(files[3].path, "both.txt");
        assert!(files[3].staged);
        assert!(files[3].unstaged);

        assert_eq!(files[4].path, "added.txt");
        assert!(files[4].staged);
        assert!(!files[4].unstaged);

        assert_eq!(files[5].path, "renamed.txt");
        assert_eq!(files[5].old_path.as_deref(), Some("original.txt"));
        assert!(files[5].staged);
        assert!(!files[5].unstaged);
        assert_eq!(
            files[5].staged_change.as_ref().unwrap().status,
            acr_core::review::WorkingTreeStatus::Renamed
        );
    }

    #[test]
    fn parse_review_status_merges_staged_delete_with_untracked_recreation_and_marks_conflicts_unstaged(
    ) {
        let raw = b"D  recreated.txt\0?? recreated.txt\0UU conflict.txt\0";
        let files = parse_review_status(raw);
        assert_eq!(files.len(), 2);

        assert_eq!(files[0].path, "recreated.txt");
        assert!(files[0].staged);
        assert!(files[0].unstaged);
        assert_eq!(
            files[0].staged_change.as_ref().unwrap().status,
            acr_core::review::WorkingTreeStatus::Deleted
        );
        assert_eq!(
            files[0].unstaged_change.as_ref().unwrap().status,
            acr_core::review::WorkingTreeStatus::Untracked
        );

        assert_eq!(files[1].path, "conflict.txt");
        assert!(!files[1].staged);
        assert!(files[1].unstaged);
        assert_eq!(
            files[1].unstaged_change.as_ref().unwrap().status,
            acr_core::review::WorkingTreeStatus::Conflicted
        );
    }

    #[tokio::test]
    async fn review_git_separates_staged_and_unstaged_stats_and_diffs_for_same_file() {
        use acr_core::review::{WorkingTreeDiffScope, WorkingTreeStatus};
        let exe = git_binary()
            .expect("verified Git installation required for repository inspection fixture");
        let scratch = Scratch::new().unwrap();
        let workspace = scratch.0.join("both-scopes");
        fs::create_dir(&workspace).unwrap();
        let run = |args: &[&str]| {
            let mut cmd = git_command(&exe, &scratch.0);
            cmd.arg("-C")
                .arg(&workspace)
                .args(["-c", "user.name=Test", "-c", "user.email=test@example.test"])
                .args(args);
            cmd
        };
        let mut init = git_command(&exe, &scratch.0);
        init.args(["init", "--initial-branch=main"]).arg(&workspace);
        assert!(run_git(init, 4096).await.unwrap().0);

        fs::write(workspace.join("dual.txt"), "line1\n").unwrap();
        assert!(run_git(run(&["add", "dual.txt"]), 4096).await.unwrap().0);
        assert!(
            run_git(run(&["commit", "--quiet", "-m", "init"]), 4096)
                .await
                .unwrap()
                .0
        );

        // Stage one edit, then make a second unstaged edit on the same file.
        fs::write(workspace.join("dual.txt"), "line1\nstaged-line\n").unwrap();
        assert!(run_git(run(&["add", "dual.txt"]), 4096).await.unwrap().0);
        fs::write(
            workspace.join("dual.txt"),
            "line1\nstaged-line\nunstaged-1\nunstaged-2\n",
        )
        .unwrap();

        let git = ReviewGit::open(workspace.clone()).await.unwrap().unwrap();
        let changes = git.changes().await.unwrap();
        let dual = changes.files.iter().find(|f| f.path == "dual.txt").unwrap();
        assert!(dual.staged && dual.unstaged);
        let staged = dual.staged_change.as_ref().unwrap();
        let unstaged = dual.unstaged_change.as_ref().unwrap();
        assert_eq!(staged.status, WorkingTreeStatus::Modified);
        assert_eq!((staged.additions, staged.deletions), (1, 0));
        assert_eq!(unstaged.status, WorkingTreeStatus::Modified);
        assert_eq!((unstaged.additions, unstaged.deletions), (2, 0));

        let staged_diff = git
            .file_diff("dual.txt", WorkingTreeDiffScope::Staged, false, None)
            .await
            .unwrap();
        assert!(staged_diff.diff.contains("+staged-line"));
        assert!(!staged_diff.diff.contains("+unstaged-1"));

        let unstaged_diff = git
            .file_diff("dual.txt", WorkingTreeDiffScope::Unstaged, false, None)
            .await
            .unwrap();
        assert!(unstaged_diff.diff.contains("+unstaged-1"));
        assert!(unstaged_diff.diff.contains("+unstaged-2"));
        assert!(!unstaged_diff.diff.contains("+staged-line"));

        // Diff file contents across staged, unstaged, and combined scopes.
        let staged_contents = git
            .diff_file_contents("dual.txt", None, WorkingTreeDiffScope::Staged)
            .await
            .unwrap();
        assert_eq!(staged_contents.old_label, "HEAD");
        assert_eq!(staged_contents.new_label, "Index");
        assert_eq!(staged_contents.old_text.as_deref(), Some("line1\n"));
        assert_eq!(
            staged_contents.new_text.as_deref(),
            Some("line1\nstaged-line\n")
        );
        assert!(!staged_contents.is_binary);

        let unstaged_contents = git
            .diff_file_contents("dual.txt", None, WorkingTreeDiffScope::Unstaged)
            .await
            .unwrap();
        assert_eq!(unstaged_contents.old_label, "Index");
        assert_eq!(unstaged_contents.new_label, "Working Tree");
        assert_eq!(
            unstaged_contents.old_text.as_deref(),
            Some("line1\nstaged-line\n")
        );
        assert_eq!(
            unstaged_contents.new_text.as_deref(),
            Some("line1\nstaged-line\nunstaged-1\nunstaged-2\n")
        );

        let combined_contents = git
            .diff_file_contents("dual.txt", None, WorkingTreeDiffScope::Combined)
            .await
            .unwrap();
        assert_eq!(combined_contents.old_label, "HEAD");
        assert_eq!(combined_contents.new_label, "Working Tree");
        assert_eq!(combined_contents.old_text.as_deref(), Some("line1\n"));
        assert_eq!(
            combined_contents.new_text.as_deref(),
            Some("line1\nstaged-line\nunstaged-1\nunstaged-2\n")
        );
    }

    #[tokio::test]
    async fn worktree_diff_ignore_whitespace_and_contents_edge_cases() {
        use acr_core::review::{WorkingTreeDiffScope, MAX_DIFF_FILE_CONTENT_BYTES};
        let temp = Scratch::new().unwrap();
        let workspace = temp.0.join("repo");
        fs::create_dir(&workspace).unwrap();
        let exe = git_binary().unwrap();
        let run = |args: &[&str]| {
            let mut command = git_command(&exe, &workspace);
            command.args(args);
            command
        };
        assert!(run_git(run(&["init"]), 4096).await.unwrap().0);
        assert!(
            run_git(run(&["config", "user.email", "t@example.com"]), 4096)
                .await
                .unwrap()
                .0
        );
        assert!(run_git(run(&["config", "user.name", "Test"]), 4096)
            .await
            .unwrap()
            .0);
        fs::write(workspace.join("ws.txt"), "hello world\n").unwrap();
        fs::write(workspace.join("gone.txt"), "old body\n").unwrap();
        assert!(run_git(run(&["add", "."]), 4096).await.unwrap().0);
        assert!(run_git(run(&["commit", "-m", "init"]), 4096)
            .await
            .unwrap()
            .0);

        // Whitespace-only edit, deleted file, untracked file, binary file, oversized file.
        fs::write(workspace.join("ws.txt"), "hello    world   \n").unwrap();
        fs::remove_file(workspace.join("gone.txt")).unwrap();
        fs::write(workspace.join("brand-new.txt"), "fresh\n").unwrap();
        fs::write(workspace.join("pic.bin"), b"\x89PNG\r\n\x1a\n\x00\x01\x02").unwrap();
        fs::write(
            workspace.join("huge.txt"),
            "x".repeat(MAX_DIFF_FILE_CONTENT_BYTES + 128),
        )
        .unwrap();

        let git = ReviewGit::open(workspace.clone()).await.unwrap().unwrap();

        let normal = git
            .file_diff("ws.txt", WorkingTreeDiffScope::Unstaged, false, None)
            .await
            .unwrap();
        assert!(normal.diff.contains("-hello world"));
        let ignored = git
            .file_diff("ws.txt", WorkingTreeDiffScope::Unstaged, true, None)
            .await
            .unwrap();
        assert!(!ignored.diff.contains("-hello world"));

        let deleted = git
            .diff_file_contents("gone.txt", None, WorkingTreeDiffScope::Combined)
            .await
            .unwrap();
        assert_eq!(deleted.old_text.as_deref(), Some("old body\n"));
        assert_eq!(deleted.new_text, None);
        assert!(!deleted.is_binary);

        let untracked = git
            .diff_file_contents("brand-new.txt", None, WorkingTreeDiffScope::Unstaged)
            .await
            .unwrap();
        assert_eq!(untracked.old_text, None);
        assert_eq!(untracked.new_text.as_deref(), Some("fresh\n"));

        let binary = git
            .diff_file_contents("pic.bin", None, WorkingTreeDiffScope::Combined)
            .await
            .unwrap();
        assert!(binary.is_binary);
        assert_eq!(binary.old_text, None);
        assert_eq!(binary.new_text, None);

        let huge = git
            .diff_file_contents("huge.txt", None, WorkingTreeDiffScope::Combined)
            .await
            .unwrap();
        assert!(!huge.is_binary);
        assert!(!huge.old_truncated);
        assert!(huge.new_truncated);
        assert_eq!(huge.new_text, None);
    }

    #[tokio::test]
    async fn unborn_head_combined_diff_contents_matches_staged_index() {
        use acr_core::review::WorkingTreeDiffScope;
        let temp = Scratch::new().unwrap();
        let workspace = temp.0.join("repo");
        fs::create_dir(&workspace).unwrap();
        let exe = git_binary().unwrap();
        let run = |args: &[&str]| {
            let mut command = git_command(&exe, &workspace);
            command.args(args);
            command
        };
        assert!(run_git(run(&["init"]), 4096).await.unwrap().0);
        fs::write(workspace.join("staged.txt"), "indexed-v1\n").unwrap();
        assert!(run_git(run(&["add", "staged.txt"]), 4096).await.unwrap().0);
        fs::write(workspace.join("staged.txt"), "indexed-v1\nunstaged-v2\n").unwrap();
        fs::write(workspace.join("untracked.txt"), "only-on-disk\n").unwrap();

        let git = ReviewGit::open(workspace.clone()).await.unwrap().unwrap();
        let combined_diff = git
            .file_diff("staged.txt", WorkingTreeDiffScope::Combined, false, None)
            .await
            .unwrap();
        assert!(combined_diff.diff.contains("+indexed-v1"));
        assert!(!combined_diff.diff.contains("+unstaged-v2"));

        let staged_contents = git
            .diff_file_contents("staged.txt", None, WorkingTreeDiffScope::Combined)
            .await
            .unwrap();
        assert_eq!(staged_contents.old_text, None);
        assert_eq!(staged_contents.new_text.as_deref(), Some("indexed-v1\n"));
        assert_eq!(staged_contents.old_label, "HEAD");
        assert_eq!(staged_contents.new_label, "Index");

        let untracked_contents = git
            .diff_file_contents("untracked.txt", None, WorkingTreeDiffScope::Combined)
            .await
            .unwrap();
        assert_eq!(untracked_contents.old_text, None);
        assert_eq!(
            untracked_contents.new_text.as_deref(),
            Some("only-on-disk\n")
        );
        assert_eq!(untracked_contents.new_label, "Working Tree");
    }

    #[tokio::test]
    async fn worktree_file_diff_honors_context_lines_and_clamps_range() {
        use acr_core::review::WorkingTreeDiffScope;
        let temp = Scratch::new().unwrap();
        let workspace = temp.0.join("repo");
        fs::create_dir(&workspace).unwrap();
        let exe = git_binary().unwrap();
        let run = |args: &[&str]| {
            let mut command = git_command(&exe, &workspace);
            command.args(args);
            command
        };
        assert!(run_git(run(&["init"]), 4096).await.unwrap().0);
        assert!(run_git(run(&["config", "user.email", "t@example.com"]), 4096)
            .await
            .unwrap()
            .0);
        assert!(run_git(run(&["config", "user.name", "Test"]), 4096)
            .await
            .unwrap()
            .0);

        let make_lines = |middle: &str| {
            let mut out = String::new();
            for i in 1..=50 {
                if i == 25 {
                    out.push_str(middle);
                } else {
                    out.push_str(&format!("line-{i:02}\n"));
                }
            }
            out
        };
        fs::write(workspace.join("ctx.txt"), make_lines("line-25-old\n")).unwrap();
        assert!(run_git(run(&["add", "ctx.txt"]), 4096).await.unwrap().0);
        assert!(run_git(run(&["commit", "-m", "init"]), 4096)
            .await
            .unwrap()
            .0);
        fs::write(workspace.join("ctx.txt"), make_lines("line-25-new\n")).unwrap();

        let git = ReviewGit::open(workspace.clone()).await.unwrap().unwrap();
        let count_context = |diff: &str| -> usize {
            diff.lines()
                .skip_while(|line| !line.starts_with("@@"))
                .skip(1)
                .filter(|line| line.starts_with(' '))
                .count()
        };

        for scope in [WorkingTreeDiffScope::Unstaged, WorkingTreeDiffScope::Combined] {
            let d0 = git.file_diff("ctx.txt", scope, false, Some(0)).await.unwrap();
            let d_default = git.file_diff("ctx.txt", scope, false, None).await.unwrap();
            let d10 = git.file_diff("ctx.txt", scope, false, Some(10)).await.unwrap();
            let d_clamped = git.file_diff("ctx.txt", scope, false, Some(99)).await.unwrap();
            assert_eq!(count_context(&d0.diff), 0);
            assert_eq!(count_context(&d_default.diff), 6); // 3 before + 3 after
            assert_eq!(count_context(&d10.diff), 20); // 10 before + 10 after
            assert_eq!(count_context(&d_clamped.diff), 40); // clamped to 20 before + 20 after
        }

        assert!(run_git(run(&["add", "ctx.txt"]), 4096).await.unwrap().0);
        let git = ReviewGit::open(workspace.clone()).await.unwrap().unwrap();
        let staged_0 = git
            .file_diff("ctx.txt", WorkingTreeDiffScope::Staged, false, Some(0))
            .await
            .unwrap();
        let staged_def = git
            .file_diff("ctx.txt", WorkingTreeDiffScope::Staged, false, None)
            .await
            .unwrap();
        let staged_10 = git
            .file_diff("ctx.txt", WorkingTreeDiffScope::Staged, false, Some(10))
            .await
            .unwrap();
        assert_eq!(count_context(&staged_0.diff), 0);
        assert_eq!(count_context(&staged_def.diff), 6);
        assert_eq!(count_context(&staged_10.diff), 20);
    }
}
