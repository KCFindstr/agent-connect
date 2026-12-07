//! Project-Scoped Whiteboard, Native Projection Isolation, Optimistic Quest Cards,
//! Immutable Artifacts (§3.5, §6.3, §6.5, P1-8, P1-9).

use chrono::Utc;
use sqlx::Row;
use uuid::Uuid;

use crate::error::{CoreError, CoreResult, RejectionCode};
use crate::ids::{ProjectId, RootCausalId, SeatId, TaskId};
use crate::inbox::InboxKind;
use crate::policy::Principal;
use crate::whiteboard::{
    ArtifactProvenance, GuildBoardDeltaPage, WhiteboardArtifact, WhiteboardChannel, WhiteboardPost,
    WhiteboardTask, WhiteboardTaskStatus,
};

use super::{enum_str, parse_enum, parse_rfc3339, SqliteStore};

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
        let (family, family_project): (String, Option<String>) = sqlx::query_as(
            "SELECT f.root_id, f.project_id FROM causal_roots r
             JOIN causal_roots f ON f.root_id = COALESCE(r.origin_root_id, r.root_id)
             WHERE r.root_id = ?",
        )
        .bind(&sender_root)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?
        .unwrap_or_else(|| (sender_root.clone(), Some(sender_project_id.clone())));
        let now = Utc::now();
        let text = super::inbox::prepare_peer_message(content).0;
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
        .enqueue(&mut tx, &targets)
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
                content_md: text,
                mention_seat_ids: targets,
                root_causal_id: Some(root),
                created_at: now,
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
            safe_text = Some(if kind == InboxKind::Mention {
                super::inbox::clean_peer_text(content_md, usize::MAX)
            } else {
                super::inbox::prepare_peer_message(content_md).0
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

        sqlx::query(
            "INSERT INTO whiteboard_posts (post_id, seq, project_id, channel, author_seat_id, author_label, content_md, mention_seat_ids_json, root_causal_id, created_at, created_at_ms)
             VALUES (?, ?, ?, 'guild', ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&post_id)
        .bind(next_seq)
        .bind(project_id)
        .bind(author_seat_id)
        .bind(author_label)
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
                content_md: content_md.to_string(),
                mention_seat_ids: targets,
                root_causal_id: root_causal_id.cloned(),
                created_at: now,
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
            "SELECT COALESCE(MAX(seq), 0) FROM whiteboard_posts WHERE project_id = ? AND channel = 'guild'",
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
            "SELECT post_id, seq, project_id, channel, source_instance_id, native_object_id, native_watermark, author_seat_id, author_label, content_md, mention_seat_ids_json, root_causal_id, created_at
             FROM whiteboard_posts
             WHERE project_id = ? AND channel = 'guild' AND seq > ?
             ORDER BY seq ASC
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

    /// UI-only read of `[Guild]` or `native_projection` posts for the full-screen Whiteboard modal.
    pub async fn list_whiteboard_posts_for_ui(
        &self,
        project_id: &ProjectId,
        channel: Option<WhiteboardChannel>,
        limit: u32,
    ) -> CoreResult<Vec<WhiteboardPost>> {
        let lim = i64::from(limit.clamp(1, 200));
        let rows = if let Some(ch) = channel {
            sqlx::query(
                "SELECT post_id, seq, project_id, channel, source_instance_id, native_object_id, native_watermark, author_seat_id, author_label, content_md, mention_seat_ids_json, root_causal_id, created_at
                 FROM whiteboard_posts WHERE project_id = ? AND channel = ? ORDER BY seq DESC LIMIT ?",
            )
            .bind(project_id)
            .bind(enum_str(&ch)?)
            .bind(lim)
            .fetch_all(&self.pool)
            .await
        } else {
            sqlx::query(
                "SELECT post_id, seq, project_id, channel, source_instance_id, native_object_id, native_watermark, author_seat_id, author_label, content_md, mention_seat_ids_json, root_causal_id, created_at
                 FROM whiteboard_posts WHERE project_id = ? ORDER BY seq DESC LIMIT ?",
            )
            .bind(project_id)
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

        let now = Utc::now();
        let task = WhiteboardTask {
            task_id: Uuid::new_v4().to_string(),
            project_id: project_id.clone(),
            title: title.to_string(),
            description_md: description_md.to_string(),
            status: WhiteboardTaskStatus::Todo,
            version: 1,
            claimed_by_seat_id: None,
            created_at: now,
            updated_at: now,
        };
        sqlx::query(
            "INSERT INTO whiteboard_tasks (task_id, project_id, title, description_md, status, version, created_at, created_at_ms, updated_at, updated_at_ms)
             VALUES (?, ?, ?, ?, 'todo', 1, ?, ?, ?, ?)",
        )
        .bind(&task.task_id)
        .bind(&task.project_id)
        .bind(&task.title)
        .bind(&task.description_md)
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
            "SELECT task_id, project_id, title, description_md, status, version, claimed_by_seat_id, created_at, updated_at
             FROM whiteboard_tasks WHERE project_id = ? ORDER BY created_at_ms ASC",
        )
        .bind(project_id)
        .fetch_all(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;
        rows.into_iter().map(row_to_task).collect()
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
        let effective_status = if is_seat_mcp && requested_status == WhiteboardTaskStatus::Done {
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
            "SELECT project_id, claimed_by_seat_id, version FROM whiteboard_tasks WHERE task_id = ?",
        )
        .bind(task_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?
        .ok_or_else(|| CoreError::NotFound(format!("whiteboard task `{task_id}`")))?;

        let task_project_id: String = existing.get("project_id");
        if let Some(pid) = scoped_project_id {
            if &task_project_id != pid {
                return Err(CoreError::rejected(
                    RejectionCode::CrossProjectDenied,
                    format!("task `{task_id}` does not belong to project `{pid}`"),
                ));
            }
        }
        if is_seat_mcp {
            let current_owner: Option<String> = existing.get("claimed_by_seat_id");
            if let (Some(owner), Some(caller)) = (current_owner.as_deref(), claim_seat_id) {
                if owner != caller.as_str() {
                    return Err(CoreError::rejected(
                        RejectionCode::Forbidden,
                        format!("task `{task_id}` is already claimed by seat `{owner}`"),
                    ));
                }
            }
        }

        let now = Utc::now();
        let res = sqlx::query(
            "UPDATE whiteboard_tasks
             SET status = ?,
                 version = version + 1,
                 claimed_by_seat_id = COALESCE(?, claimed_by_seat_id),
                 updated_at = ?,
                 updated_at_ms = ?
             WHERE task_id = ? AND project_id = ? AND version = ?",
        )
        .bind(enum_str(&effective_status)?)
        .bind(claim_seat_id)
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
            "SELECT task_id, project_id, title, description_md, status, version, claimed_by_seat_id, created_at, updated_at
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

    /// Persists an immutable SHA-256 content-addressed artifact record (omitting internal `blob_path` from DTO, P1-9).
    #[allow(clippy::too_many_arguments)]
    pub async fn pin_whiteboard_artifact(
        &self,
        project_id: &ProjectId,
        title: &str,
        sha256: &str,
        byte_size: i64,
        mime_type: &str,
        provenance: ArtifactProvenance,
        internal_blob_path: &str,
        pinned_by_seat_id: Option<&SeatId>,
    ) -> CoreResult<WhiteboardArtifact> {
        self.pin_whiteboard_artifact_authorized(
            &Principal::Desktop,
            project_id,
            title,
            sha256,
            byte_size,
            mime_type,
            provenance,
            internal_blob_path,
            pinned_by_seat_id,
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
        internal_blob_path: &str,
        pinned_by_seat_id: Option<&SeatId>,
    ) -> CoreResult<WhiteboardArtifact> {
        let now = Utc::now();
        let artifact_id = Uuid::new_v4().to_string();
        let (prov_kind, generated_producer, branch, commit_sha, rel_path) = match &provenance {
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
        };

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
            "INSERT INTO whiteboard_artifacts (artifact_id, project_id, title, sha256, byte_size, mime_type, provenance_kind, generated_producer, source_branch, source_commit_sha, source_rel_path, blob_path, pinned_by_seat_id, created_at, created_at_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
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
        .bind(internal_blob_path)
        .bind(pinned_by_seat_id)
        .bind(now.to_rfc3339())
        .bind(now.timestamp_millis())
        .execute(&mut *tx)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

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
        })
    }

    pub async fn get_whiteboard_artifact(
        &self,
        artifact_id: &str,
    ) -> CoreResult<Option<WhiteboardArtifact>> {
        let row = sqlx::query(
            "SELECT artifact_id, project_id, title, sha256, byte_size, mime_type, provenance_kind, generated_producer, source_branch, source_commit_sha, source_rel_path, pinned_by_seat_id, created_at
             FROM whiteboard_artifacts WHERE artifact_id = ?",
        )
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
        let rows = sqlx::query(
            "SELECT artifact_id, project_id, title, sha256, byte_size, mime_type, provenance_kind, generated_producer, source_branch, source_commit_sha, source_rel_path, pinned_by_seat_id, created_at
             FROM whiteboard_artifacts WHERE project_id = ? ORDER BY created_at_ms DESC",
        )
        .bind(project_id)
        .fetch_all(&self.pool)
        .await
        .map_err(|e| CoreError::Storage(e.to_string()))?;

        rows.into_iter().map(row_to_whiteboard_artifact).collect()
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
        content_md: r.get("content_md"),
        mention_seat_ids: serde_json::from_str(&mentions_raw)?,
        root_causal_id: r.get("root_causal_id"),
        created_at: parse_rfc3339(&created_raw)?,
    })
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
        created_at: parse_rfc3339(&created_raw)?,
        updated_at: parse_rfc3339(&updated_raw)?,
    })
}

/// Allocates a strictly monotonic per-project whiteboard sequence number using
/// `whiteboard_project_sequences` so deleted posts NEVER cause sequence reuse (P1-07).
async fn allocate_next_whiteboard_seq_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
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
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| CoreError::Storage(e.to_string()))?;
    Ok(next_seq)
}
