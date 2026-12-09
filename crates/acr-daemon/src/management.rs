use std::path::PathBuf;

use acr_core::domain::{ApprovalMode, AutonomyMode, ProjectPod, SeatInstance};
use acr_core::error::{CoreError, CoreResult, RejectionCode};
use acr_core::ids::DaemonEpoch;
use acr_core::management::{
    CreateSeatPresetDraft, CreateSeatRequest, ProjectTrustInspection, RestoreSeatRequest,
    SeatPreset, SeatPresetDraft, SeatRelocationRequest, UpdateSeatRequest,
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
    pub(crate) fn require_desktop(
        &self,
        principal: &Principal,
        epoch: Option<DaemonEpoch>,
    ) -> CoreResult<()> {
        if !matches!(principal, Principal::Desktop) {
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
            })
            .await?;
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
        self.runtime().refresh_prompt_queue(&seat.seat_id).await;
        self.runtime().notify_dispatch();
        self.management_updated("seat_awake_changed");
        Ok(())
    }

    pub async fn stop_seat_background_tasks(
        &self,
        principal: &Principal,
        seat_id: &str,
        epoch: DaemonEpoch,
    ) -> CoreResult<()> {
        self.require_desktop(principal, Some(epoch))?;
        self.runtime().stop_pinned_session(seat_id).await;
        Ok(())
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
            .create_managed_seat_with_smart(&request, smart)
            .await?;
        self.runtime().reflect_managed_seat(&seat).await;
        self.ensure_seat_command_catalog(&seat).await;
        self.management_updated("seat_created");
        self.project_actions_updated(&seat.project_id);
        Ok(seat)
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

    pub async fn cancel_queued_prompt(
        &self,
        principal: &Principal,
        operation_id: &str,
        epoch: DaemonEpoch,
    ) -> CoreResult<acr_core::policy::PromptQueueOutcome> {
        self.check_prompt_queue_epoch(epoch)?;
        let (seat, outcome) = self
            .store()
            .cancel_queued_prompt(principal, operation_id)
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
        let _guard = self.desktop_management_lock.lock().await;
        let smart = self.runtime().smart_approval_resolver().await;
        let (seat, summary, promoted) = self
            .store()
            .relocate_managed_seat_with_smart(&request, smart)
            .await?;
        let origin = if seat.seat_id != request.seat_id {
            let original = self.store().get_seat(&request.seat_id).await?;
            self.runtime().reflect_managed_seat(&original).await;
            Some(original.project_id)
        } else {
            None
        };
        self.runtime().reflect_managed_seat(&seat).await;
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
            if matches!(principal, Principal::Desktop) {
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
                    RejectionCode::WorkspaceUntrusted,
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
                RejectionCode::WorkspaceUntrusted,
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
        self.require_desktop(principal, None)?;
        self.store().list_devices().await
    }

    pub async fn revoke_device(
        &self,
        principal: &Principal,
        device_id: &str,
        epoch: DaemonEpoch,
    ) -> CoreResult<()> {
        self.require_desktop(principal, Some(epoch))?;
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
