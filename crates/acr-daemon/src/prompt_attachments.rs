use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use acr_core::artifact_fs::{
    is_symlink_or_reparse, read_no_follow_bounded, reject_symlink_or_reparse_ancestors,
    reject_symlink_or_reparse_ancestors_existing,
};
use acr_core::attachments::{
    cleaned_name, detect, prompt_bytes_limit, too_large, too_many, unreadable, PickedPromptFiles,
    PromptFileRefusal, PromptFilesTarget, RefusedPromptFile, FILE_LIMIT, PROMPT_FILE_LIMIT,
    REMOTE_FILE_LIMIT, STORE_BYTES_LIMIT,
};
use acr_core::error::{CoreError, CoreResult, RejectionCode};
use acr_core::ids::DaemonEpoch;
use acr_core::policy::{AttachmentKind, Principal, PromptAttachment};
use acr_core::sqlite::prompt_attachments::{
    authorize_read, authorize_remove, authorize_upload, decode_attachment, ATTACHMENT_FIELDS,
};
use acr_core::sqlite::SqliteStore;
use chrono::{TimeDelta, Utc};
use sha2::{Digest, Sha256};
use sqlx::Row;
use tokio::sync::Mutex;
use uuid::Uuid;

use crate::file_mentions::PickMentionFolder;
use crate::DaemonHandle;

pub(crate) struct AttachmentStore {
    root: PathBuf,
    gate: Mutex<()>,
    uploads: Mutex<HashMap<String, (Instant, u32)>>,
    limit: u64,
    pub(crate) upload_slots: tokio::sync::Semaphore,
}

fn storage(error: sqlx::Error) -> CoreError {
    CoreError::Storage(error.to_string())
}

/// [`unreadable`] for the user, with the step and the real cause in the log.
pub(crate) fn unreadable_at<E: std::fmt::Display>(step: &'static str) -> impl FnOnce(E) -> CoreError {
    move |error| {
        tracing::warn!(step, %error, "attachment could not be read");
        unreadable()
    }
}

fn is_digest(name: &str) -> bool {
    name.len() == 64
        && name
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn private_dir(path: &Path) -> CoreResult<()> {
    reject_symlink_or_reparse_ancestors(path).map_err(|_| unreadable())?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|_| unreadable())?;
        reject_symlink_or_reparse_ancestors_existing(parent).map_err(|_| unreadable())?;
    }
    if !path.is_dir() {
        acr_drivers::process::create_owner_only_dir(path).map_err(unreadable_at("create folder"))?;
    }
    reject_symlink_or_reparse_ancestors_existing(path).map_err(|_| unreadable())?;
    let meta = fs::symlink_metadata(path).map_err(|_| unreadable())?;
    if !meta.is_dir() || is_symlink_or_reparse(&meta) {
        return Err(unreadable());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o077 != 0 {
            return Err(unreadable());
        }
    }
    Ok(())
}

fn new_private_file(path: &Path, bytes: &[u8], read_only: bool) -> CoreResult<()> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(if read_only { 0o400 } else { 0o600 });
    }
    let mut file = options.open(path).map_err(unreadable_at("create file"))?;
    file.write_all(bytes)
        .and_then(|()| file.sync_all())
        .map_err(unreadable_at("write file"))?;
    #[cfg(windows)]
    if read_only {
        let mut permissions = file.metadata().map_err(|_| unreadable())?.permissions();
        permissions.set_readonly(true);
        file.set_permissions(permissions)
            .map_err(|_| unreadable())?;
    }
    Ok(())
}

fn read_blob(root: &Path, sha: &str, size: u64) -> CoreResult<Vec<u8>> {
    if !is_digest(sha) {
        return Err(unreadable());
    }
    let path = root.join(sha);
    let max_read = FILE_LIMIT.max(usize::try_from(size).unwrap_or(FILE_LIMIT));
    let bytes = read_no_follow_bounded(&path, max_read).map_err(unreadable_at("read stored file"))?;
    if bytes.len() as u64 != size || hex::encode(Sha256::digest(&bytes)) != sha {
        return Err(unreadable_at("check stored file")("its content changed"));
    }
    Ok(bytes)
}

fn staged_name(name: &str, bytes: &[u8]) -> String {
    let detected = detect(bytes);
    if unsafe_windows_name(name) || name.len() > 240 {
        return format!("attachment.{}", detected.extension.unwrap_or("bin"));
    }
    if detected.kind == AttachmentKind::Text {
        return name.to_owned();
    }
    let Some(extension) = detected.extension else {
        return name.to_owned();
    };
    let path = Path::new(name);
    let current = path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or_default();
    let canonical = |value: &str| match value.to_ascii_lowercase().as_str() {
        "jpeg" => "jpg".to_owned(),
        "tiff" => "tif".to_owned(),
        other => other.to_owned(),
    };
    if canonical(current) == canonical(extension) {
        return name.to_owned();
    }
    let stem = path
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or("attachment");
    let candidate = format!("{stem}.{extension}");
    if unsafe_windows_name(&candidate) || candidate.len() > 240 {
        format!("attachment.{extension}")
    } else {
        candidate
    }
}

fn remove_blob(root: &Path, sha: &str) -> CoreResult<()> {
    if !is_digest(sha) {
        return Err(unreadable());
    }
    reject_symlink_or_reparse_ancestors_existing(root).map_err(|_| unreadable())?;
    let path = root.join(sha);
    let result = match fs::symlink_metadata(&path) {
        Ok(meta) if meta.is_file() && !is_symlink_or_reparse(&meta) => fs::remove_file(&path),
        Ok(_) => return Err(unreadable()),
        Err(error) => Err(error),
    };
    match result {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(unreadable_at("remove stored file")(error)),
    }
}

impl AttachmentStore {
    pub(crate) fn new(root: PathBuf) -> Self {
        Self {
            root,
            gate: Mutex::new(()),
            uploads: Mutex::new(HashMap::new()),
            limit: STORE_BYTES_LIMIT,
            upload_slots: tokio::sync::Semaphore::new(2),
        }
    }

    pub(crate) async fn throttle_upload(&self, principal: &Principal) -> bool {
        let now = Instant::now();
        let mut uploads = self.uploads.lock().await;
        uploads.retain(|_, (start, _)| now.duration_since(*start) < Duration::from_secs(60));
        let (_, count) = uploads.entry(principal.canonical_id()).or_insert((now, 0));
        if *count >= 30 {
            return false;
        }
        *count += 1;
        true
    }

    async fn ensure_outside_projects(&self, store: &SqliteStore) -> CoreResult<()> {
        reject_symlink_or_reparse_ancestors(&self.root).map_err(|_| unreadable())?;
        let mut ancestor = self.root.as_path();
        let mut suffix = Vec::new();
        while !ancestor.exists() {
            suffix.push(ancestor.file_name().ok_or_else(unreadable)?);
            ancestor = ancestor.parent().ok_or_else(unreadable)?;
        }
        let mut resolved = ancestor.canonicalize().map_err(|_| unreadable())?;
        for component in suffix.into_iter().rev() {
            resolved.push(component);
        }
        for project in store.list_projects().await? {
            let Some(repo) = project.repo_path else {
                continue;
            };
            let Ok(repo) = Path::new(&repo).canonicalize() else {
                continue;
            };
            if resolved
                .ancestors()
                .any(|parent| acr_core::sqlite::world::repo_paths_equal(parent, &repo))
            {
                return Err(unreadable());
            }
        }
        Ok(())
    }

    fn blobs(&self) -> PathBuf {
        self.root.join("blobs")
    }

    pub(crate) fn artifact_reads_dir(&self) -> PathBuf {
        self.root.join("artifacts")
    }

    /// Stages a read-only local copy of a binary whiteboard artifact under
    /// `<attachment_root>/artifacts/<artifact_id>-v<version>-<sha12>/<staged_name>` so agents can
    /// inspect images and other binary artifacts without ever receiving access to `blobs_dir` or
    /// daemon secrets (`0caaaec8`).
    pub(crate) async fn stage_artifact_copy(
        &self,
        store: &SqliteStore,
        artifact_id: &str,
        version: u32,
        sha256: &str,
        source_rel_path: &str,
        bytes: Vec<u8>,
    ) -> CoreResult<PathBuf> {
        acr_core::ids::validate_single_component_id("artifact_id", artifact_id)
            .map_err(|_| unreadable())?;
        if version == 0 || !is_digest(sha256) {
            return Err(unreadable());
        }
        let _guard = self.gate.lock().await;
        self.ensure_outside_projects(store).await?;
        let parent = self.artifact_reads_dir();
        private_dir(&self.root)?;
        private_dir(&parent)?;
        let dir_name = format!("{artifact_id}-v{version}-{}", &sha256[..12]);
        let dir = parent.join(dir_name);
        let raw_name = source_rel_path
            .rsplit(['/', '\\'])
            .next()
            .filter(|s| !s.is_empty())
            .unwrap_or("artifact");
        let clean = cleaned_name(raw_name);
        let sha_owned = sha256.to_owned();
        tokio::task::spawn_blocking(move || {
            private_dir(&dir)?;
            let file_name = staged_name(&clean, &bytes);
            let path = dir.join(file_name);
            let expected_size = bytes.len() as u64;
            let bound = bytes.len().max(FILE_LIMIT);
            if path.exists() {
                let existing = read_no_follow_bounded(&path, bound).map_err(|_| unreadable())?;
                if existing.len() as u64 != expected_size
                    || hex::encode(Sha256::digest(&existing)) != sha_owned
                {
                    return Err(unreadable());
                }
            } else {
                new_private_file(&path, &bytes, true)?;
            }
            let path = acr_core::artifact_fs::normalize_windows_verbatim_prefix(&path)
                .map_err(|_| unreadable())?;
            if path.to_str().is_none_or(|path| {
                path.chars()
                    .any(|ch| ch.is_control() || acr_core::redaction::is_bidi_override(ch))
            }) {
                return Err(unreadable());
            }
            Ok(path)
        })
        .await
        .map_err(|_| unreadable())?
    }

    async fn add(
        &self,
        store: &SqliteStore,
        principal: &Principal,
        name: &str,
        bytes: Vec<u8>,
    ) -> CoreResult<PromptAttachment> {
        let settings = store.load_guild_settings().await.ok();
        let cap = if !principal.has_desktop_authority() {
            settings
                .as_ref()
                .map(|s| {
                    (s.effective_u64("limits.attachmentRemoteMb", None).clamp(5, 250)
                        * 1024
                        * 1024) as usize
                })
                .unwrap_or(REMOTE_FILE_LIMIT)
        } else {
            settings
                .as_ref()
                .map(|s| {
                    (s.effective_u64("limits.attachmentLocalMb", None).clamp(5, 250) * 1024 * 1024)
                        as usize
                })
                .unwrap_or(FILE_LIMIT)
        };
        if bytes.len() > cap {
            return Err(too_large());
        }
        let store_limit = if self.limit == STORE_BYTES_LIMIT {
            settings
                .as_ref()
                .map(|s| {
                    (s.effective_f64("limits.attachmentTotalGb", None)
                        .clamp(0.25, 50.0)
                        * (1024.0 * 1024.0 * 1024.0)) as u64
                })
                .unwrap_or(STORE_BYTES_LIMIT)
        } else {
            self.limit
        };
        let _guard = self.gate.lock().await;
        let root = self.blobs();
        self.ensure_outside_projects(store).await?;
        private_dir(&self.root)?;
        private_dir(&root)?;
        let (bytes, sha, file) = tokio::task::spawn_blocking({
            let name = cleaned_name(name);
            move || {
                let sha = hex::encode(Sha256::digest(&bytes));
                let content = detect(&bytes);
                let file = PromptAttachment {
                    attachment_id: Uuid::new_v4().to_string(),
                    name,
                    mime: content.mime.into(),
                    kind: content.kind,
                    size_bytes: bytes.len() as u64,
                    width: content.width,
                    height: content.height,
                    available: true,
                    created_at: Utc::now(),
                };
                (bytes, sha, file)
            }
        })
        .await
        .map_err(|_| unreadable())?;
        let mut tx = store
            .pool()
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        authorize_upload(&mut tx, principal).await?;
        let exists: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM prompt_attachment_blobs WHERE sha256 = ?)",
        )
        .bind(&sha)
        .fetch_one(&mut *tx)
        .await
        .map_err(storage)?;
        let evictions = if exists {
            Vec::new()
        } else {
            self.make_room(&mut tx, file.size_bytes, store_limit).await?
        };
        tx.commit().await.map_err(storage)?;
        for evicted in evictions {
            remove_blob(&root, &evicted)?;
        }
        let destination = root.join(&sha);
        let worker_root = root.clone();
        let worker_sha = sha.clone();
        let size = file.size_bytes;
        tokio::task::spawn_blocking(move || {
            if destination.exists() && read_blob(&worker_root, &worker_sha, size).is_ok() {
                return Ok(());
            }
            let staged = worker_root.join(format!("upload-{}", Uuid::new_v4()));
            let result = new_private_file(&staged, &bytes, false)
                .and_then(|()| remove_blob(&worker_root, &worker_sha))
                .and_then(|()| {
                    acr_core::artifact_fs::publish_file_durable(&staged, &destination)
                        .map_err(unreadable_at("store file"))
                })
                .and_then(|_| read_blob(&worker_root, &worker_sha, size).map(|_| ()));
            let _ = fs::remove_file(&staged);
            result.map_err(|_| unreadable())
        })
        .await
        .map_err(|_| unreadable())??;
        let mut tx = store
            .pool()
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        authorize_upload(&mut tx, principal).await?;
        sqlx::query("INSERT INTO prompt_attachment_blobs (sha256, size_bytes, created_at_ms) VALUES (?, ?, ?)
            ON CONFLICT(sha256) DO UPDATE SET available = 1")
            .bind(&sha).bind(file.size_bytes as i64).bind(file.created_at.timestamp_millis())
            .execute(&mut *tx).await.map_err(storage)?;
        sqlx::query("INSERT INTO prompt_attachments
            (attachment_id, sha256, owner, name, mime, kind, width, height, created_at, created_at_ms)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
            .bind(&file.attachment_id).bind(&sha).bind(principal.canonical_id()).bind(&file.name)
            .bind(&file.mime).bind(serde_json::to_value(file.kind)?.as_str().ok_or_else(unreadable)?)
            .bind(file.width).bind(file.height).bind(file.created_at.to_rfc3339())
            .bind(file.created_at.timestamp_millis()).execute(&mut *tx).await.map_err(storage)?;
        tx.commit().await.map_err(storage)?;
        Ok(file)
    }

    async fn make_room(
        &self,
        tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
        incoming: u64,
        limit: u64,
    ) -> CoreResult<Vec<String>> {
        let total: i64 =
            sqlx::query_scalar("SELECT COALESCE(SUM(size_bytes), 0) FROM prompt_attachment_blobs")
                .fetch_one(&mut **tx)
                .await
                .map_err(storage)?;
        let needed = (total as u64 + incoming).saturating_sub(limit);
        if needed == 0 {
            return Ok(Vec::new());
        }
        let rows = sqlx::query(
            "SELECT b.sha256, b.size_bytes FROM prompt_attachment_blobs b WHERE NOT EXISTS (
                SELECT 1 FROM prompt_attachments a JOIN operation_attachments r ON r.attachment_id = a.attachment_id
                WHERE a.sha256 = b.sha256
            ) ORDER BY b.created_at_ms, b.sha256"
        ).fetch_all(&mut **tx).await.map_err(storage)?;
        let mut freed = 0;
        let mut evictions = Vec::new();
        for row in rows {
            freed += row.get::<i64, _>("size_bytes") as u64;
            evictions.push(row.get::<String, _>("sha256"));
            if freed >= needed {
                break;
            }
        }
        if freed < needed {
            return Err(CoreError::rejected(
                RejectionCode::AttachmentStoreFull,
                "Attachment store is full",
            ));
        }
        for sha in &evictions {
            sqlx::query("DELETE FROM prompt_attachment_blobs WHERE sha256 = ?")
                .bind(sha)
                .execute(&mut **tx)
                .await
                .map_err(storage)?;
        }
        Ok(evictions)
    }

    /// The file behind an attachment ID and its digest, once `principal` may read it.
    async fn find(
        &self,
        store: &SqliteStore,
        principal: &Principal,
        id: &str,
    ) -> CoreResult<(PromptAttachment, String)> {
        let mut tx = store.pool().begin().await.map_err(storage)?;
        let row = sqlx::query(sqlx::AssertSqlSafe(format!("{ATTACHMENT_FIELDS} WHERE a.attachment_id = ?")))
            .bind(id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(storage)?
            .ok_or_else(unreadable)?;
        authorize_read(&mut tx, principal, id, row.get("owner")).await?;
        let file = decode_attachment(&row)?;
        if !file.available {
            return Err(unreadable());
        }
        Ok((file, row.get("sha256")))
    }

    /// Opens an attachment for reading in pieces; the caller compares its digest at the end.
    pub(crate) async fn open(
        &self,
        store: &SqliteStore,
        principal: &Principal,
        id: &str,
    ) -> CoreResult<(PromptAttachment, String, fs::File)> {
        let _guard = self.gate.lock().await;
        let (file, sha) = self.find(store, principal, id).await?;
        if !is_digest(&sha) {
            return Err(unreadable());
        }
        let path = self.blobs().join(&sha);
        let size = file.size_bytes;
        let opened = tokio::task::spawn_blocking(move || {
            let (opened, meta) = acr_core::artifact_fs::open_regular_file_no_follow(&path)
                .map_err(unreadable_at("open stored file"))?;
            if meta.len() != size {
                return Err(unreadable_at("check stored file")("its size changed"));
            }
            Ok(opened)
        })
        .await
        .map_err(|_| unreadable())??;
        Ok((file, sha, opened))
    }

    async fn read(
        &self,
        store: &SqliteStore,
        principal: &Principal,
        id: &str,
    ) -> CoreResult<(PromptAttachment, Vec<u8>)> {
        let _guard = self.gate.lock().await;
        let (file, sha) = self.find(store, principal, id).await?;
        let root = self.blobs();
        let size = file.size_bytes;
        let digest = sha.clone();
        let result = tokio::task::spawn_blocking(move || read_blob(&root, &digest, size))
            .await
            .map_err(|_| unreadable())?;
        let bytes = match result {
            Ok(bytes) => bytes,
            Err(error) => {
                sqlx::query("UPDATE prompt_attachment_blobs SET available = 0 WHERE sha256 = ?")
                    .bind(sha)
                    .execute(store.pool())
                    .await
                    .map_err(storage)?;
                return Err(error);
            }
        };
        Ok((file, bytes))
    }

    async fn remove(&self, store: &SqliteStore, principal: &Principal, id: &str) -> CoreResult<()> {
        let _guard = self.gate.lock().await;
        let mut tx = store
            .pool()
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        let has_desktop_authority = authorize_remove(&mut tx, principal).await?;
        let sha: Option<String> = sqlx::query_scalar(
            "DELETE FROM prompt_attachments
            WHERE attachment_id = ?1 AND (?2 OR owner = ?3)
              AND NOT EXISTS (SELECT 1 FROM operation_attachments WHERE attachment_id = ?1)
              AND NOT EXISTS (SELECT 1 FROM btw_attachments WHERE attachment_id = ?1)
            RETURNING sha256",
        )
        .bind(id)
        .bind(has_desktop_authority)
        .bind(principal.canonical_id())
        .fetch_optional(&mut *tx)
        .await
        .map_err(storage)?;
        let Some(sha) = sha else {
            return Err(unreadable());
        };
        let orphan = Self::delete_if_orphan(&mut tx, &sha).await?;
        tx.commit().await.map_err(storage)?;
        if orphan {
            remove_blob(&self.blobs(), &sha)?;
        }
        Ok(())
    }

    async fn delete_if_orphan(
        tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
        sha: &str,
    ) -> CoreResult<bool> {
        let removed = sqlx::query(
            "DELETE FROM prompt_attachment_blobs WHERE sha256 = ?
            AND NOT EXISTS (SELECT 1 FROM prompt_attachments WHERE sha256 = ?)",
        )
        .bind(sha)
        .bind(sha)
        .execute(&mut **tx)
        .await
        .map_err(storage)?
        .rows_affected();
        Ok(removed != 0)
    }

    pub(crate) async fn retain(&self, store: &SqliteStore) -> CoreResult<()> {
        let _guard = self.gate.lock().await;
        let now = Utc::now();
        let settings = match store.load_guild_settings().await {
            Ok(settings) => settings,
            Err(error) => {
                tracing::warn!(
                    %error,
                    "could not load guild settings for retention.attachmentDays; skipping attachment cleanup"
                );
                return Ok(());
            }
        };
        let retention_days = settings.effective_opt_u32("retention.attachmentDays", None);
        let cutoff = retention_days.map(|days| now - TimeDelta::days(i64::from(days.clamp(1, 365))));
        let mut tx = store
            .pool()
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        let digests: Vec<String> = match cutoff {
            Some(cutoff) => {
                sqlx::query_scalar(
                    "DELETE FROM prompt_attachments
                     WHERE (used OR created_at_ms < ?)
                       AND NOT EXISTS (
                           SELECT 1 FROM operation_attachments r WHERE r.attachment_id = prompt_attachments.attachment_id
                       )
                       AND NOT EXISTS (
                           SELECT 1 FROM btw_attachments b WHERE b.attachment_id = prompt_attachments.attachment_id
                       )
                     RETURNING sha256",
                )
                .bind(cutoff.timestamp_millis())
                .fetch_all(&mut *tx)
                .await
                .map_err(storage)?
            }
            None => {
                sqlx::query_scalar(
                    "DELETE FROM prompt_attachments
                     WHERE used
                       AND NOT EXISTS (
                           SELECT 1 FROM operation_attachments r WHERE r.attachment_id = prompt_attachments.attachment_id
                       )
                       AND NOT EXISTS (
                           SELECT 1 FROM btw_attachments b WHERE b.attachment_id = prompt_attachments.attachment_id
                       )
                     RETURNING sha256",
                )
                .fetch_all(&mut *tx)
                .await
                .map_err(storage)?
            }
        };
        let mut orphans = Vec::new();
        for sha in digests {
            if Self::delete_if_orphan(&mut tx, &sha).await? {
                orphans.push(sha);
            }
        }
        tx.commit().await.map_err(storage)?;
        for sha in orphans {
            remove_blob(&self.blobs(), &sha)?;
        }
        self.reconcile_blobs(store).await?;
        self.retain_copies(store, cutoff).await
    }

    async fn reconcile_blobs(&self, store: &SqliteStore) -> CoreResult<()> {
        let root = self.blobs();
        if !root.exists() {
            sqlx::query("UPDATE prompt_attachment_blobs SET available = 0")
                .execute(store.pool())
                .await
                .map_err(storage)?;
            return Ok(());
        }
        reject_symlink_or_reparse_ancestors_existing(&root).map_err(|_| unreadable())?;
        let known: Vec<String> = sqlx::query_scalar("SELECT sha256 FROM prompt_attachment_blobs")
            .fetch_all(store.pool())
            .await
            .map_err(storage)?;
        let mut missing: std::collections::HashSet<_> = known.into_iter().collect();
        for entry in fs::read_dir(&root).map_err(|_| unreadable())? {
            let entry = entry.map_err(|_| unreadable())?;
            let name = entry.file_name();
            let Some(name) = name.to_str() else { continue };
            if is_digest(name) {
                if !missing.remove(name) {
                    remove_blob(&root, name)?;
                }
            } else if name
                .strip_prefix("upload-")
                .is_some_and(|id| Uuid::parse_str(id).is_ok())
            {
                let meta = fs::symlink_metadata(entry.path()).map_err(|_| unreadable())?;
                if meta.is_file() && !is_symlink_or_reparse(&meta) {
                    fs::remove_file(entry.path()).map_err(|_| unreadable())?;
                }
            }
        }
        for sha in missing {
            sqlx::query("UPDATE prompt_attachment_blobs SET available = 0 WHERE sha256 = ?")
                .bind(sha)
                .execute(store.pool())
                .await
                .map_err(storage)?;
        }
        Ok(())
    }

    async fn retain_copies(
        &self,
        store: &SqliteStore,
        cutoff: Option<chrono::DateTime<Utc>>,
    ) -> CoreResult<()> {
        let Some(cutoff) = cutoff else {
            return Ok(());
        };
        let runs = self.root.join("run");
        if runs.exists() {
            reject_symlink_or_reparse_ancestors_existing(&runs).map_err(|_| unreadable())?;
            for entry in fs::read_dir(&runs).map_err(|_| unreadable())? {
                let entry = entry.map_err(|_| unreadable())?;
                let file_name = entry.file_name();
                let Some(name) = file_name.to_str() else {
                    continue;
                };
                if name.starts_with("btw-") {
                    let meta = fs::symlink_metadata(entry.path()).map_err(|_| unreadable())?;
                    if meta.is_dir()
                        && !is_symlink_or_reparse(&meta)
                        && meta
                            .modified()
                            .is_ok_and(|at| chrono::DateTime::<Utc>::from(at) < cutoff)
                    {
                        let _ = remove_transfer(&entry.path());
                    }
                    continue;
                }
                if Uuid::parse_str(name).is_err() {
                    continue;
                }
                let keep: bool = sqlx::query_scalar(
                    "SELECT EXISTS (SELECT 1 FROM operations WHERE op_id = ? AND
                     (terminal_at_ms IS NULL OR terminal_at_ms >= ? OR (connection_id IS NOT NULL AND process_ended = 0)))"
                ).bind(name).bind(cutoff.timestamp_millis()).fetch_one(store.pool()).await.map_err(storage)?;
                if !keep {
                    remove_transfer(&entry.path())?;
                }
            }
        }
        let open = self.root.join("open");
        if open.exists() {
            reject_symlink_or_reparse_ancestors_existing(&open).map_err(|_| unreadable())?;
            for entry in fs::read_dir(&open).map_err(|_| unreadable())? {
                let entry = entry.map_err(|_| unreadable())?;
                let path = entry.path();
                let meta = fs::symlink_metadata(&path).map_err(|_| unreadable())?;
                if meta.is_file()
                    && !is_symlink_or_reparse(&meta)
                    && meta
                        .modified()
                        .is_ok_and(|at| chrono::DateTime::<Utc>::from(at) < cutoff)
                {
                    let _ = fs::remove_file(path);
                }
            }
        }
        let artifacts = self.artifact_reads_dir();
        if artifacts.exists() {
            reject_symlink_or_reparse_ancestors_existing(&artifacts).map_err(|_| unreadable())?;
            for entry in fs::read_dir(&artifacts).map_err(|_| unreadable())? {
                let entry = entry.map_err(|_| unreadable())?;
                let path = entry.path();
                let meta = fs::symlink_metadata(&path).map_err(|_| unreadable())?;
                if meta.is_dir()
                    && !is_symlink_or_reparse(&meta)
                    && meta
                        .modified()
                        .is_ok_and(|at| chrono::DateTime::<Utc>::from(at) < cutoff)
                {
                    let _ = remove_staged_leaf_dir(&path);
                }
            }
        }
        Ok(())
    }

    pub(crate) async fn stage(
        &self,
        store: &SqliteStore,
        operation: &str,
    ) -> CoreResult<Vec<acr_drivers::PromptFile>> {
        let files =
            acr_core::sqlite::prompt_attachments::files_for_operation(store, operation).await?;
        if files.is_empty() {
            return Ok(Vec::new());
        }
        Uuid::parse_str(operation).map_err(|_| unreadable())?;
        let _guard = self.gate.lock().await;
        self.ensure_outside_projects(store).await?;
        let source = self.blobs();
        let parent = self.root.join("run");
        let transfer = parent.join(operation);
        private_dir(&parent)?;
        private_dir(&transfer)?;
        tokio::task::spawn_blocking(move || {
            files
                .into_iter()
                .enumerate()
                .map(|(index, (file, sha, handed_over))| {
                    if !file.available {
                        return Err(unreadable());
                    }
                    let bytes = read_blob(&source, &sha, file.size_bytes)?;
                    let dir = transfer.join(format!(
                        "{index}-{}",
                        Uuid::parse_str(&file.attachment_id).map_err(|_| unreadable())?
                    ));
                    private_dir(&dir)?;
                    let path = dir.join(staged_name(&file.name, &bytes));
                    if path.exists() {
                        read_blob_copy(&path, &sha, file.size_bytes)?;
                    } else {
                        new_private_file(&path, &bytes, true)?;
                    }
                    let path = acr_core::artifact_fs::normalize_windows_verbatim_prefix(&path)
                        .map_err(|_| unreadable())?;
                    if path.to_str().is_none_or(|path| {
                        path.chars()
                            .any(|ch| ch.is_control() || acr_core::redaction::is_bidi_override(ch))
                    }) {
                        return Err(unreadable());
                    }
                    Ok(acr_drivers::PromptFile {
                        file,
                        path,
                        handed_over,
                    })
                })
                .collect()
        })
        .await
        .map_err(|_| unreadable())?
    }

    /// Stages already-uploaded prompt attachments into an ephemeral read-only folder
    /// `run/btw-<run_key>/` for `/btw` side chats without writing to `operations`.
    /// Validates caller authorization, attachment limits, and plans handover via `support`.
    pub(crate) async fn stage_ephemeral(
        &self,
        store: &SqliteStore,
        principal: &Principal,
        run_key: &str,
        attachment_ids: &[String],
        harness: acr_core::domain::HarnessKind,
        support: &acr_core::attachments::AttachmentSupport,
    ) -> CoreResult<Vec<acr_drivers::PromptFile>> {
        acr_core::ids::validate_single_component_id("run_key", run_key)?;
        if attachment_ids.is_empty() {
            return Ok(Vec::new());
        }
        let settings = store.load_guild_settings().await.ok();
        let max_files = settings
            .as_ref()
            .map(|s| {
                s.effective_u32("limits.attachmentsPerMessage", None)
                    .clamp(5, 100) as usize
            })
            .unwrap_or(PROMPT_FILE_LIMIT);
        let max_bytes = prompt_bytes_limit(settings.as_ref());
        if attachment_ids.len() > max_files {
            return Err(too_many());
        }
        let mut seen = std::collections::HashSet::with_capacity(attachment_ids.len());
        for id in attachment_ids {
            if !seen.insert(id.as_str()) {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    "Duplicate attachment ID",
                ));
            }
        }

        let _guard = self.gate.lock().await;
        let mut tx = store.pool().begin().await.map_err(storage)?;
        let mut total: u64 = 0;
        let mut budget = acr_core::attachments::CLAUDE_NATIVE_BUDGET;
        let mut planned = Vec::with_capacity(attachment_ids.len());
        for id in attachment_ids {
            let row = sqlx::query(sqlx::AssertSqlSafe(format!(
                "{ATTACHMENT_FIELDS} WHERE a.attachment_id = ?"
            )))
            .bind(id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(storage)?
            .ok_or_else(|| unreadable_at("find side question file")("no such file"))?;
            let owner: String = row.get("owner");
            authorize_read(&mut tx, principal, id, &owner).await?;
            let file = decode_attachment(&row)?;
            if !file.available {
                return Err(unreadable_at("find side question file")(
                    "it was removed from storage",
                ));
            }
            total = total.saturating_add(file.size_bytes);
            if total > max_bytes {
                return Err(too_large());
            }
            let sha: String = row.get("sha256");
            let handed_over =
                acr_core::attachments::planned_handover(&file, harness, support, &mut budget);
            planned.push((file, sha, handed_over));
        }
        drop(tx);

        self.ensure_outside_projects(store).await?;
        let source = self.blobs();
        let parent = self.root.join("run");
        let transfer = parent.join(format!("btw-{run_key}"));
        private_dir(&self.root)?;
        private_dir(&parent)?;
        private_dir(&transfer)?;
        tokio::task::spawn_blocking(move || {
            planned
                .into_iter()
                .enumerate()
                .map(|(index, (file, sha, handed_over))| {
                    let bytes = read_blob(&source, &sha, file.size_bytes)?;
                    let dir = transfer.join(format!(
                        "{index}-{}",
                        Uuid::parse_str(&file.attachment_id).map_err(|_| unreadable())?
                    ));
                    private_dir(&dir)?;
                    let path = dir.join(staged_name(&file.name, &bytes));
                    if path.exists() {
                        read_blob_copy(&path, &sha, file.size_bytes)?;
                    } else {
                        new_private_file(&path, &bytes, true)?;
                    }
                    let path = acr_core::artifact_fs::normalize_windows_verbatim_prefix(&path)
                        .map_err(|_| unreadable())?;
                    if path.to_str().is_none_or(|path| {
                        path.chars()
                            .any(|ch| ch.is_control() || acr_core::redaction::is_bidi_override(ch))
                    }) {
                        return Err(unreadable());
                    }
                    Ok(acr_drivers::PromptFile {
                        file,
                        path,
                        handed_over,
                    })
                })
                .collect()
        })
        .await
        .map_err(|_| unreadable())?
    }

    /// Removes an ephemeral `/btw` staging folder created by [`stage_ephemeral`].
    pub(crate) async fn remove_ephemeral_run(&self, run_key: &str) -> CoreResult<()> {
        acr_core::ids::validate_single_component_id("run_key", run_key)?;
        let _guard = self.gate.lock().await;
        let transfer = self.root.join("run").join(format!("btw-{run_key}"));
        if transfer.exists() {
            remove_transfer(&transfer)?;
        }
        Ok(())
    }

    async fn preview_file(&self, store: &SqliteStore, id: &str) -> CoreResult<PathBuf> {
        let (attachment, bytes) = self.read(store, &Principal::Desktop, id).await?;
        let extension = safe_open_extension(&attachment, &bytes).ok_or_else(unreadable)?;
        let _guard = self.gate.lock().await;
        self.ensure_outside_projects(store).await?;
        let parent = self.root.join("open");
        private_dir(&parent)?;
        let path = parent.join(format!("{}.{}", Uuid::new_v4(), extension));
        new_private_file(&path, &bytes, false)?;
        Ok(path)
    }
}

fn read_blob_copy(path: &Path, sha: &str, size: u64) -> CoreResult<()> {
    let max_read = FILE_LIMIT.max(usize::try_from(size).unwrap_or(FILE_LIMIT));
    let bytes = read_no_follow_bounded(path, max_read).map_err(|_| unreadable())?;
    if bytes.len() as u64 == size && hex::encode(Sha256::digest(&bytes)) == sha {
        Ok(())
    } else {
        Err(unreadable())
    }
}

fn unsafe_windows_name(name: &str) -> bool {
    let stem = name
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_ascii_uppercase();
    matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || ["COM", "LPT"].iter().any(|prefix| {
        stem.strip_prefix(prefix).is_some_and(|suffix| {
            matches!(
                suffix,
                "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            )
        })
    })
}

fn safe_open_extension(file: &PromptAttachment, bytes: &[u8]) -> Option<&'static str> {
    let extension = file
        .name
        .rsplit_once('.')
        .map(|(_, ext)| ext.to_ascii_lowercase());
    if extension.as_deref().is_some_and(|ext| {
        matches!(
            ext,
            "exe"
                | "com"
                | "bat"
                | "cmd"
                | "ps1"
                | "psm1"
                | "msi"
                | "msp"
                | "vbs"
                | "vbe"
                | "js"
                | "jse"
                | "mjs"
                | "cjs"
                | "wsf"
                | "wsh"
                | "sh"
                | "zsh"
                | "bash"
                | "py"
                | "rb"
                | "pl"
                | "php"
                | "scr"
                | "dll"
                | "lnk"
                | "url"
                | "desktop"
                | "app"
                | "jar"
                | "hta"
        )
    }) || bytes.starts_with(b"#!")
    {
        return None;
    }
    let detected = detect(bytes);
    detected
        .extension
        .or_else(|| (detected.kind == AttachmentKind::Text).then_some("txt"))
}

enum PickedFile {
    Mention(acr_core::policy::FileMention),
    Copy { name: String, bytes: Vec<u8> },
    Refused(RefusedPromptFile),
}

fn prepare_picked_file(
    path: &Path,
    folder: Option<&PickMentionFolder>,
    local_limit: usize,
) -> CoreResult<PickedFile> {
    if let Some(mention) = folder.and_then(|folder| folder.mention(path)) {
        return Ok(PickedFile::Mention(mention));
    }

    let meta = fs::symlink_metadata(path).map_err(|_| unreadable())?;
    if meta.is_dir() {
        let name = path
            .file_name()
            .map(|name| name.to_string_lossy())
            .unwrap_or_default();
        return Ok(PickedFile::Refused(RefusedPromptFile {
            name: cleaned_name(&name),
            reason: PromptFileRefusal::Folder,
        }));
    }
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(unreadable)?
        .to_owned();
    if meta.len() > local_limit as u64 {
        return Err(too_large());
    }
    let bytes = read_no_follow_bounded(path, local_limit).map_err(|_| unreadable())?;
    Ok(PickedFile::Copy { name, bytes })
}

impl DaemonHandle {
    pub async fn collect_prompt_files(
        &self,
        principal: &Principal,
        epoch: DaemonEpoch,
        target: Option<&PromptFilesTarget>,
        paths: Vec<PathBuf>,
    ) -> CoreResult<PickedPromptFiles> {
        self.require_desktop(principal, Some(epoch))?;
        let settings = self.store().load_guild_settings().await.ok();
        let max_files = settings
            .as_ref()
            .map(|s| {
                s.effective_u32("limits.attachmentsPerMessage", None)
                    .clamp(5, 100) as usize
            })
            .unwrap_or(PROMPT_FILE_LIMIT);
        let local_limit = settings
            .as_ref()
            .map(|s| {
                (s.effective_u64("limits.attachmentLocalMb", None).clamp(5, 250) * 1024 * 1024)
                    as usize
            })
            .unwrap_or(FILE_LIMIT);
        let max_bytes = prompt_bytes_limit(settings.as_ref());
        if paths.len() > max_files {
            return Err(too_many());
        }
        let folder = match target.filter(|_| !paths.is_empty()) {
            Some(target) => self.pick_mention_folder(target).await.map(Arc::new),
            None => None,
        };
        let mut result = PickedPromptFiles::default();
        let mut total = 0;
        let collect = async {
            for path in paths {
                let folder = folder.clone();
                let file = tokio::task::spawn_blocking(move || {
                    prepare_picked_file(&path, folder.as_deref(), local_limit)
                })
                .await
                .map_err(|_| unreadable())??;
                match file {
                    PickedFile::Mention(mention) => result.mentions.push(mention),
                    PickedFile::Refused(refused) => result.refused.push(refused),
                    PickedFile::Copy { name, bytes } => {
                        total += bytes.len() as u64;
                        if total > max_bytes {
                            return Err(too_large());
                        }
                        result.attachments.push(
                            self.add_prompt_attachment(principal, epoch, &name, bytes)
                                .await?,
                        );
                    }
                }
            }
            Ok(())
        };
        if let Err(error) = collect.await {
            for file in result.attachments {
                let _ = self
                    .remove_prompt_attachment(principal, epoch, &file.attachment_id)
                    .await;
            }
            return Err(error);
        }
        Ok(result)
    }

    pub async fn add_prompt_attachment(
        &self,
        principal: &Principal,
        epoch: DaemonEpoch,
        name: &str,
        bytes: Vec<u8>,
    ) -> CoreResult<PromptAttachment> {
        self.check_prompt_queue_epoch(epoch)?;
        self.attachment_store
            .add(self.store(), principal, name, bytes)
            .await
    }

    pub async fn remove_prompt_attachment(
        &self,
        principal: &Principal,
        epoch: DaemonEpoch,
        id: &str,
    ) -> CoreResult<()> {
        self.check_prompt_queue_epoch(epoch)?;
        self.attachment_store
            .remove(self.store(), principal, id)
            .await
    }

    pub async fn read_prompt_attachment(
        &self,
        principal: &Principal,
        epoch: DaemonEpoch,
        id: &str,
    ) -> CoreResult<(PromptAttachment, Vec<u8>)> {
        self.check_prompt_queue_epoch(epoch)?;
        self.attachment_store
            .read(self.store(), principal, id)
            .await
    }

    pub async fn open_prompt_attachment(&self, epoch: DaemonEpoch, id: &str) -> CoreResult<()> {
        self.check_prompt_queue_epoch(epoch)?;
        let path = self.attachment_store.preview_file(self.store(), id).await?;
        #[cfg(windows)]
        let mut command = {
            let mut command = std::process::Command::new("rundll32.exe");
            command.arg("url.dll,FileProtocolHandler");
            command
        };
        #[cfg(target_os = "macos")]
        let mut command = std::process::Command::new("open");
        #[cfg(all(not(windows), not(target_os = "macos")))]
        let mut command = std::process::Command::new("xdg-open");
        command.arg(path).spawn().map_err(|_| unreadable())?;
        Ok(())
    }
}

pub(crate) fn provider_attachment_support(
    health: Option<&acr_core::harness_health::HarnessHealth>,
    harness: acr_core::domain::HarnessKind,
    model: &str,
) -> acr_core::attachments::AttachmentSupport {
    if matches!(
        harness,
        acr_core::domain::HarnessKind::Acp | acr_core::domain::HarnessKind::Grok
    ) {
        if let Some(health) = health {
            return health.attachment_support.clone();
        }
    }
    let model = health.and_then(|health| {
        health.models.iter().find(|option| {
            if model.is_empty() {
                option.is_default
            } else {
                option.id == model || option.quota_model_slug.as_deref() == Some(model)
            }
        })
    });
    acr_core::attachments::attachment_support(
        harness,
        model.and_then(|option| option.inputs.as_deref()),
    )
}

pub fn decode_attachment_name(header: &str) -> CoreResult<String> {
    if header.is_empty() || header.len() > 8192 {
        return Err(unreadable());
    }
    let mut raw = header.bytes();
    let mut decoded = Vec::with_capacity(header.len());
    while let Some(byte) = raw.next() {
        if byte == b'%' {
            let digit = |value| char::from(value).to_digit(16).map(|digit| digit as u8);
            let high = raw.next().and_then(digit).ok_or_else(unreadable)?;
            let low = raw.next().and_then(digit).ok_or_else(unreadable)?;
            decoded.push(high << 4 | low);
        } else {
            decoded.push(byte);
        }
    }
    String::from_utf8(decoded).map_err(|_| unreadable())
}

fn remove_staged_leaf_dir(folder: &Path) -> CoreResult<()> {
    reject_symlink_or_reparse_ancestors_existing(folder).map_err(|_| unreadable())?;
    for file in fs::read_dir(folder).map_err(|_| unreadable())? {
        let file = file.map_err(|_| unreadable())?.path();
        let meta = fs::symlink_metadata(&file).map_err(|_| unreadable())?;
        if !meta.is_file() || is_symlink_or_reparse(&meta) {
            return Err(unreadable());
        }
        #[cfg(windows)]
        {
            let mut permissions = meta.permissions();
            permissions.set_readonly(false);
            fs::set_permissions(&file, permissions).map_err(|_| unreadable())?;
        }
        fs::remove_file(file).map_err(|_| unreadable())?;
    }
    fs::remove_dir(folder).map_err(|_| unreadable())
}

fn remove_transfer(path: &Path) -> CoreResult<()> {
    reject_symlink_or_reparse_ancestors_existing(path).map_err(|_| unreadable())?;
    for folder in fs::read_dir(path).map_err(|_| unreadable())? {
        let folder = folder.map_err(|_| unreadable())?.path();
        remove_staged_leaf_dir(&folder)?;
    }
    fs::remove_dir(path).map_err(|_| unreadable())
}

#[cfg(test)]
mod tests {
    use super::*;
    use acr_core::attachments::HandedOver;
    use acr_core::commands::PromptInputEnvelope;
    use acr_core::domain::DispatchTarget;
    use acr_core::history::TurnQuery;
    use acr_core::policy::OperationAdmissionRequest;

    struct Fixture {
        store: SqliteStore,
        files: AttachmentStore,
    }

    impl Fixture {
        async fn new(limit: u64) -> Self {
            let store = SqliteStore::open(Path::new(":memory:"), true)
                .await
                .unwrap();
            store.seed_starter_campus_if_empty().await.unwrap();
            let mut files = AttachmentStore::new(
                std::env::temp_dir().join(format!("acr-attachment-{}", Uuid::new_v4())),
            );
            files.limit = limit;
            Self { store, files }
        }

        async fn add(&self, name: &str, content: &[u8]) -> PromptAttachment {
            self.files
                .add(&self.store, &Principal::Desktop, name, content.into())
                .await
                .unwrap()
        }

        fn prompt(request: &str, attachments: Vec<String>) -> OperationAdmissionRequest {
            OperationAdmissionRequest {
                client_request_id: request.into(),
                target: DispatchTarget::Seat {
                    seat_id: "seat-claude-lead".into(),
                },
                input: PromptInputEnvelope::LiteralPrompt {
                    text: String::new(),
                    attributed_context: vec![],
                },
                expected_turn_id: None,
                mentions: vec![],
                btw_mentions: Vec::new(),
                artifact_mentions: vec![],
                attachment_ids: attachments,
            }
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            if let Ok(entries) = fs::read_dir(self.files.root.join("run")) {
                for entry in entries.flatten() {
                    let _ = remove_transfer(&entry.path());
                }
            }
            if let Ok(entries) = fs::read_dir(self.files.artifact_reads_dir()) {
                for entry in entries.flatten() {
                    let _ = remove_staged_leaf_dir(&entry.path());
                }
            }
            let _ = fs::remove_dir_all(&self.files.root);
        }
    }

    fn code<T: std::fmt::Debug>(result: CoreResult<T>) -> RejectionCode {
        result.unwrap_err().to_wire_rejection().code
    }

    #[tokio::test]
    async fn extensionless_png_is_staged_with_detected_extension() {
        let fixture = Fixture::new(1024).await;
        let png = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x10\0\0\0\x20";
        let file = fixture.add("screenshot", png).await;
        let operation = fixture
            .store
            .admit_operation(
                &Principal::Desktop,
                &Fixture::prompt("png", vec![file.attachment_id]),
            )
            .await
            .unwrap()
            .ack
            .operation_id;
        let staged = fixture
            .files
            .stage(&fixture.store, &operation)
            .await
            .unwrap();
        assert_eq!(staged[0].file.name, "screenshot");
        assert_eq!(staged[0].path.file_name().unwrap(), "screenshot.png");
    }

    #[tokio::test]
    async fn artifact_copy_is_staged_read_only_and_reused() {
        let fixture = Fixture::new(4096).await;
        let png = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x10\0\0\0\x20".to_vec();
        let sha = hex::encode(Sha256::digest(&png));
        let path1 = fixture
            .files
            .stage_artifact_copy(&fixture.store, "art-1", 1, &sha, "shots/img", png.clone())
            .await
            .unwrap();
        assert_eq!(path1.file_name().unwrap(), "img.png");
        assert_eq!(fs::read(&path1).unwrap(), png);
        assert!(fs::metadata(&path1).unwrap().permissions().readonly());

        // Second read of the same version reuses the verified read-only copy.
        let path2 = fixture
            .files
            .stage_artifact_copy(&fixture.store, "art-1", 1, &sha, "shots/img", png)
            .await
            .unwrap();
        assert_eq!(path1, path2);
    }

    #[tokio::test]
    async fn ephemeral_btw_run_stages_and_cleans_up() {
        let fixture = Fixture::new(4096).await;
        let png = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x10\0\0\0\x20";
        let file = fixture.add("diagram", png).await;
        let support = acr_core::attachments::attachment_support(
            acr_core::domain::HarnessKind::ClaudeCode,
            None,
        );
        let staged = fixture
            .files
            .stage_ephemeral(
                &fixture.store,
                &Principal::Desktop,
                "btw-session-1",
                &[file.attachment_id.clone()],
                acr_core::domain::HarnessKind::ClaudeCode,
                &support,
            )
            .await
            .unwrap();
        assert_eq!(staged.len(), 1);
        assert_eq!(staged[0].handed_over, HandedOver::Native);
        assert!(staged[0].path.is_file());
        assert!(fs::metadata(&staged[0].path).unwrap().permissions().readonly());

        fixture
            .files
            .remove_ephemeral_run("btw-session-1")
            .await
            .unwrap();
        assert!(!staged[0].path.exists());
    }

    #[tokio::test]
    async fn uploading_again_repairs_a_corrupt_content_addressed_blob() {
        let fixture = Fixture::new(1024).await;
        let bytes = b"correct attachment";
        let prior = fixture.add("old.txt", bytes).await;
        let sha = hex::encode(Sha256::digest(bytes));
        fs::write(fixture.files.blobs().join(&sha), b"corrupt").unwrap();
        let new = fixture.add("new.txt", bytes).await;
        assert_ne!(prior.attachment_id, new.attachment_id);
        assert_eq!(
            read_blob(&fixture.files.blobs(), &sha, bytes.len() as u64).unwrap(),
            bytes
        );
        assert_eq!(fs::read_dir(fixture.files.blobs()).unwrap().count(), 1);
    }

    #[tokio::test]
    async fn sniffed_bytes_are_deduplicated_but_references_keep_names_and_content() {
        let fixture = Fixture::new(1024).await;
        let gif = b"GIF89a\x10\0\x20\0";
        let original = fixture.add("../nested/diagram.txt", gif).await;
        let same = fixture.add("another.gif", gif).await;
        assert_eq!(
            (
                original.name.as_str(),
                original.mime.as_str(),
                original.width,
                original.height
            ),
            ("diagram.txt", "image/gif", Some(16), Some(32))
        );
        assert_ne!(original.attachment_id, same.attachment_id);
        assert_eq!(fs::read_dir(fixture.files.blobs()).unwrap().count(), 1);

        let request = Fixture::prompt("attachment-only", vec![original.attachment_id.clone()]);
        let ack = fixture
            .store
            .admit_operation(&Principal::Desktop, &request)
            .await
            .unwrap()
            .ack;
        let retry = fixture
            .store
            .admit_operation(&Principal::Desktop, &request)
            .await
            .unwrap()
            .ack;
        assert!(retry.deduplicated);
        assert_eq!(ack.attachments, retry.attachments);
        assert_eq!(ack.attachments[0].handed_over, HandedOver::Native);
        let entry = fixture
            .store
            .chat_user_entry(&ack.operation_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(entry.attachments, [original.clone()]);
        let turns = fixture
            .store
            .list_turns(&TurnQuery::default())
            .await
            .unwrap();
        assert_eq!(turns.items[0].attachments, [original.clone()]);
        assert_eq!(
            code(
                fixture
                    .files
                    .remove(&fixture.store, &Principal::Desktop, &original.attachment_id)
                    .await
            ),
            RejectionCode::AttachmentUnreadable
        );
        fixture
            .files
            .remove(&fixture.store, &Principal::Desktop, &same.attachment_id)
            .await
            .unwrap();
        let staged = fixture
            .files
            .stage(&fixture.store, &ack.operation_id)
            .await
            .unwrap();
        assert_eq!(staged.len(), 1);
        let path = &staged[0].path;
        assert!(path.starts_with(fixture.files.root.join("run")));
        assert_eq!(path.file_name().unwrap(), "diagram.gif");
        assert_eq!(fs::read(path).unwrap(), gif);
        assert!(fs::metadata(path).unwrap().permissions().readonly());
        assert_eq!(
            code(
                fixture
                    .store
                    .claim_prompt_steer(&Principal::Desktop, &ack.operation_id, None, false)
                    .await
                    .map(|_| ())
            ),
            RejectionCode::FilesNotSteerable
        );
        let queued = fixture
            .store
            .list_queued_prompts(&Principal::Desktop, "seat-claude-lead")
            .await
            .unwrap();
        assert_eq!(queued[0].attachments, [original]);
    }

    #[tokio::test]
    async fn capacity_evicts_only_oldest_unreferenced_and_drafts_expire() {
        let fixture = Fixture::new(16).await;
        let saved = fixture.add("saved.txt", b"keep").await;
        fixture
            .store
            .admit_operation(
                &Principal::Desktop,
                &Fixture::prompt("saved", vec![saved.attachment_id.clone()]),
            )
            .await
            .unwrap();
        let old = fixture.add("old.txt", b"oldest").await;
        let recent = fixture.add("recent.txt", b"recent").await;
        sqlx::query(
            "UPDATE prompt_attachment_blobs SET created_at_ms = created_at_ms - 10000
            WHERE sha256 = (SELECT sha256 FROM prompt_attachments WHERE attachment_id = ?)",
        )
        .bind(&old.attachment_id)
        .execute(fixture.store.pool())
        .await
        .unwrap();
        let added = fixture.add("new.txt", b"newer").await;
        assert_eq!(
            code(
                fixture
                    .files
                    .read(&fixture.store, &Principal::Desktop, &old.attachment_id)
                    .await
            ),
            RejectionCode::AttachmentUnreadable
        );
        for id in [
            &saved.attachment_id,
            &recent.attachment_id,
            &added.attachment_id,
        ] {
            assert!(fixture
                .files
                .read(&fixture.store, &Principal::Desktop, id)
                .await
                .is_ok());
        }
        assert_eq!(
            code(
                fixture
                    .files
                    .add(
                        &fixture.store,
                        &Principal::Desktop,
                        "full.txt",
                        vec![b'a'; 13]
                    )
                    .await
            ),
            RejectionCode::AttachmentStoreFull
        );
        sqlx::query("UPDATE prompt_attachments SET created_at_ms = ?")
            .bind((Utc::now() - TimeDelta::days(8)).timestamp_millis())
            .execute(fixture.store.pool())
            .await
            .unwrap();
        fixture.files.retain(&fixture.store).await.unwrap();
        assert_eq!(fs::read_dir(fixture.files.blobs()).unwrap().count(), 1);
        assert!(fixture
            .files
            .read(&fixture.store, &Principal::Desktop, &saved.attachment_id)
            .await
            .is_ok());
    }

    #[tokio::test]
    async fn removal_and_admission_serialize_without_dangling_references() {
        let fixture = Fixture::new(1024).await;
        let file = fixture.add("race.txt", b"race").await;
        let request = Fixture::prompt("race", vec![file.attachment_id.clone()]);
        let (removed, admitted) = tokio::join!(
            fixture
                .files
                .remove(&fixture.store, &Principal::Desktop, &file.attachment_id),
            fixture.store.admit_operation(&Principal::Desktop, &request),
        );
        assert_ne!(removed.is_ok(), admitted.is_ok());
        if let Ok(admitted) = admitted {
            assert_eq!(
                fixture
                    .files
                    .read(&fixture.store, &Principal::Desktop, &file.attachment_id)
                    .await
                    .unwrap()
                    .1,
                b"race"
            );
            sqlx::query("DELETE FROM operations WHERE op_id = ?")
                .bind(&admitted.ack.operation_id)
                .execute(fixture.store.pool())
                .await
                .unwrap();
            fixture.files.retain(&fixture.store).await.unwrap();
        }
        assert_eq!(fs::read_dir(fixture.files.blobs()).unwrap().count(), 0);
    }

    #[tokio::test]
    async fn live_remote_grants_and_size_caps_protect_attachment_bytes() {
        let fixture = Fixture::new(1024).await;
        let owner = Principal::RemoteDevice {
            device_id: "file-owner".into(),
            scopes: vec!["companion:write".into()],
        };
        let visible = Principal::RemoteDevice {
            device_id: "file-visible".into(),
            scopes: vec!["companion:read".into()],
        };
        let hidden = Principal::RemoteDevice {
            device_id: "file-hidden".into(),
            scopes: vec!["companion:read".into()],
        };
        for (id, scope, seat) in [
            ("file-owner", "companion:write", "seat-claude-lead"),
            ("file-visible", "companion:read", "seat-claude-lead"),
            ("file-hidden", "companion:read", "seat-gpt-lead"),
        ] {
            fixture
                .store
                .enroll_device(
                    &id.into(),
                    "Fixture",
                    &[scope.into(), format!("seat:{seat}")],
                )
                .await
                .unwrap();
        }
        assert_eq!(
            code(
                fixture
                    .files
                    .add(
                        &fixture.store,
                        &owner,
                        "large",
                        vec![0; REMOTE_FILE_LIMIT + 1]
                    )
                    .await
            ),
            RejectionCode::AttachmentTooLarge
        );
        assert_eq!(
            code(
                fixture
                    .files
                    .add(
                        &fixture.store,
                        &Principal::Desktop,
                        "large",
                        vec![0; FILE_LIMIT + 1]
                    )
                    .await
            ),
            RejectionCode::AttachmentTooLarge
        );
        let file = fixture
            .files
            .add(&fixture.store, &owner, "private.txt", b"private".into())
            .await
            .unwrap();
        assert!(fixture
            .files
            .read(&fixture.store, &owner, &file.attachment_id)
            .await
            .is_ok());
        assert_eq!(
            code(
                fixture
                    .files
                    .read(&fixture.store, &visible, &file.attachment_id)
                    .await
            ),
            RejectionCode::AttachmentUnreadable
        );
        fixture
            .store
            .admit_operation(
                &owner,
                &Fixture::prompt("remote-file", vec![file.attachment_id.clone()]),
            )
            .await
            .unwrap();
        assert!(fixture
            .files
            .read(&fixture.store, &visible, &file.attachment_id)
            .await
            .is_ok());
        assert_eq!(
            code(
                fixture
                    .files
                    .read(&fixture.store, &hidden, &file.attachment_id)
                    .await
            ),
            RejectionCode::AttachmentUnreadable
        );
        // A download opens the file under the same rules.
        let (_, sha, mut opened) = fixture
            .files
            .open(&fixture.store, &visible, &file.attachment_id)
            .await
            .unwrap();
        let mut bytes = Vec::new();
        std::io::Read::read_to_end(&mut opened, &mut bytes).unwrap();
        assert_eq!(hex::encode(Sha256::digest(&bytes)), sha);
        assert_eq!(
            code(
                fixture
                    .files
                    .open(&fixture.store, &hidden, &file.attachment_id)
                    .await
            ),
            RejectionCode::AttachmentUnreadable
        );
        fixture.store.revoke_device("file-owner").await.unwrap();
        assert_eq!(
            code(
                fixture
                    .files
                    .read(&fixture.store, &owner, &file.attachment_id)
                    .await
            ),
            RejectionCode::Unauthorized
        );
    }

    #[tokio::test]
    async fn an_attachment_store_junction_or_symlink_is_refused() {
        let fixture = Fixture::new(1024).await;
        fs::create_dir(&fixture.files.root).unwrap();
        let outside = fixture.files.root.join("outside");
        fs::create_dir(&outside).unwrap();
        let link = fixture.files.blobs();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, &link).unwrap();
        #[cfg(windows)]
        assert!(std::process::Command::new("cmd")
            .args(["/D", "/C", "mklink", "/J"])
            .arg(&link)
            .arg(&outside)
            .status()
            .unwrap()
            .success());
        assert_eq!(
            code(
                fixture
                    .files
                    .add(
                        &fixture.store,
                        &Principal::Desktop,
                        "file.txt",
                        b"payload".into()
                    )
                    .await
            ),
            RejectionCode::AttachmentUnreadable
        );
        assert_eq!(fs::read_dir(outside).unwrap().count(), 0);
        #[cfg(windows)]
        fs::remove_dir(link).unwrap();
        #[cfg(unix)]
        fs::remove_file(link).unwrap();
    }

    #[tokio::test]
    async fn queued_edits_validate_total_bytes_and_replace_file_references_atomically() {
        let fixture = Fixture::new(1024).await;
        let original = fixture.add("original.txt", b"original").await;
        let replacement = fixture.add("replacement.txt", b"replacement").await;
        let request = Fixture::prompt("queue-edit", vec![original.attachment_id.clone()]);
        let ack = fixture
            .store
            .admit_operation(&Principal::Desktop, &request)
            .await
            .unwrap()
            .ack;
        let mut edit = acr_core::policy::UpdateQueuedPrompt {
            operation_id: ack.operation_id.clone(),
            expected_revision: 1,
            text: String::new(),
            attachment_ids: vec![original.attachment_id.clone(); 21],
            mentions: vec![],
        };
        assert_eq!(
            code(
                fixture
                    .store
                    .update_queued_prompt(&Principal::Desktop, &edit)
                    .await
            ),
            RejectionCode::TooManyAttachments
        );
        let mut ids = Vec::new();
        for marker in b'a'..=b'e' {
            ids.push(fixture.add("size.txt", &[marker]).await.attachment_id);
        }
        sqlx::query("UPDATE prompt_attachment_blobs SET size_bytes = ? WHERE size_bytes = 1")
            .bind(FILE_LIMIT as u32)
            .execute(fixture.store.pool())
            .await
            .unwrap();
        edit.attachment_ids = ids;
        assert_eq!(
            code(
                fixture
                    .store
                    .update_queued_prompt(&Principal::Desktop, &edit)
                    .await
            ),
            RejectionCode::AttachmentTooLarge
        );
        edit.attachment_ids = vec![replacement.attachment_id.clone()];
        fixture
            .store
            .update_queued_prompt(&Principal::Desktop, &edit)
            .await
            .unwrap();
        let entry = fixture
            .store
            .chat_user_entry(&ack.operation_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(entry.attachments, [replacement]);
        fixture
            .files
            .remove(&fixture.store, &Principal::Desktop, &original.attachment_id)
            .await
            .unwrap();
        let original_ack = fixture
            .store
            .admit_operation(&Principal::Desktop, &request)
            .await
            .unwrap()
            .ack;
        assert_eq!(original_ack.attachments, ack.attachments);
    }

    #[tokio::test]
    async fn executable_and_script_files_do_not_reach_the_system_opener() {
        let fixture = Fixture::new(1024).await;
        for (name, bytes) in [
            ("executable.pdf", b"MZ\0\x01".as_slice()),
            ("sneaky.exe", b"%PDF-1.5".as_slice()),
            ("script.ps1", b"Write-Output 'test'".as_slice()),
            ("script.txt", b"#!/bin/sh\nexit".as_slice()),
        ] {
            let file = fixture.add(name, bytes).await;
            assert_eq!(
                code(
                    fixture
                        .files
                        .preview_file(&fixture.store, &file.attachment_id)
                        .await
                ),
                RejectionCode::AttachmentUnreadable
            );
        }
        let file = fixture.add("report.exe.pdf", b"%PDF-1.5").await;
        let path = fixture
            .files
            .preview_file(&fixture.store, &file.attachment_id)
            .await
            .unwrap();
        assert_eq!(path.extension().unwrap(), "pdf");
        let svg = fixture.add("drawing.svg", b"<svg/>").await;
        let path = fixture
            .files
            .preview_file(&fixture.store, &svg.attachment_id)
            .await
            .unwrap();
        assert_eq!(path.extension().unwrap(), "txt");
    }

    #[tokio::test]
    async fn remote_pc_desktop_authority_can_remove_desktop_draft_attachment_until_revoked() {
        let fixture = Fixture::new(1024).await;
        let scopes = vec![acr_core::policy::COMPANION_DESKTOP_SCOPE.to_string()];
        fixture
            .store
            .enroll_device(&"remote-pc".into(), "Remote PC", &scopes)
            .await
            .unwrap();
        let remote_pc = Principal::RemoteDevice {
            device_id: "remote-pc".into(),
            scopes,
        };
        let desktop_draft = fixture
            .files
            .add(&fixture.store, &Principal::Desktop, "draft.txt", b"hello".into())
            .await
            .unwrap();
        fixture
            .files
            .remove(&fixture.store, &remote_pc, &desktop_draft.attachment_id)
            .await
            .unwrap();

        let second_draft = fixture
            .files
            .add(&fixture.store, &Principal::Desktop, "draft2.txt", b"world".into())
            .await
            .unwrap();
        fixture.store.revoke_device("remote-pc").await.unwrap();
        assert_eq!(
            code(
                fixture
                    .files
                    .remove(&fixture.store, &remote_pc, &second_draft.attachment_id)
                    .await
            ),
            RejectionCode::Unauthorized
        );
    }

    #[tokio::test]
    async fn corrupt_settings_skips_attachment_retention_and_missing_row_uses_default() {
        let fixture = Fixture::new(1024).await;
        let old = fixture.add("old-draft.txt", b"important").await;
        let old_ms = (Utc::now() - TimeDelta::days(30)).timestamp_millis();
        sqlx::query("UPDATE prompt_attachments SET created_at_ms = ? WHERE attachment_id = ?")
            .bind(old_ms)
            .bind(&old.attachment_id)
            .execute(fixture.store.pool())
            .await
            .unwrap();
        // Simulate settings read failure via corrupt JSON.
        sqlx::query(
            "INSERT INTO daemon_meta (key, value, updated_at, updated_at_ms)
             VALUES ('guild_settings', '{corrupt', '2026-01-01T00:00:00Z', 0)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        )
        .execute(fixture.store.pool())
        .await
        .unwrap();

        fixture.files.retain(&fixture.store).await.unwrap();
        let remaining_corrupt: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM prompt_attachments WHERE attachment_id = ?",
        )
        .bind(&old.attachment_id)
        .fetch_one(fixture.store.pool())
        .await
        .unwrap();
        assert_eq!(
            remaining_corrupt, 1,
            "corrupt settings must skip attachment cleanup instead of pruning at 7-day default"
        );

        // Absent `guild_settings` row still applies the 7-day default.
        sqlx::query("DELETE FROM daemon_meta WHERE key = 'guild_settings'")
            .execute(fixture.store.pool())
            .await
            .unwrap();
        fixture.files.retain(&fixture.store).await.unwrap();
        let remaining_default: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM prompt_attachments WHERE attachment_id = ?",
        )
        .bind(&old.attachment_id)
        .fetch_one(fixture.store.pool())
        .await
        .unwrap();
        assert_eq!(
            remaining_default, 0,
            "missing guild_settings row must prune expired attachment at default 7-day cutoff"
        );
    }
}
