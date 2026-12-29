use std::path::PathBuf;

use acr_core::domain::{ApprovalMode, AutonomyMode, ProjectPod, SeatInstance, SeatLifecycleState};
use acr_core::error::{CoreError, CoreResult, RejectionCode};
use acr_core::ids::DaemonEpoch;
use acr_core::management::{
    CreateSeatPresetDraft, CreateSeatRequest, ForkSeatRequest, ProjectTrustInspection,
    RestoreSeatRequest, SeatDraft, SeatPreset, SeatPresetDraft, SeatRelocationRequest,
    SeatSettingsDraft, SeatSource, UpdateSeatRequest,
};
use acr_core::persona::{SeatPersona, SeatPersonaRecord};
use acr_core::policy::{
    ApprovalModeAppliesFrom, DeviceGrant, Principal, ProjectApprovalModeAppliesFrom,
    ProjectApprovalModeOutcome, ProjectSeatApprovalModeOutcome,
};

use crate::events::DaemonEvent;
use crate::state::DaemonHandle;
use crate::workspace_trust::{self, WorkspaceReview};

impl DaemonHandle {
    /// Allows local Desktop or an authenticated remote PC holding unrestricted `companion:desktop`.
    pub(crate) fn require_desktop(
        &self,
        principal: &Principal,
        epoch: Option<DaemonEpoch>,
    ) -> CoreResult<()> {
        if !principal.has_desktop_authority() {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                "operation requires desktop authority",
            ));
        }
        if epoch.is_some_and(|epoch| epoch != self.daemon_epoch()) {
            return Err(CoreError::rejected(
                RejectionCode::Conflict,
                "stale desktop management daemonEpoch",
            ));
        }
        Ok(())
    }

    /// Strictly local-host-only authority (Tauri Desktop or local IPC CLI). Never granted remotely,
    /// even to `companion:desktop` devices (Companion security admin & OS-local shell triggers).
    pub(crate) fn require_local_host(
        &self,
        principal: &Principal,
        epoch: Option<DaemonEpoch>,
    ) -> CoreResult<()> {
        if !principal.is_local_host() {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                "operation is restricted to the local host",
            ));
        }
        if epoch.is_some_and(|epoch| epoch != self.daemon_epoch()) {
            return Err(CoreError::rejected(
                RejectionCode::Conflict,
                "stale desktop management daemonEpoch",
            ));
        }
        Ok(())
    }

    pub(crate) fn management_updated(&self, reason: &str) {
        let _ = self.events_tx.send(DaemonEvent::CampusUpdated {
            daemon_epoch: self.daemon_epoch(),
            reason: reason.into(),
        });
    }

    pub async fn set_seat_autonomy_mode(
        &self,
        principal: &Principal,
        seat_id: &str,
        autonomy_mode: AutonomyMode,
        epoch: DaemonEpoch,
    ) -> CoreResult<()> {
        self.require_desktop(principal, Some(epoch))?;
        self.store()
            .update_managed_seat(&UpdateSeatRequest {
                expected_daemon_epoch: epoch,
                seat_id: seat_id.into(),
                display_name: None,
                model_id: None,
                effort: None,
                approval_mode: None,
                autonomy_mode: Some(autonomy_mode),
                auto_wake: None,
                avatar_family: None,
            })
            .await?;
        self.runtime().recompute_seat_scheduled_wake(seat_id).await;
        self.runtime().refresh_launch_options(seat_id).await;
        self.management_updated("seat_autonomy_mode_changed");
        Ok(())
    }

    pub async fn set_seat_awake(
        &self,
        principal: &Principal,
        seat_id: &str,
        awake: bool,
        epoch: DaemonEpoch,
    ) -> CoreResult<()> {
        self.require_desktop(principal, Some(epoch))?;
        let _guard = self.desktop_management_lock.lock().await;
        let seat = self
            .store()
            .set_managed_seat_availability(seat_id, awake.then_some(false), Some(!awake))
            .await?;
        self.runtime()
            .set_seat_awake_state(&seat.seat_id, awake, seat.user_paused)
            .await;
        self.runtime()
            .recompute_seat_scheduled_wake(&seat.seat_id)
            .await;
        self.runtime().refresh_prompt_queue(&seat.seat_id).await;
        self.runtime().notify_dispatch();
        self.management_updated("seat_awake_changed");
        Ok(())
    }

    pub async fn stop_seat_background_tasks(
        &self,
        principal: &Principal,
        seat_id: &str,
        expected_connection_id: &str,
        idle_only: bool,
        epoch: DaemonEpoch,
    ) -> CoreResult<()> {
        self.require_desktop(principal, Some(epoch))?;
        self.runtime()
            .release_cli(seat_id, expected_connection_id, idle_only)
            .await
    }

    pub async fn create_seat(
        &self,
        principal: &Principal,
        request: CreateSeatRequest,
    ) -> CoreResult<SeatInstance> {
        self.require_desktop(principal, Some(request.expected_daemon_epoch))?;
        let _guard = self.desktop_management_lock.lock().await;
        let smart = self.runtime().smart_approval_resolver().await;
        let seat = self
            .store()
            .create_managed_seat_with_smart(&request, None, None, smart)
            .await?;
        self.runtime().reflect_managed_seat(&seat).await;
        self.runtime()
            .recompute_seat_scheduled_wake(&seat.seat_id)
            .await;
        self.ensure_seat_command_catalog(&seat).await;
        self.management_updated("seat_created");
        self.project_actions_updated(&seat.project_id);
        Ok(seat)
    }

    pub async fn fork_seat(
        &self,
        principal: &Principal,
        request: ForkSeatRequest,
    ) -> CoreResult<SeatInstance> {
        self.require_desktop(principal, Some(request.expected_daemon_epoch))?;
        let (source, create_req, _source_lock) = {
            let _guard = self.desktop_management_lock.lock().await;
            let source = self.store().get_seat(&request.source_seat_id).await?;
            if source.lifecycle_state == SeatLifecycleState::Retired {
                return Err(CoreError::rejected(
                    RejectionCode::Conflict,
                    "cannot fork a retired seat",
                ));
            }
            let display_name = request
                .display_name
                .as_deref()
                .map(str::trim)
                .filter(|name| !name.is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| format!("{} (Fork)", source.display_name));
            let create_req = CreateSeatRequest {
                expected_daemon_epoch: request.expected_daemon_epoch,
                client_request_id: request.client_request_id,
                draft: SeatDraft {
                    project_id: source.project_id.clone(),
                    display_name,
                    seat_object_id: request.seat_object_id,
                    seat_role: source.seat_role,
                    source: SeatSource::Custom {
                        settings: SeatSettingsDraft {
                            harness: source.harness,
                            family: source.canonical_model_family.clone(),
                            model_id: source.model_slug.clone(),
                            effort: source.effort.clone(),
                            approval_mode: Some(source.approval_mode),
                            autonomy_mode: Some(source.autonomy_mode),
                        },
                    },
                },
            };
            if let Some(existing) = self
                .store()
                .existing_fork(&create_req, &source.seat_id)
                .await?
            {
                return Ok(existing);
            }
            let source_lock = self
                .runtime()
                .try_seat_supervisor_lock(&source.seat_id)
                .await
                .ok_or_else(|| {
                    CoreError::rejected(
                        RejectionCode::Conflict,
                        "Wait for the current turn to finish before forking.",
                    )
                })?;
            (source, create_req, source_lock)
        };
        let origin = self
            .runtime()
            .prepare_fork(&source, &source.project_id)
            .await?;
        let _guard = self.desktop_management_lock.lock().await;
        if let Some(existing) = self
            .store()
            .existing_fork(&create_req, &source.seat_id)
            .await?
        {
            return Ok(existing);
        }
        let current_source = self.store().get_seat(&source.seat_id).await?;
        if current_source.lifecycle_state == SeatLifecycleState::Retired {
            return Err(CoreError::rejected(
                RejectionCode::Conflict,
                "cannot fork a retired seat",
            ));
        }
        let smart = self.runtime().smart_approval_resolver().await;
        let new_seat = self
            .store()
            .create_managed_seat_with_smart(
                &create_req,
                Some(&source.seat_id),
                origin.as_ref(),
                smart,
            )
            .await?;
        // The fork's own worktree starts from the source's current files, so what it remembers
        // doing is in its folder. If that fails the fork still works, from the latest commit.
        let project = self.store().get_project(&source.project_id).await?;
        if let Err(err) = crate::workspaces::prepare_fork_worktree(
            self.store(),
            self.worktrees(),
            &source,
            &new_seat,
            &project,
        )
        .await
        {
            tracing::warn!(seat_id = %new_seat.seat_id, error = %err, "fork worktree could not copy the source's files");
            let locale = self
                .store()
                .load_guild_settings()
                .await
                .map(|settings| settings.locale)
                .unwrap_or_default();
            let reason = err.to_wire_rejection().message;
            let text = if locale.starts_with("zh") {
                format!("无法复制「{}」当前的文件（{reason}），这个 Fork 的 Worktree 改为从最新提交开始。", source.display_name)
            } else {
                format!("Could not copy {}'s current files ({reason}), so this fork's worktree starts from the latest commit instead.", source.display_name)
            };
            self.runtime()
                .record_fork_notice(
                    &new_seat,
                    &format!("fork-{}", uuid::Uuid::new_v4().simple()),
                    &locale,
                    text,
                )
                .await;
        }
        self.runtime().reflect_managed_seat(&new_seat).await;
        self.runtime()
            .recompute_seat_scheduled_wake(&new_seat.seat_id)
            .await;
        self.ensure_seat_command_catalog(&new_seat).await;
        self.management_updated("seat_created");
        self.project_actions_updated(&new_seat.project_id);
        Ok(new_seat)
    }

    pub async fn update_seat(
        &self,
        principal: &Principal,
        request: UpdateSeatRequest,
    ) -> CoreResult<SeatInstance> {
        self.require_desktop(principal, Some(request.expected_daemon_epoch))?;
        let current = self.store().get_seat(&request.seat_id).await?;
        let _policy = self
            .runtime()
            .lock_project_policy(&current.project_id)
            .await;
        let previous_mode = self.store().get_seat(&request.seat_id).await?.approval_mode;
        let seat = self.store().update_managed_seat(&request).await?;
        if let Some(mode) = request.approval_mode {
            self.runtime()
                .apply_live_approval_mode(&seat.seat_id, previous_mode, mode)
                .await;
        }
        // Only auto-wake itself and eligibility inputs move the schedule; a rename or a model
        // change keeps the due time (and any pending cron retry) as it is.
        if request.auto_wake.is_some() || request.autonomy_mode.is_some() {
            self.runtime()
                .recompute_seat_scheduled_wake(&seat.seat_id)
                .await;
        }
        drop(_policy);
        self.runtime().refresh_launch_options(&seat.seat_id).await;
        self.management_updated("seat_updated");
        Ok(seat)
    }

    pub async fn set_seat_model(
        &self,
        principal: &Principal,
        seat_id: &str,
        request: acr_core::policy::SetSeatModelRequest,
    ) -> CoreResult<()> {
        self.check_prompt_queue_epoch(request.expected_daemon_epoch)?;
        self.store()
            .set_scoped_seat_model(principal, seat_id, request)
            .await?;
        self.runtime().reconcile_seat_model_auth(seat_id).await;
        self.runtime().refresh_launch_options(seat_id).await;
        self.management_updated("seat_model_changed");
        Ok(())
    }

    pub(crate) fn check_prompt_queue_epoch(&self, epoch: DaemonEpoch) -> CoreResult<()> {
        if epoch != self.daemon_epoch() {
            return Err(CoreError::rejected(
                RejectionCode::Conflict,
                "Stale daemon epoch",
            ));
        }
        Ok(())
    }

    pub async fn list_queued_prompts(
        &self,
        principal: &Principal,
        seat_id: &str,
    ) -> CoreResult<Vec<acr_core::policy::QueuedPrompt>> {
        self.runtime().list_queued_prompts(principal, seat_id).await
    }

    pub async fn update_queued_prompt(
        &self,
        principal: &Principal,
        request: acr_core::policy::UpdateQueuedPrompt,
        epoch: DaemonEpoch,
    ) -> CoreResult<acr_core::policy::PromptQueueOutcome> {
        self.check_prompt_queue_epoch(epoch)?;
        if !request.mentions.is_empty() {
            let seat = self
                .store()
                .queued_prompt_seat(principal, &request.operation_id)
                .await?;
            let project = self.store().get_seat(&seat).await?.project_id;
            self.validate_mentions(principal, &project, Some(&seat), &request.mentions)
                .await?;
        }
        let support = self.runtime().attachment_support_for_admission().await;
        let (seat, outcome) = self
            .store()
            .update_queued_prompt_with_attachment_support(principal, &request, support)
            .await?;
        self.announce_prompt_edit(&seat, &request.operation_id, outcome)
            .await;
        Ok(outcome)
    }

    /// Turns the automatic continuation of a turn that a usage limit ended off or on again.
    /// Returns false when it was no longer waiting.
    pub async fn set_quota_resume(
        &self,
        principal: &Principal,
        seat_id: &str,
        operation_id: &str,
        enabled: bool,
    ) -> CoreResult<bool> {
        let updated = self
            .store()
            .set_quota_resume(principal, seat_id, operation_id, enabled)
            .await?;
        if updated {
            self.runtime().refresh_prompt_queue(seat_id).await;
            self.runtime().notify_dispatch();
        }
        Ok(updated)
    }

    pub async fn cancel_queued_prompt(
        &self,
        principal: &Principal,
        operation_id: &str,
        epoch: DaemonEpoch,
    ) -> CoreResult<acr_core::policy::PromptQueueOutcome> {
        self.cancel_queued_prompt_with_revision(principal, operation_id, epoch, None)
            .await
    }

    pub async fn cancel_queued_prompt_with_revision(
        &self,
        principal: &Principal,
        operation_id: &str,
        epoch: DaemonEpoch,
        expected_revision: Option<i64>,
    ) -> CoreResult<acr_core::policy::PromptQueueOutcome> {
        self.check_prompt_queue_epoch(epoch)?;
        let (seat, outcome) = self
            .store()
            .cancel_queued_prompt_checked(principal, operation_id, expected_revision)
            .await?;
        self.announce_prompt_edit(&seat, operation_id, outcome)
            .await;
        Ok(outcome)
    }

    async fn announce_prompt_edit(
        &self,
        seat: &str,
        operation_id: &str,
        outcome: acr_core::policy::PromptQueueOutcome,
    ) {
        if outcome != acr_core::policy::PromptQueueOutcome::AlreadyStarted {
            if let Ok(Some(entry)) = self.store().chat_user_entry(operation_id).await {
                crate::chat::broadcast_entry(&self.events_tx, self.daemon_epoch(), entry);
            }
            self.runtime().refresh_prompt_queue(seat).await;
            self.runtime().notify_dispatch();
        }
    }

    pub async fn steer_queued_prompt(
        &self,
        principal: &Principal,
        operation_id: &str,
        epoch: DaemonEpoch,
    ) -> CoreResult<acr_core::policy::PromptQueueOutcome> {
        self.check_prompt_queue_epoch(epoch)?;
        self.runtime()
            .steer_queued_prompt(principal, operation_id)
            .await
    }

    /// Stores what a seat wears, or takes it off with `None`. Its CLI learns it with the next
    /// prompt: no turn starts because of this.
    pub async fn set_seat_persona(
        &self,
        principal: &Principal,
        seat_id: &str,
        expected_revision: i64,
        persona: Option<SeatPersona>,
        epoch: DaemonEpoch,
    ) -> CoreResult<SeatPersonaRecord> {
        self.require_desktop(principal, Some(epoch))?;
        let record = self
            .store()
            .set_seat_persona(seat_id, expected_revision, persona.as_ref())
            .await?;
        self.management_updated("seat_persona_changed");
        Ok(record)
    }

    pub async fn list_custom_personas(
        &self,
        principal: &Principal,
    ) -> CoreResult<Vec<acr_core::persona::CustomPersona>> {
        self.require_desktop(principal, None)?;
        self.store().list_custom_personas().await
    }

    pub async fn save_custom_persona(
        &self,
        principal: &Principal,
        persona: acr_core::persona::CustomPersona,
        epoch: DaemonEpoch,
        expected_revision: Option<i64>,
    ) -> CoreResult<acr_core::persona::CustomPersona> {
        self.require_desktop(principal, Some(epoch))?;
        let saved = self
            .store()
            .save_custom_persona_checked(&persona, expected_revision)
            .await?;
        let _ = self.events_tx.send(DaemonEvent::CustomPersonasUpdated {
            daemon_epoch: self.daemon_epoch(),
        });
        Ok(saved)
    }

    pub async fn delete_custom_persona(
        &self,
        principal: &Principal,
        persona_id: &str,
        epoch: DaemonEpoch,
        expected_revision: Option<i64>,
    ) -> CoreResult<bool> {
        self.require_desktop(principal, Some(epoch))?;
        let deleted = self
            .store()
            .delete_custom_persona_checked(persona_id, expected_revision)
            .await?;
        if deleted {
            let _ = self.events_tx.send(DaemonEvent::CustomPersonasUpdated {
                daemon_epoch: self.daemon_epoch(),
            });
        }
        Ok(deleted)
    }

    pub async fn retire_seat(
        &self,
        principal: &Principal,
        seat_id: &str,
        epoch: DaemonEpoch,
    ) -> CoreResult<SeatInstance> {
        self.require_desktop(principal, Some(epoch))?;
        let _guard = self.desktop_management_lock.lock().await;
        let seat = self
            .runtime()
            .retire_managed_seat(&seat_id.to_owned())
            .await;
        self.runtime().recompute_seat_scheduled_wake(seat_id).await;
        self.management_updated("seat_retirement_updated");
        if let Ok(seat) = &seat {
            if self
                .store()
                .get_project(&seat.project_id)
                .await
                .is_ok_and(|project| project.auto_cleanup_worktrees_on_retire)
            {
                match self
                    .prune_clean_worktrees(&seat.project_id, Some(&seat.seat_id))
                    .await
                {
                    Ok(result) if !result.errors.is_empty() => {
                        tracing::warn!(seat_id, errors = ?result.errors, "retired seat worktree cleanup failed")
                    }
                    Err(error) => {
                        tracing::warn!(seat_id, %error, "retired seat worktree cleanup failed")
                    }
                    _ => {}
                }
            }
            self.project_actions_updated(&seat.project_id);
        }
        seat
    }

    pub async fn list_retired_seats(
        &self,
        principal: &Principal,
        project_id: &str,
    ) -> CoreResult<Vec<SeatInstance>> {
        self.require_desktop(principal, None)?;
        self.store().list_retired_seats(project_id).await
    }

    pub async fn restore_seat(
        &self,
        principal: &Principal,
        request: RestoreSeatRequest,
        epoch: DaemonEpoch,
    ) -> CoreResult<SeatInstance> {
        self.require_desktop(principal, Some(epoch))?;
        let _guard = self.desktop_management_lock.lock().await;
        let seat = self.store().restore_managed_seat(request).await?;
        self.runtime().reflect_managed_seat(&seat).await;
        self.runtime()
            .recompute_seat_scheduled_wake(&seat.seat_id)
            .await;
        self.ensure_seat_command_catalog(&seat).await;
        self.management_updated("seat_restored");
        self.project_actions_updated(&seat.project_id);
        Ok(seat)
    }

    pub async fn relocate_seat(
        &self,
        principal: &Principal,
        request: SeatRelocationRequest,
    ) -> CoreResult<SeatInstance> {
        self.require_desktop(principal, Some(request.expected_daemon_epoch))?;
        let (_source_lock, fork) =
            if request.strategy == acr_core::management::SeatRelocationStrategy::SummaryFork {
                let (source, lock) = {
                    let _guard = self.desktop_management_lock.lock().await;
                    let source = self.store().validate_seat_relocation(&request).await?;
                    let lock = self
                        .runtime()
                        .try_seat_supervisor_lock(&source.seat_id)
                        .await
                        .ok_or_else(|| {
                            CoreError::rejected(
                                RejectionCode::Conflict,
                                "Wait for the current turn to finish before moving.",
                            )
                        })?;
                    let source = self.store().validate_seat_relocation(&request).await?;
                    (source, lock)
                };
                let fork = self
                    .runtime()
                    .prepare_fork(&source, &request.target_project_id)
                    .await?;
                (Some(lock), fork)
            } else {
                (None, None)
            };
        let _guard = self.desktop_management_lock.lock().await;
        let smart = self.runtime().smart_approval_resolver().await;
        let (seat, summary, promoted) = self
            .store()
            .relocate_managed_seat_with_smart(&request, fork.as_ref(), smart)
            .await?;
        let origin = if seat.seat_id != request.seat_id {
            let original = self.store().get_seat(&request.seat_id).await?;
            self.runtime().reflect_managed_seat(&original).await;
            Some(original.project_id)
        } else {
            None
        };
        self.runtime().reflect_managed_seat(&seat).await;
        self.runtime()
            .recompute_seat_scheduled_wake(&seat.seat_id)
            .await;
        self.ensure_seat_command_catalog(&seat).await;
        if let Some(promoted) = promoted {
            self.runtime().reflect_managed_seat(&promoted).await;
        }
        self.management_updated("seat_relocated");
        if let Some(summary) = summary {
            crate::chat::broadcast_entry(&self.events_tx, self.daemon_epoch(), summary);
        }
        if let Some(origin) = origin.filter(|origin| origin != &seat.project_id) {
            self.project_actions_updated(&origin);
        }
        self.project_actions_updated(&seat.project_id);
        Ok(seat)
    }

    pub async fn list_seat_presets(&self, principal: &Principal) -> CoreResult<Vec<SeatPreset>> {
        self.require_desktop(principal, None)?;
        self.store().list_seat_presets().await
    }

    pub async fn create_seat_preset(
        &self,
        principal: &Principal,
        draft: CreateSeatPresetDraft,
        epoch: DaemonEpoch,
    ) -> CoreResult<SeatPreset> {
        self.require_desktop(principal, Some(epoch))?;
        let defaults = self.store().load_guild_settings().await?;
        let draft = SeatPresetDraft {
            name: draft.name,
            settings: draft.settings.resolve(&defaults),
        };
        let preset = self.store().save_seat_preset(None, &draft).await?;
        self.management_updated("seat_presets_changed");
        Ok(preset)
    }

    pub async fn update_seat_preset(
        &self,
        principal: &Principal,
        preset_id: &str,
        draft: SeatPresetDraft,
        epoch: DaemonEpoch,
    ) -> CoreResult<SeatPreset> {
        self.require_desktop(principal, Some(epoch))?;
        let preset = self
            .store()
            .save_seat_preset(Some(preset_id), &draft)
            .await?;
        self.management_updated("seat_presets_changed");
        Ok(preset)
    }

    pub async fn delete_seat_preset(
        &self,
        principal: &Principal,
        preset_id: &str,
        epoch: DaemonEpoch,
    ) -> CoreResult<()> {
        self.require_desktop(principal, Some(epoch))?;
        self.store().delete_seat_preset(preset_id).await?;
        self.management_updated("seat_presets_changed");
        Ok(())
    }

    pub async fn inspect_project_trust(
        &self,
        principal: &Principal,
        project_id: &str,
    ) -> CoreResult<ProjectTrustInspection> {
        self.require_desktop(principal, None)?;
        let project = self.store().get_project(&project_id.to_owned()).await?;
        let review = inspect_project(&project).await?;
        Ok(ProjectTrustInspection {
            project_id: project.id,
            settings_hash: review.settings_hash,
            entries: review.entries,
            untrusted_launch_limits: vec![acr_core::management::WorkspaceTrustLimit {
                harness: acr_core::domain::HarnessKind::Acp,
                reason_code: "PROJECT_CUSTOMIZATIONS_MAY_LOAD".into(),
            }],
        })
    }

    pub async fn set_project_approval_mode(
        &self,
        principal: &Principal,
        project_id: &str,
        mode: Option<ApprovalMode>,
        epoch: DaemonEpoch,
    ) -> CoreResult<ProjectApprovalModeOutcome> {
        self.check_prompt_queue_epoch(epoch)?;
        let daemon = self.clone();
        let principal = principal.clone();
        let project_id = project_id.to_owned();
        // Finish applying the durable change to live sessions even if the caller disconnects.
        tokio::spawn(async move {
            let _policy = daemon.runtime().lock_project_policy(&project_id).await;
            let smart = daemon.runtime().smart_approval_resolver().await;
            let (mut pod, changes) = daemon
                .store()
                .set_project_approval_mode(&principal, &project_id, mode, smart)
                .await?;
            daemon.management_updated("project_approval_mode_changed");
            let mut seats = Vec::with_capacity(changes.len());
            for change in changes {
                let applies_from = if change.skipped.is_none() {
                    let applied = daemon
                        .runtime()
                        .apply_live_approval_mode(
                            &change.seat_id,
                            change.previous_mode,
                            change.approval_mode,
                        )
                        .await;
                    Some(match applied {
                        ApprovalModeAppliesFrom::Now => ProjectApprovalModeAppliesFrom::Now,
                        ApprovalModeAppliesFrom::NextTurn => {
                            ProjectApprovalModeAppliesFrom::NextTurn
                        }
                        ApprovalModeAppliesFrom::TurnInterrupted => {
                            ProjectApprovalModeAppliesFrom::TurnInterrupted
                        }
                    })
                } else {
                    None
                };
                seats.push(ProjectSeatApprovalModeOutcome {
                    seat_id: change.seat_id,
                    approval_mode: change.approval_mode,
                    applies_from,
                    skipped: change.skipped,
                });
            }
            drop(_policy);
            for seat in &seats {
                daemon.runtime().refresh_prompt_queue(&seat.seat_id).await;
            }
            daemon.runtime().notify_dispatch();
            if principal.has_desktop_authority() {
                pod.project_settings =
                    crate::project_settings::status(daemon.store(), &pod, None).await;
            }
            Ok(ProjectApprovalModeOutcome { pod, seats })
        })
        .await
        .map_err(|error| {
            CoreError::rejected(
                RejectionCode::ServiceUnavailable,
                format!("project approval mode task failed: {error}"),
            )
        })?
    }

    pub async fn set_project_trust(
        &self,
        principal: &Principal,
        project_id: &str,
        expected_hash: Option<&str>,
        trusted: bool,
        epoch: DaemonEpoch,
    ) -> CoreResult<ProjectPod> {
        self.require_desktop(principal, Some(epoch))?;
        let _policy = self.runtime().lock_project_policy(project_id).await;
        let project = self.store().get_project(&project_id.to_owned()).await?;
        let (review, identity, project_settings) = if trusted {
            let path = project
                .repo_path
                .as_deref()
                .map(std::path::Path::new)
                .ok_or_else(|| {
                    CoreError::rejected(
                        RejectionCode::UntrustedWorkspace,
                        "bind a project folder before trusting it",
                    )
                })?;
            let identity = crate::workspaces::project_directory_identity(path)?;
            let settings_before = crate::project_settings::scan(&path.to_string_lossy()).await?;
            let review = inspect_project(&project).await?;
            let settings_after = crate::project_settings::scan(&path.to_string_lossy()).await?;
            if expected_hash != Some(review.settings_hash.as_str())
                || crate::workspaces::project_directory_identity(path)? != identity
                || settings_before.hash() != settings_after.hash()
            {
                return Err(CoreError::rejected(
                    RejectionCode::StaleTrustHash,
                    "workspace settings changed; review them again before trusting",
                ));
            }
            (Some(review), Some(identity), Some(settings_after.encode()?))
        } else {
            (None, None, None)
        };
        let (hash, files) = review.map_or((None, Default::default()), |review| {
            (Some(review.settings_hash), review.briefing_files)
        });
        self.store()
            .save_project_trust_with_project_settings(
                &project,
                hash.as_deref(),
                identity.as_deref(),
                &files,
                project_settings.as_deref(),
            )
            .await?;
        if !trusted {
            self.runtime()
                .interrupt_project_for_trust(project_id)
                .await?;
        } else if self
            .store()
            .requeue_untrusted_project_inbox(project_id)
            .await?
            > 0
        {
            self.runtime().notify_dispatch();
        }
        self.runtime()
            .invalidate_project_resume_bindings(project_id)
            .await;
        self.runtime()
            .recompute_project_scheduled_wakes(project_id)
            .await;
        self.runtime().notify_dispatch();
        self.management_updated("project_trust_changed");
        let mut updated = self.store().get_project(&project.id).await?;
        updated.project_settings =
            crate::project_settings::status(self.store(), &updated, None).await;
        Ok(updated)
    }

    pub async fn accept_project_settings_change(
        &self,
        principal: &Principal,
        project_id: &str,
        expected_hash: &str,
    ) -> CoreResult<ProjectPod> {
        self.require_desktop(principal, None)?;
        let _policy = self.runtime().lock_project_policy(project_id).await;
        let mut project = self.store().get_project(&project_id.to_owned()).await?;
        let path = project
            .repo_path
            .as_deref()
            .filter(|_| {
                project
                    .repo_trust_hash
                    .as_deref()
                    .is_some_and(acr_core::management::is_workspace_review_hash)
            })
            .ok_or_else(|| {
                CoreError::rejected(
                    RejectionCode::UntrustedWorkspace,
                    "a trusted project folder is required",
                )
            })?;
        let identity = crate::workspaces::project_directory_identity(std::path::Path::new(path))?;
        if !self
            .store()
            .verify_project_trust_identity(&project, &identity)
            .await?
        {
            return Err(CoreError::rejected(
                RejectionCode::UntrustedWorkspace,
                "project folder identity changed",
            ));
        }
        let old = self.store().accepted_project_settings(project_id).await?;
        let scan = crate::project_settings::scan(path).await?;
        if scan.hash() != expected_hash
            || crate::workspaces::project_directory_identity(std::path::Path::new(path))?
                != identity
        {
            return Err(CoreError::rejected(
                RejectionCode::StaleTrustHash,
                "project settings changed during review",
            ));
        }
        self.store()
            .accept_project_settings(&project, &identity, old.as_deref(), &scan.encode()?)
            .await?;
        project.project_settings =
            crate::project_settings::status(self.store(), &project, None).await;
        self.management_updated("project_settings_accepted");
        Ok(project)
    }

    pub async fn list_managed_devices(
        &self,
        principal: &Principal,
    ) -> CoreResult<Vec<DeviceGrant>> {
        self.require_local_host(principal, None)?;
        self.store().list_devices().await
    }

    pub async fn revoke_device(
        &self,
        principal: &Principal,
        device_id: &str,
        epoch: DaemonEpoch,
    ) -> CoreResult<()> {
        self.require_local_host(principal, Some(epoch))?;
        self.revoke_companion_device(device_id).await?;
        self.management_updated("device_revoked");
        Ok(())
    }
}

async fn inspect_project(project: &ProjectPod) -> CoreResult<WorkspaceReview> {
    let repo = project
        .repo_path
        .as_deref()
        .map(PathBuf::from)
        .ok_or_else(|| {
            CoreError::rejected(
                RejectionCode::UntrustedWorkspace,
                "bind a repository directory before inspecting workspace trust",
            )
        })?;
    tokio::task::spawn_blocking(move || workspace_trust::inspect(&repo))
        .await
        .map_err(|_| {
            CoreError::rejected(RejectionCode::ServiceUnavailable, "workspace review failed")
        })?
}

#[cfg(test)]
mod fork_seat_tests {
    use super::*;
    use acr_core::domain::{HarnessKind, TrustProfile};
    use acr_core::sqlite::chat::{ChatContent, ChatEntry, ChatTurnStatus};
    use chrono::Utc;

    #[tokio::test]
    async fn native_fork_has_an_independent_id_before_any_prompt() {
        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = DaemonHandle::bootstrap(config).await.unwrap();
        let source = daemon
            .store()
            .list_seats()
            .await
            .unwrap()
            .into_iter()
            .find(|seat| seat.harness == acr_core::domain::HarnessKind::Codex)
            .unwrap();
        daemon
            .store()
            .record_harness_session(
                &"source".into(),
                &source.seat_id,
                source.harness,
                "1",
                "test",
                Some("native-parent"),
                "/original",
                source.trust_profile,
                None,
                1,
            )
            .await
            .unwrap();
        daemon
            .store()
            .close_harness_session(&"source".into())
            .await
            .unwrap();
        let request = ForkSeatRequest {
            expected_daemon_epoch: daemon.daemon_epoch(),
            source_seat_id: source.seat_id.clone(),
            client_request_id: "fork-now".into(),
            display_name: None,
            seat_object_id: None,
        };
        let before = daemon.store().list_seats().await.unwrap().len();
        assert!(daemon
            .fork_seat(&Principal::Desktop, request.clone())
            .await
            .is_err());
        assert_eq!(daemon.store().list_seats().await.unwrap().len(), before);
        daemon
            .runtime()
            .register_default_fake_drivers()
            .await
            .unwrap();
        let created = daemon
            .fork_seat(&Principal::Desktop, request)
            .await
            .unwrap();
        let origin = daemon
            .store()
            .load_seat_fork_origin(&created.seat_id)
            .await
            .unwrap()
            .unwrap();
        assert!(origin.fork_id.starts_with("fake-sess-fork-"));
        assert!(origin.resume_at.is_none());
        assert_eq!(origin.source_session, "native-parent");
    }

    #[tokio::test]
    async fn fork_seat_copies_history_pins_checkpoint_and_enforces_fences() {
        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = DaemonHandle::bootstrap(config).await.unwrap();
        let epoch = daemon.daemon_epoch();
        daemon
            .runtime()
            .register_default_fake_drivers()
            .await
            .unwrap();
        let source_seat_id = "seat-claude-lead".to_owned();
        let source = daemon.store().get_seat(&source_seat_id).await.unwrap();

        daemon
            .store()
            .set_seat_persona(
                &source_seat_id,
                0,
                Some(&SeatPersona {
                    schema_version: 1,
                    persona_id: "arch-1".into(),
                    strength: acr_core::persona::PersonaStrength::Normal,
                    name: acr_core::persona::LocalizedText {
                        en: "Architect".into(),
                        zh: String::new(),
                    },
                    self_name: acr_core::persona::LocalizedText::default(),
                    user_title: acr_core::persona::LocalizedText::default(),
                    voice: acr_core::persona::LocalizedText {
                        en: "Focus on clean APIs".into(),
                        zh: String::new(),
                    },
                    examples: acr_core::persona::PersonaExamples::default(),
                }),
            )
            .await
            .unwrap();

        let now = Utc::now();
        let mut entries = vec![
            ChatEntry {
                id: "entry-user-1".into(),
                seq: 0,
                seat_id: source_seat_id.clone(),
                project_id: source.project_id.clone(),
                thread_key: source_seat_id.clone(),
                turn_id: "turn-1".into(),
                created_at: now,
                updated_at: now,
                rewound_at: None,
                turn_status: ChatTurnStatus::Completed,
                truncated: false,
                attachments: Vec::new(),
                content: ChatContent::User {
                    text: "Hello world".into(),
                    client_request_id: Some("client-req-1".into()),
                    delivery: None,
                    btw_mentions: Vec::new(),
                },
            },
            ChatEntry {
                id: "entry-asst-1".into(),
                seq: 0,
                seat_id: source_seat_id.clone(),
                project_id: source.project_id.clone(),
                thread_key: source_seat_id.clone(),
                turn_id: "turn-1".into(),
                created_at: now,
                updated_at: now,
                rewound_at: None,
                turn_status: ChatTurnStatus::Streaming,
                truncated: false,
                attachments: Vec::new(),
                content: ChatContent::Assistant {
                    text: "Working on it".into(),
                    author_label: "Claude".into(),
                },
            },
        ];
        daemon
            .store()
            .write_chat_batch("op-source-1", &mut entries)
            .await
            .unwrap();

        daemon
            .store()
            .record_harness_session(
                &"conn-source-1".into(),
                &source_seat_id,
                HarnessKind::ClaudeCode,
                "2.1.340",
                "claude-stream-json-v2.1.340",
                None,
                "/tmp/project",
                TrustProfile::Untrusted,
                None,
                1,
            )
            .await
            .unwrap();
        daemon
            .store()
            .bind_harness_session_id(&"conn-source-1".into(), "native-sess-source-1")
            .await
            .unwrap();

        let remote_err = daemon
            .fork_seat(
                &Principal::RemoteDevice {
                    device_id: "dev-1".into(),
                    scopes: Vec::new(),
                },
                ForkSeatRequest {
                    expected_daemon_epoch: epoch,
                    client_request_id: "fork-remote-1".into(),
                    source_seat_id: source_seat_id.clone(),
                    display_name: None,
                    seat_object_id: None,
                },
            )
            .await
            .unwrap_err();
        assert_eq!(
            remote_err.to_wire_rejection().code,
            RejectionCode::Forbidden
        );

        let stale_err = daemon
            .fork_seat(
                &Principal::Desktop,
                ForkSeatRequest {
                    expected_daemon_epoch: epoch + 99,
                    client_request_id: "fork-stale-1".into(),
                    source_seat_id: source_seat_id.clone(),
                    display_name: None,
                    seat_object_id: None,
                },
            )
            .await
            .unwrap_err();
        assert_eq!(stale_err.to_wire_rejection().code, RejectionCode::Conflict);

        let forked = daemon
            .fork_seat(
                &Principal::Desktop,
                ForkSeatRequest {
                    expected_daemon_epoch: epoch,
                    client_request_id: "fork-ok-1".into(),
                    source_seat_id: source_seat_id.clone(),
                    display_name: None,
                    seat_object_id: None,
                },
            )
            .await
            .unwrap();
        assert_ne!(forked.seat_id, source_seat_id);
        assert_eq!(
            forked.display_name,
            format!("{} (Fork)", source.display_name)
        );
        assert_eq!(forked.project_id, source.project_id);
        assert_eq!(forked.harness, source.harness);

        let forked_persona = daemon
            .store()
            .seat_persona(&forked.seat_id)
            .await
            .unwrap()
            .expect("copied persona");
        assert_eq!(
            forked_persona.persona.unwrap().voice.en,
            "Focus on clean APIs"
        );

        let pending = daemon
            .store()
            .load_seat_fork_origin(&forked.seat_id)
            .await
            .unwrap()
            .expect("pending seat fork recorded");
        assert!(pending.resume_at.is_some());
        assert_eq!(pending.source_session, "native-sess-source-1");
        assert_eq!(pending.canonical_cwd, "/tmp/project");
        assert_eq!(pending.trust_profile, TrustProfile::Untrusted);
        assert!(uuid::Uuid::parse_str(&pending.fork_id).is_ok());

        let page = daemon
            .store()
            .chat_history(
                &Principal::Desktop,
                acr_core::sqlite::chat::ChatHistoryRequest {
                    expected_daemon_epoch: epoch,
                    thread_key: Some(forked.seat_id.clone()),
                    before_seq: None,
                    limit: Some(20),
                },
            )
            .await
            .unwrap();
        assert_eq!(page.threads.len(), 1);
        let copied_entries = &page.threads[0].entries;
        assert_eq!(copied_entries.len(), 2);
        assert_ne!(copied_entries[0].id, "entry-user-1");
        assert_ne!(copied_entries[1].id, "entry-asst-1");
        assert_eq!(copied_entries[1].turn_status, ChatTurnStatus::Completed);
        if let ChatContent::User {
            text,
            client_request_id,
            ..
        } = &copied_entries[0].content
        {
            assert_eq!(text, "Hello world");
            assert!(client_request_id.is_none());
        } else {
            panic!("expected copied user entry");
        }

        daemon
            .store()
            .clear_seat_fork_origin(&forked.seat_id)
            .await
            .unwrap();
        assert!(daemon
            .store()
            .load_seat_fork_origin(&forked.seat_id)
            .await
            .unwrap()
            .is_none());
    }
}
