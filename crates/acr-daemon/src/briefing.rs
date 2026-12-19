use std::collections::BTreeMap;
use std::path::PathBuf;

use acr_core::briefing::*;
use acr_core::domain::{
    ApprovalMode, AsksQuestions, AutonomyMode, CollaborationMode, HarnessKind, TrustProfile,
};
use acr_core::error::CoreResult;
use acr_core::policy::Principal;
use acr_core::prompt_templates::render_world_skill_prompt;
use acr_drivers::protocol::DriverLaunchRequest;

use crate::workspace_trust::WorkspaceReview;
use crate::DaemonHandle;

impl DaemonHandle {
    pub async fn get_seat_briefing(
        &self,
        principal: &Principal,
        seat_id: &str,
    ) -> CoreResult<SeatBriefing> {
        self.require_desktop(principal, None)?;
        self.runtime().seat_briefing(seat_id).await
    }
}

pub(crate) fn world_prompt(
    locale: &str,
    collaboration: CollaborationMode,
    autonomy: AutonomyMode,
    persona: Option<&str>,
    folder: Option<&str>,
    worktree: Option<(&str, &str)>,
) -> String {
    let mut text = render_world_skill_prompt(locale, collaboration, autonomy);
    let zh = locale.starts_with("zh");
    if let Some(path) = folder {
        let label = if zh { "当前目录" } else { "Working folder" };
        text.push_str(&format!("\n\n{label} \"{path}\". "));
        if let Some((branch, base)) = worktree {
            let label = if zh {
                "独立工作树（创建时的分支和基点）"
            } else {
                "Isolated worktree (initial branch and base)"
            };
            text.push_str(&format!("{label} \"{branch}\" @ \"{base}\". "));
        } else {
            text.push_str(if zh {
                "此目录可能由多个代理共享，请保留他人的改动。"
            } else {
                "Other agents may share this folder. Preserve their edits. "
            });
        }
        if autonomy != AutonomyMode::Silent {
            text.push_str(if zh {
                "协作时，共享目录中的编辑先在白板上分工。跨工作树交接时附上补丁或提交号，并说明改动文件、验收条件、测试和未解决的问题。world_list_agents 会返回可见同伴的只读 workspacePath 与 sessionPath，方便你在协作时直接查阅同伴文件或会话记录。"
            } else {
                "When collaborating in a shared folder, agree on files on the board before editing. Across checkouts, share a patch or commit. Include files, acceptance criteria, tests and open questions in handoffs. world_list_agents exposes visible peers' read-only workspacePath and sessionPath so you can read peer files or conversation transcripts directly when collaborating."
            });
        }
    }
    if let Some(persona) = persona {
        text.push_str("\n\n");
        text.push_str(persona);
    }
    text
}

pub(crate) fn is_instruction_file(relative: &str) -> bool {
    matches!(
        relative.rsplit('/').next(),
        Some(
            "AGENTS.md"
                | "AGENTS.override.md"
                | "CLAUDE.md"
                | "CLAUDE.local.md"
                | "GEMINI.md"
                | ".mcp.json"
                | "mcp_config.json"
                | "mcp.json"
        )
    ) || relative == ".codex/config.toml"
        || relative == ".gemini/settings.json"
        || relative.strip_prefix(".claude/").is_some_and(|leaf| {
            !leaf.contains('/') && leaf.starts_with("settings") && leaf.ends_with(".json")
        })
}

pub(crate) async fn inventory(path: Option<&str>) -> Option<WorkspaceReview> {
    let path = PathBuf::from(path.filter(|path| !path.is_empty())?);
    tokio::task::spawn_blocking(move || crate::workspace_trust::inspect(&path))
        .await
        .ok()?
        .ok()
}

fn applies(path: &str, harness: HarnessKind) -> bool {
    let name = path.rsplit('/').next().unwrap_or_default();
    match harness {
        HarnessKind::ClaudeCode => {
            matches!(name, "CLAUDE.md" | "CLAUDE.local.md" | ".mcp.json")
                || path.starts_with(".claude/")
        }
        HarnessKind::Codex => {
            matches!(name, "AGENTS.md" | "AGENTS.override.md") || path == ".codex/config.toml"
        }
        HarnessKind::Acp => {
            matches!(
                name,
                "AGENTS.md" | "GEMINI.md" | "mcp_config.json" | "mcp.json"
            ) || path == ".gemini/settings.json"
        }
        HarnessKind::Grok => {
            matches!(name, "AGENTS.md" | "GROK.md") || path == ".grok/config.toml"
        }
        HarnessKind::Byok => false,
    }
}

pub(crate) fn instruction_files(
    harness: HarnessKind,
    trust_profile: TrustProfile,
    review: Option<&WorkspaceReview>,
    isolate_project_config: bool,
) -> Vec<BriefingInstructionFile> {
    let Some(review) = review else {
        return Vec::new();
    };
    review
        .briefing_files
        .iter()
        .filter(|(path, _)| applies(path, harness))
        .map(|(path, file)| BriefingInstructionFile {
            relative_path: path.clone(),
            bytes: file.bytes,
            loaded: match harness {
                HarnessKind::ClaudeCode => {
                    let _ = isolate_project_config;
                    trust_profile == TrustProfile::UserTrusted
                }
                HarnessKind::Codex => {
                    let _ = isolate_project_config;
                    path.ends_with(".md") || trust_profile == TrustProfile::UserTrusted
                }
                HarnessKind::Acp | HarnessKind::Grok => true,
                HarnessKind::Byok => false,
            },
        })
        .collect()
}

pub(crate) fn world_tools(request: &DriverLaunchRequest, installed: bool) -> Vec<BriefingTool> {
    if !installed {
        return Vec::new();
    }
    crate::mcp_tools::frozen_world_tool_manifest()
        .into_iter()
        .filter_map(|tool| {
            let name = tool.get("name")?.as_str()?;
            if name == "world_ask_user" && request.harness.asks_questions() == AsksQuestions::Native
            {
                return None;
            }
            let description = tool.get("description")?.as_str()?;
            let needs_approval = !acr_core::ids::is_preapproved_world_tool(name)
                && request.approval_mode != ApprovalMode::FullControl
                && !(matches!(request.harness, HarnessKind::Acp | HarnessKind::Grok)
                    && request.approval_mode == ApprovalMode::AutoWorkspace);
            Some(BriefingTool {
                name: name.into(),
                description: description.into(),
                needs_approval,
            })
        })
        .collect()
}

pub(crate) fn snapshot(
    request: &DriverLaunchRequest,
    persona: Option<&str>,
    prompt: Option<&str>,
    instruction_files: Vec<BriefingInstructionFile>,
) -> SeatBriefingSnapshot {
    SeatBriefingSnapshot {
        persona_section: prompt.and(persona).map(BriefingText::new),
        world_prompt: prompt.map(BriefingText::new),
        tools: Vec::new(),
        working_folder: (!request.canonical_cwd.is_empty()).then(|| request.canonical_cwd.clone()),
        launch: DriverLaunchDetails::default(),
        approval_mode: request.approval_mode,
        autonomy_mode: request.autonomy_mode,
        autonomy_settings: BTreeMap::from([(
            "worldPromptMode".into(),
            match request.autonomy_mode {
                AutonomyMode::Living => "living",
                AutonomyMode::WorkFocused => "work_focused",
                AutonomyMode::Silent => "silent",
            }
            .into(),
        )]),
        requested_model: (!request.model_slug.is_empty()).then(|| request.model_slug.clone()),
        effort: request.effort.clone(),
        actual_model: None,
        actual_effort: None,
        native_session_id: request
            .resume_binding
            .as_ref()
            .map(|binding| binding.harness_session_id.clone()),
        project_instruction_files: instruction_files,
        trust_profile: request.trust_profile,
        blocked_code: None,
        asks_questions: request.harness.asks_questions(),
    }
}
