//! Reading whole files for the user: saving a copy on this computer, downloading to a remote device,
//! and the media a viewer shows. Workspace files, artifacts and message attachments go the same way.
//! Downloads stream from the opened file, so their size does not cost memory.

use std::fs;
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::task::{ready, Context, Poll};

use acr_core::artifact_fs::{open_contained_workspace_file, resolve_artifact_mime_type};
use acr_core::attachments::{cleaned_name, too_large, unreadable};
use acr_core::error::{CoreError, CoreRejection, CoreResult, RejectionCode};
use acr_core::ids::{ProjectId, SeatId};
use acr_core::policy::Principal;
use axum::body::{Body, Bytes};
use axum::extract::rejection::QueryRejection;
use axum::extract::{Query, State};
use axum::http::header::{
    CONTENT_DISPOSITION, CONTENT_LENGTH, CONTENT_TYPE, X_CONTENT_TYPE_OPTIONS,
};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use http_body::{Frame, SizeHint};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncRead, ReadBuf};

use crate::companion::{history_headers, map_error_response, require_scope, CompanionState};
use crate::state::DesktopFileTarget;
use crate::DaemonHandle;

const CHUNK_BYTES: usize = 256 * 1024;

/// A file the user can see in the app.
#[derive(Debug, Clone, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum FileSource {
    /// In the project or seat workspace, or an absolute path elsewhere on this computer.
    File {
        project_id: ProjectId,
        seat_id: Option<SeatId>,
        path: String,
    },
    /// The newest version unless `version` names another.
    Artifact {
        project_id: ProjectId,
        artifact_id: String,
        version: Option<u32>,
    },
    Attachment {
        attachment_id: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadInfo {
    pub name: String,
    pub byte_size: u64,
    /// `limits.downloadMb` in bytes; a larger file is refused.
    pub limit_bytes: u64,
}

/// What came of saving a file on this computer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "state",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum SaveFileOutcome {
    Saved { path: String },
    /// The user closed the dialog.
    Cancelled,
    TooLarge { byte_size: u64, limit_bytes: u64 },
}

struct OpenedFile {
    name: String,
    mime: String,
    byte_size: u64,
    file: fs::File,
    /// Digest of the stored copy, compared once everything was read.
    sha256: Option<String>,
}

fn changed_while_reading() -> std::io::Error {
    std::io::Error::new(ErrorKind::InvalidData, "the file changed while it was read")
}

/// Hashes what is read from an [`OpenedFile`] and checks its size and digest at the end.
struct ReadCheck {
    left: u64,
    digest: Option<(Sha256, String)>,
}

impl ReadCheck {
    fn new(byte_size: u64, sha256: Option<String>) -> Self {
        Self {
            left: byte_size,
            digest: sha256.map(|sha| (Sha256::new(), sha)),
        }
    }

    /// Takes the next piece; an empty one means the file ended early.
    fn take(&mut self, piece: &[u8]) -> std::io::Result<()> {
        if piece.is_empty() {
            return Err(changed_while_reading());
        }
        self.left -= piece.len() as u64;
        if let Some((hasher, _)) = &mut self.digest {
            hasher.update(piece);
        }
        if self.left == 0 {
            if let Some((hasher, expected)) = self.digest.take() {
                if hex::encode(hasher.finalize()) != expected {
                    return Err(changed_while_reading());
                }
            }
        }
        Ok(())
    }

    fn next_len(&self) -> usize {
        usize::try_from(self.left).map_or(CHUNK_BYTES, |left| left.min(CHUNK_BYTES))
    }
}

impl OpenedFile {
    fn copy_to(mut self, target: &mut impl Write) -> std::io::Result<()> {
        let mut check = ReadCheck::new(self.byte_size, self.sha256.take());
        let mut chunk = vec![0; CHUNK_BYTES];
        while check.left > 0 {
            let read = match self.file.read(&mut chunk[..check.next_len()]) {
                Err(error) if error.kind() == ErrorKind::Interrupted => continue,
                read => read?,
            };
            check.take(&chunk[..read])?;
            target.write_all(&chunk[..read])?;
        }
        Ok(())
    }
}

/// Writes next to the chosen file first, so a failed copy never leaves half a file under its name and
/// saving a file over itself is safe.
fn save_as(opened: OpenedFile, target: &Path) -> std::io::Result<()> {
    let folder = target.parent().unwrap_or(Path::new("."));
    let partial = folder.join(format!(".{}.part", uuid::Uuid::new_v4().simple()));
    let result = (|| {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&partial)?;
        opened.copy_to(&mut file)?;
        drop(file);
        fs::rename(&partial, target)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&partial);
    }
    result
}

impl DaemonHandle {
    async fn open_source(
        &self,
        principal: &Principal,
        source: &FileSource,
    ) -> CoreResult<OpenedFile> {
        match source {
            FileSource::File {
                project_id,
                seat_id,
                path,
            } => {
                let DesktopFileTarget {
                    root,
                    rel_path,
                    enforce_remote_host_blocklist,
                } = self
                    .resolve_desktop_file_target(principal, project_id, seat_id.as_deref(), path)
                    .await?;
                let blocked_roots = if enforce_remote_host_blocklist {
                    self.remote_host_blocked_roots()
                } else {
                    Vec::new()
                };
                let opened = tokio::task::spawn_blocking(move || {
                    open_contained_workspace_file(&root, &rel_path, |opened_path| {
                        if enforce_remote_host_blocklist {
                            acr_core::artifact_fs::check_remote_host_file_allowed_with_data_dirs(
                                opened_path,
                                &blocked_roots,
                            )
                        } else {
                            Ok(())
                        }
                    })
                })
                .await
                .map_err(|error| CoreError::Storage(error.to_string()))??;
                Ok(OpenedFile {
                    name: cleaned_name(&opened.normalized_rel_path),
                    mime: resolve_artifact_mime_type(None, &opened.normalized_rel_path, &[]),
                    byte_size: opened.byte_size,
                    file: opened.file,
                    sha256: None,
                })
            }
            FileSource::Artifact {
                project_id,
                artifact_id,
                version,
            } => {
                self.require_desktop(principal, None)?;
                acr_core::ids::validate_single_component_id("artifact_id", artifact_id)?;
                let artifact = self
                    .store()
                    .get_whiteboard_artifact_version(project_id, artifact_id, *version)
                    .await?
                    .ok_or_else(|| {
                        CoreError::rejected(RejectionCode::NotFound, "artifact not found")
                    })?;
                let blob = acr_core::artifact_fs::content_addressed_blob_path(
                    &self.config().blobs_dir,
                    &artifact.sha256,
                )?;
                let (file, meta) = tokio::task::spawn_blocking(move || {
                    acr_core::artifact_fs::open_regular_file_no_follow(&blob)
                })
                .await
                .map_err(|error| CoreError::Storage(error.to_string()))??;
                Ok(OpenedFile {
                    name: cleaned_name(&artifact.source_rel_path),
                    mime: resolve_artifact_mime_type(
                        Some(&artifact.mime_type),
                        &artifact.source_rel_path,
                        &[],
                    ),
                    byte_size: meta.len(),
                    file,
                    sha256: Some(artifact.sha256),
                })
            }
            FileSource::Attachment { attachment_id } => {
                let (attachment, sha, file) = self
                    .attachment_store
                    .open(self.store(), principal, attachment_id)
                    .await?;
                Ok(OpenedFile {
                    name: attachment.name,
                    mime: attachment.mime,
                    byte_size: attachment.size_bytes,
                    file,
                    sha256: Some(sha),
                })
            }
        }
    }

    /// The name and size of a file, for telling the user before a download starts.
    pub async fn download_info(
        &self,
        principal: &Principal,
        source: &FileSource,
    ) -> CoreResult<DownloadInfo> {
        let opened = self.open_source(principal, source).await?;
        Ok(DownloadInfo {
            name: opened.name,
            byte_size: opened.byte_size,
            limit_bytes: self.configured_download_limit_bytes().await,
        })
    }

    async fn open_download(
        &self,
        principal: &Principal,
        source: &FileSource,
    ) -> CoreResult<OpenedFile> {
        let opened = self.open_source(principal, source).await?;
        if opened.byte_size > self.configured_download_limit_bytes().await {
            return Err(too_large());
        }
        Ok(opened)
    }

    /// The bytes of a file that a viewer shows, up to `limits.previewMb`.
    pub async fn read_file_content(
        &self,
        principal: &Principal,
        source: &FileSource,
    ) -> CoreResult<(String, Vec<u8>)> {
        let opened = self.open_source(principal, source).await?;
        if opened.byte_size > self.configured_preview_limit_bytes().await {
            return Err(too_large());
        }
        let mime = opened.mime.clone();
        let bytes = tokio::task::spawn_blocking(move || {
            let mut bytes = Vec::with_capacity(opened.byte_size as usize);
            opened.copy_to(&mut bytes).map(|()| bytes)
        })
        .await
        .map_err(|error| CoreError::Storage(error.to_string()))?
        .map_err(|error| CoreError::Storage(error.to_string()))?;
        Ok((mime, bytes))
    }

    /// Copies a file to `target`, which the user picked on this computer.
    pub async fn save_file(&self, source: &FileSource, target: PathBuf) -> CoreResult<()> {
        let opened = self.open_download(&Principal::Desktop, source).await?;
        tokio::task::spawn_blocking(move || save_as(opened, &target))
            .await
            .map_err(|error| CoreError::Storage(error.to_string()))?
            .map_err(|error| {
                tracing::warn!(%error, "a file could not be saved");
                CoreError::Storage(format!("the file could not be saved: {error}"))
            })
    }
}

struct FileBody {
    file: tokio::fs::File,
    chunk: Box<[u8]>,
    check: ReadCheck,
}

impl FileBody {
    fn new(opened: OpenedFile) -> Self {
        Self {
            file: tokio::fs::File::from_std(opened.file),
            chunk: vec![0; CHUNK_BYTES].into_boxed_slice(),
            check: ReadCheck::new(opened.byte_size, opened.sha256),
        }
    }
}

impl http_body::Body for FileBody {
    type Data = Bytes;
    type Error = std::io::Error;

    fn poll_frame(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, std::io::Error>>> {
        let this = self.get_mut();
        if this.check.left == 0 {
            return Poll::Ready(None);
        }
        let wanted = this.check.next_len();
        let mut buffer = ReadBuf::new(&mut this.chunk[..wanted]);
        let read = ready!(Pin::new(&mut this.file).poll_read(cx, &mut buffer))
            .and_then(|()| this.check.take(buffer.filled()));
        Poll::Ready(Some(read.map(|()| {
            Frame::data(Bytes::copy_from_slice(buffer.filled()))
        })))
    }

    fn is_end_stream(&self) -> bool {
        self.check.left == 0
    }

    fn size_hint(&self) -> SizeHint {
        SizeHint::with_exact(self.check.left)
    }
}

/// `attachment` with the name twice: plain for old readers and percent-encoded for every other name.
fn content_disposition(name: &str) -> String {
    let plain: String = name
        .chars()
        .map(|ch| {
            if ch.is_ascii_graphic() && !matches!(ch, '"' | '\\' | '%') || ch == ' ' {
                ch
            } else {
                '_'
            }
        })
        .collect();
    let mut encoded = String::with_capacity(name.len());
    for byte in name.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            encoded.push(char::from(byte));
        } else {
            encoded.push_str(&format!("%{byte:02X}"));
        }
    }
    format!("attachment; filename=\"{plain}\"; filename*=UTF-8''{encoded}")
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DownloadQuery {
    /// A [`FileSource`] as JSON.
    source: String,
    /// Answers with the [`DownloadInfo`] instead of the file, so the page can explain a refusal.
    #[serde(default)]
    check: bool,
}

pub(crate) async fn download_handler(
    State(state): State<CompanionState>,
    headers: HeaderMap,
    query: Result<Query<DownloadQuery>, QueryRejection>,
) -> Result<Response, (StatusCode, Json<CoreRejection>)> {
    let principal = state
        .auth
        .authenticate_device(&headers)
        .await
        .map_err(map_error_response)?;
    require_scope(&principal, "companion:read").map_err(map_error_response)?;
    let invalid = || {
        map_error_response(CoreError::rejected(
            RejectionCode::InvalidInput,
            "invalid download request",
        ))
    };
    let Query(query) = query.map_err(|_| invalid())?;
    let source: FileSource = serde_json::from_str(&query.source).map_err(|_| invalid())?;
    let mut headers = history_headers(state.daemon.daemon_epoch());
    if query.check {
        let info = state
            .daemon
            .download_info(&principal, &source)
            .await
            .map_err(map_error_response)?;
        return Ok((headers, Json(info)).into_response());
    }
    let opened = state
        .daemon
        .open_download(&principal, &source)
        .await
        .map_err(map_error_response)?;
    let header = |value: &str| {
        HeaderValue::from_str(value).map_err(|_| map_error_response(unreadable()))
    };
    headers.insert("x-acr-attachment-mime", header(&opened.mime)?);
    headers.insert(
        CONTENT_TYPE,
        HeaderValue::from_static("application/octet-stream"),
    );
    headers.insert(CONTENT_LENGTH, HeaderValue::from(opened.byte_size));
    headers.insert(
        CONTENT_DISPOSITION,
        header(&content_disposition(&opened.name))?,
    );
    headers.insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    Ok((headers, Body::new(FileBody::new(opened))).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn opened(path: &Path, sha256: Option<&str>) -> OpenedFile {
        let file = fs::File::open(path).unwrap();
        OpenedFile {
            name: "file".into(),
            mime: "application/octet-stream".into(),
            byte_size: file.metadata().unwrap().len(),
            file,
            sha256: sha256.map(str::to_owned),
        }
    }

    #[test]
    fn a_saved_copy_is_whole_or_not_there() {
        let folder = std::env::temp_dir().join(format!("acr-save-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&folder).unwrap();
        let source = folder.join("source.bin");
        let bytes: Vec<u8> = (0..CHUNK_BYTES * 2 + 7).map(|n| (n % 253) as u8).collect();
        fs::write(&source, &bytes).unwrap();
        let sha = hex::encode(Sha256::digest(&bytes));

        let copy = folder.join("copy.bin");
        fs::write(&copy, b"older").unwrap();
        let wrong = "0".repeat(64);
        assert!(save_as(opened(&source, Some(&wrong)), &copy).is_err());
        assert_eq!(fs::read(&copy).unwrap(), b"older", "a failed copy keeps the old file");
        save_as(opened(&source, Some(&sha)), &copy).unwrap();
        assert!(fs::read(&copy).unwrap() == bytes);
        save_as(opened(&source, None), &source).unwrap();
        assert!(fs::read(&source).unwrap() == bytes, "a file can be saved over itself");

        let names: std::collections::BTreeSet<_> = fs::read_dir(&folder)
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        assert_eq!(names, ["copy.bin", "source.bin"].map(Into::into).into());
        fs::remove_dir_all(folder).unwrap();
    }

    #[tokio::test]
    async fn a_download_breaks_off_when_the_stored_file_is_damaged() {
        let path = std::env::temp_dir().join(format!("acr-body-{}", uuid::Uuid::new_v4()));
        fs::write(&path, b"stored").unwrap();
        let wrong = "0".repeat(64);
        let body = Body::new(FileBody::new(opened(&path, Some(&wrong))));
        assert!(axum::body::to_bytes(body, usize::MAX).await.is_err());
        fs::remove_file(path).unwrap();
    }
}
