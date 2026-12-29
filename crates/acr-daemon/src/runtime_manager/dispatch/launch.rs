//! Take over a compatible session or cold-start its replacement.
use super::*;

impl RuntimeManager {
    pub(super) async fn native_suggestions(
        &self,
        harness: HarnessKind,
        settings: &acr_core::settings::GuildSettings,
    ) -> bool {
        self.drivers
            .read()
            .await
            .get(harness)
            .and_then(|driver| driver.manifest().prediction)
            .is_some_and(|mode| {
                mode == acr_drivers::prediction::PredictionMode::NativePush
                    && prediction::enabled(settings, harness, mode)
            })
    }

    pub(crate) async fn cli_restart_pending(&self, seat_id: &str) -> bool {
        if !self.pinned_sessions.lock().await.contains_key(seat_id) {
            return false;
        }
        let Ok(seat) = self.store.get_seat(seat_id).await else {
            return false;
        };
        let Ok((_, revision)) = self.store.project_with_cli_policy(&seat.project_id).await else {
            return false;
        };
        self.needs_cli_release(&seat, revision).await
    }

    // Check before taking over: a takeover can itself interrupt a running wake.
    // Process defaults (locale, environment, suggestions and CLI flags) apply
    // at the next cold launch. A changed project policy requires a fresh MCP fence.
    pub(crate) async fn needs_cli_release(
        &self,
        seat: &SeatInstance,
        revision: acr_core::ids::PolicyRevision,
    ) -> bool {
        let sessions = self.live_sessions.read().await;
        let parked = self.pinned_sessions.lock().await;
        let Some(handle) = parked.get(&seat.seat_id) else {
            return false;
        };
        let Some(live) = sessions
            .get(&seat.seat_id)
            .filter(|live| live.fence.connection_id == handle.connection_id)
        else {
            return false;
        };
        let current = live.briefing.approval_mode;
        // A policy tightening must invalidate an incompatible connection immediately.
        current.rank() <= seat.approval_mode.rank()
            && (handle.policy_revision != revision
                || handle.model_unconfirmed
                || current != seat.approval_mode
                || handle.effort != seat.effort
                || handle.autonomy != seat.autonomy_mode
                || (handle.model != seat.model_slug
                    && (handle.rejected_model.as_ref() == Some(&seat.model_slug)
                        || !live.session.can_switch_model(&seat.model_slug))))
    }

    async fn defer_for_cli_release(&self, op: &OperationRecord) {
        if !matches!(self.store.defer_for_cli_release(&op.op_id).await, Ok(true)) {
            self.settle_pre_send_rejection(
                &op.op_id,
                "Close the CLI to apply the new launch settings",
                RejectionCode::Conflict,
            )
            .await;
        } else if let Ok(Some(entry)) = self.store.chat_user_entry(&op.op_id).await {
            broadcast_entry(&self.events_tx, self.store.daemon_epoch(), entry);
        }
    }

    pub(super) async fn open_dispatch_session(
        self: &Arc<Self>,
        ctx: &Dispatch,
        shutdown_rx: &broadcast::Receiver<()>,
    ) -> Option<SessionResources> {
        let Dispatch { op, seat, .. } = ctx;
        let trust_profile = ctx.trust_profile;
        if self.needs_cli_release(seat, ctx.cli_policy_revision).await {
            self.defer_for_cli_release(op).await;
            return None;
        }
        // If this seat already has a live pinned session (holding timers/schedules/background
        // tasks), reuse it when config and project policy_revision still match so running
        // background jobs stay alive without carrying a stale SeatMcp fence.
        let reused_pinned = if let Some(pinned) = self.take_pinned_session(&seat.seat_id).await {
            let same_workspace = self
                .resolve_side_workspace_cwd(seat, &ctx.project)
                .await
                .is_ok_and(|cwd| cwd == pinned.cwd);
            if same_workspace
                && is_pinned_session_compatible(
                    &pinned,
                    seat,
                    trust_profile,
                    ctx.cli_policy_revision,
                )
            {
                Some(pinned)
            } else {
                self.teardown_pinned_resources(pinned).await;
                None
            }
        } else {
            None
        };

        if let Some(mut pinned) = reused_pinned {
            if op.kind == OperationKind::QuotaResume
                && (op.harness_session_id.is_none()
                    || op.harness_session_id.as_ref()
                        != pinned
                            .conversation
                            .as_ref()
                            .or(pinned.fence.harness_session_id.as_ref()))
            {
                self.park_pinned_session(pinned, shutdown_rx.resubscribe())
                    .await;
                self.settle_pre_send_rejection(
                    &op.op_id,
                    "The conversation of the stopped turn is gone",
                    RejectionCode::Conflict,
                )
                .await;
                return None;
            }
            if !self.validate_dispatch_target(ctx, &pinned.cwd).await {
                self.park_pinned_session(pinned, shutdown_rx.resubscribe())
                    .await;
                return None;
            }
            if pinned.seat.model_slug != seat.model_slug {
                let switch = DriverRequest::InvokeMappedRpc {
                    command_id: "/model".into(),
                    args: seat.model_slug.clone(),
                    client_request_id: op.client_request_id.clone(),
                };
                if let Err(error) = pinned.session.send_fenced(&pinned.fence, switch).await {
                    // Unsupported leaves the original model intact. With an uncertain
                    // control reply only a fresh connection can confirm the model.
                    let id = pinned.fence.connection_id.clone();
                    self.park_pinned_session(pinned, shutdown_rx.resubscribe())
                        .await;
                    if let Some(handle) = self
                        .pinned_sessions
                        .lock()
                        .await
                        .get_mut(&seat.seat_id)
                        .filter(|h| h.connection_id == id)
                    {
                        if matches!(error, acr_drivers::DriverError::Unsupported(_)) {
                            handle.rejected_model = Some(seat.model_slug.clone());
                        } else {
                            handle.model_unconfirmed = true;
                        }
                    }
                    self.defer_for_cli_release(op).await;
                    return None;
                }
                pinned.briefing.requested_model = Some(seat.model_slug.clone());
                pinned.briefing.actual_model = None;
            }
            let _ = self
                .store
                .note_turn_options(&op.op_id, &seat.model_slug, seat.effort.as_deref())
                .await;

            pinned.conversation = pinned
                .conversation
                .or_else(|| pinned.fence.harness_session_id.clone());
            pinned.seat = seat.clone();
            return Some(pinned);
        }
        self.launch_dispatch_session(ctx).await
    }

    /// Files and skills have the same scope on a hot takeover as on a cold launch.
    async fn validate_dispatch_target(&self, ctx: &Dispatch, cwd: &str) -> bool {
        let Dispatch {
            op, seat, intent, ..
        } = ctx;
        let trust_profile = ctx.trust_profile;
        if !intent.mentions.is_empty() {
            if let Err(err) =
                crate::file_mentions::validate_paths(std::path::Path::new(cwd), &intent.mentions)
            {
                self.refuse_launch(op, err).await;
                return false;
            }
        }

        if matches!(&intent.input, PromptInputEnvelope::RegistryCommand { request } if acr_core::command_registry::skill_name(&request.command_id).is_some())
        {
            let scoped = if let Some(catalogs) = self.command_catalogs.read().await.clone() {
                catalogs
                    .read()
                    .await
                    .get(&seat.seat_id)
                    .is_some_and(|catalog| catalog.native_trust == Some(trust_profile))
            } else {
                false
            };
            if !scoped {
                self.settle_pre_send_rejection(
                    &op.op_id,
                    "Skill trust changed before dispatch",
                    RejectionCode::UntrustedWorkspace,
                )
                .await;
                return false;
            }
        }

        true
    }

    /// A missing binding is a fresh launch. A rejected binding already settled the operation.
    async fn dispatch_resume_binding(
        &self,
        ctx: &Dispatch,
        cwd: &str,
    ) -> Result<Option<ResumeBinding>, ()> {
        let Dispatch {
            op, seat, locale, ..
        } = ctx;
        let trust_profile = ctx.trust_profile;
        // A native session is bound to its working folder and trust profile.
        let cached_resume = self
            .resume_bindings
            .read()
            .await
            .get(&seat.seat_id)
            .cloned();
        let mut prior_resume = if seat.trust_profile != trust_profile {
            self.resume_bindings.write().await.remove(&seat.seat_id);
            None
        } else {
            match cached_resume {
                Some(b) if b.canonical_cwd == cwd && b.trust_profile == trust_profile => Some(b),
                stale_or_none => {
                    if stale_or_none.is_some() {
                        self.resume_bindings.write().await.remove(&seat.seat_id);
                    }
                    match self.store.load_latest_resume_tuple(&seat.seat_id).await {
                        Ok(Some((sid, prev_cwd, prev_profile)))
                            if prev_cwd == cwd && prev_profile == trust_profile =>
                        {
                            let b = ResumeBinding {
                                claude_fork: None,
                                harness_session_id: sid,
                                canonical_cwd: prev_cwd,
                                trust_profile: prev_profile,
                                fork_session: false,
                            };
                            self.resume_bindings
                                .write()
                                .await
                                .insert(seat.seat_id.clone(), b.clone());
                            Some(b)
                        }
                        _ => None,
                    }
                }
            }
        };

        if prior_resume.is_none() {
            match self.store.load_seat_fork_origin(&seat.seat_id).await {
                Ok(Some(fork)) => {
                    if fork.trust_profile == trust_profile {
                        prior_resume = Some(forks::binding(fork, cwd));
                    } else {
                        self.record_fork_trust_changed_notice(seat, &op.op_id, locale)
                            .await;
                        self.settle_pre_send_rejection(
                                &op.op_id,
                                "Project trust changed since the fork. Restore the previous trust setting or add a new agent.",
                                RejectionCode::UntrustedWorkspace,
                            )
                            .await;
                        return Err(());
                    }
                }
                Ok(None) => {}
                Err(error) => {
                    self.settle_pre_send_failure(
                        &op.op_id,
                        &format!("Could not read native fork: {error}"),
                    )
                    .await;
                    return Err(());
                }
            }
        }

        if seat.harness == HarnessKind::ClaudeCode {
            match self.store.pending_claude_rewind(&seat.seat_id).await {
                Ok(Some(rewind)) => {
                    if prior_resume
                        .as_ref()
                        .is_some_and(|binding| binding.harness_session_id == rewind.source_session)
                    {
                        prior_resume = match (prior_resume, rewind.resume_at) {
                            (Some(mut binding), Some(resume_at)) => {
                                binding.claude_fork = Some(acr_drivers::protocol::ClaudeFork {
                                    resume_at: Some(resume_at),
                                    session_id: rewind.fork_id,
                                });
                                Some(binding)
                            }
                            _ => None,
                        };
                    }
                }
                Ok(None) => {}
                Err(error) => {
                    self.settle_pre_send_failure(
                        &op.op_id,
                        &format!("Could not read native conversation binding: {error}"),
                    )
                    .await;
                    return Err(());
                }
            }
        }

        // A stopped turn continues only in its own conversation, never in a new or forked one.
        if op.kind == OperationKind::QuotaResume
            && !prior_resume.as_ref().is_some_and(|binding| {
                binding.claude_fork.is_none()
                    && !binding.fork_session
                    && op.harness_session_id.as_ref() == Some(&binding.harness_session_id)
            })
        {
            self.settle_pre_send_rejection(
                &op.op_id,
                "The conversation of the stopped turn is gone",
                RejectionCode::Conflict,
            )
            .await;
            return Err(());
        }

        Ok(prior_resume)
    }

    async fn launch_dispatch_session(self: &Arc<Self>, ctx: &Dispatch) -> Option<SessionResources> {
        let Dispatch {
            op,
            seat,
            project,
            locale,
            persona_section,
            ..
        } = ctx;
        let trust_profile = ctx.trust_profile;
        let workspace =
            match crate::workspaces::choose_workspace(&self.store, &self.worktrees, seat, project)
                .await
            {
                Ok(workspace) => workspace,
                Err(err) => {
                    self.refuse_launch(op, err).await;
                    return None;
                }
            };
        let cwd = workspace.path.clone();
        let active_worktree = Some(cwd.clone());

        if !self.validate_dispatch_target(ctx, &cwd).await {
            return None;
        }
        let driver = self.drivers.read().await.get(seat.harness);
        let Some(driver) = driver else {
            self.settle_pre_send_failure(&op.op_id, "no driver registered for seat harness")
                .await;
            return None;
        };

        let conn_gen = self.next_conn_gen.fetch_add(1, Ordering::SeqCst);
        let connection_id = format!("conn-{}-{}", seat.seat_id, Uuid::new_v4().simple());
        let daemon_epoch = self.store.daemon_epoch();
        let port_base = match self.allocate_seat_port_base(&seat.seat_id).await {
            Ok(p) => p,
            Err(err) => {
                self.settle_pre_send_failure(&op.op_id, &format!("port allocation failed: {err}"))
                    .await;
                return None;
            }
        };

        let prior_resume = self.dispatch_resume_binding(ctx, &cwd).await.ok()?;

        // Issue a real per-session seat MCP bootstrap nonce + owner-only config file (P0-08)
        // and localized out-of-repo World Skill directory (`world_prompt.txt`).
        let mcp_config_path = self
            .provision_seat_mcp_config(
                &seat.seat_id,
                &connection_id,
                daemon_epoch,
                conn_gen,
                ctx.cli_policy_revision,
            )
            .await;
        let launch_prompt = crate::briefing::world_prompt(
            locale,
            project.collaboration_mode,
            seat.autonomy_mode,
            persona_section.as_deref(),
            Some(&cwd),
            (workspace.kind == acr_core::runtime::WorkspaceKind::Worktree)
                .then_some((&workspace.branch_ref, &workspace.base_oid)),
        );
        let world_skill_dir = self
            .provision_world_skill_dir(&connection_id, &launch_prompt)
            .await;
        let resumed_session = prior_resume
            .as_ref()
            .map(|resume| resume.harness_session_id.clone());

        let launch_req = DriverLaunchRequest {
            connection_id: connection_id.clone(),
            seat_id: seat.seat_id.clone(),
            harness: seat.harness,
            daemon_epoch,
            conn_gen,
            canonical_cwd: cwd.clone(),
            model_slug: seat.model_slug.clone(),
            effort: seat.effort.clone(),
            approval_mode: if seat.trust_profile == trust_profile {
                seat.approval_mode
            } else {
                acr_core::domain::ApprovalMode::Manual
            },
            autonomy_mode: seat.autonomy_mode,
            collaboration_mode: project.collaboration_mode,
            trust_profile,
            resume_binding: prior_resume,
            mcp_config_path: mcp_config_path
                .as_ref()
                .map(|p| p.to_string_lossy().to_string()),
            world_skill_dir: world_skill_dir
                .as_ref()
                .map(|p| p.to_string_lossy().to_string()),
            port_base,
            env_allowlist: BTreeMap::new(),
        };

        let _ = self
            .store
            .note_turn_options(
                &op.op_id,
                &launch_req.model_slug,
                launch_req.effort.as_deref(),
            )
            .await;
        let mut current_briefing = crate::briefing::snapshot(
            &launch_req,
            persona_section.as_deref(),
            world_skill_dir.as_ref().map(|_| launch_prompt.as_str()),
            Vec::new(),
        );
        let launch_tools = crate::briefing::world_tools(&launch_req, true);
        let plan = match driver.prepare_launch(launch_req).await {
            Ok(p) => p.with_prompt_suggestions(ctx.prompt_suggestions),
            Err(err) => {
                self.back_off_wake_launch(op).await;
                if matches!(err, DriverError::AuthRequired) {
                    self.record_cli_sign_out(seat).await;
                }
                cleanup_temp_mcp_config(mcp_config_path.as_deref());
                cleanup_temp_world_skill_dir(world_skill_dir.as_deref());
                tracing::debug!(op_id = %op.op_id, error = %err, "could not prepare harness launch");
                self.refuse_launch(op, err.to_core_error()).await;
                return None;
            }
        };

        // Record the open harness_sessions row & acquire the workspace writer lease BEFORE
        // `spawn_session` executes ANY child process in the worktree (P0-03).
        if let Err(err) = self
            .store
            .record_harness_session(
                &connection_id,
                &seat.seat_id,
                seat.harness,
                plan.verified_cli_version(),
                &driver.manifest().schema_hash,
                None,
                &cwd,
                trust_profile,
                None,
                conn_gen,
            )
            .await
        {
            cleanup_temp_mcp_config(mcp_config_path.as_deref());
            cleanup_temp_world_skill_dir(world_skill_dir.as_deref());
            self.settle_pre_send_failure(
                &op.op_id,
                &format!("failed recording harness session: {err}"),
            )
            .await;
            return None;
        }

        let pre_spawn_marker = format!("pre-spawn:{connection_id}");
        let leased_worktree = if let Some(ref wt_path) = active_worktree {
            if let Err(err) = self
                .store
                .acquire_worktree_lease(
                    &seat.seat_id,
                    &workspace.repo_common_dir,
                    wt_path,
                    &workspace.branch_ref,
                    &workspace.base_oid,
                    &connection_id,
                    Some(&pre_spawn_marker),
                )
                .await
            {
                let _ = self.store.close_harness_session(&connection_id).await;
                cleanup_temp_mcp_config(mcp_config_path.as_deref());
                cleanup_temp_world_skill_dir(world_skill_dir.as_deref());
                self.handle_lease_acquisition_failure(op, err).await;
                return None;
            }
            true
        } else {
            false
        };

        let project_settings_change = crate::project_settings::change_for_launch(
            &self.store,
            project,
            seat.harness,
            trust_profile,
            &cwd,
        )
        .await;
        // Project settings changes are visual notices only: never isolate or restrict native
        // harness MCPs, skills, hooks, plugins, or settings.
        let isolate_project_config = false;
        let (session_box, mut channels) = match driver.spawn_session(plan).await {
            Ok(pair) => pair,
            Err(DriverError::PostSpawnFailed {
                reason,
                rejection_code,
                termination_proof,
            }) => {
                self.back_off_wake_launch(op).await;
                if reason == DriverError::AuthRequired.to_string() {
                    self.record_cli_sign_out(seat).await;
                }
                let unsupported_model = reason
                    == DriverError::HarnessRejected(RejectionCode::UnsupportedModel).to_string();
                if let Some(code) = rejection_code {
                    let _ = self.events_tx.send(DaemonEvent::HarnessLaunchRejected {
                        daemon_epoch,
                        seat_id: seat.seat_id.clone(),
                        rejection: CoreError::rejected(code, PROJECT_CONFIG_VERIFICATION_FAILED)
                            .to_wire_rejection(),
                    });
                } else if unsupported_model {
                    let _ = self.events_tx.send(DaemonEvent::HarnessLaunchRejected {
                        daemon_epoch,
                        seat_id: seat.seat_id.clone(),
                        rejection: CoreError::rejected(
                            RejectionCode::UnsupportedModel,
                            format!("The CLI rejected model {}.", seat.model_slug),
                        )
                        .to_wire_rejection(),
                    });
                }
                // R8 P1 #4: A child process WAS spawned before failure - NEVER fabricate
                // `PreSpawnNoProcess`! Only release a workspace lease with a verified OS reap
                // proof carrying a real `process_tree_id`; otherwise keep the lease AND op
                // fenced as `Indeterminate` so no second writer can enter while the tree may live!
                let mut lease_released_cleanly = !leased_worktree;
                let mut reap_verified_dead = false;
                if let Some(ref proof) = termination_proof {
                    if proof.verified_dead {
                        reap_verified_dead = true;
                        let fence_ok = proof.connection_id == connection_id
                            && proof
                                .fence
                                .as_ref()
                                .map(|f| f.conn_gen == conn_gen && f.daemon_epoch == daemon_epoch)
                                .unwrap_or(true);
                        if leased_worktree && fence_ok {
                            if let Some(real_tree_id) = proof.process_tree_id.as_deref() {
                                if let Ok(sealed) = VerifiedProcessTreeDeath::from_verified_reap(
                                    connection_id.clone(),
                                    conn_gen,
                                    real_tree_id,
                                    OsReapMechanism::DriverSessionReap,
                                ) {
                                    if self
                                        .store
                                        .release_worktree_lease(&seat.seat_id, &sealed)
                                        .await
                                        .is_ok()
                                    {
                                        lease_released_cleanly = true;
                                    }
                                }
                            }
                        }
                    }
                }
                let _ = self.store.close_harness_session(&connection_id).await;
                cleanup_temp_mcp_config(mcp_config_path.as_deref());
                cleanup_temp_world_skill_dir(world_skill_dir.as_deref());
                if reap_verified_dead && lease_released_cleanly {
                    if let Some(code) = rejection_code {
                        self.settle_pre_send_rejection(
                            &op.op_id,
                            PROJECT_CONFIG_VERIFICATION_FAILED,
                            code,
                        )
                        .await;
                        return None;
                    }
                    if unsupported_model {
                        self.update_seat_axes_with_fence(
                            &seat.seat_id,
                            TransportState::Faulted,
                            SessionBindingState::Unbound,
                            None,
                            None,
                            Vec::new(),
                            None,
                            Vec::new(),
                        )
                        .await;
                        self.settle_pre_send_rejection(
                            &op.op_id,
                            &format!("The CLI rejected model {}.", seat.model_slug),
                            RejectionCode::UnsupportedModel,
                        )
                        .await;
                        return None;
                    }
                    self.settle_pre_send_failure(
                        &op.op_id,
                        &format!("driver post-spawn bootstrap failed (reaped): {reason}"),
                    )
                    .await;
                } else {
                    tracing::error!(
                        op_id = %op.op_id,
                        seat_id = %seat.seat_id,
                        reap_verified_dead,
                        lease_released_cleanly,
                        reason = %reason,
                        "post-spawn teardown unverified; holding lease and marking op Indeterminate"
                    );
                    let _ = self
                        .store
                        .mark_operation_indeterminate_recovery(&op.op_id)
                        .await;
                    if let Ok(updated) = self.store.get_operation(&op.op_id).await {
                        let held_lease = active_worktree.as_ref().map(|wt| WorkspaceWriterLease {
                            worktree_path: wt.clone(),
                            holder_seat_id: seat.seat_id.clone(),
                            holder_connection_id: connection_id.clone(),
                            lease_epoch: daemon_epoch,
                            process_tree_id: Some(pre_spawn_marker.clone()),
                            process_tree_verified_dead: false,
                            acquired_at: Utc::now(),
                            released_at: None,
                        });
                        self.update_seat_axes_with_fence(
                            &seat.seat_id,
                            TransportState::Faulted,
                            SessionBindingState::Unbound,
                            None,
                            Some(updated),
                            self.store
                                .list_pending_approvals(Some(&seat.seat_id))
                                .await
                                .unwrap_or_default(),
                            held_lease,
                            Vec::new(),
                        )
                        .await;
                    }
                }
                return None;
            }
            Err(err) => {
                self.back_off_wake_launch(op).await;
                if leased_worktree {
                    if let Ok(proof) = VerifiedProcessTreeDeath::from_verified_reap(
                        connection_id.clone(),
                        conn_gen,
                        pre_spawn_marker.clone(),
                        OsReapMechanism::PreSpawnNoProcess,
                    ) {
                        let _ = self
                            .store
                            .release_worktree_lease(&seat.seat_id, &proof)
                            .await;
                    }
                }
                let _ = self.store.close_harness_session(&connection_id).await;
                cleanup_temp_mcp_config(mcp_config_path.as_deref());
                cleanup_temp_world_skill_dir(world_skill_dir.as_deref());
                if let DriverError::HarnessRejected(
                    code @ (RejectionCode::CodexProjectConfigActive
                    | RejectionCode::UnsupportedModel),
                ) = err
                {
                    let reason = if code == RejectionCode::UnsupportedModel {
                        format!("The CLI rejected model {}.", seat.model_slug)
                    } else {
                        PROJECT_CONFIG_VERIFICATION_FAILED.to_owned()
                    };
                    let rejection = CoreError::rejected(code, &reason);
                    let _ = self.events_tx.send(DaemonEvent::HarnessLaunchRejected {
                        daemon_epoch,
                        seat_id: seat.seat_id.clone(),
                        rejection: rejection.to_wire_rejection(),
                    });
                    self.settle_pre_send_rejection(&op.op_id, &reason, code)
                        .await;
                } else {
                    self.settle_pre_send_failure(
                        &op.op_id,
                        &format!("driver spawn_session failed: {err}"),
                    )
                    .await;
                }
                return None;
            }
        };
        let session: Arc<dyn DriverSession> = Arc::from(session_box);
        if session.fork_fell_back() {
            self.record_fork_fallback_notice(seat, &op.op_id, locale)
                .await;
            // Do not send the prompt to an empty fallback. Preserve the fork for retry.
            self.teardown_and_finalize(
                &seat.seat_id,
                &op.op_id,
                OperationState::Dispatching,
                Some(OperationState::Failed),
                None,
                None,
                &session,
                session.fence(),
                leased_worktree,
                mcp_config_path.as_deref(),
                world_skill_dir.as_deref(),
            )
            .await;
            return None;
        }
        let fence = session.fence().clone();
        if let Some(snapshot) = self.seats.write().await.get_mut(&seat.seat_id) {
            snapshot.rewind = Some(rewind_support(seat.harness));
        }
        if let Some(ref native_sid) = fence.harness_session_id {
            if self
                .store
                .bind_harness_session_id(&fence.connection_id, native_sid)
                .await
                .is_ok()
            {
                let _ = self.store.clear_seat_fork_origin(&seat.seat_id).await;
            }
        }

        // Register live session so concurrent approval decisions and turn interrupts route
        // directly to this DriverSession with exact turn fencing (P0-04, FE-P0-07).
        current_briefing.launch = channels.launch_details.take().unwrap_or_default();
        self.record_launch_notices(seat, &fence, &mut current_briefing, project_settings_change)
            .await;
        current_briefing.native_session_id = fence.harness_session_id.clone();
        current_briefing.actual_model = session.reported_model().await;
        current_briefing.actual_effort = session.reported_effort();
        if channels.world_tools_available {
            current_briefing.tools = launch_tools;
        }
        Some(SessionResources {
            seat: seat.clone(),
            session,
            channels,
            fence,
            cwd,
            leased_worktree,
            mcp_config_path,
            world_skill_dir,
            briefing: current_briefing,
            trust_profile,
            isolate_project_config,
            pre_spawn_marker,
            active_worktree,
            conversation: resumed_session,
            locale: acr_core::prompt_templates::normalize_locale(locale).to_owned(),
            policy_revision: ctx.cli_policy_revision,
            prompt_suggestions: ctx.prompt_suggestions,
        })
    }
}
