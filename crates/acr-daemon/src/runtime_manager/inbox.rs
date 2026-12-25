use super::*;
use acr_core::domain::{AutonomyMode, SeatLifecycleState};
use acr_core::harness_health::{HarnessAuth, HarnessHealth, HarnessInstallState};
use acr_core::inbox::{quote_inbox, ChainWaitReason};
use acr_core::sqlite::inbox::{DeliveryWindow, InboxSeat, WakeAdmission};

#[derive(Default)]
pub(super) struct InboxReadiness {
    ready: Option<bool>,
    pub(super) checking: bool,
    failures: u32,
    pub(super) next_probe: Option<chrono::DateTime<Utc>>,
}

pub(super) struct InboxLaunchRetry {
    retry_at: chrono::DateTime<Utc>,
    consecutive_failures: u32,
}

impl InboxReadiness {
    pub(super) fn turn_succeeded(&mut self) {
        self.ready = Some(true);
    }
}

impl RuntimeManager {
    pub(super) async fn sweep_inbox(self: &Arc<Self>) -> CoreResult<Option<i64>> {
        let seats = self.store.inbox_seats().await?;
        let now = Utc::now();
        let mut next = None;
        if !seats.is_empty() {
            let settings = self.store.load_guild_settings().await?;
            let window = DeliveryWindow {
                now,
                debounce_seconds: settings.wake_debounce_seconds,
            };
            for candidate in seats {
                if let Some(at) = self
                    .sweep_inbox_seat(candidate, window, &settings.locale)
                    .await?
                {
                    next = Some(next.map_or(at, |old: i64| old.min(at)));
                }
            }
        }
        crate::chains::broadcast_inbox(
            &self.events_tx,
            self.store.daemon_epoch(),
            &self.store.inbox_updates().await?,
        );
        for chain in self.store.chain_updates(now).await? {
            let _ = self.events_tx.send(DaemonEvent::CausalChainUpdated {
                daemon_epoch: self.store.daemon_epoch(),
                chain,
            });
        }
        for (root_id, project_id, turns) in self.store.take_chain_milestones().await? {
            let _ = self.events_tx.send(DaemonEvent::CausalChainLong {
                daemon_epoch: self.store.daemon_epoch(),
                root_id,
                project_id,
                turns,
            });
        }
        Ok(next)
    }

    async fn sweep_inbox_seat(
        self: &Arc<Self>,
        candidate: InboxSeat,
        window: DeliveryWindow,
        locale: &str,
    ) -> CoreResult<Option<i64>> {
        use ChainWaitReason::*;

        let seat = self.store.get_seat(&candidate.seat_id).await?;
        let project = self.store.get_project(&candidate.project_id).await?;
        let window = DeliveryWindow {
            debounce_seconds: project
                .wake_debounce_seconds
                .unwrap_or(window.debounce_seconds),
            ..window
        };
        let now = window.now.timestamp_millis();
        let wake_at = window.ready_at(candidate.oldest_ms, None);
        let next_turn = if seat.lifecycle_state == SeatLifecycleState::Retired {
            Some("retired")
        } else if seat.autonomy_mode == AutonomyMode::Silent {
            Some("silent")
        } else if project.orphaned_at.is_some() {
            Some("project_orphaned")
        } else if project
            .repo_path
            .as_deref()
            .is_some_and(|path| !path.is_empty())
            && !project
                .repo_trust_hash
                .as_deref()
                .is_some_and(acr_core::management::is_workspace_review_hash)
        {
            Some("project_untrusted")
        } else {
            None
        };
        let driver = self.drivers.read().await.get(seat.harness);
        let (reason, next, detail) = if let Some(detail) = next_turn {
            (NextTurn, None, Some(detail))
        } else if candidate.busy {
            let mut reason = (Busy, None, None);
            if let (Some(oldest), Some(driver)) = (candidate.steer_oldest_ms, &driver) {
                if driver.manifest().capabilities.supports_turn_steer {
                    let at = window.ready_at(oldest, candidate.last_steer_ms);
                    if at > now {
                        reason = (Debounce, Some(at), None);
                    } else {
                        self.steer_inbox(&seat.seat_id, window, locale).await?;
                    }
                }
            }
            reason
        } else if seat.user_paused {
            (Stopped, None, None)
        } else if seat.user_asleep {
            (Asleep, None, None)
        } else if !project.agent_wakes {
            (WakesOff, None, None)
        } else if wake_at > now {
            (Debounce, Some(wake_at), None)
        } else if let Some((reason, next)) = self.inbox_cli_wait(&seat, driver, window.now).await {
            (reason, next, None)
        } else {
            match self.store.enqueue_inbox_wake(&seat.seat_id, window).await? {
                WakeAdmission::Rate(at) => (Rate, Some(at), None),
                WakeAdmission::Unavailable | WakeAdmission::Expired => (Busy, None, None),
                WakeAdmission::Queued => {
                    self.notify_dispatch();
                    (Busy, None, None)
                }
            }
        };
        if self
            .store
            .inbox_wait(&seat.seat_id, reason, next, detail)
            .await?
        {
            let code = detail.map(str::to_owned).unwrap_or_else(|| {
                serde_json::to_value(reason)
                    .ok()
                    .and_then(|v| v.as_str().map(str::to_owned))
                    .unwrap_or_default()
            });
            record_and_broadcast_activity(
                &self.store,
                &self.events_tx,
                ActivityKind::AgentWakeWaiting,
                Some(&project.id),
                Some(&seat.seat_id),
                "Agent wake waiting",
                Some(code),
            )
            .await;
        }
        Ok(next)
    }

    async fn steer_inbox(
        &self,
        seat: &str,
        window: DeliveryWindow,
        locale: &str,
    ) -> CoreResult<()> {
        let live = self.live_sessions.read().await.get(seat).map(|handle| {
            (
                handle.session.clone(),
                handle.fence.clone(),
                handle.active_turn_id.clone(),
                handle.steer_inflight.clone(),
            )
        });
        let Some((session, fence, active, inflight)) = live else {
            return Ok(());
        };
        let Ok(guard) = inflight.try_lock_owned() else {
            return Ok(());
        };
        let Some(turn) = active.read().await.clone() else {
            return Ok(());
        };
        let items = self.store.claim_inbox_steer(&fence, &turn, window).await?;
        if items.is_empty() {
            return Ok(());
        }
        let request = DriverRequest::SteerTurn {
            client_request_id: format!("inbox-{}", items[0].id),
            expected_turn_id: turn,
            input_text: quote_inbox(&items, locale),
            attributed_context: None,
            target_thread: ThreadScope::Lead,
            child_handle: None,
        };
        let store = self.store.clone();
        let notify = self.dispatch_notifier();
        tokio::spawn(async move {
            let _guard = guard;
            let outcome = tokio::time::timeout(
                std::time::Duration::from_secs(5),
                session.send_fenced(&fence, request),
            )
            .await;
            let (rejected, reason) = match outcome {
                Ok(Ok(())) => return,
                Ok(Err(
                    DriverError::StaleTurn { .. }
                    | DriverError::FenceMismatch(_)
                    | DriverError::Unsupported(_),
                )) => (true, "steer_not_accepted"),
                _ => (false, "steer_indeterminate"),
            };
            if let Err(error) = store.settle_peer_delivery(&items, rejected, reason).await {
                tracing::warn!(%error, "could not settle peer steer");
            }
            notify.notify_one();
        });
        Ok(())
    }

    pub(super) async fn inbox_cli_wait(
        self: &Arc<Self>,
        seat: &SeatInstance,
        driver: Option<Arc<dyn AgentDriver>>,
        now: chrono::DateTime<Utc>,
    ) -> Option<(ChainWaitReason, Option<i64>)> {
        let Some(driver) = driver else {
            return Some((ChainWaitReason::CliNotReady, None));
        };
        let auth = self.seat_auth_state(&seat.seat_id).await;
        let limit = match &auth {
            AuthState::RateLimited { bucket, reset_at }
            | AuthState::QuotaExhausted { bucket, reset_at } => {
                if bucket.starts_with("model/") {
                    let health = self.provider_smart_health.read().await;
                    let model = health
                        .get(&seat.harness)
                        .and_then(|health| health.quota_model(&seat.model_slug))
                        .or_else(|| {
                            (!seat.model_slug.is_empty()).then_some(seat.model_slug.as_str())
                        });
                    if model.is_some()
                        && !acr_core::harness_health::quota_bucket_applies(bucket, model)
                    {
                        return None;
                    }
                }
                if reset_at.is_some_and(|at| at <= now) {
                    return None;
                }
                if let Some(at) = reset_at {
                    return Some((ChainWaitReason::CliLimit, Some(at.timestamp_millis())));
                }
                true
            }
            _ => false,
        };
        if let Some(retry) = self.inbox_launch_retry.lock().await.get(&seat.seat_id) {
            if retry.retry_at > now {
                return Some((
                    ChainWaitReason::CliNotReady,
                    Some(retry.retry_at.timestamp_millis()),
                ));
            }
        }
        let mut states = self.inbox_readiness.lock().await;
        let probe = states.entry(seat.harness).or_default();
        if !limit
            && !matches!(auth, AuthState::Expired { .. })
            && probe.ready.unwrap_or(auth == AuthState::Ok)
        {
            return None;
        }
        if !probe.checking && probe.next_probe.is_none_or(|at| at <= now) {
            probe.checking = true;
            let manager = Arc::downgrade(self);
            tokio::spawn(async move {
                let health = driver.probe_health().await;
                if let Some(manager) = manager.upgrade() {
                    manager.update_inbox_readiness(&health).await;
                }
            });
        }
        Some((
            if limit {
                ChainWaitReason::CliLimit
            } else {
                ChainWaitReason::CliNotReady
            },
            probe
                .next_probe
                .filter(|at| *at > now)
                .map(|at| at.timestamp_millis()),
        ))
    }

    pub(super) async fn is_inbox_probe_pending(&self, harness: HarnessKind) -> bool {
        let states = self.inbox_readiness.lock().await;
        states
            .get(&harness)
            .is_some_and(|probe| probe.checking && probe.ready.is_none())
    }

    pub(super) async fn back_off_wake_launch(&self, op: &OperationRecord) {
        if !matches!(
            op.kind,
            OperationKind::AgentWake | OperationKind::ScheduledWake
        ) {
            return;
        }
        let now = Utc::now();
        let mut retries = self.inbox_launch_retry.lock().await;
        let retry = retries
            .entry(op.seat_id.clone())
            .or_insert(InboxLaunchRetry {
                retry_at: now,
                consecutive_failures: 0,
            });
        retry.consecutive_failures = retry.consecutive_failures.saturating_add(1);
        retry.retry_at =
            now + Duration::seconds((5_i64 << retry.consecutive_failures.min(6)).min(240));
    }

    pub async fn update_inbox_readiness(&self, health: &HarnessHealth) {
        self.provider_smart_health
            .write()
            .await
            .insert(health.harness, health.clone());
        let now = Utc::now();
        let ready = matches!(
            health.state,
            HarnessInstallState::Ready
                | HarnessInstallState::UntestedVersion
                | HarnessInstallState::Outdated
        ) && health.auth != HarnessAuth::SignedOut;
        {
            let mut states = self.inbox_readiness.lock().await;
            let probe = states.entry(health.harness).or_default();
            probe.ready = Some(ready);
            probe.checking = false;
            probe.failures = if ready {
                0
            } else {
                probe.failures.saturating_add(1)
            };
            probe.next_probe =
                Some(now + chrono::Duration::seconds((15_i64 << probe.failures.min(4)).min(240)));
        }
        let seats = self.store.list_seats().await.unwrap_or_default();
        for seat in seats.iter().filter(|seat| seat.harness == health.harness) {
            let current = self.seat_auth_state(&seat.seat_id).await;
            if let Some(next) = crate::harness_health::auth_after_probe(
                &current,
                health,
                health.quota_model(&seat.model_slug),
            ) {
                self.reflect_auth_state(&seat.seat_id, &next).await;
            }
        }
        self.notify_dispatch();
    }

    pub(super) async fn note_agent_wake_started(&self, seat: &SeatInstance, op: &OperationRecord) {
        record_and_broadcast_activity(
            &self.store,
            &self.events_tx,
            ActivityKind::AgentWakeStarted,
            Some(&seat.project_id),
            Some(&seat.seat_id),
            "Agent wake started",
            activity_turn_detail(op.summary.as_deref()),
        )
        .await;
        self.notify_dispatch();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use acr_core::inbox::{ChainQuery, InboxKind};

    #[tokio::test]
    async fn queued_peer_work_resumes_at_the_reported_quota_reset() {
        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = crate::DaemonHandle::bootstrap(config).await.unwrap();
        let runtime = daemon.runtime();
        runtime.register_default_fake_drivers().await.unwrap();
        let project = "proj-starter-guild".to_string();
        let target = "seat-gpt-lead".to_string();
        sqlx::query("UPDATE projects SET repo_trust_hash = ? WHERE id = ?")
            .bind(format!("acr-be4:{}", "0".repeat(64)))
            .bind(&project)
            .execute(daemon.db_pool())
            .await
            .unwrap();
        daemon
            .store()
            .post_inbox_board_message(
                &Principal::Desktop,
                &project,
                "Guild Master",
                "Review the fixture",
                std::slice::from_ref(&target),
                InboxKind::Mention,
            )
            .await
            .unwrap()
            .unwrap();

        let now = Utc::now();
        let reset = now + Duration::seconds(90);
        runtime
            .reflect_auth_state(
                &target,
                &AuthState::QuotaExhausted {
                    bucket: "primary".into(),
                    reset_at: Some(reset),
                },
            )
            .await;
        let candidate = daemon.store().inbox_seats().await.unwrap().pop().unwrap();
        let next = runtime
            .sweep_inbox_seat(
                candidate,
                DeliveryWindow {
                    now,
                    debounce_seconds: 0,
                },
                "en",
            )
            .await
            .unwrap();
        assert_eq!(next, Some(reset.timestamp_millis()));
        let page = daemon
            .list_causal_chains(&Principal::Desktop, &ChainQuery::default())
            .await
            .unwrap();
        assert_eq!(page.items[0].queue[0].reason, ChainWaitReason::CliLimit);
        assert!(daemon
            .store()
            .claim_next_queued_operation()
            .await
            .unwrap()
            .is_none());

        let candidate = daemon.store().inbox_seats().await.unwrap().pop().unwrap();
        runtime
            .sweep_inbox_seat(
                candidate,
                DeliveryWindow {
                    now: reset,
                    debounce_seconds: 0,
                },
                "en",
            )
            .await
            .unwrap();
        let (op, _) = daemon
            .store()
            .claim_next_queued_operation()
            .await
            .unwrap()
            .unwrap();
        assert_eq!(op.kind, OperationKind::AgentWake);
        assert_eq!(op.seat_id, target);
        daemon.graceful_shutdown().await.unwrap();
    }
}
