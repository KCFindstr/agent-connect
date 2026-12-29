//! Project-Scoped Whiteboard, Native Projection Isolation, Optimistic Quest Cards,
//! Immutable Artifacts (§3.5, §6.3, §6.5, P1-8, P1-9).

use chrono::Utc;
use sqlx::{Row, SqliteConnection};
use uuid::Uuid;

use crate::error::{CoreError, CoreResult, RejectionCode};
use crate::ids::{ProjectId, RootCausalId, SeatId, TaskId};
use crate::inbox::InboxKind;
use crate::policy::Principal;
use crate::whiteboard::{
    ArtifactProvenance, ArtifactVersion, GuildBoardDeltaPage, UpdateWhiteboardTaskRequest,
    WhiteboardArtifact, WhiteboardChannel, WhiteboardPost, WhiteboardTask, WhiteboardTaskStatus,
};

use super::{enum_str, parse_enum, parse_rfc3339, SqliteStore};

/// Quests assigned to a seat (bound once) in its project that are not done and that it has not
/// seen as they are now: newly assigned, edited or reopened.
macro_rules! unseen_tasks_sql {
    () => {
        "FROM whiteboard_tasks t
         JOIN seat_instances s ON s.seat_id = t.claimed_by_seat_id AND s.project_id = t.project_id
         WHERE s.seat_id = ? AND t.assignee_seen_version < t.version
           AND t.status NOT IN ('done', 'archived')"
    };
}

impl SqliteStore {
    /// Posts a message strictly on the `[Guild]` channel allocating monotonic per-project `seq`.
    pub async fn post_guild_message(
        &self,
        project_id: &ProjectId,
        author_seat_id: Option<&SeatId>,
        author_label: &str,
        content_md: &str,
        mention_seat_ids: &[SeatId],
        root_causal_id: Option<&RootCausalId>,
    ) -> CoreResult<WhiteboardPost> {
        self.post_guild_message_authorized(
            &Principal::Desktop,
            project_id,
            author_seat_id,
            author_label,
            content_md,
            mention_seat_ids,
            root_causal_id,
        )
        .await
    }

    /// Posts a `[Guild]` message verifying remote grant/scope INSIDE the write transaction (P0-07).
    #[allow(clippy::too_many_arguments)]
    pub async fn post_guild_message_authorized(
        &self,
        principal: &Principal,
        project_id: &ProjectId,
        author_seat_id: Option<&SeatId>,
        author_label: &str,
        content_md: &str,
        mention_seat_ids: &[SeatId],
        root_causal_id: Option<&RootCausalId>,
    ) -> CoreResult<WhiteboardPost> {
        self.write_guild_post(
            principal,
            project_id,
            author_seat_id,
            author_label,
            content_md,
            mention_seat_ids,
            root_causal_id,
            None,
        )
        .await?
        .map(|(post, _)| post)
        .ok_or_else(|| CoreError::Storage("whiteboard post was not written".into()))
    }

    /// Post and queue a delivery inside the same writer transaction.
    #[allow(clippy::too_many_arguments)]
    pub async fn post_inbox_board_message(
        &self,
        principal: &Principal,
        project_id: &ProjectId,
        author_label: &str,
        content: &str,
        targets: &[SeatId],
        kind: InboxKind,
    ) -> CoreResult<Option<(WhiteboardPost, Vec<crate::inbox::InboxItem>)>> {
        let sender = if let Principal::SeatMcp { seat_id, .. } = principal {
            Some(seat_id)
        } else {
            None
        };
        self.write_guild_post(
            principal,
            project_id,
            sender,
            author_label,
            content,
            targets,
            None,
            Some(kind),
        )
        .await
    }

    /// A peer message from a seat to a seat of another project (only when the Guild does not scope
    /// agents to projects; the caller checks that setting). The post lands on the target project's
    /// Whiteboard and the delivery continues the sender's chain in a bridge root of the target
    /// project, so the target's wake obeys that project's own wake switch, rate and trust gates.
    /// `None` means the target's inbox is full.
    #[allow(clippy::too_many_arguments)]
    pub async fn post_cross_project_message(
        &self,
        sender_seat_id: &SeatId,
        connection_id: &str,
        sender_project_id: &ProjectId,
        author_label: &str,
        content: &str,
        target_seat_id: &SeatId,
        kind: InboxKind,
    ) -> CoreResult<Option<(WhiteboardPost, Vec<crate::inbox::InboxItem>)>> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        let Some((sender_root, sender_depth)) = super::inbox::sender_lineage(
            &mut tx,
            sender_seat_id,
            sender_project_id,
            connection_id,
            self.daemon_epoch,
        )
        .await?
        else {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                "an active turn is required to message a peer",
            ));
        };
        let target_project: Option<String> = sqlx::query_scalar(
            "SELECT project_id FROM seat_instances WHERE seat_id = ? AND lifecycle_state = 'active'",
        )
        .bind(target_seat_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        let Some(target_project) = target_project else {
            return Err(CoreError::NotFound(format!("seat `{target_seat_id}`")));
        };
        if &target_project == sender_project_id || target_seat_id == sender_seat_id {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "a cross-project message needs a seat of another project",
            ));
        }
        if !super::inbox::inbox_has_room(&mut tx, target_seat_id).await? {
            return Ok(None);
        }

        // The chain family is the root the conversation started in; one root per project in it.
        // Also remember whether the sender's own root (or its origin) was already stopped so a
        // reverse bridge message (`B -> A` after stopping `B`) parks without waking `A` or mutating `A`'s root.
        let (family, family_project, sender_stopped): (String, Option<String>, bool) = sqlx::query_as(
            "SELECT f.root_id, f.project_id,
                    (r.stopped_at_ms IS NOT NULL OR f.stopped_at_ms IS NOT NULL) AS stopped
             FROM causal_roots r
             JOIN causal_roots f ON f.root_id = COALESCE(r.origin_root_id, r.root_id)
             WHERE r.root_id = ?",
        )
        .bind(&sender_root)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?
        .unwrap_or_else(|| (sender_root.clone(), Some(sender_project_id.clone()), false));
        let now = Utc::now();
        let msg_limit = super::devices::load_guild_settings_from(&mut tx)
            .await
            .ok()
            .map(|s| s.effective_u32("collab.messageMaxChars", None) as usize)
            .unwrap_or(super::inbox::PEER_MESSAGE_LIMIT);
        let text = super::inbox::prepare_peer_message_with_limit(content, msg_limit).0;
        let root = if family_project.as_deref() == Some(target_project.as_str()) {
            family
        } else {
            let existing: Option<String> = sqlx::query_scalar(
                "SELECT root_id FROM causal_roots WHERE origin_root_id = ? AND project_id = ?
                 ORDER BY created_at_ms LIMIT 1",
            )
            .bind(&family)
            .bind(&target_project)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
            match existing {
                Some(root) => root,
                None => {
                    let root = Uuid::new_v4().to_string();
                    sqlx::query(
                        "INSERT INTO causal_roots (root_id, project_id, starter_kind, starter_seat_id, preview,
                             origin_root_id, created_at, created_at_ms, activity_ms)
                         VALUES (?, ?, 'agent', ?, NULLIF(?, ''), ?, ?, ?, ?)",
                    )
                    .bind(&root)
                    .bind(&target_project)
                    .bind(sender_seat_id)
                    .bind(super::inbox::chain_preview(&text))
                    .bind(&family)
                    .bind(now.to_rfc3339())
                    .bind(now.timestamp_millis())
                    .bind(now.timestamp_millis())
                    .execute(&mut *tx)
                    .await
                    .map_err(|e| CoreError::Storage(e.to_string()))?;
                    root
                }
            }
        };

        let next_seq = allocate_next_whiteboard_seq_tx(&mut tx, &target_project).await?;
        let post_id = Uuid::new_v4().to_string();
        let targets = vec![target_seat_id.clone()];
        sqlx::query(
            "INSERT INTO whiteboard_posts (post_id, seq, project_id, channel, author_seat_id, author_label, content_md, mention_seat_ids_json, root_causal_id, created_at, created_at_ms)
             VALUES (?, ?, ?, 'guild', ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&post_id)
        .bind(next_seq)
        .bind(&target_project)
        .bind(sender_seat_id)
        .bind(author_label)
        .bind(&text)
        .bind(serde_json::to_string(&targets)?)
        .bind(&root)
        .bind(now.to_rfc3339())
        .bind(now.timestamp_millis())
        .execute(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        let items = super::inbox::NewInboxMessage {
            epoch: self.daemon_epoch,
            project: &target_project,
            sender: Some(sender_seat_id.as_str()),
            name: author_label,
            text: &text,
            post: &post_id,
            root: &root,
            depth: sender_depth.saturating_add(1),
            kind,
            now,
        }
        .enqueue_with_stopped(&mut tx, &targets, sender_stopped)
        .await?;
        tx.commit()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        Ok(Some((
            WhiteboardPost {
                post_id,
                seq: next_seq,
                project_id: target_project,
                channel: WhiteboardChannel::Guild,
                source_instance_id: None,
                native_object_id: None,
                native_watermark: None,
                author_seat_id: Some(sender_seat_id.clone()),
                author_label: author_label.to_string(),
                from_user: false,
                content_md: text,
                mention_seat_ids: targets,
                root_causal_id: Some(root),
                created_at: now,
                notice: None,
            },
            items,
        )))
    }

    #[allow(clippy::too_many_arguments)]
    async fn write_guild_post(
        &self,
        principal: &Principal,
        project_id: &ProjectId,
        author_seat_id: Option<&SeatId>,
        author_label: &str,
        content_md: &str,
        mention_seat_ids: &[SeatId],
        legacy_root: Option<&RootCausalId>,
        delivery: Option<InboxKind>,
    ) -> CoreResult<Option<(WhiteboardPost, Vec<crate::inbox::InboxItem>)>> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;

        super::devices::verify_remote_grant_and_scope_tx(
            &mut tx,
            principal,
            "companion:write",
            Some(project_id),
            None,
        )
        .await?;

        let next_seq = allocate_next_whiteboard_seq_tx(&mut tx, project_id).await?;

        let post_id = Uuid::new_v4().to_string();
        let now = Utc::now();
        let mut targets = mention_seat_ids.to_vec();
        if delivery == Some(InboxKind::Mention) && author_seat_id.is_none() {
            targets.extend(super::inbox::mention_targets(&mut tx, project_id, content_md).await?);
        }
        let (_, seat_scopes) = principal.resource_scopes();
        targets.retain(|target| {
            seat_scopes
                .as_ref()
                .is_none_or(|allowed| allowed.contains(target))
        });
        targets.sort_unstable();
        targets.dedup();
        let mentions_json = serde_json::to_string(&targets)?;
        let mut depth = 0;
        let mut root_id = legacy_root.cloned();
        let mut safe_text = None;
        if let Some(kind) = delivery {
            let msg_limit = super::devices::load_guild_settings_from(&mut tx)
                .await
                .ok()
                .map(|s| s.effective_u32("collab.messageMaxChars", None) as usize)
                .unwrap_or(super::inbox::PEER_MESSAGE_LIMIT);
            safe_text = Some(if kind == InboxKind::Mention {
                super::inbox::clean_peer_text(content_md, usize::MAX)
            } else {
                super::inbox::prepare_peer_message_with_limit(content_md, msg_limit).0
            });
            if let Principal::SeatMcp {
                seat_id,
                connection_id,
            } = principal
            {
                let lineage = super::inbox::sender_lineage(
                    &mut tx,
                    seat_id,
                    project_id,
                    connection_id,
                    self.daemon_epoch,
                )
                .await?;
                if let Some((root, parent_depth)) = lineage {
                    root_id = Some(root);
                    depth = parent_depth.saturating_add(1);
                } else if kind != InboxKind::Mention {
                    return Err(CoreError::rejected(
                        RejectionCode::Forbidden,
                        "an active turn is required to message a peer",
                    ));
                }
            } else if !targets.is_empty() {
                let root = Uuid::new_v4().to_string();
                super::inbox::insert_human_root(
                    &mut tx, &root, project_id, principal, content_md, now,
                )
                .await?;
                root_id = Some(root);
                depth = 1;
            }
            if root_id.is_some() {
                for target in &targets {
                    let project: Option<String> = sqlx::query_scalar(
                        "SELECT project_id FROM seat_instances WHERE seat_id = ?",
                    )
                    .bind(target)
                    .fetch_optional(&mut *tx)
                    .await
                    .map_err(|e| CoreError::Storage(e.to_string()))?;
                    if project.as_ref() != Some(project_id) && kind == InboxKind::Mention {
                        continue;
                    }
                    if project.as_ref() != Some(project_id) {
                        return Err(CoreError::rejected(
                            RejectionCode::CrossProjectDenied,
                            "Messages can only be sent within the same project.",
                        ));
                    }
                    if author_seat_id.is_some()
                        && !super::inbox::inbox_has_room(&mut tx, target).await?
                    {
                        return Ok(None);
                    }
                }
            }
        }
        let content_md = safe_text.as_deref().unwrap_or(content_md);
        let root_causal_id = root_id.as_ref();
        // A quest handoff is sent by the user, but other agents may have written its text.
        let from_user = delivery == Some(InboxKind::Mention)
            && author_seat_id.is_none()
            && !matches!(principal, Principal::SeatMcp { .. });

        sqlx::query(
            "INSERT INTO whiteboard_posts (post_id, seq, project_id, channel, author_seat_id, author_label, from_user, content_md, mention_seat_ids_json, root_causal_id, created_at, created_at_ms)
             VALUES (?, ?, ?, 'guild', ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&post_id)
        .bind(next_seq)
        .bind(project_id)
        .bind(author_seat_id)
        .bind(author_label)
        .bind(from_user)
        .bind(content_md)
        .bind(&mentions_json)
        .bind(root_causal_id)
        .bind(now.to_rfc3339())
        .bind(now.timestamp_millis())
        .execute(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        let pending = match (delivery, root_causal_id) {
            (Some(kind), Some(root)) => {
                super::inbox::NewInboxMessage {
                    epoch: self.daemon_epoch,
                    project: project_id,
                    sender: author_seat_id.map(String::as_str),
                    name: author_label,
                    text: content_md,
                    post: &post_id,
                    root,
                    depth,
                    kind,
                    now,
                }
                .enqueue(&mut tx, &targets)
                .await?
            }
            _ => Vec::new(),
        };
        tx.commit()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;

        Ok(Some((
            WhiteboardPost {
                post_id,
                seq: next_seq,
                project_id: project_id.clone(),
                channel: WhiteboardChannel::Guild,
                source_instance_id: None,
                native_object_id: None,
                native_watermark: None,
                author_seat_id: author_seat_id.cloned(),
                author_label: author_label.to_string(),
                from_user,
                content_md: content_md.to_string(),
                mention_seat_ids: targets,
                root_causal_id: root_causal_id.cloned(),
                created_at: now,
                notice: None,
            },
            pending,
        )))
    }

    /// Upserts a strictly read-only UI native projection (`channel = 'native_projection'`).
    /// Hard invariant (§3.5): NEVER returned by `read_guild_board_deltas` and NEVER triggers wakes.
    #[allow(clippy::too_many_arguments)]
    pub async fn upsert_native_projection(
        &self,
        project_id: &ProjectId,
        source_instance_id: &str,
        native_object_id: &str,
        native_watermark: &str,
        author_label: &str,
        content_md: &str,
    ) -> CoreResult<()> {
        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;

        let existing = sqlx::query(
            "SELECT post_id, native_watermark FROM whiteboard_posts
             WHERE project_id = ? AND channel = 'native_projection'
               AND source_instance_id = ? AND native_object_id = ?",
        )
        .bind(project_id)
        .bind(source_instance_id)
        .bind(native_object_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        let now = Utc::now();
        if let Some(row) = existing {
            let post_id: String = row.get("post_id");
            let existing_wm: Option<String> = row.get("native_watermark");
            // Never overwrite newer native projection watermark with stale replay (numeric-aware, P1-07).
            let is_stale = existing_wm.as_deref().is_some_and(|old| {
                match (native_watermark.parse::<i64>(), old.parse::<i64>()) {
                    (Ok(new_n), Ok(old_n)) => new_n < old_n,
                    _ => native_watermark < old,
                }
            });
            if is_stale {
                tx.commit()
                    .await
                    .map_err(|e| CoreError::Storage(e.to_string()))?;
                return Ok(());
            }
            sqlx::query(
                "UPDATE whiteboard_posts SET native_watermark = ?, author_label = ?, content_md = ? WHERE post_id = ?",
            )
            .bind(native_watermark)
            .bind(author_label)
            .bind(content_md)
            .bind(&post_id)
            .execute(&mut *tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        } else {
            let next_seq = allocate_next_whiteboard_seq_tx(&mut tx, project_id).await?;

            sqlx::query(
                "INSERT INTO whiteboard_posts (post_id, seq, project_id, channel, source_instance_id, native_object_id, native_watermark, author_label, content_md, mention_seat_ids_json, created_at, created_at_ms)
                 VALUES (?, ?, ?, 'native_projection', ?, ?, ?, ?, ?, '[]', ?, ?)",
            )
            .bind(Uuid::new_v4().to_string())
            .bind(next_seq)
            .bind(project_id)
            .bind(source_instance_id)
            .bind(native_object_id)
            .bind(native_watermark)
            .bind(author_label)
            .bind(content_md)
            .bind(now.to_rfc3339())
            .bind(now.timestamp_millis())
            .execute(&mut *tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        }

        tx.commit()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        Ok(())
    }

    /// Strictly `[Guild]`-only bounded delta read advancing the seat's durable cursor (§3.5, P1-8).
    pub async fn read_guild_board_deltas(
        &self,
        project_id: &ProjectId,
        seat_id: &SeatId,
        explicit_cursor: Option<i64>,
        limit: u32,
    ) -> CoreResult<GuildBoardDeltaPage> {
        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;

        // Verify seat belongs to this project before reading or advancing cursor (P1-07).
        let seat_in_project: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM seat_instances WHERE seat_id = ? AND project_id = ?",
        )
        .bind(seat_id)
        .bind(project_id)
        .fetch_one(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        if seat_in_project != 1 {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                format!("seat `{seat_id}` does not belong to project `{project_id}`"),
            ));
        }

        // Clamp caller-supplied cursor to project MAX(seq) so future posts can NEVER be skipped (P1-07).
        let max_project_seq: i64 = sqlx::query_scalar(
            "SELECT COALESCE(MAX(seq), 0) FROM whiteboard_posts WHERE project_id = ? AND channel = 'guild' AND notice_kind IS NULL",
        )
        .bind(project_id)
        .fetch_one(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        let stored_cursor: i64 = sqlx::query_scalar(
            "SELECT last_read_seq FROM whiteboard_cursors WHERE project_id = ? AND seat_id = ?",
        )
        .bind(project_id)
        .bind(seat_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?
        .unwrap_or(0);

        let previous_cursor_seq = match explicit_cursor {
            Some(c) => c.clamp(0, max_project_seq),
            None => stored_cursor.min(max_project_seq),
        };

        let clamped_limit = i64::from(limit.clamp(1, 50));
        let rows = sqlx::query(
            "SELECT p.post_id, p.seq, p.project_id, p.channel, p.source_instance_id, p.native_object_id, p.native_watermark,
                    p.author_seat_id, COALESCE(s.display_name, p.author_label) AS author_label, p.from_user,
                    p.content_md, p.mention_seat_ids_json, p.root_causal_id, p.created_at, p.notice_json
             FROM whiteboard_posts p
             LEFT JOIN seat_instances s ON s.seat_id = p.author_seat_id
             WHERE p.project_id = ? AND p.channel = 'guild' AND p.notice_kind IS NULL AND p.seq > ?
             ORDER BY p.seq ASC
             LIMIT ?",
        )
        .bind(project_id)
        .bind(previous_cursor_seq)
        .bind(clamped_limit)
        .fetch_all(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        // Bound the ENTIRE serialized `GuildBoardDeltaPage` JSON envelope strictly to <= 32 KiB (§6.3, P1-07).
        const MAX_DELTA_BYTES: usize = 32 * 1024;
        let repaired_stored = stored_cursor.clamp(0, max_project_seq);
        let mut posts = Vec::new();
        let mut truncated_summary: Option<String> = None;

        let build_probe_page = |candidate_posts: &[WhiteboardPost],
                                summary: &Option<String>,
                                next_seq: i64|
         -> GuildBoardDeltaPage {
            GuildBoardDeltaPage {
                project_id: project_id.clone(),
                seat_id: seat_id.clone(),
                previous_cursor_seq,
                next_cursor_seq: next_seq,
                posts: candidate_posts.to_vec(),
                truncated_summary: summary.clone(),
            }
        };

        for row in rows {
            let mut post = row_to_whiteboard_post(row)?;
            let trunc_notice =
                Some("Oversized Guild board post truncated to 32 KiB budget.".to_string());
            let more_notice = Some(
                "Additional Guild board posts truncated to 32 KiB byte budget; call board_read() again."
                    .to_string(),
            );
            if posts.is_empty() {
                let probe = build_probe_page(
                    std::slice::from_ref(&post),
                    &None,
                    repaired_stored.max(post.seq).min(max_project_seq),
                );
                let sz = serde_json::to_vec(&probe)
                    .map(|v| v.len())
                    .unwrap_or(MAX_DELTA_BYTES + 1);
                if sz > MAX_DELTA_BYTES {
                    // Binary-search UTF-8 char prefix so the FULL serialized JSON page is <= 32 KiB.
                    let suffix = "\n…[truncated to 32 KiB board delta budget]";
                    let chars: Vec<char> = post.content_md.chars().collect();
                    let mut lo = 0usize;
                    let mut hi = chars.len();
                    let mut best = String::from(suffix);
                    while lo <= hi {
                        let mid = lo + (hi - lo) / 2;
                        let mut candidate: String = chars[..mid].iter().collect();
                        candidate.push_str(suffix);
                        post.content_md = candidate.clone();
                        let p = build_probe_page(
                            std::slice::from_ref(&post),
                            &trunc_notice,
                            repaired_stored.max(post.seq).min(max_project_seq),
                        );
                        let enc_len = serde_json::to_vec(&p)
                            .map(|v| v.len())
                            .unwrap_or(MAX_DELTA_BYTES + 1);
                        if enc_len <= MAX_DELTA_BYTES {
                            best = candidate;
                            lo = mid + 1;
                        } else if mid == 0 {
                            break;
                        } else {
                            hi = mid - 1;
                        }
                    }
                    post.content_md = best;
                    truncated_summary = trunc_notice;
                    posts.push(post);
                    // Page is already full at 32 KiB after truncating the oversized first post.
                    break;
                }
                posts.push(post);
            } else {
                posts.push(post);
                let last_seq = posts.last().map(|p| p.seq).unwrap_or(repaired_stored);
                let probe = build_probe_page(
                    &posts,
                    &more_notice,
                    repaired_stored.max(last_seq).min(max_project_seq),
                );
                let enc_len = serde_json::to_vec(&probe)
                    .map(|v| v.len())
                    .unwrap_or(MAX_DELTA_BYTES + 1);
                if enc_len > MAX_DELTA_BYTES {
                    posts.pop();
                    truncated_summary = more_notice;
                    break;
                }
            }
        }

        // Preserve monotonic durable cursor progress after repairing poisoned >max cursors;
        // explicit replay (`explicit_cursor`) NEVER moves the durable cursor backwards (P1-07).
        let delivered_last_seq = posts.last().map(|p| p.seq).unwrap_or(repaired_stored);
        let next_cursor_seq = repaired_stored.max(delivered_last_seq).min(max_project_seq);
        let now_ms = Utc::now().timestamp_millis();

        sqlx::query(
            "INSERT INTO whiteboard_cursors (project_id, seat_id, last_read_seq, updated_at_ms)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(project_id, seat_id) DO UPDATE SET
               last_read_seq = excluded.last_read_seq,
               updated_at_ms = excluded.updated_at_ms",
        )
        .bind(project_id)
        .bind(seat_id)
        .bind(next_cursor_seq)
        .bind(now_ms)
        .execute(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        Self::board_inbox_read(&mut tx, seat_id, &posts, now_ms).await?;
        tx.commit()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;

        Ok(GuildBoardDeltaPage {
            project_id: project_id.clone(),
            seat_id: seat_id.clone(),
            previous_cursor_seq,
            next_cursor_seq,
            truncated_summary,
            posts,
        })
    }

    /// Cursor-paginated read of Whiteboard communications (`before_seq` loads strictly older posts).
    /// Returns items in ascending `seq` order (oldest to newest within the page).
    pub async fn list_whiteboard_posts_page(
        &self,
        project_id: &ProjectId,
        channel: Option<WhiteboardChannel>,
        before_seq: Option<i64>,
        limit: u32,
    ) -> CoreResult<crate::whiteboard::WhiteboardPostsPage> {
        self.list_whiteboard_posts_page_for(project_id, channel, before_seq, limit, None)
            .await
    }

    /// `list_whiteboard_posts_page` for a viewer limited to `notice_seats`: notices about other
    /// seats are dropped in SQL, before the page is cut. `None` sees every notice.
    pub async fn list_whiteboard_posts_page_for(
        &self,
        project_id: &ProjectId,
        channel: Option<WhiteboardChannel>,
        before_seq: Option<i64>,
        limit: u32,
        notice_seats: Option<&[SeatId]>,
    ) -> CoreResult<crate::whiteboard::WhiteboardPostsPage> {
        let seats_json = notice_seats_json(notice_seats)?;
        let lim = i64::from(limit.clamp(1, 200));
        let fetch_limit = lim + 1;
        let rows = match (channel, before_seq) {
            (Some(ch), Some(before)) => {
                sqlx::query(sqlx::AssertSqlSafe(format!(
                    "SELECT p.post_id, p.seq, p.project_id, p.channel, p.source_instance_id, p.native_object_id, p.native_watermark,
                            p.author_seat_id, COALESCE(s.display_name, p.author_label) AS author_label, p.from_user,
                            p.content_md, p.mention_seat_ids_json, p.root_causal_id, p.created_at, p.notice_json
                     FROM whiteboard_posts p
                     LEFT JOIN seat_instances s ON s.seat_id = p.author_seat_id
                     WHERE p.project_id = ? AND p.channel = ? AND p.seq < ? {NOTICE_VISIBLE}
                     ORDER BY p.seq DESC LIMIT ?",
                )))
                .bind(project_id)
                .bind(enum_str(&ch)?)
                .bind(before)
                .bind(&seats_json)
                .bind(&seats_json)
                .bind(fetch_limit)
                .fetch_all(&self.pool)
                .await
            }
            (Some(ch), None) => {
                sqlx::query(sqlx::AssertSqlSafe(format!(
                    "SELECT p.post_id, p.seq, p.project_id, p.channel, p.source_instance_id, p.native_object_id, p.native_watermark,
                            p.author_seat_id, COALESCE(s.display_name, p.author_label) AS author_label, p.from_user,
                            p.content_md, p.mention_seat_ids_json, p.root_causal_id, p.created_at, p.notice_json
                     FROM whiteboard_posts p
                     LEFT JOIN seat_instances s ON s.seat_id = p.author_seat_id
                     WHERE p.project_id = ? AND p.channel = ? {NOTICE_VISIBLE}
                     ORDER BY p.seq DESC LIMIT ?",
                )))
                .bind(project_id)
                .bind(enum_str(&ch)?)
                .bind(&seats_json)
                .bind(&seats_json)
                .bind(fetch_limit)
                .fetch_all(&self.pool)
                .await
            }
            (None, Some(before)) => {
                sqlx::query(sqlx::AssertSqlSafe(format!(
                    "SELECT p.post_id, p.seq, p.project_id, p.channel, p.source_instance_id, p.native_object_id, p.native_watermark,
                            p.author_seat_id, COALESCE(s.display_name, p.author_label) AS author_label, p.from_user,
                            p.content_md, p.mention_seat_ids_json, p.root_causal_id, p.created_at, p.notice_json
                     FROM whiteboard_posts p
                     LEFT JOIN seat_instances s ON s.seat_id = p.author_seat_id
                     WHERE p.project_id = ? AND p.seq < ? {NOTICE_VISIBLE}
                     ORDER BY p.seq DESC LIMIT ?",
                )))
                .bind(project_id)
                .bind(before)
                .bind(&seats_json)
                .bind(&seats_json)
                .bind(fetch_limit)
                .fetch_all(&self.pool)
                .await
            }
            (None, None) => {
                sqlx::query(sqlx::AssertSqlSafe(format!(
                    "SELECT p.post_id, p.seq, p.project_id, p.channel, p.source_instance_id, p.native_object_id, p.native_watermark,
                            p.author_seat_id, COALESCE(s.display_name, p.author_label) AS author_label, p.from_user,
                            p.content_md, p.mention_seat_ids_json, p.root_causal_id, p.created_at, p.notice_json
                     FROM whiteboard_posts p
                     LEFT JOIN seat_instances s ON s.seat_id = p.author_seat_id
                     WHERE p.project_id = ? {NOTICE_VISIBLE}
                     ORDER BY p.seq DESC LIMIT ?",
                )))
                .bind(project_id)
                .bind(&seats_json)
                .bind(&seats_json)
                .bind(fetch_limit)
                .fetch_all(&self.pool)
                .await
            }
        }
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        let has_more = (rows.len() as i64) > lim;
        let mut items: Vec<WhiteboardPost> = rows
            .into_iter()
            .take(lim as usize)
            .map(row_to_whiteboard_post)
            .collect::<CoreResult<Vec<_>>>()?;
        items.reverse();
        let next_before_seq = if has_more {
            items.first().map(|p| p.seq)
        } else {
            None
        };
        Ok(crate::whiteboard::WhiteboardPostsPage {
            project_id: project_id.clone(),
            channel,
            items,
            next_before_seq,
            has_more,
        })
    }

    /// UI-only read of `[Guild]` or `native_projection` posts for the full-screen Whiteboard modal.
    pub async fn list_whiteboard_posts_for_ui(
        &self,
        project_id: &ProjectId,
        channel: Option<WhiteboardChannel>,
        limit: u32,
    ) -> CoreResult<Vec<WhiteboardPost>> {
        self.list_whiteboard_posts_for_ui_for(project_id, channel, limit, None)
            .await
    }

    /// `list_whiteboard_posts_for_ui` for a viewer limited to `notice_seats` (see
    /// [`Self::list_whiteboard_posts_page_for`]).
    pub async fn list_whiteboard_posts_for_ui_for(
        &self,
        project_id: &ProjectId,
        channel: Option<WhiteboardChannel>,
        limit: u32,
        notice_seats: Option<&[SeatId]>,
    ) -> CoreResult<Vec<WhiteboardPost>> {
        let seats_json = notice_seats_json(notice_seats)?;
        let lim = i64::from(limit.clamp(1, 200));
        let rows = if let Some(ch) = channel {
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "SELECT p.post_id, p.seq, p.project_id, p.channel, p.source_instance_id, p.native_object_id, p.native_watermark,
                        p.author_seat_id, COALESCE(s.display_name, p.author_label) AS author_label, p.from_user,
                        p.content_md, p.mention_seat_ids_json, p.root_causal_id, p.created_at, p.notice_json
                 FROM whiteboard_posts p
                 LEFT JOIN seat_instances s ON s.seat_id = p.author_seat_id
                 WHERE p.project_id = ? AND p.channel = ? {NOTICE_VISIBLE} ORDER BY p.seq DESC LIMIT ?",
            )))
            .bind(project_id)
            .bind(enum_str(&ch)?)
            .bind(&seats_json)
            .bind(&seats_json)
            .bind(lim)
            .fetch_all(&self.pool)
            .await
        } else {
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "SELECT p.post_id, p.seq, p.project_id, p.channel, p.source_instance_id, p.native_object_id, p.native_watermark,
                        p.author_seat_id, COALESCE(s.display_name, p.author_label) AS author_label, p.from_user,
                        p.content_md, p.mention_seat_ids_json, p.root_causal_id, p.created_at, p.notice_json
                 FROM whiteboard_posts p
                 LEFT JOIN seat_instances s ON s.seat_id = p.author_seat_id
                 WHERE p.project_id = ? {NOTICE_VISIBLE} ORDER BY p.seq DESC LIMIT ?",
            )))
            .bind(project_id)
            .bind(&seats_json)
            .bind(&seats_json)
            .bind(lim)
            .fetch_all(&self.pool)
            .await
        }
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        let mut posts: Vec<WhiteboardPost> = rows
            .into_iter()
            .map(row_to_whiteboard_post)
            .collect::<CoreResult<Vec<_>>>()?;
        posts.reverse();
        Ok(posts)
    }

    pub async fn create_whiteboard_task(
        &self,
        project_id: &ProjectId,
        title: &str,
        description_md: &str,
    ) -> CoreResult<WhiteboardTask> {
        self.create_whiteboard_task_authorized(
            &Principal::Desktop,
            project_id,
            title,
            description_md,
        )
        .await
    }

    /// Creates a Whiteboard Quest task verifying remote grant/scope INSIDE the write transaction (P0-07).
    pub async fn create_whiteboard_task_authorized(
        &self,
        principal: &Principal,
        project_id: &ProjectId,
        title: &str,
        description_md: &str,
    ) -> CoreResult<WhiteboardTask> {
        self.create_whiteboard_task_with_assignee_authorized(
            principal,
            project_id,
            title,
            description_md,
            None,
        )
        .await
    }

    /// Creates a Whiteboard Quest task with an optional initial assignee (`claimed_by_seat_id`),
    /// verifying remote grant/scope and same-project active seat INSIDE the write transaction.
    pub async fn create_whiteboard_task_with_assignee_authorized(
        &self,
        principal: &Principal,
        project_id: &ProjectId,
        title: &str,
        description_md: &str,
        claimed_by_seat_id: Option<&SeatId>,
    ) -> CoreResult<WhiteboardTask> {
        let title = validate_task_title(title)?;
        let description_md = validate_task_description(description_md)?;
        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        super::devices::verify_remote_grant_and_scope_tx(
            &mut tx,
            principal,
            "companion:write",
            Some(project_id),
            None,
        )
        .await?;

        if let Some(seat_id) = claimed_by_seat_id {
            validate_task_assignee_tx(&mut tx, project_id, seat_id).await?;
        }

        let initial_seen_version = match (principal, claimed_by_seat_id) {
            (Principal::SeatMcp { seat_id, .. }, Some(assignee)) if seat_id == assignee => 1,
            _ => 0,
        };
        let actor_root =
            task_actor_root_causal_id(&mut tx, principal, project_id, self.daemon_epoch).await?;
        let now = Utc::now();
        let task = WhiteboardTask {
            task_id: Uuid::new_v4().to_string(),
            project_id: project_id.clone(),
            title: title.to_string(),
            description_md: description_md.to_string(),
            status: WhiteboardTaskStatus::Todo,
            version: 1,
            claimed_by_seat_id: claimed_by_seat_id.cloned(),
            assignee_seen_version: initial_seen_version,
            created_at: now,
            updated_at: now,
        };
        sqlx::query(
            "INSERT INTO whiteboard_tasks (task_id, project_id, title, description_md, status, version, claimed_by_seat_id, assignee_seen_version, last_root_causal_id, created_at, created_at_ms, updated_at, updated_at_ms)
             VALUES (?, ?, ?, ?, 'todo', 1, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&task.task_id)
        .bind(&task.project_id)
        .bind(&task.title)
        .bind(&task.description_md)
        .bind(&task.claimed_by_seat_id)
        .bind(task.assignee_seen_version)
        .bind(&actor_root)
        .bind(now.to_rfc3339())
        .bind(now.timestamp_millis())
        .bind(now.to_rfc3339())
        .bind(now.timestamp_millis())
        .execute(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        tx.commit()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        Ok(task)
    }

    pub async fn list_whiteboard_tasks(
        &self,
        project_id: &ProjectId,
    ) -> CoreResult<Vec<WhiteboardTask>> {
        let rows = sqlx::query(
            "SELECT task_id, project_id, title, description_md, status, version, claimed_by_seat_id, assignee_seen_version, created_at, updated_at
             FROM whiteboard_tasks WHERE project_id = ? ORDER BY created_at_ms ASC",
        )
        .bind(project_id)
        .fetch_all(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        rows.into_iter().map(row_to_task).collect()
    }

    pub(super) async fn count_unseen_tasks(
        conn: &mut SqliteConnection,
        seat_id: &str,
    ) -> CoreResult<i64> {
        sqlx::query_scalar(concat!("SELECT COUNT(*) ", unseen_tasks_sql!()))
            .bind(seat_id)
            .fetch_one(conn)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))
    }

    /// The oldest `limit` unseen quests. `mark_seen` marks exactly these seen.
    pub(super) async fn read_unseen_tasks(
        conn: &mut SqliteConnection,
        seat_id: &str,
        limit: i64,
        mark_seen: bool,
    ) -> CoreResult<Vec<WhiteboardTask>> {
        let rows = sqlx::query(concat!(
            "SELECT t.* ",
            unseen_tasks_sql!(),
            " ORDER BY t.updated_at_ms, t.task_id LIMIT ?",
        ))
        .bind(seat_id)
        .bind(limit)
        .fetch_all(&mut *conn)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        let mut tasks = rows
            .into_iter()
            .map(row_to_task)
            .collect::<CoreResult<Vec<_>>>()?;
        if mark_seen {
            for task in &mut tasks {
                sqlx::query(
                    "UPDATE whiteboard_tasks SET assignee_seen_version = version WHERE task_id = ?",
                )
                .bind(&task.task_id)
                .execute(&mut *conn)
                .await
                .map_err(|e| CoreError::Storage(e.to_string()))?;
                task.assignee_seen_version = task.version;
            }
        }
        Ok(tasks)
    }

    /// Marks the given `(task_id, seen_version)` pairs as seen by `seat_id` up to
    /// `MIN(version, seen_version)` (only when `seat_id` is the current assignee and
    /// `assignee_seen_version < MIN(version, seen_version)`). Bounding by `seen_version` prevents
    /// concurrent edits (`v1 -> v2`) from being falsely marked read. Returns rows updated.
    pub async fn mark_whiteboard_tasks_seen_by_assignee(
        &self,
        project_id: &ProjectId,
        seat_id: &SeatId,
        task_versions: &[(TaskId, i64)],
    ) -> CoreResult<u64> {
        if task_versions.is_empty() {
            return Ok(0);
        }
        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        let mut updated = 0u64;
        for (task_id, seen_version) in task_versions {
            let res = sqlx::query(
                "UPDATE whiteboard_tasks
                 SET assignee_seen_version = MIN(version, ?)
                 WHERE project_id = ? AND task_id = ? AND claimed_by_seat_id = ?
                   AND assignee_seen_version < MIN(version, ?)",
            )
            .bind(*seen_version)
            .bind(project_id)
            .bind(task_id)
            .bind(seat_id)
            .bind(*seen_version)
            .execute(&mut *tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
            updated += res.rows_affected();
        }
        tx.commit()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        Ok(updated)
    }

    /// Optimistically locked task claim/transition scoped strictly to `project_id` & claim owner (P0-10, §6.3):
    /// - When `scoped_project_id` is `Some`, cross-project task mutations are rejected!
    /// - Agents (`SeatMcp`) attempting to mark a task `Done` are downgraded to `Review`, and
    ///   cannot hijack a task already claimed by a different seat.
    pub async fn transition_whiteboard_task(
        &self,
        principal: &Principal,
        scoped_project_id: Option<&ProjectId>,
        task_id: &TaskId,
        expected_version: i64,
        requested_status: WhiteboardTaskStatus,
        claim_seat_id: Option<&SeatId>,
    ) -> CoreResult<WhiteboardTask> {
        let is_seat_mcp = matches!(principal, Principal::SeatMcp { .. });
        let effective_status = if is_seat_mcp
            && matches!(
                requested_status,
                WhiteboardTaskStatus::Done | WhiteboardTaskStatus::Archived
            ) {
            WhiteboardTaskStatus::Review
        } else {
            requested_status
        };

        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;

        let existing = sqlx::query(
            "SELECT project_id, status, claimed_by_seat_id, version, assignee_seen_version FROM whiteboard_tasks WHERE task_id = ?",
        )
        .bind(task_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?
        .ok_or_else(|| CoreError::NotFound(format!("whiteboard task `{task_id}`")))?;

        let task_project_id: String = existing.get("project_id");
        let existing_owner: Option<String> = existing.get("claimed_by_seat_id");
        let existing_version: i64 = existing.get("version");
        let existing_seen: i64 = existing.get("assignee_seen_version");
        if let Some(pid) = scoped_project_id {
            if &task_project_id != pid {
                return Err(CoreError::rejected(
                    RejectionCode::CrossProjectDenied,
                    format!("task `{task_id}` does not belong to project `{pid}`"),
                ));
            }
        }
        if is_seat_mcp {
            let current_status: String = existing.get("status");
            if current_status == "archived" {
                return Err(CoreError::rejected(
                    RejectionCode::Forbidden,
                    format!("task `{task_id}` is archived and cannot be modified by agents"),
                ));
            }
            if let (Some(owner), Some(caller)) = (existing_owner.as_deref(), claim_seat_id) {
                if owner != caller.as_str() {
                    return Err(CoreError::rejected(
                        RejectionCode::Forbidden,
                        format!("task `{task_id}` is already claimed by seat `{owner}`"),
                    ));
                }
            }
        }

        let existing_status_raw: String = existing.get("status");
        let existing_status: WhiteboardTaskStatus = parse_enum(&existing_status_raw)?;
        let next_owner = claim_seat_id
            .map(String::as_str)
            .or(existing_owner.as_deref());
        let reopened_for_work = !is_seat_mcp
            && next_owner.is_some()
            && matches!(
                (existing_status, effective_status),
                (
                    WhiteboardTaskStatus::Review
                        | WhiteboardTaskStatus::Done
                        | WhiteboardTaskStatus::Archived,
                    WhiteboardTaskStatus::Todo | WhiteboardTaskStatus::InProgress
                )
            );
        let next_seen_version = match (principal, next_owner) {
            (Principal::SeatMcp { seat_id, .. }, Some(owner)) if seat_id == owner => {
                existing_version + 1
            }
            (_, owner) if owner != existing_owner.as_deref() => 0,
            _ if reopened_for_work => existing_seen,
            _ if existing_seen >= existing_version => existing_version + 1,
            _ => existing_seen,
        };

        let actor_root =
            task_actor_root_causal_id(&mut tx, principal, &task_project_id, self.daemon_epoch)
                .await?;
        let now = Utc::now();
        let res = sqlx::query(
            "UPDATE whiteboard_tasks
             SET status = ?,
                 version = version + 1,
                 claimed_by_seat_id = COALESCE(?, claimed_by_seat_id),
                 assignee_seen_version = ?,
                 last_root_causal_id = ?,
                 updated_at = ?,
                 updated_at_ms = ?
             WHERE task_id = ? AND project_id = ? AND version = ?",
        )
        .bind(enum_str(&effective_status)?)
        .bind(claim_seat_id)
        .bind(next_seen_version)
        .bind(&actor_root)
        .bind(now.to_rfc3339())
        .bind(now.timestamp_millis())
        .bind(task_id)
        .bind(&task_project_id)
        .bind(expected_version)
        .execute(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        if res.rows_affected() != 1 {
            return Err(CoreError::rejected(
                RejectionCode::Conflict,
                format!(
                    "whiteboard task `{task_id}` version mismatch (expected {expected_version})"
                ),
            ));
        }

        let row = sqlx::query(
            "SELECT task_id, project_id, title, description_md, status, version, claimed_by_seat_id, assignee_seen_version, created_at, updated_at
             FROM whiteboard_tasks WHERE task_id = ?",
        )
        .bind(task_id)
        .fetch_one(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        tx.commit()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        row_to_task(row)
    }

    /// Human-scoped (Desktop / authorized Companion) Whiteboard task update: edits title,
    /// description, status (including archive/unarchive), and explicit assignee (`Some(Some(id))`
    /// to assign, `Some(None)` to unassign) under optimistic locking.
    pub async fn update_whiteboard_task_authorized(
        &self,
        principal: &Principal,
        request: &UpdateWhiteboardTaskRequest,
    ) -> CoreResult<WhiteboardTask> {
        if matches!(principal, Principal::SeatMcp { .. }) {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                "agents must use board_claim_task or board_update_task",
            ));
        }
        let next_title = request
            .title
            .as_deref()
            .map(validate_task_title)
            .transpose()?;
        let next_desc = request
            .description_md
            .as_deref()
            .map(validate_task_description)
            .transpose()?;

        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;

        let existing_row = sqlx::query(
            "SELECT task_id, project_id, title, description_md, status, version, claimed_by_seat_id, assignee_seen_version, created_at, updated_at
             FROM whiteboard_tasks WHERE task_id = ?",
        )
        .bind(&request.task_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?
        .ok_or_else(|| CoreError::NotFound(format!("whiteboard task `{}`", request.task_id)))?;
        let existing = row_to_task(existing_row)?;

        super::devices::verify_remote_grant_and_scope_tx(
            &mut tx,
            principal,
            "companion:write",
            Some(&existing.project_id),
            None,
        )
        .await?;

        let next_assignee: Option<SeatId> = match &request.claimed_by_seat_id {
            None => existing.claimed_by_seat_id.clone(),
            Some(None) => None,
            Some(Some(seat_id)) => {
                validate_task_assignee_tx(&mut tx, &existing.project_id, seat_id).await?;
                Some(seat_id.clone())
            }
        };

        let title = next_title.as_deref().unwrap_or(&existing.title);
        let description_md = next_desc.as_deref().unwrap_or(&existing.description_md);
        let status = request.status.unwrap_or(existing.status);
        let assignee_changed = next_assignee != existing.claimed_by_seat_id;
        let content_changed = title != existing.title || description_md != existing.description_md;
        let reopened_for_work = next_assignee.is_some()
            && matches!(
                (existing.status, status),
                (
                    WhiteboardTaskStatus::Review
                        | WhiteboardTaskStatus::Done
                        | WhiteboardTaskStatus::Archived,
                    WhiteboardTaskStatus::Todo | WhiteboardTaskStatus::InProgress
                )
            );
        let next_seen_version = if assignee_changed {
            0
        } else if content_changed || reopened_for_work {
            existing.assignee_seen_version
        } else if existing.assignee_seen_version >= existing.version {
            existing.version + 1
        } else {
            existing.assignee_seen_version
        };
        let actor_root =
            task_actor_root_causal_id(&mut tx, principal, &existing.project_id, self.daemon_epoch)
                .await?;
        let now = Utc::now();

        let res = sqlx::query(
            "UPDATE whiteboard_tasks
             SET title = ?,
                 description_md = ?,
                 status = ?,
                 claimed_by_seat_id = ?,
                 assignee_seen_version = ?,
                 last_root_causal_id = ?,
                 version = version + 1,
                 updated_at = ?,
                 updated_at_ms = ?
             WHERE task_id = ? AND project_id = ? AND version = ?",
        )
        .bind(title)
        .bind(description_md)
        .bind(enum_str(&status)?)
        .bind(&next_assignee)
        .bind(next_seen_version)
        .bind(&actor_root)
        .bind(now.to_rfc3339())
        .bind(now.timestamp_millis())
        .bind(&request.task_id)
        .bind(&existing.project_id)
        .bind(request.expected_version)
        .execute(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        if res.rows_affected() != 1 {
            return Err(CoreError::rejected(
                RejectionCode::Conflict,
                format!(
                    "whiteboard task `{}` version mismatch (expected {})",
                    request.task_id, request.expected_version
                ),
            ));
        }

        let row = sqlx::query(
            "SELECT task_id, project_id, title, description_md, status, version, claimed_by_seat_id, assignee_seen_version, created_at, updated_at
             FROM whiteboard_tasks WHERE task_id = ?",
        )
        .bind(&request.task_id)
        .fetch_one(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        tx.commit()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        row_to_task(row)
    }

    /// Agent MCP Whiteboard task update: edits status (downgrading `done` to `review`), title,
    /// description, and optional assignment (`Some(Some(id))` / `Some(None)`) under optimistic locking.
    pub async fn update_whiteboard_task_for_seat_mcp(
        &self,
        scoped_project_id: &ProjectId,
        caller_seat_id: &SeatId,
        request: &UpdateWhiteboardTaskRequest,
    ) -> CoreResult<WhiteboardTask> {
        let next_title = request
            .title
            .as_deref()
            .map(validate_task_title)
            .transpose()?;
        let next_desc = request
            .description_md
            .as_deref()
            .map(validate_task_description)
            .transpose()?;
        if request.status == Some(WhiteboardTaskStatus::Archived) {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "agents cannot archive whiteboard tasks",
            ));
        }
        let next_status = request.status.map(|status| {
            if status == WhiteboardTaskStatus::Done {
                WhiteboardTaskStatus::Review
            } else {
                status
            }
        });

        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;

        let existing_row = sqlx::query(
            "SELECT task_id, project_id, title, description_md, status, version, claimed_by_seat_id, assignee_seen_version, created_at, updated_at
             FROM whiteboard_tasks WHERE task_id = ?",
        )
        .bind(&request.task_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?
        .ok_or_else(|| CoreError::NotFound(format!("whiteboard task `{}`", request.task_id)))?;
        let existing = row_to_task(existing_row)?;

        if &existing.project_id != scoped_project_id {
            return Err(CoreError::rejected(
                RejectionCode::CrossProjectDenied,
                format!(
                    "task `{}` does not belong to project `{scoped_project_id}`",
                    request.task_id
                ),
            ));
        }
        if existing.status == WhiteboardTaskStatus::Archived {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                format!(
                    "task `{}` is archived and cannot be modified by agents",
                    request.task_id
                ),
            ));
        }
        if request.claimed_by_seat_id.is_none() {
            if let Some(owner) = existing.claimed_by_seat_id.as_deref() {
                if owner != caller_seat_id.as_str() {
                    return Err(CoreError::rejected(
                        RejectionCode::Forbidden,
                        format!(
                            "task `{}` is already claimed by seat `{owner}`",
                            request.task_id
                        ),
                    ));
                }
            }
        }

        let next_assignee: Option<SeatId> = match &request.claimed_by_seat_id {
            None => existing.claimed_by_seat_id.clone(),
            Some(None) => None,
            Some(Some(seat_id)) => {
                validate_task_assignee_tx(&mut tx, &existing.project_id, seat_id).await?;
                Some(seat_id.clone())
            }
        };

        let title = next_title.as_deref().unwrap_or(&existing.title);
        let description_md = next_desc.as_deref().unwrap_or(&existing.description_md);
        let status = next_status.unwrap_or(existing.status);
        let assignee_changed = next_assignee != existing.claimed_by_seat_id;
        let content_changed = title != existing.title || description_md != existing.description_md;
        let next_seen_version = if next_assignee.as_ref() == Some(caller_seat_id) {
            existing.version + 1
        } else if assignee_changed {
            0
        } else if content_changed {
            existing.assignee_seen_version
        } else if existing.assignee_seen_version >= existing.version {
            existing.version + 1
        } else {
            existing.assignee_seen_version
        };
        let actor_root = seat_active_root_causal_id(
            &mut tx,
            caller_seat_id,
            &existing.project_id,
            self.daemon_epoch,
        )
        .await?;
        let now = Utc::now();

        let res = sqlx::query(
            "UPDATE whiteboard_tasks
             SET title = ?,
                 description_md = ?,
                 status = ?,
                 claimed_by_seat_id = ?,
                 assignee_seen_version = ?,
                 last_root_causal_id = ?,
                 version = version + 1,
                 updated_at = ?,
                 updated_at_ms = ?
             WHERE task_id = ? AND project_id = ? AND version = ?",
        )
        .bind(title)
        .bind(description_md)
        .bind(enum_str(&status)?)
        .bind(&next_assignee)
        .bind(next_seen_version)
        .bind(&actor_root)
        .bind(now.to_rfc3339())
        .bind(now.timestamp_millis())
        .bind(&request.task_id)
        .bind(&existing.project_id)
        .bind(request.expected_version)
        .execute(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        if res.rows_affected() != 1 {
            return Err(CoreError::rejected(
                RejectionCode::Conflict,
                format!(
                    "whiteboard task `{}` version mismatch (expected {})",
                    request.task_id, request.expected_version
                ),
            ));
        }

        let row = sqlx::query(
            "SELECT task_id, project_id, title, description_md, status, version, claimed_by_seat_id, assignee_seen_version, created_at, updated_at
             FROM whiteboard_tasks WHERE task_id = ?",
        )
        .bind(&request.task_id)
        .fetch_one(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        tx.commit()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        row_to_task(row)
    }

    /// Permanently deletes a Whiteboard task under optimistic locking (Desktop / authorized Companion).
    pub async fn delete_whiteboard_task_authorized(
        &self,
        principal: &Principal,
        task_id: &TaskId,
        expected_version: i64,
    ) -> CoreResult<ProjectId> {
        if matches!(principal, Principal::SeatMcp { .. }) {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                "agents cannot delete whiteboard tasks",
            ));
        }
        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        let existing = sqlx::query("SELECT project_id FROM whiteboard_tasks WHERE task_id = ?")
            .bind(task_id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?
            .ok_or_else(|| CoreError::NotFound(format!("whiteboard task `{task_id}`")))?;
        let project_id: ProjectId = existing.get("project_id");

        super::devices::verify_remote_grant_and_scope_tx(
            &mut tx,
            principal,
            "companion:write",
            Some(&project_id),
            None,
        )
        .await?;

        let res = sqlx::query(
            "DELETE FROM whiteboard_tasks WHERE task_id = ? AND project_id = ? AND version = ?",
        )
        .bind(task_id)
        .bind(&project_id)
        .bind(expected_version)
        .execute(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        if res.rows_affected() != 1 {
            return Err(CoreError::rejected(
                RejectionCode::Conflict,
                format!(
                    "whiteboard task `{task_id}` version mismatch (expected {expected_version})"
                ),
            ));
        }
        tx.commit()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        Ok(project_id)
    }

    /// Persists an immutable SHA-256 content-addressed artifact record (pinned by default).
    #[allow(clippy::too_many_arguments)]
    pub async fn pin_whiteboard_artifact(
        &self,
        project_id: &ProjectId,
        title: &str,
        sha256: &str,
        byte_size: i64,
        mime_type: &str,
        provenance: ArtifactProvenance,
        _internal_blob_path: &str,
        pinned_by_seat_id: Option<&SeatId>,
    ) -> CoreResult<WhiteboardArtifact> {
        self.pin_whiteboard_artifact_with_pin_authorized(
            &Principal::Desktop,
            project_id,
            title,
            sha256,
            byte_size,
            mime_type,
            provenance,
            _internal_blob_path,
            pinned_by_seat_id,
            true,
        )
        .await
    }

    /// Persists a SHA-256 content-addressed artifact record with explicit initial pin state.
    #[allow(clippy::too_many_arguments)]
    pub async fn pin_whiteboard_artifact_with_pin(
        &self,
        project_id: &ProjectId,
        title: &str,
        sha256: &str,
        byte_size: i64,
        mime_type: &str,
        provenance: ArtifactProvenance,
        _internal_blob_path: &str,
        pinned_by_seat_id: Option<&SeatId>,
        pinned: bool,
    ) -> CoreResult<WhiteboardArtifact> {
        self.pin_whiteboard_artifact_with_pin_authorized(
            &Principal::Desktop,
            project_id,
            title,
            sha256,
            byte_size,
            mime_type,
            provenance,
            _internal_blob_path,
            pinned_by_seat_id,
            pinned,
        )
        .await
    }

    /// Transactionally authorized artifact pinning verifying remote grant/scope and project existence
    /// inside the write transaction before committing (P0-07, P1-9).
    #[allow(clippy::too_many_arguments)]
    pub async fn pin_whiteboard_artifact_authorized(
        &self,
        principal: &Principal,
        project_id: &ProjectId,
        title: &str,
        sha256: &str,
        byte_size: i64,
        mime_type: &str,
        provenance: ArtifactProvenance,
        _internal_blob_path: &str,
        pinned_by_seat_id: Option<&SeatId>,
    ) -> CoreResult<WhiteboardArtifact> {
        self.pin_whiteboard_artifact_with_pin_authorized(
            principal,
            project_id,
            title,
            sha256,
            byte_size,
            mime_type,
            provenance,
            _internal_blob_path,
            pinned_by_seat_id,
            true,
        )
        .await
    }

    /// Transactionally authorized artifact creation with explicit initial `pinned` flag.
    #[allow(clippy::too_many_arguments)]
    pub async fn pin_whiteboard_artifact_with_pin_authorized(
        &self,
        principal: &Principal,
        project_id: &ProjectId,
        title: &str,
        sha256: &str,
        byte_size: i64,
        mime_type: &str,
        provenance: ArtifactProvenance,
        _internal_blob_path: &str,
        pinned_by_seat_id: Option<&SeatId>,
        pinned: bool,
    ) -> CoreResult<WhiteboardArtifact> {
        let now = Utc::now();
        let artifact_id = Uuid::new_v4().to_string();
        let (prov_kind, generated_producer, branch, commit_sha, rel_path) =
            split_artifact_provenance(&provenance);

        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;

        super::devices::verify_remote_grant_and_scope_tx(
            &mut tx,
            principal,
            "companion:write",
            Some(project_id.as_str()),
            None,
        )
        .await?;

        let exists: Option<i64> = sqlx::query_scalar("SELECT 1 FROM projects WHERE id = ?")
            .bind(project_id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        if exists.is_none() {
            return Err(CoreError::NotFound(format!("project `{project_id}`")));
        }

        sqlx::query(
            "INSERT INTO whiteboard_artifacts (artifact_id, project_id, title, sha256, byte_size, mime_type, provenance_kind, generated_producer, source_branch, source_commit_sha, source_rel_path, pinned_by_seat_id, created_at, created_at_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&artifact_id)
        .bind(project_id)
        .bind(title)
        .bind(sha256)
        .bind(byte_size)
        .bind(mime_type)
        .bind(prov_kind)
        .bind(&generated_producer)
        .bind(&branch)
        .bind(&commit_sha)
        .bind(&rel_path)
        .bind(pinned_by_seat_id)
        .bind(now.to_rfc3339())
        .bind(now.timestamp_millis())
        .execute(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        if !pinned {
            sqlx::query(
                "INSERT INTO whiteboard_artifact_pins (artifact_id, pinned, updated_at, updated_at_ms)
                 VALUES (?, 0, ?, ?)",
            )
            .bind(&artifact_id)
            .bind(now.to_rfc3339())
            .bind(now.timestamp_millis())
            .execute(&mut *tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        }

        tx.commit()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;

        Ok(WhiteboardArtifact {
            artifact_id,
            project_id: project_id.clone(),
            title: title.to_string(),
            sha256: sha256.to_string(),
            byte_size,
            mime_type: mime_type.to_string(),
            provenance,
            source_branch: branch,
            source_commit_sha: commit_sha,
            source_rel_path: rel_path,
            pinned_by_seat_id: pinned_by_seat_id.cloned(),
            created_at: now,
            pinned,
            version: 1,
            updated_at: Some(now),
        })
    }

    /// Saves a new version of an existing artifact created by `caller_seat_id`, keeping the same
    /// `artifact_id` so existing links open the newest version while retaining older versions.
    /// Agents may ONLY update artifacts they created themselves and NEVER user-uploaded artifacts.
    #[allow(clippy::too_many_arguments)]
    pub async fn update_whiteboard_artifact_version(
        &self,
        project_id: &ProjectId,
        artifact_id: &str,
        caller_seat_id: &SeatId,
        title: Option<&str>,
        sha256: &str,
        byte_size: i64,
        mime_type: &str,
        provenance: ArtifactProvenance,
        pin: Option<bool>,
    ) -> CoreResult<WhiteboardArtifact> {
        let now = Utc::now();
        let (prov_kind, generated_producer, branch, commit_sha, rel_path) =
            split_artifact_provenance(&provenance);

        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;

        let base = sqlx::query(
            "SELECT project_id, title, generated_producer, pinned_by_seat_id, created_at
             FROM whiteboard_artifacts
             WHERE artifact_id = ?",
        )
        .bind(artifact_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?
        .ok_or_else(|| CoreError::NotFound(format!("artifact `{artifact_id}`")))?;

        let base_project_id: String = base.get("project_id");
        if &base_project_id != project_id {
            return Err(CoreError::rejected(
                RejectionCode::CrossProjectDenied,
                format!("artifact `{artifact_id}` belongs to another project"),
            ));
        }

        let owner_seat_id: Option<String> = base.get("pinned_by_seat_id");
        let base_producer: Option<String> = base.get("generated_producer");
        if owner_seat_id.is_none() || base_producer.as_deref() == Some("upload") {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                "agents cannot update user-uploaded artifacts",
            ));
        }
        if owner_seat_id.as_deref() != Some(caller_seat_id.as_str()) {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                "agents can only update artifacts they created",
            ));
        }

        let latest_row: Option<(i64, String)> = sqlx::query_as(
            "SELECT version, title
             FROM whiteboard_artifact_versions
             WHERE artifact_id = ?
             ORDER BY version DESC
             LIMIT 1",
        )
        .bind(artifact_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        let base_title: String = base.get("title");
        let (prev_version, prev_title) = match latest_row {
            Some((v, t)) => (v, t),
            None => (1_i64, base_title),
        };
        let next_version_i64 = prev_version.checked_add(1).ok_or_else(|| {
            CoreError::rejected(RejectionCode::InvalidInput, "artifact version overflow")
        })?;
        let next_version = u32::try_from(next_version_i64).map_err(|_| {
            CoreError::rejected(RejectionCode::InvalidInput, "artifact version overflow")
        })?;
        let effective_title = title
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&prev_title)
            .to_owned();

        sqlx::query(
            "INSERT INTO whiteboard_artifact_versions (
                 artifact_id, version, title, sha256, byte_size, mime_type,
                 provenance_kind, generated_producer, source_branch, source_commit_sha,
                 source_rel_path, saved_by_seat_id, created_at, created_at_ms
             )
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(artifact_id)
        .bind(next_version_i64)
        .bind(&effective_title)
        .bind(sha256)
        .bind(byte_size)
        .bind(mime_type)
        .bind(prov_kind)
        .bind(&generated_producer)
        .bind(&branch)
        .bind(&commit_sha)
        .bind(&rel_path)
        .bind(caller_seat_id)
        .bind(now.to_rfc3339())
        .bind(now.timestamp_millis())
        .execute(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        if let Some(pinned_flag) = pin {
            sqlx::query(
                "INSERT INTO whiteboard_artifact_pins (artifact_id, pinned, updated_at, updated_at_ms)
                 VALUES (?, ?, ?, ?)
                 ON CONFLICT(artifact_id) DO UPDATE SET
                     pinned = excluded.pinned,
                     updated_at = excluded.updated_at,
                     updated_at_ms = excluded.updated_at_ms",
            )
            .bind(artifact_id)
            .bind(i64::from(pinned_flag))
            .bind(now.to_rfc3339())
            .bind(now.timestamp_millis())
            .execute(&mut *tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        }

        let pinned_int: i64 = sqlx::query_scalar(
            "SELECT COALESCE((SELECT pinned FROM whiteboard_artifact_pins WHERE artifact_id = ?), 1)",
        )
        .bind(artifact_id)
        .fetch_one(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        let created_raw: String = base.get("created_at");
        let created_at = parse_rfc3339(&created_raw)?;

        tx.commit()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;

        Ok(WhiteboardArtifact {
            artifact_id: artifact_id.to_owned(),
            project_id: project_id.clone(),
            title: effective_title,
            sha256: sha256.to_owned(),
            byte_size,
            mime_type: mime_type.to_owned(),
            provenance,
            source_branch: branch,
            source_commit_sha: commit_sha,
            source_rel_path: rel_path,
            pinned_by_seat_id: owner_seat_id,
            created_at,
            pinned: pinned_int != 0,
            version: next_version,
            updated_at: Some(now),
        })
    }

    /// Toggles whether an artifact is pinned on the project Whiteboard. Unpinning never deletes
    /// the artifact or breaks existing links to it.
    pub async fn set_whiteboard_artifact_pinned(
        &self,
        principal: &Principal,
        project_id: &ProjectId,
        artifact_id: &str,
        pinned: bool,
    ) -> CoreResult<WhiteboardArtifact> {
        let now = Utc::now();
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;

        super::devices::verify_remote_grant_and_scope_tx(
            &mut tx,
            principal,
            "companion:write",
            Some(project_id.as_str()),
            None,
        )
        .await?;

        let exists: Option<i64> = sqlx::query_scalar(
            "SELECT 1 FROM whiteboard_artifacts WHERE artifact_id = ? AND project_id = ?",
        )
        .bind(artifact_id)
        .bind(project_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        if exists.is_none() {
            return Err(CoreError::rejected(
                RejectionCode::NotFound,
                "artifact not found",
            ));
        }

        sqlx::query(
            "INSERT INTO whiteboard_artifact_pins (artifact_id, pinned, updated_at, updated_at_ms)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(artifact_id) DO UPDATE SET
                 pinned = excluded.pinned,
                 updated_at = excluded.updated_at,
                 updated_at_ms = excluded.updated_at_ms",
        )
        .bind(artifact_id)
        .bind(i64::from(pinned))
        .bind(now.to_rfc3339())
        .bind(now.timestamp_millis())
        .execute(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        let row = sqlx::query(sqlx::AssertSqlSafe(format!(
            "{LATEST_WHITEBOARD_ARTIFACT_SELECT} WHERE a.artifact_id = ? AND a.project_id = ?"
        )))
        .bind(artifact_id)
        .bind(project_id)
        .fetch_one(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        tx.commit()
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
        row_to_whiteboard_artifact(row)
    }

    /// Lists all saved versions of an artifact, newest first (version N down to 1).
    pub async fn list_whiteboard_artifact_versions(
        &self,
        project_id: &ProjectId,
        artifact_id: &str,
    ) -> CoreResult<Vec<ArtifactVersion>> {
        let base = sqlx::query(
            "SELECT sha256, byte_size, mime_type, pinned_by_seat_id, created_at
             FROM whiteboard_artifacts
             WHERE artifact_id = ? AND project_id = ?",
        )
        .bind(artifact_id)
        .bind(project_id)
        .fetch_optional(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?
        .ok_or_else(|| CoreError::rejected(RejectionCode::NotFound, "artifact not found"))?;

        let newer_rows = sqlx::query(
            "SELECT version, sha256, byte_size, mime_type, saved_by_seat_id, created_at
             FROM whiteboard_artifact_versions
             WHERE artifact_id = ?
             ORDER BY version DESC",
        )
        .bind(artifact_id)
        .fetch_all(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        let mut versions = Vec::with_capacity(newer_rows.len() + 1);
        for r in newer_rows {
            let ver_i64: i64 = r.get("version");
            let version = u32::try_from(ver_i64)
                .map_err(|_| CoreError::Storage(format!("invalid artifact version {ver_i64}")))?;
            let created_raw: String = r.get("created_at");
            versions.push(ArtifactVersion {
                version,
                sha256: r.get("sha256"),
                byte_size: r.get("byte_size"),
                mime_type: r.get("mime_type"),
                saved_by_seat_id: r.get("saved_by_seat_id"),
                created_at: parse_rfc3339(&created_raw)?,
            });
        }
        let base_created_raw: String = base.get("created_at");
        versions.push(ArtifactVersion {
            version: 1,
            sha256: base.get("sha256"),
            byte_size: base.get("byte_size"),
            mime_type: base.get("mime_type"),
            saved_by_seat_id: base.get("pinned_by_seat_id"),
            created_at: parse_rfc3339(&base_created_raw)?,
        });
        Ok(versions)
    }

    /// Reads either the newest version (`version = None`) or a specific version (`version = Some(v)`)
    /// of a project's artifact. Works identically for pinned and unpinned artifacts.
    pub async fn get_whiteboard_artifact_version(
        &self,
        project_id: &ProjectId,
        artifact_id: &str,
        version: Option<u32>,
    ) -> CoreResult<Option<WhiteboardArtifact>> {
        let row = match version {
            None => {
                sqlx::query(sqlx::AssertSqlSafe(format!(
                    "{LATEST_WHITEBOARD_ARTIFACT_SELECT} WHERE a.artifact_id = ? AND a.project_id = ?"
                )))
                .bind(artifact_id)
                .bind(project_id)
                .fetch_optional(&self.pool)
                .await
                .map_err(|e| CoreError::Storage(e.to_string()))?
            }
            Some(0) => None,
            Some(1) => {
                sqlx::query(
                    "SELECT
                         a.artifact_id,
                         a.project_id,
                         a.title,
                         a.sha256,
                         a.byte_size,
                         a.mime_type,
                         a.provenance_kind,
                         a.generated_producer,
                         a.source_branch,
                         a.source_commit_sha,
                         a.source_rel_path,
                         a.pinned_by_seat_id,
                         a.created_at,
                         COALESCE(p.pinned, 1) AS pinned,
                         1 AS version,
                         a.created_at AS updated_at
                     FROM whiteboard_artifacts a
                     LEFT JOIN whiteboard_artifact_pins p ON p.artifact_id = a.artifact_id
                     WHERE a.artifact_id = ? AND a.project_id = ?",
                )
                .bind(artifact_id)
                .bind(project_id)
                .fetch_optional(&self.pool)
                .await
                .map_err(|e| CoreError::Storage(e.to_string()))?
            }
            Some(v) => {
                sqlx::query(
                    "SELECT
                         a.artifact_id,
                         a.project_id,
                         lv.title,
                         lv.sha256,
                         lv.byte_size,
                         lv.mime_type,
                         lv.provenance_kind,
                         lv.generated_producer,
                         lv.source_branch,
                         lv.source_commit_sha,
                         lv.source_rel_path,
                         a.pinned_by_seat_id,
                         a.created_at,
                         COALESCE(p.pinned, 1) AS pinned,
                         lv.version,
                         lv.created_at AS updated_at
                     FROM whiteboard_artifacts a
                     JOIN whiteboard_artifact_versions lv
                         ON lv.artifact_id = a.artifact_id AND lv.version = ?
                     LEFT JOIN whiteboard_artifact_pins p ON p.artifact_id = a.artifact_id
                     WHERE a.artifact_id = ? AND a.project_id = ?",
                )
                .bind(i64::from(v))
                .bind(artifact_id)
                .bind(project_id)
                .fetch_optional(&self.pool)
                .await
                .map_err(|e| CoreError::Storage(e.to_string()))?
            }
        };
        row.map(row_to_whiteboard_artifact).transpose()
    }

    pub async fn get_whiteboard_artifact(
        &self,
        artifact_id: &str,
    ) -> CoreResult<Option<WhiteboardArtifact>> {
        let row = sqlx::query(sqlx::AssertSqlSafe(format!(
            "{LATEST_WHITEBOARD_ARTIFACT_SELECT} WHERE a.artifact_id = ?"
        )))
        .bind(artifact_id)
        .fetch_optional(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        row.map(row_to_whiteboard_artifact).transpose()
    }

    pub async fn list_whiteboard_artifacts(
        &self,
        project_id: &ProjectId,
    ) -> CoreResult<Vec<WhiteboardArtifact>> {
        let rows = sqlx::query(sqlx::AssertSqlSafe(format!(
            "{LATEST_WHITEBOARD_ARTIFACT_SELECT}
             WHERE a.project_id = ?
             ORDER BY COALESCE(lv.created_at_ms, a.created_at_ms) DESC, a.created_at_ms DESC"
        )))
        .bind(project_id)
        .fetch_all(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        rows.into_iter().map(row_to_whiteboard_artifact).collect()
    }
}

const LATEST_WHITEBOARD_ARTIFACT_SELECT: &str = "SELECT
    a.artifact_id,
    a.project_id,
    COALESCE(lv.title, a.title) AS title,
    COALESCE(lv.sha256, a.sha256) AS sha256,
    COALESCE(lv.byte_size, a.byte_size) AS byte_size,
    COALESCE(lv.mime_type, a.mime_type) AS mime_type,
    COALESCE(lv.provenance_kind, a.provenance_kind) AS provenance_kind,
    CASE WHEN lv.version IS NOT NULL THEN lv.generated_producer ELSE a.generated_producer END AS generated_producer,
    CASE WHEN lv.version IS NOT NULL THEN lv.source_branch ELSE a.source_branch END AS source_branch,
    CASE WHEN lv.version IS NOT NULL THEN lv.source_commit_sha ELSE a.source_commit_sha END AS source_commit_sha,
    COALESCE(lv.source_rel_path, a.source_rel_path) AS source_rel_path,
    a.pinned_by_seat_id,
    a.created_at,
    COALESCE(p.pinned, 1) AS pinned,
    COALESCE(lv.version, 1) AS version,
    COALESCE(lv.created_at, a.created_at) AS updated_at
FROM whiteboard_artifacts a
LEFT JOIN whiteboard_artifact_pins p ON p.artifact_id = a.artifact_id
LEFT JOIN whiteboard_artifact_versions lv
    ON lv.artifact_id = a.artifact_id
   AND lv.version = (
       SELECT MAX(v.version) FROM whiteboard_artifact_versions v WHERE v.artifact_id = a.artifact_id
   )";

fn split_artifact_provenance(
    provenance: &ArtifactProvenance,
) -> (
    &'static str,
    Option<String>,
    Option<String>,
    Option<String>,
    String,
) {
    match provenance {
        ArtifactProvenance::Repository {
            branch,
            commit_sha,
            rel_path,
        } => (
            "repository",
            None,
            Some(branch.clone()),
            Some(commit_sha.clone()),
            rel_path.clone(),
        ),
        ArtifactProvenance::Generated { producer, rel_path } => (
            "generated",
            Some(producer.clone()),
            None,
            None,
            rel_path.clone(),
        ),
    }
}

fn row_to_whiteboard_artifact(r: sqlx::sqlite::SqliteRow) -> CoreResult<WhiteboardArtifact> {
    let prov_kind: String = r.get("provenance_kind");
    let generated_producer: Option<String> = r.get("generated_producer");
    let branch: Option<String> = r.get("source_branch");
    let commit: Option<String> = r.get("source_commit_sha");
    let rel_path: String = r.get("source_rel_path");
    let provenance = if prov_kind == "repository" {
        ArtifactProvenance::Repository {
            branch: branch.clone().unwrap_or_default(),
            commit_sha: commit.clone().unwrap_or_default(),
            rel_path: rel_path.clone(),
        }
    } else {
        ArtifactProvenance::Generated {
            producer: generated_producer.unwrap_or_else(|| "guild".to_string()),
            rel_path: rel_path.clone(),
        }
    };
    let created_raw: String = r.get("created_at");
    let updated_raw: String = r.get("updated_at");
    let pinned_int: i64 = r.get("pinned");
    let version_i64: i64 = r.get("version");
    let version = u32::try_from(version_i64)
        .map_err(|_| CoreError::Storage(format!("invalid artifact version {version_i64}")))?;
    Ok(WhiteboardArtifact {
        artifact_id: r.get("artifact_id"),
        project_id: r.get("project_id"),
        title: r.get("title"),
        sha256: r.get("sha256"),
        byte_size: r.get("byte_size"),
        mime_type: r.get("mime_type"),
        provenance,
        source_branch: branch,
        source_commit_sha: commit,
        source_rel_path: rel_path,
        pinned_by_seat_id: r.get("pinned_by_seat_id"),
        created_at: parse_rfc3339(&created_raw)?,
        pinned: pinned_int != 0,
        version,
        updated_at: Some(parse_rfc3339(&updated_raw)?),
    })
}

fn row_to_whiteboard_post(r: sqlx::sqlite::SqliteRow) -> CoreResult<WhiteboardPost> {
    let ch_raw: String = r.get("channel");
    let mentions_raw: String = r.get("mention_seat_ids_json");
    let created_raw: String = r.get("created_at");
    Ok(WhiteboardPost {
        post_id: r.get("post_id"),
        seq: r.get("seq"),
        project_id: r.get("project_id"),
        channel: parse_enum(&ch_raw)?,
        source_instance_id: r.get("source_instance_id"),
        native_object_id: r.get("native_object_id"),
        native_watermark: r.get("native_watermark"),
        author_seat_id: r.get("author_seat_id"),
        author_label: r.get("author_label"),
        from_user: r.get("from_user"),
        content_md: r.get("content_md"),
        mention_seat_ids: serde_json::from_str(&mentions_raw)?,
        root_causal_id: r.get("root_causal_id"),
        created_at: parse_rfc3339(&created_raw)?,
        notice: notice_from_row(&r),
    })
}

/// Keeps a post unless it is a notice about none of the viewer's seats (recipient, or the sender
/// of a gift). Binds the seat list (JSON array, or NULL for every seat) twice.
const NOTICE_VISIBLE: &str = "AND (p.notice_kind IS NULL OR ? IS NULL OR EXISTS (
    SELECT 1 FROM json_each(?) j WHERE j.value IN (
        json_extract(p.notice_json, '$.recipientSeatId'),
        json_extract(p.notice_json, '$.metadata.senderSeatId'))))";

fn notice_seats_json(seats: Option<&[SeatId]>) -> CoreResult<Option<String>> {
    Ok(seats.map(serde_json::to_string).transpose()?)
}

/// A notice that does not parse (written by a newer app) shows as a plain post.
fn notice_from_row(r: &sqlx::sqlite::SqliteRow) -> Option<crate::mailbox::WhiteboardNotice> {
    let raw: Option<String> = r.try_get("notice_json").ok().flatten();
    serde_json::from_str(raw.as_deref()?).ok()
}

fn row_to_task(r: sqlx::sqlite::SqliteRow) -> CoreResult<WhiteboardTask> {
    let st_raw: String = r.get("status");
    let created_raw: String = r.get("created_at");
    let updated_raw: String = r.get("updated_at");
    Ok(WhiteboardTask {
        task_id: r.get("task_id"),
        project_id: r.get("project_id"),
        title: r.get("title"),
        description_md: r.get("description_md"),
        status: parse_enum(&st_raw)?,
        version: r.get("version"),
        claimed_by_seat_id: r.get("claimed_by_seat_id"),
        assignee_seen_version: r.get("assignee_seen_version"),
        created_at: parse_rfc3339(&created_raw)?,
        updated_at: parse_rfc3339(&updated_raw)?,
    })
}

/// Allocates a strictly monotonic per-project whiteboard sequence number using
/// `whiteboard_project_sequences` so deleted posts NEVER cause sequence reuse (P1-07).
pub(super) async fn allocate_next_whiteboard_seq_tx(
    conn: &mut sqlx::SqliteConnection,
    project_id: &ProjectId,
) -> CoreResult<i64> {
    let next_seq: i64 = sqlx::query_scalar(
        "INSERT INTO whiteboard_project_sequences (project_id, last_seq)
         VALUES (?, COALESCE((SELECT MAX(seq) FROM whiteboard_posts WHERE project_id = ?), 0) + 1)
         ON CONFLICT(project_id) DO UPDATE SET
           last_seq = MAX(
               whiteboard_project_sequences.last_seq,
               COALESCE((SELECT MAX(seq) FROM whiteboard_posts WHERE project_id = excluded.project_id), 0)
           ) + 1
         RETURNING last_seq",
    )
    .bind(project_id)
    .bind(project_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(|e| CoreError::Storage(e.to_string()))?;
    Ok(next_seq)
}

const MAX_TASK_TITLE_CHARS: usize = 200;
const MAX_TASK_DESCRIPTION_CHARS: usize = 8000;

fn validate_task_title(raw: &str) -> CoreResult<String> {
    let stripped = crate::redaction::strip_bidi_overrides(raw);
    let trimmed = stripped.trim();
    if trimmed.is_empty()
        || trimmed.chars().count() > MAX_TASK_TITLE_CHARS
        || trimmed.chars().any(char::is_control)
    {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            format!("task title must be 1..={MAX_TASK_TITLE_CHARS} non-control characters"),
        ));
    }
    Ok(trimmed.to_owned())
}

fn validate_task_description(raw: &str) -> CoreResult<String> {
    let stripped = crate::redaction::strip_bidi_overrides(raw);
    if stripped.chars().count() > MAX_TASK_DESCRIPTION_CHARS {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            format!("task description exceeds {MAX_TASK_DESCRIPTION_CHARS} characters"),
        ));
    }
    Ok(stripped)
}

async fn task_actor_root_causal_id(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    principal: &Principal,
    project_id: &ProjectId,
    daemon_epoch: crate::ids::DaemonEpoch,
) -> CoreResult<Option<String>> {
    let Principal::SeatMcp {
        seat_id,
        connection_id,
    } = principal
    else {
        return Ok(None);
    };
    Ok(
        super::inbox::sender_lineage(tx, seat_id, project_id, connection_id, daemon_epoch)
            .await?
            .map(|(root_id, _)| root_id),
    )
}

async fn seat_active_root_causal_id(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    seat_id: &SeatId,
    project_id: &ProjectId,
    daemon_epoch: crate::ids::DaemonEpoch,
) -> CoreResult<Option<String>> {
    sqlx::query_scalar(
        "SELECT root_causal_id FROM operations
         WHERE seat_id = ? AND project_id = ? AND daemon_epoch = ?
           AND state IN ('dispatching', 'accepted', 'cancelling')
         ORDER BY created_at_ms DESC LIMIT 1",
    )
    .bind(seat_id)
    .bind(project_id)
    .bind(daemon_epoch)
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| CoreError::Storage(e.to_string()))
}

async fn validate_task_assignee_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    project_id: &ProjectId,
    seat_id: &SeatId,
) -> CoreResult<()> {
    let row: Option<(String, String)> =
        sqlx::query_as("SELECT project_id, lifecycle_state FROM seat_instances WHERE seat_id = ?")
            .bind(seat_id)
            .fetch_optional(&mut **tx)
            .await
            .map_err(|e| CoreError::Storage(e.to_string()))?;
    let Some((seat_project_id, lifecycle_state)) = row else {
        return Err(CoreError::NotFound(format!("seat `{seat_id}`")));
    };
    if &seat_project_id != project_id {
        return Err(CoreError::rejected(
            RejectionCode::CrossProjectDenied,
            format!("seat `{seat_id}` does not belong to project `{project_id}`"),
        ));
    }
    if lifecycle_state != "active" {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            format!("seat `{seat_id}` is not active"),
        ));
    }
    Ok(())
}

#[cfg(test)]
mod read_unread_tests {
    use super::*;
    use std::path::Path;

    #[tokio::test]
    async fn seen_version_respects_concurrent_edit_and_human_reopen_marks_unread() {
        let store = SqliteStore::open(Path::new("unused"), true).await.unwrap();
        store.seed_starter_campus_if_empty().await.unwrap();
        let project_id: ProjectId = "proj-starter-guild".into();
        let seat_id: SeatId = "seat-claude-lead".into();

        // 1. Create assigned task (v1, seen=0).
        let t1 = store
            .create_whiteboard_task_with_assignee_authorized(
                &Principal::Desktop,
                &project_id,
                "Initial task",
                "Spec v1",
                Some(&seat_id),
            )
            .await
            .unwrap();
        assert_eq!(t1.version, 1);
        assert_eq!(t1.assignee_seen_version, 0);

        // Concurrent human edit bumps task to v2 while agent only read snapshot at v1.
        let t2 = store
            .update_whiteboard_task_authorized(
                &Principal::Desktop,
                &UpdateWhiteboardTaskRequest {
                    task_id: t1.task_id.clone(),
                    expected_version: t1.version,
                    title: None,
                    description_md: Some("Spec v2 with new requirements".into()),
                    status: None,
                    claimed_by_seat_id: None,
                },
            )
            .await
            .unwrap();
        assert_eq!(t2.version, 2);
        assert_eq!(t2.assignee_seen_version, 0);

        // Marking seen at v1 must only advance assignee_seen_version to 1 (leaving v2 unread!).
        let updated = store
            .mark_whiteboard_tasks_seen_by_assignee(
                &project_id,
                &seat_id,
                &[(t1.task_id.clone(), 1)],
            )
            .await
            .unwrap();
        assert_eq!(updated, 1);
        let after_v1 = store
            .list_whiteboard_tasks(&project_id)
            .await
            .unwrap()
            .into_iter()
            .find(|t| t.task_id == t1.task_id)
            .unwrap();
        assert_eq!(after_v1.version, 2);
        assert_eq!(after_v1.assignee_seen_version, 1);

        // Mark seen at v2, move to review, then human reopens review -> in_progress.
        store
            .mark_whiteboard_tasks_seen_by_assignee(
                &project_id,
                &seat_id,
                &[(t1.task_id.clone(), 2)],
            )
            .await
            .unwrap();
        let in_review = store
            .update_whiteboard_task_authorized(
                &Principal::Desktop,
                &UpdateWhiteboardTaskRequest {
                    task_id: t1.task_id.clone(),
                    expected_version: 2,
                    title: None,
                    description_md: None,
                    status: Some(WhiteboardTaskStatus::Review),
                    claimed_by_seat_id: None,
                },
            )
            .await
            .unwrap();
        assert_eq!(in_review.version, 3);
        assert_eq!(in_review.assignee_seen_version, 3);

        // Human requests changes (review -> in_progress): must leave assignee_seen_version behind!
        let reopened = store
            .update_whiteboard_task_authorized(
                &Principal::Desktop,
                &UpdateWhiteboardTaskRequest {
                    task_id: t1.task_id.clone(),
                    expected_version: 3,
                    title: None,
                    description_md: None,
                    status: Some(WhiteboardTaskStatus::InProgress),
                    claimed_by_seat_id: None,
                },
            )
            .await
            .unwrap();
        assert_eq!(reopened.version, 4);
        assert_eq!(reopened.assignee_seen_version, 3);
        assert!(reopened.assignee_seen_version < reopened.version);
    }

    #[tokio::test]
    async fn artifact_pins_versions_and_ownership_guards() {
        let store = SqliteStore::open(Path::new("unused"), true).await.unwrap();
        store.seed_starter_campus_if_empty().await.unwrap();
        let project_id: ProjectId = "proj-starter-guild".into();
        let owner_seat: SeatId = "seat-claude-lead".into();
        let other_seat: SeatId = "seat-gpt-lead".into();

        // 1. Agent saves an unpinned artifact (v1, pinned = false).
        let unpinned = store
            .pin_whiteboard_artifact_with_pin(
                &project_id,
                "Draft Report",
                &"a".repeat(64),
                12,
                "text/markdown",
                ArtifactProvenance::Generated {
                    producer: "Claude".into(),
                    rel_path: "draft.md".into(),
                },
                "ignored",
                Some(&owner_seat),
                false,
            )
            .await
            .unwrap();
        assert!(!unpinned.pinned);
        assert_eq!(unpinned.version, 1);

        // Snapshot list still returns unpinned artifact with pinned = false.
        let list = store.list_whiteboard_artifacts(&project_id).await.unwrap();
        assert_eq!(list.len(), 1);
        assert!(!list[0].pinned);
        assert_eq!(list[0].artifact_id, unpinned.artifact_id);

        // 2. Owner updates artifact -> same artifact_id, version 2, preserves pinned = false.
        let v2 = store
            .update_whiteboard_artifact_version(
                &project_id,
                &unpinned.artifact_id,
                &owner_seat,
                Some("Final Report"),
                &"b".repeat(64),
                24,
                "text/markdown",
                ArtifactProvenance::Generated {
                    producer: "Claude".into(),
                    rel_path: "final.md".into(),
                },
                None,
            )
            .await
            .unwrap();
        assert_eq!(v2.artifact_id, unpinned.artifact_id);
        assert_eq!(v2.version, 2);
        assert_eq!(v2.title, "Final Report");
        assert!(!v2.pinned);

        // Still only 1 entry in snapshot, pointing to newest version.
        let list = store.list_whiteboard_artifacts(&project_id).await.unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].version, 2);
        assert_eq!(list[0].sha256, "b".repeat(64));

        // Version history lists newest first (2, 1) and both versions are individually readable.
        let versions = store
            .list_whiteboard_artifact_versions(&project_id, &unpinned.artifact_id)
            .await
            .unwrap();
        assert_eq!(versions.len(), 2);
        assert_eq!(versions[0].version, 2);
        assert_eq!(versions[0].sha256, "b".repeat(64));
        assert_eq!(versions[1].version, 1);
        assert_eq!(versions[1].sha256, "a".repeat(64));

        let read_v1 = store
            .get_whiteboard_artifact_version(&project_id, &unpinned.artifact_id, Some(1))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(read_v1.version, 1);
        assert_eq!(read_v1.sha256, "a".repeat(64));
        let read_latest = store
            .get_whiteboard_artifact_version(&project_id, &unpinned.artifact_id, None)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(read_latest.version, 2);
        assert_eq!(read_latest.sha256, "b".repeat(64));

        // 3. Pinning and unpinning toggles pin state without dropping content or breaking reads.
        let pinned = store
            .set_whiteboard_artifact_pinned(&Principal::Desktop, &project_id, &unpinned.artifact_id, true)
            .await
            .unwrap();
        assert!(pinned.pinned);
        assert_eq!(pinned.version, 2);
        let unpinned_again = store
            .set_whiteboard_artifact_pinned(&Principal::Desktop, &project_id, &unpinned.artifact_id, false)
            .await
            .unwrap();
        assert!(!unpinned_again.pinned);
        assert!(store
            .get_whiteboard_artifact_version(&project_id, &unpinned.artifact_id, None)
            .await
            .unwrap()
            .is_some());

        // 4. Another seat CANNOT update owner's artifact.
        let err_other = store
            .update_whiteboard_artifact_version(
                &project_id,
                &unpinned.artifact_id,
                &other_seat,
                None,
                &"c".repeat(64),
                10,
                "text/markdown",
                ArtifactProvenance::Generated {
                    producer: "GPT".into(),
                    rel_path: "hijack.md".into(),
                },
                None,
            )
            .await
            .unwrap_err();
        assert_eq!(err_other.to_wire_rejection().code, RejectionCode::Forbidden);

        // 5. User-uploaded artifact (pinned_by_seat_id = None) CANNOT be updated by any agent.
        let upload = store
            .pin_whiteboard_artifact(
                &project_id,
                "User Screenshot",
                &"d".repeat(64),
                100,
                "image/png",
                ArtifactProvenance::Generated {
                    producer: "upload".into(),
                    rel_path: "shot.png".into(),
                },
                "ignored",
                None,
            )
            .await
            .unwrap();
        assert!(upload.pinned);
        let err_upload = store
            .update_whiteboard_artifact_version(
                &project_id,
                &upload.artifact_id,
                &owner_seat,
                None,
                &"e".repeat(64),
                100,
                "image/png",
                ArtifactProvenance::Generated {
                    producer: "Claude".into(),
                    rel_path: "shot.png".into(),
                },
                None,
            )
            .await
            .unwrap_err();
        assert_eq!(err_upload.to_wire_rejection().code, RejectionCode::Forbidden);
    }
}
