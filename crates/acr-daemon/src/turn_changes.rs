use acr_drivers::DriverEvent;
use std::collections::BTreeMap;
use std::path::Path;

use acr_core::review::{
    FileChangeKind, FileDiff, TurnFileChange, FILE_DIFF_LIMIT, TURN_DIFF_LIMIT,
};

struct Edit {
    file: TurnFileChange,
    diff: String,
    whole: Option<(Option<String>, Option<String>)>,
}

#[derive(Default)]
pub(crate) struct Changes {
    files: BTreeMap<String, Edit>,
    native_paths: std::collections::HashSet<String>,
}

#[derive(Default)]
pub(crate) struct PendingChanges {
    latest_diff: Option<String>,
    edits: Vec<DriverEvent>,
    edit_bytes: usize,
}

impl PendingChanges {
    pub(crate) fn record(&mut self, event: &DriverEvent) {
        match event {
            DriverEvent::DiffUpdated { unified_diff, .. } => {
                let limit = (TURN_DIFF_LIMIT * 2 + 4).min(unified_diff.len());
                self.latest_diff =
                    Some(unified_diff[..unified_diff.floor_char_boundary(limit)].to_owned());
            }
            DriverEvent::FileEdited {
                path,
                before,
                after,
                patch,
                old_path,
                ..
            } => {
                let size = path.len()
                    + [before, after, patch, old_path]
                        .into_iter()
                        .map(|value| value.as_ref().map_or(0, String::len))
                        .sum::<usize>();
                if self.edits.len() < 500
                    && self.edit_bytes.saturating_add(size) <= TURN_DIFF_LIMIT * 2
                {
                    self.edit_bytes += size;
                    self.edits.push(event.clone());
                }
            }
            _ => {}
        }
    }

    pub(crate) fn build(self, root: &Path) -> Changes {
        let mut changes = Changes::default();
        if let Some(diff) = self.latest_diff {
            changes.replace_native(root, &diff);
            // The CLI's aggregated patch is authoritative, including when its net diff is empty.
            if diff.is_empty() || !changes.is_empty() {
                return changes;
            }
        }
        for event in self.edits {
            if let DriverEvent::FileEdited {
                path,
                before,
                after,
                patch,
                whole_file,
                change_kind,
                old_path,
                ..
            } = event
            {
                changes.add_edit(
                    root,
                    &path,
                    before,
                    after,
                    patch,
                    whole_file,
                    change_kind,
                    old_path.as_deref(),
                );
            }
        }
        changes
    }
}

fn strip_windows_uri_leading_slash(raw: &str) -> &str {
    let bytes = raw.as_bytes();
    if bytes.len() >= 4
        && bytes[0] == b'/'
        && bytes[1].is_ascii_alphabetic()
        && bytes[2] == b':'
        && matches!(bytes[3], b'/' | b'\\')
    {
        &raw[1..]
    } else {
        raw
    }
}

#[cfg(windows)]
fn strip_prefix_case_insensitive(path: &Path, root: &Path) -> Option<std::path::PathBuf> {
    use std::path::Component;
    let mut path_comps = path.components();
    for root_comp in root.components() {
        let path_comp = path_comps.next()?;
        let same = match (root_comp, path_comp) {
            (Component::Prefix(a), Component::Prefix(b)) => a
                .as_os_str()
                .to_string_lossy()
                .eq_ignore_ascii_case(&b.as_os_str().to_string_lossy()),
            (Component::RootDir, Component::RootDir) => true,
            (Component::CurDir, Component::CurDir) => true,
            (Component::ParentDir, Component::ParentDir) => true,
            (Component::Normal(a), Component::Normal(b)) => a
                .to_string_lossy()
                .eq_ignore_ascii_case(&b.to_string_lossy()),
            _ => false,
        };
        if !same {
            return None;
        }
    }
    Some(path_comps.as_path().to_path_buf())
}

fn relative(root: &Path, raw: &str) -> Option<String> {
    let raw = strip_windows_uri_leading_slash(raw).replace('\\', "/");
    let path = Path::new(&raw);
    let relative = if path.is_absolute() {
        let normalized = acr_core::artifact_fs::normalize_windows_verbatim_prefix(path).ok()?;
        let root = acr_core::artifact_fs::normalize_windows_verbatim_prefix(root).ok()?;
        let stripped = match normalized.strip_prefix(&root) {
            Ok(rel) => rel.to_path_buf(),
            Err(_) => {
                #[cfg(windows)]
                {
                    strip_prefix_case_insensitive(&normalized, &root)?
                }
                #[cfg(not(windows))]
                {
                    return None;
                }
            }
        };
        stripped.to_str()?.replace('\\', "/")
    } else {
        raw.strip_prefix("./").unwrap_or(&raw).to_owned()
    };
    crate::file_mentions::path_segments(&relative).ok()?;
    Some(relative)
}

fn git_path(raw: &str, prefix: &str, root: &Path) -> Option<String> {
    let raw = raw.trim_end_matches(['\t', '\r']);
    if raw == "/dev/null" {
        return None;
    }
    let path = if let Some(raw) = raw.strip_prefix('"').and_then(|s| s.strip_suffix('"')) {
        let mut buffer = Vec::new();
        let mut bytes = raw.bytes();
        while let Some(byte) = bytes.next() {
            if byte != b'\\' {
                buffer.push(byte);
                continue;
            }
            buffer.push(match bytes.next()? {
                b'\\' => b'\\',
                b'"' => b'"',
                first @ b'0'..=b'3' => {
                    let second = bytes.next()?.checked_sub(b'0').filter(|n| *n < 8)?;
                    let third = bytes.next()?.checked_sub(b'0').filter(|n| *n < 8)?;
                    (first - b'0') * 64 + second * 8 + third
                }
                _ => return None,
            });
        }
        String::from_utf8(buffer).ok()?
    } else {
        raw.to_owned()
    };
    relative(root, path.strip_prefix(prefix).unwrap_or(&path))
}

impl Changes {
    pub(crate) fn replace_native(&mut self, root: &Path, diff: &str) {
        let mut files = BTreeMap::new();
        let mut remaining = TURN_DIFF_LIMIT;
        let starts = diff
            .match_indices("diff --git ")
            .filter_map(|(at, _)| (at == 0 || diff.as_bytes()[at - 1] == b'\n').then_some(at))
            .take(501)
            .collect::<Vec<_>>();
        for (index, &start) in starts.iter().take(500).enumerate() {
            let end = starts.get(index + 1).copied().unwrap_or(diff.len());
            if let Some(edit) = parse_native(root, &diff[start..end], remaining) {
                remaining = remaining.saturating_sub(edit.diff.len());
                files.insert(edit.file.path.clone(), edit);
            }
        }
        self.native_paths = files.keys().cloned().collect();
        self.files = files;
    }

    pub(crate) fn add_edit(
        &mut self,
        root: &Path,
        path: &str,
        before: Option<String>,
        after: Option<String>,
        patch: Option<String>,
        whole_file: bool,
        kind_hint: Option<FileChangeKind>,
        old_path: Option<&str>,
    ) {
        let Some(path) = relative(root, path) else {
            return;
        };
        if self.native_paths.contains(&path)
            || (self.files.len() >= 500 && !self.files.contains_key(&path))
        {
            return;
        }
        let clipped = before
            .as_ref()
            .is_some_and(|text| text.len() > FILE_DIFF_LIMIT)
            || after
                .as_ref()
                .is_some_and(|text| text.len() > FILE_DIFF_LIMIT);
        let Some((patch, start, end, kind)) = (if let Some(patch) = patch {
            Some((
                patch,
                None,
                None,
                kind_hint.unwrap_or(FileChangeKind::Modified),
            ))
        } else {
            let start = if whole_file {
                self.files
                    .get(&path)
                    .and_then(|edit| edit.whole.as_ref())
                    .map_or(before.clone(), |(start, _)| start.clone())
            } else {
                before.clone()
            };
            if start == after {
                if whole_file {
                    self.files.remove(&path);
                }
                return;
            }
            let kind = match (whole_file, &start, &after) {
                (true, None, _) => FileChangeKind::Added,
                (true, _, None) => FileChangeKind::Deleted,
                _ => FileChangeKind::Modified,
            };
            let a = format!("a/{path}");
            let b = format!("b/{path}");
            let from = if kind == FileChangeKind::Added {
                "/dev/null"
            } else {
                &a
            };
            let to = if kind == FileChangeKind::Deleted {
                "/dev/null"
            } else {
                &b
            };
            let mut patch = format!("diff --git {a} {b}\n");
            let from_text = start.as_deref().unwrap_or_default();
            let to_text = after.as_deref().unwrap_or_default();
            if from_text.contains('\0') || to_text.contains('\0') {
                patch.push_str(&format!("Binary files {from} and {to} differ\n"));
            } else {
                let diff = similar::TextDiff::configure()
                    .timeout(std::time::Duration::from_millis(30))
                    .diff_lines(from_text, to_text);
                patch.push_str(
                    &diff
                        .unified_diff()
                        .context_radius(3)
                        .header(from, to)
                        .to_string(),
                );
            }
            Some((patch, start, after, kind))
        }) else {
            return;
        };
        let used_elsewhere = self
            .files
            .iter()
            .filter(|(name, _)| *name != &path)
            .map(|(_, edit)| edit.diff.len())
            .sum::<usize>();
        let limit = FILE_DIFF_LIMIT.min(TURN_DIFF_LIMIT.saturating_sub(used_elsewhere));
        let stored_raw = self
            .files
            .iter()
            .filter(|(name, _)| *name != &path)
            .filter_map(|(_, edit)| edit.whole.as_ref())
            .map(|(before, after)| {
                before.as_ref().map_or(0, String::len) + after.as_ref().map_or(0, String::len)
            })
            .sum::<usize>();
        let can_retain_whole = stored_raw.saturating_add(
            start.as_ref().map_or(0, String::len) + end.as_ref().map_or(0, String::len),
        ) <= TURN_DIFF_LIMIT;
        let (additions, deletions, binary) = stats(&patch);
        let slot = self.files.entry(path.clone()).or_insert_with(|| Edit {
            file: TurnFileChange {
                path,
                old_path: old_path.and_then(|path| relative(root, path)),
                kind,
                additions: 0,
                deletions: 0,
                truncated: false,
                binary: false,
                pruned: false,
            },
            diff: String::new(),
            whole: None,
        });
        if whole_file && (slot.whole.is_some() || slot.diff.is_empty()) {
            slot.diff.clear();
            slot.file.additions = 0;
            slot.file.deletions = 0;
            slot.file.truncated = false;
            slot.file.binary = false;
            slot.file.kind = kind;
            slot.whole = can_retain_whole.then_some((start, end));
        } else {
            slot.whole = None;
        }
        let patch = FileDiff::bound(patch, limit.saturating_sub(slot.diff.len()));
        slot.diff.push_str(&patch.diff);
        slot.file.additions += additions;
        slot.file.deletions += deletions;
        slot.file.binary |= binary;
        slot.file.truncated |= patch.truncated || clipped;
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.files.is_empty()
    }

    pub(crate) fn summary(&self) -> String {
        let additions = self
            .files
            .values()
            .map(|edit| edit.file.additions)
            .sum::<u64>();
        let deletions = self
            .files
            .values()
            .map(|edit| edit.file.deletions)
            .sum::<u64>();
        format!(
            "{} files changed, {additions} lines added, {deletions} lines removed",
            self.files.len()
        )
    }

    pub(crate) fn into_files(self) -> Vec<(TurnFileChange, String)> {
        self.files
            .into_values()
            .map(|edit| (edit.file, edit.diff))
            .collect()
    }
}

fn parse_native(root: &Path, patch: &str, remaining: usize) -> Option<Edit> {
    let mut lines = patch.lines();
    let header = lines.next()?.strip_prefix("diff --git ")?;
    let mut kind = FileChangeKind::Modified;
    let mut old = None;
    let mut new = None;
    for line in lines.take_while(|line| !line.starts_with("@@")) {
        if let Some(path) = line.strip_prefix("--- ") {
            old = git_path(path, "a/", root);
        } else if let Some(path) = line.strip_prefix("+++ ") {
            new = git_path(path, "b/", root);
        } else if let Some(path) = line.strip_prefix("rename from ") {
            kind = FileChangeKind::Renamed;
            old = git_path(path, "", root);
        } else if let Some(path) = line.strip_prefix("rename to ") {
            new = git_path(path, "", root);
        } else if line.starts_with("new file mode ") {
            kind = FileChangeKind::Added;
        } else if line.starts_with("deleted file mode ") {
            kind = FileChangeKind::Deleted;
        }
    }
    let fallback = header
        .rsplit_once(" b/")
        .and_then(|(_, path)| git_path(path, "", root))
        .or_else(|| {
            header
                .rsplit_once(" \"b/")
                .and_then(|(_, path)| git_path(&format!("\"b/{path}"), "b/", root))
        });
    let path = new.or_else(|| old.clone()).or(fallback)?;
    let (additions, deletions, binary) = stats(patch);
    let bounded = FileDiff::bound(patch.to_owned(), remaining.min(FILE_DIFF_LIMIT));
    Some(Edit {
        file: TurnFileChange {
            path,
            old_path: old.filter(|_| kind == FileChangeKind::Renamed),
            kind,
            additions,
            deletions,
            truncated: bounded.truncated,
            binary,
            pruned: false,
        },
        diff: bounded.diff,
        whole: None,
    })
}

fn stats(patch: &str) -> (u64, u64, bool) {
    let mut hunks = false;
    let mut additions = 0;
    let mut deletions = 0;
    let mut binary = false;
    for line in patch.lines() {
        if line.starts_with("@@") {
            hunks = true;
        } else if line.starts_with("Binary files ") || line == "GIT binary patch" {
            binary = true;
        } else if hunks {
            if line.starts_with('+') {
                additions += 1;
            }
            if line.starts_with('-') {
                deletions += 1;
            }
        }
    }
    (additions, deletions, binary)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_a_codex_patch_and_retains_rename_binary_and_boundaries() {
        let mut changes = Changes::default();
        changes.replace_native(Path::new("."), concat!(
            "diff --git a/old.txt b/new.txt\nrename from old.txt\nrename to new.txt\n",
            "diff --git a/logo.png b/logo.png\nBinary files a/logo.png and b/logo.png differ\n",
            "diff --git a/main.rs b/main.rs\n--- a/main.rs\n+++ b/main.rs\n@@ -1 +1 @@\n-old\n+new\n",
            "diff --git a/../outside b/../outside\n--- a/../outside\n+++ b/../outside\n@@ -1 +1 @@\n-a\n+b\n",
        ));
        let files = changes
            .into_files()
            .into_iter()
            .map(|(file, _)| (file.path.clone(), file))
            .collect::<BTreeMap<_, _>>();
        assert_eq!(files.len(), 3);
        assert!(files["logo.png"].binary);
        assert_eq!(files["new.txt"].old_path.as_deref(), Some("old.txt"));
        assert_eq!(files["new.txt"].kind, FileChangeKind::Renamed);
        assert_eq!(
            (files["main.rs"].additions, files["main.rs"].deletions),
            (1, 1)
        );
    }

    #[test]
    fn whole_file_changes_use_the_original_and_final_state_and_bound_the_patch() {
        let mut changes = Changes::default();
        let add = |changes: &mut Changes, old: &str, new: &str| {
            changes.add_edit(
                Path::new("."),
                "file.txt",
                Some(old.into()),
                Some(new.into()),
                None,
                true,
                None,
                None,
            );
        };
        add(&mut changes, "before\n", "temporary\n");
        add(&mut changes, "temporary\n", "before\n");
        assert!(changes.is_empty());
        add(&mut changes, "before\n", &"界".repeat(FILE_DIFF_LIMIT / 2));
        let files = changes.into_files();
        assert!(files[0].0.truncated);
        assert!(files[0].1.len() <= FILE_DIFF_LIMIT);
    }

    #[cfg(windows)]
    #[test]
    fn resolves_windows_uri_leading_slash_and_case_mismatched_drive_paths() {
        let root = Path::new(r"C:\workspace\sample project");
        assert_eq!(
            relative(root, "/C:/workspace/sample project/notes.md").as_deref(),
            Some("notes.md")
        );
        assert_eq!(
            relative(root, "/c:/workspace/sample project/sub/Notes.md").as_deref(),
            Some("sub/Notes.md")
        );
        assert_eq!(relative(root, "/etc/passwd"), None);

        let mut changes = Changes::default();
        changes.add_edit(
            root,
            "/C:/workspace/sample project/notes.md",
            Some("line1\r\nhello world\r\n".into()),
            Some("line1\r\nhello gemini\r\n".into()),
            None,
            true,
            None,
            None,
        );
        let files = changes.into_files();
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].0.path, "notes.md");
        assert_eq!((files[0].0.additions, files[0].0.deletions), (1, 1));
    }
}
