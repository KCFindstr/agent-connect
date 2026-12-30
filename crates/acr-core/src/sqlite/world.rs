//! World topology, Project Pods, safe Project Storage orphaning & Build Mode edits (§7.1).

use std::collections::{HashMap, HashSet};
use std::path::Path;

use chrono::Utc;
use serde_json::{Map, Value};
use sqlx::{Connection, Row, SqliteConnection};

use crate::domain::{
    CollaborationMode, CreateProjectPodRequest, ProjectPod, ProjectRugBounds,
    ProjectWorkspaceSummary, SeatInstance, StationKind, TownObject, TownTile, TownWall,
    TrustProfile, UpdateProjectRequest, WallSide,
};
use crate::error::{CoreError, CoreResult, RejectionCode};
use crate::ids::{validate_single_component_id, ObjectId, ProjectId, SeatId};
use crate::policy::Principal;
use crate::runtime::{ApprovalDecisionState, ApprovalRiskClass, SeatRuntimeSnapshot};
use crate::settings::{
    ensure_layout_within_export_budget, validate_layout_coord, validate_layout_tile_kind,
    validate_layout_wall, BuildEditRequest, BuildUndoEntry, CampusLayoutExport, CAMPUS_LAYOUT_EXPORT_SCHEMA_VERSION,
    MAX_LAYOUT_DECOR, MAX_LAYOUT_TILES,
};
use crate::store::{
    CampusSnapshot, CompanionCampusSnapshot, CompanionPendingApprovalSummary,
    CompanionProjectSummary, SCHEMA_VERSION,
};

use super::causal::start_of_utc_day_ms;
use super::coins::{
    priced_before_edit_tx, refund_furniture_tx, settle_furniture_tx, FurniturePurchase,
    PricedBeforeEdit, SPEND,
};
use super::devices::{load_guild_settings_from, verify_coin_spender_tx};
use super::{enum_str, parse_enum, parse_rfc3339, SqliteStore};
use crate::coins::COIN_MINT_ASSET_ID;

const MAX_BUILD_BATCH_EDITS: usize = 256;
const MAX_BUILD_BATCH_LABEL_CHARS: usize = 120;
const MAX_BUILD_UNDO_ENTRIES: usize = 500;
const MAX_GIT_META_READ_BYTES: u64 = 4096;

/// Returns `true` when the head of `town_wall_undo_log` should replay before `build_undo_log`.
fn wall_undo_head_is_newer(base_created_at_ms: i64, wall_created_at_ms: i64) -> bool {
    wall_created_at_ms >= base_created_at_ms
}

/// Computes the exact `(base_cutoff_id, wall_cutoff_id)` to delete (`WHERE id <= cutoff`) so both
/// logs together retain at most `cap` contiguous entries in exact `undo_last_build_edit` replay
/// order. Both slices must be ordered `ORDER BY id DESC` as `(id, created_at_ms)`.
fn dual_undo_prune_cutoffs(
    base_rows: &[(i64, i64)],
    wall_rows: &[(i64, i64)],
    cap: usize,
) -> (Option<i64>, Option<i64>) {
    let (mut bi, mut wi) = (0usize, 0usize);
    for _ in 0..cap {
        match (base_rows.get(bi), wall_rows.get(wi)) {
            (Some(&(_, b_ms)), Some(&(_, w_ms))) => {
                if wall_undo_head_is_newer(b_ms, w_ms) {
                    wi += 1;
                } else {
                    bi += 1;
                }
            }
            (Some(_), None) => bi += 1,
            (None, Some(_)) => wi += 1,
            (None, None) => break,
        }
    }
    (
        base_rows.get(bi).map(|&(id, _)| id),
        wall_rows.get(wi).map(|&(id, _)| id),
    )
}

fn validate_axial_rot(rot: u8) -> CoreResult<()> {
    if rot > 3 {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            format!("rotation `{rot}` out of range: must be 0..=3 (0=SE, 1=SW, 2=NW, 3=NE)"),
        ));
    }
    Ok(())
}

fn build_edit_contains_wall(edit: &BuildEditRequest) -> bool {
    match edit {
        BuildEditRequest::SetWall { .. } | BuildEditRequest::RemoveWall { .. } => true,
        BuildEditRequest::Batch { edits, .. } => edits.iter().any(build_edit_contains_wall),
        BuildEditRequest::PlaceObject { .. }
        | BuildEditRequest::MoveObject { .. }
        | BuildEditRequest::RemoveObject { .. }
        | BuildEditRequest::SetTile { .. }
        | BuildEditRequest::RemoveTile { .. }
        | BuildEditRequest::RestoreOrphanedProject { .. }
        | BuildEditRequest::UnassignDeskProject { .. } => false,
    }
}

fn stored_payload_contains_wall(payload: &StoredBuildUndoPayload) -> bool {
    match payload {
        StoredBuildUndoPayload::WithSnapshot { inverse, .. } => build_edit_contains_wall(inverse),
        StoredBuildUndoPayload::LayoutImport { layout_inverse, .. } => {
            build_edit_contains_wall(layout_inverse)
        }
    }
}

fn build_edit_can_grow_layout(edit: &BuildEditRequest) -> bool {
    match edit {
        BuildEditRequest::SetTile { .. }
        | BuildEditRequest::SetWall { .. }
        | BuildEditRequest::MoveObject { .. } => true,
        BuildEditRequest::PlaceObject { object } => {
            object.kind == StationKind::Decor && object.project_id.is_none()
        }
        BuildEditRequest::Batch { edits, .. } => edits.iter().any(build_edit_can_grow_layout),
        BuildEditRequest::RemoveObject { .. }
        | BuildEditRequest::RemoveTile { .. }
        | BuildEditRequest::RemoveWall { .. }
        | BuildEditRequest::RestoreOrphanedProject { .. }
        | BuildEditRequest::UnassignDeskProject { .. } => false,
    }
}

fn decode_stored_rot(rot_i64: i64) -> CoreResult<u8> {
    if !(0..=3).contains(&rot_i64) {
        return Err(CoreError::Storage(format!(
            "corrupt stored town_objects.rot `{rot_i64}` (expected 0..=3)"
        )));
    }
    u8::try_from(rot_i64)
        .map_err(|_| CoreError::Storage(format!("corrupt stored town_objects.rot `{rot_i64}`")))
}

fn decode_row_rot(row: &sqlx::sqlite::SqliteRow, object_id: &str) -> CoreResult<u8> {
    let rot_i64: i64 = row.try_get("rot").map_err(|err| {
        CoreError::Storage(format!(
            "corrupt non-integer town_objects.rot for `{object_id}`: {err}"
        ))
    })?;
    decode_stored_rot(rot_i64)
}

fn is_forbidden_line_or_control_char(c: char) -> bool {
    c.is_control() || matches!(c, '\u{2028}' | '\u{2029}')
}

fn validate_project_name(name: &str) -> CoreResult<String> {
    if name.chars().any(is_forbidden_line_or_control_char) {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "project name must be 1..=120 single-line non-control characters",
        ));
    }
    let trimmed =
        name.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}');
    if trimmed.is_empty() || trimmed.chars().count() > 120 {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "project name must be 1..=120 single-line non-control characters",
        ));
    }
    Ok(trimmed.to_string())
}

pub fn canonical_repo_path(path: &Path) -> CoreResult<std::path::PathBuf> {
    let canonical = path
        .canonicalize()
        .map_err(|e| CoreError::Storage(e.to_string()))?;
    crate::artifact_fs::normalize_windows_verbatim_prefix(&canonical)
}

#[cfg(windows)]
pub fn repo_paths_equal(a: &Path, b: &Path) -> bool {
    use std::os::windows::ffi::OsStrExt;

    #[link(name = "kernel32")]
    extern "system" {
        fn CompareStringOrdinal(
            a: *const u16,
            a_len: i32,
            b: *const u16,
            b_len: i32,
            ignore_case: i32,
        ) -> i32;
    }

    let a: Vec<_> = a.as_os_str().encode_wide().collect();
    let b: Vec<_> = b.as_os_str().encode_wide().collect();
    // CompareStringOrdinal returns CSTR_EQUAL (2) for an ordinal, case-insensitive match.
    unsafe { CompareStringOrdinal(a.as_ptr(), a.len() as i32, b.as_ptr(), b.len() as i32, 1) == 2 }
}

#[cfg(not(windows))]
pub fn repo_paths_equal(a: &Path, b: &Path) -> bool {
    a == b
}

async fn reject_duplicate_repo_path(
    conn: &mut SqliteConnection,
    repo_path: &str,
    excluding_project: Option<&str>,
) -> CoreResult<()> {
    let existing: Vec<String> = sqlx::query_scalar(
        "SELECT repo_path FROM projects WHERE repo_path IS NOT NULL AND id IS NOT ?",
    )
    .bind(excluding_project)
    .fetch_all(conn)
    .await
    .map_err(storage_error)?;
    let target = Path::new(repo_path);
    for value in existing {
        let path = Path::new(&value);
        if crate::artifact_fs::normalize_windows_verbatim_prefix(path)
            .is_ok_and(|plain| repo_paths_equal(&plain, target))
            || canonical_repo_path(path).is_ok_and(|canonical| repo_paths_equal(&canonical, target))
        {
            return Err(CoreError::rejected(
                RejectionCode::DuplicateRepoPath,
                "project repoPath is already assigned to another Project Pod",
            ));
        }
    }
    Ok(())
}

fn validate_accent_color(color: &str) -> CoreResult<String> {
    if color.chars().any(is_forbidden_line_or_control_char) {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "project accentColor must be a hex color (#RGB, #RRGGBB, or #RRGGBBAA)",
        ));
    }
    let trimmed = color.trim();
    let hex_part = trimmed.strip_prefix('#').ok_or_else(|| {
        CoreError::rejected(
            RejectionCode::InvalidInput,
            "project accentColor must be a hex color (#RGB, #RRGGBB, or #RRGGBBAA)",
        )
    })?;
    if !matches!(hex_part.len(), 3 | 6 | 8) || !hex_part.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "project accentColor must be a hex color (#RGB, #RRGGBB, or #RRGGBBAA)",
        ));
    }
    Ok(trimmed.to_string())
}

fn validate_shape_glyph(glyph: &str) -> CoreResult<String> {
    if glyph.chars().any(is_forbidden_line_or_control_char) {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "project shapeGlyph must be 1..=8 non-control characters",
        ));
    }
    let trimmed = glyph.trim();
    if trimmed.is_empty() || trimmed.chars().count() > 8 {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "project shapeGlyph must be 1..=8 non-control characters",
        ));
    }
    Ok(trimmed.to_string())
}

fn validate_local_repo_path(raw: &str) -> CoreResult<String> {
    if raw.contains('\0') || raw.chars().any(is_forbidden_line_or_control_char) {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "project repoPath must be a valid single-line directory path",
        ));
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "Choose a valid folder path.",
        ));
    }
    if trimmed.len() > 4096 {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "That folder path is too long.",
        ));
    }
    let path = Path::new(trimmed);
    crate::artifact_fs::normalize_windows_verbatim_prefix(path)?;
    if !path.is_absolute() {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "Enter a full folder path.",
        ));
    }
    let meta = std::fs::symlink_metadata(path).map_err(|_| {
        CoreError::rejected(
            RejectionCode::InvalidInput,
            "That folder does not exist or could not be opened.",
        )
    })?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "Choose an existing folder, not a file or symbolic link.",
        ));
    }
    crate::artifact_fs::reject_symlink_or_reparse_ancestors(path)?;
    let canonical = canonical_repo_path(path).map_err(|_| {
        CoreError::rejected(
            RejectionCode::InvalidInput,
            "That folder path could not be resolved.",
        )
    })?;
    crate::artifact_fs::check_project_repo_root_allowed(&canonical, &[])?;
    let plain = canonical
        .to_str()
        .filter(|p| p.len() <= 4096)
        .ok_or_else(|| {
            CoreError::rejected(
                RejectionCode::InvalidInput,
                "That folder path is too long or invalid.",
            )
        })?;
    Ok(plain.to_owned())
}

fn validate_custom_instructions(raw: Option<&str>) -> CoreResult<Option<String>> {
    let clean = crate::redaction::strip_bidi_overrides(raw.unwrap_or_default());
    let clean = clean.trim();
    if clean.len() > 8192 || clean.contains('\0') {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "customInstructionsMd must be at most 8192 bytes and contain no NUL",
        ));
    }
    Ok((!clean.is_empty()).then(|| clean.to_owned()))
}

fn validate_worktree_ref(raw: Option<&str>, prefix: bool) -> CoreResult<Option<String>> {
    let Some(raw) = raw else { return Ok(None) };
    let limit = if prefix { 64 } else { 128 };
    let name = if prefix {
        raw.strip_suffix('/').unwrap_or(raw)
    } else {
        raw
    };
    if raw.chars().count() > limit
        || name.starts_with('-')
        || name == "@"
        || !is_valid_git_branch_name(name)
        || crate::redaction::strip_bidi_overrides(raw) != raw
    {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "invalid worktree branch or branch prefix",
        ));
    }
    Ok(Some(raw.to_owned()))
}

fn model_defaults_json(defaults: &crate::domain::ModelDefaults) -> CoreResult<String> {
    serde_json::to_string(defaults).map_err(|e| CoreError::Storage(e.to_string()))
}

fn row_to_project(row: &sqlx::sqlite::SqliteRow) -> CoreResult<ProjectPod> {
    let mode_str: String = row.get("collaboration_mode");
    let orphaned_raw: Option<String> = row.get("orphaned_at");
    let created_raw: String = row.get("created_at");
    let repo_trust_hash: Option<String> = row.get("repo_trust_hash");
    Ok(ProjectPod {
        project_settings: Default::default(),
        id: row.get("id"),
        name: row.get("name"),
        repo_path: row.get("repo_path"),
        trusted: super::management::trust_from_review_hash(repo_trust_hash.as_deref())
            == TrustProfile::UserTrusted,
        repo_trust_hash,
        default_approval_mode: row
            .get::<Option<String>, _>("default_approval_mode")
            .as_deref()
            .map(parse_enum)
            .transpose()?,
        agent_wakes: row.get("agent_wakes"),
        agent_turns_per_minute: row.get("agent_turns_per_minute"),
        use_worktrees: row.get("use_worktrees"),
        default_models: serde_json::from_str(row.get::<&str, _>("default_models"))
            .map_err(|e| CoreError::Storage(format!("project default models: {e}")))?,
        custom_instructions_md: row.get("custom_instructions_md"),
        worktree_base_branch: row.get("worktree_base_branch"),
        worktree_branch_prefix: row.get("worktree_branch_prefix"),
        auto_cleanup_worktrees_on_retire: row.get("auto_cleanup_worktrees_on_retire"),
        default_autonomy_mode: row
            .get::<Option<String>, _>("default_autonomy_mode")
            .as_deref()
            .map(parse_enum)
            .transpose()?,
        wake_debounce_seconds: row.get("wake_debounce_seconds"),
        max_concurrent_turns: row.get("max_concurrent_turns"),
        accent_color: row.get("accent_color"),
        shape_glyph: row.get("shape_glyph"),
        collaboration_mode: parse_enum(&mode_str)?,
        coordinator_seat_id: row.get("coordinator_seat_id"),
        whiteboard_object_id: row.get("whiteboard_object_id"),
        policy_revision: row.get("policy_revision"),
        orphaned_at: orphaned_raw.as_deref().map(parse_rfc3339).transpose()?,
        created_at: parse_rfc3339(&created_raw)?,
    })
}

fn read_regular_file_bounded(path: &Path, max_bytes: u64) -> Option<String> {
    let max_usize = usize::try_from(max_bytes).ok()?;
    let bytes = crate::artifact_fs::read_no_follow_bounded(path, max_usize).ok()?;
    String::from_utf8(bytes).ok()
}

/// Validates a Git branch name (after stripping `refs/heads/`) against Git `check-ref-format` rules (#4).
fn is_valid_git_branch_name(branch: &str) -> bool {
    if branch.is_empty()
        || branch.len() > 256
        || branch.starts_with('/')
        || branch.ends_with('/')
        || branch.starts_with('.')
        || branch.ends_with('.')
        || branch.contains("..")
        || branch.contains("@{")
        || branch.contains("//")
    {
        return false;
    }
    if branch.chars().any(|c| {
        c.is_control() || c.is_whitespace() || matches!(c, '~' | '^' | ':' | '?' | '*' | '[' | '\\')
    }) {
        return false;
    }
    for seg in branch.split('/') {
        if seg.is_empty() || seg.starts_with('.') || seg.ends_with(".lock") {
            return false;
        }
    }
    true
}

/// Resolves a relative or absolute Git metadata pointer (`gitdir:`, `commondir`, `core.worktree`)
/// component-by-component WITHOUT collapsing `junction/..` or `regular_file/..` prior to
/// symlink/reparse/directory verification (R4 P1 #4, R5 P2). Preserves UNC prefixes (`\\?\UNC\`).
fn resolve_path_step_by_step_no_follow(base: &Path, raw: &str) -> Option<std::path::PathBuf> {
    use std::path::{Component, PathBuf};

    let raw_path = Path::new(raw);
    let normalized_target = crate::artifact_fs::normalize_windows_verbatim_prefix(raw_path).ok()?;
    let target = normalized_target.as_path();
    let mut cur = if target.is_absolute() {
        PathBuf::new()
    } else {
        // Preserve UNC namespaces (`\\?\UNC\server\share` -> `\\server\share`) rather than
        // stripping `\\?\` blindly into a relative `UNC\` path (R5 P2, R7 P2).
        let normalized_base = crate::artifact_fs::normalize_windows_verbatim_prefix(base).ok()?;
        crate::artifact_fs::reject_symlink_or_reparse_ancestors_existing(&normalized_base).ok()?;
        let base_meta = std::fs::symlink_metadata(&normalized_base).ok()?;
        if crate::artifact_fs::is_symlink_or_reparse(&base_meta) || !base_meta.is_dir() {
            return None;
        }
        normalized_base
    };

    let comps: Vec<Component<'_>> = target.components().collect();
    let last_idx = comps.len().saturating_sub(1);
    for (idx, comp) in comps.iter().enumerate() {
        let is_last = idx == last_idx;
        match comp {
            Component::Prefix(p) => cur.push(p.as_os_str()),
            Component::RootDir => cur.push(comp.as_os_str()),
            Component::CurDir => {}
            Component::Normal(seg) => {
                cur.push(seg);
                let meta = std::fs::symlink_metadata(&cur).ok()?;
                if crate::artifact_fs::is_symlink_or_reparse(&meta) {
                    return None;
                }
                // Every traversed non-leaf component MUST be a real directory (blocks `file/..`, R5 P2).
                if !is_last && !meta.is_dir() {
                    return None;
                }
            }
            Component::ParentDir => {
                // Verify current path is a non-reparse directory BEFORE popping it!
                let before_meta = std::fs::symlink_metadata(&cur).ok()?;
                if crate::artifact_fs::is_symlink_or_reparse(&before_meta) || !before_meta.is_dir()
                {
                    return None;
                }
                if !cur.pop() {
                    return None;
                }
                let meta = std::fs::symlink_metadata(&cur).ok()?;
                if crate::artifact_fs::is_symlink_or_reparse(&meta) || !meta.is_dir() {
                    return None;
                }
            }
        }
    }
    crate::artifact_fs::reject_symlink_or_reparse_ancestors_existing(&cur).ok()?;
    Some(cur)
}

fn is_real_git_metadata_root(dir: &Path) -> bool {
    let head_ok = std::fs::symlink_metadata(dir.join("HEAD"))
        .map(|m| !crate::artifact_fs::is_symlink_or_reparse(&m) && m.is_file())
        .unwrap_or(false);
    let objects_ok = std::fs::symlink_metadata(dir.join("objects"))
        .map(|m| !crate::artifact_fs::is_symlink_or_reparse(&m) && m.is_dir())
        .unwrap_or(false);
    head_ok && objects_ok
}

/// Parses a Git INI config value supporting quoting, escapes (`\"`, `\\`, `\n`, `\t`, `\b`),
/// and unquoted trailing `#`/`;` comments (R5 P2).
fn parse_git_ini_value(raw: &str) -> Option<String> {
    let mut out = String::new();
    let mut in_quotes = false;
    let mut chars = raw.trim_start().chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '"' {
            in_quotes = !in_quotes;
            continue;
        }
        if ch == '\\' {
            match chars.next() {
                Some('"') => out.push('"'),
                Some('\\') => out.push('\\'),
                Some('n') => out.push('\n'),
                Some('t') => out.push('\t'),
                Some('b') => out.push('\u{0008}'),
                Some(other) => out.push(other),
                None => return None,
            }
            continue;
        }
        if !in_quotes && (ch == '#' || ch == ';') {
            break;
        }
        out.push(ch);
    }
    if in_quotes {
        return None;
    }
    // Trim trailing unquoted whitespace (already respected quoted spaces by stopping at quote end;
    // trim_end on unquoted tail).
    let trimmed = if raw.trim_end().ends_with('"') {
        out
    } else {
        out.trim_end().to_string()
    };
    Some(trimmed)
}

/// Joins Git INI line continuations (lines ending with an unescaped trailing `\` OUTSIDE an
/// unquoted `#`/`;` comment) into logical lines (R5 P2, R7 P2).
fn join_git_ini_logical_lines(config_text: &str) -> Vec<String> {
    let mut logical = Vec::new();
    let mut current = String::new();
    let mut in_quotes = false;
    for raw_line in config_text.lines() {
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        let mut escaped = false;
        let mut in_comment = false;
        let mut continues = false;
        let mut chars = line.chars().peekable();
        while let Some(ch) = chars.next() {
            if in_comment {
                break;
            }
            if escaped {
                escaped = false;
                continue;
            }
            if ch == '\\' {
                if chars.peek().is_none() {
                    continues = true;
                    break;
                }
                escaped = true;
                continue;
            }
            if ch == '"' {
                in_quotes = !in_quotes;
                continue;
            }
            if !in_quotes && (ch == '#' || ch == ';') {
                in_comment = true;
            }
        }
        if continues {
            current.push_str(&line[..line.len() - 1]);
        } else {
            current.push_str(line);
            logical.push(std::mem::take(&mut current));
            in_quotes = false;
        }
    }
    if !current.is_empty() {
        logical.push(current);
    }
    logical
}

/// Parses the LAST `worktree = <path>` assignment inside `[core]` in a Git `config` file,
/// supporting same-line `[core] worktree = ...` assignments, recording EVERY assignment
/// (including empty `worktree = ""` which clears any earlier path), and validating the final
/// value (R5 P2, R7 P2).
fn parse_git_config_core_worktree(config_text: &str) -> Option<String> {
    let mut in_core = false;
    let mut last_assignment: Option<Option<String>> = None;
    for line in join_git_ini_logical_lines(config_text) {
        let mut rest = line.trim();
        if rest.is_empty() || rest.starts_with('#') || rest.starts_with(';') {
            continue;
        }
        if let Some(after_open) = rest.strip_prefix('[') {
            let mut close_idx = None;
            let mut in_q = false;
            let mut esc = false;
            for (idx, ch) in after_open.char_indices() {
                if esc {
                    esc = false;
                    continue;
                }
                match ch {
                    '\\' if in_q => esc = true,
                    '"' => in_q = !in_q,
                    ']' if !in_q => {
                        close_idx = Some(idx);
                        break;
                    }
                    _ => {}
                }
            }
            let Some(ci) = close_idx else {
                continue;
            };
            let section = after_open[..ci].trim();
            in_core = section.eq_ignore_ascii_case("core");
            rest = after_open[ci + 1..].trim();
            if rest.is_empty() || rest.starts_with('#') || rest.starts_with(';') {
                continue;
            }
        }
        if in_core {
            if let Some((k, v)) = rest.split_once('=') {
                if k.trim().eq_ignore_ascii_case("worktree") {
                    last_assignment = Some(parse_git_ini_value(v));
                }
            }
        }
    }
    match last_assignment {
        Some(Some(val)) if !val.is_empty() && !val.chars().any(char::is_control) => Some(val),
        _ => None,
    }
}

/// Validates an external Git worktree or absorbed submodule `gitdir` (#4, R3/R4 P1 #4 & P2):
/// - Worktree (`<common>/worktrees/<name>`): requires valid `commondir` -> real Git root
///   (`HEAD` + `objects`), parent match, AND no-follow `gitdir` back-pointer resolving strictly
///   to `canonical_repo/.git`.
/// - Absorbed submodule (`<super_git>/modules/<name...>`): requires an ancestor `modules` dir
///   directly under a real Git root (`HEAD` + `objects`), real Git metadata in `canonical_gitdir`
///   (`HEAD` + `objects`), AND `[core] worktree` in `config` resolving (no-follow) to `canonical_repo`.
fn verify_external_git_metadata_dir(canonical_repo: &Path, canonical_gitdir: &Path) -> bool {
    let Some(parent_dir) = canonical_gitdir.parent() else {
        return false;
    };
    let parent_name = parent_dir
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("");

    // Case 1: Linked Git worktree (`<common>/worktrees/<name>`).
    if parent_name == "worktrees" {
        let commondir_path = canonical_gitdir.join("commondir");
        let Some(commondir_raw) =
            read_regular_file_bounded(&commondir_path, MAX_GIT_META_READ_BYTES)
        else {
            return false;
        };
        let trimmed = commondir_raw.trim();
        if trimmed.is_empty()
            || trimmed.contains('\n')
            || trimmed.contains('\r')
            || trimmed.chars().any(char::is_control)
        {
            return false;
        }
        let Some(resolved_common) = resolve_path_step_by_step_no_follow(canonical_gitdir, trimmed)
        else {
            return false;
        };
        let Ok(common_meta) = std::fs::symlink_metadata(&resolved_common) else {
            return false;
        };
        if crate::artifact_fs::is_symlink_or_reparse(&common_meta) || !common_meta.is_dir() {
            return false;
        }
        let Ok(canonical_common) = std::fs::canonicalize(&resolved_common) else {
            return false;
        };
        if parent_dir != canonical_common.join("worktrees") {
            return false;
        }
        if !is_real_git_metadata_root(&canonical_common) {
            return false;
        }

        // Strict no-follow back-pointer verification to `canonical_repo/.git` file.
        let back_ptr_path = canonical_gitdir.join("gitdir");
        let Some(back_raw) = read_regular_file_bounded(&back_ptr_path, MAX_GIT_META_READ_BYTES)
        else {
            return false;
        };
        let back_trimmed = back_raw.trim();
        if back_trimmed.is_empty()
            || back_trimmed.contains('\n')
            || back_trimmed.contains('\r')
            || back_trimmed.chars().any(char::is_control)
        {
            return false;
        }
        let Some(resolved_back) =
            resolve_path_step_by_step_no_follow(canonical_gitdir, back_trimmed)
        else {
            return false;
        };
        let Ok(back_meta) = std::fs::symlink_metadata(&resolved_back) else {
            return false;
        };
        if crate::artifact_fs::is_symlink_or_reparse(&back_meta) || !back_meta.is_file() {
            return false;
        }
        let Ok(canonical_back) = std::fs::canonicalize(&resolved_back) else {
            return false;
        };
        let Ok(expected_dot_git) = std::fs::canonicalize(canonical_repo.join(".git")) else {
            return false;
        };
        return canonical_back == expected_dot_git;
    }

    // Case 2: Standard absorbed Git submodule (`<super_git>/modules/<name...>`).
    let mut ancestor_opt = canonical_gitdir.parent();
    let mut super_git_root: Option<&Path> = None;
    while let Some(anc) = ancestor_opt {
        if anc.file_name().and_then(|n| n.to_str()) == Some("modules") {
            if let Some(candidate_root) = anc.parent() {
                if is_real_git_metadata_root(candidate_root) {
                    super_git_root = Some(candidate_root);
                    break;
                }
            }
        }
        ancestor_opt = anc.parent();
    }
    if super_git_root.is_none() || !is_real_git_metadata_root(canonical_gitdir) {
        return false;
    }
    let config_path = canonical_gitdir.join("config");
    let Some(config_text) = read_regular_file_bounded(&config_path, MAX_GIT_META_READ_BYTES) else {
        return false;
    };
    let Some(wt_raw) = parse_git_config_core_worktree(&config_text) else {
        return false;
    };
    let Some(resolved_wt) = resolve_path_step_by_step_no_follow(canonical_gitdir, &wt_raw) else {
        return false;
    };
    let Ok(wt_meta) = std::fs::symlink_metadata(&resolved_wt) else {
        return false;
    };
    if crate::artifact_fs::is_symlink_or_reparse(&wt_meta) || !wt_meta.is_dir() {
        return false;
    }
    let Ok(canonical_wt) = std::fs::canonicalize(&resolved_wt) else {
        return false;
    };
    canonical_wt == canonical_repo
}

/// Safe, bounded, no-symlink Git branch reader for `<repo_path>/.git/HEAD` (run on blocking pool).
/// Rejects symlinks/reparse points, oversized/non-regular files, unverified external `gitdir:`
/// escapes, and refnames violating Git `check-ref-format` (#4, #8).
pub fn detect_git_branch_safe(repo_path: &str) -> Option<String> {
    let repo_dir = Path::new(repo_path);
    crate::artifact_fs::reject_symlink_or_reparse_ancestors_existing(repo_dir).ok()?;
    let repo_meta = std::fs::symlink_metadata(repo_dir).ok()?;
    if crate::artifact_fs::is_symlink_or_reparse(&repo_meta) || !repo_meta.is_dir() {
        return None;
    }
    let canonical_repo = std::fs::canonicalize(repo_dir).ok()?;
    let dot_git = repo_dir.join(".git");
    let dot_git_meta = std::fs::symlink_metadata(&dot_git).ok()?;
    if crate::artifact_fs::is_symlink_or_reparse(&dot_git_meta) {
        return None;
    }

    let head_path = if dot_git_meta.is_dir() {
        dot_git.join("HEAD")
    } else if dot_git_meta.is_file() {
        let content = read_regular_file_bounded(&dot_git, MAX_GIT_META_READ_BYTES)?;
        let gitdir_raw = content.trim().strip_prefix("gitdir:")?.trim();
        if gitdir_raw.is_empty()
            || gitdir_raw.contains('\n')
            || gitdir_raw.contains('\r')
            || gitdir_raw.chars().any(char::is_control)
        {
            return None;
        }
        let resolved = resolve_path_step_by_step_no_follow(repo_dir, gitdir_raw)?;
        let target_meta = std::fs::symlink_metadata(&resolved).ok()?;
        if crate::artifact_fs::is_symlink_or_reparse(&target_meta) || !target_meta.is_dir() {
            return None;
        }
        let canonical_gitdir = std::fs::canonicalize(&resolved).ok()?;
        let inside_repo = canonical_gitdir.starts_with(&canonical_repo);
        if !inside_repo && !verify_external_git_metadata_dir(&canonical_repo, &canonical_gitdir) {
            return None;
        }
        canonical_gitdir.join("HEAD")
    } else {
        return None;
    };

    let head = read_regular_file_bounded(&head_path, MAX_GIT_META_READ_BYTES)?;
    let trimmed = head.trim();
    if trimmed.contains('\n') || trimmed.contains('\r') || trimmed.chars().any(char::is_control) {
        return None;
    }
    if let Some(ref_path) = trimmed.strip_prefix("ref:") {
        let r = ref_path.trim();
        let branch = r.strip_prefix("refs/heads/")?;
        if !is_valid_git_branch_name(branch) {
            return None;
        }
        Some(branch.to_string())
    } else if matches!(trimmed.len(), 40 | 64) && trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        Some(trimmed[..7].to_string())
    } else {
        None
    }
}

/// Grid footprint of a Project Carpet object (quarter turns swap width and height).
pub fn extract_rug_bounds(obj: &TownObject) -> ProjectRugBounds {
    let read_dim = |key: &str| -> u32 {
        obj.metadata
            .get(key)
            .and_then(Value::as_u64)
            .and_then(|v| u32::try_from(v).ok())
            .filter(|&v| v >= 1 && v <= 32)
            .unwrap_or(4)
    };
    let raw_w = read_dim("w");
    let raw_h = read_dim("h");
    // Quarter-turn rotations (`1=SW`, `3=NE`) swap width & height along the isometric axes (#14).
    let (w, h) = if obj.rot % 2 == 1 {
        (raw_h, raw_w)
    } else {
        (raw_w, raw_h)
    };
    ProjectRugBounds {
        gx: obj.gx,
        gz: obj.gz,
        w,
        h,
    }
}

const RUG_DIMENSION_KEYS: [&str; 2] = ["w", "h"];

fn rug_dimensions(object: &TownObject) -> Map<String, Value> {
    RUG_DIMENSION_KEYS
        .into_iter()
        .filter_map(|key| {
            object
                .metadata
                .get(key)
                .map(|value| (key.to_owned(), value.clone()))
        })
        .collect()
}

fn validate_rug_dimension(dimension: Option<u64>) -> CoreResult<()> {
    if dimension.is_some_and(|value| (1..=32).contains(&value)) {
        Ok(())
    } else {
        Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "Project Carpet dimensions must be integers between 1 and 32",
        ))
    }
}

async fn validate_rug_placement(tx: &mut SqliteConnection, object: &TownObject) -> CoreResult<()> {
    let bounds = extract_rug_bounds(object);
    validate_layout_coord(bounds.gx, bounds.gz)?;
    let right = i64::from(bounds.gx) + i64::from(bounds.w);
    let bottom = i64::from(bounds.gz) + i64::from(bounds.h);
    validate_layout_coord((right - 1) as i32, (bottom - 1) as i32)?;
    let rows = sqlx::query(
        "SELECT id, kind, asset_id, gx, gz, rot, project_id, metadata_json
         FROM town_objects WHERE kind = 'rug_pod' AND id != ? AND gx < ? AND gz < ?",
    )
    .bind(&object.id)
    .bind(right)
    .bind(bottom)
    .fetch_all(tx)
    .await
    .map_err(|error| CoreError::Storage(error.to_string()))?;
    for row in rows {
        let other = extract_rug_bounds(&row_to_town_object(&row)?);
        if i64::from(other.gx) + i64::from(other.w) > i64::from(bounds.gx)
            && i64::from(other.gz) + i64::from(other.h) > i64::from(bounds.gz)
        {
            return Err(CoreError::rejected(
                RejectionCode::Conflict,
                "Project Carpets cannot overlap",
            ));
        }
    }
    Ok(())
}

async fn ensure_project_exists_tx(
    tx: &mut sqlx::SqliteConnection,
    project_id: &str,
) -> CoreResult<()> {
    let exists: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM projects WHERE id = ?")
        .bind(project_id)
        .fetch_one(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
    if exists == 0 {
        return Err(CoreError::NotFound(format!("project `{project_id}`")));
    }
    Ok(())
}

async fn count_project_anchors_tx(
    tx: &mut sqlx::SqliteConnection,
    project_id: &str,
) -> CoreResult<i64> {
    sqlx::query_scalar(
        "SELECT COUNT(*) FROM town_objects WHERE project_id = ? AND kind IN ('coding_desk', 'rug_pod')",
    )
    .bind(project_id)
    .fetch_one(&mut *tx)
    .await
    .map_err(|e| CoreError::Storage(e.to_string()))
}

struct WorkspaceSummaryCounters {
    worktree_counts: HashMap<String, u32>,
    approval_counts: HashMap<String, u32>,
    open_quest_counts: HashMap<String, u32>,
    spend_by_proj: HashMap<String, f64>,
    turns_by_proj: HashMap<String, u32>,
}

pub(super) async fn get_project_tx(
    conn: &mut SqliteConnection,
    project_id: &str,
) -> CoreResult<ProjectPod> {
    Ok(project_with_cli_policy_tx(conn, project_id).await?.0)
}

async fn project_with_cli_policy_tx(
    conn: &mut SqliteConnection,
    project_id: &str,
) -> CoreResult<(ProjectPod, crate::ids::PolicyRevision)> {
    let row = sqlx::query(
        "SELECT id, name, repo_path, repo_trust_hash, default_approval_mode, accent_color, shape_glyph, collaboration_mode, coordinator_seat_id, whiteboard_object_id, policy_revision, cli_policy_revision, orphaned_at, created_at, agent_wakes, agent_turns_per_minute, use_worktrees, default_models, custom_instructions_md, worktree_base_branch, worktree_branch_prefix, auto_cleanup_worktrees_on_retire, default_autonomy_mode, wake_debounce_seconds, max_concurrent_turns
         FROM projects WHERE id = ?",
    )
    .bind(project_id)
    .fetch_optional(conn)
    .await
    .map_err(|e| CoreError::Storage(e.to_string()))?
    .ok_or_else(|| CoreError::NotFound(format!("project `{project_id}`")))?;

    Ok((row_to_project(&row)?, row.get("cli_policy_revision")))
}

async fn list_projects_tx(conn: &mut sqlx::SqliteConnection) -> CoreResult<Vec<ProjectPod>> {
    let rows = sqlx::query(
        "SELECT id, name, repo_path, repo_trust_hash, default_approval_mode, accent_color, shape_glyph, collaboration_mode, coordinator_seat_id, whiteboard_object_id, policy_revision, orphaned_at, created_at, agent_wakes, agent_turns_per_minute, use_worktrees, default_models, custom_instructions_md, worktree_base_branch, worktree_branch_prefix, auto_cleanup_worktrees_on_retire, default_autonomy_mode, wake_debounce_seconds, max_concurrent_turns
         FROM projects ORDER BY created_at_ms ASC",
    )
    .fetch_all(&mut *conn)
    .await
    .map_err(|e| CoreError::Storage(e.to_string()))?;

    rows.iter().map(row_to_project).collect()
}

async fn list_tiles_tx(conn: &mut sqlx::SqliteConnection) -> CoreResult<Vec<TownTile>> {
    let rows = sqlx::query("SELECT gx, gz, tile_kind, variant FROM town_tiles ORDER BY gx, gz")
        .fetch_all(&mut *conn)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
    Ok(rows
        .into_iter()
        .map(|r| TownTile {
            gx: r.get("gx"),
            gz: r.get("gz"),
            tile_kind: r.get("tile_kind"),
            variant: r.get("variant"),
        })
        .collect())
}

async fn list_walls_tx(conn: &mut sqlx::SqliteConnection) -> CoreResult<Vec<TownWall>> {
    let rows = sqlx::query("SELECT side, slot, style FROM town_walls ORDER BY side, slot")
        .fetch_all(&mut *conn)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
    rows.iter()
        .map(|r| {
            Ok(TownWall {
                side: parse_enum(r.get::<&str, _>("side"))?,
                slot: r.get("slot"),
                style: r.get("style"),
            })
        })
        .collect()
}

async fn wall_style_tx(
    conn: &mut sqlx::SqliteConnection,
    side: WallSide,
    slot: i32,
) -> CoreResult<Option<String>> {
    sqlx::query_scalar("SELECT style FROM town_walls WHERE side = ? AND slot = ?")
        .bind(enum_str(&side)?)
        .bind(slot)
        .fetch_optional(&mut *conn)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))
}

fn row_to_town_object(row: &sqlx::sqlite::SqliteRow) -> CoreResult<TownObject> {
    let id: String = row.get("id");
    let kind_str: String = row.get("kind");
    let rot = decode_row_rot(row, &id)?;
    let meta_raw: String = row.get("metadata_json");
    let metadata: Map<String, Value> = serde_json::from_str(&meta_raw)?;
    Ok(TownObject {
        id,
        kind: parse_enum(&kind_str)?,
        asset_id: row.get("asset_id"),
        gx: row.get("gx"),
        gz: row.get("gz"),
        rot,
        project_id: row.get("project_id"),
        metadata,
    })
}

async fn list_objects_tx(conn: &mut sqlx::SqliteConnection) -> CoreResult<Vec<TownObject>> {
    let rows = sqlx::query(
        "SELECT id, kind, asset_id, gx, gz, rot, project_id, metadata_json FROM town_objects ORDER BY id",
    )
    .fetch_all(&mut *conn)
    .await
    .map_err(|e| CoreError::Storage(e.to_string()))?;

    rows.iter().map(row_to_town_object).collect()
}

async fn read_layout_snapshot_tx(conn: &mut SqliteConnection) -> CoreResult<CampusLayoutExport> {
    let tiles = list_tiles_tx(conn).await?;
    let walls = list_walls_tx(conn).await?;
    let rows = sqlx::query(
        "SELECT id, kind, asset_id, gx, gz, rot, project_id, metadata_json FROM town_objects
         WHERE kind = 'decor' AND project_id IS NULL ORDER BY id",
    )
    .fetch_all(conn)
    .await
    .map_err(|err| CoreError::Storage(err.to_string()))?;
    Ok(CampusLayoutExport {
        schema_version: CAMPUS_LAYOUT_EXPORT_SCHEMA_VERSION,
        exported_at: Utc::now(),
        tiles,
        decor: rows
            .iter()
            .map(row_to_town_object)
            .collect::<CoreResult<_>>()?,
        walls,
    })
}

async fn export_layout_tx(conn: &mut SqliteConnection) -> CoreResult<CampusLayoutExport> {
    let layout = read_layout_snapshot_tx(conn).await?;
    layout.validate()?;
    Ok(layout)
}

fn layout_diff(before: CampusLayoutExport, after: &CampusLayoutExport) -> Vec<BuildEditRequest> {
    let old_tiles: HashMap<_, _> = before
        .tiles
        .iter()
        .map(|tile| ((tile.gx, tile.gz), tile))
        .collect();
    let new_tiles: HashSet<_> = after.tiles.iter().map(|tile| (tile.gx, tile.gz)).collect();
    let old_decor: HashMap<_, _> = before
        .decor
        .iter()
        .map(|obj| (obj.id.as_str(), obj))
        .collect();
    let new_decor: HashMap<_, _> = after
        .decor
        .iter()
        .map(|obj| (obj.id.as_str(), obj))
        .collect();
    let mut edits = Vec::new();
    for tile in &before.tiles {
        if !new_tiles.contains(&(tile.gx, tile.gz)) {
            edits.push(BuildEditRequest::RemoveTile {
                gx: tile.gx,
                gz: tile.gz,
            });
        }
    }
    for tile in &after.tiles {
        if old_tiles.get(&(tile.gx, tile.gz)).copied() != Some(tile) {
            edits.push(BuildEditRequest::SetTile { tile: tile.clone() });
        }
    }
    let old_walls: HashMap<_, _> = before
        .walls
        .iter()
        .map(|wall| ((wall.side, wall.slot), wall))
        .collect();
    let new_walls: HashSet<_> = after.walls.iter().map(|wall| (wall.side, wall.slot)).collect();
    for wall in &before.walls {
        if !new_walls.contains(&(wall.side, wall.slot)) {
            edits.push(BuildEditRequest::RemoveWall {
                side: wall.side,
                slot: wall.slot,
            });
        }
    }
    for wall in &after.walls {
        if old_walls.get(&(wall.side, wall.slot)).copied() != Some(wall) {
            edits.push(BuildEditRequest::SetWall { wall: wall.clone() });
        }
    }
    // The Coin Mint is never removed or duplicated: a layout can only move it. A file Mint under
    // another id (another guildhouse, or a file without ids) moves the local one there.
    let is_mint = |obj: &TownObject| obj.asset_id == COIN_MINT_ASSET_ID;
    let local_mint = before.decor.iter().find(|obj| is_mint(obj));
    let file_mint = after.decor.iter().find(|obj| is_mint(obj));
    if let (Some(local), Some(file)) = (local_mint, file_mint) {
        if !new_decor.get(local.id.as_str()).copied().is_some_and(is_mint)
            && (local.gx, local.gz, local.rot) != (file.gx, file.gz, file.rot)
        {
            edits.push(BuildEditRequest::MoveObject {
                object_id: local.id.clone(),
                gx: file.gx,
                gz: file.gz,
                rot: file.rot,
                project_id: None,
                clear_project_id: false,
                rug_size: None,
            });
        }
    }
    for obj in &before.decor {
        if !is_mint(obj) && new_decor.get(obj.id.as_str()).copied() != Some(obj) {
            edits.push(BuildEditRequest::RemoveObject {
                object_id: obj.id.clone(),
            });
        }
    }
    for obj in &after.decor {
        match old_decor.get(obj.id.as_str()).copied() {
            Some(old) if old == obj => {}
            Some(old) if is_mint(old) => {
                if is_mint(obj) && (old.gx, old.gz, old.rot) != (obj.gx, obj.gz, obj.rot) {
                    edits.push(BuildEditRequest::MoveObject {
                        object_id: obj.id.clone(),
                        gx: obj.gx,
                        gz: obj.gz,
                        rot: obj.rot,
                        project_id: None,
                        clear_project_id: false,
                        rug_size: None,
                    });
                }
            }
            _ if is_mint(obj) => {}
            _ => edits.push(BuildEditRequest::PlaceObject {
                object: obj.clone(),
            }),
        }
    }
    edits
}

/// Loads scope-filtered `ProjectRugBounds` strictly from `town_objects` where `kind = 'rug_pod'`
/// and `project_id IN (project_ids)`, preserving the exact `ORDER BY id ASC` + `extract_rug_bounds`
/// rule used by `assemble_project_workspace_summaries` (P2 #9). Never queries out-of-scope projects
/// or non-rug objects.
async fn load_project_rug_bounds_tx(
    conn: &mut sqlx::SqliteConnection,
    project_ids: &[&str],
) -> CoreResult<HashMap<ProjectId, ProjectRugBounds>> {
    let mut bounds = HashMap::new();
    if project_ids.is_empty() {
        return Ok(bounds);
    }
    for chunk in project_ids.chunks(500) {
        let mut qb = sqlx::QueryBuilder::<sqlx::Sqlite>::new(
            "SELECT id, kind, asset_id, gx, gz, rot, project_id, metadata_json
             FROM town_objects
             WHERE kind = 'rug_pod' AND project_id IN (",
        );
        {
            let mut separated = qb.separated(", ");
            for pid in chunk {
                separated.push_bind(*pid);
            }
        }
        qb.push(") ORDER BY id ASC");
        let rows = qb
            .build()
            .fetch_all(&mut *conn)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        for row in rows {
            let obj = row_to_town_object(&row)?;
            if let Some(pid) = obj.project_id.clone() {
                bounds
                    .entry(pid)
                    .or_insert_with(|| extract_rug_bounds(&obj));
            }
        }
    }
    Ok(bounds)
}

async fn collect_workspace_counters_tx(
    conn: &mut sqlx::SqliteConnection,
) -> CoreResult<WorkspaceSummaryCounters> {
    let now = Utc::now();
    let now_ms = now.timestamp_millis();
    let one_hour_ago_ms = now_ms - 3_600_000;
    let day_start_ms = start_of_utc_day_ms(now);

    let mut worktree_counts: HashMap<String, u32> = HashMap::new();
    for row in sqlx::query(
        "SELECT s.project_id AS project_id, COUNT(*) AS cnt
         FROM worktree_bindings w
         JOIN seat_instances s ON s.seat_id = w.seat_id
         WHERE w.state = 'active'
           AND (w.lease_holder_connection_id IS NOT NULL OR w.worktree_path != w.repo_common_dir)
         GROUP BY s.project_id",
    )
    .fetch_all(&mut *conn)
    .await
    .map_err(|e| CoreError::Storage(e.to_string()))?
    {
        let pid: String = row.get("project_id");
        let cnt: i64 = row.get("cnt");
        worktree_counts.insert(pid, u32::try_from(cnt.max(0)).unwrap_or(u32::MAX));
    }

    let mut approval_counts: HashMap<String, u32> = HashMap::new();
    for row in sqlx::query(
        "SELECT s.project_id AS project_id, COUNT(*) AS cnt
         FROM approvals a
         JOIN seat_instances s ON s.seat_id = a.seat_id
         WHERE a.decision_state = 'pending'
           AND a.vendor_resolution = 'open'
           AND (a.expires_at_ms IS NULL OR a.expires_at_ms > ?)
         GROUP BY s.project_id",
    )
    .bind(now_ms)
    .fetch_all(&mut *conn)
    .await
    .map_err(|e| CoreError::Storage(e.to_string()))?
    {
        let pid: String = row.get("project_id");
        let cnt: i64 = row.get("cnt");
        approval_counts.insert(pid, u32::try_from(cnt.max(0)).unwrap_or(u32::MAX));
    }

    let mut open_quest_counts: HashMap<String, u32> = HashMap::new();
    for row in sqlx::query(
        "SELECT project_id, COUNT(*) AS cnt
         FROM whiteboard_tasks
         WHERE status NOT IN ('done', 'archived')
         GROUP BY project_id",
    )
    .fetch_all(&mut *conn)
    .await
    .map_err(|e| CoreError::Storage(e.to_string()))?
    {
        let pid: String = row.get("project_id");
        let cnt: i64 = row.get("cnt");
        open_quest_counts.insert(pid, u32::try_from(cnt.max(0)).unwrap_or(u32::MAX));
    }

    let mut spend_by_proj: HashMap<String, f64> = HashMap::new();
    for row in sqlx::query(
        "SELECT s.project_id AS project_id, COALESCE(u.estimated_cost_usd, 0.0) AS cost_usd
         FROM usage_samples u
         JOIN seat_instances s ON s.seat_id = u.seat_id
         WHERE u.observed_at_ms >= ?
           AND u.harness_turn_id != '__watermark__'",
    )
    .bind(day_start_ms)
    .fetch_all(&mut *conn)
    .await
    .map_err(|e| CoreError::Storage(e.to_string()))?
    {
        let pid: String = row.get("project_id");
        let cost: f64 = row.get("cost_usd");
        if cost.is_finite() && cost > 0.0 {
            *spend_by_proj.entry(pid).or_insert(0.0) += cost;
        }
    }

    let mut turns_by_proj: HashMap<String, u32> = HashMap::new();
    for row in sqlx::query(
        "SELECT s.project_id AS project_id, COUNT(*) AS cnt
         FROM operations o
         JOIN seat_instances s ON s.seat_id = o.seat_id
         WHERE o.created_at_ms >= ?
           AND (o.state != 'failed' OR o.connection_id IS NOT NULL)
         GROUP BY s.project_id",
    )
    .bind(one_hour_ago_ms)
    .fetch_all(&mut *conn)
    .await
    .map_err(|e| CoreError::Storage(e.to_string()))?
    {
        let pid: String = row.get("project_id");
        let cnt: i64 = row.get("cnt");
        turns_by_proj.insert(pid, u32::try_from(cnt.max(0)).unwrap_or(u32::MAX));
    }

    Ok(WorkspaceSummaryCounters {
        worktree_counts,
        approval_counts,
        open_quest_counts,
        spend_by_proj,
        turns_by_proj,
    })
}

async fn assemble_project_workspace_summaries(
    projects: &[ProjectPod],
    objects: &[TownObject],
    seats: &[SeatInstance],
    counters: WorkspaceSummaryCounters,
) -> CoreResult<Vec<ProjectWorkspaceSummary>> {
    let repo_targets: Vec<(ProjectId, String)> = projects
        .iter()
        .filter_map(|p| p.repo_path.as_ref().map(|r| (p.id.clone(), r.clone())))
        .collect();
    let branches: HashMap<ProjectId, Option<String>> = if repo_targets.is_empty() {
        HashMap::new()
    } else {
        tokio::task::spawn_blocking(move || {
            repo_targets
                .into_iter()
                .map(|(pid, repo)| {
                    let branch = detect_git_branch_safe(&repo);
                    (pid, branch)
                })
                .collect()
        })
        .await
        .unwrap_or_default()
    };

    let mut out = Vec::with_capacity(projects.len());
    for project in projects {
        let active_seat_count = u32::try_from(
            seats
                .iter()
                .filter(|s| {
                    s.project_id == project.id
                        && s.lifecycle_state == crate::domain::SeatLifecycleState::Active
                })
                .count(),
        )
        .unwrap_or(u32::MAX);

        let rug_obj = objects.iter().find(|o| {
            o.kind == StationKind::RugPod && o.project_id.as_deref() == Some(&project.id)
        });
        let rug_object_id = rug_obj.map(|o| o.id.clone());
        let rug_bounds = rug_obj.map(extract_rug_bounds);
        let git_branch = branches.get(&project.id).cloned().flatten();

        out.push(ProjectWorkspaceSummary {
            project_id: project.id.clone(),
            repo_path: project.repo_path.clone(),
            git_branch,
            active_worktree_count: *counters.worktree_counts.get(&project.id).unwrap_or(&0),
            active_seat_count,
            pending_approval_count: *counters.approval_counts.get(&project.id).unwrap_or(&0),
            open_quest_count: *counters.open_quest_counts.get(&project.id).unwrap_or(&0),
            rug_object_id,
            rug_bounds,
            spend_today_usd: *counters.spend_by_proj.get(&project.id).unwrap_or(&0.0),
            turns_this_hour: *counters.turns_by_proj.get(&project.id).unwrap_or(&0),
        });
    }
    Ok(out)
}

/// Private internal SQLite undo envelope stored in `build_undo_log.inverse_request_json` (#5).
/// Captures exact prior `orphaned_at` timestamps, `seat_instances.seat_object_id` bindings, and
/// `projects.whiteboard_object_id` bindings for every entity affected by a forward edit or batch
/// so undo restores exact pre-edit state without exposing internal mutations on public IPC.
#[derive(Debug, Clone, Default)]
struct BuildUndoSnapshot {
    prior_orphaned_at: Vec<(ProjectId, Option<String>)>,
    prior_seat_object_ids: Vec<(SeatId, Option<ObjectId>)>,
    prior_whiteboard_object_ids: Vec<(ProjectId, Option<ObjectId>)>,
    prior_rug_dimensions: Vec<(ObjectId, Map<String, Value>)>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(untagged)]
enum StoredBuildUndoPayload {
    WithSnapshot {
        inverse: BuildEditRequest,
        prior_orphaned_at: Vec<(ProjectId, Option<String>)>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        prior_seat_object_ids: Vec<(SeatId, Option<ObjectId>)>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        prior_whiteboard_object_ids: Vec<(ProjectId, Option<ObjectId>)>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        prior_rug_dimensions: Vec<(ObjectId, Map<String, Value>)>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        purchases: Vec<FurniturePurchase>,
    },
    // Imports can exceed the client batch cap or be a no-op.
    LayoutImport {
        layout_inverse: BuildEditRequest,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        purchases: Vec<FurniturePurchase>,
    },
}

impl StoredBuildUndoPayload {
    fn purchases(&self) -> &[FurniturePurchase] {
        match self {
            Self::WithSnapshot { purchases, .. } | Self::LayoutImport { purchases, .. } => {
                purchases
            }
        }
    }

    /// Coins the edit took from the total; `None` when it bought nothing.
    fn coins_spent(&self) -> Option<i64> {
        let coins: i64 = self.purchases().iter().map(|purchase| purchase.coins).sum();
        (coins > 0).then_some(coins)
    }
}

/// Creative Mode and the priced copies placed before a forward build edit.
async fn furniture_before_edit_tx(
    conn: &mut SqliteConnection,
) -> CoreResult<(PricedBeforeEdit, bool)> {
    let creative_mode = load_guild_settings_from(conn).await?.creative_unlock_all;
    Ok((priced_before_edit_tx(conn).await?, creative_mode))
}

async fn capture_prior_orphaned_at_tx(
    tx: &mut sqlx::SqliteConnection,
    project_ids: &[Option<&str>],
) -> CoreResult<Vec<(ProjectId, Option<String>)>> {
    let mut seen: Vec<String> = Vec::new();
    let mut out = Vec::new();
    for pid_opt in project_ids {
        let Some(pid) = pid_opt else {
            continue;
        };
        if seen.iter().any(|s| s == pid) {
            continue;
        }
        seen.push((*pid).to_string());
        let prev_orph: Option<String> =
            sqlx::query_scalar("SELECT orphaned_at FROM projects WHERE id = ?")
                .bind(*pid)
                .fetch_optional(&mut *tx)
                .await
                .map_err(|e| CoreError::Storage(e.to_string()))?
                .flatten();
        out.push(((*pid).to_string(), prev_orph));
    }
    Ok(out)
}

/// Unified anchor recomputation across `coding_desk` and `rug_pod` for every affected project:
/// - If anchor count > 0: clear `orphaned_at = NULL`.
/// - If anchor count == 0: set `orphaned_at = now` only if currently NULL (preserving existing timestamp).
async fn reconcile_project_anchors_tx(
    tx: &mut sqlx::SqliteConnection,
    project_ids: &[Option<&str>],
    now: chrono::DateTime<Utc>,
) -> CoreResult<()> {
    let mut seen: Vec<String> = Vec::new();
    for pid_opt in project_ids {
        let Some(pid) = pid_opt else {
            continue;
        };
        if seen.iter().any(|s| s == pid) {
            continue;
        }
        seen.push((*pid).to_string());
        if count_project_anchors_tx(tx, pid).await? == 0 {
            sqlx::query("UPDATE projects SET orphaned_at = COALESCE(orphaned_at, ?) WHERE id = ?")
                .bind(now.to_rfc3339())
                .bind(*pid)
                .execute(&mut *tx)
                .await
                .map_err(|e| CoreError::Storage(e.to_string()))?;
        } else {
            sqlx::query("UPDATE projects SET orphaned_at = NULL WHERE id = ?")
                .bind(*pid)
                .execute(&mut *tx)
                .await
                .map_err(|e| CoreError::Storage(e.to_string()))?;
        }
    }
    Ok(())
}

impl SqliteStore {
    pub async fn create_project(&self, project: &ProjectPod) -> CoreResult<()> {
        let mut conn = self.pool.acquire().await.map_err(storage_error)?;
        insert_project(&mut conn, project).await
    }

    pub async fn found_project(
        &self,
        request: &CreateProjectPodRequest,
    ) -> CoreResult<(ProjectPod, bool)> {
        self.check_project_founding_epoch(request.expected_daemon_epoch)?;
        validate_single_component_id("clientRequestId", &request.client_request_id)?;
        let draft = &request.draft;
        let draft_json = serde_json::to_string(draft)?;
        let name = validate_project_name(&draft.name)?;
        let accent_color = validate_accent_color(&draft.accent_color)?;
        let shape_glyph = validate_shape_glyph(&draft.shape_glyph)?;
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage_error)?;
        let existing: Option<(String, Option<String>)> = sqlx::query_as(
            "SELECT draft_json, project_id FROM project_founding_requests WHERE client_request_id = ?",
        )
        .bind(&request.client_request_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(storage_error)?;
        if let Some((saved_draft, project_id)) = existing {
            if saved_draft != draft_json {
                return Err(CoreError::rejected(
                    RejectionCode::IdempotencyConflict,
                    "clientRequestId reused with a different Project Pod draft",
                ));
            }
            let id = project_id.ok_or_else(|| {
                CoreError::rejected(
                    RejectionCode::Conflict,
                    "Project Pod founding was abandoned",
                )
            })?;
            tx.commit().await.map_err(storage_error)?;
            return Ok((self.get_project(&id).await?, false));
        }

        let repo_path = validate_local_repo_path(&draft.repo_path)?;
        reject_duplicate_repo_path(&mut tx, &repo_path, None).await?;
        let guild_settings = super::devices::load_guild_settings_from(&mut tx).await?;
        let collaboration_mode = draft
            .collaboration_mode
            .unwrap_or(guild_settings.default_collaboration_mode);
        let default_instructions = {
            let raw = guild_settings.effective_str("newProject.instructions", None);
            validate_custom_instructions(Some(&raw)).ok().flatten()
        };
        let default_worktree_base = guild_settings
            .effective_opt_str("newProject.worktreeBase", None)
            .and_then(|raw| validate_worktree_ref(Some(&raw), false).ok().flatten());
        let default_worktree_prefix = {
            let raw = guild_settings.effective_str("newProject.worktreePrefix", None);
            let trimmed = raw.trim();
            if trimmed.is_empty() || trimmed == "acr/" {
                None
            } else {
                validate_worktree_ref(Some(trimmed), true).ok().flatten()
            }
        };
        let default_max_running = guild_settings
            .effective_opt_u32("newProject.maxRunning", None)
            .map(|v| v.clamp(1, 16));
        let default_max_turns_per_min = guild_settings
            .effective_opt_u32("collab.maxTurnsPerMinute", None)
            .map(|v| v.clamp(1, 120));
        let pod = ProjectPod {
            project_settings: Default::default(),
            custom_instructions_md: default_instructions,
            worktree_base_branch: default_worktree_base,
            worktree_branch_prefix: default_worktree_prefix,
            auto_cleanup_worktrees_on_retire: guild_settings
                .effective_bool("newProject.worktreeCleanup", None),
            default_autonomy_mode: None,
            wake_debounce_seconds: None,
            max_concurrent_turns: default_max_running,
            agent_wakes: guild_settings.effective_bool("collab.peerWake", None),
            agent_turns_per_minute: default_max_turns_per_min,
            use_worktrees: guild_settings.effective_bool("newProject.worktree", None),
            default_models: Default::default(),
            id: format!("pod-{}", uuid::Uuid::new_v4().simple()),
            name,
            repo_path: Some(repo_path),
            repo_trust_hash: None,
            trusted: false,
            default_approval_mode: None,
            accent_color,
            shape_glyph,
            collaboration_mode,
            coordinator_seat_id: None,
            whiteboard_object_id: None,
            policy_revision: 1,
            orphaned_at: None,
            created_at: Utc::now(),
        };
        insert_project(&mut tx, &pod).await?;
        sqlx::query("INSERT INTO project_founding_requests (client_request_id, draft_json, project_id) VALUES (?, ?, ?)")
            .bind(&request.client_request_id).bind(draft_json).bind(&pod.id)
            .execute(&mut *tx).await.map_err(storage_error)?;
        tx.commit().await.map_err(storage_error)?;
        Ok((pod, true))
    }

    pub async fn abandon_unanchored_project(
        &self,
        project_id: &str,
        expected_epoch: i64,
    ) -> CoreResult<()> {
        self.check_project_founding_epoch(expected_epoch)?;
        let removed = sqlx::query(
            "DELETE FROM projects WHERE id = ? AND orphaned_at IS NULL
             AND id IN (SELECT project_id FROM project_founding_requests WHERE anchored = 0)
             AND NOT EXISTS (SELECT 1 FROM town_objects WHERE project_id = projects.id)
             AND NOT EXISTS (SELECT 1 FROM seat_instances WHERE project_id = projects.id)",
        )
        .bind(project_id)
        .execute(&self.pool)
        .await
        .map_err(storage_error)?;
        if removed.rows_affected() != 1 {
            return Err(CoreError::rejected(
                RejectionCode::Conflict,
                "Only a newly founded Project Pod without an anchor can be abandoned",
            ));
        }
        Ok(())
    }

    fn check_project_founding_epoch(&self, expected_epoch: i64) -> CoreResult<()> {
        if self.daemon_epoch != expected_epoch {
            return Err(CoreError::rejected(
                RejectionCode::Conflict,
                "stale Project Pod founding daemonEpoch",
            ));
        }
        Ok(())
    }
}

fn storage_error(error: sqlx::Error) -> CoreError {
    CoreError::Storage(error.to_string())
}

async fn insert_project(conn: &mut SqliteConnection, project: &ProjectPod) -> CoreResult<()> {
    let _ = validate_project_name(&project.name)?;
    let _ = validate_accent_color(&project.accent_color)?;
    let _ = validate_shape_glyph(&project.shape_glyph)?;
    super::management::validate_model_defaults(&project.default_models)?;
    if let Some(mode) = project.default_approval_mode {
        let trust = super::management::trust_from_review_hash(project.repo_trust_hash.as_deref());
        super::seats::require_mode_trust(trust, mode)?;
    }
    let created_at = project.created_at.to_rfc3339();
    let created_at_ms = project.created_at.timestamp_millis();
    sqlx::query(
            "INSERT INTO projects (id, name, repo_path, repo_trust_hash, default_approval_mode, accent_color, shape_glyph, collaboration_mode, policy_revision, created_at, created_at_ms, agent_wakes, agent_turns_per_minute, use_worktrees, default_models, custom_instructions_md, worktree_base_branch, worktree_branch_prefix, auto_cleanup_worktrees_on_retire, default_autonomy_mode, wake_debounce_seconds, max_concurrent_turns)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&project.id)
        .bind(&project.name)
        .bind(&project.repo_path)
        .bind(&project.repo_trust_hash)
        .bind(project.default_approval_mode.as_ref().map(enum_str).transpose()?)
        .bind(&project.accent_color)
        .bind(&project.shape_glyph)
        .bind(enum_str(&project.collaboration_mode)?)
        .bind(project.policy_revision)
        .bind(&created_at)
        .bind(created_at_ms)
        .bind(project.agent_wakes)
        .bind(project.agent_turns_per_minute)
        .bind(project.use_worktrees)
        .bind(model_defaults_json(&project.default_models)?)
        .bind(&project.custom_instructions_md)
        .bind(&project.worktree_base_branch)
        .bind(&project.worktree_branch_prefix)
        .bind(project.auto_cleanup_worktrees_on_retire)
        .bind(project.default_autonomy_mode.as_ref().map(enum_str).transpose()?)
        .bind(project.wake_debounce_seconds)
        .bind(project.max_concurrent_turns)
        .execute(conn)
        .await
        .map_err(storage_error)?;
    Ok(())
}

impl SqliteStore {
    pub async fn list_projects(&self) -> CoreResult<Vec<ProjectPod>> {
        let mut conn = self
            .pool
            .acquire()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        list_projects_tx(&mut conn).await
    }

    /// Load the project and its exact MCP fence from the same snapshot.
    pub async fn project_with_cli_policy(
        &self,
        project_id: &ProjectId,
    ) -> CoreResult<(ProjectPod, crate::ids::PolicyRevision)> {
        let mut conn = self.pool.acquire().await.map_err(storage_error)?;
        project_with_cli_policy_tx(&mut conn, project_id).await
    }

    pub async fn get_project(&self, project_id: &ProjectId) -> CoreResult<ProjectPod> {
        let mut conn = self.pool.acquire().await.map_err(storage_error)?;
        get_project_tx(&mut conn, project_id).await
    }

    pub async fn update_project(
        &self,
        principal: &Principal,
        req: &UpdateProjectRequest,
    ) -> CoreResult<(ProjectPod, bool, Option<ProjectRugBounds>)> {
        let has_desktop_fields = req.repo_path.is_some()
            || req.custom_instructions_md.is_some()
            || req.worktree_base_branch.is_some()
            || req.worktree_branch_prefix.is_some()
            || req.auto_cleanup_worktrees_on_retire.is_some();
        if !principal.has_desktop_authority() && has_desktop_fields {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                "Remote Companion cannot modify desktop project policies",
            ));
        }

        let validated_name = req.name.as_deref().map(validate_project_name).transpose()?;
        let validated_accent = req
            .accent_color
            .as_deref()
            .map(validate_accent_color)
            .transpose()?;
        let validated_glyph = req
            .shape_glyph
            .as_deref()
            .map(validate_shape_glyph)
            .transpose()?;
        let validated_repo_update: Option<Option<String>> = match &req.repo_path {
            Some(Some(raw)) => {
                if raw.contains('\0') || raw.chars().any(is_forbidden_line_or_control_char) {
                    return Err(CoreError::rejected(
                        RejectionCode::InvalidInput,
                        "project repoPath must be a valid single-line directory path",
                    ));
                }
                let trimmed = raw.trim();
                if trimmed.is_empty() {
                    Some(None)
                } else {
                    Some(Some(validate_local_repo_path(trimmed)?))
                }
            }
            Some(None) => Some(None),
            None => None,
        };

        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;

        super::devices::verify_remote_project_admin_tx(&mut tx, principal, &req.project_id).await?;
        if has_desktop_fields && principal.is_remote() {
            super::devices::verify_remote_desktop_grant_tx(&mut tx, principal).await?;
        }

        if let Some(expected_epoch) = req.expected_daemon_epoch {
            if expected_epoch != self.daemon_epoch {
                return Err(CoreError::rejected(
                    RejectionCode::Conflict,
                    format!(
                        "stale project update: expected daemonEpoch {expected_epoch}, active epoch is {}",
                        self.daemon_epoch
                    ),
                ));
            }
        }

        let existing = get_project_tx(&mut tx, &req.project_id).await?;

        if let Some(Some(path)) = validated_repo_update.as_ref() {
            reject_duplicate_repo_path(&mut tx, path, Some(&req.project_id)).await?;
        }
        let next_name = validated_name.unwrap_or_else(|| existing.name.clone());
        let next_repo_path = match validated_repo_update {
            Some(v) => v,
            None => existing.repo_path.clone(),
        };
        let next_accent = validated_accent.unwrap_or_else(|| existing.accent_color.clone());
        let next_glyph = validated_glyph.unwrap_or_else(|| existing.shape_glyph.clone());
        let next_mode = req
            .collaboration_mode
            .unwrap_or(existing.collaboration_mode);
        let next_coordinator_seat_id = match &req.coordinator_seat_id {
            Some(Some(seat_id)) => {
                crate::ids::validate_single_component_id("coordinatorSeatId", seat_id)?;
                let seat_row: Option<(String, String)> = sqlx::query_as(
                    "SELECT project_id, lifecycle_state FROM seat_instances WHERE seat_id = ?",
                )
                .bind(seat_id)
                .fetch_optional(&mut *tx)
                .await
                .map_err(|e| CoreError::Storage(e.to_string()))?;
                let Some((seat_project_id, lifecycle_state)) = seat_row else {
                    return Err(CoreError::rejected(
                        RejectionCode::InvalidInput,
                        format!("coordinator seat `{seat_id}` does not exist"),
                    ));
                };
                if seat_project_id != req.project_id {
                    return Err(CoreError::rejected(
                        RejectionCode::CrossProjectDenied,
                        format!("coordinator seat `{seat_id}` belongs to another project"),
                    ));
                }
                if lifecycle_state != "active" {
                    return Err(CoreError::rejected(
                        RejectionCode::InvalidInput,
                        format!("coordinator seat `{seat_id}` is not active"),
                    ));
                }
                Some(seat_id.clone())
            }
            Some(None) => None,
            None => existing.coordinator_seat_id.clone(),
        };
        let next_agent_wakes = req.agent_wakes.unwrap_or(existing.agent_wakes);
        let next_agent_rate = req
            .agent_turns_per_minute
            .unwrap_or(existing.agent_turns_per_minute);
        if next_agent_rate.is_some_and(|rate| !(1..=120).contains(&rate)) {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "agentTurnsPerMinute must be null or an integer from 1 to 120",
            ));
        }
        let next_use_worktrees = req.use_worktrees.unwrap_or(existing.use_worktrees);
        if let Some(defaults) = &req.default_models {
            super::management::validate_model_defaults(defaults)?;
        }
        let next_default_models = req
            .default_models
            .clone()
            .unwrap_or_else(|| existing.default_models.clone());
        let next_custom_instructions_md = match &req.custom_instructions_md {
            Some(raw) => validate_custom_instructions(raw.as_deref())?,
            None => existing.custom_instructions_md.clone(),
        };
        let next_worktree_base_branch = match &req.worktree_base_branch {
            Some(raw) => validate_worktree_ref(raw.as_deref(), false)?,
            None => existing.worktree_base_branch.clone(),
        };
        let next_worktree_branch_prefix = match &req.worktree_branch_prefix {
            Some(raw) => validate_worktree_ref(raw.as_deref(), true)?,
            None => existing.worktree_branch_prefix.clone(),
        };
        let next_auto_cleanup_worktrees_on_retire = req
            .auto_cleanup_worktrees_on_retire
            .unwrap_or(existing.auto_cleanup_worktrees_on_retire);
        let next_default_autonomy_mode = req
            .default_autonomy_mode
            .unwrap_or(existing.default_autonomy_mode);
        let next_wake_debounce_seconds = req
            .wake_debounce_seconds
            .unwrap_or(existing.wake_debounce_seconds);
        let next_max_concurrent_turns = req
            .max_concurrent_turns
            .unwrap_or(existing.max_concurrent_turns);
        if next_wake_debounce_seconds
            .is_some_and(|seconds| seconds > super::inbox::MAX_PROJECT_WAKE_DEBOUNCE_SECONDS)
        {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                format!(
                    "wakeDebounceSeconds must be between 0 and {}",
                    super::inbox::MAX_PROJECT_WAKE_DEBOUNCE_SECONDS
                ),
            ));
        }
        if next_max_concurrent_turns.is_some_and(|turns| !(1..=16).contains(&turns)) {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "maxConcurrentTurns must be between 1 and 16",
            ));
        }
        let repo_path_changed = next_repo_path != existing.repo_path;
        // Cosmetic edits don't invalidate the policy bound to a live MCP session.
        let policy_changed = repo_path_changed
            || next_mode != existing.collaboration_mode
            || next_coordinator_seat_id != existing.coordinator_seat_id
            || next_agent_wakes != existing.agent_wakes
            || next_agent_rate != existing.agent_turns_per_minute
            || next_use_worktrees != existing.use_worktrees
            || next_default_models != existing.default_models
            || next_custom_instructions_md != existing.custom_instructions_md
            || next_worktree_base_branch != existing.worktree_base_branch
            || next_worktree_branch_prefix != existing.worktree_branch_prefix
            || next_auto_cleanup_worktrees_on_retire != existing.auto_cleanup_worktrees_on_retire
            || next_default_autonomy_mode != existing.default_autonomy_mode
            || next_wake_debounce_seconds != existing.wake_debounce_seconds
            || next_max_concurrent_turns != existing.max_concurrent_turns;

        // Safe repoPath rebind: reject while any seat has an open session, live operation, or held
        // worktree lease; otherwise clear trust hash & drop stale idle worktree bindings (#6).
        let next_repo_trust_hash = if repo_path_changed {
            // Check before the active-session conflict that triggers desktop shutdown.
            let queued: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM operations o JOIN seat_instances s ON s.seat_id = o.seat_id
                 WHERE s.project_id = ? AND o.state = 'queued')",
            )
            .bind(&req.project_id)
            .fetch_one(&mut *tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
            if queued {
                return Err(CoreError::rejected(
                    RejectionCode::Conflict,
                    "Finish or cancel queued prompts before changing the project folder.",
                ));
            }
            let active_sessions: i64 = sqlx::query_scalar(
                "SELECT COUNT(*) FROM harness_sessions hs
                 JOIN seat_instances s ON s.seat_id = hs.seat_id
                 WHERE s.project_id = ? AND hs.closed_at IS NULL",
            )
            .bind(&req.project_id)
            .fetch_one(&mut *tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
            let live_ops: i64 = sqlx::query_scalar(
                "SELECT COUNT(*) FROM operations o
                 JOIN seat_instances s ON s.seat_id = o.seat_id
                 WHERE s.project_id = ?
                   AND (o.state IN ('dispatching', 'accepted', 'cancelling')
                        OR (o.state = 'indeterminate' AND o.process_ended = 0))",
            )
            .bind(&req.project_id)
            .fetch_one(&mut *tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
            let held_leases: i64 = sqlx::query_scalar(
                "SELECT COUNT(*) FROM worktree_bindings w
                 JOIN seat_instances s ON s.seat_id = w.seat_id
                 WHERE s.project_id = ?
                   AND (w.lease_holder_connection_id IS NOT NULL OR w.process_tree_verified_dead = 0)",
            )
            .bind(&req.project_id)
            .fetch_one(&mut *tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
            if active_sessions > 0 || live_ops > 0 || held_leases > 0 {
                return Err(CoreError::rejected(
                    RejectionCode::Conflict,
                    "cannot change or clear project repoPath while seats have active sessions, live operations, or held worktree leases",
                ));
            }
            sqlx::query(
                "DELETE FROM worktree_bindings
                 WHERE seat_id IN (SELECT seat_id FROM seat_instances WHERE project_id = ?)
                   AND lease_holder_connection_id IS NULL
                   AND process_tree_verified_dead = 1",
            )
            .bind(&req.project_id)
            .execute(&mut *tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
            sqlx::query(
                "DELETE FROM seat_fork_origins
                 WHERE seat_id IN (SELECT seat_id FROM seat_instances WHERE project_id = ?)",
            )
            .bind(&req.project_id)
            .execute(&mut *tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
            Self::deny_project_approvals(&mut tx, &req.project_id).await?;
            sqlx::query("UPDATE projects SET repo_trust_identity = NULL, default_approval_mode = NULL WHERE id = ?")
                .bind(&req.project_id)
                .execute(&mut *tx)
                .await
                .map_err(storage_error)?;
            sqlx::query("UPDATE seat_instances SET trust_profile = 'untrusted', approval_mode = 'manual' WHERE project_id = ?")
                .bind(&req.project_id).execute(&mut *tx).await.map_err(storage_error)?;
            None
        } else {
            existing.repo_trust_hash.clone()
        };

        if !existing.use_worktrees && next_use_worktrees {
            // Turning worktrees on after agents shared the main folder: clear stale unleased
            // direct-checkout bindings so the first seat to run claims the main folder while
            // preserving any actively leased folder or existing managed worktree bindings.
            sqlx::query(
                "DELETE FROM worktree_bindings
                 WHERE seat_id IN (SELECT seat_id FROM seat_instances WHERE project_id = ?)
                   AND lease_holder_connection_id IS NULL
                   AND process_tree_verified_dead = 1
                   AND worktree_path NOT IN (
                       SELECT worktree_path FROM managed_worktrees WHERE removed_at IS NULL
                   )",
            )
            .bind(&req.project_id)
            .execute(&mut *tx)
            .await
            .map_err(storage_error)?;
        }

        if !policy_changed
            && next_name == existing.name
            && next_accent == existing.accent_color
            && next_glyph == existing.shape_glyph
        {
            let rug_bounds = load_project_rug_bounds_tx(&mut *tx, &[req.project_id.as_str()])
                .await?
                .remove(&req.project_id);
            tx.commit()
                .await
                .map_err(|e| CoreError::Storage(e.to_string()))?;
            return Ok((existing, false, rug_bounds));
        }

        sqlx::query(
            "UPDATE projects
             SET name = ?,
                 repo_path = ?,
                 repo_trust_hash = ?,
                 accent_color = ?,
                 shape_glyph = ?,
                 collaboration_mode = ?,
                 coordinator_seat_id = ?,
                 agent_wakes = ?,
                 agent_turns_per_minute = ?,
                 use_worktrees = ?,
                 default_models = ?,
                 custom_instructions_md = ?,
                 worktree_base_branch = ?,
                 worktree_branch_prefix = ?,
                 auto_cleanup_worktrees_on_retire = ?,
                 default_autonomy_mode = ?,
                 wake_debounce_seconds = ?,
                 max_concurrent_turns = ?,
                 policy_revision = policy_revision + 1,
                 session_neutral_updates = session_neutral_updates + ?
             WHERE id = ?",
        )
        .bind(&next_name)
        .bind(&next_repo_path)
        .bind(&next_repo_trust_hash)
        .bind(&next_accent)
        .bind(&next_glyph)
        .bind(enum_str(&next_mode)?)
        .bind(&next_coordinator_seat_id)
        .bind(next_agent_wakes)
        .bind(next_agent_rate)
        .bind(next_use_worktrees)
        .bind(model_defaults_json(&next_default_models)?)
        .bind(&next_custom_instructions_md)
        .bind(&next_worktree_base_branch)
        .bind(&next_worktree_branch_prefix)
        .bind(next_auto_cleanup_worktrees_on_retire)
        .bind(
            next_default_autonomy_mode
                .as_ref()
                .map(enum_str)
                .transpose()?,
        )
        .bind(next_wake_debounce_seconds)
        .bind(next_max_concurrent_turns)
        .bind(!policy_changed)
        .bind(&req.project_id)
        .execute(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        let updated = get_project_tx(&mut tx, &req.project_id).await?;
        let rug_bounds = load_project_rug_bounds_tx(&mut *tx, &[req.project_id.as_str()])
            .await?
            .remove(&req.project_id);

        tx.commit()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        Ok((updated, repo_path_changed, rug_bounds))
    }

    /// Computes first-class Project Carpet workspace projections for every Project Pod from one
    /// consistent SQLite read transaction (projects, objects, seats, and all counters read together),
    /// with bounded blocking Git branch probes after commit (#8, #14).
    pub async fn list_project_workspace_summaries(
        &self,
    ) -> CoreResult<Vec<ProjectWorkspaceSummary>> {
        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        let projects = list_projects_tx(&mut *tx).await?;
        let objects = list_objects_tx(&mut *tx).await?;
        let seats = super::seats::list_seats_tx(&mut *tx).await?;
        let counters = collect_workspace_counters_tx(&mut *tx).await?;
        tx.commit()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;

        assemble_project_workspace_summaries(&projects, &objects, &seats, counters).await
    }

    pub async fn set_pod_collaboration_mode(
        &self,
        project_id: &ProjectId,
        mode: CollaborationMode,
    ) -> CoreResult<()> {
        let mode_str = enum_str(&mode)?;
        let res = sqlx::query(
            "UPDATE projects SET collaboration_mode = ?, policy_revision = policy_revision + 1 WHERE id = ?",
        )
        .bind(&mode_str)
        .bind(project_id)
        .execute(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        if res.rows_affected() == 0 {
            return Err(CoreError::NotFound(format!("project `{project_id}`")));
        }
        Ok(())
    }

    pub async fn list_tiles(&self) -> CoreResult<Vec<TownTile>> {
        let mut conn = self
            .pool
            .acquire()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        list_tiles_tx(&mut conn).await
    }

    pub async fn list_objects(&self) -> CoreResult<Vec<TownObject>> {
        let mut conn = self
            .pool
            .acquire()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        list_objects_tx(&mut conn).await
    }

    pub async fn export_campus_layout(&self) -> CoreResult<CampusLayoutExport> {
        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|err| CoreError::Storage(err.to_string()))?;
        let layout = export_layout_tx(&mut tx).await?;
        tx.commit()
            .await
            .map_err(|err| CoreError::Storage(err.to_string()))?;
        Ok(layout)
    }

    pub async fn export_campus_layout_read_only(path: &Path) -> CoreResult<CampusLayoutExport> {
        // Layout export accepts directory aliases, while rejecting symlinked DB leaves.
        let file_name = path.file_name().ok_or_else(|| {
            CoreError::rejected(
                RejectionCode::InvalidInput,
                "database path must name a file",
            )
        })?;
        let parent = path
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
            .unwrap_or_else(|| std::path::Path::new("."));
        let parent = parent.canonicalize().map_err(|err| {
            CoreError::Storage(format!("resolving layout export database directory: {err}"))
        })?;
        let resolved = parent.join(file_name);
        let meta = std::fs::symlink_metadata(&resolved).map_err(|err| {
            if err.kind() == std::io::ErrorKind::NotFound {
                CoreError::NotFound(format!("database `{}`", path.display()))
            } else {
                CoreError::Storage(format!("inspecting database `{}`: {err}", path.display()))
            }
        })?;
        if crate::artifact_fs::is_symlink_or_reparse(&meta) || !meta.is_file() {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                format!(
                    "database `{}` must be a regular non-symlink file",
                    path.display()
                ),
            ));
        }
        let mut conn = super::open_sqlite_connection(&resolved, true, false).await?;
        let mut tx = conn
            .begin()
            .await
            .map_err(|err| CoreError::Storage(err.to_string()))?;
        let layout = export_layout_tx(&mut tx).await?;
        tx.commit()
            .await
            .map_err(|err| CoreError::Storage(err.to_string()))?;
        let _ = conn.close().await;
        Ok(layout)
    }

    /// Imports with no coin limit, for callers without a price confirmation.
    pub async fn import_campus_layout(
        &self,
        export: &CampusLayoutExport,
    ) -> CoreResult<BuildUndoEntry> {
        self.import_campus_layout_authorized(&Principal::Desktop, export, u64::MAX)
            .await
    }

    /// Applies a whole layout as one edit with one undo entry. Priced pieces follow purchase
    /// rules (spares first, Creative Mode free, auto-collect) as one all-or-nothing charge, and
    /// `principal` may spend coins is rechecked inside the same transaction. A charge above
    /// `max_coins`, the total the user confirmed, is refused with `PRICE_CHANGED`.
    pub async fn import_campus_layout_authorized(
        &self,
        principal: &Principal,
        export: &CampusLayoutExport,
        max_coins: u64,
    ) -> CoreResult<BuildUndoEntry> {
        export.validate()?;
        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|err| CoreError::Storage(err.to_string()))?;
        verify_coin_spender_tx(&mut tx, principal, SPEND).await?;
        let ids =
            serde_json::to_string(&export.decor.iter().map(|obj| &obj.id).collect::<Vec<_>>())?;
        let collision: Option<String> = sqlx::query_scalar(
            "SELECT id FROM town_objects WHERE (kind != 'decor' OR project_id IS NOT NULL)
             AND id IN (SELECT value FROM json_each(?)) LIMIT 1",
        )
        .bind(ids)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|err| CoreError::Storage(err.to_string()))?;
        if let Some(id) = collision {
            return Err(CoreError::rejected(
                RejectionCode::Conflict,
                format!("layout decor ID conflicts with existing object '{id}'"),
            ));
        }

        let edits = layout_diff(export_layout_tx(&mut tx).await?, export);
        let now = Utc::now();
        let (furniture_before, creative_mode) = furniture_before_edit_tx(&mut tx).await?;
        let (inverses, snapshot) =
            Self::apply_build_edits_tx(&mut tx, edits, now, false, None).await?;
        // The kept Coin Mint comes on top of the file, so the result must still export.
        ensure_layout_within_export_budget(&read_layout_snapshot_tx(&mut tx).await?)?;
        let purchases =
            settle_furniture_tx(&mut tx, &furniture_before, creative_mode, max_coins, now)
                .await?;
        let inverse = BuildEditRequest::Batch {
            label: "Undo campus layout import".into(),
            edits: inverses,
        };
        let stored = match &inverse {
            BuildEditRequest::Batch { edits, .. }
                if (1..=MAX_BUILD_BATCH_EDITS).contains(&edits.len()) =>
            {
                StoredBuildUndoPayload::WithSnapshot {
                    inverse: inverse.clone(),
                    prior_orphaned_at: snapshot.prior_orphaned_at,
                    prior_seat_object_ids: snapshot.prior_seat_object_ids,
                    prior_whiteboard_object_ids: snapshot.prior_whiteboard_object_ids,
                    prior_rug_dimensions: snapshot.prior_rug_dimensions,
                    purchases,
                }
            }
            _ => StoredBuildUndoPayload::LayoutImport {
                layout_inverse: inverse.clone(),
                purchases,
            },
        };
        let entry = Self::persist_build_undo_tx(
            &mut tx,
            "Import campus layout".into(),
            inverse,
            stored,
            now,
        )
        .await?;
        tx.commit()
            .await
            .map_err(|err| CoreError::Storage(err.to_string()))?;
        Ok(entry)
    }

    /// Applies a Build-Mode edit and durably persists its undo entry in ONE atomic SQLite
    /// transaction (§7.1, P1-18). Removing a Coding Desk or Project Carpet NEVER deletes its
    /// Project; if zero anchors remain, the project is safely orphaned onto Project Storage.
    pub async fn apply_build_edit(&self, edit: BuildEditRequest) -> CoreResult<BuildUndoEntry> {
        self.apply_build_edit_authorized(&Principal::Desktop, edit)
            .await
    }

    /// `apply_build_edit` for `principal`; an edit may buy furniture, so the grant is rechecked
    /// inside the edit transaction.
    pub async fn apply_build_edit_authorized(
        &self,
        principal: &Principal,
        edit: BuildEditRequest,
    ) -> CoreResult<BuildUndoEntry> {
        let may_grow_layout = build_edit_can_grow_layout(&edit);
        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        verify_coin_spender_tx(&mut tx, principal, SPEND).await?;
        let now = Utc::now();
        let (furniture_before, creative_mode) = furniture_before_edit_tx(&mut tx).await?;
        let (description, inverse, snapshot) =
            Self::apply_build_edit_tx(&mut *tx, edit, now, false, None).await?;
        if may_grow_layout {
            let layout_snapshot = read_layout_snapshot_tx(&mut tx).await?;
            ensure_layout_within_export_budget(&layout_snapshot)?;
        }
        let purchases =
            settle_furniture_tx(&mut tx, &furniture_before, creative_mode, u64::MAX, now)
                .await?;
        let stored_payload = StoredBuildUndoPayload::WithSnapshot {
            inverse: inverse.clone(),
            prior_orphaned_at: snapshot.prior_orphaned_at,
            prior_seat_object_ids: snapshot.prior_seat_object_ids,
            prior_whiteboard_object_ids: snapshot.prior_whiteboard_object_ids,
            prior_rug_dimensions: snapshot.prior_rug_dimensions,
            purchases,
        };
        let entry =
            Self::persist_build_undo_tx(&mut tx, description, inverse, stored_payload, now).await?;
        tx.commit()
            .await
            .map_err(|err| CoreError::Storage(err.to_string()))?;
        Ok(entry)
    }

    pub async fn shelve_project_pod(
        &self,
        project_id: &str,
        expected_epoch: i64,
    ) -> CoreResult<ProjectPod> {
        self.check_project_founding_epoch(expected_epoch)?;
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage_error)?;
        let project = get_project_tx(&mut tx, &project_id.to_owned()).await?;
        if project.orphaned_at.is_some() {
            return Ok(project);
        }
        let anchors: Vec<String> = sqlx::query_scalar(
            "SELECT id FROM town_objects WHERE project_id = ? AND kind IN ('coding_desk', 'rug_pod') ORDER BY id",
        ).bind(project_id).fetch_all(&mut *tx).await.map_err(storage_error)?;
        let now = Utc::now();
        let (edits, snapshot) = Self::apply_build_edits_tx(
            &mut tx,
            anchors
                .into_iter()
                .map(|object_id| BuildEditRequest::RemoveObject { object_id })
                .collect(),
            now,
            false,
            None,
        )
        .await?;
        if edits.is_empty() {
            reconcile_project_anchors_tx(&mut tx, &[Some(project_id)], now).await?;
        } else {
            let inverse = BuildEditRequest::Batch {
                label: "Restore Project Pod anchors".into(),
                edits,
            };
            let stored = StoredBuildUndoPayload::WithSnapshot {
                inverse: inverse.clone(),
                prior_orphaned_at: snapshot.prior_orphaned_at,
                prior_seat_object_ids: snapshot.prior_seat_object_ids,
                prior_whiteboard_object_ids: snapshot.prior_whiteboard_object_ids,
                prior_rug_dimensions: snapshot.prior_rug_dimensions,
                purchases: Vec::new(),
            };
            Self::persist_build_undo_tx(&mut tx, "Shelve Project Pod".into(), inverse, stored, now)
                .await?;
        }
        let project = get_project_tx(&mut tx, &project.id).await?;
        tx.commit().await.map_err(storage_error)?;
        Ok(project)
    }

    async fn persist_build_undo_tx(
        tx: &mut SqliteConnection,
        description: String,
        inverse: BuildEditRequest,
        stored_payload: StoredBuildUndoPayload,
        now: chrono::DateTime<Utc>,
    ) -> CoreResult<BuildUndoEntry> {
        let is_wall_log = stored_payload_contains_wall(&stored_payload);
        let coins_spent = stored_payload.coins_spent();
        let max_existing_ms: Option<i64> = sqlx::query_scalar(
            "SELECT MAX(ts) FROM (
                 SELECT MAX(created_at_ms) AS ts FROM build_undo_log
                 UNION ALL
                 SELECT MAX(created_at_ms) AS ts FROM town_wall_undo_log
             )",
        )
        .fetch_one(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(format!("failed reading build undo watermark: {e}")))?;
        let created_at_ms = match max_existing_ms {
            Some(prev) => now.timestamp_millis().max(prev.saturating_add(1)),
            None => now.timestamp_millis(),
        };
        let inverse_json = serde_json::to_string(&stored_payload)?;
        let insert_sql = if is_wall_log {
            "INSERT INTO town_wall_undo_log (description, inverse_request_json, created_at, created_at_ms)
             VALUES (?, ?, ?, ?)"
        } else {
            "INSERT INTO build_undo_log (description, inverse_request_json, created_at, created_at_ms)
             VALUES (?, ?, ?, ?)"
        };
        let res = sqlx::query(insert_sql)
            .bind(&description)
            .bind(&inverse_json)
            .bind(now.to_rfc3339())
            .bind(created_at_ms)
            .execute(&mut *tx)
            .await
            .map_err(|e| {
                CoreError::Storage(format!("failed persisting build undo log entry: {e}"))
            })?;
        let row_id = res.last_insert_rowid();

        let base_rows: Vec<(i64, i64)> =
            sqlx::query_as("SELECT id, created_at_ms FROM build_undo_log ORDER BY id DESC")
                .fetch_all(&mut *tx)
                .await
                .map_err(|e| CoreError::Storage(format!("failed reading build_undo_log: {e}")))?;
        let wall_rows: Vec<(i64, i64)> =
            sqlx::query_as("SELECT id, created_at_ms FROM town_wall_undo_log ORDER BY id DESC")
                .fetch_all(&mut *tx)
                .await
                .map_err(|e| {
                    CoreError::Storage(format!("failed reading town_wall_undo_log: {e}"))
                })?;
        let (base_cutoff, wall_cutoff) =
            dual_undo_prune_cutoffs(&base_rows, &wall_rows, MAX_BUILD_UNDO_ENTRIES);
        if let Some(cutoff_id) = base_cutoff {
            sqlx::query("DELETE FROM build_undo_log WHERE id <= ?1")
                .bind(cutoff_id)
                .execute(&mut *tx)
                .await
                .map_err(|e| CoreError::Storage(format!("failed trimming build_undo_log: {e}")))?;
        }
        if let Some(cutoff_id) = wall_cutoff {
            sqlx::query("DELETE FROM town_wall_undo_log WHERE id <= ?1")
                .bind(cutoff_id)
                .execute(&mut *tx)
                .await
                .map_err(|e| {
                    CoreError::Storage(format!("failed trimming town_wall_undo_log: {e}"))
                })?;
        }

        let undo_id = if is_wall_log {
            format!("undo-wall-{row_id}")
        } else {
            format!("undo-{row_id}")
        };
        Ok(BuildUndoEntry {
            undo_id,
            description,
            inverse,
            created_at: now,
            coins_spent,
        })
    }

    /// Atomically applies the latest durable build undo inverse edit (comparing `build_undo_log`
    /// and `town_wall_undo_log`), restores exact prior `orphaned_at` timestamps for every affected
    /// project, and consumes its log row inside ONE SQLite transaction so undo survives restarts
    /// and never drifts (P1-18, #5).
    pub async fn undo_last_build_edit(&self) -> CoreResult<Option<BuildUndoEntry>> {
        self.undo_last_build_edit_authorized(&Principal::Desktop)
            .await
    }

    /// `undo_last_build_edit` for `principal`. An undo moves coins (refunds) like the edit it
    /// reverses, so the same spender grant is rechecked inside the transaction. The returned
    /// entry is the one the edit returned, so its `coins_spent` is what the undo refunded.
    pub async fn undo_last_build_edit_authorized(
        &self,
        principal: &Principal,
    ) -> CoreResult<Option<BuildUndoEntry>> {
        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        verify_coin_spender_tx(&mut tx, principal, SPEND).await?;
        let base_row = sqlx::query(
            "SELECT id, description, inverse_request_json, created_at, created_at_ms
             FROM build_undo_log ORDER BY id DESC LIMIT 1",
        )
        .fetch_optional(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        let wall_row = sqlx::query(
            "SELECT id, description, inverse_request_json, created_at, created_at_ms
             FROM town_wall_undo_log ORDER BY id DESC LIMIT 1",
        )
        .fetch_optional(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        let (row, from_wall_log) = match (base_row, wall_row) {
            (None, None) => return Ok(None),
            (Some(b), None) => (b, false),
            (None, Some(w)) => (w, true),
            (Some(b), Some(w)) => {
                let b_ms: i64 = b
                    .try_get("created_at_ms")
                    .map_err(|e| CoreError::Storage(e.to_string()))?;
                let w_ms: i64 = w
                    .try_get("created_at_ms")
                    .map_err(|e| CoreError::Storage(e.to_string()))?;
                if wall_undo_head_is_newer(b_ms, w_ms) {
                    (w, true)
                } else {
                    (b, false)
                }
            }
        };
        let id: i64 = row
            .try_get("id")
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        let description: String = row
            .try_get("description")
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        let inv_raw: String = row
            .try_get("inverse_request_json")
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        let created_raw: String = row
            .try_get("created_at")
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        let stored = serde_json::from_str::<StoredBuildUndoPayload>(&inv_raw)?;
        let now = Utc::now();
        // Capture full pre-undo seat and whiteboard bindings across all rows so ANY binding
        // mutated during undo replay OR post-replay restoration monotonically bumps `policy_revision`.
        let pre_undo_seats: HashMap<SeatId, (ProjectId, Option<ObjectId>)> =
            sqlx::query("SELECT seat_id, project_id, seat_object_id FROM seat_instances")
                .fetch_all(&mut *tx)
                .await
                .map_err(|e| CoreError::Storage(e.to_string()))?
                .into_iter()
                .map(|r| {
                    let sid: String = r.get("seat_id");
                    let pid: String = r.get("project_id");
                    let oid: Option<String> = r.get("seat_object_id");
                    (sid, (pid, oid))
                })
                .collect();
        let pre_undo_whiteboards: HashMap<ProjectId, Option<ObjectId>> =
            sqlx::query("SELECT id, whiteboard_object_id FROM projects")
                .fetch_all(&mut *tx)
                .await
                .map_err(|e| CoreError::Storage(e.to_string()))?
                .into_iter()
                .map(|r| {
                    let pid: String = r.get("id");
                    let wb: Option<String> = r.get("whiteboard_object_id");
                    (pid, wb)
                })
                .collect();
        let mut policy_bump_projects = std::collections::BTreeSet::<ProjectId>::new();
        let coins_spent = stored.coins_spent();
        let purchases = stored.purchases().to_vec();
        let (inverse, snapshot) = match stored {
            StoredBuildUndoPayload::WithSnapshot {
                inverse,
                prior_orphaned_at,
                prior_seat_object_ids,
                prior_whiteboard_object_ids,
                prior_rug_dimensions,
                ..
            } => {
                Self::apply_build_edit_tx(
                    &mut tx,
                    inverse.clone(),
                    now,
                    true,
                    Some(&mut policy_bump_projects),
                )
                .await?;
                (
                    inverse,
                    BuildUndoSnapshot {
                        prior_orphaned_at,
                        prior_seat_object_ids,
                        prior_whiteboard_object_ids,
                        prior_rug_dimensions,
                    },
                )
            }
            StoredBuildUndoPayload::LayoutImport { layout_inverse, .. } => {
                let BuildEditRequest::Batch { edits, .. } = &layout_inverse else {
                    return Err(CoreError::Storage(
                        "layout undo payload must be a batch".into(),
                    ));
                };
                Self::apply_build_edits_tx(
                    &mut tx,
                    edits.clone(),
                    now,
                    true,
                    Some(&mut policy_bump_projects),
                )
                .await?;
                (layout_inverse, BuildUndoSnapshot::default())
            }
        };
        refund_furniture_tx(&mut tx, &purchases, now).await?;
        let created_at = chrono::DateTime::parse_from_rfc3339(&created_raw)
            .map(|dt| dt.to_utc())
            .unwrap_or_else(|_| Utc::now());

        for (id, dimensions) in snapshot.prior_rug_dimensions {
            if let Some(raw) = sqlx::query_scalar::<_, String>(
                "SELECT metadata_json FROM town_objects WHERE id = ? AND kind = 'rug_pod'",
            )
            .bind(&id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|error| CoreError::Storage(error.to_string()))?
            {
                let mut metadata: Map<String, Value> = serde_json::from_str(&raw)?;
                for key in RUG_DIMENSION_KEYS {
                    metadata.remove(key);
                }
                metadata.extend(dimensions);
                sqlx::query("UPDATE town_objects SET metadata_json = ? WHERE id = ?")
                    .bind(serde_json::to_string(&metadata)?)
                    .bind(id)
                    .execute(&mut *tx)
                    .await
                    .map_err(|error| CoreError::Storage(error.to_string()))?;
            }
        }
        for (pid, saved_orph) in snapshot.prior_orphaned_at {
            sqlx::query("UPDATE projects SET orphaned_at = ? WHERE id = ?")
                .bind(&saved_orph)
                .bind(&pid)
                .execute(&mut *tx)
                .await
                .map_err(|e| CoreError::Storage(e.to_string()))?;
        }
        for (seat_id, saved_seat_obj_id) in snapshot.prior_seat_object_ids {
            let res = sqlx::query(
                "UPDATE seat_instances
                 SET seat_object_id = ?
                 WHERE seat_id = ? AND seat_object_id IS NOT ?",
            )
            .bind(&saved_seat_obj_id)
            .bind(&seat_id)
            .bind(&saved_seat_obj_id)
            .execute(&mut *tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
            if res.rows_affected() > 0 {
                if let Some(pid) = sqlx::query_scalar::<_, String>(
                    "SELECT project_id FROM seat_instances WHERE seat_id = ?",
                )
                .bind(&seat_id)
                .fetch_optional(&mut *tx)
                .await
                .map_err(|e| CoreError::Storage(e.to_string()))?
                {
                    policy_bump_projects.insert(pid);
                }
            }
        }
        for (pid, saved_whiteboard_obj_id) in snapshot.prior_whiteboard_object_ids {
            let res = sqlx::query(
                "UPDATE projects
                 SET whiteboard_object_id = ?
                 WHERE id = ? AND whiteboard_object_id IS NOT ?",
            )
            .bind(&saved_whiteboard_obj_id)
            .bind(&pid)
            .bind(&saved_whiteboard_obj_id)
            .execute(&mut *tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
            if res.rows_affected() > 0 {
                policy_bump_projects.insert(pid);
            }
        }

        for r in sqlx::query("SELECT seat_id, project_id, seat_object_id FROM seat_instances")
            .fetch_all(&mut *tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?
        {
            let sid: String = r.get("seat_id");
            let pid: String = r.get("project_id");
            let oid: Option<String> = r.get("seat_object_id");
            if pre_undo_seats
                .get(&sid)
                .is_none_or(|(prev_pid, prev_oid)| prev_pid != &pid || prev_oid != &oid)
            {
                policy_bump_projects.insert(pid);
            }
        }
        for r in sqlx::query("SELECT id, whiteboard_object_id FROM projects")
            .fetch_all(&mut *tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?
        {
            let pid: String = r.get("id");
            let wb: Option<String> = r.get("whiteboard_object_id");
            if pre_undo_whiteboards
                .get(&pid)
                .is_none_or(|prev_wb| prev_wb != &wb)
            {
                policy_bump_projects.insert(pid);
            }
        }
        for pid in policy_bump_projects {
            sqlx::query("UPDATE projects SET policy_revision = policy_revision + 1 WHERE id = ?")
                .bind(&pid)
                .execute(&mut *tx)
                .await
                .map_err(|e| CoreError::Storage(e.to_string()))?;
        }
        let delete_sql = if from_wall_log {
            "DELETE FROM town_wall_undo_log WHERE id = ?"
        } else {
            "DELETE FROM build_undo_log WHERE id = ?"
        };
        sqlx::query(delete_sql)
            .bind(id)
            .execute(&mut *tx)
            .await
            .map_err(|e| {
                CoreError::Storage(format!("failed consuming build undo log entry: {e}"))
            })?;
        tx.commit()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;

        let undo_id = if from_wall_log {
            format!("undo-wall-{id}")
        } else {
            format!("undo-{id}")
        };
        Ok(Some(BuildUndoEntry {
            undo_id,
            description,
            inverse,
            created_at,
            coins_spent,
        }))
    }

    async fn apply_build_edits_tx(
        tx: &mut SqliteConnection,
        edits: Vec<BuildEditRequest>,
        now: chrono::DateTime<Utc>,
        is_undo_replay: bool,
        mut touched_binding_projects: Option<&mut std::collections::BTreeSet<ProjectId>>,
    ) -> CoreResult<(Vec<BuildEditRequest>, BuildUndoSnapshot)> {
        let mut inverses = Vec::with_capacity(edits.len());
        let mut combined = BuildUndoSnapshot::default();
        let mut seen_projects_orphaned = HashSet::new();
        let mut seen_seats = HashSet::new();
        let mut seen_projects_whiteboard = HashSet::new();
        let mut seen_rugs = HashSet::new();
        for edit in edits {
            let (_, inverse, snap) = Self::apply_single_build_edit_tx(
                tx,
                edit,
                now,
                is_undo_replay,
                touched_binding_projects.as_deref_mut(),
            )
            .await?;
            inverses.push(inverse);
            combined.prior_rug_dimensions.extend(
                snap.prior_rug_dimensions
                    .into_iter()
                    .filter(|(id, _)| seen_rugs.insert(id.clone())),
            );
            combined.prior_orphaned_at.extend(
                snap.prior_orphaned_at
                    .into_iter()
                    .filter(|(project, _)| seen_projects_orphaned.insert(project.clone())),
            );
            combined.prior_seat_object_ids.extend(
                snap.prior_seat_object_ids
                    .into_iter()
                    .filter(|(seat, _)| seen_seats.insert(seat.clone())),
            );
            combined.prior_whiteboard_object_ids.extend(
                snap.prior_whiteboard_object_ids
                    .into_iter()
                    .filter(|(project, _)| seen_projects_whiteboard.insert(project.clone())),
            );
        }
        inverses.reverse();
        Ok((inverses, combined))
    }

    async fn apply_build_edit_tx(
        tx: &mut SqliteConnection,
        edit: BuildEditRequest,
        now: chrono::DateTime<Utc>,
        is_undo_replay: bool,
        touched_binding_projects: Option<&mut std::collections::BTreeSet<ProjectId>>,
    ) -> CoreResult<(String, BuildEditRequest, BuildUndoSnapshot)> {
        let BuildEditRequest::Batch { label, edits } = edit else {
            return Self::apply_single_build_edit_tx(
                tx,
                edit,
                now,
                is_undo_replay,
                touched_binding_projects,
            )
            .await;
        };
        let trimmed_label = label.trim();
        if trimmed_label.is_empty()
            || trimmed_label.chars().count() > MAX_BUILD_BATCH_LABEL_CHARS
            || label.chars().any(is_forbidden_line_or_control_char)
        {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "batch label must be 1..=120 single-line non-control characters",
            ));
        }
        if !(1..=MAX_BUILD_BATCH_EDITS).contains(&edits.len())
            || edits
                .iter()
                .any(|edit| matches!(edit, BuildEditRequest::Batch { .. }))
        {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "batch must contain 1..=256 non-batch edits",
            ));
        }

        let (inverses, snapshot) =
            Self::apply_build_edits_tx(tx, edits, now, is_undo_replay, touched_binding_projects)
                .await?;
        let inverse_label = "Undo "
            .chars()
            .chain(trimmed_label.chars())
            .take(MAX_BUILD_BATCH_LABEL_CHARS)
            .collect();
        Ok((
            trimmed_label.to_owned(),
            BuildEditRequest::Batch {
                label: inverse_label,
                edits: inverses,
            },
            snapshot,
        ))
    }

    async fn apply_single_build_edit_tx(
        tx: &mut SqliteConnection,
        edit: BuildEditRequest,
        now: chrono::DateTime<Utc>,
        is_undo_replay: bool,
        mut touched_binding_projects: Option<&mut std::collections::BTreeSet<ProjectId>>,
    ) -> CoreResult<(String, BuildEditRequest, BuildUndoSnapshot)> {
        let mut snapshot = BuildUndoSnapshot::default();
        let (description, inverse) = match edit {
            BuildEditRequest::Batch { .. } => {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    "nested build batches are forbidden",
                ));
            }
            BuildEditRequest::PlaceObject { object } => {
                validate_axial_rot(object.rot)?;
                if object.asset_id == COIN_MINT_ASSET_ID && !is_undo_replay {
                    return Err(CoreError::rejected(
                        RejectionCode::InvalidInput,
                        "the guildhouse has one Coin Mint; move it instead",
                    ));
                }
                if !is_undo_replay {
                    validate_layout_coord(object.gx, object.gz)?;
                    if object.kind == StationKind::Decor && object.project_id.is_none() {
                        validate_single_component_id("decor.id", &object.id)?;
                        validate_single_component_id("decor.assetId", &object.asset_id)?;
                        let decor_count: i64 = sqlx::query_scalar(
                            "SELECT COUNT(*) FROM town_objects
                             WHERE kind = 'decor' AND project_id IS NULL AND asset_id != ?",
                        )
                        .bind(COIN_MINT_ASSET_ID)
                        .fetch_one(&mut *tx)
                        .await
                        .map_err(|e| CoreError::Storage(e.to_string()))?;
                        if decor_count >= MAX_LAYOUT_DECOR as i64 {
                            return Err(CoreError::rejected(
                                RejectionCode::InvalidInput,
                                format!(
                                    "campus cannot exceed {MAX_LAYOUT_DECOR} unbound decor objects"
                                ),
                            ));
                        }
                    }
                }
                if let Some(ref pid) = object.project_id {
                    ensure_project_exists_tx(tx, pid).await?;
                }
                if object.kind == StationKind::RugPod && !is_undo_replay {
                    for key in ["w", "h"] {
                        if let Some(dimension) = object.metadata.get(key) {
                            validate_rug_dimension(dimension.as_u64())?;
                        }
                    }
                    validate_rug_placement(tx, &object).await?;
                }
                let is_anchor =
                    matches!(object.kind, StationKind::CodingDesk | StationKind::RugPod);
                if is_anchor {
                    snapshot.prior_orphaned_at =
                        capture_prior_orphaned_at_tx(tx, &[object.project_id.as_deref()]).await?;
                }
                if object.kind == StationKind::GuildWhiteboard && !is_undo_replay {
                    if let Some(pid) = &object.project_id {
                        let prev_wb: Option<String> = sqlx::query_scalar(
                            "SELECT whiteboard_object_id FROM projects WHERE id = ?",
                        )
                        .bind(pid)
                        .fetch_optional(&mut *tx)
                        .await
                        .map_err(|e| CoreError::Storage(e.to_string()))?
                        .flatten();
                        snapshot
                            .prior_whiteboard_object_ids
                            .push((pid.clone(), prev_wb));
                    }
                }
                let meta_json = serde_json::to_string(&object.metadata)?;
                let kind_str = enum_str(&object.kind)?;
                sqlx::query(
                    "INSERT INTO town_objects (id, kind, asset_id, gx, gz, rot, project_id, metadata_json)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                )
                .bind(&object.id)
                .bind(&kind_str)
                .bind(&object.asset_id)
                .bind(object.gx)
                .bind(object.gz)
                .bind(i64::from(object.rot))
                .bind(&object.project_id)
                .bind(&meta_json)
                .execute(&mut *tx)
                .await
                .map_err(|e| CoreError::Storage(e.to_string()))?;

                // During Undo replay, do NOT implicitly auto-select a re-placed whiteboard onto
                // `projects.whiteboard_object_id`; post-replay restoration sets exact prior bindings.
                if object.kind == StationKind::GuildWhiteboard && !is_undo_replay {
                    if let Some(pid) = &object.project_id {
                        sqlx::query(
                            "UPDATE projects SET whiteboard_object_id = ?, policy_revision = policy_revision + 1 WHERE id = ?",
                        )
                        .bind(&object.id)
                        .bind(pid)
                        .execute(&mut *tx)
                        .await
                        .map_err(|e| CoreError::Storage(e.to_string()))?;
                    }
                }
                if is_anchor {
                    reconcile_project_anchors_tx(tx, &[object.project_id.as_deref()], now).await?;
                }

                (
                    format!("Place {} ({})", object.asset_id, object.id),
                    BuildEditRequest::RemoveObject {
                        object_id: object.id,
                    },
                )
            }
            BuildEditRequest::MoveObject {
                object_id,
                gx,
                gz,
                rot,
                project_id,
                clear_project_id,
                rug_size,
            } => {
                validate_axial_rot(rot)?;
                if !is_undo_replay {
                    validate_layout_coord(gx, gz)?;
                }
                if project_id.is_some() && clear_project_id {
                    return Err(CoreError::rejected(
                        RejectionCode::InvalidInput,
                        "MoveObject cannot specify both projectId and clearProjectId",
                    ));
                }
                if let Some(ref pid) = project_id {
                    ensure_project_exists_tx(tx, pid).await?;
                }
                let prev = sqlx::query(
                    "SELECT id, kind, asset_id, gx, gz, rot, project_id, metadata_json FROM town_objects WHERE id = ?",
                )
                .bind(&object_id)
                .fetch_optional(&mut *tx)
                .await
                .map_err(|e| CoreError::Storage(e.to_string()))?
                .ok_or_else(|| CoreError::NotFound(format!("town_object `{object_id}`")))?;
                let kind_str: String = prev.get("kind");
                let asset_id: String = prev.get("asset_id");
                if asset_id == COIN_MINT_ASSET_ID && project_id.is_some() {
                    return Err(CoreError::rejected(
                        RejectionCode::InvalidInput,
                        "the Coin Mint belongs to the whole guildhouse",
                    ));
                }
                let prev_gx: i32 = prev.get("gx");
                let prev_gz: i32 = prev.get("gz");
                let prev_rot_u8 = decode_row_rot(&prev, &object_id)?;
                let prev_project_id: Option<String> = prev.get("project_id");

                let next_project_id = if clear_project_id {
                    None
                } else if project_id.is_some() {
                    project_id.clone()
                } else {
                    prev_project_id.clone()
                };
                // Only treat as a project reassignment when ownership ACTUALLY changes;
                // moving an occupied desk while supplying its existing projectId preserves bindings.
                let project_changed = next_project_id != prev_project_id;
                if rug_size.is_some() && kind_str != "rug_pod" {
                    return Err(CoreError::rejected(
                        RejectionCode::InvalidInput,
                        "rugSize applies only to Project Carpets",
                    ));
                }
                let prev_metadata_json: String = prev.get("metadata_json");
                let (metadata_json, inverse_size) = if kind_str == "rug_pod" {
                    let mut object = row_to_town_object(&prev)?;
                    object.gx = gx;
                    object.gz = gz;
                    object.rot = rot;
                    let mut inverse_size = None;
                    if let Some(size) = rug_size {
                        validate_rug_dimension(Some(u64::from(size.w)))?;
                        validate_rug_dimension(Some(u64::from(size.h)))?;
                        let original = rug_dimensions(&object);
                        inverse_size = original
                            .get("w")
                            .and_then(Value::as_u64)
                            .zip(original.get("h").and_then(Value::as_u64))
                            .filter(|&(w, h)| (1..=32).contains(&w) && (1..=32).contains(&h))
                            .map(|(w, h)| crate::settings::RugSize {
                                w: w as u32,
                                h: h as u32,
                            });
                        snapshot
                            .prior_rug_dimensions
                            .push((object_id.clone(), original));
                        for key in RUG_DIMENSION_KEYS {
                            object.metadata.remove(key);
                        }
                        object.metadata.insert("w".into(), size.w.into());
                        object.metadata.insert("h".into(), size.h.into());
                    }
                    if !is_undo_replay {
                        validate_rug_placement(tx, &object).await?;
                    }
                    let metadata_json = if rug_size.is_some() {
                        serde_json::to_string(&object.metadata)?
                    } else {
                        prev_metadata_json
                    };
                    (metadata_json, inverse_size)
                } else {
                    (prev_metadata_json, None)
                };

                if !is_undo_replay
                    && kind_str == "decor"
                    && prev_project_id.is_some()
                    && next_project_id.is_none()
                {
                    validate_single_component_id("decor.id", &object_id)?;
                    validate_single_component_id("decor.assetId", &asset_id)?;
                    let decor_count: i64 = sqlx::query_scalar(
                        "SELECT COUNT(*) FROM town_objects
                         WHERE kind = 'decor' AND project_id IS NULL AND asset_id != ?",
                    )
                    .bind(COIN_MINT_ASSET_ID)
                    .fetch_one(&mut *tx)
                    .await
                    .map_err(|e| CoreError::Storage(e.to_string()))?;
                    if decor_count >= MAX_LAYOUT_DECOR as i64 {
                        return Err(CoreError::rejected(
                            RejectionCode::InvalidInput,
                            format!(
                                "campus cannot exceed {MAX_LAYOUT_DECOR} unbound decor objects"
                            ),
                        ));
                    }
                }

                let is_anchor = kind_str == "rug_pod" || kind_str == "coding_desk";
                if is_anchor && project_changed {
                    snapshot.prior_orphaned_at = capture_prior_orphaned_at_tx(
                        tx,
                        &[prev_project_id.as_deref(), next_project_id.as_deref()],
                    )
                    .await?;
                }
                if kind_str == "guild_whiteboard" && project_changed {
                    if !is_undo_replay {
                        for pid in [prev_project_id.as_deref(), next_project_id.as_deref()]
                            .into_iter()
                            .flatten()
                        {
                            let prev_wb: Option<String> = sqlx::query_scalar(
                                "SELECT whiteboard_object_id FROM projects WHERE id = ?",
                            )
                            .bind(pid)
                            .fetch_optional(&mut *tx)
                            .await
                            .map_err(|e| CoreError::Storage(e.to_string()))?
                            .flatten();
                            snapshot
                                .prior_whiteboard_object_ids
                                .push((pid.to_owned(), prev_wb));
                        }
                    } else {
                        // Detach any conflicting project whiteboard pointer before moving project_id
                        // during Undo replay so topology triggers never block valid batch inverses.
                        let cleared_projects: Vec<String> = sqlx::query_scalar(
                            "SELECT id FROM projects WHERE whiteboard_object_id = ?",
                        )
                        .bind(&object_id)
                        .fetch_all(&mut *tx)
                        .await
                        .map_err(|e| CoreError::Storage(e.to_string()))?;
                        if !cleared_projects.is_empty() {
                            if let Some(touched) = touched_binding_projects.as_deref_mut() {
                                touched.extend(cleared_projects);
                            }
                            sqlx::query(
                                "UPDATE projects SET whiteboard_object_id = NULL WHERE whiteboard_object_id = ?",
                            )
                            .bind(&object_id)
                            .execute(&mut *tx)
                            .await
                            .map_err(|e| CoreError::Storage(e.to_string()))?;
                        }
                    }
                }
                if project_changed {
                    if !is_undo_replay {
                        let bound_seats: Vec<String> = sqlx::query_scalar(
                            "SELECT seat_id FROM seat_instances WHERE seat_object_id = ? ORDER BY seat_id",
                        )
                        .bind(&object_id)
                        .fetch_all(&mut *tx)
                        .await
                        .map_err(|e| CoreError::Storage(e.to_string()))?;
                        for sid in bound_seats {
                            snapshot
                                .prior_seat_object_ids
                                .push((sid, Some(object_id.clone())));
                        }
                    } else {
                        let affected_projects: Vec<String> = sqlx::query_scalar(
                            "SELECT DISTINCT project_id FROM seat_instances WHERE seat_object_id = ?",
                        )
                        .bind(&object_id)
                        .fetch_all(&mut *tx)
                        .await
                        .map_err(|e| CoreError::Storage(e.to_string()))?;
                        if !affected_projects.is_empty() {
                            if let Some(touched) = touched_binding_projects.as_deref_mut() {
                                touched.extend(affected_projects);
                            }
                            sqlx::query(
                                "UPDATE seat_instances SET seat_object_id = NULL WHERE seat_object_id = ?",
                            )
                            .bind(&object_id)
                            .execute(&mut *tx)
                            .await
                            .map_err(|e| CoreError::Storage(e.to_string()))?;
                        }
                    }
                }

                sqlx::query(
                    "UPDATE town_objects SET gx = ?, gz = ?, rot = ?, project_id = ?, metadata_json = ? WHERE id = ?",
                )
                .bind(gx)
                .bind(gz)
                .bind(i64::from(rot))
                .bind(&next_project_id)
                .bind(&metadata_json)
                .bind(&object_id)
                .execute(&mut *tx)
                .await
                .map_err(|e| CoreError::Storage(e.to_string()))?;

                if is_anchor && project_changed {
                    reconcile_project_anchors_tx(
                        tx,
                        &[prev_project_id.as_deref(), next_project_id.as_deref()],
                        now,
                    )
                    .await?;
                }

                let (inv_project_id, inv_clear_project_id) = if project_changed {
                    match prev_project_id {
                        Some(pid) => (Some(pid), false),
                        None => (None, true),
                    }
                } else {
                    (None, false)
                };

                (
                    format!("Move {object_id} to ({gx}, {gz})"),
                    BuildEditRequest::MoveObject {
                        object_id,
                        gx: prev_gx,
                        gz: prev_gz,
                        rot: prev_rot_u8,
                        project_id: inv_project_id,
                        clear_project_id: inv_clear_project_id,
                        rug_size: inverse_size,
                    },
                )
            }
            BuildEditRequest::RemoveObject { object_id } => {
                let row = sqlx::query(
                    "SELECT id, kind, asset_id, gx, gz, rot, project_id, metadata_json FROM town_objects WHERE id = ?",
                )
                .bind(&object_id)
                .fetch_optional(&mut *tx)
                .await
                .map_err(|e| CoreError::Storage(e.to_string()))?
                .ok_or_else(|| CoreError::NotFound(format!("town_object `{object_id}`")))?;

                let kind_str: String = row.get("kind");
                let kind: StationKind = parse_enum(&kind_str)?;
                let removed_asset_id: String = row.get("asset_id");
                if removed_asset_id == COIN_MINT_ASSET_ID {
                    return Err(CoreError::rejected(
                        RejectionCode::InvalidInput,
                        "the Coin Mint cannot be removed",
                    ));
                }
                let project_id: Option<String> = row.get("project_id");
                let rot = decode_row_rot(&row, &object_id)?;
                let meta_raw: String = row.get("metadata_json");
                let removed = TownObject {
                    id: row.get("id"),
                    kind,
                    asset_id: row.get("asset_id"),
                    gx: row.get("gx"),
                    gz: row.get("gz"),
                    rot,
                    project_id: project_id.clone(),
                    metadata: serde_json::from_str(&meta_raw)?,
                };

                if kind == StationKind::RugPod {
                    snapshot
                        .prior_rug_dimensions
                        .push((object_id.clone(), rug_dimensions(&removed)));
                }
                let bound_seat_rows = sqlx::query(
                    "SELECT seat_id, project_id FROM seat_instances WHERE seat_object_id = ? ORDER BY seat_id",
                )
                .bind(&object_id)
                .fetch_all(&mut *tx)
                .await
                .map_err(|e| CoreError::Storage(e.to_string()))?;
                let mut seat_detach_projects = std::collections::BTreeSet::<ProjectId>::new();
                for srow in &bound_seat_rows {
                    let seat_id: String = srow.get("seat_id");
                    let seat_proj: String = srow.get("project_id");
                    snapshot
                        .prior_seat_object_ids
                        .push((seat_id, Some(object_id.clone())));
                    seat_detach_projects.insert(seat_proj);
                }

                let is_anchor = matches!(kind, StationKind::CodingDesk | StationKind::RugPod);
                if is_anchor {
                    snapshot.prior_orphaned_at =
                        capture_prior_orphaned_at_tx(tx, &[project_id.as_deref()]).await?;
                }

                if kind == StationKind::GuildWhiteboard {
                    let bound_projects: Vec<String> = sqlx::query_scalar(
                        "SELECT id FROM projects WHERE whiteboard_object_id = ? ORDER BY id",
                    )
                    .bind(&object_id)
                    .fetch_all(&mut *tx)
                    .await
                    .map_err(|e| CoreError::Storage(e.to_string()))?;
                    for pid in &bound_projects {
                        snapshot
                            .prior_whiteboard_object_ids
                            .push((pid.clone(), Some(object_id.clone())));
                    }
                    // Also capture the owning project's active whiteboard even if this removed
                    // whiteboard is currently inactive (so Undo never overwrites the active one!).
                    if let Some(pid) = &project_id {
                        if !bound_projects.iter().any(|p| p == pid) {
                            let active_wb: Option<String> = sqlx::query_scalar(
                                "SELECT whiteboard_object_id FROM projects WHERE id = ?",
                            )
                            .bind(pid)
                            .fetch_optional(&mut *tx)
                            .await
                            .map_err(|e| CoreError::Storage(e.to_string()))?
                            .flatten();
                            snapshot
                                .prior_whiteboard_object_ids
                                .push((pid.clone(), active_wb));
                        }
                    }
                    if !bound_projects.is_empty() {
                        if is_undo_replay {
                            if let Some(touched) = touched_binding_projects.as_deref_mut() {
                                touched.extend(bound_projects.iter().cloned());
                            }
                            sqlx::query(
                                "UPDATE projects SET whiteboard_object_id = NULL WHERE whiteboard_object_id = ?",
                            )
                            .bind(&object_id)
                            .execute(&mut *tx)
                            .await
                            .map_err(|e| CoreError::Storage(e.to_string()))?;
                        } else {
                            sqlx::query(
                                "UPDATE projects SET whiteboard_object_id = NULL, policy_revision = policy_revision + 1 WHERE whiteboard_object_id = ?",
                            )
                            .bind(&object_id)
                            .execute(&mut *tx)
                            .await
                            .map_err(|e| CoreError::Storage(e.to_string()))?;
                        }
                    }
                }

                sqlx::query("DELETE FROM town_objects WHERE id = ?")
                    .bind(&object_id)
                    .execute(&mut *tx)
                    .await
                    .map_err(|e| CoreError::Storage(e.to_string()))?;

                // Advance policy_revision on affected projects when removing an occupied desk detaches seats.
                if is_undo_replay {
                    if let Some(touched) = touched_binding_projects.as_deref_mut() {
                        touched.extend(seat_detach_projects);
                    }
                } else {
                    for pid in seat_detach_projects {
                        sqlx::query(
                            "UPDATE projects SET policy_revision = policy_revision + 1 WHERE id = ?",
                        )
                        .bind(&pid)
                        .execute(&mut *tx)
                        .await
                        .map_err(|e| CoreError::Storage(e.to_string()))?;
                    }
                }

                if is_anchor {
                    reconcile_project_anchors_tx(tx, &[project_id.as_deref()], now).await?;
                }

                (
                    format!("Remove {} ({})", removed.asset_id, removed.id),
                    BuildEditRequest::PlaceObject { object: removed },
                )
            }
            BuildEditRequest::SetTile { tile } => {
                if !is_undo_replay {
                    validate_layout_coord(tile.gx, tile.gz)?;
                    validate_layout_tile_kind(&tile.tile_kind)?;
                }
                let prev = sqlx::query(
                    "SELECT tile_kind, variant FROM town_tiles WHERE gx = ? AND gz = ?",
                )
                .bind(tile.gx)
                .bind(tile.gz)
                .fetch_optional(&mut *tx)
                .await
                .map_err(|e| CoreError::Storage(e.to_string()))?;

                if !is_undo_replay && prev.is_none() {
                    let tile_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM town_tiles")
                        .fetch_one(&mut *tx)
                        .await
                        .map_err(|e| CoreError::Storage(e.to_string()))?;
                    if tile_count >= MAX_LAYOUT_TILES as i64 {
                        return Err(CoreError::rejected(
                            RejectionCode::InvalidInput,
                            format!("campus cannot exceed {MAX_LAYOUT_TILES} floor tiles"),
                        ));
                    }
                }

                let inverse = match prev {
                    Some(r) => BuildEditRequest::SetTile {
                        tile: TownTile {
                            gx: tile.gx,
                            gz: tile.gz,
                            tile_kind: r.get("tile_kind"),
                            variant: r.get("variant"),
                        },
                    },
                    None => BuildEditRequest::RemoveTile {
                        gx: tile.gx,
                        gz: tile.gz,
                    },
                };

                sqlx::query(
                    "INSERT INTO town_tiles (gx, gz, tile_kind, variant) VALUES (?, ?, ?, ?)
                     ON CONFLICT(gx, gz) DO UPDATE SET tile_kind = excluded.tile_kind, variant = excluded.variant",
                )
                .bind(tile.gx)
                .bind(tile.gz)
                .bind(&tile.tile_kind)
                .bind(&tile.variant)
                .execute(&mut *tx)
                .await
                .map_err(|e| CoreError::Storage(e.to_string()))?;

                (
                    format!(
                        "Paint tile ({}, {}) -> {}",
                        tile.gx, tile.gz, tile.tile_kind
                    ),
                    inverse,
                )
            }
            BuildEditRequest::RemoveTile { gx, gz } => {
                let prev = sqlx::query(
                    "SELECT tile_kind, variant FROM town_tiles WHERE gx = ? AND gz = ?",
                )
                .bind(gx)
                .bind(gz)
                .fetch_optional(&mut *tx)
                .await
                .map_err(|e| CoreError::Storage(e.to_string()))?
                .ok_or_else(|| CoreError::NotFound(format!("tile ({gx}, {gz})")))?;
                let prev_tile = TownTile {
                    gx,
                    gz,
                    tile_kind: prev.get("tile_kind"),
                    variant: prev.get("variant"),
                };
                sqlx::query("DELETE FROM town_tiles WHERE gx = ? AND gz = ?")
                    .bind(gx)
                    .bind(gz)
                    .execute(&mut *tx)
                    .await
                    .map_err(|e| CoreError::Storage(e.to_string()))?;
                (
                    format!("Remove tile ({gx}, {gz})"),
                    BuildEditRequest::SetTile { tile: prev_tile },
                )
            }
            BuildEditRequest::SetWall { wall } => {
                if !is_undo_replay {
                    validate_layout_wall(&wall)?;
                }
                let inverse = match wall_style_tx(tx, wall.side, wall.slot).await? {
                    Some(style) => BuildEditRequest::SetWall {
                        wall: TownWall { style, ..wall.clone() },
                    },
                    None => BuildEditRequest::RemoveWall {
                        side: wall.side,
                        slot: wall.slot,
                    },
                };
                sqlx::query(
                    "INSERT INTO town_walls (side, slot, style) VALUES (?, ?, ?)
                     ON CONFLICT(side, slot) DO UPDATE SET style = excluded.style",
                )
                .bind(enum_str(&wall.side)?)
                .bind(wall.slot)
                .bind(&wall.style)
                .execute(&mut *tx)
                .await
                .map_err(|e| CoreError::Storage(e.to_string()))?;
                (
                    format!(
                        "Restyle {} wall slot {} -> {}",
                        enum_str(&wall.side)?,
                        wall.slot,
                        wall.style
                    ),
                    inverse,
                )
            }
            BuildEditRequest::RemoveWall { side, slot } => {
                let style = wall_style_tx(tx, side, slot).await?.ok_or_else(|| {
                    CoreError::NotFound(format!("wall {} slot {slot}", enum_str(&side).unwrap_or_default()))
                })?;
                sqlx::query("DELETE FROM town_walls WHERE side = ? AND slot = ?")
                    .bind(enum_str(&side)?)
                    .bind(slot)
                    .execute(&mut *tx)
                    .await
                    .map_err(|e| CoreError::Storage(e.to_string()))?;
                (
                    format!("Reset {} wall slot {slot}", enum_str(&side)?),
                    BuildEditRequest::SetWall {
                        wall: TownWall { side, slot, style },
                    },
                )
            }
            BuildEditRequest::RestoreOrphanedProject {
                project_id,
                desk_object_id,
            } => {
                ensure_project_exists_tx(tx, &project_id).await?;
                let desk = sqlx::query("SELECT kind, project_id FROM town_objects WHERE id = ?")
                    .bind(&desk_object_id)
                    .fetch_optional(&mut *tx)
                    .await
                    .map_err(|e| CoreError::Storage(e.to_string()))?
                    .ok_or_else(|| CoreError::NotFound(format!("desk `{desk_object_id}`")))?;
                let kind_str: String = desk.get("kind");
                if kind_str != "coding_desk" && kind_str != "rug_pod" {
                    return Err(CoreError::rejected(
                        crate::error::RejectionCode::InvalidInput,
                        format!(
                            "object `{desk_object_id}` is `{kind_str}`, not `coding_desk` or `rug_pod`"
                        ),
                    ));
                }
                let prev_proj: Option<String> = desk.get("project_id");
                snapshot.prior_orphaned_at = capture_prior_orphaned_at_tx(
                    tx,
                    &[prev_proj.as_deref(), Some(project_id.as_str())],
                )
                .await?;
                let was_orphaned = snapshot
                    .prior_orphaned_at
                    .iter()
                    .find(|(pid, _)| pid == &project_id)
                    .and_then(|(_, ts)| ts.as_ref())
                    .is_some();

                sqlx::query("UPDATE town_objects SET project_id = ? WHERE id = ?")
                    .bind(&project_id)
                    .bind(&desk_object_id)
                    .execute(&mut *tx)
                    .await
                    .map_err(|e| CoreError::Storage(e.to_string()))?;

                reconcile_project_anchors_tx(
                    tx,
                    &[prev_proj.as_deref(), Some(project_id.as_str())],
                    now,
                )
                .await?;

                let inverse = BuildEditRequest::UnassignDeskProject {
                    desk_object_id,
                    previous_project_id: prev_proj,
                    reorphan_project_id: was_orphaned.then(|| project_id.clone()),
                };
                (format!("Restore project {project_id}"), inverse)
            }
            BuildEditRequest::UnassignDeskProject {
                desk_object_id,
                previous_project_id,
                reorphan_project_id: _,
            } => {
                if let Some(ref pid) = previous_project_id {
                    ensure_project_exists_tx(tx, pid).await?;
                }
                let desk = sqlx::query("SELECT kind, project_id FROM town_objects WHERE id = ?")
                    .bind(&desk_object_id)
                    .fetch_optional(&mut *tx)
                    .await
                    .map_err(|e| CoreError::Storage(e.to_string()))?
                    .ok_or_else(|| CoreError::NotFound(format!("desk `{desk_object_id}`")))?;
                let kind_str: String = desk.get("kind");
                if kind_str != "coding_desk" && kind_str != "rug_pod" {
                    return Err(CoreError::rejected(
                        crate::error::RejectionCode::InvalidInput,
                        format!(
                            "object `{desk_object_id}` is `{kind_str}`, not `coding_desk` or `rug_pod`"
                        ),
                    ));
                }
                let current_proj: Option<String> = desk.get("project_id");
                // Derive affected projects strictly from actual old/new bindings (R3 P1 #5).
                snapshot.prior_orphaned_at = capture_prior_orphaned_at_tx(
                    tx,
                    &[current_proj.as_deref(), previous_project_id.as_deref()],
                )
                .await?;
                sqlx::query("UPDATE town_objects SET project_id = ? WHERE id = ?")
                    .bind(&previous_project_id)
                    .bind(&desk_object_id)
                    .execute(&mut *tx)
                    .await
                    .map_err(|e| CoreError::Storage(e.to_string()))?;
                reconcile_project_anchors_tx(
                    tx,
                    &[current_proj.as_deref(), previous_project_id.as_deref()],
                    now,
                )
                .await?;
                let inverse = match current_proj {
                    Some(pid) => BuildEditRequest::RestoreOrphanedProject {
                        project_id: pid,
                        desk_object_id,
                    },
                    None => BuildEditRequest::UnassignDeskProject {
                        desk_object_id,
                        previous_project_id: None,
                        reorphan_project_id: None,
                    },
                };
                ("Undo restore orphaned project".to_string(), inverse)
            }
        };

        Ok((description, inverse, snapshot))
    }

    pub async fn load_campus_snapshot(
        &self,
        runtimes: Vec<SeatRuntimeSnapshot>,
    ) -> CoreResult<CampusSnapshot> {
        // Materialize ALL campus rows + workspace summary counters inside ONE consistent read
        // transaction so concurrent repo rebinds or carpet moves can never mix snapshots (#8).
        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        let tiles = list_tiles_tx(&mut *tx).await?;
        let walls = list_walls_tx(&mut *tx).await?;
        let objects = list_objects_tx(&mut *tx).await?;
        let projects = list_projects_tx(&mut *tx).await?;
        let seats = super::seats::list_seats_tx(&mut *tx).await?;
        let seat_personas = super::personas::list_personas_tx(&mut tx).await?;
        let custom_personas = super::personas::list_custom_personas_tx(&mut tx).await?;
        let counters = collect_workspace_counters_tx(&mut *tx).await?;
        tx.commit()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;

        let project_workspaces =
            assemble_project_workspace_summaries(&projects, &objects, &seats, counters).await?;
        Ok(CampusSnapshot {
            daemon_epoch: self.daemon_epoch,
            schema_version: SCHEMA_VERSION,
            store_id: (!self.store_id.is_empty()).then(|| self.store_id.clone()),
            tiles,
            walls,
            objects,
            projects,
            seats,
            runtimes,
            project_workspaces,
            seat_personas,
            custom_personas,
            health_problems: Vec::new(),
            generated_at: Utc::now(),
        })
    }

    /// Scope-filtered Companion snapshot omitting host filesystem paths & raw payloads (P0-07, P1-13).
    pub async fn load_companion_snapshot(&self) -> CoreResult<CompanionCampusSnapshot> {
        self.load_companion_snapshot_scoped(None, None).await
    }

    /// Resource-scoped Companion snapshot filtering seats FIRST, then projects (so seat-only
    /// grants NEVER see unrelated projects), scope-filtered `rug_pod` bounds, pending approvals,
    /// and the authoritative `remote_approval_policy` inside one consistent read tx (P0-07, P1 #4, P2 #9, R2 P1 #3).
    pub async fn load_companion_snapshot_scoped(
        &self,
        allowed_projects: Option<&[String]>,
        allowed_seats: Option<&[String]>,
    ) -> CoreResult<CompanionCampusSnapshot> {
        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;

        let settings_raw: Option<String> =
            sqlx::query_scalar("SELECT value FROM daemon_meta WHERE key = 'guild_settings'")
                .fetch_optional(&mut *tx)
                .await
                .map_err(|e| CoreError::Storage(e.to_string()))?;
        let remote_approval_policy = match settings_raw {
            Some(raw) => {
                serde_json::from_str::<crate::settings::GuildSettings>(&raw)
                    .map_err(CoreError::Serialization)?
                    .remote_approval_policy
            }
            None => crate::settings::GuildSettings::default().remote_approval_policy,
        };

        let personas = super::personas::list_personas_tx(&mut tx).await?;
        let seats: Vec<SeatInstance> = super::seats::list_seats_tx(&mut *tx)
            .await?
            .into_iter()
            .filter(|s| {
                let proj_ok = allowed_projects
                    .map(|list| list.iter().any(|id| id == &s.project_id))
                    .unwrap_or(true);
                let seat_ok = allowed_seats
                    .map(|list| list.iter().any(|id| id == &s.seat_id))
                    .unwrap_or(true);
                proj_ok && seat_ok
            })
            .collect();
        let allowed_seat_ids: std::collections::HashSet<&str> =
            seats.iter().map(|s| s.seat_id.as_str()).collect();
        let seat_owned_projects: std::collections::HashSet<&str> =
            seats.iter().map(|s| s.project_id.as_str()).collect();

        let filtered_projects: Vec<ProjectPod> = list_projects_tx(&mut *tx)
            .await?
            .into_iter()
            .filter(|p| {
                let explicit_proj_ok = allowed_projects
                    .map(|list| list.iter().any(|id| id == &p.id))
                    .unwrap_or(true);
                let seat_proj_ok = if allowed_seats.is_some() {
                    seat_owned_projects.contains(p.id.as_str())
                } else {
                    true
                };
                explicit_proj_ok && seat_proj_ok
            })
            .collect();
        let allowed_project_ids: Vec<&str> =
            filtered_projects.iter().map(|p| p.id.as_str()).collect();
        let mut rug_bounds_by_project =
            load_project_rug_bounds_tx(&mut *tx, &allowed_project_ids).await?;
        let projects: Vec<CompanionProjectSummary> = filtered_projects
            .into_iter()
            .map(|p| {
                let rug_bounds = rug_bounds_by_project.remove(&p.id);
                CompanionProjectSummary::from_project_pod(p, rug_bounds)
            })
            .collect();

        let rows = sqlx::query(
            "SELECT approval_id, seat_id, connection_id, daemon_epoch, conn_gen, title, allowed_choices_json, request_payload_json, payload_byte_len, canonical_action_digest, risk_class, decision_state, expires_at
             FROM approvals
             WHERE decision_state = 'pending' AND vendor_resolution = 'open'
             ORDER BY created_at_ms ASC",
        )
        .fetch_all(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        tx.commit()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;

        let mut pending_approvals = Vec::with_capacity(rows.len());
        for r in rows {
            let seat_id: String = r
                .try_get("seat_id")
                .map_err(|e| CoreError::Storage(e.to_string()))?;
            if !allowed_seat_ids.contains(seat_id.as_str()) {
                continue;
            }
            let risk_raw: String = r
                .try_get("risk_class")
                .map_err(|e| CoreError::Storage(e.to_string()))?;
            let dec_raw: String = r
                .try_get("decision_state")
                .map_err(|e| CoreError::Storage(e.to_string()))?;
            let exp_raw: Option<String> = r
                .try_get("expires_at")
                .map_err(|e| CoreError::Storage(e.to_string()))?;
            let len_i64: i64 = r
                .try_get("payload_byte_len")
                .map_err(|e| CoreError::Storage(e.to_string()))?;
            let allowed_raw: String = r
                .try_get("allowed_choices_json")
                .map_err(|e| CoreError::Storage(e.to_string()))?;
            let allowed_choices: Vec<crate::runtime::ApprovalChoice> =
                serde_json::from_str(&allowed_raw).unwrap_or_default();
            let req_payload_raw: String = r
                .try_get("request_payload_json")
                .map_err(|e| CoreError::Storage(e.to_string()))?;
            // Preserve tagged request variant (offered choiceIds & UserInputQuestions) while
            // stripping raw canonicalPayload & host cwd from ToolApproval summaries (FE-P0-06, P1-13).
            let summary_payload =
                serde_json::from_str::<crate::runtime::PendingRequestPayload>(&req_payload_raw)
                    .ok()
                    .map(|p| match p {
                        crate::runtime::PendingRequestPayload::ToolApproval {
                            payload_byte_len,
                            canonical_action_digest,
                            risk_class,
                            offered_choices,
                            ..
                        } => crate::runtime::PendingRequestPayload::ToolApproval {
                            canonical_payload: String::new(),
                            payload_byte_len,
                            canonical_action_digest,
                            cwd: None,
                            risk_class,
                            offered_choices,
                        },
                        q @ (crate::runtime::PendingRequestPayload::UserInputQuestions {
                            ..
                        }
                        | crate::runtime::PendingRequestPayload::Plan { .. }) => q,
                    });
            pending_approvals.push(CompanionPendingApprovalSummary {
                approval_id: r
                    .try_get("approval_id")
                    .map_err(|e| CoreError::Storage(e.to_string()))?,
                seat_id,
                connection_id: r
                    .try_get("connection_id")
                    .map_err(|e| CoreError::Storage(e.to_string()))?,
                daemon_epoch: r
                    .try_get("daemon_epoch")
                    .map_err(|e| CoreError::Storage(e.to_string()))?,
                conn_gen: r
                    .try_get("conn_gen")
                    .map_err(|e| CoreError::Storage(e.to_string()))?,
                title: r
                    .try_get("title")
                    .map_err(|e| CoreError::Storage(e.to_string()))?,
                payload_byte_len: u32::try_from(len_i64).unwrap_or(u32::MAX),
                canonical_action_digest: r
                    .try_get("canonical_action_digest")
                    .map_err(|e| CoreError::Storage(e.to_string()))?,
                risk_class: parse_enum::<ApprovalRiskClass>(&risk_raw)?,
                decision_state: parse_enum::<ApprovalDecisionState>(&dec_raw)?,
                expires_at: exp_raw.as_deref().map(parse_rfc3339).transpose()?,
                allowed_choices,
                payload: summary_payload,
            });
        }

        let mut settled_turns: HashMap<String, (String, crate::store::CompanionTurnOutcome)> =
            HashMap::new();
        for chunk in seats.chunks(500) {
            let mut qb = sqlx::QueryBuilder::<sqlx::Sqlite>::new(
                "WITH scoped(seat_id) AS (VALUES ",
            );
            let mut sep = qb.separated(", ");
            for seat in chunk {
                sep.push("(");
                sep.push_bind_unseparated(&seat.seat_id);
                sep.push_unseparated(")");
            }
            qb.push(
                ") SELECT o.seat_id,
                         COALESCE(NULLIF(o.harness_turn_id, ''), o.op_id) AS turn_id,
                         o.state
                  FROM scoped s
                  JOIN operations o
                    ON o.rowid = (
                        SELECT o2.rowid
                        FROM operations o2
                        WHERE o2.seat_id = s.seat_id
                          AND o2.terminal_at_ms IS NOT NULL
                          AND o2.state IN ('completed', 'failed', 'interrupted', 'indeterminate')
                        ORDER BY o2.terminal_at_ms DESC, o2.rowid DESC
                        LIMIT 1
                    )",
            );
            let settled_rows = qb
                .build()
                .fetch_all(&self.pool)
                .await
                .map_err(|e| CoreError::Storage(e.to_string()))?;
            for row in settled_rows {
                let seat_id: String = row
                    .try_get("seat_id")
                    .map_err(|e| CoreError::Storage(e.to_string()))?;
                let turn_id: String = row
                    .try_get("turn_id")
                    .map_err(|e| CoreError::Storage(e.to_string()))?;
                let state: String = row
                    .try_get("state")
                    .map_err(|e| CoreError::Storage(e.to_string()))?;
                if turn_id.trim().is_empty() {
                    continue;
                }
                let outcome = match state.as_str() {
                    "completed" => crate::store::CompanionTurnOutcome::Completed,
                    "interrupted" => crate::store::CompanionTurnOutcome::Cancelled,
                    "failed" | "indeterminate" => crate::store::CompanionTurnOutcome::Failed,
                    _ => continue,
                };
                settled_turns.insert(seat_id, (turn_id, outcome));
            }
        }

        let companion_seats: Vec<crate::store::CompanionSeatSummary> = seats
            .into_iter()
            .map(|seat| {
                let last_turn = settled_turns.get(&seat.seat_id);
                crate::store::CompanionSeatSummary {
                    workspace: None,
                    turn_times: Default::default(),
                    persona: personas
                        .get(&seat.seat_id)
                        .and_then(|record| record.persona.as_ref())
                        .map(crate::persona::SeatPersona::companion),
                    active_turn_id: None,
                    last_turn_id: last_turn.map(|(tid, _)| tid.clone()),
                    last_turn_outcome: last_turn.map(|(_, outcome)| *outcome),
                    live_turn_kind: None,
                    live_turn_thread_key: None,
                    seat,
                    active_task_list: None,
                    background_tasks: Vec::new(),
                    prompt_options: None,
                    model_change: Default::default(),
                    next_scheduled_wake_at: None,
                    quota_resume: None,
                    cli_restart_pending: false,
                }
            })
            .collect();

        Ok(CompanionCampusSnapshot {
            daemon_epoch: self.daemon_epoch,
            store_id: (!self.store_id.is_empty()).then(|| self.store_id.clone()),
            projects,
            seats: companion_seats,
            pending_approvals,
            remote_approval_policy,
            require_step_up_for_high_risk: false,
            quota_history_available: false,
            seat_model: false,
            project_approval_mode: false,
            desktop_access: false,
            keep_awake_available: false,
            full_snapshot: None,
            generated_at: Utc::now(),
        })
    }
}

#[cfg(all(test, windows))]
#[test]
fn project_unc_paths_compare_without_verbatim_prefix_and_case() {
    let plain = crate::artifact_fs::normalize_windows_verbatim_prefix(Path::new(
        r"\\?\UNC\Server\Share\Repo",
    ))
    .unwrap();
    assert_eq!(plain, Path::new(r"\\Server\Share\Repo"));
    assert!(repo_paths_equal(&plain, Path::new(r"\\server\share\repo")));
    assert!(!repo_paths_equal(
        &plain,
        Path::new(r"\\server\share\other")
    ));
}

#[cfg(test)]
#[tokio::test]
async fn dual_undo_logs_prune_contiguously_in_replay_order_and_resist_clock_rollback() {
    // 1. Nonmonotonic legacy timestamp on an older row must never evict a newer head entry.
    let base_desc = vec![(501, 10), (500, 500), (2, 2), (1, 9_999_999)];
    assert_eq!(dual_undo_prune_cutoffs(&base_desc, &[], 3), (Some(1), None));

    // 2. Real SQLite logs cap at MAX_BUILD_UNDO_ENTRIES combined in exact replay order:
    // an older wall entry is evicted once 500 newer base entries exist.
    let store = SqliteStore::open(Path::new(":memory:"), true).await.unwrap();
    store
        .apply_build_edit(BuildEditRequest::SetWall {
            wall: TownWall {
                side: WallSide::Nw,
                slot: 0,
                style: "wall_brick".into(),
            },
        })
        .await
        .unwrap();
    let wall_ms: i64 = sqlx::query_scalar("SELECT created_at_ms FROM town_wall_undo_log LIMIT 1")
        .fetch_one(&store.pool)
        .await
        .unwrap();

    // Seed 499 newer base entries (499 + 1 wall == MAX_BUILD_UNDO_ENTRIES).
    let dummy_payload = serde_json::to_string(&StoredBuildUndoPayload::WithSnapshot {
        inverse: BuildEditRequest::RemoveTile { gx: 99, gz: 99 },
        prior_orphaned_at: Vec::new(),
        prior_seat_object_ids: Vec::new(),
        prior_whiteboard_object_ids: Vec::new(),
        prior_rug_dimensions: Vec::new(),
        purchases: Vec::new(),
    })
    .unwrap();
    let now_rfc = Utc::now().to_rfc3339();
    let mut tx = store.pool.begin().await.unwrap();
    for i in 1..=(MAX_BUILD_UNDO_ENTRIES as i64 - 1) {
        sqlx::query(
            "INSERT INTO build_undo_log (description, inverse_request_json, created_at, created_at_ms)
             VALUES ('seed', ?, ?, ?)",
        )
        .bind(&dummy_payload)
        .bind(&now_rfc)
        .bind(wall_ms + i)
        .execute(&mut *tx)
        .await
        .unwrap();
    }
    tx.commit().await.unwrap();

    // The 500th newer base edit pushes total to 501, evicting the older wall entry while keeping all 500 base entries.
    store
        .apply_build_edit(BuildEditRequest::SetTile {
            tile: TownTile {
                gx: 1,
                gz: 1,
                tile_kind: "tile_stone".into(),
                variant: None,
            },
        })
        .await
        .unwrap();

    let base_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM build_undo_log")
        .fetch_one(&store.pool)
        .await
        .unwrap();
    let wall_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM town_wall_undo_log")
        .fetch_one(&store.pool)
        .await
        .unwrap();
    assert_eq!(base_count as usize, MAX_BUILD_UNDO_ENTRIES);
    assert_eq!(wall_count, 0, "older wall entry evicted once 500 newer base entries exist");

    // 3. Even if an older base row had an inflated timestamp, a newer edit evicts the lowest id, not the head.
    let head_id: i64 = sqlx::query_scalar("SELECT MAX(id) FROM build_undo_log")
        .fetch_one(&store.pool)
        .await
        .unwrap();
    let oldest_id: i64 = sqlx::query_scalar("SELECT MIN(id) FROM build_undo_log")
        .fetch_one(&store.pool)
        .await
        .unwrap();
    sqlx::query("UPDATE build_undo_log SET created_at_ms = ? WHERE id = ?")
        .bind(wall_ms + 10_000_000)
        .bind(oldest_id)
        .execute(&store.pool)
        .await
        .unwrap();
    store
        .apply_build_edit(BuildEditRequest::SetTile {
            tile: TownTile {
                gx: 2,
                gz: 2,
                tile_kind: "tile_wood".into(),
                variant: None,
            },
        })
        .await
        .unwrap();

    let remaining_oldest: i64 = sqlx::query_scalar("SELECT MIN(id) FROM build_undo_log")
        .fetch_one(&store.pool)
        .await
        .unwrap();
    let head_still_exists: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM build_undo_log WHERE id = ?")
            .bind(head_id)
            .fetch_one(&store.pool)
            .await
            .unwrap();
    assert!(remaining_oldest > oldest_id, "oldest id pruned despite inflated timestamp");
    assert_eq!(head_still_exists, 1, "prior head entry preserved");
}
