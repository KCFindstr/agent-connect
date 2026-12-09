use std::{collections::BTreeMap, io::Read, path::Path};

use acr_core::artifact_fs::PinnedContainmentRoot;
use acr_core::domain::{
    HarnessKind, ProjectPod, ProjectSettings, ProjectSettingsState, TrustProfile,
};
use acr_core::error::{CoreError, CoreResult, RejectionCode};
use acr_core::sqlite::SqliteStore;
use sha2::{Digest, Sha256};

type FileHashes = BTreeMap<String, String>;
const MAX_FILES: usize = 1024;
const MAX_BYTES: usize = 16 * 1024 * 1024;
const CLAUDE_SETTINGS: [&str; 2] = ["settings.json", "settings.local.json"];
const CLAUDE_MCP: &str = ".mcp.json";

#[derive(Default)]
pub(crate) struct SettingsScan {
    files: FileHashes,
}

impl SettingsScan {
    pub fn hash(&self) -> String {
        let mut digest = Sha256::new();
        for (name, hash) in &self.files {
            digest.update((name.len() as u64).to_be_bytes());
            digest.update(name);
            digest.update(hash);
        }
        hex::encode(digest.finalize())
    }

    pub fn encode(&self) -> CoreResult<String> {
        Ok(serde_json::to_string(&self.files)?)
    }
}

fn unreadable() -> CoreError {
    CoreError::rejected(
        RejectionCode::WorkspaceUnreadable,
        "project settings could not be read",
    )
}

fn hash_file(
    root: &PinnedContainmentRoot,
    name: String,
    relative: String,
    budget: &mut (usize, usize),
    files: &mut FileHashes,
) -> CoreResult<()> {
    let (file, _) = root
        .open_contained_regular_file(&[name])
        .map_err(|_| unreadable())?;
    let mut bytes = Vec::new();
    file.take(budget.1 as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| unreadable())?;
    budget.1 = budget.1.checked_sub(bytes.len()).ok_or_else(unreadable)?;
    files.insert(relative, hex::encode(Sha256::digest(&bytes)));
    Ok(())
}

fn tree(
    root: &PinnedContainmentRoot,
    prefix: &str,
    depth: usize,
    budget: &mut (usize, usize),
    files: &mut FileHashes,
) -> CoreResult<()> {
    if depth > 8 {
        return Err(unreadable());
    }
    let mut names = root
        .child_names_bounded(budget.0)
        .map_err(|_| unreadable())?;
    names.sort_unstable();
    for name in names {
        budget.0 = budget.0.checked_sub(1).ok_or_else(unreadable)?;
        if name.contains(['/', '\\', ':']) || name.chars().any(char::is_control) {
            return Err(unreadable());
        }
        let relative = format!("{prefix}/{name}");
        if let Ok(dir) = root.open_child_dir(&name) {
            tree(&dir, &relative, depth + 1, budget, files)?;
            continue;
        }
        hash_file(root, name, relative, budget, files)?;
    }
    Ok(())
}

fn scan_file(
    root: &PinnedContainmentRoot,
    name: &str,
    relative: String,
    budget: &mut (usize, usize),
    files: &mut FileHashes,
) -> CoreResult<()> {
    if root.has_any_child_entry(name).map_err(|_| unreadable())? {
        budget.0 = budget.0.checked_sub(1).ok_or_else(unreadable)?;
        hash_file(root, name.into(), relative, budget, files)?;
    }
    Ok(())
}

fn scan_sync(path: &str) -> CoreResult<SettingsScan> {
    let root = PinnedContainmentRoot::open(Path::new(path)).map_err(|_| unreadable())?;
    let mut scan = SettingsScan::default();
    let mut budget = (MAX_FILES, MAX_BYTES);
    if root
        .has_any_child_entry(".codex")
        .map_err(|_| unreadable())?
    {
        let dir = root.open_child_dir(".codex").map_err(|_| unreadable())?;
        tree(&dir, ".codex", 0, &mut budget, &mut scan.files)?;
    }
    if root
        .has_any_child_entry(".claude")
        .map_err(|_| unreadable())?
    {
        let dir = root.open_child_dir(".claude").map_err(|_| unreadable())?;
        for name in CLAUDE_SETTINGS {
            scan_file(
                &dir,
                name,
                format!(".claude/{name}"),
                &mut budget,
                &mut scan.files,
            )?;
        }
    }
    scan_file(
        &root,
        CLAUDE_MCP,
        CLAUDE_MCP.into(),
        &mut budget,
        &mut scan.files,
    )?;
    Ok(scan)
}

pub(crate) async fn scan(path: &str) -> CoreResult<SettingsScan> {
    let path = path.to_owned();
    tokio::task::spawn_blocking(move || scan_sync(&path))
        .await
        .map_err(|_| unreadable())?
}

pub(crate) async fn status(
    store: &SqliteStore,
    project: &ProjectPod,
    active_folder: Option<&str>,
) -> ProjectSettings {
    if !project
        .repo_trust_hash
        .as_deref()
        .is_some_and(acr_core::management::is_workspace_review_hash)
    {
        return ProjectSettings::default();
    }
    let Some(root) = project.repo_path.as_deref() else {
        return ProjectSettings::default();
    };
    let current = match scan(active_folder.unwrap_or(root)).await {
        Ok(scan) => scan,
        Err(_) => {
            return ProjectSettings {
                state: ProjectSettingsState::Changed,
                files: Vec::new(),
                current_hash: None,
            }
        }
    };
    let accepted = accepted_files(store, &project.id).await;
    let changed: std::collections::BTreeSet<_> = accepted
        .keys()
        .chain(current.files.keys())
        .filter(|name| accepted.get(*name) != current.files.get(*name))
        .cloned()
        .collect();
    let state = if !changed.is_empty() {
        ProjectSettingsState::Changed
    } else if current.files.is_empty() {
        ProjectSettingsState::None
    } else {
        ProjectSettingsState::Accepted
    };
    let current_hash = (state != ProjectSettingsState::None).then(|| current.hash());
    let files = if changed.is_empty() {
        current.files.into_keys().collect()
    } else {
        changed.into_iter().collect()
    };
    ProjectSettings {
        state,
        files,
        current_hash,
    }
}

async fn accepted_files(store: &SqliteStore, project_id: &str) -> FileHashes {
    store
        .accepted_project_settings(project_id)
        .await
        .ok()
        .flatten()
        .and_then(|json| serde_json::from_str::<FileHashes>(&json).ok())
        .unwrap_or_default()
}

#[cfg(test)]
#[allow(dead_code)]
pub(crate) async fn accepted_claude_files(store: &SqliteStore, project_id: &str) -> FileHashes {
    let mut files = accepted_files(store, project_id).await;
    files.retain(|name, _| name.starts_with(".claude/") || name == CLAUDE_MCP);
    files
}

pub(crate) async fn change_for_launch(
    store: &SqliteStore,
    project: &ProjectPod,
    harness: HarnessKind,
    trust: TrustProfile,
    cwd: &str,
) -> Option<ProjectSettings> {
    if trust != TrustProfile::UserTrusted
        || !matches!(harness, HarnessKind::Codex | HarnessKind::ClaudeCode)
    {
        return None;
    }
    let affects_harness = |settings: &ProjectSettings| {
        settings.state == ProjectSettingsState::Changed
            && (settings.current_hash.is_none()
                || settings.files.iter().any(|file| match harness {
                    HarnessKind::Codex => file.starts_with(".codex/"),
                    HarnessKind::ClaudeCode => file.starts_with(".claude/") || file == CLAUDE_MCP,
                    _ => false,
                }))
    };
    let root = status(store, project, None).await;
    if affects_harness(&root) {
        return Some(root);
    }
    if project.repo_path.as_deref() != Some(cwd) {
        let active = status(store, project, Some(cwd)).await;
        return affects_harness(&active).then_some(active);
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use acr_core::policy::Principal;

    #[tokio::test]
    async fn trust_snapshot_tracks_both_clis_and_acceptance_is_compare_and_set() {
        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = crate::DaemonHandle::bootstrap(config).await.unwrap();
        let project_id = "proj-starter-guild";
        let root =
            std::env::temp_dir().join(format!("acr-project-settings-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        std::fs::create_dir(root.join(".codex")).unwrap();
        let config_file = root.join(".codex/config.toml");
        std::fs::write(&config_file, "model = 'fixture'").unwrap();
        std::fs::create_dir(root.join(".claude")).unwrap();
        std::fs::write(root.join(".claude/settings.json"), "{}").unwrap();
        std::fs::write(root.join(".claude/settings.local.json"), "{}").unwrap();
        std::fs::write(root.join(".mcp.json"), "{}").unwrap();
        sqlx::query("UPDATE projects SET repo_path = ? WHERE id = ?")
            .bind(root.to_string_lossy().as_ref())
            .bind(project_id)
            .execute(daemon.db_pool())
            .await
            .unwrap();

        let inspection = daemon
            .inspect_project_trust(&Principal::Desktop, project_id)
            .await
            .unwrap();
        let project = daemon
            .set_project_trust(
                &Principal::Desktop,
                project_id,
                Some(&inspection.settings_hash),
                true,
                daemon.daemon_epoch(),
            )
            .await
            .unwrap();
        assert_eq!(
            project.project_settings.state,
            ProjectSettingsState::Accepted
        );
        assert_eq!(
            project.project_settings.files,
            [
                ".claude/settings.json",
                ".claude/settings.local.json",
                ".codex/config.toml",
                ".mcp.json"
            ]
        );
        let initial_hash = project.project_settings.current_hash.as_deref().unwrap();

        // A BE9B receipt stores only the Codex subset of the combined fingerprint.
        let mut old = scan(root.to_str().unwrap()).await.unwrap();
        old.files.retain(|name, _| name.starts_with(".codex/"));
        sqlx::query("UPDATE projects SET project_settings_accepted = ? WHERE id = ?")
            .bind(old.encode().unwrap())
            .bind(project_id)
            .execute(daemon.db_pool())
            .await
            .unwrap();
        let upgraded = status(daemon.store(), &project, None).await;
        assert_eq!(upgraded.state, ProjectSettingsState::Changed);
        assert_eq!(
            upgraded.files,
            [
                ".claude/settings.json",
                ".claude/settings.local.json",
                ".mcp.json"
            ]
        );
        daemon
            .accept_project_settings_change(&Principal::Desktop, project_id, initial_hash)
            .await
            .unwrap();
        std::fs::write(root.join("AGENTS.md"), "Changed briefing").unwrap();
        assert_eq!(
            status(daemon.store(), &project, None)
                .await
                .current_hash
                .as_deref(),
            Some(initial_hash)
        );

        std::fs::write(&config_file, "[mcp_servers.fixture]\ncommand = 'fixture'").unwrap();
        let changed = status(daemon.store(), &project, None).await;
        assert_eq!(changed.state, ProjectSettingsState::Changed);
        assert_eq!(changed.files, [".codex/config.toml"]);
        let changed_hash = changed.current_hash.as_deref().unwrap();
        let remote = Principal::RemoteDevice {
            device_id: "fixture".into(),
            scopes: vec!["companion:write".into()],
        };
        assert_eq!(
            daemon
                .accept_project_settings_change(&remote, project_id, changed_hash)
                .await
                .unwrap_err()
                .to_wire_rejection()
                .code,
            RejectionCode::Forbidden
        );
        assert_eq!(
            daemon
                .accept_project_settings_change(&Principal::Desktop, project_id, initial_hash)
                .await
                .unwrap_err()
                .to_wire_rejection()
                .code,
            RejectionCode::StaleTrustHash
        );
        let accepted = daemon
            .accept_project_settings_change(&Principal::Desktop, project_id, changed_hash)
            .await
            .unwrap();
        assert_eq!(accepted.repo_trust_hash, project.repo_trust_hash);
        assert_eq!(
            accepted.project_settings.state,
            ProjectSettingsState::Accepted
        );
        assert_eq!(accepted.project_settings.current_hash, changed.current_hash);

        std::fs::write(root.join("CLAUDE.md"), "Project memory").unwrap();
        std::fs::write(root.join("CLAUDE.local.md"), "Local memory").unwrap();
        let review = crate::briefing::inventory(root.to_str()).await.unwrap();
        let files = crate::briefing::instruction_files(
            HarnessKind::ClaudeCode,
            TrustProfile::UserTrusted,
            Some(&review),
            true,
        );
        assert!(files
            .iter()
            .any(|file| file.relative_path == "CLAUDE.md" && file.loaded));
        for path in [
            "CLAUDE.local.md",
            ".claude/settings.json",
            ".claude/settings.local.json",
            ".mcp.json",
        ] {
            assert!(files
                .iter()
                .any(|file| file.relative_path == path && file.loaded));
        }

        let worktree = root.join("worktree");
        std::fs::create_dir_all(worktree.join(".codex")).unwrap();
        std::fs::create_dir(worktree.join(".claude")).unwrap();
        std::fs::copy(&config_file, worktree.join(".codex/config.toml")).unwrap();
        std::fs::copy(
            root.join(".claude/settings.json"),
            worktree.join(".claude/settings.json"),
        )
        .unwrap();
        std::fs::write(worktree.join(".claude/settings.local.json"), "{ }").unwrap();
        std::fs::copy(root.join(".mcp.json"), worktree.join(".mcp.json")).unwrap();
        let cwd = worktree.to_str().unwrap();
        let active = change_for_launch(
            daemon.store(),
            &accepted,
            HarnessKind::ClaudeCode,
            TrustProfile::UserTrusted,
            cwd,
        )
        .await
        .unwrap();
        assert_eq!(active.files, [".claude/settings.local.json"]);
        for harness in [HarnessKind::Codex, HarnessKind::Acp] {
            assert!(change_for_launch(
                daemon.store(),
                &accepted,
                harness,
                TrustProfile::UserTrusted,
                cwd
            )
            .await
            .is_none());
        }
        std::fs::remove_file(worktree.join(".mcp.json")).unwrap();
        std::fs::create_dir(worktree.join(".mcp.json")).unwrap();
        let unreadable = change_for_launch(
            daemon.store(),
            &accepted,
            HarnessKind::ClaudeCode,
            TrustProfile::UserTrusted,
            cwd,
        )
        .await
        .unwrap();
        assert_eq!(unreadable.current_hash, None);
        std::fs::remove_dir_all(&root).unwrap();
        daemon.graceful_shutdown().await.unwrap();
    }
}
