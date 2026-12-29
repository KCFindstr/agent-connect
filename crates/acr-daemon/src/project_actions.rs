use std::collections::HashSet;
use std::time::Duration;

use acr_core::commands::PromptInputEnvelope;
use acr_core::domain::DispatchTarget;
use acr_core::error::{CoreError, CoreResult, RejectionCode};
use acr_core::history::HistoryPage;
use acr_core::ids::DaemonEpoch;
use acr_core::policy::{OperationAdmissionRequest, Principal};
use acr_core::project_actions::{
    ActionRun, ActionRunState, ProjectAction, ProjectActionRunsQuery, RunProjectAction,
    SaveProjectAction,
};
use acr_core::sqlite::project_actions::{ActionAdmission, ActionTurnState, StartedAction};
use tokio::sync::{broadcast, oneshot};

use crate::{events::DaemonEvent, DaemonHandle};

impl DaemonHandle {
    pub async fn list_project_actions(
        &self,
        principal: &Principal,
        project_id: &str,
    ) -> CoreResult<Vec<ProjectAction>> {
        self.store()
            .list_project_actions(principal, project_id)
            .await
    }

    pub async fn save_project_action(
        &self,
        principal: &Principal,
        action: SaveProjectAction,
        epoch: DaemonEpoch,
    ) -> CoreResult<ProjectAction> {
        self.require_desktop(principal, Some(epoch))?;
        let saved = self.store().save_project_action(principal, action).await?;
        self.project_actions_updated(&saved.project_id);
        Ok(saved)
    }

    pub async fn delete_project_action(
        &self,
        principal: &Principal,
        id: &str,
        epoch: DaemonEpoch,
    ) -> CoreResult<()> {
        self.require_desktop(principal, Some(epoch))?;
        let project_id = self.store().delete_project_action(principal, id).await?;
        self.project_actions_updated(&project_id);
        Ok(())
    }

    pub async fn reorder_project_actions(
        &self,
        principal: &Principal,
        project_id: &str,
        ids: &[String],
        epoch: DaemonEpoch,
    ) -> CoreResult<()> {
        self.require_desktop(principal, Some(epoch))?;
        self.store()
            .reorder_project_actions(principal, project_id, ids)
            .await?;
        self.project_actions_updated(project_id);
        Ok(())
    }

    pub async fn list_project_action_runs(
        &self,
        principal: &Principal,
        query: ProjectActionRunsQuery,
    ) -> CoreResult<HistoryPage<ActionRun>> {
        self.store()
            .list_project_action_runs(principal, query)
            .await
    }

    pub async fn run_project_action(
        &self,
        principal: &Principal,
        request: RunProjectAction,
        epoch: DaemonEpoch,
    ) -> CoreResult<ActionRun> {
        self.check_prompt_queue_epoch(epoch)?;
        let daemon = self.clone();
        let principal = principal.clone();
        let (ready, result) = oneshot::channel();
        tokio::spawn(async move {
            let mut shutdown = daemon.subscribe_shutdown();
            match daemon
                .store()
                .start_project_action(&principal, request)
                .await
            {
                Ok(started) => {
                    daemon
                        .run_action_steps(&principal, started, ready, &mut shutdown)
                        .await
                }
                Err(error) => {
                    let _ = ready.send(Err(error));
                }
            }
        });
        result
            .await
            .map_err(|error| CoreError::Storage(error.to_string()))?
    }

    pub async fn stop_project_action_run(
        &self,
        principal: &Principal,
        run_id: &str,
        epoch: DaemonEpoch,
    ) -> CoreResult<()> {
        self.check_prompt_queue_epoch(epoch)?;
        if self
            .store()
            .finish_project_action_run(run_id, Some(principal))
            .await?
            .is_some()
        {
            self.publish_action_run(run_id).await?;
        }
        Ok(())
    }

    async fn run_action_steps(
        &self,
        principal: &Principal,
        started: StartedAction,
        ready: oneshot::Sender<CoreResult<ActionRun>>,
        shutdown: &mut broadcast::Receiver<()>,
    ) {
        let mut ready = Some(ready);
        let run_id = &started.run.run_id;
        let mut previous = None::<(String, bool)>;
        for (index, step) in started.steps.iter().enumerate() {
            if step.wait_for_previous {
                if let Some((operation_id, project_talk)) = &previous {
                    match self
                        .wait_for_action_turn(
                            run_id,
                            &started.run.project_id,
                            operation_id,
                            *project_talk,
                            shutdown,
                        )
                        .await
                    {
                        Ok(true) => {}
                        Ok(false) => return,
                        Err(error) => {
                            self.fail_action_run(run_id, &error).await;
                            return;
                        }
                    }
                }
            }
            if self.scheduler().is_draining().await
                || !matches!(
                    shutdown.try_recv(),
                    Err(broadcast::error::TryRecvError::Empty)
                )
            {
                if let Some(ready) = ready.take() {
                    let _ = ready.send(Err(CoreError::rejected(
                        RejectionCode::ServiceUnavailable,
                        "Daemon is shutting down",
                    )));
                }
                return;
            }
            let admitted = self
                .admit_operation_inner(
                    principal,
                    OperationAdmissionRequest {
                        client_request_id: format!("quest-{}", uuid::Uuid::new_v4()),
                        target: step.target.clone(),
                        input: PromptInputEnvelope::LiteralPrompt {
                            text: step.text.clone(),
                            attributed_context: Vec::new(),
                        },
                        expected_turn_id: None,
                        mentions: Vec::new(),
                        btw_mentions: Vec::new(),
                        artifact_mentions: Vec::new(),
                        attachment_ids: Vec::new(),
                    },
                    Some(ActionAdmission {
                        run_id,
                        project_id: &started.run.project_id,
                        step,
                        index,
                        last: index + 1 == started.steps.len(),
                    }),
                )
                .await;
            match admitted {
                Ok(ack) => {
                    previous = Some((
                        ack.operation_id,
                        matches!(step.target, DispatchTarget::ProjectTalk { .. }),
                    ));
                    let updated = self.publish_action_run(run_id).await;
                    if let Some(ready) = ready.take() {
                        let _ = ready.send(updated.and_then(|run| {
                            run.ok_or_else(|| {
                                CoreError::rejected(
                                    RejectionCode::NotFound,
                                    "Quest run was deleted",
                                )
                            })
                        }));
                    }
                }
                Err(error) => {
                    self.fail_action_run(run_id, &error).await;
                    if let Some(ready) = ready.take() {
                        let _ = ready.send(Err(error));
                    }
                    return;
                }
            }
        }
    }

    async fn wait_for_action_turn(
        &self,
        run_id: &str,
        project_id: &str,
        operation_id: &str,
        project_talk: bool,
        shutdown: &mut broadcast::Receiver<()>,
    ) -> CoreResult<bool> {
        let mut events = self.events_tx.subscribe();
        let project_seats =
            sqlx::query_scalar("SELECT seat_id FROM seat_instances WHERE project_id = ?")
                .bind(project_id)
                .fetch_all(self.store().pool());
        let seats: HashSet<String> = tokio::select! {
            biased;
            _ = shutdown.recv() => return Ok(false),
            rows = project_seats => rows.map_err(|error| CoreError::Storage(error.to_string()))?
                .into_iter().collect(),
        };
        loop {
            let check = async {
                if self.scheduler().is_draining().await {
                    return Ok(Some(false));
                }
                #[cfg(test)]
                self.action_wait_checks
                    .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                if !self
                    .store()
                    .project_action_run(run_id)
                    .await?
                    .is_some_and(|run| run.state == ActionRunState::Running)
                {
                    return Ok(Some(false));
                }
                match self
                    .store()
                    .project_action_turn_state(operation_id, project_talk)
                    .await?
                {
                    ActionTurnState::Completed => Ok(Some(true)),
                    ActionTurnState::Waiting => Ok(None),
                    ActionTurnState::Failed => Err(CoreError::rejected(
                        RejectionCode::Conflict,
                        "Previous quest turn failed or was interrupted",
                    )),
                }
            };
            tokio::select! {
                biased;
                _ = shutdown.recv() => return Ok(false),
                outcome = check => {
                    if let Some(ready) = outcome? { return Ok(ready); }
                }
            }
            let fallback = tokio::time::sleep(Duration::from_secs(5));
            tokio::pin!(fallback);
            loop {
                tokio::select! {
                    biased;
                    _ = shutdown.recv() => return Ok(false),
                    _ = &mut fallback => break,
                    event = events.recv() => match event {
                        Ok(event) if wakes_action_turn(&event, run_id, project_id, &seats) => break,
                        Ok(_) => {}
                        Err(broadcast::error::RecvError::Lagged(_)) => break,
                        Err(broadcast::error::RecvError::Closed) => return Ok(false),
                    }
                }
            }
        }
    }

    async fn fail_action_run(&self, run_id: &str, error: &CoreError) {
        if self.scheduler().is_draining().await {
            return;
        }
        match self.store().finish_project_action_run(run_id, None).await {
            Ok(Some(_)) => {
                tracing::warn!(run_id, code = ?error.to_wire_rejection().code, "Quest step failed");
                let _ = self.publish_action_run(run_id).await;
            }
            Ok(None) => {}
            Err(error) => tracing::error!(run_id, %error, "Could not persist quest failure"),
        }
    }

    pub(crate) fn project_actions_updated(&self, project_id: &str) {
        let _ = self.events_tx.send(DaemonEvent::ProjectActionsUpdated {
            daemon_epoch: self.daemon_epoch(),
            project_id: project_id.into(),
        });
    }

    async fn publish_action_run(&self, run_id: &str) -> CoreResult<Option<ActionRun>> {
        let _guard = self.action_publication.lock().await;
        let run = self.store().project_action_run(run_id).await?;
        if let Some(run) = &run {
            let _ = self.events_tx.send(DaemonEvent::ProjectActionRunUpdated {
                daemon_epoch: self.daemon_epoch(),
                run: run.clone(),
            });
        }
        Ok(run)
    }
}

fn wakes_action_turn(
    event: &DaemonEvent,
    run_id: &str,
    project_id: &str,
    seats: &HashSet<String>,
) -> bool {
    use acr_core::activity::ActivityKind;

    match event {
        DaemonEvent::ActivityLogged { entry, .. } => {
            matches!(
                entry.kind,
                ActivityKind::TurnStarted | ActivityKind::TurnCompleted
            ) && entry.project_id.as_deref() == Some(project_id)
        }
        DaemonEvent::SeatRuntimeUpdated { seat_id, .. }
        | DaemonEvent::PromptQueueUpdated { seat_id, .. } => seats.contains(seat_id),
        DaemonEvent::AgentMessageSent { to_seat_id, .. } => seats.contains(to_seat_id),
        DaemonEvent::CausalChainUpdated { chain, .. } => chain.project_id == project_id,
        DaemonEvent::ProjectActionRunUpdated { run, .. } => run.run_id == run_id,
        DaemonEvent::DaemonDraining => true,
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::atomic::Ordering;

    #[tokio::test]
    async fn quiet_quest_wait_skips_store_queries_and_turn_event_sends_next_step() {
        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = DaemonHandle::bootstrap(config).await.unwrap();
        let epoch = daemon.daemon_epoch();
        let project_id = "proj-starter-guild";
        let action = daemon.save_project_action(&Principal::Desktop, serde_json::from_value(json!({
            "projectId":project_id, "name":"Wait", "icon":null, "inputs":[],
            "steps":[
                {"target":{"kind":"seat","seatId":"seat-gpt-lead"},"text":"First","waitForPrevious":false},
                {"target":{"kind":"lead"},"text":"Second","waitForPrevious":true}
            ]
        })).unwrap(), epoch).await.unwrap();
        let mut events = daemon.subscribe_events();
        let run = daemon
            .run_project_action(
                &Principal::Desktop,
                RunProjectAction {
                    id: action.id,
                    inputs: Default::default(),
                },
                epoch,
            )
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            while daemon.action_wait_checks.load(Ordering::Relaxed) == 0 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
        daemon
            .events_tx
            .send(DaemonEvent::PromptQueueUpdated {
                daemon_epoch: epoch,
                seat_id: "other-project-seat".into(),
                prompts: vec![],
            })
            .unwrap();
        tokio::time::sleep(Duration::from_millis(350)).await;
        assert_eq!(daemon.action_wait_checks.load(Ordering::Relaxed), 1);
        sqlx::query("UPDATE operations SET state = 'completed' WHERE op_id = ?")
            .bind(&run.operation_ids[0])
            .execute(daemon.store().pool())
            .await
            .unwrap();
        daemon
            .events_tx
            .send(DaemonEvent::PromptQueueUpdated {
                daemon_epoch: epoch,
                seat_id: "seat-gpt-lead".into(),
                prompts: vec![],
            })
            .unwrap();
        let finished = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if let DaemonEvent::ProjectActionRunUpdated { run: updated, .. } =
                    events.recv().await.unwrap()
                {
                    if updated.run_id == run.run_id && updated.state == ActionRunState::Succeeded {
                        return updated;
                    }
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(finished.steps_sent, 2);
        daemon.graceful_shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn remote_pc_desktop_only_scope_can_manage_and_run_project_quests() {
        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = DaemonHandle::bootstrap(config).await.unwrap();
        let epoch = daemon.daemon_epoch();
        let project_id = "proj-starter-guild";
        let scopes = vec![acr_core::policy::COMPANION_DESKTOP_SCOPE.to_string()];
        daemon
            .store()
            .enroll_device(&"dev-remote-pc".into(), "Remote PC", &scopes)
            .await
            .unwrap();
        let remote_pc = Principal::RemoteDevice {
            device_id: "dev-remote-pc".into(),
            scopes,
        };

        let action = daemon
            .save_project_action(
                &remote_pc,
                serde_json::from_value(json!({
                    "projectId": project_id,
                    "name": "Remote Quest",
                    "icon": null,
                    "inputs": [],
                    "steps": [
                        {"target": {"kind": "seat", "seatId": "seat-gpt-lead"}, "text": "Hello", "waitForPrevious": false}
                    ]
                }))
                .unwrap(),
                epoch,
            )
            .await
            .unwrap();

        let listed = daemon
            .list_project_actions(&remote_pc, project_id)
            .await
            .unwrap();
        assert!(listed.iter().any(|item| item.id == action.id));

        let run = daemon
            .run_project_action(
                &remote_pc,
                RunProjectAction {
                    id: action.id.clone(),
                    inputs: Default::default(),
                },
                epoch,
            )
            .await
            .unwrap();
        let runs = daemon
            .list_project_action_runs(
                &remote_pc,
                ProjectActionRunsQuery {
                    action_id: action.id.clone(),
                    limit: Some(10),
                    cursor: None,
                },
            )
            .await
            .unwrap();
        assert!(runs.items.iter().any(|item| item.run_id == run.run_id));

        daemon
            .stop_project_action_run(&remote_pc, &run.run_id, epoch)
            .await
            .unwrap();
        daemon
            .delete_project_action(&remote_pc, &action.id, epoch)
            .await
            .unwrap();
        daemon.graceful_shutdown().await.unwrap();
    }
}
