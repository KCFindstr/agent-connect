//! Capture the provider branch while the source is idle. Never send a model prompt here.
use super::*;
use acr_core::domain::{SeatInstance, TrustProfile};
use acr_core::sqlite::seats::SeatForkOrigin;

pub(super) fn binding(fork: SeatForkOrigin, cwd: &str) -> ResumeBinding {
    // A Claude checkpoint needs --resume-session-at. Codex and ACP already have a child.
    let claude = fork.resume_at.is_some();
    ResumeBinding {
        harness_session_id: if claude {
            fork.source_session
        } else {
            fork.fork_id.clone()
        },
        canonical_cwd: if claude {
            fork.canonical_cwd
        } else {
            cwd.to_owned()
        },
        trust_profile: fork.trust_profile,
        fork_session: claude,
        claude_fork: fork.resume_at.map(|id| acr_drivers::protocol::ClaudeFork {
            resume_at: Some(id),
            session_id: fork.fork_id,
        }),
    }
}

fn conflict(message: &str) -> CoreError {
    CoreError::rejected(RejectionCode::Conflict, message)
}

impl RuntimeManager {
    pub(crate) async fn prepare_fork(
        &self,
        source: &SeatInstance,
        target: &acr_core::ids::ProjectId,
    ) -> CoreResult<Option<SeatForkOrigin>> {
        let id = &source.seat_id;
        let (session, cwd, trust, mut checkpoint) =
            if let Some((session, cwd, trust)) = self.store.load_latest_resume_tuple(id).await? {
                (session, cwd, trust, None)
            } else if let Some(previous) = self.store.load_seat_fork_origin(id).await? {
                let session = if previous.resume_at.is_some() {
                    previous.source_session
                } else {
                    previous.fork_id
                };
                (
                    session,
                    previous.canonical_cwd,
                    previous.trust_profile,
                    previous.resume_at,
                )
            } else {
                return Ok(None);
            };
        if source.harness == HarnessKind::ClaudeCode {
            if let Some(rewind) = self.store.pending_claude_rewind(id).await? {
                if rewind.source_session == session {
                    match rewind.resume_at {
                        Some(anchor) => checkpoint = Some(anchor),
                        None => return Ok(None),
                    }
                }
            }
        }
        let project = self.store.get_project(target).await?;
        if trust != source.trust_profile
            || trust
                != launch_trust(
                    TrustProfile::UserTrusted,
                    project.repo_trust_hash.as_deref(),
                )
        {
            return Err(conflict(
                "Project trust differs. Use Copy as new to start fresh.",
            ));
        }
        let driver = self
            .drivers
            .read()
            .await
            .get(source.harness)
            .ok_or_else(|| conflict("The source CLI is unavailable."))?;
        if source.harness == HarnessKind::ClaudeCode {
            // The CLI does not persist --fork-session on an initialize-only connection.
            // Anchor it now so messages sent later in the parent cannot leak into this fork.
            let point = match checkpoint {
                Some(point) => point,
                None => driver.fork_checkpoint(&session).await.ok_or_else(|| {
                    conflict("Claude history is unavailable. Retry or start a new agent.")
                })?,
            };
            return Ok(Some(SeatForkOrigin {
                source_session: session,
                canonical_cwd: cwd,
                trust_profile: trust,
                resume_at: Some(point),
                fork_id: Uuid::new_v4().to_string(),
            }));
        }
        let folder = if let Some(path) = project.repo_path.as_deref() {
            let path = std::path::Path::new(path);
            crate::workspaces::verify_shared_folder(path)?;
            if trust == TrustProfile::UserTrusted {
                let identity = crate::workspaces::project_directory_identity(path)?;
                if !self
                    .store
                    .verify_project_trust_identity(&project, &identity)
                    .await?
                {
                    return Err(conflict("The destination folder needs review."));
                }
            }
            path.to_string_lossy().into_owned()
        } else {
            self.worktrees
                .ensure_app_folder(target)
                .await?
                .to_string_lossy()
                .into_owned()
        };
        // This is a control-only connection. No turn, tools, writer lease or dispatch slot.
        let connection = format!("fork-{}", Uuid::new_v4().simple());
        let request = DriverLaunchRequest {
            connection_id: connection.clone(),
            seat_id: id.clone(),
            harness: source.harness,
            daemon_epoch: self.store.daemon_epoch(),
            conn_gen: self.next_conn_gen.fetch_add(1, Ordering::SeqCst),
            canonical_cwd: folder.clone(),
            model_slug: source.model_slug.clone(),
            effort: source.effort.clone(),
            approval_mode: acr_core::domain::ApprovalMode::Manual,
            autonomy_mode: source.autonomy_mode,
            collaboration_mode: project.collaboration_mode,
            trust_profile: trust,
            resume_binding: Some(ResumeBinding {
                claude_fork: None,
                harness_session_id: session.clone(),
                canonical_cwd: cwd,
                trust_profile: trust,
                fork_session: true,
            }),
            mcp_config_path: None,
            world_skill_dir: None,
            port_base: self.allocate_seat_port_base(id).await?,
            env_allowlist: BTreeMap::new(),
        };
        let plan = driver.prepare_launch(request).await?;
        let (child, _channels) = driver.spawn_session(plan).await?;
        let child_id = child
            .fence()
            .harness_session_id
            .clone()
            .filter(|sid| !child.fork_fell_back() && !sid.is_empty() && sid != &session);
        let proof = child.kill_process_tree().await?;
        if !proof.verified_dead || proof.connection_id != connection {
            return Err(conflict("Could not close the native fork connection."));
        }
        let fork_id = child_id.ok_or_else(|| {
            conflict("The CLI did not create a separate conversation. Retry or start a new agent.")
        })?;
        Ok(Some(SeatForkOrigin {
            source_session: session,
            canonical_cwd: folder,
            trust_profile: trust,
            resume_at: None,
            fork_id,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use acr_core::sqlite::review::{ClaudeRewindResume, RewindTarget};
    use acr_drivers::fake::FakeDriver;

    #[tokio::test]
    async fn prepare_fork_respects_pending_claude_rewind_anchor_and_session_start() {
        let dir = std::env::temp_dir().join(format!("acr-fork-rewind-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let store = SqliteStore::open(&dir.join("guild.db"), true)
            .await
            .unwrap();
        store.seed_starter_campus_if_empty().await.unwrap();
        let (events_tx, _) = broadcast::channel(64);
        let worktrees = Arc::new(
            crate::worktree::WorktreeManager::new(dir.join("worktrees"), dir.join("workspaces"))
                .unwrap(),
        );
        let runtime = RuntimeManager::new(store.clone(), events_tx, worktrees);
        runtime
            .register_driver(Arc::new(FakeDriver::new(HarnessKind::ClaudeCode)))
            .await
            .unwrap();

        let seat_id: SeatId = "seat-claude-lead".into();
        let source_session = "11111111-2222-3333-4444-555555555555";
        let anchor_uuid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
        let now = Utc::now();
        sqlx::query(
            "INSERT INTO harness_sessions
             (connection_id, seat_id, harness, cli_version, schema_hash, harness_session_id,
              canonical_cwd, trust_profile, daemon_epoch, conn_gen, created_at, created_at_ms)
             VALUES ('conn-1', ?, 'claude_code', '1.0.0', 'hash', ?, '/tmp/repo', 'untrusted', 1, 1, ?, ?)",
        )
        .bind(&seat_id)
        .bind(source_session)
        .bind(now.to_rfc3339())
        .bind(now.timestamp_millis())
        .execute(store.pool())
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO causal_roots (root_id, created_at, created_at_ms) VALUES ('root-1', ?, ?)",
        )
        .bind(now.to_rfc3339())
        .bind(now.timestamp_millis())
        .execute(store.pool())
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO operations
             (op_id, seat_id, principal_id, client_request_id, request_digest, root_causal_id,
              kind, state, harness_session_id, harness_turn_id, daemon_epoch, created_at, created_at_ms, started_at_ms)
             VALUES ('op-1', ?, 'desktop', 'req-1', 'digest', 'root-1',
                     'user_prompt', 'completed', ?, 'turn-1', 1, ?, ?, ?)",
        )
        .bind(&seat_id)
        .bind(source_session)
        .bind(now.to_rfc3339())
        .bind(now.timestamp_millis())
        .bind(now.timestamp_millis())
        .execute(store.pool())
        .await
        .unwrap();

        let target = RewindTarget {
            operation_id: "op-1".into(),
            turn_id: "turn-1".into(),
            session_id: source_session.into(),
            started_at: now,
            prompt: "hello".into(),
            checkpoint: None,
        };
        let source = store.get_seat(&seat_id).await.unwrap();
        let project_id = source.project_id.clone();

        // Pending rewind to a specific anchor UUID must anchor the fork there (never scanning past it).
        store
            .record_rewind(
                &seat_id,
                &target,
                true,
                Some(&ClaudeRewindResume {
                    source_session: source_session.into(),
                    resume_at: Some(anchor_uuid.into()),
                    fork_id: Uuid::new_v4().to_string(),
                }),
            )
            .await
            .unwrap();
        let anchored = runtime
            .prepare_fork(&source, &project_id)
            .await
            .unwrap()
            .expect("anchored rewind should produce a fork origin");
        assert_eq!(anchored.source_session, source_session);
        assert_eq!(anchored.resume_at.as_deref(), Some(anchor_uuid));

        // Pending rewind to SessionStart (resume_at = None) must produce a clean zero-turn fork (None).
        store
            .record_rewind(
                &seat_id,
                &target,
                true,
                Some(&ClaudeRewindResume {
                    source_session: source_session.into(),
                    resume_at: None,
                    fork_id: Uuid::new_v4().to_string(),
                }),
            )
            .await
            .unwrap();
        let session_start = runtime.prepare_fork(&source, &project_id).await.unwrap();
        assert!(session_start.is_none());

        drop(runtime);
        drop(store);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
