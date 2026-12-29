//! Agent mailbox storage and Whiteboard notices (GitHub issue #32). Writing a notice touches only
//! `whiteboard_posts` and `agent_mailbox_items`: never the inbox, the prompt queue or a turn.
//! Reading the mailbox also delivers the messages waiting in the inbox and marks quests seen.

use chrono::{DateTime, Utc};
use serde_json::Value;
use sqlx::{Row, SqliteConnection};
use uuid::Uuid;

use crate::error::CoreResult;
use crate::ids::SeatId;
use crate::mailbox::{
    encode_cursor, render_notice_text, MailboxItem, MailboxKind, MailboxPage, MailboxQuery,
    MailboxUnread, NewNotice, NoticeDelivery, NoticeNames, NoticeRetraction, WhiteboardNotice, MAILBOX_MAX_LIMIT,
    MAILBOX_RETENTION_PER_SEAT, MAILBOX_TASKS,
};
use crate::whiteboard::{WhiteboardChannel, WhiteboardPost};

use super::coins::stamp;
use super::history::storage;
use super::{parse_rfc3339, SqliteStore};

/// Author label of notice posts. Clients render notices from `notice`, not from this.
const NOTICE_AUTHOR_LABEL: &str = "Guild";

/// Notice posts about `?2` of the kinds in `?1`: by the post's own source (survives pruning of
/// the mailbox item), or through the mailbox item. Each half has its own index.
pub(super) const RETRACT_POSTS_SQL: &str = "
    SELECT post_id, project_id FROM whiteboard_posts
    WHERE notice_kind IS NOT NULL AND json_extract(notice_json, '$.metadata.sourceRef') = ?2
      AND notice_kind IN (SELECT value FROM json_each(?1))
    UNION
    SELECT p.post_id, p.project_id FROM agent_mailbox_items m
    JOIN whiteboard_posts p ON p.post_id = m.whiteboard_post_id
    WHERE m.source_ref = ?2 AND p.notice_kind IN (SELECT value FROM json_each(?1))";

/// Mailbox items about `?2` of the kinds in `?1`.
pub(super) const RETRACT_ITEMS_SQL: &str = "SELECT item_id, seat_id FROM agent_mailbox_items
    WHERE source_ref = ?2 AND kind IN (SELECT value FROM json_each(?1))";

/// Drops a seat's items beyond the newest `?2`.
pub(super) const PRUNE_SQL: &str = "DELETE FROM agent_mailbox_items WHERE seat_id = ?1 AND seq <= (
    SELECT seq FROM agent_mailbox_items WHERE seat_id = ?1 ORDER BY seq DESC LIMIT 1 OFFSET ?2)";

impl SqliteStore {
    /// Writes one notice (mailbox item plus Whiteboard post) in its own transaction. `None` when
    /// the recipient seat is gone.
    pub async fn deliver_notice(
        &self,
        notice: &NewNotice,
        now: DateTime<Utc>,
    ) -> CoreResult<Option<NoticeDelivery>> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        let delivery = deliver_notice_tx(&mut tx, notice, now).await?;
        tx.commit().await.map_err(storage)?;
        Ok(delivery)
    }

    /// Reads one newest-first page of the seat's mailbox. With `mark_read`, exactly the returned
    /// unread items, messages and quests are marked read in the same transaction.
    pub async fn read_mailbox(
        &self,
        seat_id: &SeatId,
        query: &MailboxQuery,
        now: DateTime<Utc>,
    ) -> CoreResult<MailboxPage> {
        let mut tx = if query.mark_read {
            self.pool.begin_with("BEGIN IMMEDIATE").await
        } else {
            self.pool.begin().await
        }
        .map_err(storage)?;
        let limit = i64::from(query.limit.clamp(1, MAILBOX_MAX_LIMIT));
        let kind = query.kind.map(MailboxKind::as_str);
        let filter = "seat_id = ?1 AND (?2 = 0 OR read_at IS NULL) AND (?3 IS NULL OR kind = ?3)";
        let total_matching: i64 = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
            "SELECT COUNT(*) FROM agent_mailbox_items WHERE {filter}"
        )))
        .bind(seat_id)
        .bind(query.unread_only)
        .bind(kind)
        .fetch_one(&mut *tx)
        .await
        .map_err(storage)?;
        let rows = sqlx::query(sqlx::AssertSqlSafe(format!(
            "SELECT seq, item_id, kind, title, body, metadata_json, created_at, read_at, project_id,
                    whiteboard_post_id
             FROM agent_mailbox_items
             WHERE {filter} AND (?4 IS NULL OR seq < ?4)
             ORDER BY seq DESC LIMIT ?5"
        )))
        .bind(seat_id)
        .bind(query.unread_only)
        .bind(kind)
        .bind(query.before_seq)
        .bind(limit + 1)
        .fetch_all(&mut *tx)
        .await
        .map_err(storage)?;
        let has_more = rows.len() as i64 > limit;
        let mut last_seq = None;
        let mut items = Vec::new();
        for row in rows.iter().take(limit as usize) {
            last_seq = Some(row.get::<i64, _>("seq"));
            items.push(item_from_row(row)?);
        }
        if query.mark_read {
            let read_at = stamp(now);
            for item in items.iter_mut().filter(|item| item.unread) {
                sqlx::query(
                    "UPDATE agent_mailbox_items SET read_at = ?
                     WHERE seat_id = ? AND item_id = ? AND read_at IS NULL",
                )
                .bind(&read_at)
                .bind(seat_id)
                .bind(&item.id)
                .execute(&mut *tx)
                .await
                .map_err(storage)?;
                item.read_at = Some(parse_rfc3339(&read_at)?);
            }
        }
        let (mut messages, mut tasks) = (Vec::new(), Vec::new());
        if query.kind.is_none() && query.before_seq.is_none() && !is_silent(&mut tx, seat_id).await?
        {
            messages = Self::read_waiting_messages(&mut tx, seat_id, query.mark_read, now).await?;
            tasks = Self::read_unseen_tasks(&mut tx, seat_id, MAILBOX_TASKS, query.mark_read).await?;
        }
        let unread_count = unread_tx(&mut tx, seat_id).await?.total();
        tx.commit().await.map_err(storage)?;
        Ok(MailboxPage {
            messages,
            tasks,
            items,
            unread_count,
            total_matching,
            has_more,
            next_cursor: has_more.then_some(last_seq).flatten().map(encode_cursor),
        })
    }

    /// What the seat has not read in its mailbox.
    pub async fn mailbox_unread(&self, seat_id: &SeatId) -> CoreResult<MailboxUnread> {
        let mut conn = self.pool.acquire().await.map_err(storage)?;
        unread_tx(&mut conn, seat_id).await
    }
}

async fn unread_tx(conn: &mut SqliteConnection, seat_id: &str) -> CoreResult<MailboxUnread> {
    let notices = sqlx::query_scalar(
        "SELECT COUNT(*) FROM agent_mailbox_items WHERE seat_id = ? AND read_at IS NULL",
    )
    .bind(seat_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(storage)?;
    if is_silent(conn, seat_id).await? {
        return Ok(MailboxUnread { notices, ..MailboxUnread::default() });
    }
    Ok(MailboxUnread {
        messages: SqliteStore::count_waiting_messages(conn, seat_id).await?,
        tasks: SqliteStore::count_unseen_tasks(conn, seat_id).await?,
        notices,
    })
}

/// Silent agents get no messages and no Whiteboard, in the mailbox either.
async fn is_silent(conn: &mut SqliteConnection, seat_id: &str) -> CoreResult<bool> {
    sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM seat_instances WHERE seat_id = ? AND autonomy_mode = 'silent')",
    )
    .bind(seat_id)
    .fetch_one(conn)
    .await
    .map_err(storage)
}

fn item_from_row(row: &sqlx::sqlite::SqliteRow) -> CoreResult<MailboxItem> {
    let kind_raw: String = row.get("kind");
    let metadata_raw: String = row.get("metadata_json");
    let created_raw: String = row.get("created_at");
    let read_raw: Option<String> = row.get("read_at");
    Ok(MailboxItem {
        id: row.get("item_id"),
        kind: MailboxKind::parse(&kind_raw).ok_or_else(|| {
            crate::error::CoreError::Storage(format!("unknown mailbox kind `{kind_raw}`"))
        })?,
        title: row.get("title"),
        body: row.get("body"),
        metadata: serde_json::from_str(&metadata_raw)?,
        created_at: parse_rfc3339(&created_raw)?,
        unread: read_raw.is_none(),
        read_at: read_raw.as_deref().map(parse_rfc3339).transpose()?,
        project_id: row.get("project_id"),
        whiteboard_post_id: row.get("whiteboard_post_id"),
    })
}

/// Writes the mailbox item and its Whiteboard notice inside the caller's transaction, then
/// prunes the seat's mailbox to [`MAILBOX_RETENTION_PER_SEAT`] items.
pub(super) async fn deliver_notice_tx(
    conn: &mut SqliteConnection,
    notice: &NewNotice,
    now: DateTime<Utc>,
) -> CoreResult<Option<NoticeDelivery>> {
    let Some(recipient) =
        sqlx::query("SELECT display_name, project_id FROM seat_instances WHERE seat_id = ?")
            .bind(&notice.recipient_seat_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(storage)?
    else {
        return Ok(None);
    };
    let recipient_name: String = recipient.get("display_name");
    let project_id: String = recipient.get("project_id");
    let mut metadata = notice.metadata.clone();
    let sender_id = metadata
        .get("senderSeatId")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let sender_name: Option<String> = match &sender_id {
        Some(sender) => {
            sqlx::query_scalar("SELECT display_name FROM seat_instances WHERE seat_id = ?")
                .bind(sender)
                .fetch_optional(&mut *conn)
                .await
                .map_err(storage)?
        }
        None => None,
    };
    if let Some(name) = &sender_name {
        metadata.insert("senderName".into(), name.clone().into());
    }
    let settings = super::devices::load_guild_settings_from(conn).await?;
    let user = super::devices::user_label_from(conn).await?;
    let text = render_notice_text(
        &settings.locale,
        notice.kind,
        &NoticeNames {
            user: &user,
            recipient: &recipient_name,
            sender: sender_name.as_deref(),
        },
        &metadata,
    );

    let post_id = Uuid::new_v4().to_string();
    let seq = super::whiteboard::allocate_next_whiteboard_seq_tx(conn, &project_id).await?;
    let mut post_meta = metadata.clone();
    if let Some(source) = &notice.source_ref {
        post_meta.insert("sourceRef".into(), source.clone().into());
    }
    let whiteboard_notice = WhiteboardNotice {
        kind: notice.kind,
        recipient_seat_id: notice.recipient_seat_id.clone(),
        recipient_name: recipient_name.clone(),
        metadata: Value::Object(post_meta),
    };
    sqlx::query(
        "INSERT INTO whiteboard_posts (post_id, seq, project_id, channel, author_seat_id, author_label,
             content_md, mention_seat_ids_json, root_causal_id, created_at, created_at_ms, notice_kind, notice_json)
         VALUES (?, ?, ?, 'guild', NULL, ?, ?, '[]', NULL, ?, ?, ?, ?)",
    )
    .bind(&post_id)
    .bind(seq)
    .bind(&project_id)
    .bind(NOTICE_AUTHOR_LABEL)
    .bind(&text.content_md)
    .bind(now.to_rfc3339())
    .bind(now.timestamp_millis())
    .bind(notice.kind.as_str())
    .bind(serde_json::to_string(&whiteboard_notice)?)
    .execute(&mut *conn)
    .await
    .map_err(storage)?;

    let item_id = Uuid::new_v4().to_string();
    metadata.insert("recipientName".into(), recipient_name.into());
    metadata.insert("whiteboardPostId".into(), post_id.clone().into());
    if let Some(source) = &notice.source_ref {
        metadata.insert("sourceRef".into(), source.clone().into());
    }
    let metadata = Value::Object(metadata);
    let created_at = stamp(now);
    sqlx::query(
        "INSERT INTO agent_mailbox_items (item_id, seat_id, project_id, kind, title, body, metadata_json,
             source_ref, whiteboard_post_id, created_at, created_at_ms, read_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)",
    )
    .bind(&item_id)
    .bind(&notice.recipient_seat_id)
    .bind(&project_id)
    .bind(notice.kind.as_str())
    .bind(&text.title)
    .bind(&text.body)
    .bind(serde_json::to_string(&metadata)?)
    .bind(&notice.source_ref)
    .bind(&post_id)
    .bind(&created_at)
    .bind(now.timestamp_millis())
    .execute(&mut *conn)
    .await
    .map_err(storage)?;
    sqlx::query(PRUNE_SQL)
    .bind(&notice.recipient_seat_id)
    .bind(MAILBOX_RETENTION_PER_SEAT)
    .execute(&mut *conn)
    .await
    .map_err(storage)?;

    let post = WhiteboardPost {
        post_id: post_id.clone(),
        seq,
        project_id: project_id.clone(),
        channel: WhiteboardChannel::Guild,
        source_instance_id: None,
        native_object_id: None,
        native_watermark: None,
        author_seat_id: None,
        author_label: NOTICE_AUTHOR_LABEL.to_owned(),
        from_user: false,
        content_md: text.content_md,
        mention_seat_ids: Vec::new(),
        root_causal_id: None,
        created_at: now,
        notice: Some(whiteboard_notice),
    };
    Ok(Some(NoticeDelivery {
        item: MailboxItem {
            id: item_id,
            kind: notice.kind,
            title: text.title,
            body: text.body,
            metadata,
            created_at: parse_rfc3339(&created_at)?,
            read_at: None,
            unread: true,
            project_id: Some(project_id),
            whiteboard_post_id: Some(post_id),
        },
        post: Some(post),
    }))
}

/// Removes every mailbox item and Whiteboard notice about `source_ref` (an undone treat) inside
/// the caller's transaction.
pub(super) async fn retract_notices_tx(
    conn: &mut SqliteConnection,
    kinds: &[MailboxKind],
    source_ref: &str,
) -> CoreResult<NoticeRetraction> {
    let kinds_json =
        serde_json::to_string(&kinds.iter().map(|kind| kind.as_str()).collect::<Vec<_>>())?;
    let posts = sqlx::query(RETRACT_POSTS_SQL)
    .bind(&kinds_json)
    .bind(source_ref)
    .fetch_all(&mut *conn)
    .await
    .map_err(storage)?;
    let items = sqlx::query(RETRACT_ITEMS_SQL)
    .bind(&kinds_json)
    .bind(source_ref)
    .fetch_all(&mut *conn)
    .await
    .map_err(storage)?;
    let mut retraction = NoticeRetraction::default();
    for item in &items {
        let item_id: String = item.get("item_id");
        sqlx::query("DELETE FROM agent_mailbox_items WHERE item_id = ?")
            .bind(&item_id)
            .execute(&mut *conn)
            .await
            .map_err(storage)?;
        retraction.item_ids.push(item_id);
        retraction.seat_ids.push(item.get("seat_id"));
    }
    for post in &posts {
        let post_id: String = post.get("post_id");
        sqlx::query("DELETE FROM whiteboard_posts WHERE post_id = ?")
            .bind(&post_id)
            .execute(&mut *conn)
            .await
            .map_err(storage)?;
        retraction.post_ids.push(post_id);
        retraction.project_ids.push(post.get("project_id"));
    }
    retraction.project_ids.sort_unstable();
    retraction.project_ids.dedup();
    retraction.seat_ids.sort_unstable();
    retraction.seat_ids.dedup();
    Ok(retraction)
}
