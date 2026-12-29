use super::*;

pub(super) fn normalize(
    fence: &SessionFence,
    state: &mut ClaudeNormalizerState,
    request_id: String,
    request: ClaudeInboundControlBody,
    now: DateTime<Utc>,
) -> DriverResult<Vec<(bool, FencedDriverEvent)>> {
    let mut out = Vec::new();
    let native_id = NativeRequestId::Str {
        value: request_id.clone(),
    };
    // Reject duplicate active control request IDs (`P0.4`).
    if state.pending_control_requests.contains_key(&native_id) {
        return Ok(out);
    }
    let origin = state.current_origin();
    match request {
        ClaudeInboundControlBody::CanUseTool {
            tool_name, input, ..
        } if state.world_server_verified
            && input.is_object()
            && preapproved_world_tool(&tool_name).is_some() =>
        {
            if !state.record_seen_control_request(native_id) {
                return Ok(out);
            }
            state.automatic_replies.push(ClaudeControlResponseOut {
                kind: "control_response",
                response: ClaudeControlResponseInnerOut::Success {
                    request_id,
                    response: json!({ "behavior": "allow", "updatedInput": input }),
                },
            });
        }
        ClaudeInboundControlBody::CanUseTool {
            tool_name, input, ..
        } if claude_can_use_tool_attachment_read_allowed(
            state,
            &fence.seat_id,
            &tool_name,
            &input,
        ) => {
            if !state.record_seen_control_request(native_id) {
                return Ok(out);
            }
            state.automatic_replies.push(ClaudeControlResponseOut {
                kind: "control_response",
                response: ClaudeControlResponseInnerOut::Success {
                    request_id,
                    response: json!({ "behavior": "allow", "updatedInput": input }),
                },
            });
        }
        ClaudeInboundControlBody::CanUseTool {
            tool_name, input, ..
        } if claude_can_use_tool_peer_read_allowed(state, &fence.seat_id, &tool_name, &input) => {
            if !state.record_seen_control_request(native_id) {
                return Ok(out);
            }
            state.automatic_replies.push(ClaudeControlResponseOut {
                kind: "control_response",
                response: ClaudeControlResponseInnerOut::Success {
                    request_id,
                    response: json!({ "behavior": "allow", "updatedInput": input }),
                },
            });
        }
        ClaudeInboundControlBody::CanUseTool {
            tool_name,
            input,
            permission_suggestions,
            blocked_path,
            tool_use_id,
            agent_id,
        } => {
            let agent_id = agent_id.filter(|id| !id.is_empty() && id.len() <= 256);
            let child_id = state.known_child_id(agent_id.as_deref());
            if let Some(id) = tool_use_id.as_ref().filter(|id| id.len() <= 256) {
                state.host_permission_tool_ids.insert(id.clone());
            }
            let is_ask = tool_name == "AskUserQuestion";
            if is_ask {
                let questions = parse_ask_user_questions(&input);
                let q_multi: BTreeMap<String, bool> = questions
                    .iter()
                    .map(|q| (q.question_id.clone(), q.multi_select))
                    .collect();
                let q_opts: BTreeMap<String, (Vec<String>, bool)> = questions
                    .iter()
                    .map(|q| {
                        (
                            q.question_id.clone(),
                            (
                                q.options.iter().map(|o| o.id.clone()).collect(),
                                q.allow_freeform,
                            ),
                        )
                    })
                    .collect();
                if !state.try_register_control_request(
                    native_id.clone(),
                    PendingClaudeControlRequest {
                        tool_name,
                        original_input: input,
                        is_ask_user_question: true,
                        is_mcp_elicitation: false,
                        elicitation_fields: Vec::new(),
                        offered_choices: Vec::new(),
                        session_permissions: Vec::new(),
                        question_multi_select: q_multi,
                        question_options: q_opts,
                        revoked: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
                        claimed: false,
                        agent_id,
                    },
                ) {
                    return Ok(out);
                }
                out.push((
                    true,
                    FencedDriverEvent {
                        fence: fence.clone(),
                        thread_scope: ThreadScope::Lead,
                        origin,
                        emitted_at: now,
                        event: DriverEvent::UserInputRequested {
                            payload: UserInputRequestPayload {
                                native_request_id: native_id,
                                child_id,
                                thread_id: fence.harness_session_id.clone(),
                                turn_id: Some(state.current_turn_id()),
                                title: "Claude asks a question".to_string(),
                                questions,
                                deadline_at: None,
                            },
                        },
                    },
                ));
            } else {
                let plan = (tool_name == "ExitPlanMode"
                    && agent_id.is_none()
                    && state.plan_turn_id.is_some()
                    && state.plan_turn_id == state.active_human_turn_uuid)
                    .then(|| input["plan"].as_str().unwrap_or_default())
                    .map(|text| {
                        crate::edit_report::bounded(
                            &acr_core::redaction::redact_sensitive_text(text),
                            64 * 1024,
                        )
                    });
                let mut choices = standard_claude_choices();
                let session_permissions = if plan.is_some() {
                    choices.retain(|choice| {
                        matches!(
                            choice.normalized_choice,
                            ApprovalChoice::AllowOnce | ApprovalChoice::RejectOnce
                        )
                    });
                    Vec::new()
                } else {
                    claude_session_permissions(&tool_name, &permission_suggestions)
                };
                if !session_permissions.is_empty() {
                    choices.insert(1, claude_allow_for_session_choice());
                }
                let redacted_input = redact_claude_value(&input);
                let mut canonical_payload = serde_json::to_string_pretty(&redacted_input)
                    .unwrap_or_else(|_| redacted_input.to_string());
                let session_grant_rules = redacted_claude_session_grant_rules(&session_permissions);
                if !session_grant_rules.is_empty() {
                    let serialized = serde_json::to_string(&session_grant_rules)
                        .unwrap_or_else(|_| Value::Array(session_grant_rules).to_string());
                    canonical_payload.push_str("\n\nSession grant (if allowed for session): ");
                    canonical_payload.push_str(&serialized);
                }
                let risk_class = classify_claude_tool_risk(&tool_name, &canonical_payload);
                if !state.try_register_control_request(
                    native_id.clone(),
                    PendingClaudeControlRequest {
                        tool_name: tool_name.clone(),
                        original_input: input,
                        is_ask_user_question: false,
                        is_mcp_elicitation: false,
                        elicitation_fields: Vec::new(),
                        offered_choices: choices.clone(),
                        session_permissions,
                        question_multi_select: BTreeMap::new(),
                        question_options: BTreeMap::new(),
                        revoked: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
                        claimed: false,
                        agent_id,
                    },
                ) {
                    return Ok(out);
                }
                out.push((
                    true,
                    FencedDriverEvent {
                        fence: fence.clone(),
                        thread_scope: ThreadScope::Lead,
                        origin,
                        emitted_at: now,
                        event: DriverEvent::ApprovalRequested {
                            payload: ApprovalRequestPayload {
                                plan,
                                native_request_id: native_id,
                                child_id,
                                thread_id: fence.harness_session_id.clone(),
                                turn_id: Some(state.current_turn_id()),
                                item_id: tool_use_id,
                                title: claude_tool_approval_title(&tool_name),
                                canonical_payload,
                                cwd: blocked_path,
                                risk_class,
                                offered_choices: choices,
                                expires_at: None,
                            },
                        },
                    },
                ));
            }
        }
        ClaudeInboundControlBody::Elicitation {
            mcp_server_name,
            message,
            mode,
            url,
            requested_schema,
            property_order,
        } => {
            let server = mcp_server_name.unwrap_or_else(|| "mcp".to_string());
            let message =
                redact_sensitive_text(message.as_deref().unwrap_or("MCP elicitation prompt"));
            let is_url = mode.as_deref() == Some("url");
            let (questions, fields) = match (&requested_schema, is_url) {
                (Some(schema), false) => elicitation_form(schema, &property_order),
                _ => (Vec::new(), Vec::new()),
            };
            if !fields.is_empty() {
                // A form: the user answers its fields, and the reply carries them.
                if !state.try_register_control_request(
                    native_id.clone(),
                    PendingClaudeControlRequest {
                        tool_name: server.clone(),
                        original_input: Value::Null,
                        is_ask_user_question: false,
                        is_mcp_elicitation: true,
                        elicitation_fields: fields,
                        offered_choices: Vec::new(),
                        session_permissions: Vec::new(),
                        question_multi_select: BTreeMap::new(),
                        question_options: BTreeMap::new(),
                        revoked: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
                        claimed: false,
                        agent_id: None,
                    },
                ) {
                    return Ok(out);
                }
                out.push((
                    true,
                    FencedDriverEvent {
                        fence: fence.clone(),
                        thread_scope: ThreadScope::Lead,
                        origin,
                        emitted_at: now,
                        event: DriverEvent::UserInputRequested {
                            payload: UserInputRequestPayload {
                                native_request_id: native_id,
                                child_id: None,
                                thread_id: fence.harness_session_id.clone(),
                                turn_id: Some(state.current_turn_id()),
                                title: crate::edit_report::bounded(
                                    &format!("{server}: {message}"),
                                    512,
                                ),
                                questions,
                                deadline_at: None,
                            },
                        },
                    },
                ));
                return Ok(out);
            }
            let choices = standard_claude_choices();
            if !state.try_register_control_request(
                native_id.clone(),
                PendingClaudeControlRequest {
                    tool_name: server.clone(),
                    original_input: Value::Null,
                    is_ask_user_question: false,
                    is_mcp_elicitation: true,
                    elicitation_fields: Vec::new(),
                    offered_choices: choices.clone(),
                    session_permissions: Vec::new(),
                    question_multi_select: BTreeMap::new(),
                    question_options: BTreeMap::new(),
                    revoked: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
                    claimed: false,
                    agent_id: None,
                },
            ) {
                return Ok(out);
            }
            let canonical_payload = match url.filter(|_| is_url) {
                Some(url) => format!("{message}\n\n{}", redact_sensitive_text(&url)),
                None => message,
            };
            out.push((
                true,
                FencedDriverEvent {
                    fence: fence.clone(),
                    thread_scope: ThreadScope::Lead,
                    origin,
                    emitted_at: now,
                    event: DriverEvent::ApprovalRequested {
                        payload: ApprovalRequestPayload {
                            plan: None,
                            native_request_id: native_id,
                            child_id: None,
                            thread_id: fence.harness_session_id.clone(),
                            turn_id: Some(state.current_turn_id()),
                            item_id: None,
                            title: format!("MCP Elicitation ({server})"),
                            canonical_payload,
                            cwd: None,
                            risk_class: ApprovalRiskClass::Medium,
                            offered_choices: choices,
                            expires_at: None,
                        },
                    },
                },
            ));
        }
        ClaudeInboundControlBody::Other => {
            // Claude waits for an answer to every control request it sends. Refuse
            // the kinds this driver doesn't handle, so the CLI doesn't hang on them.
            if state.record_seen_control_request(native_id) {
                state.automatic_replies.push(ClaudeControlResponseOut {
                    kind: "control_response",
                    response: ClaudeControlResponseInnerOut::Error {
                        request_id,
                        error: "unsupported control request".into(),
                    },
                });
            }
        }
    }
    Ok(out)
}
