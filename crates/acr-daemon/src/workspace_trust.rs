use std::collections::BTreeMap;
use std::io::Read;
use std::path::Path;

use acr_core::artifact_fs::PinnedContainmentRoot;
use acr_core::domain::HarnessKind::{self, Acp, ClaudeCode, Codex};
use acr_core::error::{CoreError, CoreResult, RejectionCode};
use acr_core::management::{
    WorkspaceTrustEntry, WorkspaceTrustEntryKind as Kind, REVIEW_HASH_PREFIX,
};
use serde_json::Value;
use sha2::{Digest, Sha256};

const MAX_TOTAL_BYTES: usize = 16 * 1024 * 1024;
const MAX_NODES: usize = 4096;
const MAX_ENTRIES: usize = 1024;
const MAX_DEPTH: usize = 8;

pub(crate) struct WorkspaceReview {
    pub settings_hash: String,
    pub entries: Vec<WorkspaceTrustEntry>,
    pub briefing_files: BTreeMap<String, acr_core::briefing::ReviewedFile>,
}

struct Collector {
    hash: Sha256,
    entries: Vec<WorkspaceTrustEntry>,
    briefing_files: BTreeMap<String, acr_core::briefing::ReviewedFile>,
    visited: usize,
    bytes: usize,
}

fn unreviewable() -> CoreError {
    CoreError::rejected(
        RejectionCode::UntrustedWorkspace,
        "workspace settings could not be reviewed safely",
    )
}

fn limit_exceeded(relative: &str) -> CoreError {
    CoreError::rejected(
        RejectionCode::ReviewLimitExceeded,
        format!("workspace review limit exceeded at {relative}"),
    )
}

fn optional_dir(
    root: &PinnedContainmentRoot,
    name: &str,
) -> CoreResult<Option<PinnedContainmentRoot>> {
    if !root.has_any_child_entry(name).map_err(|_| unreviewable())? {
        return Ok(None);
    }
    root.open_child_dir(name)
        .map(Some)
        .map_err(|_| unreviewable())
}

fn safe_path_component(name: &str) -> bool {
    !name.is_empty() && !name.chars().any(char::is_control) && !name.contains(['/', '\\', ':'])
}

impl Collector {
    fn visit(&mut self, relative: &str) -> CoreResult<()> {
        self.visited += 1;
        if relative.len() > 1024 {
            return Err(unreviewable());
        }
        if self.visited > MAX_NODES {
            return Err(limit_exceeded(relative));
        }
        self.hash.update((relative.len() as u64).to_be_bytes());
        self.hash.update(relative);
        Ok(())
    }

    fn entry(
        &mut self,
        harness: HarnessKind,
        kind: Kind,
        name: &str,
        relative: &str,
    ) -> CoreResult<()> {
        if self.entries.len() == MAX_ENTRIES {
            return Err(limit_exceeded(relative));
        }
        let name: String = name
            .chars()
            .take(160)
            .map(|ch| {
                if ch.is_control() || ['/', '\\', ':'].contains(&ch) {
                    '_'
                } else {
                    ch
                }
            })
            .collect();
        self.entries.push(WorkspaceTrustEntry {
            harness,
            kind,
            name: if name.trim().is_empty() {
                "(unnamed)".into()
            } else {
                name
            },
            relative_path: relative.to_owned(),
        });
        Ok(())
    }

    fn read_file(&mut self, file: std::fs::File, relative: &str) -> CoreResult<Vec<u8>> {
        self.visit(relative)?;
        let limit = MAX_TOTAL_BYTES - self.bytes;
        let mut bytes = Vec::new();
        file.take(limit as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| unreviewable())?;
        if bytes.len() > limit {
            return Err(limit_exceeded(relative));
        }
        self.bytes += bytes.len();
        self.hash.update([1]);
        self.hash.update((bytes.len() as u64).to_be_bytes());
        self.hash.update(&bytes);
        if crate::briefing::is_instruction_file(relative) {
            self.briefing_files.insert(
                relative.to_owned(),
                acr_core::briefing::ReviewedFile {
                    bytes: bytes.len() as u64,
                    sha256: hex::encode(Sha256::digest(&bytes)),
                },
            );
        }
        Ok(bytes)
    }

    fn optional_file(
        &mut self,
        root: &PinnedContainmentRoot,
        parent: &str,
        name: &str,
    ) -> CoreResult<Option<Vec<u8>>> {
        if !root.has_any_child_entry(name).map_err(|_| unreviewable())? {
            return Ok(None);
        }
        let (file, _) = root
            .open_contained_regular_file(&[name.to_owned()])
            .map_err(|_| unreviewable())?;
        self.read_file(file, &join(parent, name)).map(Some)
    }

    fn tree(
        &mut self,
        root: &PinnedContainmentRoot,
        harness: HarnessKind,
        kind: Kind,
        parent: &str,
        depth: usize,
    ) -> CoreResult<()> {
        if depth > MAX_DEPTH {
            return Err(limit_exceeded(parent));
        }
        self.visit(parent)?;
        self.hash.update([2]);
        for name in root
            .child_names_bounded(MAX_NODES - self.visited)
            .map_err(|err| {
                if err.to_wire_rejection().code == RejectionCode::ReviewLimitExceeded {
                    limit_exceeded(parent)
                } else {
                    unreviewable()
                }
            })?
        {
            if !safe_path_component(&name) {
                return Err(unreviewable());
            }
            let relative = join(parent, &name);
            if depth == 0 {
                self.entry(harness, kind, &name, &relative)?;
            }
            if let Ok(dir) = root.open_child_dir(&name) {
                self.tree(&dir, harness, kind, &relative, depth + 1)?;
            } else {
                let (file, _) = root
                    .open_contained_regular_file(&[name])
                    .map_err(|_| unreviewable())?;
                self.read_file(file, &relative)?;
            }
        }
        Ok(())
    }

    fn json_names(
        &mut self,
        harness: HarnessKind,
        relative: &str,
        bytes: &[u8],
        keys: &[(&str, Kind)],
    ) -> CoreResult<()> {
        let data: Value = serde_json::from_slice(bytes).map_err(|_| unreviewable())?;
        for &(key, kind) in keys {
            let Some(value) = data.get(key) else { continue };
            if key == "permissions"
                && value.get("additionalDirectories").is_some()
                && data.get("additionalDirectories").is_none()
            {
                self.entry(harness, Kind::Permission, "additionalDirectories", relative)?;
            }
            if let Some(map) = value
                .as_object()
                .filter(|_| !matches!(kind, Kind::Permission | Kind::Command))
            {
                for name in map.keys() {
                    self.entry(harness, kind, name, relative)?;
                }
            } else {
                self.entry(harness, kind, key, relative)?;
            }
        }
        Ok(())
    }
}

fn join(parent: &str, name: &str) -> String {
    if parent.is_empty() {
        name.to_owned()
    } else {
        format!("{parent}/{name}")
    }
}

pub(crate) fn inspect(repo: &Path) -> CoreResult<WorkspaceReview> {
    let root = PinnedContainmentRoot::open(repo).map_err(|_| unreviewable())?;
    let mut scanner = Collector {
        hash: Sha256::new(),
        entries: Vec::new(),
        briefing_files: BTreeMap::new(),
        visited: 0,
        bytes: 0,
    };
    for (harness, file) in [
        (Codex, "AGENTS.md"),
        (Codex, "AGENTS.override.md"),
        (ClaudeCode, "CLAUDE.md"),
        (ClaudeCode, "CLAUDE.local.md"),
        (Acp, "GEMINI.md"),
    ] {
        if scanner.optional_file(&root, "", file)?.is_some() {
            scanner.entry(harness, Kind::InstructionFile, file, file)?;
        }
    }

    if scanner
        .entries
        .iter()
        .any(|entry| entry.relative_path == "AGENTS.md")
    {
        scanner.entry(Acp, Kind::InstructionFile, "AGENTS.md", "AGENTS.md")?;
    }

    let claude_keys = [
        ("hooks", Kind::Hooks),
        ("mcpServers", Kind::McpServers),
        ("enabledPlugins", Kind::Plugin),
        ("extraKnownMarketplaces", Kind::Plugin),
        ("permissions", Kind::Permission),
        ("env", Kind::Permission),
        ("sandbox", Kind::Permission),
        ("additionalDirectories", Kind::Permission),
        ("apiKeyHelper", Kind::Command),
        ("awsAuthRefresh", Kind::Command),
        ("awsCredentialExport", Kind::Command),
        ("statusLine", Kind::Command),
    ];
    if let Some(dir) = optional_dir(&root, ".claude")? {
        for name in ["settings.json", "settings.local.json"] {
            if let Some(bytes) = scanner.optional_file(&dir, ".claude", name)? {
                scanner.json_names(ClaudeCode, &join(".claude", name), &bytes, &claude_keys)?;
            }
        }
        if scanner
            .optional_file(&dir, ".claude", "CLAUDE.md")?
            .is_some()
        {
            scanner.entry(
                ClaudeCode,
                Kind::InstructionFile,
                "CLAUDE.md",
                ".claude/CLAUDE.md",
            )?;
        }
        review_trees(
            &mut scanner,
            &dir,
            ClaudeCode,
            ".claude",
            &[
                ("skills", Kind::Skill),
                ("plugins", Kind::Plugin),
                ("hooks", Kind::Hooks),
                ("rules", Kind::InstructionFile),
                ("agents", Kind::InstructionFile),
                ("commands", Kind::Command),
                ("output-styles", Kind::InstructionFile),
                ("workflows", Kind::Command),
            ],
        )?;
    }
    if let Some(bytes) = scanner.optional_file(&root, "", ".mcp.json")? {
        scanner.json_names(
            ClaudeCode,
            ".mcp.json",
            &bytes,
            &[("mcpServers", Kind::McpServers)],
        )?;
    }

    if let Some(dir) = optional_dir(&root, ".codex")? {
        if let Some(bytes) = scanner.optional_file(&dir, ".codex", "config.toml")? {
            let config: toml::Table =
                toml::from_str(std::str::from_utf8(&bytes).map_err(|_| unreviewable())?)
                    .map_err(|_| unreviewable())?;
            for (key, kind) in [
                ("mcp_servers", Kind::McpServers),
                ("plugins", Kind::Plugin),
                ("hooks", Kind::Hooks),
                ("notify", Kind::Command),
                ("shell_environment_policy", Kind::Permission),
                ("sandbox_mode", Kind::Permission),
                ("approval_policy", Kind::Permission),
                ("model_providers", Kind::Permission),
            ] {
                let Some(value) = config.get(key) else {
                    continue;
                };
                let relative = ".codex/config.toml";
                if let Some(table) = value.as_table().filter(|table| {
                    !table.is_empty()
                        && matches!(kind, Kind::McpServers | Kind::Plugin | Kind::Hooks)
                }) {
                    for name in table.keys() {
                        scanner.entry(Codex, kind, name, relative)?;
                    }
                } else {
                    scanner.entry(Codex, kind, key, relative)?;
                }
            }
        }
        if let Some(bytes) = scanner.optional_file(&dir, ".codex", "hooks.json")? {
            scanner.json_names(
                Codex,
                ".codex/hooks.json",
                &bytes,
                &[("hooks", Kind::Hooks)],
            )?;
        }
        review_trees(
            &mut scanner,
            &dir,
            Codex,
            ".codex",
            &[
                ("skills", Kind::Skill),
                ("plugins", Kind::Plugin),
                ("agents", Kind::InstructionFile),
                ("prompts", Kind::Command),
                ("rules", Kind::Permission),
            ],
        )?;
    }
    if let Some(dir) = optional_dir(&root, ".agents")? {
        review_trees(
            &mut scanner,
            &dir,
            Codex,
            ".agents",
            &[("skills", Kind::Skill), ("plugins", Kind::Plugin)],
        )?;
    }
    if let Some(dir) = optional_dir(&root, ".agent")? {
        review_acp_files(&mut scanner, &dir, ".agent")?;
        review_trees(
            &mut scanner,
            &dir,
            Acp,
            ".agent",
            &[
                ("skills", Kind::Skill),
                ("rules", Kind::InstructionFile),
                ("workflows", Kind::Command),
                ("agents", Kind::InstructionFile),
                ("plugins", Kind::Plugin),
            ],
        )?;
    }
    if let Some(dir) = optional_dir(&root, ".agents")? {
        review_acp_files(&mut scanner, &dir, ".agents")?;
        let shared: Vec<_> = scanner
            .entries
            .iter()
            .filter(|entry| {
                entry.relative_path.starts_with(".agents/skills/")
                    || entry.relative_path.starts_with(".agents/plugins/")
            })
            .map(|entry| (entry.kind, entry.name.clone(), entry.relative_path.clone()))
            .collect();
        for (kind, name, relative) in shared {
            scanner.entry(Acp, kind, &name, &relative)?;
        }
        review_trees(
            &mut scanner,
            &dir,
            Acp,
            ".agents",
            &[
                ("rules", Kind::InstructionFile),
                ("workflows", Kind::Command),
                ("agents", Kind::InstructionFile),
            ],
        )?;
    }
    if let Some(dir) = optional_dir(&root, ".gemini")? {
        if let Some(bytes) = scanner.optional_file(&dir, ".gemini", "settings.json")? {
            scanner.json_names(
                Acp,
                ".gemini/settings.json",
                &bytes,
                &[
                    ("hooks", Kind::Hooks),
                    ("mcpServers", Kind::McpServers),
                    ("extensions", Kind::Plugin),
                    ("skills", Kind::Skill),
                ],
            )?;
        }
        review_trees(
            &mut scanner,
            &dir,
            Acp,
            ".gemini",
            &[
                ("skills", Kind::Skill),
                ("extensions", Kind::Plugin),
                ("hooks", Kind::Hooks),
            ],
        )?;
    }
    Ok(WorkspaceReview {
        settings_hash: format!(
            "{REVIEW_HASH_PREFIX}{}",
            hex::encode(scanner.hash.finalize())
        ),
        entries: scanner.entries,
        briefing_files: scanner.briefing_files,
    })
}

fn review_trees(
    scanner: &mut Collector,
    root: &PinnedContainmentRoot,
    harness: HarnessKind,
    parent: &str,
    dirs: &[(&str, Kind)],
) -> CoreResult<()> {
    for &(name, kind) in dirs {
        if let Some(dir) = optional_dir(root, name)? {
            scanner.tree(&dir, harness, kind, &join(parent, name), 0)?;
        }
    }
    Ok(())
}

fn review_acp_files(
    scanner: &mut Collector,
    root: &PinnedContainmentRoot,
    parent: &str,
) -> CoreResult<()> {
    for (file, kind) in [
        ("mcp_config.json", Kind::McpServers),
        ("hooks.json", Kind::Hooks),
        ("AGENTS.md", Kind::InstructionFile),
        ("GEMINI.md", Kind::InstructionFile),
    ] {
        if scanner.optional_file(root, parent, file)?.is_some() {
            scanner.entry(Acp, kind, file, &join(parent, file))?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn review_accepts_large_inventory_and_reports_the_limit() {
        let workspace = std::env::temp_dir().join(format!("acr-review-{}", uuid::Uuid::new_v4()));
        let skills = workspace.join(".claude/skills");
        std::fs::create_dir_all(&skills).unwrap();
        let check = || {
            for index in 0..300 {
                std::fs::write(skills.join(format!("skill-{index:04}.md")), "test").unwrap();
            }
            assert_eq!(inspect(&workspace).unwrap().entries.len(), 300);
            let servers: serde_json::Map<String, Value> = (0..MAX_ENTRIES)
                .map(|index| (format!("server-{index}"), Value::Null))
                .collect();
            std::fs::write(
                workspace.join(".mcp.json"),
                serde_json::json!({"mcpServers": servers}).to_string(),
            )
            .unwrap();
            let error = inspect(&workspace).err().unwrap().to_wire_rejection();
            assert_eq!(error.code, RejectionCode::ReviewLimitExceeded);
            assert!(error.message.contains(".mcp.json"));
        };
        let result = std::panic::catch_unwind(check);
        let _ = std::fs::remove_dir_all(&workspace);
        if let Err(failure) = result {
            std::panic::resume_unwind(failure);
        }
    }
}
