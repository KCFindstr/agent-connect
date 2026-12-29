use super::*;

impl WorldToolHandler {
    pub(super) async fn handle_messaging(
        &self,
        seat_id: &SeatId,
        connection_id: &str,
        tool_name: &str,
        args: &Map<String, Value>,
        seat: SeatInstance,
        project: acr_core::domain::ProjectPod,
        principal: Principal,
    ) -> CoreResult<McpToolOutcome> {
        match tool_name {
            "world_ask_user" => {
                if seat.harness.asks_questions() == acr_core::domain::AsksQuestions::Native {
                    return Ok(McpToolOutcome::denied(
                        "native_questions_available",
                        "use the native question tool",
                    ));
                }
                let Some(question) = parse_world_question(args) else {
                    return Ok(McpToolOutcome::denied(
                        "invalid_arguments",
                        "use short text and options without secrets",
                    ));
                };
                if let Some(denied) = self.over_room_limit(seat_id, RoomAction::AskUser) {
                    return Ok(denied);
                }
                let approval_id = self
                    .store
                    .record_world_question(seat_id, connection_id, vec![question])
                    .await?;
                let _ = self.events_tx.send(DaemonEvent::ApprovalRequested {
                    approval_id,
                    seat_id: seat_id.clone(),
                    title: "Agent asks a question".into(),
                });
                Ok(McpToolOutcome::plain(
                    "Asked. The answer arrives as a message.",
                ))
            }
            "world_message_agent" => {
                let target_id = args
                    .get("to_seat_id")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let text = args
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let msg_limit = self
                    .store
                    .load_guild_settings()
                    .await
                    .ok()
                    .map(|s| s.effective_u32("collab.messageMaxChars", None) as usize)
                    .unwrap_or(acr_core::sqlite::inbox::PEER_MESSAGE_LIMIT)
                    .clamp(4_000, 128_000);
                let (preview, truncated) =
                    acr_core::sqlite::inbox::prepare_peer_message_with_limit(text, msg_limit);
                if preview.is_empty() || target_id == seat.seat_id {
                    return Ok(McpToolOutcome::denied(
                        "invalid_arguments",
                        "send a message to another seat",
                    ));
                }
                let mode = match args.get("mode").and_then(Value::as_str) {
                    Some("ask") => InboxKind::Ask,
                    Some("handoff") => InboxKind::Handoff,
                    Some("answer") => InboxKind::Answer,
                    Some("notify") | None => InboxKind::Notify,
                    _ => {
                        return Ok(McpToolOutcome::denied(
                            "invalid_arguments",
                            "use notify, ask, handoff or answer",
                        ))
                    }
                };
                let target = match self.store.get_seat(target_id).await {
                    Ok(target) => target,
                    Err(_) => {
                        return Ok(McpToolOutcome::denied(
                            "target_not_found",
                            "check_world_list_agents",
                        ))
                    }
                };
                let cross_project = target.project_id != seat.project_id;
                if cross_project
                    && self
                        .store
                        .load_guild_settings()
                        .await?
                        .scope_agents_to_projects
                {
                    return Ok(McpToolOutcome::denied(
                        "cross_project_denied",
                        "messages_can_only_be_sent_within_same_project",
                    ));
                }
                let written = if cross_project {
                    // The Guild lets agents reach other projects: the message lands on the target
                    // project's Whiteboard and wakes the target under that project's own gates.
                    self.store
                        .post_cross_project_message(
                            &seat.seat_id,
                            connection_id,
                            &project.id,
                            &seat.display_name,
                            text,
                            &target.seat_id,
                            mode,
                        )
                        .await
                } else {
                    self.store
                        .post_inbox_board_message(
                            &principal,
                            &project.id,
                            &seat.display_name,
                            text,
                            std::slice::from_ref(&target.seat_id),
                            mode,
                        )
                        .await
                };
                let (post, items) = match written {
                    Ok(Some((post, items))) => (post, items),
                    Ok(None) => {
                        return Ok(McpToolOutcome::denied("inbox_full", "try_again_later"));
                    }
                    Err(acr_core::error::CoreError::Rejected {
                        code: acr_core::error::RejectionCode::Forbidden,
                        ..
                    }) => {
                        return Ok(McpToolOutcome::denied(
                            "active_turn_required",
                            "send the peer message during a turn",
                        ));
                    }
                    Err(acr_core::error::CoreError::Rejected {
                        code: acr_core::error::RejectionCode::CrossProjectDenied,
                        ..
                    }) => {
                        return Ok(McpToolOutcome::denied(
                            "cross_project_denied",
                            "messages_can_only_be_sent_within_same_project",
                        ));
                    }
                    Err(acr_core::error::CoreError::NotFound(_)) if cross_project => {
                        return Ok(McpToolOutcome::denied(
                            "target_not_found",
                            "check_world_list_agents",
                        ))
                    }
                    Err(error) => return Err(error),
                };
                let item = items.first();
                // Read before the dispatch loop runs: a wake for this message makes the seat busy.
                let wait = match item {
                    Some(item) => self.message_wait_fields(&target, item).await,
                    None => Map::new(),
                };
                self.notify_inbox();
                let _ = self.events_tx.send(DaemonEvent::WhiteboardUpdated {
                    project_id: post.project_id.clone(),
                });
                if !cross_project {
                    let _ = self.events_tx.send(DaemonEvent::SeatMoveRequested {
                        daemon_epoch: self.store.daemon_epoch(),
                        seat_id: seat.seat_id.clone(),
                        target: format!("seat:{}", target.seat_id),
                    });
                }
                let mut receipt = json!({
                    "queued": true,
                    "next": "The agent gets it automatically. A reply arrives as a new message to you: do not wait, poll or resend.",
                    "deliveryPostId": post.post_id,
                    "inboxId": item.map(|item| item.id.as_str()),
                    "toSeatId": target.seat_id,
                    "crossProject": cross_project,
                    "mode": mode,
                    "truncated": truncated,
                    "limit": msg_limit
                });
                for (key, value) in wait {
                    receipt[key] = value;
                }
                Ok(McpToolOutcome::ok(receipt))
            }
            _ => Ok(McpToolOutcome::denied("unknown_tool", "call_tools_list")),
        }
    }
}
