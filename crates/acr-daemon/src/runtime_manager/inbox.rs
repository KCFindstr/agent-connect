use super::quota::UsageLimit;
use super::*;
use acr_core::domain::{AutonomyMode, ProjectPod, SeatLifecycleState};
use acr_core::inbox::{quote_inbox, ChainWaitReason};
use acr_core::sqlite::inbox::{DeliveryWindow, InboxSeat, WakeAdmission};

pub(super) struct InboxLaunchRetry {
    pub(super) retry_at: chrono::DateTime<Utc>,
    consecutive_failures: u32,
}

/// What keeps a message to a seat waiting, for the receipt its sender gets.
pub(crate) struct PeerMessageWait {
    /// `None` when nothing known holds the message back.
    pub(crate) reason: Option<ChainWaitReason>,
    pub(crate) detail: Option<&'static str>,
    pub(crate) usage_limit: Option<UsageLimit>,
}

/// What holds back a message to this seat, apart from its CLI and the pace of wakes. A message
/// held as `NextTurn` never wakes the seat, and the second value says why.
fn inbox_hold(
    seat: &SeatInstance,
    project: &ProjectPod,
    busy: bool,
) -> Option<(ChainWaitReason, Option<&'static str>)> {
    use ChainWaitReason::*;

    let untrusted = project
        .repo_path
        .as_deref()
        .is_some_and(|path| !path.is_empty())
        && !project
            .repo_trust_hash
            .as_deref()
            .is_some_and(acr_core::management::is_workspace_review_hash);
    if seat.lifecycle_state == SeatLifecycleState::Retired {
        Some((NextTurn, Some("retired")))
    } else if seat.autonomy_mode == AutonomyMode::Silent {
        Some((NextTurn, Some("silent")))
    } else if project.orphaned_at.is_some() {
        Some((NextTurn, Some("project_orphaned")))
    } else if untrusted {
        Some((NextTurn, Some("project_untrusted")))
    } else if busy {
        Some((Busy, None))
    } else if seat.user_paused {
        Some((Stopped, None))
    } else if seat.user_asleep {
        Some((Asleep, None))
    } else if !project.agent_wakes {
        Some((WakesOff, None))
    } else {
        None
    }
}

impl RuntimeManager {
    /// What keeps a message that was just stored for this seat waiting, as far as the app already
    /// knows. It neither probes the CLI nor delivers anything.
    pub(crate) async fn peer_message_wait(
        &self,
        seat: &SeatInstance,
    ) -> CoreResult<PeerMessageWait> {
        let project = self.store.get_project(&seat.project_id).await?;
        let busy = self
            .store
            .inbox_seats()
            .await?
            .iter()
            .any(|waiting| waiting.seat_id == seat.seat_id && waiting.busy);
        let usage_limit = self.usage_limit(&seat.seat_id).await;
        let (reason, detail) = match inbox_hold(seat, &project, busy) {
            // Prompts that wait for the limit themselves also make a seat busy.
            Some((ChainWaitReason::Busy, _))
                if usage_limit.is_some() && !self.has_active_operation(&seat.seat_id).await =>
            {
                (Some(ChainWaitReason::CliLimit), None)
            }
            Some((reason, detail)) => (Some(reason), detail),
            None => {
                let auth = self.seat_auth_state(&seat.seat_id).await;
                let wait = self.known_cli_wait(seat, &auth, Utc::now()).await;
                (wait.map(|(reason, _)| reason), None)
            }
        };
        Ok(PeerMessageWait {
            reason,
            detail,
            usage_limit,
        })
    }

    async fn has_active_operation(&self, seat_id: &str) -> bool {
        let seats = self.seats.read().await;
        seats
            .get(seat_id)
            .is_some_and(|runtime| runtime.active_operation.is_some())
    }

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
            &self.store,
            &self.events_tx,
            &self.store.inbox_updates().await?,
        )
        .await;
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
        let driver = self.drivers.read().await.get(seat.harness);
        let hold = inbox_hold(&seat, &project, candidate.busy);
        let (reason, next, detail) = if let Some((Busy, _)) = hold {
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
        } else if let Some((reason, detail)) = hold {
            (reason, None, detail)
        } else if wake_at > now {
            (Debounce, Some(wake_at), None)
        } else if let Some((reason, next)) = self.cli_wait(&seat, driver, window.now).await {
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

    pub(super) async fn back_off_wake_launch(&self, op: &OperationRecord) {
        if !matches!(
            op.kind,
            OperationKind::AgentWake | OperationKind::ScheduledWake | OperationKind::QuotaResume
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
        let max_backoff_secs = self
            .auto_wake_max_backoff_secs
            .load(Ordering::Relaxed)
            .clamp(60, 1800);
        retry.retry_at = now
            + Duration::seconds(
                (5_i64 << retry.consecutive_failures.min(9)).min(max_backoff_secs),
            );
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
