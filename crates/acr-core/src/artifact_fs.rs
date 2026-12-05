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

#[cfg(unix)]
fn open_dir_no_follow_walk(
    dir: &Path,
    _share_delete: bool,
) -> CoreResult<std::os::unix::io::OwnedFd> {
    use std::ffi::CString;
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::os::unix::ffi::OsStrExt;

    let mut segments: Vec<CString> = Vec::new();
    let mut is_abs = false;
    for comp in dir.components() {
        match comp {
            Component::RootDir => is_abs = true,
            Component::CurDir => {}
            Component::ParentDir => {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    format!(
                        "parent traversal `..` disallowed in no-follow directory walk `{}`",
                        dir.display()
                    ),
                ));
            }
            Component::Normal(seg) => {
                let c = CString::new(seg.as_bytes()).map_err(|_| {
                    CoreError::rejected(
                        RejectionCode::InvalidInput,
                        "directory path component contains NUL byte",
                    )
                })?;
                segments.push(c);
            }
            Component::Prefix(_) => {}
        }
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
        return Err(CoreError::rejected(
            RejectionCode::NotFound,
            format!(
                "failed opening base directory for `{}`: {err}",
                dir.display()
            ),
        ));
    }
    let mut current_dir = unsafe { OwnedFd::from_raw_fd(root_fd) };
    for c_seg in &segments {
        let next_fd = unsafe {
            libc::openat(
                current_dir.as_raw_fd(),
                c_seg.as_ptr(),
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            )
        };
        if next_fd < 0 {
            let err = std::io::Error::last_os_error();
            let raw = err.raw_os_error();
            if err.kind() == std::io::ErrorKind::NotFound {
                return Err(CoreError::rejected(
                    RejectionCode::NotFound,
                    format!("directory `{}` not found", dir.display()),
                ));
            }
            if raw == Some(libc::ELOOP) || raw == Some(libc::ENOTDIR) {
                return Err(CoreError::rejected(
                    RejectionCode::Forbidden,
                    format!(
                        "blocked symlink/non-directory component in `{}`",
                        dir.display()
                    ),
                ));
            }
            return Err(CoreError::Storage(format!(
                "failed opening directory `{}` without following links: {err}",
                dir.display()
            )));
        }
        current_dir = unsafe { OwnedFd::from_raw_fd(next_fd) };
    }
    Ok(current_dir)
}

#[cfg(windows)]
fn open_dir_no_follow_walk(dir: &Path, share_delete: bool) -> CoreResult<fs::File> {
    walk_windows_directories(dir, share_delete, false).map(|(parent, _)| parent)
}

#[cfg(windows)]
fn walk_windows_directories(
    dir: &Path,
    share_delete: bool,
    pin_ancestors: bool,
) -> CoreResult<(fs::File, Vec<fs::File>)> {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_DELETE,
        FILE_SHARE_READ, FILE_SHARE_WRITE,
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
    const FILE_DIR_READ_TRAVERSE: u32 = 0x0010_00A1; // FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE
    const FILE_SHARE_RW: u32 = 0x0000_0003; // READ | WRITE
    const FILE_SHARE_ALL: u32 = 0x0000_0007; // READ | WRITE | DELETE
    const FILE_DIRECTORY_FILE: u32 = 0x0000_0001;
    const FILE_SYNCHRONOUS_IO_NONALERT: u32 = 0x0000_0020;
    const FILE_OPEN_REPARSE_POINT_NT: u32 = 0x0020_0000;
    const STATUS_OBJECT_NAME_NOT_FOUND: i32 = -1_073_741_772;
    const STATUS_OBJECT_PATH_NOT_FOUND: i32 = -1_073_741_766;
    const STATUS_NOT_A_DIRECTORY: i32 = -1_073_741_565;

    let _ = normalize_windows_verbatim_prefix(dir)?;

    let mut root_path = PathBuf::new();
    let mut segments: Vec<std::ffi::OsString> = Vec::new();
    for comp in dir.components() {
        match comp {
            Component::Prefix(p) => root_path.push(p.as_os_str()),
            Component::RootDir => root_path.push(comp.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    format!(
                        "parent traversal `..` disallowed in no-follow directory walk `{}`",
                        dir.display()
                    ),
                ));
            }
            Component::Normal(seg) => segments.push(seg.to_os_string()),
        }
    }
    if root_path.as_os_str().is_empty() {
        root_path.push(".");
    }

    let root_share = if pin_ancestors || (segments.is_empty() && !share_delete) {
        FILE_SHARE_READ | FILE_SHARE_WRITE
    } else {
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE
    };
    let mut current_dir = fs::OpenOptions::new()
        .read(true)
        .share_mode(root_share)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(&root_path)
        .map_err(|err| {
            if err.kind() == std::io::ErrorKind::NotFound {
                CoreError::rejected(
                    RejectionCode::NotFound,
                    format!("directory `{}` not found", dir.display()),
                )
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
                "base directory `{}` is not a regular non-reparse directory",
                root_path.display()
            ),
        ));
    }

    let mut ancestors = Vec::new();
    let last_idx = segments.len().saturating_sub(1);
    for (idx, seg) in segments.iter().enumerate() {
        let is_last = idx == last_idx;
        let mut utf16: Vec<u16> = seg.encode_wide().collect();
        let byte_len = u16::try_from(utf16.len().saturating_mul(2)).map_err(|_| {
            CoreError::rejected(
                RejectionCode::InvalidInput,
                "directory component exceeds NT UNICODE_STRING length",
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
        let share_access = if pin_ancestors || (is_last && !share_delete) {
            FILE_SHARE_RW
        } else {
            FILE_SHARE_ALL
        };
        let status = unsafe {
            NtCreateFile(
                &mut raw_handle,
                FILE_DIR_READ_TRAVERSE,
                &mut obj_attr,
                &mut iosb,
                std::ptr::null(),
                0,
                share_access,
                FILE_OPEN,
                FILE_DIRECTORY_FILE | FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT_NT,
                std::ptr::null_mut(),
                0,
            )
        };
        if status < 0 || raw_handle.is_null() {
            if status == STATUS_OBJECT_NAME_NOT_FOUND || status == STATUS_OBJECT_PATH_NOT_FOUND {
                return Err(CoreError::rejected(
                    RejectionCode::NotFound,
                    format!("directory `{}` not found", dir.display()),
                ));
            }
            if status == STATUS_NOT_A_DIRECTORY {
                return Err(CoreError::rejected(
                    RejectionCode::Forbidden,
                    format!(
                        "component `{}` in `{}` is not a directory",
                        seg.to_string_lossy(),
                        dir.display()
                    ),
                ));
            }
            return Err(CoreError::Storage(format!(
                "NtCreateFile failed opening directory component `{}` in `{}` (NTSTATUS=0x{:08x})",
                seg.to_string_lossy(),
                dir.display(),
                status as u32
            )));
        }
        let owned = unsafe { OwnedHandle::from_raw_handle(raw_handle as _) };
        let opened = fs::File::from(owned);
        let meta = opened.metadata().map_err(|err| {
            CoreError::Storage(format!(
                "failed inspecting directory handle `{}`: {err}",
                seg.to_string_lossy()
            ))
        })?;
        if !meta.is_dir() || is_symlink_or_reparse(&meta) {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                format!(
                    "blocked symlink/reparse or non-directory component `{}` in `{}`",
                    seg.to_string_lossy(),
                    dir.display()
                ),
            ));
        }
        let previous = std::mem::replace(&mut current_dir, opened);
        if pin_ancestors {
            ancestors.push(previous);
        }
    }

    Ok((current_dir, ancestors))
}

/// Pinned root directory handle validating every relative pack/asset open strictly relative
/// to the kernel object opened at mount time (zero per-request root re-canonicalization or
/// intermediate pathname TOCTOU on both Windows and Unix).
pub struct PinnedContainmentRoot {
    #[cfg(windows)]
    root_handle: fs::File,
    #[cfg(unix)]
    root_fd: std::os::unix::io::OwnedFd,
}

impl PinnedContainmentRoot {
    /// Opens and pins a validated regular non-symlink/non-reparse root directory once at mount time,
    /// walking all ancestor components without following symlinks or reparse points.
    pub fn open(root_dir: &Path) -> CoreResult<Self> {
        #[cfg(windows)]
        {
            let root_handle = open_dir_no_follow_walk(root_dir, true)?;
            Ok(Self { root_handle })
        }

        #[cfg(unix)]
        {
            let root_fd = open_dir_no_follow_walk(root_dir, true)?;
            Ok(Self { root_fd })
        }
    }

    /// Returns the identity of this pinned directory without reopening its pathname.
    pub fn identity(&self) -> CoreResult<FileIdentity> {
        #[cfg(windows)]
        let identity = file_identity_from_handle(&self.root_handle);
        #[cfg(unix)]
        let identity = {
            use std::os::fd::AsRawFd;
            file_identity_from_fd(self.root_fd.as_raw_fd())
        };
        identity.map_err(|error| CoreError::Storage(error.to_string()))
    }

    /// Returns the identity of a regular file opened below this pinned directory.
    pub fn contained_file_identity(&self, segments: &[String]) -> CoreResult<FileIdentity> {
        let (file, _) = self.open_contained_regular_file(segments)?;
        #[cfg(windows)]
        let identity = file_identity_from_handle(&file);
        #[cfg(unix)]
        let identity = {
            use std::os::fd::AsRawFd;
            file_identity_from_fd(file.as_raw_fd())
        };
        identity.map_err(|error| CoreError::Storage(error.to_string()))
    }

    /// Opens a direct child directory strictly relative to this pinned handle without following
    /// symlinks or reparse points, returning a new pinned root handle for that child.
    pub fn open_child_dir(&self, child_name: &str) -> CoreResult<Self> {
        let single = [child_name.to_owned()];
        validate_clean_relative_segments(&single)?;

        #[cfg(windows)]
        {
            use std::ffi::c_void;
            use std::os::windows::ffi::OsStrExt;
            use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};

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
            const FILE_OPEN: u32 = 0x0000_0001;
            const FILE_DIRECTORY_FILE: u32 = 0x0000_0001;
            const FILE_SYNCHRONOUS_IO_NONALERT: u32 = 0x0000_0020;
            const FILE_OPEN_REPARSE_POINT_NT: u32 = 0x0020_0000;
            const FILE_DIR_READ_TRAVERSE: u32 = 0x0010_00A1;
            const FILE_SHARE_ALL: u32 = 0x0000_0007;
            const STATUS_OBJECT_NAME_NOT_FOUND: i32 = -1_073_741_772;
            const STATUS_OBJECT_PATH_NOT_FOUND: i32 = -1_073_741_766;

            let mut utf16: Vec<u16> = std::ffi::OsStr::new(child_name).encode_wide().collect();
            let byte_len = u16::try_from(utf16.len().saturating_mul(2)).map_err(|_| {
                CoreError::rejected(
                    RejectionCode::InvalidInput,
                    "child name exceeds NT UNICODE_STRING length",
                )
            })?;
            let mut uni = UnicodeString {
                length: byte_len,
                maximum_length: byte_len,
                buffer: utf16.as_mut_ptr(),
            };
            let mut obj_attr = ObjectAttributes {
                length: std::mem::size_of::<ObjectAttributes>() as u32,
                root_directory: self.root_handle.as_raw_handle() as *mut c_void,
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
            let status = unsafe {
                NtCreateFile(
                    &mut raw_handle,
                    FILE_DIR_READ_TRAVERSE,
                    &mut obj_attr,
                    &mut iosb,
                    std::ptr::null(),
                    0,
                    FILE_SHARE_ALL,
                    FILE_OPEN,
                    FILE_DIRECTORY_FILE | FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT_NT,
                    std::ptr::null_mut(),
                    0,
                )
            };
            if status < 0 || raw_handle.is_null() {
                let code = if status == STATUS_OBJECT_NAME_NOT_FOUND
                    || status == STATUS_OBJECT_PATH_NOT_FOUND
                {
                    RejectionCode::NotFound
                } else {
                    RejectionCode::Forbidden
                };
                return Err(CoreError::rejected(
                    code,
                    format!("child pack directory `{child_name}` rejected"),
                ));
            }
            let owned = unsafe { OwnedHandle::from_raw_handle(raw_handle as _) };
            let opened = fs::File::from(owned);
            let meta = opened.metadata().map_err(|e| {
                CoreError::Storage(format!("failed stating child pack dir `{child_name}`: {e}"))
            })?;
            if !meta.is_dir() || is_symlink_or_reparse(&meta) {
                return Err(CoreError::rejected(
                    RejectionCode::Forbidden,
                    format!("child pack directory `{child_name}` is a symlink/reparse point"),
                ));
            }
            Ok(Self {
                root_handle: opened,
            })
        }

        #[cfg(unix)]
        {
            use std::ffi::CString;
            use std::os::unix::io::{AsRawFd, FromRawFd, OwnedFd};

            let c_seg = CString::new(child_name.as_bytes()).map_err(|_| {
                CoreError::rejected(RejectionCode::InvalidInput, "child name contains NUL byte")
            })?;
            let next_fd = unsafe {
                libc::openat(
                    self.root_fd.as_raw_fd(),
                    c_seg.as_ptr(),
                    libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                )
            };
            if next_fd < 0 {
                let err = std::io::Error::last_os_error();
                let code = if err.kind() == std::io::ErrorKind::NotFound {
                    RejectionCode::NotFound
                } else {
                    RejectionCode::Forbidden
                };
                return Err(CoreError::rejected(
                    code,
                    format!("child pack directory `{child_name}` rejected: {err}"),
                ));
            }
            Ok(Self {
                root_fd: unsafe { OwnedFd::from_raw_fd(next_fd) },
            })
        }
    }

    /// Returns `Ok(true)` if ANY direct child entry named `child_name` exists inside this pinned
    /// directory (including symlinks/junctions/files), `Ok(false)` only when absent, failing closed
    /// on unexpected OS errors.
    pub fn has_any_child_entry(&self, child_name: &str) -> CoreResult<bool> {
        let single = [child_name.to_owned()];
        validate_clean_relative_segments(&single)?;

        #[cfg(windows)]
        {
            use std::ffi::c_void;
            use std::os::windows::ffi::OsStrExt;
            use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};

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
            const FILE_OPEN: u32 = 0x0000_0001;
            const FILE_SYNCHRONOUS_IO_NONALERT: u32 = 0x0000_0020;
            const FILE_OPEN_REPARSE_POINT_NT: u32 = 0x0020_0000;
            const FILE_READ_ATTRS_SYNC: u32 = 0x0010_0080;
            const FILE_SHARE_ALL: u32 = 0x0000_0007;
            const STATUS_OBJECT_NAME_NOT_FOUND: i32 = -1_073_741_772;
            const STATUS_OBJECT_PATH_NOT_FOUND: i32 = -1_073_741_766;

            let mut utf16: Vec<u16> = std::ffi::OsStr::new(child_name).encode_wide().collect();
            let byte_len = u16::try_from(utf16.len().saturating_mul(2)).map_err(|_| {
                CoreError::rejected(
                    RejectionCode::InvalidInput,
                    "child name exceeds NT UNICODE_STRING length",
                )
            })?;
            let mut uni = UnicodeString {
                length: byte_len,
                maximum_length: byte_len,
                buffer: utf16.as_mut_ptr(),
            };
            let mut obj_attr = ObjectAttributes {
                length: std::mem::size_of::<ObjectAttributes>() as u32,
                root_directory: self.root_handle.as_raw_handle() as *mut c_void,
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
            let status = unsafe {
                NtCreateFile(
                    &mut raw_handle,
                    FILE_READ_ATTRS_SYNC,
                    &mut obj_attr,
                    &mut iosb,
                    std::ptr::null(),
                    0,
                    FILE_SHARE_ALL,
                    FILE_OPEN,
                    FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT_NT,
                    std::ptr::null_mut(),
                    0,
                )
            };
            if status >= 0 && !raw_handle.is_null() {
                let _owned = unsafe { OwnedHandle::from_raw_handle(raw_handle as _) };
                return Ok(true);
            }
            if status == STATUS_OBJECT_NAME_NOT_FOUND || status == STATUS_OBJECT_PATH_NOT_FOUND {
                return Ok(false);
            }
            Err(CoreError::Storage(format!(
                "failed probing child `{child_name}` (NTSTATUS=0x{:08x})",
                status as u32
            )))
        }

        #[cfg(unix)]
        {
            use std::ffi::CString;
            use std::os::unix::io::AsRawFd;

            let c_seg = CString::new(child_name.as_bytes()).map_err(|_| {
                CoreError::rejected(RejectionCode::InvalidInput, "child name contains NUL byte")
            })?;
            let mut st: libc::stat = unsafe { std::mem::zeroed() };
            let rc = unsafe {
                libc::fstatat(
                    self.root_fd.as_raw_fd(),
                    c_seg.as_ptr(),
                    &mut st,
                    libc::AT_SYMLINK_NOFOLLOW,
                )
            };
            if rc == 0 {
                return Ok(true);
            }
            let err = std::io::Error::last_os_error();
            if err.kind() == std::io::ErrorKind::NotFound {
                return Ok(false);
            }
            Err(CoreError::Storage(format!(
                "failed probing child `{child_name}`: {err}"
            )))
        }
    }

    /// Returns `true` iff a direct regular non-symlink file `child_name` can be opened strictly
    /// relative to this pinned root handle.
    pub fn has_regular_file(&self, child_name: &str) -> bool {
        self.open_contained_regular_file(&[child_name.to_owned()])
            .is_ok()
    }

    /// Scans direct child entries strictly through this pinned directory handle (never re-opening
    /// by pathname) and returns `Ok(true)` if ANY entry (directory, file, symlink, or junction)
    /// has a name whose ASCII-lowercased form starts with `prefix_ascii_lower`.
    pub fn has_any_child_with_prefix(&self, prefix_ascii_lower: &str) -> CoreResult<bool> {
        self.visit_children(|name| {
            name.get(..prefix_ascii_lower.len())
                .is_some_and(|start| start.eq_ignore_ascii_case(prefix_ascii_lower.as_bytes()))
        })
    }

    /// Lists a bounded number of direct children without reopening the directory by path.
    pub fn child_names_bounded(&self, max_entries: usize) -> CoreResult<Vec<String>> {
        let mut names = Vec::new();
        let mut invalid_filename = false;
        let exceeded = self.visit_children(|name| {
            let Ok(name) = std::str::from_utf8(name) else {
                invalid_filename = true;
                return true;
            };
            if names.len() >= max_entries {
                return true;
            }
            names.push(name.to_owned());
            false
        })?;
        if exceeded {
            return Err(CoreError::rejected(
                if invalid_filename {
                    RejectionCode::InvalidInput
                } else {
                    RejectionCode::ReviewLimitExceeded
                },
                "workspace directory exceeds the review limit or contains an invalid filename",
            ));
        }
        names.sort_unstable();
        Ok(names)
    }

    fn visit_children(&self, mut visit: impl FnMut(&[u8]) -> bool) -> CoreResult<bool> {
        #[cfg(windows)]
        {
            use std::ffi::c_void;
            use std::os::windows::io::AsRawHandle;

            #[repr(C)]
            struct IoStatusBlock {
                status_or_pointer: usize,
                information: usize,
            }
            #[repr(C)]
            struct FileNamesInfoHeader {
                next_entry_offset: u32,
                file_index: u32,
                file_name_length: u32,
                first_wchar: u16,
            }
            #[link(name = "ntdll")]
            extern "system" {
                fn NtQueryDirectoryFile(
                    file_handle: *mut c_void,
                    event: *mut c_void,
                    apc_routine: *mut c_void,
                    apc_context: *mut c_void,
                    io_status_block: *mut IoStatusBlock,
                    file_information: *mut c_void,
                    length: u32,
                    file_information_class: u32,
                    return_single_entry: u8,
                    file_name: *mut c_void,
                    restart_scan: u8,
                ) -> i32;
            }

            const FILE_NAMES_INFORMATION: u32 = 12;
            const STATUS_NO_MORE_FILES: i32 = -2_147_483_642; // 0x80000006
            const STATUS_NO_SUCH_FILE: i32 = -1_073_741_809; // 0xC000000F

            let name_offset = std::mem::offset_of!(FileNamesInfoHeader, first_wchar);
            let mut aligned_buf = vec![0usize; 2048];
            let buf_bytes = aligned_buf.len() * std::mem::size_of::<usize>();
            let mut restart = 1u8;
            loop {
                let mut iosb = IoStatusBlock {
                    status_or_pointer: 0,
                    information: 0,
                };
                let status = unsafe {
                    NtQueryDirectoryFile(
                        self.root_handle.as_raw_handle() as *mut c_void,
                        std::ptr::null_mut(),
                        std::ptr::null_mut(),
                        std::ptr::null_mut(),
                        &mut iosb,
                        aligned_buf.as_mut_ptr().cast::<c_void>(),
                        buf_bytes as u32,
                        FILE_NAMES_INFORMATION,
                        0,
                        std::ptr::null_mut(),
                        restart,
                    )
                };
                restart = 0;
                if status == STATUS_NO_MORE_FILES || status == STATUS_NO_SUCH_FILE {
                    return Ok(false);
                }
                if status < 0 {
                    return Err(CoreError::Storage(format!(
                        "NtQueryDirectoryFile failed scanning pinned root (NTSTATUS=0x{:08x})",
                        status as u32
                    )));
                }
                let bytes_read = iosb.information.min(buf_bytes);
                if bytes_read < name_offset {
                    return Ok(false);
                }
                let base_ptr = aligned_buf.as_ptr().cast::<u8>();
                let mut offset = 0usize;
                while offset + name_offset <= bytes_read {
                    let hdr = unsafe { &*(base_ptr.add(offset).cast::<FileNamesInfoHeader>()) };
                    let name_len = hdr.file_name_length as usize;
                    if offset + name_offset + name_len <= bytes_read && name_len % 2 == 0 {
                        let wchar_count = name_len / 2;
                        let mut wide = Vec::with_capacity(wchar_count);
                        let name_ptr = unsafe { base_ptr.add(offset + name_offset) };
                        for i in 0..wchar_count {
                            let lo = unsafe { *name_ptr.add(i * 2) };
                            let hi = unsafe { *name_ptr.add(i * 2 + 1) };
                            wide.push(u16::from_le_bytes([lo, hi]));
                        }
                        let entry_name = String::from_utf16_lossy(&wide);
                        if entry_name != "." && entry_name != ".." && visit(entry_name.as_bytes()) {
                            return Ok(true);
                        }
                    }
                    if hdr.next_entry_offset == 0 {
                        break;
                    }
                    offset = offset.saturating_add(hdr.next_entry_offset as usize);
                }
            }
        }

        #[cfg(unix)]
        {
            use std::ffi::CStr;
            use std::os::unix::io::AsRawFd;

            let dup_fd = unsafe {
                libc::openat(
                    self.root_fd.as_raw_fd(),
                    c".".as_ptr(),
                    libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC | libc::O_NOFOLLOW,
                )
            };
            if dup_fd < 0 {
                return Err(CoreError::Storage(format!(
                    "openat failed scanning pinned root: {}",
                    std::io::Error::last_os_error()
                )));
            }
            let dir_ptr = unsafe { libc::fdopendir(dup_fd) };
            if dir_ptr.is_null() {
                let err = std::io::Error::last_os_error();
                unsafe {
                    libc::close(dup_fd);
                }
                return Err(CoreError::Storage(format!(
                    "fdopendir failed scanning pinned root: {err}"
                )));
            }
            let mut found = false;
            let mut read_err: Option<std::io::Error> = None;
            loop {
                // Clear errno immediately before each `readdir` call so EOF (`errno == 0`) is
                // strictly distinguished from `readdir` errors (e.g. `EIO`), failing closed across
                // all supported Unix libc targets!
                unsafe {
                    #[cfg(any(target_os = "linux", target_os = "dragonfly"))]
                    {
                        *libc::__errno_location() = 0;
                    }
                    #[cfg(any(
                        target_os = "android",
                        target_os = "netbsd",
                        target_os = "openbsd",
                        target_os = "cygwin"
                    ))]
                    {
                        *libc::__errno() = 0;
                    }
                    #[cfg(any(target_os = "macos", target_os = "ios", target_os = "freebsd"))]
                    {
                        *libc::__error() = 0;
                    }
                    #[cfg(any(target_os = "solaris", target_os = "illumos"))]
                    {
                        *libc::___errno() = 0;
                    }
                }
                let ent = unsafe { libc::readdir(dir_ptr) };
                if ent.is_null() {
                    let err = std::io::Error::last_os_error();
                    if err.raw_os_error().unwrap_or(0) != 0 {
                        read_err = Some(err);
                    }
                    break;
                }
                let name_bytes = unsafe { CStr::from_ptr((*ent).d_name.as_ptr()).to_bytes() };
                if name_bytes == b"." || name_bytes == b".." {
                    continue;
                }
                if visit(name_bytes) {
                    found = true;
                    break;
                }
            }
            unsafe {
                libc::closedir(dir_ptr);
            }
            if let Some(err) = read_err {
                return Err(CoreError::Storage(format!(
                    "readdir failed scanning pinned root: {err}"
                )));
            }
            Ok(found)
        }
    }

    /// Opens a regular non-reparse file strictly relative to the pinned root kernel handle,
    /// walking component-by-component with zero root re-canonicalization.
    pub fn open_contained_regular_file(
        &self,
        clean_segments: &[String],
    ) -> CoreResult<(fs::File, fs::Metadata)> {
        validate_clean_relative_segments(clean_segments)?;

        #[cfg(windows)]
        {
            use std::ffi::c_void;
            use std::os::windows::ffi::OsStrExt;
            use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};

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
            const FILE_OPEN: u32 = 0x0000_0001;
            const FILE_DIRECTORY_FILE: u32 = 0x0000_0001;
            const FILE_NON_DIRECTORY_FILE: u32 = 0x0000_0040;
            const FILE_SYNCHRONOUS_IO_NONALERT: u32 = 0x0000_0020;
            const FILE_OPEN_REPARSE_POINT_NT: u32 = 0x0020_0000;
            const FILE_READ_DATA_AND_ATTRS: u32 = 0x0012_0089;
            const FILE_SHARE_ALL: u32 = 0x0000_0007;
            const STATUS_OBJECT_NAME_NOT_FOUND: i32 = -1_073_741_772;
            const STATUS_OBJECT_PATH_NOT_FOUND: i32 = -1_073_741_766;
            const STATUS_FILE_IS_A_DIRECTORY: i32 = -1_073_741_638;
            const STATUS_NOT_A_DIRECTORY: i32 = -1_073_741_565;

            let mut owned_dir: Option<fs::File> = None;
            let last_idx = clean_segments.len() - 1;
            for (idx, seg) in clean_segments.iter().enumerate() {
                let is_last = idx == last_idx;
                let parent_raw = match owned_dir.as_ref() {
                    Some(dir) => dir.as_raw_handle() as *mut c_void,
                    None => self.root_handle.as_raw_handle() as *mut c_void,
                };
                let mut utf16: Vec<u16> = std::ffi::OsStr::new(seg).encode_wide().collect();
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
                    root_directory: parent_raw,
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
                    FILE_NON_DIRECTORY_FILE
                        | FILE_SYNCHRONOUS_IO_NONALERT
                        | FILE_OPEN_REPARSE_POINT_NT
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
                    if status == STATUS_OBJECT_NAME_NOT_FOUND
                        || status == STATUS_OBJECT_PATH_NOT_FOUND
                    {
                        return Err(CoreError::rejected(
                            RejectionCode::NotFound,
                            format!("asset component `{seg}` not found"),
                        ));
                    }
                    if status == STATUS_FILE_IS_A_DIRECTORY || status == STATUS_NOT_A_DIRECTORY {
                        return Err(CoreError::rejected(
                            RejectionCode::Forbidden,
                            format!("blocked non-regular component `{seg}`"),
                        ));
                    }
                    return Err(CoreError::rejected(
                        RejectionCode::Forbidden,
                        format!(
                            "blocked component `{seg}` (NTSTATUS=0x{:08x})",
                            status as u32
                        ),
                    ));
                }
                let owned = unsafe { OwnedHandle::from_raw_handle(raw_handle as _) };
                let opened = fs::File::from(owned);
                let meta = opened.metadata().map_err(|e| {
                    CoreError::Storage(format!("failed stating opened component `{seg}`: {e}"))
                })?;
                if is_symlink_or_reparse(&meta) {
                    return Err(CoreError::rejected(
                        RejectionCode::Forbidden,
                        format!("blocked symlink/reparse point escape at `{seg}`"),
                    ));
                }
                if is_last {
                    if !is_regular_disk_file(&opened, &meta) {
                        return Err(CoreError::rejected(
                            RejectionCode::Forbidden,
                            "opened asset handle is not a regular disk file",
                        ));
                    }
                    return Ok((opened, meta));
                }
                if !meta.is_dir() {
                    return Err(CoreError::rejected(
                        RejectionCode::Forbidden,
                        format!("ancestor component `{seg}` is not a directory"),
                    ));
                }
                owned_dir = Some(opened);
            }
            Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "relative file path must not be empty",
            ))
        }

        #[cfg(unix)]
        {
            use std::ffi::CString;
            use std::os::unix::io::{AsRawFd, FromRawFd, OwnedFd};

            let mut owned_dir: Option<OwnedFd> = None;
            let last_idx = clean_segments.len() - 1;
            for (idx, seg) in clean_segments.iter().enumerate() {
                let c_seg = CString::new(seg.as_bytes()).map_err(|_| {
                    CoreError::rejected(
                        RejectionCode::InvalidInput,
                        "asset segment contains NUL byte",
                    )
                })?;
                let is_last = idx == last_idx;
                let parent_fd = match owned_dir.as_ref() {
                    Some(fd) => fd.as_raw_fd(),
                    None => self.root_fd.as_raw_fd(),
                };
                let flags = if is_last {
                    libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK
                } else {
                    libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC
                };
                let next_fd = unsafe { libc::openat(parent_fd, c_seg.as_ptr(), flags) };
                if next_fd < 0 {
                    let err = std::io::Error::last_os_error();
                    let raw = err.raw_os_error();
                    if raw == Some(libc::ELOOP) || raw == Some(libc::ENOTDIR) {
                        return Err(CoreError::rejected(
                            RejectionCode::Forbidden,
                            format!("blocked symlink/non-directory escape at `{seg}`"),
                        ));
                    }
                    return Err(CoreError::rejected(
                        RejectionCode::NotFound,
                        format!("asset component `{seg}` not found: {err}"),
                    ));
                }
                let owned = unsafe { OwnedFd::from_raw_fd(next_fd) };
                if is_last {
                    let file = fs::File::from(owned);
                    let meta = file.metadata().map_err(|e| {
                        CoreError::Storage(format!("failed stating opened file handle: {e}"))
                    })?;
                    if !is_regular_disk_file(&file, &meta) {
                        return Err(CoreError::rejected(
                            RejectionCode::Forbidden,
                            "opened asset handle is not a regular disk file",
                        ));
                    }
                    return Ok((file, meta));
                }
                owned_dir = Some(owned);
            }
            Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "relative file path must not be empty",
            ))
        }
    }
}

fn validate_clean_relative_segments(clean_segments: &[String]) -> CoreResult<()> {
    if clean_segments.is_empty() {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "relative file path must not be empty",
        ));
    }
    for seg in clean_segments {
        if seg.is_empty()
            || seg == "."
            || seg == ".."
            || seg.contains('/')
            || seg.contains('\\')
            || seg.contains('\0')
            || seg.contains(':')
            || seg.chars().any(char::is_control)
            || seg.ends_with('.')
            || seg.ends_with(' ')
        {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                "invalid or disallowed path segment",
            ));
        }
    }
    Ok(())
}

/// Opens a regular, non-symlink/non-reparse file strictly contained within `root_dir`,
/// validating every relative segment at open time using a pinned root handle.
pub fn open_contained_regular_file_checked(
    root_dir: &Path,
    clean_segments: &[String],
) -> CoreResult<(fs::File, fs::Metadata)> {
    if !root_dir.is_absolute() {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "pack root directory must be an absolute path",
        ));
    }
    let pinned = PinnedContainmentRoot::open(root_dir)?;
    pinned.open_contained_regular_file(clean_segments)
}

/// Returns `true` iff the opened handle is a regular non-reparse disk file (rejects directories,
/// symlinks, reparse points, FIFOs, named pipes, consoles, and character devices).
pub fn is_regular_disk_file(file: &fs::File, meta: &fs::Metadata) -> bool {
    if !meta.is_file() || is_symlink_or_reparse(meta) {
        return false;
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Foundation::HANDLE;
        use windows_sys::Win32::Storage::FileSystem::{GetFileType, FILE_TYPE_DISK};
        let kind = unsafe { GetFileType(file.as_raw_handle() as HANDLE) };
        if kind != FILE_TYPE_DISK {
            return false;
        }
    }
    #[cfg(not(windows))]
    {
        let _ = file;
    }
    true
}

/// Opens `path` component-by-component without following symlinks or reparse points in ANY
/// ancestor directory or the final leaf (non-blocking on Unix so FIFOs cannot stall), confirms
/// the opened handle is a regular non-reparse disk file, and reads at most `max_bytes` directly
/// from that handle.
pub fn read_regular_file_bounded(path: &Path, max_bytes: usize) -> CoreResult<Vec<u8>> {
    let file = open_file_no_follow_walk(path)?;
    let meta = file.metadata().map_err(|err| {
        CoreError::rejected(
            RejectionCode::InvalidInput,
            format!("failed inspecting file `{}`: {err}", path.display()),
        )
    })?;
    if !is_regular_disk_file(&file, &meta) {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "source path must be a regular non-symlink file",
        ));
    }
    let cap = (max_bytes as u64).saturating_add(1);
    let mut bytes = Vec::with_capacity((meta.len() as usize).min(max_bytes));
    file.take(cap).read_to_end(&mut bytes).map_err(|err| {
        CoreError::rejected(
            RejectionCode::InvalidInput,
            format!("failed reading file `{}`: {err}", path.display()),
        )
    })?;
    if bytes.len() > max_bytes {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            format!("file exceeds maximum allowed size of {max_bytes} bytes"),
        ));
    }
    Ok(bytes)
}

/// Conservative full Unicode 16.0.0 NFD-normalized + case-folded filename comparison used on
/// non-Windows platforms (protecting case-insensitive and NFD/NFC-normalizing Unix volumes such
/// as APFS / HFS+ against absent sidecar clobbers including multi-diacritic Latin Extended
/// Additional names like NFC `ấ.sqlite-journal` vs NFD `a\u{0302}\u{0301}.sqlite-journal`).
pub fn unicode_filenames_case_equivalent(a: &str, b: &str) -> bool {
    if a == b {
        return true;
    }
    let na = crate::unicode_nfd::normalize_nfd(a);
    let nb = crate::unicode_nfd::normalize_nfd(b);
    if na == nb {
        return true;
    }
    let la = crate::unicode_nfd::normalize_nfd(&na.to_lowercase());
    let lb = crate::unicode_nfd::normalize_nfd(&nb.to_lowercase());
    if la == lb {
        return true;
    }
    let ua = crate::unicode_nfd::normalize_nfd(&na.to_uppercase());
    let ub = crate::unicode_nfd::normalize_nfd(&nb.to_uppercase());
    ua == ub
}

/// Compares two single filename components using OS-native filename equivalence rules:
/// - On Windows, trims trailing `.` and `' '` from raw UTF-16 code units and uses native
///   `CompareStringOrdinal(..., bIgnoreCase = TRUE)` so non-ASCII NTFS case folding
///   (e.g. `Ä.sqlite-journal` vs `ä.sqlite-journal.`) matches identically to the OS.
/// - On Unix, compares exact raw OS byte sequences plus conservative Unicode simple case folding
///   for valid UTF-8 names so case-insensitive Unix filesystems (APFS/HFS+) also block absent
///   case-variant SQLite sidecars.
pub fn os_filenames_equivalent(a: &std::ffi::OsStr, b: &std::ffi::OsStr) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;

        #[link(name = "kernel32")]
        extern "system" {
            fn CompareStringOrdinal(
                lp_string1: *const u16,
                cch_count1: i32,
                lp_string2: *const u16,
                cch_count2: i32,
                b_ignore_case: i32,
            ) -> i32;
        }
        const CSTR_EQUAL: i32 = 2;

        fn trim_win_trailing(u: &[u16]) -> &[u16] {
            let mut end = u.len();
            while end > 0 && matches!(u[end - 1], 0x002E | 0x0020) {
                end -= 1;
            }
            &u[..end]
        }

        let a_wide: Vec<u16> = a.encode_wide().collect();
        let b_wide: Vec<u16> = b.encode_wide().collect();
        let a_trimmed = trim_win_trailing(&a_wide);
        let b_trimmed = trim_win_trailing(&b_wide);
        let (Ok(len_a), Ok(len_b)) = (
            i32::try_from(a_trimmed.len()),
            i32::try_from(b_trimmed.len()),
        ) else {
            return false;
        };
        unsafe {
            CompareStringOrdinal(a_trimmed.as_ptr(), len_a, b_trimmed.as_ptr(), len_b, 1)
                == CSTR_EQUAL
        }
    }
    #[cfg(not(windows))]
    {
        if a == b {
            return true;
        }
        match (a.to_str(), b.to_str()) {
            (Some(sa), Some(sb)) => unicode_filenames_case_equivalent(sa, sb),
            _ => false,
        }
    }
}

/// Returns the hard-link count (`nlink` on Unix, `nNumberOfLinks` on Windows) for an existing file.
pub fn file_link_count(path: &Path) -> std::io::Result<u64> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Foundation::HANDLE;
        use windows_sys::Win32::Storage::FileSystem::{
            GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_FLAG_BACKUP_SEMANTICS,
            FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
        };

        let file = fs::OpenOptions::new()
            .access_mode(0)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .open(path)?;
        let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
        let ok = unsafe { GetFileInformationByHandle(file.as_raw_handle() as HANDLE, &mut info) };
        if ok == 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(u64::from(info.nNumberOfLinks))
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Ok(fs::metadata(path)?.nlink())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct FileIdentity {
    #[cfg(windows)]
    volume: u32,
    #[cfg(windows)]
    index_high: u32,
    #[cfg(windows)]
    index_low: u32,
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
}

impl FileIdentity {
    /// Stable, platform-specific representation used for persisted directory identity.
    pub fn storage_key(self) -> String {
        #[cfg(windows)]
        {
            format!(
                "windows:{:08x}:{:08x}{:08x}",
                self.volume, self.index_high, self.index_low
            )
        }
        #[cfg(unix)]
        {
            format!("unix:{:016x}:{:016x}", self.dev, self.ino)
        }
    }
}

/// Pre-captured OS identity snapshot of a protected database or sidecar path (parent directory
/// identity, basename, and existing file identity if present). Capturing this ONCE when resolving
/// the SQLite source prevents directory-rename TOCTOU between pinning the destination parent and
/// checking protected targets.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProtectedExportTarget {
    pub parent_id: Option<FileIdentity>,
    pub file_name: std::ffi::OsString,
    pub file_id: Option<FileIdentity>,
}

/// Captures OS parent-directory and file identities for every protected database/sidecar path
/// upfront so `write_layout_export_atomic_safe` never re-resolves protected paths by pathname.
pub fn capture_protected_export_targets(
    paths: &[PathBuf],
) -> CoreResult<Vec<ProtectedExportTarget>> {
    let mut out = Vec::with_capacity(paths.len());
    for prot in paths {
        let Some(file_name) = prot.file_name() else {
            continue;
        };
        let parent = prot
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        let parent_id = file_identity_of_path(parent).map_err(|err| {
            CoreError::Storage(format!(
                "failed capturing protected parent directory identity for `{}`: {err}",
                prot.display()
            ))
        })?;
        let file_id = file_identity_of_path(prot).map_err(|err| {
            CoreError::Storage(format!(
                "failed capturing protected file identity for `{}`: {err}",
                prot.display()
            ))
        })?;
        out.push(ProtectedExportTarget {
            parent_id,
            file_name: file_name.to_os_string(),
            file_id,
        });
    }
    Ok(out)
}

#[cfg(windows)]
pub(crate) fn file_identity_from_raw_handle(
    raw_handle: *mut std::ffi::c_void,
) -> std::io::Result<FileIdentity> {
    use windows_sys::Win32::Foundation::HANDLE;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
    };

    if raw_handle.is_null() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "null OS handle",
        ));
    }
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    let ok = unsafe { GetFileInformationByHandle(raw_handle as HANDLE, &mut info) };
    if ok == 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(FileIdentity {
        volume: info.dwVolumeSerialNumber,
        index_high: info.nFileIndexHigh,
        index_low: info.nFileIndexLow,
    })
}

#[cfg(windows)]
fn file_identity_from_handle(file: &fs::File) -> std::io::Result<FileIdentity> {
    use std::os::windows::io::AsRawHandle;
    file_identity_from_raw_handle(file.as_raw_handle() as *mut std::ffi::c_void)
}

fn file_identity_and_link_count_from_file(file: &fs::File) -> std::io::Result<(FileIdentity, u64)> {
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Foundation::HANDLE;
        use windows_sys::Win32::Storage::FileSystem::{
            GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
        };

        let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
        let ok = unsafe { GetFileInformationByHandle(file.as_raw_handle() as HANDLE, &mut info) };
        if ok == 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok((
            FileIdentity {
                volume: info.dwVolumeSerialNumber,
                index_high: info.nFileIndexHigh,
                index_low: info.nFileIndexLow,
            },
            u64::from(info.nNumberOfLinks),
        ))
    }
    #[cfg(unix)]
    {
        use std::os::unix::io::AsRawFd;
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        let rc = unsafe { libc::fstat(file.as_raw_fd(), &mut st) };
        if rc != 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok((
            FileIdentity {
                dev: st.st_dev as u64,
                ino: st.st_ino as u64,
            },
            st.st_nlink as u64,
        ))
    }
}

#[cfg(unix)]
pub(crate) fn file_identity_from_raw_fd(
    fd: std::os::unix::io::RawFd,
) -> std::io::Result<FileIdentity> {
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    let rc = unsafe { libc::fstat(fd, &mut st) };
    if rc != 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(FileIdentity {
        dev: st.st_dev as u64,
        ino: st.st_ino as u64,
    })
}

#[cfg(unix)]
fn file_identity_from_fd(fd: std::os::unix::io::RawFd) -> std::io::Result<FileIdentity> {
    file_identity_from_raw_fd(fd)
}

/// Captures a directory identity without traversing links or reparse points.
pub fn directory_identity_no_follow(path: &Path) -> CoreResult<FileIdentity> {
    let directory = open_dir_no_follow_walk(path, true)?;
    #[cfg(windows)]
    let identity = file_identity_from_handle(&directory);
    #[cfg(unix)]
    let identity = {
        use std::os::fd::AsRawFd;
        file_identity_from_fd(directory.as_raw_fd())
    };
    identity.map_err(|error| {
        CoreError::Storage(format!(
            "failed reading project directory identity: {error}"
        ))
    })
}

pub fn file_identity_of_path(path: &Path) -> std::io::Result<Option<FileIdentity>> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_BACKUP_SEMANTICS, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
        };

        let file = match fs::OpenOptions::new()
            .access_mode(0)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .open(path)
        {
            Ok(f) => f,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(err) => return Err(err),
        };
        file_identity_from_handle(&file).map(Some)
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        match fs::metadata(path) {
            Ok(meta) => Ok(Some(FileIdentity {
                dev: meta.dev(),
                ino: meta.ino(),
            })),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(err) => Err(err),
        }
    }
}

/// Inspects `path` via component-by-component no-follow walk (rejecting symlinks/reparse points)
/// and returns its OS `FileIdentity` WITHOUT opening an extra Unix fd on the target file itself
/// (so closing a probe fd can NEVER release POSIX `fcntl` advisory locks held by SQLite).
pub fn file_identity_no_follow(path: &Path) -> CoreResult<FileIdentity> {
    #[cfg(windows)]
    {
        let file = open_file_no_follow_walk(path)?;
        file_identity_from_handle(&file).map_err(|err| {
            CoreError::Storage(format!(
                "failed reading OS file identity for `{}`: {err}",
                path.display()
            ))
        })
    }
    #[cfg(unix)]
    {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        use std::os::unix::io::AsRawFd;

        let file_name = path.file_name().ok_or_else(|| {
            CoreError::rejected(
                RejectionCode::InvalidInput,
                format!("path `{}` must name a file", path.display()),
            )
        })?;
        let parent = path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        let parent_fd = open_dir_no_follow_walk(parent, true)?;
        let c_name = CString::new(file_name.as_bytes()).map_err(|_| {
            CoreError::rejected(RejectionCode::InvalidInput, "filename contains NUL byte")
        })?;
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        let rc = unsafe {
            libc::fstatat(
                parent_fd.as_raw_fd(),
                c_name.as_ptr(),
                &mut st,
                libc::AT_SYMLINK_NOFOLLOW,
            )
        };
        if rc != 0 {
            let err = std::io::Error::last_os_error();
            if err.kind() == std::io::ErrorKind::NotFound {
                return Err(CoreError::rejected(
                    RejectionCode::NotFound,
                    format!("file `{}` not found", path.display()),
                ));
            }
            return Err(CoreError::Storage(format!(
                "failed stating `{}` without following links: {err}",
                path.display()
            )));
        }
        let mode_type = st.st_mode & libc::S_IFMT;
        if mode_type == libc::S_IFLNK {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                format!("blocked symlink at `{}`", path.display()),
            ));
        }
        if mode_type != libc::S_IFREG {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                format!("path `{}` is not a regular file", path.display()),
            ));
        }
        Ok(FileIdentity {
            dev: st.st_dev as u64,
            ino: st.st_ino as u64,
        })
    }
}

/// Validates that `child_name` is strictly a single normal OS filename component (never empty,
/// never `.` / `..`, never containing NUL, `/`, `\`, or Windows drive/ADS `:`, and decomposing to
/// exactly one `Component::Normal` matching `child_name` verbatim).
fn validate_single_child_filename(child_name: &std::ffi::OsStr) -> CoreResult<()> {
    if child_name.is_empty() || child_name == "." || child_name == ".." {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "child filename must be a single non-empty normal component",
        ));
    }
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        if child_name
            .encode_wide()
            .any(|u| u == 0 || u == b'/' as u16 || u == b'\\' as u16 || u == b':' as u16)
        {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "child filename contains disallowed separator, NUL, or colon",
            ));
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        let bytes = child_name.as_bytes();
        if bytes.iter().any(|&b| b == 0 || b == b'/' || b == b'\\')
            || (bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':')
        {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "child filename contains disallowed path separator, NUL, or drive prefix",
            ));
        }
    }
    let mut comps = Path::new(child_name).components();
    match (comps.next(), comps.next()) {
        (Some(Component::Normal(seg)), None) if seg == child_name => Ok(()),
        _ => Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "child filename must be a single normal path component",
        )),
    }
}

#[cfg(windows)]
type DbParentHandle = fs::File;

#[cfg(unix)]
type DbParentHandle = std::os::unix::io::OwnedFd;

#[cfg(windows)]
fn open_db_child(
    parent_dir: &fs::File,
    child_name: &std::ffi::OsStr,
    read_data: bool,
    create: bool,
    share_delete: bool,
) -> CoreResult<Option<fs::File>> {
    open_windows_child(
        parent_dir,
        child_name,
        if read_data { 1 } else { 0 },
        if share_delete { 7 } else { 3 },
        if create { 3 } else { 1 },
        0,
        std::ptr::null_mut(),
    )
    .map_err(|err| {
        CoreError::Storage(format!(
            "failed opening child `{}` relative to pinned parent: {err}",
            child_name.to_string_lossy()
        ))
    })
}

#[cfg(windows)]
fn open_windows_child(
    parent_dir: &fs::File,
    child_name: &std::ffi::OsStr,
    access: u32,
    share: u32,
    disposition: u32,
    options: u32,
    security_descriptor: *mut std::ffi::c_void,
) -> std::io::Result<Option<fs::File>> {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};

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
    const FILE_READ_ATTRS_SYNC: u32 = 0x0010_0080;
    const FILE_SYNCHRONOUS_IO_NONALERT: u32 = 0x0000_0020;
    const FILE_OPEN_REPARSE_POINT_NT: u32 = 0x0020_0000;
    const STATUS_OBJECT_NAME_NOT_FOUND: i32 = -1_073_741_772;
    const STATUS_OBJECT_PATH_NOT_FOUND: i32 = -1_073_741_766;

    let mut utf16: Vec<u16> = child_name.encode_wide().collect();
    let byte_len = u16::try_from(utf16.len().saturating_mul(2)).map_err(|_| {
        std::io::Error::new(std::io::ErrorKind::InvalidInput, "child filename too long")
    })?;
    let mut uni = UnicodeString {
        length: byte_len,
        maximum_length: byte_len,
        buffer: utf16.as_mut_ptr(),
    };
    let mut obj_attr = ObjectAttributes {
        length: std::mem::size_of::<ObjectAttributes>() as u32,
        root_directory: parent_dir.as_raw_handle() as *mut c_void,
        object_name: &mut uni,
        attributes: OBJ_CASE_INSENSITIVE,
        security_descriptor,
        security_quality_of_service: std::ptr::null_mut(),
    };
    let mut iosb = IoStatusBlock {
        status_or_pointer: 0,
        information: 0,
    };
    let mut raw_handle: *mut c_void = std::ptr::null_mut();
    let status = unsafe {
        NtCreateFile(
            &mut raw_handle,
            FILE_READ_ATTRS_SYNC | access,
            &mut obj_attr,
            &mut iosb,
            std::ptr::null(),
            0,
            share,
            disposition,
            FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT_NT | options,
            std::ptr::null_mut(),
            0,
        )
    };
    if status == STATUS_OBJECT_NAME_NOT_FOUND || status == STATUS_OBJECT_PATH_NOT_FOUND {
        return Ok(None);
    }
    if status < 0 || raw_handle.is_null() {
        #[link(name = "ntdll")]
        extern "system" {
            fn RtlNtStatusToDosError(status: i32) -> u32;
        }
        return Err(std::io::Error::from_raw_os_error(
            unsafe { RtlNtStatusToDosError(status) } as i32,
        ));
    }
    Ok(Some(fs::File::from(unsafe {
        OwnedHandle::from_raw_handle(raw_handle as _)
    })))
}

#[cfg(unix)]
fn open_db_child(
    parent: &DbParentHandle,
    name: &std::ffi::OsStr,
    flags: libc::c_int,
) -> CoreResult<Option<fs::File>> {
    use std::os::fd::{AsRawFd, FromRawFd};
    use std::os::unix::ffi::OsStrExt;

    let name_c = std::ffi::CString::new(name.as_bytes()).map_err(|_| {
        CoreError::rejected(RejectionCode::InvalidInput, "child filename contains NUL")
    })?;
    let fd = unsafe {
        libc::openat(
            parent.as_raw_fd(),
            name_c.as_ptr(),
            flags | libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK,
            0o600 as libc::mode_t,
        )
    };
    if fd >= 0 {
        return Ok(Some(unsafe { fs::File::from_raw_fd(fd) }));
    }
    let err = std::io::Error::last_os_error();
    match err.kind() {
        std::io::ErrorKind::NotFound => Ok(None),
        std::io::ErrorKind::AlreadyExists if flags & libc::O_EXCL != 0 => Ok(None),
        _ => Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            format!(
                "failed opening child `{}` without following links: {err}",
                name.to_string_lossy()
            ),
        )),
    }
}

#[cfg(any(
    windows,
    target_os = "linux",
    target_os = "android",
    feature = "sqlite"
))]
pub(crate) fn checked_db_file(
    file: &fs::File,
    name: &std::ffi::OsStr,
) -> CoreResult<(FileIdentity, u64)> {
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        checked_db_handle(file.as_raw_handle() as isize, name)
    }
    #[cfg(unix)]
    {
        use std::os::fd::AsRawFd;
        checked_db_handle(file.as_raw_fd() as isize, name)
    }
}

#[cfg(any(
    windows,
    target_os = "linux",
    target_os = "android",
    feature = "sqlite"
))]
pub(crate) fn checked_db_handle(
    raw: isize,
    name: &std::ffi::OsStr,
) -> CoreResult<(FileIdentity, u64)> {
    let stat_error = || {
        CoreError::Storage(format!(
            "failed stating opened SQLite file `{}`: {}",
            name.to_string_lossy(),
            std::io::Error::last_os_error()
        ))
    };
    #[cfg(windows)]
    let (regular, id, links, bytes) = {
        use windows_sys::Win32::Storage::FileSystem::{
            GetFileInformationByHandle, GetFileType, BY_HANDLE_FILE_INFORMATION,
            FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT, FILE_TYPE_DISK,
        };
        let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
        if unsafe { GetFileInformationByHandle(raw as _, &mut info) } == 0 {
            return Err(stat_error());
        }
        let regular = unsafe { GetFileType(raw as _) } == FILE_TYPE_DISK
            && info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)
                == 0;
        let id = FileIdentity {
            volume: info.dwVolumeSerialNumber,
            index_high: info.nFileIndexHigh,
            index_low: info.nFileIndexLow,
        };
        let bytes = (u64::from(info.nFileSizeHigh) << 32) | u64::from(info.nFileSizeLow);
        (regular, id, u64::from(info.nNumberOfLinks), bytes)
    };
    #[cfg(unix)]
    let (regular, id, links, bytes) = {
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe { libc::fstat(raw as libc::c_int, &mut st) } != 0 {
            return Err(stat_error());
        }
        let id = FileIdentity {
            dev: st.st_dev as u64,
            ino: st.st_ino as u64,
        };
        (
            st.st_mode & libc::S_IFMT == libc::S_IFREG,
            id,
            st.st_nlink as u64,
            st.st_size as u64,
        )
    };
    if !regular || links != 1 {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            format!(
                "SQLite entry `{}` must be a regular non-symlink/non-reparse file with exactly one hard link (found {links})",
                name.to_string_lossy()
            ),
        ));
    }
    Ok((id, bytes))
}

fn inspect_db_child(
    parent: &DbParentHandle,
    name: &std::ffi::OsStr,
) -> CoreResult<Option<(FileIdentity, u64)>> {
    validate_single_child_filename(name)?;
    #[cfg(windows)]
    let opened = open_db_child(parent, name, false, false, true)?;
    #[cfg(any(target_os = "linux", target_os = "android"))]
    // O_PATH handles can be closed without releasing SQLite's process-associated POSIX locks.
    let opened = open_db_child(parent, name, libc::O_PATH)?;
    #[cfg(any(windows, target_os = "linux", target_os = "android"))]
    return opened.map(|file| checked_db_file(&file, name)).transpose();

    // On Unix without O_PATH, closing a separate descriptor for the DB or SHM could
    // release SQLite's process-associated locks. Check those entries with fstatat.
    #[cfg(all(unix, not(any(target_os = "linux", target_os = "android"))))]
    {
        use std::os::fd::AsRawFd;
        use std::os::unix::ffi::OsStrExt;
        let c_name = std::ffi::CString::new(name.as_bytes())
            .map_err(|err| CoreError::Storage(err.to_string()))?;
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe {
            libc::fstatat(
                parent.as_raw_fd(),
                c_name.as_ptr(),
                &mut st,
                libc::AT_SYMLINK_NOFOLLOW,
            )
        } != 0
        {
            let err = std::io::Error::last_os_error();
            return if err.kind() == std::io::ErrorKind::NotFound {
                Ok(None)
            } else {
                Err(CoreError::Storage(format!(
                    "failed stating SQLite child `{}`: {err}",
                    name.to_string_lossy()
                )))
            };
        }
        if st.st_mode & libc::S_IFMT != libc::S_IFREG || st.st_nlink != 1 {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                format!("SQLite file `{}` must be a regular non-symlink file with exactly one hard link", name.to_string_lossy()),
            ));
        }
        Ok(Some((
            FileIdentity {
                dev: st.st_dev as u64,
                ino: st.st_ino as u64,
            },
            st.st_size as u64,
        )))
    }
}

#[cfg(feature = "sqlite")]
fn db_child_changed(name: &std::ffi::OsStr) -> CoreError {
    CoreError::rejected(
        RejectionCode::Conflict,
        format!(
            "SQLite entry `{}` changed after pinning",
            name.to_string_lossy()
        ),
    )
}

/// Pins a SQLite database parent through a no-follow component walk. On Windows, every
/// ancestor and the DB entry are held without delete sharing for the lifetime of the pin.
pub struct PinnedDbSource {
    parent_handle: DbParentHandle,
    #[cfg(windows)]
    _ancestors: Vec<fs::File>,
    #[cfg(windows)]
    _file: fs::File,
    #[cfg(feature = "sqlite")]
    _snapshot_directory: Option<std::sync::Arc<PrivateSqliteDirectory>>,
    #[cfg(feature = "sqlite")]
    pub(crate) path: PathBuf,
    pub parent_id: FileIdentity,
    pub file_id: FileIdentity,
    pub file_name: std::ffi::OsString,
}

#[cfg(all(feature = "sqlite", unix))]
pub(crate) use crate::sqlite::unix_files::DirectSqliteFile;
#[cfg(all(feature = "sqlite", windows))]
pub(crate) type DirectSqliteFile = fs::File;

impl PinnedDbSource {
    pub fn child_file_identity_no_follow(
        &self,
        name: &std::ffi::OsStr,
    ) -> CoreResult<Option<FileIdentity>> {
        inspect_db_child(&self.parent_handle, name).map(|metadata| metadata.map(|(id, _)| id))
    }

    #[cfg(feature = "sqlite")]
    pub(crate) fn child_file_sample(
        &self,
        name: &std::ffi::OsStr,
    ) -> CoreResult<Option<(FileIdentity, u64)>> {
        inspect_db_child(&self.parent_handle, name)
    }

    #[cfg(feature = "sqlite")]
    pub(crate) fn open_data_sidecar(
        &self,
        name: &std::ffi::OsStr,
    ) -> CoreResult<Option<DirectSqliteFile>> {
        self.open_verified_child(name, false, false, true)
    }

    /// Checks file read access using the same descriptor guard as diagnostics.
    #[cfg(feature = "sqlite")]
    pub fn check_database_readable(&self) -> CoreResult<()> {
        self.open_database_for_read().map(drop)
    }

    /// Opens the DB for actual data access and verifies it against the original pin.
    #[cfg(feature = "sqlite")]
    pub(crate) fn open_database_for_read(&self) -> CoreResult<DirectSqliteFile> {
        self.open_verified_child(&self.file_name, false, false, true)?
            .ok_or_else(|| CoreError::NotFound(format!("database `{}`", self.path.display())))
    }

    #[cfg(feature = "sqlite")]
    pub(crate) fn open_lease_file(
        &self,
        name: &std::ffi::OsStr,
        create: bool,
    ) -> CoreResult<DirectSqliteFile> {
        self.open_verified_child(name, true, create, false)?
            .ok_or_else(|| {
                CoreError::NotFound(format!("writer lease file `{}`", name.to_string_lossy()))
            })
    }

    #[cfg(feature = "sqlite")]
    fn open_verified_child(
        &self,
        name: &std::ffi::OsStr,
        write: bool,
        create: bool,
        share_delete: bool,
    ) -> CoreResult<Option<DirectSqliteFile>> {
        let before = self.child_file_identity_no_follow(name)?;
        #[cfg(windows)]
        let opened = open_windows_child(
            &self.parent_handle,
            name,
            if write { 0xc000_0000 } else { 0x8000_0000 },
            if share_delete { 7 } else { 3 },
            if create && before.is_none() { 2 } else { 1 },
            0x40, // FILE_NON_DIRECTORY_FILE
            std::ptr::null_mut(),
        )
        .map_err(|err| {
            CoreError::Storage(format!(
                "opening verified child `{}`: {err}",
                name.to_string_lossy()
            ))
        })?;
        #[cfg(unix)]
        let opened = {
            let _ = share_delete;
            DirectSqliteFile::open(name, before, || {
                let access = if write { libc::O_RDWR } else { libc::O_RDONLY };
                let flags = access
                    | if create && before.is_none() {
                        libc::O_CREAT | libc::O_EXCL
                    } else {
                        0
                    };
                open_db_child(&self.parent_handle, name, flags)
            })?
        };
        if let Some(ref file) = opened {
            self.verify_open_child(file, name, before)?;
        } else if before.is_some() {
            return Err(db_child_changed(name));
        }
        Ok(opened)
    }

    #[cfg(feature = "sqlite")]
    pub(crate) fn verify_open_child(
        &self,
        file: &fs::File,
        name: &std::ffi::OsStr,
        expected: Option<FileIdentity>,
    ) -> CoreResult<FileIdentity> {
        let (id, _) = checked_db_file(file, name)?;
        self.verify_child_id(name, id, expected)?;
        Ok(id)
    }

    #[cfg(feature = "sqlite")]
    pub(crate) fn verify_child_id(
        &self,
        name: &std::ffi::OsStr,
        id: FileIdentity,
        expected: Option<FileIdentity>,
    ) -> CoreResult<()> {
        if expected.is_some_and(|expected| expected != id)
            || (name == self.file_name && self.file_id != id)
            || self.child_file_identity_no_follow(name)? != Some(id)
        {
            return Err(db_child_changed(name));
        }
        Ok(())
    }

    #[cfg(feature = "sqlite")]
    pub(crate) fn try_clone(&self) -> CoreResult<Self> {
        (|| -> std::io::Result<Self> {
            Ok(Self {
                parent_handle: self.parent_handle.try_clone()?,
                #[cfg(windows)]
                _ancestors: self
                    ._ancestors
                    .iter()
                    .map(fs::File::try_clone)
                    .collect::<Result<_, _>>()?,
                #[cfg(windows)]
                _file: self._file.try_clone()?,
                _snapshot_directory: self._snapshot_directory.clone(),
                path: self.path.clone(),
                parent_id: self.parent_id,
                file_id: self.file_id,
                file_name: self.file_name.clone(),
            })
        })()
        .map_err(|err| CoreError::Storage(format!("duplicating pinned database handles: {err}")))
    }

    #[cfg(all(feature = "sqlite", unix))]
    pub(crate) fn parent_fd(&self) -> std::os::fd::RawFd {
        use std::os::fd::AsRawFd;
        self.parent_handle.as_raw_fd()
    }

    #[cfg(all(feature = "sqlite", windows))]
    pub(crate) fn open_windows_vfs_child(
        &self,
        name: &std::ffi::OsStr,
        access: u32,
        share: u32,
        disposition: u32,
    ) -> std::io::Result<Option<fs::File>> {
        open_windows_child(
            &self.parent_handle,
            name,
            access,
            share,
            disposition,
            0x40,
            std::ptr::null_mut(),
        )
    }

    pub fn pin(db: &Path) -> CoreResult<Self> {
        Self::open(db, false)
    }

    #[cfg(feature = "sqlite")]
    pub(crate) fn pin_or_create(db: &Path) -> CoreResult<Self> {
        Self::open(db, true)
    }

    fn open(db: &Path, create: bool) -> CoreResult<Self> {
        let file_name = db
            .file_name()
            .ok_or_else(|| {
                CoreError::rejected(
                    RejectionCode::InvalidInput,
                    "database path must name a file",
                )
            })?
            .to_os_string();
        validate_single_child_filename(&file_name)?;
        let absolute = if db.is_absolute() {
            db.to_path_buf()
        } else {
            if db.has_root() || matches!(db.components().next(), Some(Component::Prefix(_))) {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    "database path uses an ambiguous drive or root",
                ));
            }
            std::env::current_dir()
                .map_err(|err| {
                    CoreError::Storage(format!("failed finding current directory: {err}"))
                })?
                .join(db)
        };
        let parent = absolute.parent().expect("absolute DB path with a filename");
        let missing = || CoreError::NotFound(format!("database `{}`", db.display()));

        #[cfg(windows)]
        {
            let (parent_handle, ancestors) = walk_windows_directories(parent, false, true)?;
            let file = open_db_child(&parent_handle, &file_name, false, create, false)?
                .ok_or_else(missing)?;
            let (file_id, _) = checked_db_file(&file, &file_name)?;
            let parent_id = file_identity_from_handle(&parent_handle).map_err(|err| {
                CoreError::Storage(format!("failed reading pinned DB parent identity: {err}"))
            })?;
            #[cfg(feature = "sqlite")]
            let path = final_path_for_handle(&file)?;
            #[cfg(feature = "sqlite")]
            let file_name = path
                .file_name()
                .ok_or_else(|| CoreError::Storage("pinned DB handle has no filename".into()))?
                .to_os_string();
            Ok(Self {
                parent_handle,
                _ancestors: ancestors,
                _file: file,
                #[cfg(feature = "sqlite")]
                _snapshot_directory: None,
                #[cfg(feature = "sqlite")]
                path,
                parent_id,
                file_id,
                file_name,
            })
        }

        #[cfg(unix)]
        {
            use std::os::fd::AsRawFd;
            let parent_handle = open_dir_no_follow_walk(parent, false)?;
            if create && inspect_db_child(&parent_handle, &file_name)?.is_none() {
                // Create only a fresh inode and retire its descriptor under the active-file
                // registry lock so a concurrent same-process pager cannot open and acquire
                // POSIX locks on the new inode before `close()` completes.
                #[cfg(feature = "sqlite")]
                crate::sqlite::unix_files::create_closed_under_registry(|| {
                    open_db_child(
                        &parent_handle,
                        &file_name,
                        libc::O_RDWR | libc::O_CREAT | libc::O_EXCL,
                    )
                })?;
                #[cfg(not(feature = "sqlite"))]
                open_db_child(
                    &parent_handle,
                    &file_name,
                    libc::O_RDWR | libc::O_CREAT | libc::O_EXCL,
                )?;
            }
            let (file_id, _) = inspect_db_child(&parent_handle, &file_name)?.ok_or_else(missing)?;
            let parent_id = file_identity_from_fd(parent_handle.as_raw_fd()).map_err(|err| {
                CoreError::Storage(format!("failed reading pinned DB parent identity: {err}"))
            })?;
            Ok(Self {
                parent_handle,
                #[cfg(feature = "sqlite")]
                _snapshot_directory: None,
                #[cfg(feature = "sqlite")]
                path: absolute,
                parent_id,
                file_id,
                file_name,
            })
        }
    }

    #[cfg(feature = "sqlite")]
    pub(crate) fn verify_path(&self) -> CoreResult<()> {
        let parent = self.path.parent().expect("pinned DB has a parent");
        let current = open_dir_no_follow_walk(parent, true)?;
        #[cfg(windows)]
        let id = file_identity_from_handle(&current);
        #[cfg(unix)]
        let id = {
            use std::os::fd::AsRawFd;
            file_identity_from_fd(current.as_raw_fd())
        };
        let id = id.map_err(|err| {
            CoreError::Storage(format!("failed checking DB parent identity: {err}"))
        })?;
        if id != self.parent_id
            || self.child_file_identity_no_follow(&self.file_name)? != Some(self.file_id)
            || inspect_db_child(&current, &self.file_name)?.map(|(id, _)| id) != Some(self.file_id)
        {
            return Err(CoreError::rejected(
                RejectionCode::Conflict,
                "database or its parent changed after pinning",
            ));
        }
        Ok(())
    }
}

#[cfg(feature = "sqlite")]
pub(crate) struct PrivateSqliteDirectory {
    path: PathBuf,
    #[cfg(unix)]
    name: String,
    #[cfg(unix)]
    parent: DbParentHandle,
    handle: DbParentHandle,
    id: FileIdentity,
}

#[cfg(feature = "sqlite")]
impl PrivateSqliteDirectory {
    pub(crate) fn create() -> CoreResult<Self> {
        let temp = std::env::temp_dir()
            .canonicalize()
            .map_err(private_dir_error)?;
        let parent = open_dir_no_follow_walk(&temp, false)?;
        let name = format!("acr-doctor-{}", uuid::Uuid::new_v4());
        #[cfg(unix)]
        let (handle, id) = {
            use std::os::fd::{AsRawFd, FromRawFd};
            let mut stat: libc::stat = unsafe { std::mem::zeroed() };
            if unsafe { libc::fstat(parent.as_raw_fd(), &mut stat) } != 0 {
                return Err(private_dir_error(std::io::Error::last_os_error()));
            }
            let uid = unsafe { libc::geteuid() };
            let owner_only = stat.st_uid == uid && stat.st_mode & 0o077 == 0;
            let trusted_sticky =
                (stat.st_uid == 0 || stat.st_uid == uid) && stat.st_mode & libc::S_ISVTX != 0;
            if !owner_only && !trusted_sticky {
                return Err(CoreError::Storage(
                    "SQLite snapshot temp parent must be owner-only or trusted and sticky".into(),
                ));
            }
            let name_c = std::ffi::CString::new(name.as_str()).unwrap();
            if unsafe { libc::mkdirat(parent.as_raw_fd(), name_c.as_ptr(), 0o700) } != 0 {
                return Err(private_dir_error(std::io::Error::last_os_error()));
            }
            let fd = unsafe {
                libc::openat(
                    parent.as_raw_fd(),
                    name_c.as_ptr(),
                    libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                )
            };
            if fd < 0 {
                return Err(private_dir_error(std::io::Error::last_os_error()));
            }
            let handle = unsafe { DbParentHandle::from_raw_fd(fd) };
            if unsafe { libc::fstat(fd, &mut stat) } != 0
                || stat.st_uid != uid
                || stat.st_mode & 0o777 != 0o700
            {
                return Err(CoreError::Storage(
                    "SQLite snapshot directory must be owned by the current user with mode 0700"
                        .into(),
                ));
            }
            let id = file_identity_from_fd(fd).map_err(private_dir_error)?;
            (handle, id)
        };

        #[cfg(windows)]
        let (handle, id) = {
            use windows_sys::Win32::Foundation::LocalFree;
            use windows_sys::Win32::Security::Authorization::ConvertStringSecurityDescriptorToSecurityDescriptorW;
            let sddl: Vec<u16> = "D:P(A;OICI;FA;;;OW)".encode_utf16().chain([0]).collect();
            let mut descriptor = std::ptr::null_mut();
            let ok = unsafe {
                ConvertStringSecurityDescriptorToSecurityDescriptorW(
                    sddl.as_ptr(),
                    1,
                    &mut descriptor,
                    std::ptr::null_mut(),
                )
            };
            if ok == 0 {
                return Err(private_dir_error(std::io::Error::last_os_error()));
            }
            // FILE_CREATE and FILE_DIRECTORY_FILE. Creation and pinning are atomic.
            // Hold DELETE on this exact directory without sharing delete access.
            let opened =
                open_windows_child(&parent, name.as_ref(), 0x0001_0027, 3, 2, 1, descriptor);
            unsafe { LocalFree(descriptor.cast()) };
            let handle = opened.map_err(private_dir_error)?.ok_or_else(|| {
                CoreError::Storage("private SQLite snapshot directory was not created".into())
            })?;
            let meta = handle.metadata().map_err(private_dir_error)?;
            if !meta.is_dir() || is_symlink_or_reparse(&meta) {
                return Err(CoreError::Storage(
                    "private SQLite snapshot handle is not a regular directory".into(),
                ));
            }
            let id = file_identity_from_handle(&handle).map_err(private_dir_error)?;
            (handle, id)
        };

        Ok(Self {
            path: temp.join(&name),
            #[cfg(unix)]
            name,
            #[cfg(unix)]
            parent,
            handle,
            id,
        })
    }

    pub(crate) fn create_file(&self, name: &str) -> CoreResult<fs::File> {
        validate_single_child_filename(name.as_ref())?;
        let handle = &self.handle;
        #[cfg(unix)]
        let file = open_db_child(
            handle,
            name.as_ref(),
            libc::O_RDWR | libc::O_CREAT | libc::O_EXCL,
        )?;
        #[cfg(windows)]
        let file = open_windows_child(
            handle,
            name.as_ref(),
            0xc000_0000,
            7,
            2,
            0x40,
            std::ptr::null_mut(),
        )
        .map_err(private_dir_error)?;
        let file = file
            .ok_or_else(|| CoreError::Storage(format!("failed creating snapshot file `{name}`")))?;
        checked_db_file(&file, name.as_ref())?;
        Ok(file)
    }

    pub(crate) fn pin_snapshot(
        self: std::sync::Arc<Self>,
        expected: FileIdentity,
    ) -> CoreResult<PinnedDbSource> {
        let file_name = std::ffi::OsString::from("diagnostics.sqlite");
        let parent_handle = self.handle.try_clone().map_err(private_dir_error)?;
        #[cfg(windows)]
        let file = open_db_child(&parent_handle, &file_name, false, false, false)?
            .ok_or_else(|| CoreError::NotFound("private SQLite snapshot".into()))?;
        #[cfg(windows)]
        let actual = Some(checked_db_file(&file, &file_name)?.0);
        #[cfg(unix)]
        let actual = inspect_db_child(&parent_handle, &file_name)?.map(|(id, _)| id);
        if actual != Some(expected) {
            return Err(CoreError::Storage(
                "private SQLite snapshot changed before open".into(),
            ));
        }
        let path = self.path.join(&file_name);
        let parent_id = self.id;
        Ok(PinnedDbSource {
            parent_handle,
            #[cfg(windows)]
            _ancestors: Vec::new(),
            #[cfg(windows)]
            _file: file,
            _snapshot_directory: Some(self),
            path,
            parent_id,
            file_id: expected,
            file_name,
        })
    }
}

#[cfg(feature = "sqlite")]
fn private_dir_error(err: std::io::Error) -> CoreError {
    CoreError::Storage(format!("private SQLite snapshot directory: {err}"))
}

#[cfg(feature = "sqlite")]
impl Drop for PrivateSqliteDirectory {
    fn drop(&mut self) {
        let handle = &self.handle;
        for name in [
            "diagnostics.sqlite",
            "diagnostics.sqlite-wal",
            "diagnostics.sqlite-shm",
            "diagnostics.sqlite-journal",
        ] {
            let Ok(Some((id, _))) = inspect_db_child(handle, name.as_ref()) else {
                continue;
            };
            #[cfg(unix)]
            {
                use std::os::fd::AsRawFd;
                let _ = id;
                let name = std::ffi::CString::new(name).unwrap();
                unsafe { libc::unlinkat(handle.as_raw_fd(), name.as_ptr(), 0) };
            }
            #[cfg(windows)]
            {
                if let Ok(Some(file)) = open_windows_child(
                    handle,
                    name.as_ref(),
                    0x0001_0000,
                    7,
                    1,
                    0x40,
                    std::ptr::null_mut(),
                ) {
                    if checked_db_file(&file, name.as_ref()).is_ok_and(|(current, _)| current == id)
                    {
                        dispose_windows_file(&file);
                    }
                }
            }
        }

        #[cfg(unix)]
        {
            use std::os::fd::AsRawFd;
            let name = std::ffi::CString::new(self.name.as_str()).unwrap();
            let mut stat: libc::stat = unsafe { std::mem::zeroed() };
            if unsafe {
                libc::fstatat(
                    self.parent.as_raw_fd(),
                    name.as_ptr(),
                    &mut stat,
                    libc::AT_SYMLINK_NOFOLLOW,
                )
            } == 0
                && stat.st_mode & libc::S_IFMT == libc::S_IFDIR
                && (stat.st_dev as u64, stat.st_ino as u64) == (self.id.dev, self.id.ino)
            {
                unsafe {
                    libc::unlinkat(self.parent.as_raw_fd(), name.as_ptr(), libc::AT_REMOVEDIR)
                };
            }
        }
        #[cfg(windows)]
        dispose_windows_file(handle);
    }
}

#[cfg(all(feature = "sqlite", windows))]
fn dispose_windows_file(file: &fs::File) {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        FileDispositionInfo, SetFileInformationByHandle, FILE_DISPOSITION_INFO,
    };
    let info = FILE_DISPOSITION_INFO { DeleteFile: 1 };
    unsafe {
        SetFileInformationByHandle(
            file.as_raw_handle().cast(),
            FileDispositionInfo,
            std::ptr::addr_of!(info).cast(),
            std::mem::size_of_val(&info) as u32,
        )
    };
}

/// Returns `true` iff two existing filesystem paths refer to the exact same underlying file or
/// directory (same volume + file index on Windows; same device + inode on Unix), detecting hardlinks.
pub fn same_file_identity(a: &Path, b: &Path) -> std::io::Result<bool> {
    let Some(id_a) = file_identity_of_path(a)? else {
        return Err(std::io::Error::from(std::io::ErrorKind::NotFound));
    };
    let Some(id_b) = file_identity_of_path(b)? else {
        return Err(std::io::Error::from(std::io::ErrorKind::NotFound));
    };
    Ok(id_a == id_b)
}

/// Atomically publishes `bytes` to `dest` by walking all parent ancestors without following
/// symlinks/reparse points to obtain a single pinned parent directory handle/fd, and performing
/// EVERY parent-identity check, leaf inspection, temp-file creation, and atomic replacement
/// strictly through that SAME pinned parent handle against pre-captured `protected_targets`
/// (zero pathname re-resolution of either the destination OR the protected DB/sidecar paths).
pub fn write_layout_export_atomic_safe(
    dest: &Path,
    protected_targets: &[ProtectedExportTarget],
    bytes: &[u8],
) -> CoreResult<()> {
    use std::io::Write;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

    let raw_file_name = dest.file_name().ok_or_else(|| {
        CoreError::rejected(RejectionCode::InvalidInput, "output path must name a file")
    })?;
    let dest_name_str = raw_file_name
        .to_str()
        .filter(|n| !n.is_empty())
        .ok_or_else(|| {
            CoreError::rejected(
                RejectionCode::InvalidInput,
                "output filename must be valid non-empty UTF-8",
            )
        })?;
    let effective_leaf = {
        #[cfg(windows)]
        {
            dest_name_str.trim_end_matches(['.', ' '])
        }
        #[cfg(not(windows))]
        {
            dest_name_str
        }
    };
    if effective_leaf.is_empty()
        || effective_leaf == "."
        || effective_leaf == ".."
        || effective_leaf.contains('/')
        || effective_leaf.contains('\\')
        || effective_leaf.contains('\0')
        || effective_leaf.contains(':')
    {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "output filename is invalid",
        ));
    }

    let raw_parent = dest
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));

    // Walk every ancestor without following symlinks/reparse points to obtain ONE pinned parent handle.
    let pinned_parent = open_dir_no_follow_walk(raw_parent, false).map_err(|err| match err {
        CoreError::Rejected { .. } => CoreError::rejected(
            RejectionCode::InvalidInput,
            format!(
                "refusing to write layout export through symlink, reparse point, or unavailable parent `{}`: {err}",
                raw_parent.display()
            ),
        ),
        other => other,
    })?;

    #[cfg(windows)]
    let pinned_parent_id = file_identity_from_handle(&pinned_parent).map_err(|err| {
        CoreError::Storage(format!(
            "failed reading pinned parent directory identity: {err}"
        ))
    })?;
    #[cfg(unix)]
    let pinned_parent_id = {
        use std::os::unix::io::AsRawFd;
        file_identity_from_fd(pinned_parent.as_raw_fd()).map_err(|err| {
            CoreError::Storage(format!(
                "failed reading pinned parent directory identity: {err}"
            ))
        })?
    };

    // 1. Reserve EVERY protected target by (pinned parent handle identity + OS-native filename
    //    equivalence) EVEN WHEN ABSENT OR AFTER ITS DIRECTORY WAS RENAMED (zero pathname re-lookup!).
    for target in protected_targets {
        if target.parent_id == Some(pinned_parent_id)
            && os_filenames_equivalent(raw_file_name, &target.file_name)
        {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "layout output would overwrite the database or one of its SQLite sidecar files",
            ));
        }
    }

    // 2. If the destination already exists, open it directly relative to `pinned_parent` without
    //    following symlinks/reparse points and WITHOUT truncating (`FILE_OPEN` / no `O_TRUNC`).
    //    Verify it is a regular non-reparse file AND that its handle identity does not alias any
    //    protected DB/sidecar target, then overwrite directly through that SAME verified handle
    //    (`set_len(0)` + `write_all` + `sync_all`). This completely eliminates any check-to-replace
    //    race window on existing destinations.
    #[cfg(windows)]
    let existing_verified_handle: Option<fs::File> = {
        use std::ffi::c_void;
        use std::os::windows::ffi::OsStrExt;
        use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};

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
        // FILE_WRITE_DATA (0x2) | FILE_APPEND_DATA (0x4) | FILE_READ_ATTRIBUTES (0x80)
        // | FILE_WRITE_ATTRIBUTES (0x100) | SYNCHRONIZE (0x100000)
        const EXISTING_WRITE_ACCESS: u32 = 0x0010_0186;
        // Omit FILE_SHARE_DELETE so the destination cannot be unlinked/renamed while verified,
        // while keeping FILE_SHARE_READ | FILE_SHARE_WRITE so an open hardlinked DB still opens
        // for identity verification (without modifying any bytes) and trips the alias check cleanly.
        const FILE_SHARE_RW: u32 = 0x0000_0003;
        const FILE_NON_DIRECTORY_FILE: u32 = 0x0000_0040;
        const FILE_SYNCHRONOUS_IO_NONALERT: u32 = 0x0000_0020;
        const FILE_OPEN_REPARSE_POINT_NT: u32 = 0x0020_0000;
        const STATUS_OBJECT_NAME_NOT_FOUND: i32 = -1_073_741_772;
        const STATUS_FILE_IS_A_DIRECTORY: i32 = -1_073_741_638;

        let mut utf16: Vec<u16> = std::ffi::OsStr::new(effective_leaf).encode_wide().collect();
        let byte_len = u16::try_from(utf16.len().saturating_mul(2)).map_err(|_| {
            CoreError::rejected(
                RejectionCode::InvalidInput,
                "output filename exceeds NT UNICODE_STRING length",
            )
        })?;
        let mut uni = UnicodeString {
            length: byte_len,
            maximum_length: byte_len,
            buffer: utf16.as_mut_ptr(),
        };
        let mut obj_attr = ObjectAttributes {
            length: std::mem::size_of::<ObjectAttributes>() as u32,
            root_directory: pinned_parent.as_raw_handle() as *mut c_void,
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
        let status = unsafe {
            NtCreateFile(
                &mut raw_handle,
                EXISTING_WRITE_ACCESS,
                &mut obj_attr,
                &mut iosb,
                std::ptr::null(),
                0,
                FILE_SHARE_RW,
                FILE_OPEN,
                FILE_NON_DIRECTORY_FILE | FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT_NT,
                std::ptr::null_mut(),
                0,
            )
        };
        if status == STATUS_OBJECT_NAME_NOT_FOUND {
            None
        } else if status == STATUS_FILE_IS_A_DIRECTORY {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "output destination exists and is not a regular file",
            ));
        } else if status < 0 || raw_handle.is_null() {
            return Err(CoreError::Storage(format!(
                "failed inspecting output destination `{effective_leaf}` via pinned parent (NTSTATUS=0x{:08x})",
                status as u32
            )));
        } else {
            let owned = unsafe { OwnedHandle::from_raw_handle(raw_handle as _) };
            let leaf_file = fs::File::from(owned);
            let meta = leaf_file.metadata().map_err(|err| {
                CoreError::Storage(format!("failed stating existing output destination: {err}"))
            })?;
            if is_symlink_or_reparse(&meta) {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    "refusing to overwrite symlink or reparse point destination",
                ));
            }
            if !is_regular_disk_file(&leaf_file, &meta) {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    "output destination exists and is not a regular file",
                ));
            }
            let (leaf_id, link_count) = file_identity_and_link_count_from_file(&leaf_file)
                .map_err(|err| {
                    CoreError::Storage(format!(
                        "failed reading existing output destination identity: {err}"
                    ))
                })?;
            for target in protected_targets {
                if target.file_id == Some(leaf_id) {
                    return Err(CoreError::rejected(
                        RejectionCode::InvalidInput,
                        "layout output aliases the database or one of its SQLite sidecar files",
                    ));
                }
            }
            if link_count != 1 {
                return Err(CoreError::rejected(
                    RejectionCode::Conflict,
                    format!(
                        "refusing to overwrite unlinked or multiply hard-linked destination file (link count {link_count})"
                    ),
                ));
            }
            Some(leaf_file)
        }
    };

    #[cfg(unix)]
    let existing_verified_handle: Option<fs::File> = {
        use std::ffi::CString;
        use std::os::unix::io::{AsRawFd, FromRawFd, OwnedFd};

        let c_dest = CString::new(effective_leaf.as_bytes()).map_err(|_| {
            CoreError::rejected(RejectionCode::InvalidInput, "invalid output filename")
        })?;
        // Open WITHOUT `O_CREAT` and WITHOUT `O_TRUNC` so no bytes are modified until AFTER
        // file type, symlink, protected-target identity, and link-count checks pass on this exact fd.
        let fd = unsafe {
            libc::openat(
                pinned_parent.as_raw_fd(),
                c_dest.as_ptr(),
                libc::O_WRONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK,
            )
        };
        if fd < 0 {
            let err = std::io::Error::last_os_error();
            let raw = err.raw_os_error();
            if err.kind() == std::io::ErrorKind::NotFound {
                None
            } else if raw == Some(libc::ELOOP) {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    "refusing to overwrite symlink or reparse point destination",
                ));
            } else if raw == Some(libc::EISDIR) || raw == Some(libc::ENXIO) {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    "output destination exists and is not a regular file",
                ));
            } else {
                return Err(CoreError::Storage(format!(
                    "failed inspecting output destination `{effective_leaf}` via pinned parent: {err}"
                )));
            }
        } else {
            let leaf_file = fs::File::from(unsafe { OwnedFd::from_raw_fd(fd) });
            let meta = leaf_file.metadata().map_err(|err| {
                CoreError::Storage(format!("failed stating existing output destination: {err}"))
            })?;
            if is_symlink_or_reparse(&meta) {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    "refusing to overwrite symlink or reparse point destination",
                ));
            }
            if !is_regular_disk_file(&leaf_file, &meta) {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    "output destination exists and is not a regular file",
                ));
            }
            let (leaf_id, link_count) = file_identity_and_link_count_from_file(&leaf_file)
                .map_err(|err| {
                    CoreError::Storage(format!(
                        "failed reading existing output destination identity: {err}"
                    ))
                })?;
            for target in protected_targets {
                if target.file_id == Some(leaf_id) {
                    return Err(CoreError::rejected(
                        RejectionCode::InvalidInput,
                        "layout output aliases the database or one of its SQLite sidecar files",
                    ));
                }
            }
            if link_count != 1 {
                return Err(CoreError::rejected(
                    RejectionCode::Conflict,
                    format!(
                        "refusing to overwrite unlinked or multiply hard-linked destination file (link count {link_count})"
                    ),
                ));
            }
            Some(leaf_file)
        }
    };

    if let Some(verified_file) = existing_verified_handle {
        struct LockedFileGuard(fs::File);
        impl Drop for LockedFileGuard {
            fn drop(&mut self) {
                let _ = self.0.unlock();
            }
        }

        // Serialize concurrent exports targeting the same existing file (`LockFileEx` exclusive on
        // Windows; `flock(LOCK_EX)` on Unix), re-check link count == 1 under the lock, AND verify
        // the current directory entry under `pinned_parent` still resolves to this exact handle
        // before truncating (prevents clobbering a hard-linked WAL OR writing a detached inode).
        // When the test-only contention hook is installed, probe `try_lock()` first so the test
        // observes real OS lock contention (`WouldBlock`) strictly AFTER pre-lock checks pass.
        if let Some(hook) = BEFORE_EXISTING_EXPORT_LOCK_HOOK.with(|slot| slot.borrow_mut().take()) {
            match verified_file.try_lock() {
                Ok(()) => {}
                Err(std::fs::TryLockError::WouldBlock) => {
                    hook();
                    verified_file.lock().map_err(|err| {
                        CoreError::Storage(format!(
                            "failed acquiring exclusive lock on output destination `{effective_leaf}`: {err}"
                        ))
                    })?;
                }
                Err(std::fs::TryLockError::Error(err)) => {
                    return Err(CoreError::Storage(format!(
                        "failed probing exclusive lock on output destination `{effective_leaf}`: {err}"
                    )));
                }
            }
        } else {
            verified_file.lock().map_err(|err| {
                CoreError::Storage(format!(
                    "failed acquiring exclusive lock on output destination `{effective_leaf}`: {err}"
                ))
            })?;
        }
        let mut locked = LockedFileGuard(verified_file);
        let (locked_id, locked_links) =
            file_identity_and_link_count_from_file(&locked.0).map_err(|err| {
                CoreError::Storage(format!(
                    "failed re-verifying locked output destination identity: {err}"
                ))
            })?;
        for target in protected_targets {
            if target.file_id == Some(locked_id) {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    "layout output aliases the database or one of its SQLite sidecar files",
                ));
            }
        }
        if locked_links != 1 {
            return Err(CoreError::rejected(
                RejectionCode::Conflict,
                format!(
                    "refusing to overwrite unlinked or multiply hard-linked destination file after acquiring exclusive lock (link count {locked_links})"
                ),
            ));
        }
        let current_entry_id =
            inspect_db_child(&pinned_parent, std::ffi::OsStr::new(effective_leaf))?
                .map(|(id, _)| id);
        if current_entry_id != Some(locked_id) {
            return Err(CoreError::rejected(
                RejectionCode::Conflict,
                format!(
                    "output destination `{effective_leaf}` changed or was unlinked while waiting for exclusive lock"
                ),
            ));
        }

        locked
            .0
            .set_len(0)
            .and_then(|()| locked.0.write_all(bytes))
            .and_then(|()| locked.0.sync_all())
            .map_err(|err| {
                CoreError::Storage(format!(
                    "failed writing verified existing output destination `{effective_leaf}`: {err}"
                ))
            })?;
        drop(locked);
        drop(pinned_parent);
        return Ok(());
    }

    // 3. Destination was observed absent: create short unique sibling temp file independent of
    //    destination basename (never overflows 255-byte NAME_MAX even on 255-char destination
    //    filenames), sync, and commit strictly with NO-REPLACE through `pinned_parent` so any
    //    concurrently appearing file or DB at `effective_leaf` fails closed with `Conflict`.
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp_name = format!(
        ".acr-exp-{}-{:08x}-{seq}.tmp",
        std::process::id(),
        (nanos & 0xffff_ffff) as u32
    );

    #[cfg(windows)]
    {
        use std::ffi::c_void;
        use std::os::windows::ffi::OsStrExt;
        use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};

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
        #[repr(C)]
        struct FileRenameInfoPrefix {
            replace_if_exists: u8,
            root_directory: *mut c_void,
            file_name_length: u32,
            first_wchar: u16,
        }
        #[repr(C)]
        struct FileDispositionInfo {
            delete_file: u8,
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
            fn NtSetInformationFile(
                file_handle: *mut c_void,
                io_status_block: *mut IoStatusBlock,
                file_information: *const c_void,
                length: u32,
                file_information_class: u32,
            ) -> i32;
        }

        const OBJ_CASE_INSENSITIVE: u32 = 0x0000_0040;
        const FILE_CREATE: u32 = 2;
        const FILE_ATTRIBUTE_NORMAL: u32 = 0x0000_0080;
        // FILE_WRITE_DATA (0x2) | FILE_APPEND_DATA (0x4) | FILE_READ_ATTRIBUTES (0x80)
        // | FILE_WRITE_ATTRIBUTES (0x100) | DELETE (0x10000) | SYNCHRONIZE (0x100000)
        const TEMP_DESIRED_ACCESS: u32 = 0x0011_0186;
        const FILE_NON_DIRECTORY_FILE: u32 = 0x0000_0040;
        const FILE_SYNCHRONOUS_IO_NONALERT: u32 = 0x0000_0020;
        const FILE_OPEN_REPARSE_POINT_NT: u32 = 0x0020_0000;
        const FILE_RENAME_INFORMATION: u32 = 10;
        const FILE_DISPOSITION_INFORMATION: u32 = 13;

        let mark_delete_on_close = |handle: &fs::File| {
            let mut iosb = IoStatusBlock {
                status_or_pointer: 0,
                information: 0,
            };
            let disp = FileDispositionInfo { delete_file: 1 };
            unsafe {
                let _ = NtSetInformationFile(
                    handle.as_raw_handle() as *mut c_void,
                    &mut iosb,
                    (&disp as *const FileDispositionInfo).cast::<c_void>(),
                    std::mem::size_of::<FileDispositionInfo>() as u32,
                    FILE_DISPOSITION_INFORMATION,
                );
            }
        };

        let mut tmp_utf16: Vec<u16> = std::ffi::OsStr::new(&tmp_name).encode_wide().collect();
        let tmp_byte_len = u16::try_from(tmp_utf16.len().saturating_mul(2)).map_err(|_| {
            CoreError::rejected(
                RejectionCode::InvalidInput,
                "temp filename exceeds NT UNICODE_STRING length",
            )
        })?;
        let mut uni = UnicodeString {
            length: tmp_byte_len,
            maximum_length: tmp_byte_len,
            buffer: tmp_utf16.as_mut_ptr(),
        };
        let mut obj_attr = ObjectAttributes {
            length: std::mem::size_of::<ObjectAttributes>() as u32,
            root_directory: pinned_parent.as_raw_handle() as *mut c_void,
            object_name: &mut uni,
            attributes: OBJ_CASE_INSENSITIVE,
            security_descriptor: std::ptr::null_mut(),
            security_quality_of_service: std::ptr::null_mut(),
        };
        let mut iosb = IoStatusBlock {
            status_or_pointer: 0,
            information: 0,
        };
        let mut raw_tmp: *mut c_void = std::ptr::null_mut();
        let create_status = unsafe {
            NtCreateFile(
                &mut raw_tmp,
                TEMP_DESIRED_ACCESS,
                &mut obj_attr,
                &mut iosb,
                std::ptr::null(),
                FILE_ATTRIBUTE_NORMAL,
                0,
                FILE_CREATE,
                FILE_NON_DIRECTORY_FILE | FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT_NT,
                std::ptr::null_mut(),
                0,
            )
        };
        if create_status < 0 || raw_tmp.is_null() {
            return Err(CoreError::Storage(format!(
                "failed creating atomic temp file via pinned parent (NTSTATUS=0x{:08x})",
                create_status as u32
            )));
        }
        let owned_tmp = unsafe { OwnedHandle::from_raw_handle(raw_tmp as _) };
        let mut tmp_file = fs::File::from(owned_tmp);
        if let Err(e) = tmp_file.write_all(bytes).and_then(|()| tmp_file.sync_all()) {
            mark_delete_on_close(&tmp_file);
            return Err(CoreError::Storage(format!(
                "failed writing atomic temp file: {e}"
            )));
        }

        let leaf_utf16: Vec<u16> = std::ffi::OsStr::new(effective_leaf).encode_wide().collect();
        let file_name_bytes = leaf_utf16.len().saturating_mul(2);
        let file_name_bytes_u32 = u32::try_from(file_name_bytes).map_err(|_| {
            mark_delete_on_close(&tmp_file);
            CoreError::rejected(
                RejectionCode::InvalidInput,
                "output filename exceeds FILE_RENAME_INFORMATION length",
            )
        })?;
        const STATUS_OBJECT_NAME_COLLISION: i32 = -1_073_741_771; // 0xC0000035

        let name_offset = std::mem::offset_of!(FileRenameInfoPrefix, first_wchar);
        let info_len =
            (name_offset + file_name_bytes).max(std::mem::size_of::<FileRenameInfoPrefix>());
        let word_size = std::mem::size_of::<usize>();
        let mut aligned_buf = vec![0usize; info_len.div_ceil(word_size)];
        let buf_ptr = aligned_buf.as_mut_ptr().cast::<u8>();
        unsafe {
            let prefix = buf_ptr.cast::<FileRenameInfoPrefix>();
            // Strict no-replace (`ReplaceIfExists = FALSE`) so a concurrently appearing DB/file
            // can NEVER be clobbered!
            (*prefix).replace_if_exists = 0;
            (*prefix).root_directory = pinned_parent.as_raw_handle() as *mut c_void;
            (*prefix).file_name_length = file_name_bytes_u32;
            std::ptr::copy_nonoverlapping(
                leaf_utf16.as_ptr().cast::<u8>(),
                buf_ptr.add(name_offset),
                file_name_bytes,
            );
        }
        let mut rename_iosb = IoStatusBlock {
            status_or_pointer: 0,
            information: 0,
        };
        let rename_status = unsafe {
            NtSetInformationFile(
                tmp_file.as_raw_handle() as *mut c_void,
                &mut rename_iosb,
                buf_ptr.cast::<c_void>(),
                info_len as u32,
                FILE_RENAME_INFORMATION,
            )
        };
        if rename_status < 0 {
            mark_delete_on_close(&tmp_file);
            drop(tmp_file);
            drop(pinned_parent);
            if rename_status == STATUS_OBJECT_NAME_COLLISION {
                return Err(CoreError::rejected(
                    RejectionCode::Conflict,
                    format!(
                        "output destination `{effective_leaf}` appeared concurrently during export"
                    ),
                ));
            }
            return Err(CoreError::Storage(format!(
                "NtSetInformationFile(FileRenameInformation) failed committing `{effective_leaf}` (NTSTATUS=0x{:08x})",
                rename_status as u32
            )));
        }
        drop(tmp_file);
        drop(pinned_parent);
    }

    #[cfg(unix)]
    {
        use std::ffi::CString;
        use std::os::unix::io::{AsRawFd, FromRawFd, OwnedFd};

        let c_staging = CString::new(tmp_name.as_bytes()).map_err(|_| {
            CoreError::rejected(RejectionCode::InvalidInput, "invalid staging dir name")
        })?;
        let c_payload = c"payload";
        let c_dest = CString::new(effective_leaf.as_bytes()).map_err(|_| {
            CoreError::rejected(RejectionCode::InvalidInput, "invalid output filename")
        })?;

        // Stage inside a private 0700 pinned subdirectory of `pinned_parent`, keep `tmp_file` open
        // across inode verification and atomic no-replace `linkat`, then unlink & rmdir cleanly so
        // no sibling swap can substitute the staged file between write and publication.
        let mk_rc = unsafe { libc::mkdirat(pinned_parent.as_raw_fd(), c_staging.as_ptr(), 0o700) };
        if mk_rc != 0 {
            return Err(CoreError::Storage(format!(
                "mkdirat private staging dir failed: {}",
                std::io::Error::last_os_error()
            )));
        }
        let stage_dir_raw = unsafe {
            libc::openat(
                pinned_parent.as_raw_fd(),
                c_staging.as_ptr(),
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            )
        };
        let unlink_checked = |dir_fd: std::os::unix::io::RawFd,
                              name: *const libc::c_char,
                              flags: libc::c_int,
                              label: &str|
         -> Result<(), String> {
            let rc = unsafe { libc::unlinkat(dir_fd, name, flags) };
            if rc != 0 {
                let err = std::io::Error::last_os_error();
                if err.kind() != std::io::ErrorKind::NotFound {
                    return Err(format!("failed cleaning up {label} after export: {err}"));
                }
            }
            Ok(())
        };

        let cleanup_unix_staging = |parent_fd: std::os::unix::io::RawFd,
                                    staging_dir_fd: Option<OwnedFd>,
                                    unlink_payload: bool|
         -> Vec<String> {
            let mut errs = Vec::new();
            if let Some(dir_fd) = staging_dir_fd {
                if unlink_payload {
                    if let Err(msg) =
                        unlink_checked(dir_fd.as_raw_fd(), c_payload.as_ptr(), 0, "staged payload")
                    {
                        errs.push(msg);
                    }
                }
                drop(dir_fd);
            }
            if let Err(msg) = unlink_checked(
                parent_fd,
                c_staging.as_ptr(),
                libc::AT_REMOVEDIR,
                "staging dir",
            ) {
                errs.push(msg);
            }
            errs
        };

        let attach_cleanup_errors = |primary: CoreError, cleanup_errs: Vec<String>| -> CoreError {
            if cleanup_errs.is_empty() {
                return primary;
            }
            let suffix = format!(" (cleanup failed: {})", cleanup_errs.join("; "));
            match primary {
                CoreError::Rejected { code, message } => CoreError::Rejected {
                    code,
                    message: format!("{message}{suffix}"),
                },
                CoreError::Storage(message) => CoreError::Storage(format!("{message}{suffix}")),
                other => CoreError::Storage(format!("{other}{suffix}")),
            }
        };

        if stage_dir_raw < 0 {
            let err = std::io::Error::last_os_error();
            let cleanup_errs = cleanup_unix_staging(pinned_parent.as_raw_fd(), None, false);
            return Err(attach_cleanup_errors(
                CoreError::Storage(format!("openat private staging dir failed: {err}")),
                cleanup_errs,
            ));
        }
        let staging_dir_fd = unsafe { OwnedFd::from_raw_fd(stage_dir_raw) };

        // Verify ownership (`st_uid == geteuid()`) and strict owner-only privacy (`0700`, zero
        // group/other bits) on the opened staging fd BEFORE creating `"payload"`, failing closed
        // if a concurrent actor substituted a non-private directory between `mkdirat` and `openat`.
        let mut st_stage: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe { libc::fstat(staging_dir_fd.as_raw_fd(), &mut st_stage) } != 0 {
            let err = std::io::Error::last_os_error();
            let cleanup_errs =
                cleanup_unix_staging(pinned_parent.as_raw_fd(), Some(staging_dir_fd), false);
            return Err(attach_cleanup_errors(
                CoreError::Storage(format!("fstat private staging dir failed: {err}")),
                cleanup_errs,
            ));
        }
        let is_dir = (st_stage.st_mode & libc::S_IFMT) == libc::S_IFDIR;
        let owned_by_euid = st_stage.st_uid == unsafe { libc::geteuid() };
        let stage_is_private_owned_dir = is_dir && owned_by_euid && (st_stage.st_mode & 0o077) == 0;
        if !stage_is_private_owned_dir {
            let primary = CoreError::rejected(
                RejectionCode::Conflict,
                "refusing substituted or non-private staging directory during export",
            );
            if is_dir && owned_by_euid {
                let cleanup_errs =
                    cleanup_unix_staging(pinned_parent.as_raw_fd(), Some(staging_dir_fd), false);
                return Err(attach_cleanup_errors(primary, cleanup_errs));
            }
            drop(staging_dir_fd);
            return Err(primary);
        }

        let tmp_fd = unsafe {
            libc::openat(
                staging_dir_fd.as_raw_fd(),
                c_payload.as_ptr(),
                libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                0o600 as libc::c_uint,
            )
        };
        if tmp_fd < 0 {
            let err = std::io::Error::last_os_error();
            let cleanup_errs =
                cleanup_unix_staging(pinned_parent.as_raw_fd(), Some(staging_dir_fd), false);
            return Err(attach_cleanup_errors(
                CoreError::Storage(format!("openat staged payload failed: {err}")),
                cleanup_errs,
            ));
        }
        let mut tmp_file = fs::File::from(unsafe { OwnedFd::from_raw_fd(tmp_fd) });
        if let Err(e) = tmp_file.write_all(bytes).and_then(|()| tmp_file.sync_all()) {
            drop(tmp_file);
            let cleanup_errs =
                cleanup_unix_staging(pinned_parent.as_raw_fd(), Some(staging_dir_fd), true);
            return Err(attach_cleanup_errors(
                CoreError::Storage(format!("failed writing atomic staged payload: {e}")),
                cleanup_errs,
            ));
        }

        // Verify the open `tmp_file` fd still matches the `payload` entry inside `staging_dir_fd`
        // right before publishing with atomic no-replace `linkat` (keeping `tmp_file` open!).
        let fd_id = match file_identity_from_raw_fd(tmp_file.as_raw_fd()) {
            Ok(id) => id,
            Err(err) => {
                drop(tmp_file);
                let cleanup_errs =
                    cleanup_unix_staging(pinned_parent.as_raw_fd(), Some(staging_dir_fd), true);
                return Err(attach_cleanup_errors(
                    CoreError::Storage(format!("failed stating open staged payload fd: {err}")),
                    cleanup_errs,
                ));
            }
        };
        let mut st_entry: libc::stat = unsafe { std::mem::zeroed() };
        let stat_rc = unsafe {
            libc::fstatat(
                staging_dir_fd.as_raw_fd(),
                c_payload.as_ptr(),
                &mut st_entry,
                libc::AT_SYMLINK_NOFOLLOW,
            )
        };
        let staged_matches = stat_rc == 0
            && (st_entry.st_mode & libc::S_IFMT) == libc::S_IFREG
            && FileIdentity {
                dev: st_entry.st_dev as u64,
                ino: st_entry.st_ino as u64,
            } == fd_id;
        if !staged_matches {
            drop(tmp_file);
            let cleanup_errs =
                cleanup_unix_staging(pinned_parent.as_raw_fd(), Some(staging_dir_fd), true);
            return Err(attach_cleanup_errors(
                CoreError::rejected(
                    RejectionCode::Conflict,
                    "staged export payload changed concurrently before publication",
                ),
                cleanup_errs,
            ));
        }

        let link_rc = unsafe {
            libc::linkat(
                staging_dir_fd.as_raw_fd(),
                c_payload.as_ptr(),
                pinned_parent.as_raw_fd(),
                c_dest.as_ptr(),
                0,
            )
        };
        let link_err = if link_rc != 0 {
            Some(std::io::Error::last_os_error())
        } else {
            None
        };
        drop(tmp_file);
        let cleanup_errs =
            cleanup_unix_staging(pinned_parent.as_raw_fd(), Some(staging_dir_fd), true);
        if let Some(err) = link_err {
            let primary = if err.kind() == std::io::ErrorKind::AlreadyExists {
                CoreError::rejected(
                    RejectionCode::Conflict,
                    format!(
                        "output destination `{effective_leaf}` appeared concurrently during export"
                    ),
                )
            } else {
                CoreError::Storage(format!(
                    "linkat failed publishing `{effective_leaf}`: {err}"
                ))
            };
            return Err(attach_cleanup_errors(primary, cleanup_errs));
        }
        if !cleanup_errs.is_empty() {
            return Err(CoreError::Storage(format!(
                "export published but staging cleanup failed: {}",
                cleanup_errs.join("; ")
            )));
        }
        drop(pinned_parent);
    }

    Ok(())
}

thread_local! {
    static BEFORE_EXISTING_EXPORT_LOCK_HOOK: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
        const { std::cell::RefCell::new(None) };
}

#[doc(hidden)]
pub fn set_before_existing_export_lock_hook_for_test(hook: impl FnOnce() + 'static) {
    BEFORE_EXISTING_EXPORT_LOCK_HOOK.with(|slot| {
        *slot.borrow_mut() = Some(Box::new(hook));
    });
}
