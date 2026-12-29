use super::*;

impl WorldToolHandler {
    pub(super) async fn handle_artifacts(
        &self,
        tool_name: &str,
        args: &Map<String, Value>,
        seat: SeatInstance,
        project: acr_core::domain::ProjectPod,
    ) -> CoreResult<McpToolOutcome> {
        match tool_name {
            "board_list_artifacts" => {
                let limit = args
                    .get("limit")
                    .and_then(json_integral_i64)
                    .unwrap_or(20)
                    .clamp(1, 50) as usize;
                let artifacts = self.store.list_whiteboard_artifacts(&project.id).await?;
                let items: Vec<Value> = artifacts
                    .into_iter()
                    .take(limit)
                    .map(|art| {
                        json!({
                            "artifactId": art.artifact_id,
                            "title": art.title,
                            "relPath": art.source_rel_path,
                            "mimeType": art.mime_type,
                            "byteSize": art.byte_size,
                            "sha256": art.sha256,
                            "pinnedBySeatId": art.pinned_by_seat_id,
                            "createdAt": art.created_at,
                            "pinned": art.pinned,
                            "version": art.version,
                            "updatedAt": art.updated_at,
                        })
                    })
                    .collect();
                Ok(McpToolOutcome::ok(json!({
                    "projectId": project.id,
                    "count": items.len(),
                    "artifacts": items,
                })))
            }
            "board_read_artifact" => {
                let Some(artifact_id) = args
                    .get("artifact_id")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                else {
                    return Ok(McpToolOutcome::denied(
                        "invalid_artifact_id",
                        "pass_non_empty_artifact_id",
                    ));
                };
                if acr_core::ids::validate_single_component_id("artifact_id", artifact_id).is_err()
                {
                    return Ok(McpToolOutcome::denied(
                        "invalid_artifact_id",
                        "pass_valid_artifact_id_from_board_list_artifacts",
                    ));
                }
                let Some(latest_artifact) = self.store.get_whiteboard_artifact(artifact_id).await?
                else {
                    return Ok(McpToolOutcome::denied(
                        "artifact_not_found",
                        "call_board_list_artifacts",
                    ));
                };
                if latest_artifact.project_id != project.id {
                    return Ok(McpToolOutcome::denied(
                        "cross_project_denied",
                        "artifact_belongs_to_another_project",
                    ));
                }
                let requested_version: Option<u32> = match args.get("version") {
                    None | Some(Value::Null) => None,
                    Some(val) => {
                        let Some(ver) = json_integral_u64(val)
                            .and_then(|n| u32::try_from(n).ok())
                            .filter(|&n| n >= 1)
                        else {
                            return Ok(McpToolOutcome::denied(
                                "invalid_version",
                                "version_must_be_a_positive_integer",
                            ));
                        };
                        Some(ver)
                    }
                };
                let artifact = match requested_version {
                    None => latest_artifact,
                    Some(ver) => {
                        let Some(found) = self
                            .store
                            .get_whiteboard_artifact_version(&project.id, artifact_id, Some(ver))
                            .await?
                        else {
                            return Ok(McpToolOutcome::denied(
                                "artifact_version_not_found",
                                "omit_version_for_latest_or_pass_existing_version",
                            ));
                        };
                        found
                    }
                };
                let start_line_arg = args.get("start_line").and_then(json_integral_i64);
                let end_line_arg = args.get("end_line").and_then(json_integral_i64);
                if let (Some(s), Some(e)) = (start_line_arg, end_line_arg) {
                    if e < s {
                        return Ok(McpToolOutcome::denied(
                            "invalid_line_range",
                            "end_line_must_be_ge_start_line",
                        ));
                    }
                }
                let max_bytes = args
                    .get("max_bytes")
                    .and_then(json_integral_i64)
                    .unwrap_or(65_536)
                    .clamp(1, 131_072) as usize;
                let artifact_limit_bytes = self
                    .store
                    .load_guild_settings()
                    .await
                    .ok()
                    .map(|s| {
                        s.effective_u64("limits.artifactMb", None).clamp(5, 100) * 1024 * 1024
                    })
                    .unwrap_or(MAX_PINNED_ARTIFACT_BYTES);
                let blob_path = content_addressed_blob_path(&self.blobs_dir, &artifact.sha256)?;
                let expected_size = u64::try_from(artifact.byte_size).unwrap_or(u64::MAX);
                let sha = artifact.sha256.clone();
                let read_cap = artifact_limit_bytes.max(crate::state::MAX_CONFIGURABLE_ARTIFACT_BYTES);
                let bytes = match tokio::task::spawn_blocking(move || {
                    acr_core::artifact_fs::read_verified_blob(
                        &blob_path,
                        &sha,
                        expected_size,
                        read_cap,
                    )
                })
                .await
                {
                    Ok(Ok(b)) => b,
                    _ => {
                        return Ok(McpToolOutcome::denied(
                            "artifact_blob_unavailable",
                            "re_pin_artifact_from_workspace",
                        ));
                    }
                };
                let mime = acr_core::artifact_fs::resolve_artifact_mime_type(
                    Some(&artifact.mime_type),
                    &artifact.source_rel_path,
                    &bytes,
                );
                if is_text_artifact_mime(&mime) {
                    if let Ok(text) = std::str::from_utf8(&bytes) {
                        let lines: Vec<&str> = text.lines().collect();
                        let total_lines = lines.len();
                        let start_line = start_line_arg.unwrap_or(1).max(1) as usize;
                        let end_line = end_line_arg
                            .map(|v| v.max(1) as usize)
                            .unwrap_or(total_lines)
                            .min(total_lines);
                        let mut content = String::new();
                        let mut truncated = false;
                        let mut last_included = start_line.saturating_sub(1);
                        if start_line <= total_lines && start_line <= end_line {
                            for line_no in start_line..=end_line {
                                let formatted = format!("{line_no}: {}\n", lines[line_no - 1]);
                                if content.len() + formatted.len() > max_bytes {
                                    let remain = max_bytes.saturating_sub(content.len());
                                    if remain > 0 {
                                        let cut = floor_char_boundary(&formatted, remain);
                                        content.push_str(&formatted[..cut]);
                                        if cut > 0 {
                                            last_included = line_no;
                                        }
                                    }
                                    truncated = true;
                                    break;
                                }
                                content.push_str(&formatted);
                                last_included = line_no;
                            }
                        }
                        return Ok(McpToolOutcome::ok(json!({
                            "artifactId": artifact.artifact_id,
                            "title": artifact.title,
                            "relPath": artifact.source_rel_path,
                            "mimeType": mime,
                            "byteSize": artifact.byte_size,
                            "version": artifact.version,
                            "pinned": artifact.pinned,
                            "updatedAt": artifact.updated_at,
                            "totalLines": total_lines,
                            "startLine": if total_lines == 0 { 0 } else { start_line.min(total_lines) },
                            "endLine": last_included,
                            "truncated": truncated,
                            "binary": false,
                            "content": content,
                        })));
                    }
                }
                let staged_path = if let Some(attachments) = &self.attachment_store {
                    match attachments
                        .stage_artifact_copy(
                            &self.store,
                            &artifact.artifact_id,
                            artifact.version,
                            &artifact.sha256,
                            &artifact.source_rel_path,
                            bytes,
                        )
                        .await
                    {
                        Ok(path) => {
                            if let Some(peer_access) = &self.peer_read_access {
                                peer_access.allow_exact_file_for_seat(seat.seat_id.clone(), &path);
                            }
                            Some(path)
                        }
                        Err(err) => {
                            tracing::warn!(
                                artifact_id = %artifact.artifact_id,
                                error = %err,
                                "failed staging read-only artifact copy for agent"
                            );
                            None
                        }
                    }
                } else {
                    None
                };
                let mut payload = json!({
                    "artifactId": artifact.artifact_id,
                    "title": artifact.title,
                    "relPath": artifact.source_rel_path,
                    "mimeType": mime,
                    "byteSize": artifact.byte_size,
                    "sha256": artifact.sha256,
                    "version": artifact.version,
                    "pinned": artifact.pinned,
                    "updatedAt": artifact.updated_at,
                    "binary": true,
                });
                if let Some(path) = staged_path {
                    if let Some(obj) = payload.as_object_mut() {
                        obj.insert(
                            "localPath".to_string(),
                            Value::String(path.to_string_lossy().into_owned()),
                        );
                        obj.insert("readOnly".to_string(), Value::Bool(true));
                    }
                }
                Ok(McpToolOutcome::ok(payload))
            }
            "board_pin_artifact" => {
                let explicit_pin: Option<bool> = match args.get("pin") {
                    None | Some(Value::Null) => None,
                    Some(Value::Bool(b)) => Some(*b),
                    Some(_) => {
                        return Ok(McpToolOutcome::denied(
                            "invalid_artifact_input",
                            "pin_must_be_boolean",
                        ));
                    }
                };
                let update_artifact_id: Option<&str> = match args.get("artifact_id") {
                    None | Some(Value::Null) => None,
                    Some(Value::String(s)) if !s.trim().is_empty() => {
                        let id = s.trim();
                        if acr_core::ids::validate_single_component_id("artifact_id", id).is_err() {
                            return Ok(McpToolOutcome::denied(
                                "invalid_artifact_id",
                                "pass_valid_artifact_id_from_board_list_artifacts",
                            ));
                        }
                        Some(id)
                    }
                    Some(_) => {
                        return Ok(McpToolOutcome::denied(
                            "invalid_artifact_id",
                            "artifact_id_must_be_a_non_empty_string",
                        ));
                    }
                };
                if let Some(target_id) = update_artifact_id {
                    let Some(existing) = self.store.get_whiteboard_artifact(target_id).await?
                    else {
                        return Ok(McpToolOutcome::denied(
                            "artifact_not_found",
                            "call_board_list_artifacts",
                        ));
                    };
                    if existing.project_id != project.id {
                        return Ok(McpToolOutcome::denied(
                            "cross_project_denied",
                            "artifact_belongs_to_another_project",
                        ));
                    }
                    let is_upload = matches!(
                        &existing.provenance,
                        ArtifactProvenance::Generated { producer, .. } if producer == "upload"
                    );
                    if existing.pinned_by_seat_id.is_none() || is_upload {
                        return Ok(McpToolOutcome::denied(
                            "artifact_update_forbidden",
                            "agents_cannot_update_user_uploaded_artifacts",
                        ));
                    }
                    if existing.pinned_by_seat_id.as_deref() != Some(seat.seat_id.as_str()) {
                        return Ok(McpToolOutcome::denied(
                            "artifact_update_forbidden",
                            "agents_can_only_update_their_own_artifacts",
                        ));
                    }
                }

                let raw_title_opt = args.get("title").and_then(Value::as_str);
                let clean_title = raw_title_opt
                    .map(|raw| strip_bidi_overrides(raw).trim().to_owned())
                    .unwrap_or_default();
                let title = if clean_title.is_empty() {
                    "Artifact".to_string()
                } else {
                    clean_title.clone()
                };
                let update_title = (!clean_title.is_empty()).then_some(clean_title.as_str());
                let provided_mime = args.get("mime_type").and_then(Value::as_str);

                let rel_path_val = args.get("rel_path");
                let content_val = args.get("content");
                let content_base64_val = args.get("content_base64");
                let filename_val = args.get("filename");
                if [rel_path_val, content_val, content_base64_val, filename_val]
                    .into_iter()
                    .flatten()
                    .any(|v| !v.is_string())
                {
                    return Ok(McpToolOutcome::denied(
                        "invalid_artifact_input",
                        "rel_path_content_content_base64_and_filename_must_be_strings_when_provided",
                    ));
                }
                let has_rel_path = rel_path_val.is_some();
                let has_content = content_val.is_some();
                let has_base64 = content_base64_val.is_some();
                let has_generated = has_content || has_base64 || filename_val.is_some();

                if has_rel_path == has_generated || (has_content && has_base64) {
                    return Ok(McpToolOutcome::denied(
                        "invalid_artifact_input",
                        "provide_either_rel_path_or_filename_with_content_or_content_base64",
                    ));
                }

                let art = if has_rel_path {
                    let Some(rel_path) = rel_path_val
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    else {
                        return Ok(McpToolOutcome::denied(
                            "invalid_artifact_input",
                            "rel_path_must_be_a_non_empty_string",
                        ));
                    };
                    // Prefer the seat's bound out-of-repo worktree; refuse inactive/quarantined bindings
                    // rather than silently falling back to project.repo_path (P0-09).
                    let workspace_root = match self
                        .store
                        .lookup_seat_workspace(&seat.seat_id)
                        .await?
                    {
                        acr_core::sqlite::SeatWorkspaceLookup::ActiveWorktree(wt) => wt,
                        acr_core::sqlite::SeatWorkspaceLookup::InactiveWorktree { .. } => {
                            return Ok(McpToolOutcome::denied(
                                    "worktree_inactive",
                                    "your worktree cannot be read; pass content and filename instead of rel_path",
                                ));
                        }
                        acr_core::sqlite::SeatWorkspaceLookup::NoBinding => {
                            match project.repo_path.as_deref() {
                                Some(root) => root.to_string(),
                                None => {
                                    return Ok(McpToolOutcome::denied(
                                            "no_repo_attached",
                                            "this project has no folder; pass content and filename instead of rel_path",
                                        ));
                                }
                            }
                        }
                    };
                    let artifact_limit_bytes = self
                        .store
                        .load_guild_settings()
                        .await
                        .ok()
                        .map(|s| {
                            s.effective_u64("limits.artifactMb", None).clamp(5, 100) * 1024 * 1024
                        })
                        .unwrap_or(MAX_PINNED_ARTIFACT_BYTES);
                    let root_owned = workspace_root;
                    let rel_owned = rel_path.to_owned();
                    let blob = match tokio::task::spawn_blocking(move || {
                        read_contained_workspace_artifact(
                            Path::new(&root_owned),
                            &rel_owned,
                            artifact_limit_bytes,
                        )
                    })
                    .await
                    {
                        Ok(Ok(b)) => b,
                        _ => {
                            return Ok(McpToolOutcome::denied(
                                "artifact_containment_rejected",
                                "rel_path must be a regular file inside your workspace within the configured artifact size limit; otherwise pass content and filename",
                            ));
                        }
                    };
                    let mime_type = resolve_artifact_mime_type(
                        provided_mime,
                        &blob.normalized_rel_path,
                        &blob.bytes,
                    );
                    let blobs_dir = self.blobs_dir.clone();
                    let sha_for_task = blob.sha256_hex.clone();
                    let bytes_for_task = blob.bytes;
                    let blob_path = tokio::task::spawn_blocking(move || {
                        publish_content_addressed_blob(
                            &blobs_dir,
                            &bytes_for_task,
                            &sha_for_task,
                            artifact_limit_bytes,
                        )
                    })
                    .await
                    .map_err(|e| acr_core::error::CoreError::Storage(e.to_string()))??;

                    let provenance = ArtifactProvenance::Repository {
                        branch: "HEAD".to_string(),
                        commit_sha: "workspace".to_string(),
                        rel_path: blob.normalized_rel_path,
                    };
                    if let Some(target_id) = update_artifact_id {
                        match self
                            .store
                            .update_whiteboard_artifact_version(
                                &project.id,
                                target_id,
                                &seat.seat_id,
                                update_title,
                                &blob.sha256_hex,
                                blob.byte_size,
                                &mime_type,
                                provenance,
                                explicit_pin,
                            )
                            .await
                        {
                            Ok(art) => art,
                            Err(err)
                                if err.to_wire_rejection().code == RejectionCode::Forbidden =>
                            {
                                return Ok(McpToolOutcome::denied(
                                    "artifact_update_forbidden",
                                    "agents_can_only_update_their_own_artifacts",
                                ));
                            }
                            Err(err) => return Err(err),
                        }
                    } else {
                        self.store
                            .pin_whiteboard_artifact_with_pin(
                                &project.id,
                                &title,
                                &blob.sha256_hex,
                                blob.byte_size,
                                &mime_type,
                                provenance,
                                &blob_path.to_string_lossy(),
                                Some(&seat.seat_id),
                                explicit_pin.unwrap_or(true),
                            )
                            .await?
                    }
                } else {
                    let Some(raw_filename) = filename_val
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    else {
                        return Ok(McpToolOutcome::denied(
                            "invalid_artifact_input",
                            "generated_artifact_requires_filename_with_content_or_content_base64",
                        ));
                    };
                    let clean_filename = match sanitize_generated_artifact_filename(raw_filename) {
                        Ok(clean) => clean,
                        Err(_) => {
                            return Ok(McpToolOutcome::denied(
                                "invalid_artifact_input",
                                "filename_must_be_safe_relative_path",
                            ));
                        }
                    };
                    let (bytes, max_bytes): (Vec<u8>, u64) =
                        if let Some(b64_raw) = content_base64_val.and_then(Value::as_str) {
                            const MAX_GENERATED_BINARY_ARTIFACT_BYTES: u64 = 5 * 1024 * 1024;
                            let compact: String = b64_raw
                                .chars()
                                .filter(|c| !c.is_ascii_whitespace())
                                .collect();
                            if compact.is_empty() {
                                return Ok(McpToolOutcome::denied(
                                    "invalid_artifact_input",
                                    "content_base64_must_not_be_empty",
                                ));
                            }
                            let max_encoded_len =
                                ((MAX_GENERATED_BINARY_ARTIFACT_BYTES as usize) * 4 / 3) + 16;
                            if compact.len() > max_encoded_len {
                                return Ok(McpToolOutcome::denied(
                                    "artifact_too_large",
                                    "generated_binary_artifact_exceeds_5mib_limit",
                                ));
                            }
                            let decoded = match base64::engine::general_purpose::STANDARD
                                .decode(compact.as_bytes())
                            {
                                Ok(bytes) => bytes,
                                Err(_) => {
                                    return Ok(McpToolOutcome::denied(
                                        "invalid_artifact_input",
                                        "content_base64_must_be_valid_base64",
                                    ));
                                }
                            };
                            if u64::try_from(decoded.len()).unwrap_or(u64::MAX)
                                > MAX_GENERATED_BINARY_ARTIFACT_BYTES
                            {
                                return Ok(McpToolOutcome::denied(
                                    "artifact_too_large",
                                    "generated_binary_artifact_exceeds_5mib_limit",
                                ));
                            }
                            (decoded, MAX_GENERATED_BINARY_ARTIFACT_BYTES)
                        } else if let Some(content) = content_val.and_then(Value::as_str) {
                            let content_len = u64::try_from(content.len()).unwrap_or(u64::MAX);
                            if content_len > MAX_GENERATED_ARTIFACT_BYTES {
                                return Ok(McpToolOutcome::denied(
                                    "artifact_too_large",
                                    "generated_artifact_exceeds_2mib_limit",
                                ));
                            }
                            (content.as_bytes().to_vec(), MAX_GENERATED_ARTIFACT_BYTES)
                        } else {
                            return Ok(McpToolOutcome::denied(
                            "invalid_artifact_input",
                            "generated_artifact_requires_filename_with_content_or_content_base64",
                        ));
                        };
                    let sha256_hex = hex::encode(Sha256::digest(&bytes));
                    let byte_size = i64::try_from(bytes.len()).map_err(|_| {
                        acr_core::error::CoreError::rejected(
                            acr_core::error::RejectionCode::InvalidInput,
                            "artifact byte size overflow",
                        )
                    })?;
                    let mime_type =
                        resolve_artifact_mime_type(provided_mime, &clean_filename, &bytes);
                    let blobs_dir = self.blobs_dir.clone();
                    let sha_for_task = sha256_hex.clone();
                    let blob_path = tokio::task::spawn_blocking(move || {
                        publish_content_addressed_blob(&blobs_dir, &bytes, &sha_for_task, max_bytes)
                    })
                    .await
                    .map_err(|e| acr_core::error::CoreError::Storage(e.to_string()))??;

                    let provenance = ArtifactProvenance::Generated {
                        producer: seat.display_name.clone(),
                        rel_path: clean_filename,
                    };
                    if let Some(target_id) = update_artifact_id {
                        match self
                            .store
                            .update_whiteboard_artifact_version(
                                &project.id,
                                target_id,
                                &seat.seat_id,
                                update_title,
                                &sha256_hex,
                                byte_size,
                                &mime_type,
                                provenance,
                                explicit_pin,
                            )
                            .await
                        {
                            Ok(art) => art,
                            Err(err)
                                if err.to_wire_rejection().code == RejectionCode::Forbidden =>
                            {
                                return Ok(McpToolOutcome::denied(
                                    "artifact_update_forbidden",
                                    "agents_can_only_update_their_own_artifacts",
                                ));
                            }
                            Err(err) => return Err(err),
                        }
                    } else {
                        self.store
                            .pin_whiteboard_artifact_with_pin(
                                &project.id,
                                &title,
                                &sha256_hex,
                                byte_size,
                                &mime_type,
                                provenance,
                                &blob_path.to_string_lossy(),
                                Some(&seat.seat_id),
                                explicit_pin.unwrap_or(true),
                            )
                            .await?
                    }
                };

                let _ = self.events_tx.send(DaemonEvent::WhiteboardUpdated {
                    project_id: project.id.clone(),
                });
                let lower_mime = art.mime_type.to_ascii_lowercase();
                let lower_path = art.source_rel_path.to_ascii_lowercase();
                let is_visual = lower_mime.starts_with("image/")
                    || lower_mime.contains("svg")
                    || lower_mime.contains("html")
                    || lower_path.ends_with(".mmd")
                    || lower_path.ends_with(".mermaid")
                    || lower_path.ends_with(".svg")
                    || lower_path.ends_with(".png")
                    || lower_path.ends_with(".jpg")
                    || lower_path.ends_with(".jpeg")
                    || lower_path.ends_with(".webp")
                    || lower_path.ends_with(".html")
                    || lower_path.ends_with(".htm");
                let move_target = if is_visual {
                    Some("drawing_corner".to_owned())
                } else if self
                    .store
                    .project_has_physical_whiteboard(&project.id)
                    .await
                    .unwrap_or(false)
                {
                    Some("whiteboard".to_owned())
                } else {
                    None
                };
                if let Some(target) = move_target {
                    let _ = self.events_tx.send(DaemonEvent::SeatMoveRequested {
                        daemon_epoch: self.store.daemon_epoch(),
                        seat_id: seat.seat_id.clone(),
                        target,
                    });
                }
                let activity_summary = if update_artifact_id.is_some() {
                    "Whiteboard artifact updated"
                } else if art.pinned {
                    "Whiteboard artifact pinned"
                } else {
                    "Whiteboard artifact saved"
                };
                record_and_broadcast_activity(
                    &self.store,
                    &self.events_tx,
                    ActivityKind::WhiteboardUpdated,
                    Some(&project.id),
                    Some(&seat.seat_id),
                    activity_summary,
                    None,
                )
                .await;
                let artifact_link = format!(
                    "![{}](acr://artifact/{})",
                    escape_markdown_link_label(&art.title),
                    art.artifact_id
                );
                let mut payload = serde_json::to_value(art)?;
                if let Value::Object(ref mut map) = payload {
                    map.insert("artifactLink".to_string(), Value::String(artifact_link));
                }
                Ok(McpToolOutcome::ok(payload))
            }
            _ => Ok(McpToolOutcome::denied("unknown_tool", "call_tools_list")),
        }
    }
}
