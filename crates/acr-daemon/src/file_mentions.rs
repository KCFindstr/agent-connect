use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime};

use acr_core::artifact_fs::{
    directory_identity_no_follow, file_identity_no_follow, is_symlink_or_reparse,
    reject_symlink_or_reparse_ancestors_existing, FileIdentity, PinnedContainmentRoot,
};
#[cfg(windows)]
use acr_core::artifact_fs::{normalize_windows_verbatim_prefix, os_filenames_equivalent};
use acr_core::attachments::PromptFilesTarget;
use acr_core::error::{CoreError, CoreResult, RejectionCode};
use acr_core::ids::DaemonEpoch;
use acr_core::policy::{FileMention, Principal};
use acr_core::sqlite::seats::SeatWorkspaceLookup;
use serde::{Deserialize, Serialize};

use crate::DaemonHandle;

const MAX_ENTRIES: usize = 200_000;
const DEADLINE: Duration = Duration::from_secs(2);
const WORK_BUDGET: Duration = Duration::from_millis(1750);
const CACHE_AGE: Duration = Duration::from_secs(10);

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SearchProjectFiles {
    pub project_id: String,
    pub seat_id: Option<String>,
    pub query: String,
    pub limit: Option<usize>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectFiles {
    pub items: Vec<ProjectFile>,
    pub truncated: bool,
    pub indexing: bool,
}

#[derive(Debug, Serialize)]
pub struct ProjectFile {
    pub path: String,
    pub name: String,
    pub kind: &'static str,
}

struct Catalog {
    checked: Instant,
    identity: String,
    include_hidden: bool,
    extra_ignores: Vec<String>,
    entries: Vec<(String, bool)>,
    truncated: bool,
}

type Cache = HashMap<PathBuf, Arc<Catalog>>;
fn cache() -> &'static Mutex<Cache> {
    static CACHE: OnceLock<Mutex<Cache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(crate) fn invalidate(path: &Path) {
    if let Ok(mut entries) = cache().lock() {
        entries.remove(path);
    }
}

fn unsafe_path() -> CoreError {
    CoreError::rejected(
        RejectionCode::InvalidInput,
        "Expected an existing relative workspace path",
    )
}

pub(crate) fn path_segments(path: &str) -> CoreResult<Vec<&str>> {
    let parts = path.split('/').collect::<Vec<_>>();
    if path.len() > 4096
        || parts.len() > 128
        || path.contains(['\\', ':'])
        || path.chars().any(char::is_control)
        || parts.iter().any(|part| {
            part.is_empty()
                || matches!(*part, "." | "..")
                || (cfg!(windows) && part.ends_with(['.', ' ']))
        })
    {
        return Err(unsafe_path());
    }
    Ok(parts)
}

fn contained_parent<'a>(
    root: &PinnedContainmentRoot,
    path: &'a str,
) -> CoreResult<(Option<PinnedContainmentRoot>, &'a str)> {
    let parts = path_segments(path)?;
    let (&last, ancestors) = parts.split_last().ok_or_else(unsafe_path)?;
    let mut opened = None;
    for ancestor in ancestors {
        opened = Some(opened.as_ref().unwrap_or(root).open_child_dir(ancestor)?);
    }
    Ok((opened, last))
}

fn contained_kind(root: &PinnedContainmentRoot, path: &str) -> CoreResult<bool> {
    let (parent, last) = contained_parent(root, path)?;
    let parent = parent.as_ref().unwrap_or(root);
    if parent.open_child_dir(last).is_ok() {
        return Ok(true);
    }
    if parent.has_regular_file(last) {
        return Ok(false);
    }
    Err(unsafe_path())
}

pub(crate) fn validate_paths(root: &Path, mentions: &[FileMention]) -> CoreResult<()> {
    if mentions.len() > 50 {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "At most 50 file mentions are allowed",
        ));
    }
    let pinned = PinnedContainmentRoot::open(root)?;
    for mention in mentions {
        contained_kind(&pinned, &mention.path).map_err(|_| unsafe_path())?;
    }
    Ok(())
}

fn absolute_pick_path(path: &Path) -> Option<PathBuf> {
    #[cfg(windows)]
    let normalized = {
        path.to_str()?;
        normalize_windows_verbatim_prefix(path).ok()?
    };
    #[cfg(windows)]
    let path = normalized.as_path();
    if path.components().any(|part| part == Component::ParentDir) {
        return None;
    }
    let absolute = if path.is_absolute() {
        path.to_owned()
    } else {
        std::path::absolute(path).ok()?
    };
    #[cfg(windows)]
    let absolute = normalize_windows_verbatim_prefix(&absolute).ok()?;
    Some(absolute)
}

fn equivalent_components(left: Component<'_>, right: Component<'_>) -> bool {
    #[cfg(windows)]
    {
        use std::path::Prefix;
        match (left, right) {
            (Component::Prefix(left), Component::Prefix(right)) => {
                match (left.kind(), right.kind()) {
                    (Prefix::Disk(left), Prefix::Disk(right)) => left.eq_ignore_ascii_case(&right),
                    (Prefix::UNC(ls, lh), Prefix::UNC(rs, rh)) => {
                        os_filenames_equivalent(ls, rs) && os_filenames_equivalent(lh, rh)
                    }
                    _ => false,
                }
            }
            (Component::Normal(left), Component::Normal(right)) => {
                os_filenames_equivalent(left, right)
            }
            _ => left == right,
        }
    }
    #[cfg(not(windows))]
    {
        left == right
    }
}

fn picked_relative(folder: &Path, path: &Path) -> Option<(PathBuf, String)> {
    let mut parts = path.components();
    let mut picked_root = PathBuf::new();
    for base in folder.components() {
        let actual = parts.next()?;
        if !equivalent_components(base, actual) {
            return None;
        }
        picked_root.push(actual.as_os_str());
    }
    let relative = parts
        .map(|part| match part {
            Component::Normal(name) => name.to_str(),
            _ => None,
        })
        .collect::<Option<Vec<_>>>()?
        .join("/");
    path_segments(&relative).ok()?;
    Some((picked_root, relative))
}

pub(crate) struct PickMentionFolder {
    path: PathBuf,
    pinned: PinnedContainmentRoot,
    identity: FileIdentity,
}

impl PickMentionFolder {
    pub(crate) fn mention(&self, path: &Path) -> Option<FileMention> {
        let picked = absolute_pick_path(path)?;
        let (picked_root, relative) = picked_relative(&self.path, &picked)?;
        reject_symlink_or_reparse_ancestors_existing(&picked).ok()?;
        if directory_identity_no_follow(&picked_root).ok()? != self.identity
            || directory_identity_no_follow(&self.path).ok()? != self.identity
        {
            return None;
        }
        // Walk the same pinned relative path used by mention validation and compare the leaf.
        let (parent, last) = contained_parent(&self.pinned, &relative).ok()?;
        let parent = parent.as_ref().unwrap_or(&self.pinned);
        let (actual, expected) = if let Ok(directory) = parent.open_child_dir(last) {
            (
                directory_identity_no_follow(&picked).ok()?,
                directory.identity().ok()?,
            )
        } else {
            (
                file_identity_no_follow(&picked).ok()?,
                parent.contained_file_identity(&[last.to_owned()]).ok()?,
            )
        };
        (actual == expected).then_some(FileMention { path: relative })
    }
}

impl DaemonHandle {
    pub async fn project_mention_for_path(
        &self,
        principal: &Principal,
        epoch: DaemonEpoch,
        target: &PromptFilesTarget,
        path: PathBuf,
    ) -> CoreResult<Option<FileMention>> {
        self.require_desktop(principal, Some(epoch))?;
        let folder = self.pick_mention_folder(target).await;
        Ok(tokio::task::spawn_blocking(move || folder?.mention(&path))
            .await
            .ok()
            .flatten())
    }

    pub(crate) async fn pick_mention_folder(
        &self,
        target: &PromptFilesTarget,
    ) -> Option<PickMentionFolder> {
        let folder = self
            .mention_folder(&target.project_id, target.seat_id.as_deref())
            .await
            .ok()?;
        let folder = tokio::task::spawn_blocking(move || {
            let path = absolute_pick_path(&folder)?;
            let pinned = PinnedContainmentRoot::open(&path).ok()?;
            let identity = pinned.identity().ok()?;
            Some(PickMentionFolder {
                path,
                pinned,
                identity,
            })
        })
        .await
        .ok()
        .flatten()?;
        // Recheck the workspace binding after pinning, including the saved repository identity.
        let current = self
            .mention_folder(&target.project_id, target.seat_id.as_deref())
            .await
            .ok()?;
        tokio::task::spawn_blocking(move || {
            let current = absolute_pick_path(&current)?;
            if current != folder.path
                || directory_identity_no_follow(&current).ok()? != folder.identity
            {
                return None;
            }
            Some(folder)
        })
        .await
        .ok()
        .flatten()
    }

    pub(crate) async fn mention_folder(
        &self,
        project_id: &str,
        seat_id: Option<&str>,
    ) -> CoreResult<PathBuf> {
        let project = self.store().get_project(&project_id.to_owned()).await?;
        let path = if let Some(repo) = &project.repo_path {
            let folder = PathBuf::from(repo);
            let identity = crate::workspaces::project_directory_identity(&folder)?;
            self.store()
                .verify_file_search_identity(&project, &identity)
                .await?;
            folder
        } else {
            self.worktrees().ensure_app_folder(project_id).await?
        };
        if let Some(seat_id) = seat_id {
            let seat = self.store().get_seat(&seat_id.to_owned()).await?;
            if seat.project_id != project_id {
                return Err(CoreError::rejected(
                    RejectionCode::Forbidden,
                    "Seat belongs to a different project",
                ));
            }
            if let SeatWorkspaceLookup::ActiveWorktree(bound) =
                self.store().lookup_seat_workspace(seat_id).await?
            {
                if let Some(worktree) = self.store().seat_managed_worktree(seat_id, &bound).await? {
                    if !self.worktrees().is_intact(&worktree) {
                        return Err(CoreError::rejected(
                            RejectionCode::UntrustedWorkspace,
                            "Seat worktree identity changed",
                        ));
                    }
                    return Ok(PathBuf::from(bound));
                }
            }
        }
        Ok(path)
    }

    pub(crate) async fn validate_mentions(
        &self,
        principal: &Principal,
        project_id: &str,
        seat_id: Option<&str>,
        mentions: &[FileMention],
    ) -> CoreResult<()> {
        if mentions.is_empty() {
            return Ok(());
        }
        self.require_desktop(principal, None)?;
        let folder = self.mention_folder(project_id, seat_id).await?;
        validate_paths(&folder, mentions)
    }

    pub async fn search_project_files(
        &self,
        principal: &Principal,
        request: SearchProjectFiles,
    ) -> CoreResult<ProjectFiles> {
        self.require_desktop(principal, None)?;
        if request.query.len() > 256 || request.query.chars().any(char::is_control) {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "Invalid file search query",
            ));
        }
        let start = Instant::now();
        let (include_hidden, extra_ignores) = self
            .store()
            .load_guild_settings()
            .await
            .ok()
            .map(|s| {
                let hidden = s.effective_bool("files.includeHidden", None);
                let ignores: Vec<String> = s
                    .effective_string_list("files.extraIgnores", None)
                    .into_iter()
                    .map(|entry| entry.trim().trim_matches('/').to_owned())
                    .filter(|entry| !entry.is_empty())
                    .collect();
                (hidden, ignores)
            })
            .unwrap_or((false, Vec::new()));
        let work = async {
            let folder = self
                .mention_folder(&request.project_id, request.seat_id.as_deref())
                .await?;
            let identity = crate::workspaces::project_directory_identity(&folder)?;
            let cached = cache().lock().ok().and_then(|entries| {
                entries
                    .get(&folder)
                    .filter(|catalog| {
                        catalog.identity == identity
                            && catalog.include_hidden == include_hidden
                            && catalog.extra_ignores == extra_ignores
                            && catalog.checked.elapsed() < CACHE_AGE
                    })
                    .cloned()
            });
            let catalog = if let Some(cached) = cached {
                cached
            } else {
                let git = crate::repository_inspection::list_project_files(&folder).await?;
                let path = folder.clone();
                let ignores_for_build = extra_ignores.clone();
                let (entries, truncated) = tokio::task::spawn_blocking(move || {
                    build_catalog(&path, git, include_hidden, &ignores_for_build, start)
                })
                .await
                .map_err(|error| CoreError::Storage(error.to_string()))?;
                let catalog = Arc::new(Catalog {
                    checked: Instant::now(),
                    identity,
                    include_hidden,
                    extra_ignores,
                    entries,
                    truncated,
                });
                if let Ok(mut cache) = cache().lock() {
                    if cache.len() >= 4 {
                        cache.clear();
                    }
                    cache.insert(folder.clone(), catalog.clone());
                }
                catalog
            };
            tokio::task::spawn_blocking(move || {
                rank_catalog(
                    &folder,
                    &catalog,
                    &request.query.to_lowercase(),
                    request.limit.unwrap_or(50).min(50),
                    start,
                )
            })
            .await
            .map_err(|error| CoreError::Storage(error.to_string()))?
        };
        match tokio::time::timeout(DEADLINE, work).await {
            Ok(result) => result,
            Err(_) => Ok(ProjectFiles {
                items: Vec::new(),
                truncated: true,
                indexing: true,
            }),
        }
    }
}

fn is_extra_ignored(segment: &str, extra_ignores: &[String]) -> bool {
    extra_ignores
        .iter()
        .any(|ignored| ignored.eq_ignore_ascii_case(segment))
}

fn build_catalog(
    root: &Path,
    git: Option<(Vec<u8>, bool)>,
    include_hidden: bool,
    extra_ignores: &[String],
    start: Instant,
) -> (Vec<(String, bool)>, bool) {
    let mut entries = Vec::new();
    if let Some((paths, truncated)) = git {
        let mut seen = HashSet::new();
        for raw in paths.split(|byte| *byte == 0) {
            let Ok(path) = std::str::from_utf8(raw) else {
                continue;
            };
            if path_segments(path).is_err() {
                continue;
            }
            if !extra_ignores.is_empty()
                && path
                    .split('/')
                    .any(|seg| is_extra_ignored(seg, extra_ignores))
            {
                continue;
            }
            for (entry, dir) in std::iter::once((path, false))
                .chain(path.match_indices('/').map(|(i, _)| (&path[..i], true)))
            {
                if entries.len() >= MAX_ENTRIES || start.elapsed() >= WORK_BUDGET {
                    return (entries, true);
                }
                if seen.insert(entry) {
                    entries.push((entry.to_owned(), dir));
                }
            }
        }
        return (entries, truncated);
    }

    let mut todo = vec![(root.to_owned(), String::new())];
    let mut visited = 0;
    while let Some((folder, prefix)) = todo.pop() {
        let Ok(children) = std::fs::read_dir(folder) else {
            continue;
        };
        for entry in children.flatten() {
            visited += 1;
            if visited > MAX_ENTRIES || start.elapsed() >= WORK_BUDGET {
                return (entries, true);
            }
            let file_name = entry.file_name();
            let Some(name) = file_name.to_str() else {
                continue;
            };
            if path_segments(name).is_err() || is_extra_ignored(name, extra_ignores) {
                continue;
            }
            let Ok(meta) = std::fs::symlink_metadata(entry.path()) else {
                continue;
            };
            if is_symlink_or_reparse(&meta) || !(meta.is_dir() || meta.is_file()) {
                continue;
            }
            let path = format!("{prefix}{name}");
            if meta.is_dir() {
                let skip_hidden = name == ".git" || (!include_hidden && name.starts_with('.'));
                if skip_hidden || matches!(name, "node_modules" | "target") {
                    continue;
                }
                todo.push((entry.path(), format!("{path}/")));
            }
            entries.push((path, meta.is_dir()));
        }
    }
    (entries, false)
}

fn fuzzy_score(path: &str, query: &str) -> Option<u8> {
    let path = path.to_lowercase();
    let name = path.rsplit('/').next()?;
    if name == query {
        return Some(0);
    }
    if name.starts_with(query) {
        return Some(1);
    }
    if path.split('/').any(|segment| segment.contains(query)) {
        return Some(2);
    }
    let mut source = path.chars();
    query
        .chars()
        .all(|wanted| source.any(|actual| actual == wanted))
        .then_some(3)
}

const MAX_TIER_CANDIDATES: usize = 400;

fn catalog_candidates<'a>(
    catalog: &'a Catalog,
    query: &str,
    start: Instant,
) -> ([Vec<&'a str>; 4], bool) {
    let mut tiers: [std::collections::BinaryHeap<(usize, &'a str)>; 4] =
        std::array::from_fn(|_| std::collections::BinaryHeap::new());
    let mut truncated = catalog.truncated;
    for (path, _) in &catalog.entries {
        if start.elapsed() >= WORK_BUDGET {
            truncated = true;
            break;
        }
        if let Some(score) = fuzzy_score(path, query) {
            let tier = &mut tiers[usize::from(score)];
            tier.push((path.len(), path));
            if tier.len() > MAX_TIER_CANDIDATES {
                tier.pop();
                truncated = true;
            }
        }
    }
    (
        tiers.map(|tier| {
            tier.into_sorted_vec()
                .into_iter()
                .map(|(_, path)| path)
                .collect()
        }),
        truncated,
    )
}

fn rank_catalog(
    root: &Path,
    catalog: &Catalog,
    query: &str,
    limit: usize,
    start: Instant,
) -> CoreResult<ProjectFiles> {
    let (tiers, mut truncated) = catalog_candidates(catalog, query, start);
    if crate::workspaces::project_directory_identity(root)? != catalog.identity {
        return Err(CoreError::rejected(
            RejectionCode::UntrustedWorkspace,
            "Workspace directory identity changed",
        ));
    }
    let pinned = PinnedContainmentRoot::open(root)?;
    let mut items = Vec::new();
    let mut tiers = tiers.into_iter();
    while let Some(tier) = tiers.next() {
        let mut tied = Vec::new();
        for path in tier {
            if start.elapsed() >= WORK_BUDGET {
                truncated = true;
                break;
            }
            let Ok(dir) = contained_kind(&pinned, path) else {
                continue;
            };
            let modified = std::fs::symlink_metadata(root.join(path))
                .and_then(|meta| meta.modified())
                .unwrap_or(SystemTime::UNIX_EPOCH);
            tied.push((std::cmp::Reverse(modified), path, dir));
        }
        tied.sort_unstable();
        for (_, path, dir) in tied {
            if items.len() == limit {
                truncated = true;
                break;
            }
            items.push(ProjectFile {
                path: path.to_owned(),
                name: path.rsplit('/').next().unwrap_or(path).to_string(),
                kind: if dir { "dir" } else { "file" },
            });
        }
        if items.len() == limit {
            truncated |= tiers.any(|tier| !tier.is_empty());
            break;
        }
    }
    Ok(ProjectFiles {
        items,
        truncated,
        indexing: false,
    })
}

#[cfg(test)]
#[test]
fn catalog_bounds_every_tier_before_reading_metadata() {
    let catalog = Catalog {
        checked: Instant::now(),
        identity: String::new(),
        include_hidden: false,
        extra_ignores: Vec::new(),
        entries: (0..600)
            .rev()
            .flat_map(|i| [(format!("a{i}"), false), (format!("folder/ba{i}"), false)])
            .chain([("ab".into(), false)])
            .collect(),
        truncated: false,
    };
    let (tiers, truncated) = catalog_candidates(&catalog, "a", Instant::now());
    assert!(truncated);
    assert_eq!(tiers[1].len(), 400);
    assert_eq!(tiers[2].len(), 400);
    assert_eq!(&tiers[1][..3], &["a0", "a1", "a2"]);
    assert_eq!(tiers[1][10], "ab");
}

#[cfg(test)]
#[test]
fn mention_batch_rejects_51_paths() {
    let mentions = vec![
        FileMention {
            path: "src/file".into()
        };
        51
    ];
    let result = validate_paths(Path::new("unused"), &mentions);
    let error = result.unwrap_err().to_wire_rejection();
    assert_eq!(error.code, RejectionCode::InvalidInput);
    assert!(error.message.contains("50"));
}

#[cfg(all(test, windows))]
#[test]
fn picked_relative_normalizes_verbatim_unc_without_resolving_the_share() {
    let root = absolute_pick_path(Path::new(r"\\Server\Repo\Project")).unwrap();
    let path = absolute_pick_path(Path::new(r"\\?\UNC\server\REPO\PROJECT\src\file.bin")).unwrap();
    assert_eq!(picked_relative(&root, &path).unwrap().1, "src/file.bin");
    let not_inside =
        absolute_pick_path(Path::new(r"\\?\UNC\server\other\PROJECT\src\file.bin")).unwrap();
    assert!(picked_relative(&root, &not_inside).is_none());
}
