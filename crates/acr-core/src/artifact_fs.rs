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

pub fn is_symlink_or_reparse(meta: &fs::Metadata) -> bool {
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

fn is_win_sep(b: u8) -> bool {
    b == b'\\' || b == b'/'
}

fn validate_unc_server_and_share(unc_body: &str, original: &Path) -> CoreResult<()> {
    let mut parts = unc_body.split(['\\', '/']);
    let server = parts.next().unwrap_or("");
    let share = parts.next().unwrap_or("");
    let bad_server = server.is_empty()
        || server == "."
        || server == ".."
        || server == "?"
        || server.contains(':')
        || server.chars().any(char::is_control);
    let bad_share =
        share.is_empty() || share == "." || share == ".." || share.chars().any(char::is_control);
    if bad_server || bad_share {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            format!("invalid or disallowed UNC path `{}`", original.display()),
        ));
    }
    Ok(())
}

/// Normalizes a verbatim Windows path while preserving valid UNC shares (`\\?\UNC\s\sh` -> `\\s\sh`,
/// `\\?\C:\...` -> `C:\...`) and failing closed on ALL device/volume GUID namespaces regardless of
/// slash spelling (`\\?\Volume{...}`, `//?/Volume{...}`, `\\.\...`, `//./...`, `\\?\UNC\.\...`,
/// etc.) so they can NEVER be downgraded into relative or device paths (R5 P1 #2, R7/R8 P2).
pub fn normalize_windows_verbatim_prefix(path: &Path) -> CoreResult<PathBuf> {
    let raw = path.to_string_lossy();
    let bytes = raw.as_bytes();

    // 1. Verbatim prefix: `<sep><sep>?<sep>...` (both `\\?\` and `//?/`, mixed slashes included).
    if bytes.len() >= 4
        && is_win_sep(bytes[0])
        && is_win_sep(bytes[1])
        && bytes[2] == b'?'
        && is_win_sep(bytes[3])
    {
        let rest = &raw[4..];
        let rest_bytes = rest.as_bytes();
        if rest_bytes.len() >= 4
            && rest_bytes[..3].eq_ignore_ascii_case(b"UNC")
            && is_win_sep(rest_bytes[3])
        {
            let unc_body = &rest[4..];
            validate_unc_server_and_share(unc_body, path)?;
            return Ok(PathBuf::from(format!(r"\\{unc_body}")));
        }
        let is_drive_root = rest_bytes.len() >= 2
            && rest_bytes[0].is_ascii_alphabetic()
            && rest_bytes[1] == b':'
            && (rest_bytes.len() == 2 || is_win_sep(rest_bytes[2]));
        if is_drive_root {
            return Ok(PathBuf::from(rest));
        }
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            format!(
                "unsupported Windows verbatim device/volume path `{}`",
                path.display()
            ),
        ));
    }

    // 2. Win32 device namespace: `<sep><sep>.<sep>...` or `<sep><sep>.` (`\\.\`, `//./`, etc.)
    //    or `<sep><sep>?` bare prefix.
    if bytes.len() >= 3
        && is_win_sep(bytes[0])
        && is_win_sep(bytes[1])
        && (bytes[2] == b'.' || bytes[2] == b'?')
        && (bytes.len() == 3 || is_win_sep(bytes[3]))
    {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            format!("unsupported Windows device path `{}`", path.display()),
        ));
    }

    // 3. Standard UNC path (`\\server\share` or `//server/share`): validate server/share.
    if bytes.len() >= 2 && is_win_sep(bytes[0]) && is_win_sep(bytes[1]) {
        validate_unc_server_and_share(&raw[2..], path)?;
    }

    Ok(path.to_path_buf())
}

fn reject_symlink_or_reparse_ancestors_inner(path: &Path, require_exists: bool) -> CoreResult<()> {
    let normalized = normalize_windows_verbatim_prefix(path)?;
    let mut cur = PathBuf::new();
    let mut checked_any = false;
    for comp in normalized.components() {
        cur.push(comp.as_os_str());
        if matches!(
            comp,
            Component::Prefix(_) | Component::RootDir | Component::CurDir
        ) {
            continue;
        }
        checked_any = true;
        match fs::symlink_metadata(&cur) {
            Ok(meta) => {
                if is_symlink_or_reparse(&meta) {
                    return Err(CoreError::rejected(
                        RejectionCode::InvalidInput,
                        format!(
                            "blocked symlink/reparse point component at `{}`",
                            cur.display()
                        ),
                    ));
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                if require_exists {
                    return Err(CoreError::NotFound(format!(
                        "path component `{}`",
                        cur.display()
                    )));
                }
                break;
            }
            Err(err) => {
                return Err(CoreError::Storage(format!(
                    "failed inspecting path component `{}`: {err}",
                    cur.display()
                )));
            }
        }
    }
    // R8 P2: Root-only paths (e.g. `Z:\` or `\\server\share`) have no `Normal` components,
    // so verify root metadata explicitly when `require_exists` is set!
    if require_exists && !checked_any {
        match fs::symlink_metadata(&normalized) {
            Ok(meta) => {
                if is_symlink_or_reparse(&meta) {
                    return Err(CoreError::rejected(
                        RejectionCode::InvalidInput,
                        format!(
                            "blocked symlink/reparse point root at `{}`",
                            normalized.display()
                        ),
                    ));
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                return Err(CoreError::NotFound(format!(
                    "path root `{}`",
                    normalized.display()
                )));
            }
            Err(err) => {
                return Err(CoreError::Storage(format!(
                    "failed inspecting path root `{}`: {err}",
                    normalized.display()
                )));
            }
        }
    }
    Ok(())
}

/// Walks every existing prefix component of `path` (for paths that may not exist yet, e.g.
/// directories about to be created) and rejects any symlink or Windows reparse point (#3, #16, R5).
pub fn reject_symlink_or_reparse_ancestors(path: &Path) -> CoreResult<()> {
    reject_symlink_or_reparse_ancestors_inner(path, false)
}

/// Walks every prefix component of an existing `path` and fails closed on BOTH symlink/reparse
/// points AND missing (`NotFound`) components (R7 P2).
pub fn reject_symlink_or_reparse_ancestors_existing(path: &Path) -> CoreResult<()> {
    reject_symlink_or_reparse_ancestors_inner(path, true)
}

/// Opens `path` without following symlinks/reparse points (using handle-relative `openat` +
/// `O_NOFOLLOW | O_NONBLOCK` on Unix so FIFOs never block and parents cannot be swapped mid-walk),
/// confirms the opened handle is a regular non-reparse file, and reads at most `max_bytes` from
/// that exact handle (`Read::take`, #16, R3 P1 #3).
pub fn read_no_follow_bounded(path: &Path, max_bytes: usize) -> CoreResult<Vec<u8>> {
    use std::io::Read;

    let file = open_file_no_follow_walk(path)?;
    let meta = file.metadata().map_err(|err| {
        CoreError::Storage(format!(
            "failed inspecting opened file `{}`: {err}",
            path.display()
        ))
    })?;
    if !meta.is_file() || is_symlink_or_reparse(&meta) {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            format!("`{}` is not a regular non-reparse file", path.display()),
        ));
    }
    let limit = u64::try_from(max_bytes).unwrap_or(u64::MAX);
    let mut buf = Vec::new();
    file.take(limit.saturating_add(1))
        .read_to_end(&mut buf)
        .map_err(|err| CoreError::Storage(format!("failed reading `{}`: {err}", path.display())))?;
    if buf.len() > max_bytes {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            format!(
                "`{}` exceeds maximum allowed size of {max_bytes} bytes",
                path.display()
            ),
        ));
    }
    Ok(buf)
}

#[cfg(unix)]
fn open_file_no_follow_walk(path: &Path) -> CoreResult<fs::File> {
    use std::ffi::CString;
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::os::unix::ffi::OsStrExt;

    let mut segments: Vec<CString> = Vec::new();
    let mut is_abs = false;
    for comp in path.components() {
        match comp {
            Component::RootDir => is_abs = true,
            Component::CurDir => {}
            Component::ParentDir => {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    format!(
                        "parent traversal `..` disallowed in no-follow read `{}`",
                        path.display()
                    ),
                ));
            }
            Component::Normal(seg) => {
                let c = CString::new(seg.as_bytes()).map_err(|_| {
                    CoreError::rejected(
                        RejectionCode::InvalidInput,
                        "path component contains NUL byte",
                    )
                })?;
                segments.push(c);
            }
            Component::Prefix(_) => {}
        }
    }
    if segments.is_empty() {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            format!("path `{}` must name a file", path.display()),
        ));
    }

    let root_c = CString::new(if is_abs { "/" } else { "." })
        .map_err(|e| CoreError::Storage(e.to_string()))?;
    let root_fd = unsafe {
        libc::open(
            root_c.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC,
        )
    };
    if root_fd < 0 {
        let err = std::io::Error::last_os_error();
        return Err(CoreError::Storage(format!(
            "failed opening base directory for `{}`: {err}",
            path.display()
        )));
    }
    let mut current_dir = unsafe { OwnedFd::from_raw_fd(root_fd) };
    let last_idx = segments.len() - 1;
    for (idx, c_seg) in segments.iter().enumerate() {
        let is_last = idx == last_idx;
        let flags = if is_last {
            libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK
        } else {
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC
        };
        let next_fd = unsafe { libc::openat(current_dir.as_raw_fd(), c_seg.as_ptr(), flags) };
        if next_fd < 0 {
            let err = std::io::Error::last_os_error();
            let raw = err.raw_os_error();
            if err.kind() == std::io::ErrorKind::NotFound {
                return Err(CoreError::NotFound(format!("file `{}`", path.display())));
            }
            if raw == Some(libc::ELOOP) || raw == Some(libc::ENOTDIR) {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    format!(
                        "blocked symlink/non-directory component in `{}`",
                        path.display()
                    ),
                ));
            }
            return Err(CoreError::Storage(format!(
                "failed opening `{}` without following links: {err}",
                path.display()
            )));
        }
        let owned = unsafe { OwnedFd::from_raw_fd(next_fd) };
        if is_last {
            return Ok(fs::File::from(owned));
        }
        current_dir = owned;
    }
    Err(CoreError::rejected(
        RejectionCode::InvalidInput,
        format!("path `{}` must name a file", path.display()),
    ))
}

#[cfg(windows)]
fn open_file_no_follow_walk(path: &Path) -> CoreResult<fs::File> {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
    };

    #[repr(C)]
    struct UnicodeString {
        length: u16,
        maximum_length: u16,
        buffer: *mut u16,
    }
    #[repr(C)]
    struct ObjectAttributes {
        length: u32,
        root_directory: *mut c_void,
        object_name: *mut UnicodeString,
        attributes: u32,
        security_descriptor: *mut c_void,
        security_quality_of_service: *mut c_void,
    }
    #[repr(C)]
    struct IoStatusBlock {
        status_or_pointer: usize,
        information: usize,
    }
    #[link(name = "ntdll")]
    extern "system" {
        fn NtCreateFile(
            file_handle: *mut *mut c_void,
            desired_access: u32,
            object_attributes: *mut ObjectAttributes,
            io_status_block: *mut IoStatusBlock,
            allocation_size: *const i64,
            file_attributes: u32,
            share_access: u32,
            create_disposition: u32,
            create_options: u32,
            ea_buffer: *mut c_void,
            ea_length: u32,
        ) -> i32;
    }

    const OBJ_CASE_INSENSITIVE: u32 = 0x0000_0040;
    const FILE_OPEN: u32 = 1;
    const FILE_READ_DATA_AND_ATTRS: u32 = 0x0010_0081; // FILE_READ_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE
    const FILE_SHARE_ALL: u32 = 0x0000_0007; // READ | WRITE | DELETE
    const FILE_DIRECTORY_FILE: u32 = 0x0000_0001;
    const FILE_SYNCHRONOUS_IO_NONALERT: u32 = 0x0000_0020;
    const FILE_NON_DIRECTORY_FILE: u32 = 0x0000_0040;
    const FILE_OPEN_REPARSE_POINT_NT: u32 = 0x0020_0000;
    const STATUS_OBJECT_NAME_NOT_FOUND: i32 = -1073741772; // 0xC0000034
    const STATUS_OBJECT_PATH_NOT_FOUND: i32 = -1073741766; // 0xC000003A
    const STATUS_FILE_IS_A_DIRECTORY: i32 = -1073741638; // 0xC00000BA
    const STATUS_NOT_A_DIRECTORY: i32 = -1073741565; // 0xC0000103

    // Reject unsupported Windows device/volume GUID namespaces consistently before walking (R7 P2).
    let _ = normalize_windows_verbatim_prefix(path)?;

    // Walk component-by-component relative to each verified parent handle via `NtCreateFile` +
    // `FILE_OPEN_REPARSE_POINT` (R5 P1 #2): zero preflight-to-open race, preserves verbatim/UNC!
    let mut root_path = PathBuf::new();
    let mut segments: Vec<std::ffi::OsString> = Vec::new();
    for comp in path.components() {
        match comp {
            Component::Prefix(p) => root_path.push(p.as_os_str()),
            Component::RootDir => root_path.push(comp.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    format!(
                        "parent traversal `..` disallowed in no-follow read `{}`",
                        path.display()
                    ),
                ));
            }
            Component::Normal(seg) => segments.push(seg.to_os_string()),
        }
    }
    if segments.is_empty() {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            format!("path `{}` must name a file", path.display()),
        ));
    }
    if root_path.as_os_str().is_empty() {
        root_path.push(".");
    }

    let mut current_dir = fs::OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(&root_path)
        .map_err(|err| {
            if err.kind() == std::io::ErrorKind::NotFound {
                CoreError::NotFound(format!("root `{}`", root_path.display()))
            } else {
                CoreError::Storage(format!(
                    "failed opening base directory `{}` for no-follow walk: {err}",
                    root_path.display()
                ))
            }
        })?;
    let root_meta = current_dir.metadata().map_err(|err| {
        CoreError::Storage(format!(
            "failed stating base directory `{}`: {err}",
            root_path.display()
        ))
    })?;
    if !root_meta.is_dir() || is_symlink_or_reparse(&root_meta) {
        return Err(CoreError::rejected(
            RejectionCode::Forbidden,
            format!(
                "base directory `{}` is not a non-reparse directory",
                root_path.display()
            ),
        ));
    }

    let last_idx = segments.len() - 1;
    for (idx, seg) in segments.iter().enumerate() {
        let is_last = idx == last_idx;
        let mut utf16: Vec<u16> = seg.encode_wide().collect();
        let byte_len = u16::try_from(utf16.len().saturating_mul(2)).map_err(|_| {
            CoreError::rejected(
                RejectionCode::InvalidInput,
                "path component exceeds NT UNICODE_STRING length",
            )
        })?;
        let mut uni = UnicodeString {
            length: byte_len,
            maximum_length: byte_len,
            buffer: utf16.as_mut_ptr(),
        };
        let mut obj_attr = ObjectAttributes {
            length: std::mem::size_of::<ObjectAttributes>() as u32,
            root_directory: current_dir.as_raw_handle() as *mut c_void,
            object_name: &mut uni,
            attributes: OBJ_CASE_INSENSITIVE,
            security_descriptor: std::ptr::null_mut(),
            security_quality_of_service: std::ptr::null_mut(),
        };
        let mut iosb = IoStatusBlock {
            status_or_pointer: 0,
            information: 0,
        };
        let mut raw_handle: *mut c_void = std::ptr::null_mut();
        let create_options = if is_last {
            FILE_NON_DIRECTORY_FILE | FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT_NT
        } else {
            FILE_DIRECTORY_FILE | FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT_NT
        };
        let status = unsafe {
            NtCreateFile(
                &mut raw_handle,
                FILE_READ_DATA_AND_ATTRS,
                &mut obj_attr,
                &mut iosb,
                std::ptr::null(),
                0,
                FILE_SHARE_ALL,
                FILE_OPEN,
                create_options,
                std::ptr::null_mut(),
                0,
            )
        };
        if status < 0 || raw_handle.is_null() {
            if status == STATUS_OBJECT_NAME_NOT_FOUND || status == STATUS_OBJECT_PATH_NOT_FOUND {
                return Err(CoreError::NotFound(format!("file `{}`", path.display())));
            }
            if status == STATUS_FILE_IS_A_DIRECTORY || status == STATUS_NOT_A_DIRECTORY {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    format!(
                        "path component `{}` in `{}` has invalid file/directory type",
                        seg.to_string_lossy(),
                        path.display()
                    ),
                ));
            }
            return Err(CoreError::Storage(format!(
                "NtCreateFile failed at `{}` in `{}` (NTSTATUS=0x{:08x})",
                seg.to_string_lossy(),
                path.display(),
                status as u32
            )));
        }
        let owned = unsafe { OwnedHandle::from_raw_handle(raw_handle as _) };
        let opened = fs::File::from(owned);
        let meta = opened.metadata().map_err(|err| {
            CoreError::Storage(format!(
                "failed inspecting handle for `{}`: {err}",
                seg.to_string_lossy()
            ))
        })?;
        if is_symlink_or_reparse(&meta) {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                format!(
                    "blocked symlink/reparse point component `{}` in `{}`",
                    seg.to_string_lossy(),
                    path.display()
                ),
            ));
        }
        if is_last {
            if !meta.is_file() {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    format!("`{}` is not a regular file", path.display()),
                ));
            }
            return Ok(opened);
        }
        if !meta.is_dir() {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                format!(
                    "ancestor component `{}` in `{}` is not a directory",
                    seg.to_string_lossy(),
                    path.display()
                ),
            ));
        }
        current_dir = opened;
    }

    Err(CoreError::rejected(
        RejectionCode::InvalidInput,
        format!("path `{}` must name a file", path.display()),
    ))
}
