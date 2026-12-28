use super::*;

impl WorldToolHandler {
    pub(super) async fn handle_board(
        &self,
        tool_name: &str,
        args: &Map<String, Value>,
        seat: SeatInstance,
        project: acr_core::domain::ProjectPod,
        principal: Principal,
    ) -> CoreResult<McpToolOutcome> {
        match tool_name {
            "board_read" | "board_list_tasks" | "board_post" | "board_create_task"
            | "board_claim_task" | "board_update_task" => {
                let is_write = !matches!(tool_name, "board_read" | "board_list_tasks");
                if is_write {
                    // Collaboration Mode enforcement (§3.2, P1-8):
                    if project.collaboration_mode == CollaborationMode::NativeTeam {
                        return Ok(McpToolOutcome::denied(
                            "native_team_mode_board_writes_disabled",
                            "the board is read-only in Native Team mode; use world_message_agent to tell other agents",
                        ));
                    }
                    if project.collaboration_mode == CollaborationMode::HybridIsolated
                        && seat.seat_role != SeatRole::Lead
                    {
                        return Ok(McpToolOutcome::denied(
                            "hybrid_isolated_lead_only",
                            "only a lead can write to the board in Hybrid Isolated mode; use world_message_agent instead",
                        ));
                    }
                }

                // Physical whiteboard is optional: walk to it only if placed in this pod.
                if self
                    .store
                    .project_has_physical_whiteboard(&project.id)
                    .await?
                {
                    let _ = self.events_tx.send(DaemonEvent::SeatMoveRequested {
                        daemon_epoch: self.store.daemon_epoch(),
                        seat_id: seat.seat_id.clone(),
                        target: "whiteboard".to_owned(),
                    });
                }

                match tool_name {
                    "board_read" => {
                        let cursor = args.get("cursor").and_then(json_integral_i64);
                        let limit = args
                            .get("limit")
                            .and_then(json_integral_i64)
                            .unwrap_or(30)
                            .clamp(1, 50) as u32;
                        let page = self
                            .store
                            .read_guild_board_deltas(&project.id, &seat.seat_id, cursor, limit)
                            .await?;
                        self.notify_inbox();
                        Ok(McpToolOutcome::ok(serde_json::to_value(page)?))
                    }
                    "board_list_tasks" => {
                        let status_filter = match args.get("status").and_then(Value::as_str) {
                            None => None,
                            Some("todo") => Some(WhiteboardTaskStatus::Todo),
                            Some("in_progress") => Some(WhiteboardTaskStatus::InProgress),
                            Some("review") => Some(WhiteboardTaskStatus::Review),
                            Some("blocked") => Some(WhiteboardTaskStatus::Blocked),
                            Some("done") => Some(WhiteboardTaskStatus::Done),
                            Some("archived") => Some(WhiteboardTaskStatus::Archived),
                            Some(_) => {
                                return Ok(McpToolOutcome::denied(
                                    "invalid_arguments",
                                    "status must be todo, in_progress, review, blocked, done, or archived",
                                ));
                            }
                        };
                        let include_archived = args
                            .get("include_archived")
                            .and_then(Value::as_bool)
                            .unwrap_or(false)
                            || status_filter == Some(WhiteboardTaskStatus::Archived);
                        let seat_names: HashMap<String, String> = self
                            .store
                            .list_seats()
                            .await?
                            .into_iter()
                            .filter(|s| s.project_id == project.id)
                            .map(|s| (s.seat_id, s.display_name))
                            .collect();
                        let filtered_tasks: Vec<acr_core::whiteboard::WhiteboardTask> = self
                            .store
                            .list_whiteboard_tasks(&project.id)
                            .await?
                            .into_iter()
                            .filter(|t| {
                                if let Some(want) = status_filter {
                                    t.status == want
                                } else {
                                    include_archived || t.status != WhiteboardTaskStatus::Archived
                                }
                            })
                            .collect();
                        let own_task_versions: Vec<(acr_core::ids::TaskId, i64)> = filtered_tasks
                            .iter()
                            .filter(|t| {
                                t.claimed_by_seat_id.as_deref() == Some(seat.seat_id.as_str())
                            })
                            .map(|t| (t.task_id.clone(), t.version))
                            .collect();
                        let marked_ok = match self
                            .store
                            .mark_whiteboard_tasks_seen_by_assignee(
                                &project.id,
                                &seat.seat_id,
                                &own_task_versions,
                            )
                            .await
                        {
                            Ok(marked_seen) => {
                                if marked_seen > 0 {
                                    let _ = self.events_tx.send(DaemonEvent::WhiteboardUpdated {
                                        project_id: project.id.clone(),
                                    });
                                }
                                true
                            }
                            Err(err) => {
                                tracing::warn!(
                                    project_id = %project.id,
                                    seat_id = %seat.seat_id,
                                    error = %err,
                                    "failed marking whiteboard tasks seen by assignee during board_list_tasks"
                                );
                                false
                            }
                        };
                        let tasks: Vec<Value> = filtered_tasks
                            .into_iter()
                            .map(|mut t| {
                                if marked_ok
                                    && t.claimed_by_seat_id.as_deref()
                                        == Some(seat.seat_id.as_str())
                                {
                                    t.assignee_seen_version = t.version;
                                }
                                let claimed_name = t
                                    .claimed_by_seat_id
                                    .as_deref()
                                    .and_then(|id| seat_names.get(id))
                                    .cloned();
                                let mut v = serde_json::to_value(&t).unwrap_or(Value::Null);
                                if let Value::Object(map) = &mut v {
                                    map.insert(
                                        "claimedByDisplayName".into(),
                                        claimed_name.map(Value::String).unwrap_or(Value::Null),
                                    );
                                }
                                v
                            })
                            .collect();
                        Ok(McpToolOutcome::ok(json!({
                            "projectId": project.id,
                            "count": tasks.len(),
                            "tasks": tasks,
                        })))
                    }
                    "board_post" => {
                        let msg = args
                            .get("message")
                            .and_then(Value::as_str)
                            .map(strip_bidi_overrides)
                            .unwrap_or_default();
                        let mentions: Vec<String> = args
                            .get("mention_seat_ids")
                            .and_then(Value::as_array)
                            .map(|arr| {
                                arr.iter()
                                    .filter_map(Value::as_str)
                                    .map(ToString::to_string)
                                    .collect()
                            })
                            .unwrap_or_default();
                        let Some((post, _items)) = self
                            .store
                            .post_inbox_board_message(
                                &principal,
                                &project.id,
                                &seat.display_name,
                                &msg,
                                &mentions,
                                InboxKind::Mention,
                            )
                            .await?
                        else {
                            return Ok(McpToolOutcome::denied("inbox_full", "try_again_later"));
                        };
                        self.notify_inbox();
                        let _ = self.events_tx.send(DaemonEvent::WhiteboardUpdated {
                            project_id: project.id.clone(),
                        });
                        record_and_broadcast_activity(
                            &self.store,
                            &self.events_tx,
                            ActivityKind::WhiteboardUpdated,
                            Some(&project.id),
                            Some(&seat.seat_id),
                            "Whiteboard message posted",
                            None,
                        )
                        .await;
                        Ok(McpToolOutcome::ok(serde_json::to_value(post)?))
                    }
                    "board_create_task" => {
                        let title = args
                            .get("title")
                            .and_then(Value::as_str)
                            .unwrap_or_default();
                        let description_md = args
                            .get("description_md")
                            .and_then(Value::as_str)
                            .unwrap_or_default();
                        let assigned_seat_id = args
                            .get("assigned_seat_id")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(SeatId::from);
                        match self
                            .store
                            .create_whiteboard_task_with_assignee_authorized(
                                &principal,
                                &project.id,
                                title,
                                description_md,
                                assigned_seat_id.as_ref(),
                            )
                            .await
                        {
                            Ok(task) => {
                                let _ = self.events_tx.send(DaemonEvent::WhiteboardUpdated {
                                    project_id: project.id.clone(),
                                });
                                record_and_broadcast_activity(
                                    &self.store,
                                    &self.events_tx,
                                    ActivityKind::WhiteboardUpdated,
                                    Some(&project.id),
                                    Some(&seat.seat_id),
                                    "Whiteboard task created",
                                    None,
                                )
                                .await;
                                Ok(McpToolOutcome::ok(serde_json::to_value(task)?))
                            }
                            Err(acr_core::error::CoreError::NotFound(_)) => {
                                Ok(McpToolOutcome::denied(
                                    "assignee_not_found",
                                    "call_world_list_agents_for_valid_seat_id",
                                ))
                            }
                            Err(acr_core::error::CoreError::Rejected { code, message })
                                if code == acr_core::error::RejectionCode::CrossProjectDenied =>
                            {
                                Ok(McpToolOutcome::denied("cross_project_denied", &message))
                            }
                            Err(acr_core::error::CoreError::Rejected { message, .. }) => {
                                Ok(McpToolOutcome::denied("invalid_arguments", &message))
                            }
                            Err(error) => Err(error),
                        }
                    }
                    "board_claim_task" => {
                        let task_id = args
                            .get("task_id")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_string();
                        let expected_version = args
                            .get("expected_version")
                            .and_then(json_integral_i64)
                            .unwrap_or(0);
                        match self
                            .store
                            .transition_whiteboard_task(
                                &principal,
                                Some(&project.id),
                                &task_id,
                                expected_version,
                                WhiteboardTaskStatus::InProgress,
                                Some(&seat.seat_id),
                            )
                            .await
                        {
                            Ok(task) => {
                                let _ = self.events_tx.send(DaemonEvent::WhiteboardUpdated {
                                    project_id: project.id.clone(),
                                });
                                record_and_broadcast_activity(
                                    &self.store,
                                    &self.events_tx,
                                    ActivityKind::WhiteboardUpdated,
                                    Some(&project.id),
                                    Some(&seat.seat_id),
                                    "Whiteboard task updated",
                                    None,
                                )
                                .await;
                                Ok(McpToolOutcome::ok(serde_json::to_value(task)?))
                            }
                            Err(acr_core::error::CoreError::Rejected { code, .. })
                                if code == acr_core::error::RejectionCode::CrossProjectDenied =>
                            {
                                Ok(McpToolOutcome::denied(
                                    "cross_project_denied",
                                    "task_belongs_to_another_project",
                                ))
                            }
                            Err(acr_core::error::CoreError::Rejected { code, message })
                                if code == acr_core::error::RejectionCode::Forbidden =>
                            {
                                Ok(McpToolOutcome::denied(
                                    "task_claimed_by_another_seat",
                                    &message,
                                ))
                            }
                            Err(acr_core::error::CoreError::NotFound(msg))
                                if msg.starts_with("seat ") =>
                            {
                                Ok(McpToolOutcome::denied(
                                    "assignee_not_found",
                                    "call_world_list_agents_for_valid_seat_id",
                                ))
                            }
                            Err(acr_core::error::CoreError::NotFound(_)) => {
                                Ok(McpToolOutcome::denied(
                                    "task_not_found",
                                    "call_board_list_tasks_for_valid_task_id",
                                ))
                            }
                            Err(acr_core::error::CoreError::Rejected { code, .. })
                                if matches!(
                                    code,
                                    acr_core::error::RejectionCode::Conflict
                                        | acr_core::error::RejectionCode::RevisionConflict
                                ) =>
                            {
                                Ok(McpToolOutcome::denied(
                                    "version_conflict",
                                    "re_read_board_tasks_and_retry",
                                ))
                            }
                            Err(_) => Ok(McpToolOutcome::denied("storage_error", "retry_later")),
                        }
                    }
                    "board_update_task" => {
                        let task_id = args
                            .get("task_id")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_string();
                        let expected_version = args
                            .get("expected_version")
                            .and_then(json_integral_i64)
                            .unwrap_or(0);
                        let status = match args.get("status") {
                            None => None,
                            Some(Value::String(raw)) => match raw.as_str() {
                                "todo" => Some(WhiteboardTaskStatus::Todo),
                                "in_progress" => Some(WhiteboardTaskStatus::InProgress),
                                "review" => Some(WhiteboardTaskStatus::Review),
                                "blocked" => Some(WhiteboardTaskStatus::Blocked),
                                "done" => Some(WhiteboardTaskStatus::Done),
                                _ => {
                                    return Ok(McpToolOutcome::denied(
                                        "invalid_arguments",
                                        "status must be todo, in_progress, review, blocked, or done",
                                    ));
                                }
                            },
                            Some(_) => {
                                return Ok(McpToolOutcome::denied(
                                    "invalid_arguments",
                                    "status must be a string",
                                ));
                            }
                        };
                        let title = match args.get("title") {
                            None => None,
                            Some(Value::String(raw)) => Some(raw.clone()),
                            Some(_) => {
                                return Ok(McpToolOutcome::denied(
                                    "invalid_arguments",
                                    "title must be a string",
                                ));
                            }
                        };
                        let description_md = match args.get("description_md") {
                            None => None,
                            Some(Value::String(raw)) => Some(raw.clone()),
                            Some(_) => {
                                return Ok(McpToolOutcome::denied(
                                    "invalid_arguments",
                                    "description_md must be a string",
                                ));
                            }
                        };
                        let claimed_by_seat_id = match args.get("assigned_seat_id") {
                            None => None,
                            Some(Value::String(raw)) => {
                                let trimmed = raw.trim();
                                if trimmed.is_empty() {
                                    Some(None)
                                } else {
                                    Some(Some(SeatId::from(trimmed)))
                                }
                            }
                            Some(_) => {
                                return Ok(McpToolOutcome::denied(
                                    "invalid_arguments",
                                    "assigned_seat_id must be a seat id string (or empty string \"\" to unassign)",
                                ));
                            }
                        };
                        if status.is_none()
                            && title.is_none()
                            && description_md.is_none()
                            && claimed_by_seat_id.is_none()
                        {
                            return Ok(McpToolOutcome::denied(
                                "invalid_arguments",
                                "provide at least one of status, title, description_md, or assigned_seat_id",
                            ));
                        }
                        let req = acr_core::whiteboard::UpdateWhiteboardTaskRequest {
                            task_id,
                            expected_version,
                            title,
                            description_md,
                            status,
                            claimed_by_seat_id,
                        };
                        match self
                            .store
                            .update_whiteboard_task_for_seat_mcp(&project.id, &seat.seat_id, &req)
                            .await
                        {
                            Ok(task) => {
                                let _ = self.events_tx.send(DaemonEvent::WhiteboardUpdated {
                                    project_id: project.id.clone(),
                                });
                                record_and_broadcast_activity(
                                    &self.store,
                                    &self.events_tx,
                                    ActivityKind::WhiteboardUpdated,
                                    Some(&project.id),
                                    Some(&seat.seat_id),
                                    "Whiteboard task updated",
                                    None,
                                )
                                .await;
                                Ok(McpToolOutcome::ok(serde_json::to_value(task)?))
                            }
                            Err(acr_core::error::CoreError::NotFound(msg))
                                if msg.starts_with("seat ") =>
                            {
                                Ok(McpToolOutcome::denied(
                                    "assignee_not_found",
                                    "call_world_list_agents_for_valid_seat_id",
                                ))
                            }
                            Err(acr_core::error::CoreError::NotFound(_)) => {
                                Ok(McpToolOutcome::denied(
                                    "task_not_found",
                                    "call_board_list_tasks_for_valid_task_id",
                                ))
                            }
                            Err(acr_core::error::CoreError::Rejected { code, .. })
                                if code == acr_core::error::RejectionCode::CrossProjectDenied =>
                            {
                                Ok(McpToolOutcome::denied(
                                    "cross_project_denied",
                                    "task_belongs_to_another_project",
                                ))
                            }
                            Err(acr_core::error::CoreError::Rejected { code, message })
                                if code == acr_core::error::RejectionCode::Forbidden =>
                            {
                                Ok(McpToolOutcome::denied(
                                    "task_claimed_by_another_seat",
                                    &message,
                                ))
                            }
                            Err(acr_core::error::CoreError::Rejected { code, message })
                                if code == acr_core::error::RejectionCode::InvalidInput =>
                            {
                                Ok(McpToolOutcome::denied("invalid_arguments", &message))
                            }
                            Err(acr_core::error::CoreError::Rejected { code, .. })
                                if matches!(
                                    code,
                                    acr_core::error::RejectionCode::Conflict
                                        | acr_core::error::RejectionCode::RevisionConflict
                                ) =>
                            {
                                Ok(McpToolOutcome::denied(
                                    "version_conflict",
                                    "re_read_board_tasks_and_retry",
                                ))
                            }
                            Err(_) => Ok(McpToolOutcome::denied("storage_error", "retry_later")),
                        }
                    }
                    _ => Ok(McpToolOutcome::denied("unknown_tool", "call_tools_list")),
                }
            }
            _ => Ok(McpToolOutcome::denied("unknown_tool", "call_tools_list")),
        }
    }
}
