//! Host filesystem path completion shared by Tauri IPC and Remote PC (`companion:desktop`).
//!
//! Safety guarantees:
//! - Caps input length (`4096` bytes), directory scans (`4096` entries), and returned matches (`32`).
//! - Rejects control characters, `..` parent traversal segments, and Windows UNC / device prefixes
//!   (`\\`, `//`, `\\?\`, `\\.\`) so path completion never initiates outbound SMB / NTLM traffic.
//! - Refuses to traverse or return symlinks, junctions, or Windows reparse points.

use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};

const MAX_PATH_BYTES: usize = 4096;
const MAX_DIRECTORY_ENTRIES: usize = 4096;
const MAX_COMPLETIONS: usize = 32;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PathCompleteMode {
    #[default]
    Directories,
    Files,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PathCompletionEntry {
    pub path: String,
    pub kind: PathEntryKind,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub is_git_repo: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PathEntryKind {
    Dir,
    File,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostPathCompletionResponse {
    pub separator: String,
    pub home_dir: Option<String>,
    pub entries: Vec<PathCompletionEntry>,
}

fn plain_directory(metadata: &std::fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return false;
        }
    }
    metadata.is_dir() && !metadata.file_type().is_symlink()
}

fn plain_file(metadata: &std::fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return false;
        }
    }
    metadata.is_file() && !metadata.file_type().is_symlink()
}

fn host_home_dir() -> Option<String> {
    #[cfg(windows)]
    let raw = std::env::var_os("USERPROFILE");
    #[cfg(not(windows))]
    let raw = std::env::var_os("HOME");
    let path = PathBuf::from(raw?);
    if !path.is_absolute() {
        return None;
    }
    let meta = std::fs::symlink_metadata(&path).ok()?;
    if !plain_directory(&meta) {
        return None;
    }
    path.to_str().map(ToOwned::to_owned)
}

fn bootstrap_roots() -> Vec<PathCompletionEntry> {
    let mut entries = Vec::new();
    let sep = std::path::MAIN_SEPARATOR;
    if let Some(home) = host_home_dir() {
        let with_sep = if home.ends_with(sep) {
            home
        } else {
            format!("{home}{sep}")
        };
        entries.push(PathCompletionEntry {
            path: with_sep,
            kind: PathEntryKind::Dir,
            is_git_repo: false,
        });
    }
    #[cfg(windows)]
    {
        for letter in b'C'..=b'Z' {
            let root = format!("{}:\\", letter as char);
            if std::fs::symlink_metadata(&root).is_ok_and(|meta| plain_directory(&meta))
                && !entries.iter().any(|e| e.path.eq_ignore_ascii_case(&root))
            {
                entries.push(PathCompletionEntry {
                    path: root,
                    kind: PathEntryKind::Dir,
                    is_git_repo: false,
                });
            }
        }
    }
    #[cfg(not(windows))]
    {
        if !entries.iter().any(|e| e.path == "/") {
            entries.push(PathCompletionEntry {
                path: "/".to_string(),
                kind: PathEntryKind::Dir,
                is_git_repo: false,
            });
        }
    }
    entries.truncate(MAX_COMPLETIONS);
    entries
}

fn normalize_prefix(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Some(String::new());
    }
    if trimmed == "~" || trimmed == "~/" || trimmed == "~\\" {
        let home = host_home_dir()?;
        let sep = std::path::MAIN_SEPARATOR;
        return Some(if home.ends_with(sep) {
            home
        } else {
            format!("{home}{sep}")
        });
    }
    if let Some(rest) = trimmed.strip_prefix("~/").or_else(|| trimmed.strip_prefix("~\\")) {
        let home = host_home_dir()?;
        let sep = std::path::MAIN_SEPARATOR;
        let base = home.trim_end_matches(['/', '\\']);
        return Some(format!("{base}{sep}{rest}"));
    }
    #[cfg(windows)]
    {
        let bytes = trimmed.as_bytes();
        if bytes.len() == 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
            return Some(format!("{trimmed}\\"));
        }
    }
    Some(trimmed.to_string())
}

fn is_blocked_network_or_device_prefix(raw: &str) -> bool {
    let trimmed = raw.trim_start();
    #[cfg(windows)]
    {
        let bytes = trimmed.as_bytes();
        if bytes.len() >= 2
            && matches!(bytes[0], b'\\' | b'/')
            && matches!(bytes[1], b'\\' | b'/')
        {
            return true;
        }
    }
    let _ = trimmed;
    false
}

/// Completes host paths with structured directory/file metadata and empty-prefix root bootstrap.
pub fn complete_rich(prefix: &str, mode: PathCompleteMode) -> HostPathCompletionResponse {
    complete_rich_inner(prefix, mode, None)
}

/// Completes host paths for a Remote PC (`companion:desktop`) principal while filtering out
/// sensitive directories and files covered by the remote host blocklist (including `data_dir`).
pub fn complete_rich_for_remote(
    prefix: &str,
    mode: PathCompleteMode,
    blocked_roots: &[PathBuf],
) -> HostPathCompletionResponse {
    complete_rich_inner(prefix, mode, Some(blocked_roots))
}

fn complete_rich_inner(
    prefix: &str,
    mode: PathCompleteMode,
    remote_blocked_roots: Option<&[PathBuf]>,
) -> HostPathCompletionResponse {
    let separator = std::path::MAIN_SEPARATOR.to_string();
    let home_dir = host_home_dir();
    if prefix.len() > MAX_PATH_BYTES
        || prefix.chars().any(char::is_control)
        || is_blocked_network_or_device_prefix(prefix)
    {
        return HostPathCompletionResponse {
            separator,
            home_dir,
            entries: Vec::new(),
        };
    }
    let Some(normalized) = normalize_prefix(prefix) else {
        return HostPathCompletionResponse {
            separator,
            home_dir,
            entries: Vec::new(),
        };
    };
    if normalized.is_empty() {
        return HostPathCompletionResponse {
            separator,
            home_dir,
            entries: bootstrap_roots(),
        };
    }

    let Some(separator_idx) = normalized.rfind(std::path::is_separator) else {
        return HostPathCompletionResponse {
            separator,
            home_dir,
            entries: Vec::new(),
        };
    };
    let (base, partial) = normalized.split_at(separator_idx + 1);
    let directory: PathBuf = Path::new(base).components().collect();
    if !directory.is_absolute()
        || directory.components().any(|part| match part {
            Component::ParentDir => true,
            #[cfg(windows)]
            Component::Prefix(p) => !matches!(p.kind(), std::path::Prefix::Disk(_)),
            _ => false,
        })
    {
        return HostPathCompletionResponse {
            separator,
            home_dir,
            entries: Vec::new(),
        };
    }
    let ancestors: Vec<_> = directory.ancestors().collect();
    if ancestors.into_iter().rev().any(|path| {
        std::fs::symlink_metadata(path).map_or(true, |metadata| !plain_directory(&metadata))
    }) {
        return HostPathCompletionResponse {
            separator,
            home_dir,
            entries: Vec::new(),
        };
    }
    if let Some(blocked_roots) = remote_blocked_roots {
        let canon_dir = directory.canonicalize().unwrap_or_else(|_| directory.clone());
        if acr_core::artifact_fs::check_remote_host_file_allowed_with_data_dirs(
            &canon_dir,
            blocked_roots,
        )
        .is_err()
        {
            return HostPathCompletionResponse {
                separator,
                home_dir,
                entries: Vec::new(),
            };
        }
    }
    let Ok(read_entries) = std::fs::read_dir(&directory) else {
        return HostPathCompletionResponse {
            separator,
            home_dir,
            entries: Vec::new(),
        };
    };

    let partial_lower = partial.to_lowercase();
    let mut dirs = Vec::new();
    let mut files = Vec::new();
    for entry in read_entries.take(MAX_DIRECTORY_ENTRIES).flatten() {
        let file_name = entry.file_name();
        let Some(name) = file_name.to_str() else {
            continue;
        };
        if !name.to_lowercase().starts_with(&partial_lower)
            || base.len() + name.len() > MAX_PATH_BYTES
            || name.chars().any(char::is_control)
        {
            continue;
        }
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_symlink() {
            continue;
        }
        let full_path = entry.path();
        if let Some(blocked_roots) = remote_blocked_roots {
            if acr_core::artifact_fs::check_remote_host_file_allowed_with_data_dirs(
                &full_path,
                blocked_roots,
            )
            .is_err()
            {
                continue;
            }
        }
        let Ok(meta) = std::fs::symlink_metadata(&full_path) else {
            continue;
        };
        if plain_directory(&meta) {
            let is_git_repo = full_path.join(".git").exists();
            dirs.push(PathCompletionEntry {
                path: format!("{base}{name}"),
                kind: PathEntryKind::Dir,
                is_git_repo,
            });
        } else if mode == PathCompleteMode::Files && plain_file(&meta) {
            files.push(PathCompletionEntry {
                path: format!("{base}{name}"),
                kind: PathEntryKind::File,
                is_git_repo: false,
            });
        }
    }
    dirs.sort_unstable_by(|a, b| a.path.cmp(&b.path));
    files.sort_unstable_by(|a, b| a.path.cmp(&b.path));
    dirs.extend(files);
    dirs.truncate(MAX_COMPLETIONS);
    HostPathCompletionResponse {
        separator,
        home_dir,
        entries: dirs,
    }
}

/// Legacy flat string completion (used by Tauri `complete_local_path` and `RepoPathInput`).
pub fn complete(prefix: &str) -> Vec<String> {
    if prefix.trim().is_empty() {
        return Vec::new();
    }
    complete_rich(prefix, PathCompleteMode::Directories)
        .entries
        .into_iter()
        .map(|entry| entry.path)
        .collect()
}

/// Flat string completion that also supports empty-prefix bootstrap and file mode.
pub fn complete_with_mode(prefix: &str, mode: PathCompleteMode) -> Vec<String> {
    let sep = std::path::MAIN_SEPARATOR;
    complete_rich(prefix, mode)
        .entries
        .into_iter()
        .map(|entry| {
            if mode == PathCompleteMode::Files
                && entry.kind == PathEntryKind::Dir
                && !entry.path.ends_with(sep)
            {
                format!("{}{}", entry.path, sep)
            } else {
                entry.path
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn lists_only_matching_directories_and_caps_results() {
        let root =
            std::env::temp_dir().join(format!("acr-path-completion-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join("repo-alpha").join(".git")).unwrap();
        fs::create_dir(root.join("another-directory")).unwrap();
        fs::write(root.join("repo-file.exe"), "").unwrap();

        let prefix = root.join("repo");
        assert_eq!(
            complete(prefix.to_str().unwrap()),
            vec![root.join("repo-alpha").to_string_lossy().into_owned()]
        );

        let rich_dirs = complete_rich(prefix.to_str().unwrap(), PathCompleteMode::Directories);
        assert_eq!(rich_dirs.entries.len(), 1);
        assert!(rich_dirs.entries[0].is_git_repo);

        let rich_files = complete_rich(prefix.to_str().unwrap(), PathCompleteMode::Files);
        assert_eq!(rich_files.entries.len(), 2);
        assert_eq!(rich_files.entries[0].kind, PathEntryKind::Dir);
        assert_eq!(rich_files.entries[1].kind, PathEntryKind::File);

        for i in 0..40 {
            fs::create_dir(root.join(format!("repo-{i:02}"))).unwrap();
        }
        assert_eq!(complete(prefix.to_str().unwrap()).len(), MAX_COMPLETIONS);
        assert!(complete("relative/prefix").is_empty());
        assert!(complete(&format!("{}/../", root.display())).is_empty());

        let boot = complete_rich("", PathCompleteMode::Directories);
        assert!(!boot.entries.is_empty());

        #[cfg(windows)]
        {
            assert!(complete(r"\\192.0.2.1\share\").is_empty());
            assert!(complete(r"//192.0.2.1/share/").is_empty());
            assert!(complete(r"\/192.0.2.1\share\").is_empty());
            assert!(complete(r"\\?\C:\").is_empty());
            assert!(complete(r"\\.\pipe\").is_empty());
        }

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn skips_directory_links_and_does_not_descend_through_them() {
        let root = std::env::temp_dir().join(format!("acr-path-link-{}", uuid::Uuid::new_v4()));
        let outside = root.join("outside");
        let listing = root.join("listed");
        fs::create_dir_all(outside.join("private-directory")).unwrap();
        fs::create_dir(&listing).unwrap();
        let link = listing.join("linked");
        #[cfg(windows)]
        let created = std::os::windows::fs::symlink_dir(&outside, &link).or_else(|_| {
            let status = std::process::Command::new("cmd.exe")
                .args(["/C", "mklink", "/J"])
                .arg(&link)
                .arg(&outside)
                .output()?;
            if status.status.success() {
                Ok(())
            } else {
                Err(std::io::Error::other("could not create test junction"))
            }
        });
        #[cfg(unix)]
        let created = std::os::unix::fs::symlink(&outside, &link);
        created.unwrap();
        assert!(complete(listing.join("link").to_str().unwrap()).is_empty());
        assert!(complete(&format!("{}/", link.display())).is_empty());
        #[cfg(windows)]
        fs::remove_dir(&link).unwrap();
        #[cfg(unix)]
        fs::remove_file(&link).unwrap();
        fs::remove_dir_all(root).unwrap();
    }
}
