use sqlx::{Row, Sqlite, SqliteConnection, Transaction};

use crate::attachments::{
    planned_handover, prompt_bytes_limit, too_large, too_many, unreadable, AttachmentReceipt,
    AttachmentSupport, CLAUDE_NATIVE_BUDGET, PROMPT_FILE_LIMIT,
};
use crate::domain::HarnessKind;
use crate::error::{CoreError, CoreResult, RejectionCode};
use crate::policy::{Principal, PromptAttachment};

use super::history::{history_scopes, storage};
use super::{enum_str, parse_enum, parse_rfc3339, SqliteStore};

pub async fn authorize_upload(
    tx: &mut Transaction<'_, Sqlite>,
    principal: &Principal,
) -> CoreResult<()> {
    match principal {
        Principal::Desktop | Principal::RemoteDevice { .. } => {
            super::devices::verify_remote_grant_and_scope_tx(
                tx,
                principal,
                "companion:write",
                None,
                None,
            )
            .await
        }
        _ => Err(CoreError::rejected(
            RejectionCode::Forbidden,
            "Attachments require a user",
        )),
    }
}

pub async fn authorize_remove(
    tx: &mut Transaction<'_, Sqlite>,
    principal: &Principal,
) -> CoreResult<bool> {
    if matches!(principal, Principal::Desktop) {
        return Ok(true);
    }
    if principal.has_desktop_authority() {
        super::devices::verify_remote_desktop_grant_tx(tx, principal).await?;
        return Ok(true);
    }
    authorize_upload(tx, principal).await?;
    Ok(false)
}

pub async fn authorize_read(
    tx: &mut Transaction<'_, Sqlite>,
    principal: &Principal,
    attachment_id: &str,
    owner: &str,
) -> CoreResult<()> {
    if matches!(principal, Principal::Desktop) {
        return Ok(());
    }
    if principal.has_desktop_authority() {
        return super::devices::verify_remote_desktop_grant_tx(tx, principal).await;
    }
    if principal.is_remote() && principal.canonical_id() == owner {
        let write = super::devices::verify_remote_grant_and_scope_tx(
            tx,
            principal,
            "companion:write",
            None,
            None,
        )
        .await;
        if write
            .as_ref()
            .is_err_and(|error| error.to_wire_rejection().code == RejectionCode::Forbidden)
        {
            return super::devices::verify_remote_grant_and_scope_tx(
                tx,
                principal,
                "companion:read",
                None,
                None,
            )
            .await;
        }
        return write;
    }
    let (projects, seats) = history_scopes(tx, principal, None, None).await?;
    let projects = projects
        .map(|ids| serde_json::to_string(&ids))
        .transpose()?;
    let seats = seats.map(|ids| serde_json::to_string(&ids)).transpose()?;
    let visible: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM operation_attachments r
           JOIN operations o ON o.op_id = r.operation_id
           JOIN seat_instances s ON s.seat_id = o.seat_id AND s.project_id = o.project_id
           WHERE r.attachment_id = ?1
             AND (?2 IS NULL OR o.project_id IN (SELECT value FROM json_each(?2)))
             AND (?3 IS NULL OR o.seat_id IN (SELECT value FROM json_each(?3))))
         OR EXISTS (SELECT 1 FROM btw_attachments b
           JOIN btw_chats c ON c.btw_id = b.btw_id
           JOIN seat_instances s ON s.seat_id = c.seat_id AND s.project_id = c.project_id
           WHERE b.attachment_id = ?1
             AND (?2 IS NULL OR c.project_id IN (SELECT value FROM json_each(?2)))
             AND (?3 IS NULL OR c.seat_id IN (SELECT value FROM json_each(?3))))",
    )
    .bind(attachment_id)
    .bind(projects)
    .bind(seats)
    .fetch_one(&mut **tx)
    .await
    .map_err(storage)?;
    if visible {
        Ok(())
    } else {
        Err(unreadable())
    }
}

pub const ATTACHMENT_FIELDS: &str =
    "SELECT a.attachment_id, a.name, a.mime, a.kind, b.size_bytes, a.width, a.height, b.available,
            a.created_at, a.owner, a.sha256
       FROM prompt_attachments a JOIN prompt_attachment_blobs b ON b.sha256 = a.sha256";

pub fn decode_attachment(row: &sqlx::sqlite::SqliteRow) -> CoreResult<PromptAttachment> {
    Ok(PromptAttachment {
        attachment_id: row.get("attachment_id"),
        name: row.get("name"),
        mime: row.get("mime"),
        kind: parse_enum(row.get("kind"))?,
        size_bytes: row
            .get::<i64, _>("size_bytes")
            .try_into()
            .map_err(|_| unreadable())?,
        width: row.try_get("width").map_err(storage)?,
        height: row.try_get("height").map_err(storage)?,
        available: row.get("available"),
        created_at: parse_rfc3339(row.get("created_at"))?,
    })
}

pub(super) async fn validate_prompt_files(
    conn: &mut SqliteConnection,
    principal: &Principal,
    ids: &[String],
    existing_op: Option<&str>,
) -> CoreResult<Vec<PromptAttachment>> {
    let settings = super::devices::load_guild_settings_from(&mut *conn)
        .await
        .ok();
    let max_files = settings
        .as_ref()
        .map(|s| {
            s.effective_u32("limits.attachmentsPerMessage", None)
                .clamp(5, 100) as usize
        })
        .unwrap_or(PROMPT_FILE_LIMIT);
    let max_bytes = prompt_bytes_limit(settings.as_ref());
    if ids.len() > max_files {
        return Err(too_many());
    }
    let mut total = 0;
    let mut files = Vec::with_capacity(ids.len());
    let owner = principal.canonical_id();
    for id in ids {
        if files
            .iter()
            .any(|file: &PromptAttachment| &file.attachment_id == id)
        {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "Duplicate attachment ID",
            ));
        }
        let row = sqlx::query(sqlx::AssertSqlSafe(format!(
            "{ATTACHMENT_FIELDS} WHERE a.attachment_id = ? AND (a.owner = ? OR EXISTS (
                SELECT 1 FROM operation_attachments r WHERE r.operation_id = ? AND r.attachment_id = a.attachment_id))"
        ))).bind(id).bind(&owner).bind(existing_op).fetch_optional(&mut *conn).await.map_err(storage)?
            .ok_or_else(unreadable)?;
        let file = decode_attachment(&row)?;
        if !file.available {
            return Err(unreadable());
        }
        total += file.size_bytes;
        if total > max_bytes {
            return Err(too_large());
        }
        files.push(file);
    }
    Ok(files)
}

pub(super) async fn link_prompt_files(
    conn: &mut SqliteConnection,
    operation_id: &str,
    files: &[PromptAttachment],
    harness: HarnessKind,
    support: &AttachmentSupport,
) -> CoreResult<Vec<AttachmentReceipt>> {
    let mut budget = CLAUDE_NATIVE_BUDGET;
    let mut receipts = Vec::with_capacity(files.len());
    for (position, file) in files.iter().enumerate() {
        let handed_over = planned_handover(file, harness, support, &mut budget);
        sqlx::query("INSERT INTO operation_attachments (operation_id, attachment_id, position, handed_over) VALUES (?, ?, ?, ?)")
            .bind(operation_id).bind(&file.attachment_id).bind(position as u32).bind(enum_str(&handed_over)?)
            .execute(&mut *conn).await.map_err(storage)?;
        sqlx::query("UPDATE prompt_attachments SET used = 1 WHERE attachment_id = ?")
            .bind(&file.attachment_id)
            .execute(&mut *conn)
            .await
            .map_err(storage)?;
        receipts.push(AttachmentReceipt {
            attachment_id: file.attachment_id.clone(),
            handed_over,
        });
    }
    Ok(receipts)
}

pub async fn files_for_operation(
    store: &SqliteStore,
    operation_id: &str,
) -> CoreResult<Vec<(PromptAttachment, String, crate::attachments::HandedOver)>> {
    sqlx::query(sqlx::AssertSqlSafe(format!(
        "SELECT f.*, r.handed_over FROM ({ATTACHMENT_FIELDS}) f
        JOIN operation_attachments r ON r.attachment_id = f.attachment_id
        WHERE r.operation_id = ? ORDER BY r.position"
    )))
    .bind(operation_id)
    .fetch_all(store.pool())
    .await
    .map_err(storage)?
    .iter()
    .map(|row| {
        Ok((
            decode_attachment(row)?,
            row.get("sha256"),
            parse_enum(row.get("handed_over"))?,
        ))
    })
    .collect()
}

pub(super) const ATTACHMENTS_JSON_SQL: &str =
    "(SELECT json_group_array(json(meta)) FROM (
        SELECT json_object('attachmentId', a.attachment_id, 'name', a.name, 'mime', a.mime, 'kind', a.kind,
            'sizeBytes', b.size_bytes, 'width', a.width, 'height', a.height,
            'available', json(iif(b.available, 'true', 'false')), 'createdAt', a.created_at) AS meta
        FROM operation_attachments r JOIN prompt_attachments a ON a.attachment_id = r.attachment_id
        JOIN prompt_attachment_blobs b ON b.sha256 = a.sha256
        WHERE r.operation_id = o.op_id ORDER BY r.position
    ))";

pub(super) fn decode_attachment_json(
    row: &sqlx::sqlite::SqliteRow,
) -> CoreResult<Vec<PromptAttachment>> {
    Ok(serde_json::from_str(row.get("attachments"))?)
}
