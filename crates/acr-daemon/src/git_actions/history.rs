//! Read-only commit history for the Changes view: recent commits with branch, remote and tag
//! decorations, the upstream ahead/behind counts, and each commit's changed files and diffs.
//!
//! Every command runs with the restricted read-only settings plus no signature checks, external
//! diff or textconv drivers, colour, lazy fetches, or inherited variables that would point Git at
//! another repository. Output is NUL-delimited and bounded, so commit subjects and paths can hold
//! any character without breaking the parse.

use std::collections::{HashMap, HashSet};

use acr_core::review::{
    DiffFileContents, FileDiff, GitCommitDetail, GitCommitFile, GitCommitHistory,
    GitCommitSummary, GitRefDecoration, GitRefKind, WorkingTreeStatus, FILE_DIFF_LIMIT,
    MAX_DIFF_FILE_CONTENT_BYTES,
};

use super::*;

const HISTORY_TIMEOUT: Duration = Duration::from_secs(15);
const LOG_OUTPUT_LIMIT: usize = 1024 * 1024;
const LIST_OUTPUT_LIMIT: usize = 2 * 1024 * 1024;
const SMALL_OUTPUT_LIMIT: usize = 64 * 1024;
/// Commit files listed for one commit; larger commits are marked truncated.
const COMMIT_FILE_LIMIT: usize = 1000;
/// Above this many outgoing commits the per-commit `onUpstream` flag is not computed.
const OUTGOING_SCAN_LIMIT: u32 = 20_000;
const SUBJECT_CHARS: usize = 300;
const AUTHOR_CHARS: usize = 120;
const REF_NAME_CHARS: usize = 255;
const REFS_PER_COMMIT: usize = 32;
/// `%H %h %P %an %aI %D %s`, NUL-separated, with `tformat:` + `-z` terminating every commit by NUL.
const LOG_FORMAT: &str = "--format=tformat:%H%x00%h%x00%P%x00%an%x00%aI%x00%D%x00%s";
const LOG_FIELDS: usize = 7;

/// Variables that would point Git at another repository, inject configuration, or run programs.
const SCRUBBED_ENV: &[&str] = &[
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
    "GIT_NAMESPACE",
    "GIT_CEILING_DIRECTORIES",
    "GIT_DISCOVERY_ACROSS_FILESYSTEM",
    "GIT_CONFIG",
    "GIT_CONFIG_PARAMETERS",
    "GIT_CONFIG_COUNT",
    "GIT_EXTERNAL_DIFF",
    "GIT_DIFF_OPTS",
    "GIT_PAGER",
    "PAGER",
    "GIT_SSH",
    "GIT_SSH_COMMAND",
    "GIT_ASKPASS",
    "SSH_ASKPASS",
    "GIT_TRACE",
];

fn not_found(message: &str) -> CoreError {
    CoreError::rejected(RejectionCode::NotFound, message)
}

/// A commit id as the UI may send it: 7 to 40 hex digits, or a full 64-digit SHA-256 id.
pub(crate) fn valid_commit_sha(sha: &str) -> bool {
    matches!(sha.len(), 7..=40 | 64) && sha.bytes().all(|b| b.is_ascii_hexdigit())
}

fn full_oid(value: &str) -> bool {
    matches!(value.len(), 40 | 64) && value.bytes().all(|b| b.is_ascii_hexdigit())
}

fn clean_text(raw: &str, limit: usize) -> String {
    raw.chars()
        .filter(|ch| !ch.is_control())
        .take(limit)
        .collect()
}

fn history_command(root: &Path, args: &[&str]) -> CoreResult<tokio::process::Command> {
    let mut command = git_process(root, true)?;
    for key in SCRUBBED_ENV {
        command.env_remove(key);
    }
    command
        .env("GIT_NO_LAZY_FETCH", "1")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .stderr(Stdio::null())
        .args([
            "-c",
            "log.showSignature=false",
            "-c",
            "color.ui=false",
            "-c",
            "core.quotePath=false",
            "-c",
            "i18n.logOutputEncoding=UTF-8",
            "-c",
            "diff.submodule=short",
            "--no-optional-locks",
        ])
        .args(args);
    Ok(command)
}

struct HistoryOutput {
    ok: bool,
    stdout: Vec<u8>,
    /// The output passed the limit; `stdout` holds the first `limit` bytes and Git was stopped.
    truncated: bool,
}

async fn run_history(root: &Path, args: &[&str], limit: usize) -> CoreResult<HistoryOutput> {
    let mut command = history_command(root, args)?;
    tokio::time::timeout(HISTORY_TIMEOUT, async move {
        let mut child = command
            .spawn()
            .map_err(|_| unavailable("Failed to launch Git process"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| unavailable("Missing Git stdout pipe"))?;
        let mut bytes = Vec::new();
        stdout
            .take(limit as u64 + 1)
            .read_to_end(&mut bytes)
            .await
            .map_err(|_| unavailable("Failed to read Git command output"))?;
        if bytes.len() > limit {
            bytes.truncate(limit);
            let _ = child.start_kill();
            let _ = child.wait().await;
            return Ok(HistoryOutput {
                ok: true,
                stdout: bytes,
                truncated: true,
            });
        }
        let status = child
            .wait()
            .await
            .map_err(|_| unavailable("Failed waiting for Git process"))?;
        Ok(HistoryOutput {
            ok: status.success(),
            stdout: bytes,
            truncated: false,
        })
    })
    .await
    .map_err(|_| unavailable("Git command timed out"))?
}

/// The first line of a successful command, or `None` when Git exits non-zero.
async fn query_line(root: &Path, args: &[&str]) -> CoreResult<Option<String>> {
    let output = run_history(root, args, SMALL_OUTPUT_LIMIT).await?;
    if !output.ok || output.truncated {
        return Ok(None);
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let line = text.lines().next().unwrap_or_default().trim().to_owned();
    Ok((!line.is_empty()).then_some(line))
}

/// The repository root Git sees at `folder`, or `None` when the folder is not itself a Git
/// working tree root (the same rule the uncommitted changes list uses).
async fn open_history_repo(folder: PathBuf) -> CoreResult<Option<PathBuf>> {
    let probe = folder.clone();
    let has_marker = tokio::task::spawn_blocking(move || -> CoreResult<bool> {
        let (canonical, _) = validate_local_dir(&probe)?;
        match fs::symlink_metadata(canonical.join(".git")) {
            Ok(_) => Ok(true),
            Err(err) if err.kind() == ErrorKind::NotFound => Ok(false),
            Err(_) => Err(invalid_input("Could not inspect the Git metadata")),
        }
    })
    .await
    .map_err(|_| unavailable("Failed to inspect repository directory"))??;
    if !has_marker {
        return Ok(None);
    }
    let (_, normalized) = validate_git_repo_root(&folder).await?;
    Ok(Some(normalized))
}

/// One parsed `git log` record before decorations are classified.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct RawLogCommit {
    pub sha: String,
    pub short_sha: String,
    pub parents: Vec<String>,
    pub author_name: String,
    pub authored_at: String,
    pub decorations: String,
    pub subject: String,
}

/// Parses `git log -z` output written with [`LOG_FORMAT`]. When `truncated`, the last record may be
/// cut short and is dropped. Misaligned output is an error rather than a guess.
pub(crate) fn parse_log_records(bytes: &[u8], truncated: bool) -> CoreResult<Vec<RawLogCommit>> {
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    let (fields, complete) = if truncated {
        let fields: Vec<&[u8]> = bytes.split(|&b| b == 0).collect();
        let complete = fields.len().saturating_sub(1) / LOG_FIELDS;
        (fields, complete)
    } else {
        let Some(trimmed) = bytes.strip_suffix(b"\0") else {
            return Err(unavailable("Unexpected Git log output"));
        };
        let fields: Vec<&[u8]> = trimmed.split(|&b| b == 0).collect();
        if fields.len() % LOG_FIELDS != 0 {
            return Err(unavailable("Unexpected Git log output"));
        }
        let complete = fields.len() / LOG_FIELDS;
        (fields, complete)
    };
    let text = |field: &[u8]| String::from_utf8_lossy(field).into_owned();
    fields
        .chunks_exact(LOG_FIELDS)
        .take(complete)
        .map(|record| {
            let sha = text(record[0]);
            let short_sha = text(record[1]);
            let parents: Vec<String> = text(record[2])
                .split_ascii_whitespace()
                .map(str::to_owned)
                .collect();
            if !full_oid(&sha)
                || !valid_commit_sha(&short_sha)
                || !parents.iter().all(|parent| full_oid(parent))
            {
                return Err(unavailable("Unexpected Git log output"));
            }
            Ok(RawLogCommit {
                sha,
                short_sha,
                parents,
                author_name: clean_text(&text(record[3]), AUTHOR_CHARS),
                authored_at: clean_text(&text(record[4]), 64),
                decorations: text(record[5]),
                subject: clean_text(&text(record[6]), SUBJECT_CHARS),
            })
        })
        .collect()
}

fn ref_name(raw: &str) -> Option<String> {
    (!raw.is_empty()
        && raw.len() <= REF_NAME_CHARS
        && !raw.chars().any(|ch| ch.is_control() || ch.is_whitespace()))
    .then(|| raw.to_owned())
}

/// Classifies a `%D` list written with `--decorate=full`, such as
/// `HEAD -> refs/heads/main, refs/remotes/origin/main, tag: refs/tags/v0.1.1`.
/// `upstream` is the current branch's upstream as a full ref name. Remote `HEAD` aliases, stashes,
/// notes and other namespaces are left out.
pub(crate) fn parse_decorations(raw: &str, upstream: Option<&str>) -> Vec<GitRefDecoration> {
    let mut refs = Vec::new();
    for item in raw
        .split(", ")
        .map(str::trim)
        .filter(|item| !item.is_empty())
    {
        let decoration = if item == "HEAD" {
            Some(GitRefDecoration {
                kind: GitRefKind::Head,
                name: "HEAD".to_owned(),
                is_current: true,
            })
        } else if let Some(target) = item.strip_prefix("HEAD -> ") {
            target
                .strip_prefix("refs/heads/")
                .and_then(ref_name)
                .map(|name| GitRefDecoration {
                    kind: GitRefKind::Local,
                    name,
                    is_current: true,
                })
        } else if let Some(tag) = item.strip_prefix("tag: ") {
            tag.strip_prefix("refs/tags/")
                .and_then(ref_name)
                .map(|name| GitRefDecoration {
                    kind: GitRefKind::Tag,
                    name,
                    is_current: false,
                })
        } else if let Some(local) = item.strip_prefix("refs/heads/") {
            ref_name(local).map(|name| GitRefDecoration {
                kind: GitRefKind::Local,
                name,
                is_current: false,
            })
        } else if let Some(remote) = item.strip_prefix("refs/remotes/") {
            (!remote.ends_with("/HEAD"))
                .then(|| ref_name(remote))
                .flatten()
                .map(|name| GitRefDecoration {
                    kind: GitRefKind::Remote,
                    name,
                    is_current: upstream == Some(item),
                })
        } else {
            None
        };
        if let Some(decoration) = decoration {
            refs.push(decoration);
        }
        if refs.len() >= REFS_PER_COMMIT {
            break;
        }
    }
    refs
}

/// `git rev-list --left-right --count upstream...HEAD` prints `behind<TAB>ahead`.
pub(crate) fn parse_left_right_count(line: &str) -> Option<(u32, u32)> {
    let mut parts = line.split_ascii_whitespace();
    let behind = parts.next()?.parse().ok()?;
    let ahead = parts.next()?.parse().ok()?;
    parts.next().is_none().then_some((ahead, behind))
}

/// A short display name for a full upstream ref: `origin/main`, or `main` for a local upstream.
fn upstream_display(full: &str) -> Option<String> {
    full.strip_prefix("refs/remotes/")
        .or_else(|| full.strip_prefix("refs/heads/"))
        .and_then(ref_name)
}

pub(crate) async fn list_git_commits(
    folder: PathBuf,
    skip: u32,
    limit: u32,
) -> CoreResult<GitCommitHistory> {
    let Some(root) = open_history_repo(folder).await? else {
        return Ok(GitCommitHistory::default());
    };
    let (branch_ref, head, upstream_ref) = tokio::try_join!(
        query_line(&root, &["symbolic-ref", "--quiet", "HEAD"]),
        query_line(
            &root,
            &["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]
        ),
        query_line(&root, &["rev-parse", "--symbolic-full-name", "@{upstream}"]),
    )?;
    let branch = branch_ref
        .as_deref()
        .and_then(|full| full.strip_prefix("refs/heads/"))
        .and_then(ref_name);
    let upstream_ref = upstream_ref.filter(|full| {
        (full.starts_with("refs/remotes/") || full.starts_with("refs/heads/"))
            && ref_name(full).is_some()
    });
    let mut history = GitCommitHistory {
        git: true,
        branch,
        upstream: upstream_ref.as_deref().and_then(upstream_display),
        ..GitCommitHistory::default()
    };
    let Some(head) = head.filter(|oid| full_oid(oid)) else {
        // An unborn branch: no commits yet.
        return Ok(history);
    };
    history.head_sha = Some(head.clone());

    let skip_arg = format!("--skip={skip}");
    let max_arg = format!("--max-count={}", limit.saturating_add(1));
    let log_args = [
        "log",
        "--no-show-signature",
        "--no-color",
        "--encoding=UTF-8",
        "--decorate=full",
        "--abbrev=7",
        "-z",
        LOG_FORMAT,
        skip_arg.as_str(),
        max_arg.as_str(),
        head.as_str(),
        "--",
    ];
    let range = upstream_ref.as_deref().map(|up| format!("{up}...{head}"));
    let counts = async {
        match &range {
            Some(range) => {
                query_line(
                    &root,
                    &["rev-list", "--left-right", "--count", range.as_str(), "--"],
                )
                .await
            }
            None => Ok(None),
        }
    };
    let (log, counts) = tokio::try_join!(run_history(&root, &log_args, LOG_OUTPUT_LIMIT), counts)?;
    if !log.ok {
        return Err(unavailable("Failed to read the Git commit history"));
    }
    let mut records = parse_log_records(&log.stdout, log.truncated)?;
    let parsed_counts = counts.as_deref().and_then(parse_left_right_count);
    if let Some((ahead, behind)) = parsed_counts {
        history.ahead = ahead;
        history.behind = behind;
    }

    // Outgoing commits are the ones HEAD has and the upstream lacks.
    let outgoing: Option<HashSet<String>> = match (upstream_ref.as_deref(), parsed_counts) {
        (Some(_), Some((0, _))) => Some(HashSet::new()),
        (Some(up), Some((ahead, _))) if ahead <= OUTGOING_SCAN_LIMIT => {
            let range = format!("{up}..{head}");
            let max = format!("--max-count={OUTGOING_SCAN_LIMIT}");
            let scan =
                run_history(&root, &["rev-list", &max, &range, "--"], LIST_OUTPUT_LIMIT).await?;
            (scan.ok && !scan.truncated).then(|| {
                String::from_utf8_lossy(&scan.stdout)
                    .lines()
                    .map(str::trim)
                    .filter(|line| full_oid(line))
                    .map(str::to_owned)
                    .collect()
            })
        }
        _ => None,
    };

    let limit = limit as usize;
    history.has_more = records.len() > limit || (log.truncated && !records.is_empty());
    records.truncate(limit);
    history.commits = records
        .into_iter()
        .map(|record| GitCommitSummary {
            is_head: record.sha == head,
            on_upstream: outgoing
                .as_ref()
                .map(|outgoing| !outgoing.contains(&record.sha)),
            refs: parse_decorations(&record.decorations, upstream_ref.as_deref()),
            sha: record.sha,
            short_sha: record.short_sha,
            parents: record.parents,
            subject: record.subject,
            author_name: record.author_name,
            authored_at: record.authored_at,
        })
        .collect();
    Ok(history)
}

/// Resolves a commit id to its full id and parents; unknown or ambiguous ids are `NotFound`.
async fn resolve_commit(root: &Path, sha: &str) -> CoreResult<(String, Vec<String>)> {
    if !valid_commit_sha(sha) {
        return Err(invalid_input(
            "Commit id must be 7 to 40 hexadecimal digits",
        ));
    }
    let spec = format!("{sha}^{{commit}}");
    let line = query_line(
        root,
        &["rev-list", "--parents", "--max-count=1", &spec, "--"],
    )
    .await?
    .ok_or_else(|| not_found("No commit with that id"))?;
    let mut ids = line.split_ascii_whitespace().map(str::to_owned);
    let full = ids
        .next()
        .filter(|id| full_oid(id))
        .ok_or_else(|| not_found("No commit with that id"))?;
    let parents: Vec<String> = ids.collect();
    if !parents.iter().all(|parent| full_oid(parent)) {
        return Err(unavailable("Unexpected Git output"));
    }
    Ok((full, parents))
}

/// `git diff-tree` between the first parent (or the empty tree) and the commit.
fn diff_tree_args<'a>(sha: &'a str, parents: &'a [String], extra: &[&'a str]) -> Vec<&'a str> {
    let mut args = vec![
        "diff-tree",
        "-r",
        "--no-commit-id",
        "--find-renames",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
    ];
    args.extend_from_slice(extra);
    match parents.first() {
        Some(parent) => args.extend([parent.as_str(), sha]),
        None => args.extend(["--root", sha]),
    }
    args
}

fn commit_status(code: &[u8]) -> Option<WorkingTreeStatus> {
    Some(match code.first()? {
        b'A' | b'C' => WorkingTreeStatus::Added,
        b'D' => WorkingTreeStatus::Deleted,
        b'R' => WorkingTreeStatus::Renamed,
        b'M' | b'T' | b'X' | b'U' => WorkingTreeStatus::Modified,
        _ => return None,
    })
}

/// Parses `git diff-tree --name-status -z`: `M\0path\0` or `R087\0old\0new\0`. A cut-short tail
/// (when `truncated`) is dropped.
pub(crate) fn parse_name_status(bytes: &[u8], truncated: bool) -> Vec<GitCommitFile> {
    let mut fields: Vec<&[u8]> = bytes.split(|&b| b == 0).collect();
    if truncated || fields.last().is_some_and(|last| last.is_empty()) {
        fields.pop();
    }
    let text = |field: &[u8]| String::from_utf8_lossy(field).into_owned();
    let mut files = Vec::new();
    let mut index = 0;
    while index < fields.len() {
        let code = fields[index];
        let Some(status) = commit_status(code) else {
            break;
        };
        let paired = matches!(code.first(), Some(b'R' | b'C'));
        let needed = if paired { 3 } else { 2 };
        if index + needed > fields.len() {
            break;
        }
        let (old_path, path) = if paired {
            (Some(text(fields[index + 1])), text(fields[index + 2]))
        } else {
            (None, text(fields[index + 1]))
        };
        files.push(GitCommitFile {
            path,
            old_path: old_path.filter(|_| status == WorkingTreeStatus::Renamed),
            status,
            additions: 0,
            deletions: 0,
            binary: false,
        });
        index += needed;
    }
    files
}

/// Parses `git diff-tree --numstat -z` into `path -> (additions, deletions, binary)`.
/// Renames are `a\td\t\0old\0new\0`; binary files report `-\t-`.
pub(crate) fn parse_numstat(bytes: &[u8]) -> HashMap<String, (u64, u64, bool)> {
    let mut stats = HashMap::new();
    let mut fields = bytes.split(|&b| b == 0);
    while let Some(field) = fields.next() {
        let line = String::from_utf8_lossy(field);
        let mut parts = line.splitn(3, '\t');
        let (Some(add), Some(del), Some(path)) = (parts.next(), parts.next(), parts.next()) else {
            continue;
        };
        let path = if path.is_empty() {
            let _old = fields.next();
            match fields.next() {
                Some(new) => String::from_utf8_lossy(new).into_owned(),
                None => break,
            }
        } else {
            path.to_owned()
        };
        let binary = add == "-" && del == "-";
        stats.insert(
            path,
            (add.parse().unwrap_or(0), del.parse().unwrap_or(0), binary),
        );
    }
    stats
}

async fn commit_name_status(
    root: &Path,
    sha: &str,
    parents: &[String],
) -> CoreResult<(Vec<GitCommitFile>, bool)> {
    let status_args = diff_tree_args(sha, parents, &["-z", "--name-status"]);
    let status = run_history(root, &status_args, LIST_OUTPUT_LIMIT).await?;
    if !status.ok {
        return Err(unavailable("Failed to list the commit's files"));
    }
    Ok((
        parse_name_status(&status.stdout, status.truncated),
        status.truncated,
    ))
}

async fn commit_files(
    root: &Path,
    sha: &str,
    parents: &[String],
) -> CoreResult<(Vec<GitCommitFile>, bool)> {
    let numstat_args = diff_tree_args(sha, parents, &["-z", "--numstat"]);
    let ((mut files, status_truncated), numstat) = tokio::try_join!(
        commit_name_status(root, sha, parents),
        run_history(root, &numstat_args, LIST_OUTPUT_LIMIT),
    )?;
    let mut truncated = status_truncated || numstat.truncated || !numstat.ok;
    if numstat.ok {
        let stats = parse_numstat(&numstat.stdout);
        for file in &mut files {
            if let Some(&(additions, deletions, binary)) = stats.get(&file.path) {
                file.additions = additions;
                file.deletions = deletions;
                file.binary = binary;
            }
        }
    }
    if files.len() > COMMIT_FILE_LIMIT {
        files.truncate(COMMIT_FILE_LIMIT);
        truncated = true;
    }
    Ok((files, truncated))
}

pub(crate) async fn git_commit_detail(folder: PathBuf, sha: &str) -> CoreResult<GitCommitDetail> {
    if !valid_commit_sha(sha) {
        return Err(invalid_input(
            "Commit id must be 7 to 40 hexadecimal digits",
        ));
    }
    let root = open_history_repo(folder)
        .await?
        .ok_or_else(|| not_found("This folder isn't a Git repository"))?;
    let (sha, parents) = resolve_commit(&root, sha).await?;
    let (files, truncated) = commit_files(&root, &sha, &parents).await?;
    Ok(GitCommitDetail {
        sha,
        parents,
        files,
        truncated,
    })
}

pub(crate) async fn git_commit_file_diff(
    folder: PathBuf,
    sha: &str,
    path: &str,
    ignore_whitespace: bool,
    context_lines: Option<u32>,
) -> CoreResult<FileDiff> {
    if !valid_commit_sha(sha) {
        return Err(invalid_input(
            "Commit id must be 7 to 40 hexadecimal digits",
        ));
    }
    path_segments(path)?;
    let root = open_history_repo(folder)
        .await?
        .ok_or_else(|| not_found("This folder isn't a Git repository"))?;
    let (sha, parents) = resolve_commit(&root, sha).await?;
    // Only a path the commit itself changed may be diffed.
    let (files, _) = commit_name_status(&root, &sha, &parents).await?;
    let file = files
        .into_iter()
        .find(|file| file.path == path)
        .ok_or_else(|| not_found("No change for that file in this commit"))?;
    let unified_arg = format!(
        "--unified={}",
        acr_core::review::effective_diff_context_lines(context_lines)
    );
    let mut extra = vec![
        "--patch",
        unified_arg.as_str(),
        "--src-prefix=a/",
        "--dst-prefix=b/",
    ];
    if ignore_whitespace {
        extra.push("-w");
    }
    let mut args = diff_tree_args(&sha, &parents, &extra);
    args.push("--");
    args.push(&file.path);
    if let Some(old_path) = &file.old_path {
        args.push(old_path);
    }
    let output = run_history(&root, &args, FILE_DIFF_LIMIT).await?;
    if !output.ok {
        return Err(unavailable("Failed to read the commit's diff"));
    }
    let mut diff = FileDiff::bound(
        String::from_utf8_lossy(&output.stdout).into_owned(),
        FILE_DIFF_LIMIT,
    );
    diff.truncated |= output.truncated;
    Ok(diff)
}

async fn read_commit_blob(
    root: &Path,
    rev: &str,
    path: &str,
) -> CoreResult<crate::review::BoundedBlob> {
    use crate::review::{is_binary_bytes, BoundedBlob};
    let spec = format!("{rev}:{path}");
    let output = run_history(
        root,
        &["cat-file", "blob", &spec],
        MAX_DIFF_FILE_CONTENT_BYTES,
    )
    .await?;
    if output.truncated {
        return Ok(BoundedBlob::Truncated {
            binary: is_binary_bytes(&output.stdout),
        });
    }
    if !output.ok {
        return Ok(BoundedBlob::Missing);
    }
    Ok(BoundedBlob::Bytes(output.stdout))
}

pub(crate) async fn git_commit_diff_file_contents(
    folder: PathBuf,
    sha: &str,
    path: &str,
    old_path: Option<&str>,
) -> CoreResult<DiffFileContents> {
    use crate::review::{finalize_diff_file_contents, BoundedBlob};
    if !valid_commit_sha(sha) {
        return Err(invalid_input(
            "Commit id must be 7 to 40 hexadecimal digits",
        ));
    }
    path_segments(path)?;
    if let Some(old) = old_path {
        path_segments(old)?;
    }
    let root = open_history_repo(folder)
        .await?
        .ok_or_else(|| not_found("This folder isn't a Git repository"))?;
    let (full_sha, parents) = resolve_commit(&root, sha).await?;
    let old_label = parents
        .first()
        .map(|parent| parent.chars().take(7).collect())
        .unwrap_or_default();
    let new_label: String = full_sha.chars().take(7).collect();
    let old = match parents.first() {
        Some(parent) => read_commit_blob(&root, parent, old_path.unwrap_or(path)).await?,
        None => BoundedBlob::Missing,
    };
    let new = read_commit_blob(&root, &full_sha, path).await?;
    Ok(finalize_diff_file_contents(old, new, old_label, new_label))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::repository_inspection::Scratch;

    #[test]
    fn log_parser_keeps_subjects_with_delimiter_like_characters_intact() {
        let sha_a = "a".repeat(40);
        let sha_b = "b".repeat(40);
        let mut bytes = Vec::new();
        for field in [
            sha_a.as_str(),
            "aaaaaaa",
            sha_b.as_str(),
            "Ada \"Quotes\" O'Neil",
            "2026-12-18T10:00:00+08:00",
            "HEAD -> refs/heads/main, refs/remotes/origin/main, tag: refs/tags/v0.1.1",
            "fix: a | b, \"c\" ; d\t\x1e e -> f",
        ] {
            bytes.extend_from_slice(field.as_bytes());
            bytes.push(0);
        }
        for field in [
            sha_b.as_str(),
            "bbbbbbbbb",
            "",
            "Root",
            "2026-12-17T10:00:00Z",
            "",
            "",
        ] {
            bytes.extend_from_slice(field.as_bytes());
            bytes.push(0);
        }
        let records = parse_log_records(&bytes, false).unwrap();
        assert_eq!(records.len(), 2);
        assert_eq!(records[0].sha, sha_a);
        assert_eq!(records[0].parents, vec![sha_b.clone()]);
        assert_eq!(records[0].author_name, "Ada \"Quotes\" O'Neil");
        // Control characters are dropped; everything else, pipes and quotes included, stays.
        assert_eq!(records[0].subject, "fix: a | b, \"c\" ; d e -> f");
        assert!(records[1].parents.is_empty());
        assert_eq!(records[1].short_sha, "bbbbbbbbb");
        assert_eq!(records[1].subject, "");

        // Missing trailing NUL or misaligned output is rejected when not truncated.
        assert!(parse_log_records(&bytes[..bytes.len() - 1], false).is_err());
        assert!(parse_log_records(&bytes[..bytes.len() - 20], false).is_err());
        // A cut-short stream keeps only whole NUL-terminated records.
        assert_eq!(
            parse_log_records(&bytes[..bytes.len() - 5], true)
                .unwrap()
                .len(),
            1
        );
        let mut bad = bytes.clone();
        bad[0] = b'z';
        assert!(parse_log_records(&bad, false).is_err());
        assert!(parse_log_records(b"", false).unwrap().is_empty());
    }

    #[test]
    fn decorations_classify_head_local_remote_and_tags() {
        let refs = parse_decorations(
            "HEAD -> refs/heads/main, refs/remotes/origin/main, refs/remotes/origin/HEAD, tag: refs/tags/v0.1.1, refs/heads/feat/x, refs/stash, refs/remotes/fork/main",
            Some("refs/remotes/origin/main"),
        );
        let expected = [
            (GitRefKind::Local, "main", true),
            (GitRefKind::Remote, "origin/main", true),
            (GitRefKind::Tag, "v0.1.1", false),
            (GitRefKind::Local, "feat/x", false),
            (GitRefKind::Remote, "fork/main", false),
        ];
        assert_eq!(refs.len(), expected.len());
        for (actual, (kind, name, current)) in refs.iter().zip(expected) {
            assert_eq!(
                (actual.kind, actual.name.as_str(), actual.is_current),
                (kind, name, current)
            );
        }

        let detached = parse_decorations("HEAD, tag: refs/tags/v2, refs/heads/main", None);
        assert_eq!(detached[0].kind, GitRefKind::Head);
        assert_eq!(detached[0].name, "HEAD");
        assert!(detached[0].is_current);
        assert_eq!(detached[1].kind, GitRefKind::Tag);
        assert!(!detached[2].is_current);
        assert!(parse_decorations("", None).is_empty());
    }

    #[test]
    fn sha_validation_and_count_parsing_are_strict() {
        assert!(valid_commit_sha("abc1234"));
        assert!(valid_commit_sha(&"A".repeat(40)));
        assert!(valid_commit_sha(&"f".repeat(64)));
        for bad in [
            "abc123",
            "--all",
            "HEAD",
            "abc1234~1",
            "abc1234^{tree}",
            "g234567",
            "",
        ] {
            assert!(!valid_commit_sha(bad), "{bad}");
        }
        assert!(!valid_commit_sha(&"a".repeat(41)));
        assert_eq!(parse_left_right_count("1\t2"), Some((2, 1)));
        assert_eq!(parse_left_right_count("1"), None);
        assert_eq!(parse_left_right_count("1 2 3"), None);
    }

    #[test]
    fn name_status_and_numstat_parse_renames_and_binaries() {
        let status = b"M\0src/a.ts\0R087\0old name.ts\0new name.ts\0A\0img.png\0D\0gone.txt\0";
        let files = parse_name_status(status, false);
        assert_eq!(files.len(), 4);
        assert_eq!(files[1].status, WorkingTreeStatus::Renamed);
        assert_eq!(files[1].old_path.as_deref(), Some("old name.ts"));
        assert_eq!(files[1].path, "new name.ts");
        assert_eq!(files[3].status, WorkingTreeStatus::Deleted);
        // A cut-short tail is dropped.
        assert_eq!(
            parse_name_status(&status[..status.len() - 4], true).len(),
            3
        );

        let stats =
            parse_numstat(b"3\t1\tsrc/a.ts\x002\t2\t\0old name.ts\0new name.ts\0-\t-\timg.png\0");
        assert_eq!(stats["src/a.ts"], (3, 1, false));
        assert_eq!(stats["new name.ts"], (2, 2, false));
        assert_eq!(stats["img.png"], (0, 0, true));
    }

    async fn git(repo: &Path, args: &[&str]) -> String {
        let (code, stdout, stderr) = exec_git_with_code(repo, args, git_timeout())
            .await
            .unwrap();
        assert_eq!(code, Some(0), "{args:?}: {stderr}");
        stdout.trim().to_owned()
    }

    async fn init_repo(scratch: &Scratch, name: &str) -> PathBuf {
        let repo = scratch.path().join(name);
        fs::create_dir(&repo).unwrap();
        let repo = normalize_windows_verbatim_prefix(&fs::canonicalize(&repo).unwrap()).unwrap();
        git(&repo, &["init", "--initial-branch=main"]).await;
        for (key, value) in [
            ("user.name", "Test User"),
            ("user.email", "test@example.com"),
            ("core.autocrlf", "false"),
        ] {
            git(&repo, &["config", "--local", key, value]).await;
        }
        repo
    }

    async fn commit_file(repo: &Path, path: &str, content: &str, message: &str) -> String {
        fs::write(repo.join(path), content).unwrap();
        git(repo, &["add", "--", path]).await;
        git(repo, &["commit", "-m", message]).await;
        git(repo, &["rev-parse", "HEAD"]).await
    }

    #[tokio::test]
    async fn non_git_and_unborn_folders_return_clean_empty_histories() {
        let scratch = Scratch::new().unwrap();
        let plain = scratch.path().join("plain");
        fs::create_dir(&plain).unwrap();
        let history = list_git_commits(plain.clone(), 0, 30).await.unwrap();
        assert_eq!(history, GitCommitHistory::default());
        assert!(!history.git);
        assert_eq!(
            git_commit_detail(plain, "abcdef1")
                .await
                .unwrap_err()
                .to_wire_rejection()
                .code,
            RejectionCode::NotFound
        );

        let repo = init_repo(&scratch, "unborn").await;
        let history = list_git_commits(repo, 0, 30).await.unwrap();
        assert!(history.git);
        assert_eq!(history.branch.as_deref(), Some("main"));
        assert!(history.commits.is_empty());
        assert!(!history.has_more);
        assert_eq!((history.ahead, history.behind), (0, 0));
    }

    #[tokio::test]
    async fn history_reports_refs_upstream_counts_pagination_and_commit_diffs() {
        let scratch = Scratch::new().unwrap();
        let repo = init_repo(&scratch, "repo").await;
        let remote = scratch.path().join("origin.git");
        git(
            &repo,
            &[
                "init",
                "--bare",
                "--initial-branch=main",
                remote.to_str().unwrap(),
            ],
        )
        .await;
        git(
            &repo,
            &["remote", "add", "origin", remote.to_str().unwrap()],
        )
        .await;

        let first = commit_file(&repo, "a.txt", "one\n", "first").await;
        fs::write(repo.join("b.txt"), "bee\n").unwrap();
        git(&repo, &["add", "--", "b.txt"]).await;
        let second = commit_file(
            &repo,
            "a.txt",
            "one\ntwo\n",
            "second | \"quoted\" -> subject",
        )
        .await;
        git(&repo, &["tag", "v0.1.1"]).await;
        git(&repo, &["push", "--quiet", "origin", "main"]).await;
        git(&repo, &["branch", "--set-upstream-to=origin/main"]).await;
        git(&repo, &["mv", "a.txt", "renamed.txt"]).await;
        git(&repo, &["commit", "-m", "rename"]).await;
        let fourth = commit_file(&repo, "c.bin", "\0\x01binary", "add binary").await;

        // Move the remote ahead by one commit through a second clone.
        let other = scratch.path().join("other");
        git(
            &repo,
            &[
                "clone",
                "--quiet",
                remote.to_str().unwrap(),
                other.to_str().unwrap(),
            ],
        )
        .await;
        let other = normalize_windows_verbatim_prefix(&fs::canonicalize(&other).unwrap()).unwrap();
        git(&other, &["config", "--local", "user.name", "Other"]).await;
        git(
            &other,
            &["config", "--local", "user.email", "other@example.com"],
        )
        .await;
        commit_file(&other, "remote.txt", "r\n", "remote only").await;
        git(&other, &["push", "--quiet", "origin", "main"]).await;
        git(&repo, &["fetch", "--quiet", "origin"]).await;

        let history = list_git_commits(repo.clone(), 0, 2).await.unwrap();
        assert!(history.git);
        assert_eq!(history.branch.as_deref(), Some("main"));
        assert_eq!(history.upstream.as_deref(), Some("origin/main"));
        assert_eq!((history.ahead, history.behind), (2, 1));
        assert_eq!(history.commits.len(), 2);
        assert!(history.has_more);
        let head = &history.commits[0];
        assert_eq!(history.head_sha.as_deref(), Some(fourth.as_str()));
        assert_eq!(head.sha, fourth);
        assert!(head.is_head);
        assert_eq!(head.on_upstream, Some(false));
        assert_eq!(head.subject, "add binary");
        assert_eq!(head.author_name, "Test User");
        assert!(head.authored_at.contains('T'));
        assert!(head
            .refs
            .iter()
            .any(|r| r.kind == GitRefKind::Local && r.name == "main" && r.is_current));
        assert!(!history.commits[1].is_head);

        let page = list_git_commits(repo.clone(), 2, 2).await.unwrap();
        assert_eq!(page.commits.len(), 2);
        assert!(!page.has_more);
        let pushed = &page.commits[0];
        assert_eq!(pushed.sha, second);
        assert_eq!(pushed.subject, "second | \"quoted\" -> subject");
        assert_eq!(pushed.on_upstream, Some(true));
        assert!(pushed
            .refs
            .iter()
            .any(|r| r.kind == GitRefKind::Tag && r.name == "v0.1.1"));
        assert!(!pushed.refs.iter().any(|r| r.kind == GitRefKind::Remote));
        assert_eq!(page.commits[1].sha, first);
        assert!(page.commits[1].parents.is_empty());

        // The fetched remote tip is not on HEAD, so `origin/main` decorates nothing here; after a
        // merge it decorates its commit and is marked as the current upstream.
        git(&repo, &["merge", "--no-edit", "--quiet", "origin/main"]).await;
        let merged = list_git_commits(repo.clone(), 0, 100).await.unwrap();
        assert_eq!((merged.ahead, merged.behind), (3, 0));
        assert_eq!(merged.commits[0].parents.len(), 2);
        let remote_tip = merged
            .commits
            .iter()
            .find(|c| c.subject == "remote only")
            .unwrap();
        assert_eq!(remote_tip.on_upstream, Some(true));
        assert!(remote_tip
            .refs
            .iter()
            .any(|r| r.kind == GitRefKind::Remote && r.name == "origin/main" && r.is_current));

        // Commit details: renames, binaries and root commits, with diffs only for changed paths.
        let rename = merged
            .commits
            .iter()
            .find(|c| c.subject == "rename")
            .unwrap();
        let detail = git_commit_detail(repo.clone(), &rename.short_sha)
            .await
            .unwrap();
        assert_eq!(detail.sha, rename.sha);
        assert_eq!(detail.files.len(), 1);
        assert_eq!(detail.files[0].status, WorkingTreeStatus::Renamed);
        assert_eq!(detail.files[0].old_path.as_deref(), Some("a.txt"));
        let binary = git_commit_detail(repo.clone(), &fourth).await.unwrap();
        assert!(binary.files[0].binary);
        let root = git_commit_detail(repo.clone(), &first).await.unwrap();
        assert!(root.parents.is_empty());
        assert_eq!(root.files[0].status, WorkingTreeStatus::Added);
        assert_eq!((root.files[0].additions, root.files[0].deletions), (1, 0));

        let diff = git_commit_file_diff(repo.clone(), &second, "a.txt", false, None)
            .await
            .unwrap();
        assert!(diff.diff.contains("diff --git a/a.txt b/a.txt"));
        assert!(diff.diff.contains("+two"));
        assert!(!diff.diff.contains("b.txt"));
        let root_diff = git_commit_file_diff(repo.clone(), &first, "a.txt", false, None)
            .await
            .unwrap();
        assert!(root_diff.diff.contains("+one"));

        // Commit diff file contents: normal commit, root commit, rename, binary.
        let second_contents = git_commit_diff_file_contents(repo.clone(), &second, "a.txt", None)
            .await
            .unwrap();
        assert_eq!(second_contents.old_label, &first[..7]);
        assert_eq!(second_contents.new_label, &second[..7]);
        assert_eq!(second_contents.old_text.as_deref(), Some("one\n"));
        assert_eq!(second_contents.new_text.as_deref(), Some("one\ntwo\n"));
        assert!(!second_contents.is_binary);

        let root_contents = git_commit_diff_file_contents(repo.clone(), &first, "a.txt", None)
            .await
            .unwrap();
        assert_eq!(root_contents.old_label, "");
        assert_eq!(root_contents.new_label, &first[..7]);
        assert_eq!(root_contents.old_text, None);
        assert_eq!(root_contents.new_text.as_deref(), Some("one\n"));

        let rename_contents = git_commit_diff_file_contents(
            repo.clone(),
            &rename.sha,
            &detail.files[0].path,
            detail.files[0].old_path.as_deref(),
        )
        .await
        .unwrap();
        assert_eq!(rename_contents.old_text.as_deref(), Some("one\ntwo\n"));
        assert!(rename_contents.new_text.is_some());

        let binary_contents = git_commit_diff_file_contents(repo.clone(), &fourth, "c.bin", None)
            .await
            .unwrap();
        assert!(binary_contents.is_binary);
        assert_eq!(binary_contents.old_text, None);
        assert_eq!(binary_contents.new_text, None);

        let code = |error: CoreError| error.to_wire_rejection().code;
        for bad in ["--all", "HEAD", "abc", "abc1234~1"] {
            assert_eq!(
                code(git_commit_detail(repo.clone(), bad).await.unwrap_err()),
                RejectionCode::InvalidInput,
                "{bad}"
            );
        }
        assert_eq!(
            code(
                git_commit_detail(repo.clone(), "0000000")
                    .await
                    .unwrap_err()
            ),
            RejectionCode::NotFound
        );
        assert_eq!(
            code(
                git_commit_file_diff(repo.clone(), &second, "c.bin", false, None)
                    .await
                    .unwrap_err()
            ),
            RejectionCode::NotFound
        );
        assert!(git_commit_file_diff(repo.clone(), &second, "../a.txt", false, None)
            .await
            .is_err());

        // A detached HEAD has no branch and a `HEAD` badge on its commit.
        git(&repo, &["checkout", "--quiet", "--detach", &second]).await;
        let detached = list_git_commits(repo.clone(), 0, 5).await.unwrap();
        assert_eq!(detached.branch, None);
        assert_eq!(detached.upstream, None);
        assert_eq!((detached.ahead, detached.behind), (0, 0));
        assert!(detached.commits[0].is_head);
        assert!(detached.commits[0]
            .refs
            .iter()
            .any(|r| r.kind == GitRefKind::Head && r.is_current));
        assert!(detached.commits.iter().all(|c| c.on_upstream.is_none()));

        // Empty commit messages and short `core.abbrev` user config still list cleanly.
        git(&repo, &["checkout", "--quiet", "main"]).await;
        git(&repo, &["config", "--local", "core.abbrev", "4"]).await;
        fs::write(repo.join("empty-msg.txt"), "x\n").unwrap();
        git(&repo, &["add", "--", "empty-msg.txt"]).await;
        git(&repo, &["commit", "--allow-empty-message", "-m", ""]).await;
        let empty_msg = list_git_commits(repo.clone(), 0, 5).await.unwrap();
        assert_eq!(empty_msg.commits[0].subject, "");
        assert!(empty_msg.commits[0].short_sha.len() >= 7);
    }

    #[tokio::test]
    async fn a_subfolder_of_a_repository_is_not_treated_as_one() {
        let scratch = Scratch::new().unwrap();
        let repo = init_repo(&scratch, "repo").await;
        commit_file(&repo, "a.txt", "one\n", "first").await;
        let nested = repo.join("nested");
        fs::create_dir(&nested).unwrap();
        let history = list_git_commits(nested, 0, 30).await.unwrap();
        assert!(!history.git);
    }

    #[tokio::test]
    async fn commit_diff_ignore_whitespace_and_truncates_oversized_blobs() {
        let scratch = Scratch::new().unwrap();
        let repo = init_repo(&scratch, "repo").await;
        commit_file(&repo, "ws.txt", "hello world\n", "base").await;
        let ws_sha = commit_file(&repo, "ws.txt", "hello    world   \n", "ws only").await;

        let normal = git_commit_file_diff(repo.clone(), &ws_sha, "ws.txt", false, None)
            .await
            .unwrap();
        assert!(normal.diff.contains("-hello world"));
        let ignored = git_commit_file_diff(repo.clone(), &ws_sha, "ws.txt", true, None)
            .await
            .unwrap();
        assert!(!ignored.diff.contains("-hello world"));

        let huge_body = "a".repeat(MAX_DIFF_FILE_CONTENT_BYTES + 256);
        let huge_sha = commit_file(&repo, "huge.txt", &huge_body, "huge").await;
        let huge_contents = git_commit_diff_file_contents(repo.clone(), &huge_sha, "huge.txt", None)
            .await
            .unwrap();
        assert!(!huge_contents.is_binary);
        assert!(!huge_contents.old_truncated);
        assert!(huge_contents.new_truncated);
        assert_eq!(huge_contents.old_text, None);
        assert_eq!(huge_contents.new_text, None);
    }

    #[tokio::test]
    async fn commit_file_diff_honors_context_lines_and_clamps_range() {
        let scratch = Scratch::new().unwrap();
        let repo = init_repo(&scratch, "repo").await;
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
        commit_file(&repo, "ctx.txt", &make_lines("line-25-old\n"), "base").await;
        let changed_sha =
            commit_file(&repo, "ctx.txt", &make_lines("line-25-new\n"), "edit").await;

        let count_context = |diff: &str| -> usize {
            diff.lines()
                .skip_while(|line| !line.starts_with("@@"))
                .skip(1)
                .filter(|line| line.starts_with(' '))
                .count()
        };

        let d0 = git_commit_file_diff(repo.clone(), &changed_sha, "ctx.txt", false, Some(0))
            .await
            .unwrap();
        let d_default = git_commit_file_diff(repo.clone(), &changed_sha, "ctx.txt", false, None)
            .await
            .unwrap();
        let d10 = git_commit_file_diff(repo.clone(), &changed_sha, "ctx.txt", false, Some(10))
            .await
            .unwrap();
        let d_clamped =
            git_commit_file_diff(repo.clone(), &changed_sha, "ctx.txt", false, Some(99))
                .await
                .unwrap();

        assert_eq!(count_context(&d0.diff), 0);
        assert_eq!(count_context(&d_default.diff), 6);
        assert_eq!(count_context(&d10.diff), 20);
        assert_eq!(count_context(&d_clamped.diff), 40);
    }
}
