//! Symlink & reparse-point-safe workspace file reader for immutable artifact pinning (P0-09, G7).
//!
//! Defends against:
//! - Path traversal (`..`, absolute paths, Windows drive/ADS prefixes)
//! - Symlinks / directory junctions / reparse points targeting `~/.ssh` or outside the workspace
//! - Intermediate parent-directory swap TOCTOU races:
//!   - Unix: component-by-component `openat` with `libc::O_NOFOLLOW | libc::O_CLOEXEC` relative to a
//!     trusted root directory descriptor (`O_DIRECTORY` on every parent segment).
//!   - Windows: opens the trusted root directory handle AND the target file handle with
//!     `FILE_FLAG_OPEN_REPARSE_POINT`, resolves both handles with growth-retry
//!     `GetFinalPathNameByHandleW`, explicitly qualifies DOS / UNC namespaces (rejecting raw
//!     `\\?\Volume{...}` and device namespaces), and checks containment on the opened handles.
//! - Memory exhaustion (OOM) on multi-GB files via hard streaming byte ceiling.

use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};

use sha2::{Digest, Sha256};

use crate::error::{CoreError, CoreResult, RejectionCode};

/// Default hard ceiling for pinned Whiteboard artifacts (10 MiB, prevents 2 GB OOM in G7).
pub const MAX_PINNED_ARTIFACT_BYTES: u64 = 10 * 1024 * 1024;

/// Verified immutable artifact read result ready to persist into content-addressed blob storage.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedArtifactBlob {
    pub normalized_rel_path: String,
    pub sha256_hex: String,
    pub byte_size: i64,
    pub bytes: Vec<u8>,
}

/// Resolves and streams a relative file strictly inside `workspace_root`, rejecting every
/// symlink/reparse point along the path and aborting cleanly if size exceeds `max_bytes`.
pub fn read_contained_workspace_artifact(
    workspace_root: &Path,
    rel_path: &str,
    max_bytes: u64,
) -> CoreResult<VerifiedArtifactBlob> {
    if !workspace_root.is_absolute() {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "workspace_root must be an absolute path",
        ));
    }

    let rel = Path::new(rel_path);
    if rel.is_absolute() {
        return Err(CoreError::rejected(
            RejectionCode::Forbidden,
            "artifact relative path must not be absolute",
        ));
    }

    let mut clean_segments: Vec<String> = Vec::new();
    for component in rel.components() {
        match component {
            Component::Normal(seg) => {
                let seg_str = seg.to_str().ok_or_else(|| {
                    CoreError::rejected(
                        RejectionCode::InvalidInput,
                        "artifact path contains non-UTF-8 segment",
                    )
                })?;
                if seg_str.is_empty() || seg_str.contains('\0') {
                    return Err(CoreError::rejected(
                        RejectionCode::InvalidInput,
                        "artifact path segment is invalid",
                    ));
                }
                if seg_str.contains(':') {
                    return Err(CoreError::rejected(
                        RejectionCode::Forbidden,
                        "artifact path cannot contain drive/ADS colons",
                    ));
                }
                clean_segments.push(seg_str.to_string());
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(CoreError::rejected(
                    RejectionCode::Forbidden,
                    "artifact path traversal outside workspace root is forbidden",
                ));
            }
        }
    }

    if clean_segments.is_empty() {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "artifact relative path must reference a file",
        ));
    }

    let mut file = open_contained_regular_file(workspace_root, &clean_segments)?;
    let opened_meta = file
        .metadata()
        .map_err(|e| CoreError::Storage(format!("failed to stat opened artifact handle: {e}")))?;
    if !opened_meta.is_file() || is_symlink_or_reparse(&opened_meta) {
        return Err(CoreError::rejected(
            RejectionCode::Forbidden,
            "opened artifact handle is not a regular non-reparse file",
        ));
    }
    if opened_meta.len() > max_bytes {
        return Err(CoreError::rejected(
            RejectionCode::PolicyDenied,
            format!(
                "opened artifact size ({} bytes) exceeds maximum allowed ceiling ({max_bytes} bytes)",
                opened_meta.len()
            ),
        ));
    }

    let mut hasher = Sha256::new();
    let mut bytes = Vec::with_capacity((opened_meta.len() as usize).min(65536));
    let mut chunk = [0u8; 16384];
    let mut total: u64 = 0;

    loop {
        let n = file
            .read(&mut chunk)
            .map_err(|e| CoreError::Storage(format!("failed reading artifact: {e}")))?;
        if n == 0 {
            break;
        }
        total = total.saturating_add(n as u64);
        if total > max_bytes {
            return Err(CoreError::rejected(
                RejectionCode::PolicyDenied,
                format!("artifact stream exceeded ceiling ({max_bytes} bytes) while reading"),
            ));
        }
        hasher.update(&chunk[..n]);
        bytes.extend_from_slice(&chunk[..n]);
    }

    let sha256_hex = hex::encode(hasher.finalize());
    let byte_size = i64::try_from(total).map_err(|_| {
        CoreError::rejected(RejectionCode::InvalidInput, "artifact byte size overflow")
    })?;

    Ok(VerifiedArtifactBlob {
        normalized_rel_path: clean_segments.join("/"),
        sha256_hex,
        byte_size,
        bytes,
    })
}

/// Computes the deterministic blob storage path under `blobs_dir/<sha256[0..2]>/<sha256>`.
pub fn content_addressed_blob_path(blobs_dir: &Path, sha256_hex: &str) -> CoreResult<PathBuf> {
    if sha256_hex.len() != 64 || !sha256_hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "invalid SHA-256 hex digest",
        ));
    }
    Ok(blobs_dir.join(&sha256_hex[..2]).join(sha256_hex))
}

/// Ensures an owner-controlled directory exists (`0700` on Unix) before blob publication (P0-09).
pub fn ensure_owner_dir(dir: &Path) -> CoreResult<()> {
    fs::create_dir_all(dir)
        .map_err(|e| CoreError::Storage(format!("failed creating directory: {e}")))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700)).map_err(|e| {
            CoreError::Storage(format!(
                "failed setting owner-only directory permissions: {e}"
            ))
        })?;
    }
    Ok(())
}

/// Publishes a synced staging blob to its immutable content-addressed destination with a
/// write-through directory-entry durability barrier on Windows (`MOVEFILE_WRITE_THROUGH`)
/// and `rename` + `sync_parent_dir` on Unix (P0-09).
///
/// Returns `Ok(true)` if this call published the new file, or `Ok(false)` if another writer
/// concurrently published `dst` first (`AlreadyExists`).
pub fn publish_file_durable(src_tmp: &Path, dst: &Path) -> CoreResult<bool> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Foundation::{ERROR_ALREADY_EXISTS, ERROR_FILE_EXISTS};
        use windows_sys::Win32::Storage::FileSystem::{MoveFileExW, MOVEFILE_WRITE_THROUGH};

        let src_w: Vec<u16> = src_tmp
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let dst_w: Vec<u16> = dst
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let ok = unsafe { MoveFileExW(src_w.as_ptr(), dst_w.as_ptr(), MOVEFILE_WRITE_THROUGH) };
        if ok == 0 {
            let err = std::io::Error::last_os_error();
            let raw = err.raw_os_error().map(|c| c as u32);
            if raw == Some(ERROR_ALREADY_EXISTS) || raw == Some(ERROR_FILE_EXISTS) {
                return Ok(false);
            }
            return Err(CoreError::Storage(format!(
                "MoveFileExW(MOVEFILE_WRITE_THROUGH) failed publishing `{}`: {err}",
                dst.display()
            )));
        }
        sync_parent_dir(dst)?;
        Ok(true)
    }
    #[cfg(not(windows))]
    {
        match fs::hard_link(src_tmp, dst) {
            Ok(()) => {
                let _ = fs::remove_file(src_tmp);
                sync_parent_dir(dst)?;
                Ok(true)
            }
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => Ok(false),
            Err(_) => {
                fs::rename(src_tmp, dst).map_err(|e| {
                    CoreError::Storage(format!("failed publishing `{}`: {e}", dst.display()))
                })?;
                sync_parent_dir(dst)?;
                Ok(true)
            }
        }
    }
}

/// Flushes directory/file durability barriers before committing SQLite metadata so a power-loss
/// crash cannot leave committed metadata pointing to an unpersisted blob or missing directory
/// entry (P0-09). Never silently swallows open or flush I/O errors.
pub fn sync_parent_dir(path: &Path) -> CoreResult<()> {
    let Some(parent) = path.parent() else {
        return Ok(());
    };
    #[cfg(unix)]
    {
        let dir = fs::File::open(parent).map_err(|e| {
            CoreError::Storage(format!(
                "failed opening parent directory for durability sync: {e}"
            ))
        })?;
        dir.sync_all().map_err(|e| {
            CoreError::Storage(format!("failed syncing parent directory entry: {e}"))
        })?;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Foundation::HANDLE;
        use windows_sys::Win32::Storage::FileSystem::{
            FlushFileBuffers, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
        };

        // 1. Fail closed if the parent directory itself cannot be opened cleanly.
        let _parent_dir = fs::OpenOptions::new()
            .read(true)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .open(parent)
            .map_err(|e| {
                CoreError::Storage(format!(
                    "failed opening Windows parent directory `{}` for durability verification: {e}",
                    parent.display()
                ))
            })?;

        // 2. If `path` is a published regular file, open it no-follow with write access and
        //    enforce `FlushFileBuffers` directly on its NTFS MFT/data stream (never swallowed!).
        let meta = fs::symlink_metadata(path).map_err(|e| {
            CoreError::Storage(format!(
                "failed inspecting durability target `{}`: {e}",
                path.display()
            ))
        })?;
        if meta.file_type().is_file() {
            let file = fs::OpenOptions::new()
                .read(true)
                .write(true)
                .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
                .open(path)
                .map_err(|e| {
                    CoreError::Storage(format!(
                        "failed opening Windows file `{}` for durability flush: {e}",
                        path.display()
                    ))
                })?;
            let ok = unsafe { FlushFileBuffers(file.as_raw_handle() as HANDLE) };
            if ok == 0 {
                let err = std::io::Error::last_os_error();
                return Err(CoreError::Storage(format!(
                    "FlushFileBuffers failed for Windows file `{}`: {err}",
                    path.display()
                )));
            }
        }
    }
    Ok(())
}

/// Verifies an existing content-addressed blob file by opening with no-follow, confirming
/// it is a regular non-reparse file within `max_bytes` matching `expected_size`, and streaming
/// its bounded SHA-256 to match `expected_sha256_hex` (P0-09).
pub fn verify_regular_file_sha256(
    path: &Path,
    expected_sha256_hex: &str,
    expected_size: u64,
    max_bytes: u64,
) -> CoreResult<()> {
    if expected_size > max_bytes {
        return Err(CoreError::rejected(
            RejectionCode::PolicyDenied,
            "expected blob size exceeds ceiling",
        ));
    }
    let mut open_opts = fs::OpenOptions::new();
    open_opts.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        open_opts.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        open_opts.custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC);
    }
    let mut file = open_opts
        .open(path)
        .map_err(|e| CoreError::Storage(format!("failed opening blob for verification: {e}")))?;
    let meta = file
        .metadata()
        .map_err(|e| CoreError::Storage(format!("failed stating blob handle: {e}")))?;
    if !meta.is_file() || is_symlink_or_reparse(&meta) {
        return Err(CoreError::rejected(
            RejectionCode::Forbidden,
            "existing blob destination is not a regular file",
        ));
    }
    if meta.len() > max_bytes || meta.len() != expected_size {
        return Err(CoreError::rejected(
            RejectionCode::Conflict,
            "existing blob size mismatch or exceeds ceiling",
        ));
    }
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 16384];
    let mut total: u64 = 0;
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| CoreError::Storage(format!("failed hashing blob: {e}")))?;
        if n == 0 {
            break;
        }
        total = total.saturating_add(n as u64);
        if total > max_bytes || total > expected_size {
            return Err(CoreError::rejected(
                RejectionCode::Conflict,
                "existing blob stream exceeded expected size ceiling",
            ));
        }
        hasher.update(&buf[..n]);
    }
    if total != expected_size {
        return Err(CoreError::rejected(
            RejectionCode::Conflict,
            "existing blob truncated relative to expected size",
        ));
    }
    let actual = hex::encode(hasher.finalize());
    if actual != expected_sha256_hex {
        return Err(CoreError::rejected(
            RejectionCode::Conflict,
            "existing blob content digest mismatch",
        ));
    }
    Ok(())
}

/// Unix component-by-component `openat(O_NOFOLLOW | O_CLOEXEC)` containment walk (P0-09).
#[cfg(unix)]
fn open_contained_regular_file(
    workspace_root: &Path,
    clean_segments: &[String],
) -> CoreResult<fs::File> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::io::{AsRawFd, FromRawFd, OwnedFd};

    let canonical_root = fs::canonicalize(workspace_root).map_err(|e| {
        CoreError::rejected(
            RejectionCode::NotFound,
            format!("cannot canonicalize workspace root: {e}"),
        )
    })?;
    let c_root = CString::new(canonical_root.as_os_str().as_bytes()).map_err(|_| {
        CoreError::rejected(
            RejectionCode::InvalidInput,
            "workspace root contains NUL byte",
        )
    })?;
    let root_fd = unsafe {
        libc::open(
            c_root.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if root_fd < 0 {
        return Err(CoreError::rejected(
            RejectionCode::NotFound,
            format!(
                "failed opening trusted workspace root: {}",
                std::io::Error::last_os_error()
            ),
        ));
    }
    let mut current_dir = unsafe { OwnedFd::from_raw_fd(root_fd) };

    let last_idx = clean_segments.len() - 1;
    for (idx, seg) in clean_segments.iter().enumerate() {
        let c_seg = CString::new(seg.as_bytes()).map_err(|_| {
            CoreError::rejected(
                RejectionCode::InvalidInput,
                "artifact segment contains NUL byte",
            )
        })?;
        let is_last = idx == last_idx;
        // Use `O_NONBLOCK` on the leaf open so a workspace FIFO cannot block a worker thread (P0-09).
        let flags = if is_last {
            libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK
        } else {
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC
        };
        let next_fd = unsafe { libc::openat(current_dir.as_raw_fd(), c_seg.as_ptr(), flags) };
        if next_fd < 0 {
            let err = std::io::Error::last_os_error();
            let raw = err.raw_os_error();
            if raw == Some(libc::ELOOP) || raw == Some(libc::ENOTDIR) {
                return Err(CoreError::rejected(
                    RejectionCode::Forbidden,
                    format!("blocked symlink/non-directory escape at segment `{seg}`"),
                ));
            }
            return Err(CoreError::rejected(
                RejectionCode::NotFound,
                format!("artifact path component `{seg}` could not be opened: {err}"),
            ));
        }
        let owned = unsafe { OwnedFd::from_raw_fd(next_fd) };
        if is_last {
            return Ok(fs::File::from(owned));
        }
        current_dir = owned;
    }

    Err(CoreError::rejected(
        RejectionCode::InvalidInput,
        "artifact relative path must reference a file",
    ))
}

/// Windows handle-verified containment open with trusted root handle, growth-retry
/// `GetFinalPathNameByHandleW`, and explicit DOS/UNC/Volume namespace qualification (P0-09).
#[cfg(windows)]
fn open_contained_regular_file(
    workspace_root: &Path,
    clean_segments: &[String],
) -> CoreResult<fs::File> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
    };

    let canonical_root = fs::canonicalize(workspace_root).map_err(|e| {
        CoreError::rejected(
            RejectionCode::NotFound,
            format!("cannot canonicalize workspace root: {e}"),
        )
    })?;

    // Open a live OS handle to the trusted workspace root directory and qualify its namespace.
    let root_handle = fs::OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(&canonical_root)
        .map_err(|e| {
            CoreError::rejected(
                RejectionCode::NotFound,
                format!("failed opening trusted workspace root handle: {e}"),
            )
        })?;
    let root_meta = root_handle
        .metadata()
        .map_err(|e| CoreError::Storage(format!("failed stating workspace root handle: {e}")))?;
    if !root_meta.is_dir() || is_symlink_or_reparse(&root_meta) {
        return Err(CoreError::rejected(
            RejectionCode::Forbidden,
            "workspace root handle is not a non-reparse directory",
        ));
    }
    let root_final = qualify_windows_final_path(&final_path_for_handle(&root_handle)?)?;

    // Walk segments checking each component for reparse points before opening the leaf.
    let mut current = canonical_root.clone();
    for seg in clean_segments {
        current.push(seg);
        let meta = fs::symlink_metadata(&current).map_err(|e| {
            CoreError::rejected(
                RejectionCode::NotFound,
                format!("artifact path component not found: {e}"),
            )
        })?;
        if is_symlink_or_reparse(&meta) {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                format!("blocked symlink/reparse point escape at `{seg}`"),
            ));
        }
    }

    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(&current)
        .map_err(|e| CoreError::Storage(format!("failed to open contained artifact file: {e}")))?;
    let opened_meta = file
        .metadata()
        .map_err(|e| CoreError::Storage(format!("failed to stat opened artifact handle: {e}")))?;
    if !opened_meta.is_file() || is_symlink_or_reparse(&opened_meta) {
        return Err(CoreError::rejected(
            RejectionCode::Forbidden,
            "opened artifact handle is not a regular non-reparse file",
        ));
    }

    // Verify the OPENED file handle resolves strictly inside the OPENED root handle in the same
    // qualified namespace (closes intermediate parent-directory swap TOCTOU race, P0-09).
    let file_final = qualify_windows_final_path(&final_path_for_handle(&file)?)?;
    if !windows_qualified_contains(&root_final, &file_final) {
        return Err(CoreError::rejected(
            RejectionCode::Forbidden,
            "opened artifact handle escaped workspace root via directory swap",
        ));
    }

    // Keep root_handle alive until after handle containment check completes.
    drop(root_handle);
    Ok(file)
}

#[cfg(windows)]
#[derive(Debug, Clone, PartialEq, Eq)]
enum WindowsQualifiedPath {
    DosDrive {
        drive_upper: u8,
        components: Vec<String>,
    },
    Unc {
        server_lower: String,
        share_lower: String,
        components: Vec<String>,
    },
}

#[cfg(windows)]
fn final_path_for_handle(file: &fs::File) -> CoreResult<PathBuf> {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::HANDLE;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFinalPathNameByHandleW, FILE_NAME_NORMALIZED,
    };

    let handle = file.as_raw_handle() as HANDLE;
    // Bounded growth-retry loop in case a concurrent rename lengthens the path between sizing & read.
    let mut cap: u32 = 260;
    for _ in 0..4 {
        let mut wide = vec![0u16; cap as usize];
        let written = unsafe {
            GetFinalPathNameByHandleW(handle, wide.as_mut_ptr(), cap, FILE_NAME_NORMALIZED)
        };
        if written == 0 {
            return Err(CoreError::Storage(format!(
                "GetFinalPathNameByHandleW failed: {}",
                std::io::Error::last_os_error()
            )));
        }
        if written < cap {
            return Ok(PathBuf::from(OsString::from_wide(
                &wide[..written as usize],
            )));
        }
        cap = written.saturating_add(16);
    }
    Err(CoreError::Storage(
        "GetFinalPathNameByHandleW exceeded bounded growth retries".into(),
    ))
}

#[cfg(windows)]
fn qualify_windows_final_path(path: &Path) -> CoreResult<WindowsQualifiedPath> {
    let raw = path.to_str().ok_or_else(|| {
        CoreError::rejected(
            RejectionCode::Forbidden,
            "Windows final path is not valid UTF-8",
        )
    })?;

    // Explicitly reject raw Volume GUID, NT device, and Win32 device namespaces (P0-09).
    if raw.starts_with(r"\\?\Volume{")
        || raw.starts_with(r"\\.\")
        || raw.starts_with(r"\Device\")
        || raw.starts_with(r"\??\")
    {
        return Err(CoreError::rejected(
            RejectionCode::Forbidden,
            "unsupported Windows volume/device namespace in artifact path",
        ));
    }

    if let Some(rest) = raw
        .strip_prefix(r"\\?\UNC\")
        .or_else(|| raw.strip_prefix(r"\\?\unc\"))
    {
        let mut parts = rest.split('\\').filter(|s| !s.is_empty());
        let server = parts.next().ok_or_else(|| {
            CoreError::rejected(RejectionCode::Forbidden, "malformed UNC final path")
        })?;
        let share = parts.next().ok_or_else(|| {
            CoreError::rejected(RejectionCode::Forbidden, "malformed UNC share path")
        })?;
        // Preserve exact on-disk NTFS casing returned by `FILE_NAME_NORMALIZED` so case-sensitive
        // NTFS directories (`Foo` vs `foo`) are never conflated (P0-09).
        let components = parts.map(ToString::to_string).collect();
        return Ok(WindowsQualifiedPath::Unc {
            server_lower: server.to_lowercase(),
            share_lower: share.to_lowercase(),
            components,
        });
    }

    if let Some(rest) = raw.strip_prefix(r"\\?\") {
        let bytes = rest.as_bytes();
        if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
            let drive_upper = bytes[0].to_ascii_uppercase();
            let tail = &rest[2..];
            let components = tail
                .split('\\')
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .collect();
            return Ok(WindowsQualifiedPath::DosDrive {
                drive_upper,
                components,
            });
        }
    }

    Err(CoreError::rejected(
        RejectionCode::Forbidden,
        "unrecognized Windows path namespace for artifact handle",
    ))
}

#[cfg(windows)]
fn windows_qualified_contains(root: &WindowsQualifiedPath, child: &WindowsQualifiedPath) -> bool {
    match (root, child) {
        (
            WindowsQualifiedPath::DosDrive {
                drive_upper: r_drv,
                components: r_parts,
            },
            WindowsQualifiedPath::DosDrive {
                drive_upper: c_drv,
                components: c_parts,
            },
        ) => r_drv == c_drv && c_parts.len() > r_parts.len() && c_parts.starts_with(r_parts),
        (
            WindowsQualifiedPath::Unc {
                server_lower: r_srv,
                share_lower: r_shr,
                components: r_parts,
            },
            WindowsQualifiedPath::Unc {
                server_lower: c_srv,
                share_lower: c_shr,
                components: c_parts,
            },
        ) => {
            r_srv == c_srv
                && r_shr == c_shr
                && c_parts.len() > r_parts.len()
                && c_parts.starts_with(r_parts)
        }
        _ => false,
    }
}

fn is_symlink_or_reparse(meta: &fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        if (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return true;
        }
    }
    false
}
