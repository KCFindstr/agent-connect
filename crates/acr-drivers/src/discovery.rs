//! Trusted binary discovery, full SHA-256 identity binding, bounded supervised version probing,
//! and schema-drift fail-closed verification (`P0.1`, Gate `G10`).
//!
//! Security invariants:
//! - Resolves candidates strictly against approved OS install roots (never repo-relative lookup,
//!   never arbitrary `PATH` entries outside trusted roots, rejects symlinks/junctions escaping
//!   trusted roots).
//! - Applies the exact same native-binary & no-shim validation to explicit executable overrides.
//! - Computes full streaming SHA-256 of the resolved binary BEFORE invoking `--version`.
//! - Executes `--version` under `env_clear()`, temp `cwd`, 64 KiB output cap, and supervised
//!   process-tree kill on timeout (`P0.1`).

use std::env;
use std::io::Read;
use std::path::{Path, PathBuf};

use acr_core::domain::HarnessKind;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::manifest::SchemaCompatibility;
use crate::protocol::{DriverError, DriverResult};

/// Maximum bytes read from `--version` stdout/stderr probes (`64 KiB`).
const MAX_VERSION_PROBE_BYTES: usize = 64 * 1024;

/// Parsed semantic version preserving optional prerelease identifier (`P0.1`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SemVer {
    pub major: u32,
    pub minor: u32,
    pub patch: u32,
    #[serde(default)]
    pub prerelease: Option<String>,
}

impl Ord for SemVer {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        (self.major, self.minor, self.patch).cmp(&(other.major, other.minor, other.patch))
    }
}

impl PartialOrd for SemVer {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

impl SemVer {
    pub const fn new(major: u32, minor: u32, patch: u32) -> Self {
        Self {
            major,
            minor,
            patch,
            prerelease: None,
        }
    }

    /// Extracts the first `MAJOR.MINOR.PATCH[-PRERELEASE]` token from any CLI version string
    /// (e.g. `"2.1.330 (Claude Code)"`, `"codex-cli 0.167.0-alpha.3.2"`, `"1.5.15"`).
    pub fn parse_from_banner(banner: &str) -> Option<Self> {
        for token in banner.split(|c: char| !(c.is_ascii_alphanumeric() || c == '.' || c == '-')) {
            let (core, pre) = match token.split_once('-') {
                Some((c, p)) if !p.is_empty() => (c, Some(p.to_string())),
                _ => (token, None),
            };
            let mut parts = core.split('.');
            let (Some(a), Some(b), Some(c), None) =
                (parts.next(), parts.next(), parts.next(), parts.next())
            else {
                continue;
            };
            if let (Ok(major), Ok(minor), Ok(patch)) =
                (a.parse::<u32>(), b.parse::<u32>(), c.parse::<u32>())
            {
                return Some(Self {
                    major,
                    minor,
                    patch,
                    prerelease: pre,
                });
            }
        }
        None
    }
}

/// Discovered native binary with its canonical realpath and pre-probe full SHA-256 digest (`P0.1`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedBinary {
    pub path: PathBuf,
    pub canonical_path: PathBuf,
    pub sha256: String,
}

/// Strict version qualification policy (pinned minor & optional exact prerelease prefix, `P0.1`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VersionPolicy {
    pub min_supported: SemVer,
    pub max_tested_minor: (u32, u32),
    pub expected_schema_hash: String,
    /// When `false`, unexpected prerelease tags on a major/minor boundary are rejected unless
    /// matching `allowed_prerelease_prefix`.
    pub allowed_prerelease_prefix: Option<String>,
}

impl VersionPolicy {
    pub fn evaluate(
        &self,
        observed_banner: &str,
        observed_schema_hash: &str,
    ) -> SchemaCompatibility {
        let trimmed = observed_banner.trim();
        let Some(ver) = SemVer::parse_from_banner(trimmed) else {
            return SchemaCompatibility::Refused {
                cli_version: if trimmed.is_empty() {
                    None
                } else {
                    Some(trimmed.to_string())
                },
                reason: format!("unable to parse semantic version from CLI banner `{trimmed}`"),
            };
        };

        if observed_schema_hash != self.expected_schema_hash {
            return SchemaCompatibility::Refused {
                cli_version: Some(trimmed.to_string()),
                reason: format!(
                    "protocol schema hash mismatch: expected `{}`, observed `{}`",
                    self.expected_schema_hash, observed_schema_hash
                ),
            };
        }

        if ver < self.min_supported {
            return SchemaCompatibility::Refused {
                cli_version: Some(trimmed.to_string()),
                reason: format!(
                    "CLI version {}.{}.{} is below minimum supported {}.{}.{}",
                    ver.major,
                    ver.minor,
                    ver.patch,
                    self.min_supported.major,
                    self.min_supported.minor,
                    self.min_supported.patch
                ),
            };
        }

        if (ver.major, ver.minor) > self.max_tested_minor {
            return SchemaCompatibility::ReadOnlyDrift {
                cli_version: trimmed.to_string(),
                reason: format!(
                    "CLI version {}.{}.{} exceeds verified minor {}.{} (fail-closed read-only drift)",
                    ver.major,
                    ver.minor,
                    ver.patch,
                    self.max_tested_minor.0,
                    self.max_tested_minor.1
                ),
            };
        }

        if let Some(pre) = &ver.prerelease {
            match &self.allowed_prerelease_prefix {
                Some(prefix) if pre.starts_with(prefix) => {}
                _ => {
                    return SchemaCompatibility::ReadOnlyDrift {
                        cli_version: trimmed.to_string(),
                        reason: format!(
                            "unqualified prerelease tag `-{pre}` on CLI version `{trimmed}`"
                        ),
                    };
                }
            }
        }

        SchemaCompatibility::Verified {
            cli_version: trimmed.to_string(),
            schema_hash: observed_schema_hash.to_string(),
        }
    }
}

/// Independently derives an observed protocol schema qualification identifier from the probed
/// `--version` banner and vendor identity (`P0.1`) rather than echoing an adapter's own constant.
/// Unseen patch/prerelease builds yield an `unqualified-*` digest that fails closed in `VersionPolicy`.
pub fn qualify_observed_schema_hash(harness: HarnessKind, observed_banner: &str) -> String {
    qualify_observed_schema_hash_for_vendor(harness, None, observed_banner)
}

/// Vendor-aware observed schema qualification (`P0.1`) covering Codex, Claude, Antigravity ACP,
/// Gemini CLI ACP, and OpenCode ACP without echoing static adapter constants.
pub fn qualify_observed_schema_hash_for_vendor(
    harness: HarnessKind,
    acp_vendor_hint: Option<&str>,
    observed_banner: &str,
) -> String {
    let trimmed = observed_banner.trim();
    let Some(ver) = SemVer::parse_from_banner(trimmed) else {
        return "unqualified-unparseable-banner".to_string();
    };
    let lower = trimmed.to_ascii_lowercase();
    let ver_tag = match &ver.prerelease {
        Some(pre) => format!("{}.{}.{}-{pre}", ver.major, ver.minor, ver.patch),
        None => format!("{}.{}.{}", ver.major, ver.minor, ver.patch),
    };
    match harness {
        HarnessKind::Codex => {
            let codex_banner_ok = lower.starts_with("codex-cli ") || lower.starts_with("codex ");
            if codex_banner_ok
                && (ver.major, ver.minor, ver.patch) == (0, 167, 0)
                && ver.prerelease.as_deref() == Some("alpha.3.2")
            {
                "codex-app-server-v2-0.167".to_string()
            } else {
                format!("unqualified-codex-{ver_tag}")
            }
        }
        HarnessKind::ClaudeCode => {
            let claude_banner_ok = trimmed == "2.1.330 (Claude Code)"
                || lower.starts_with("claude ")
                || lower.starts_with("claude-code ");
            if claude_banner_ok
                && (ver.major, ver.minor, ver.patch) == (2, 1, 330)
                && ver.prerelease.is_none()
            {
                "claude-stream-json-v2.1.330".to_string()
            } else {
                format!("unqualified-claude-{ver_tag}")
            }
        }
        HarnessKind::Acp => match acp_vendor_hint {
            Some("gemini") => {
                let gemini_banner_ok =
                    lower.starts_with("gemini ") || lower.starts_with("gemini-cli ");
                if gemini_banner_ok
                    && (ver.major, ver.minor, ver.patch) == (0, 1, 0)
                    && ver.prerelease.is_none()
                {
                    "acp-v1-gemini-0.1".to_string()
                } else {
                    format!("unqualified-gemini-{ver_tag}")
                }
            }
            Some("opencode") => {
                let opencode_banner_ok = lower.starts_with("opencode ");
                if opencode_banner_ok
                    && (ver.major, ver.minor, ver.patch) == (0, 1, 0)
                    && ver.prerelease.is_none()
                {
                    "acp-v1-opencode-0.1".to_string()
                } else {
                    format!("unqualified-opencode-{ver_tag}")
                }
            }
            _ => {
                // P0.1: Accept ONLY exact real `agy.exe` bare `"1.5.15"` OR anchored
                // `"agy "` / `"antigravity "` / `"antigravity-cli "` banner prefixes!
                // Reject loose substrings like `"evil-agy 1.5.15"` or `"spoof antigravity 1.5.15"`.
                let agy_banner_ok = trimmed == "1.5.15"
                    || lower.starts_with("agy ")
                    || lower.starts_with("antigravity ")
                    || lower.starts_with("antigravity-cli ");
                if agy_banner_ok
                    && (ver.major, ver.minor, ver.patch) == (1, 5, 15)
                    && ver.prerelease.is_none()
                {
                    "acp-v1-agy-1.5".to_string()
                } else {
                    format!("unqualified-acp-{ver_tag}")
                }
            }
        },
        HarnessKind::Byok => "byok-rest-sse-v1".to_string(),
    }
}

/// Independently verifies that the resolved native artifact's canonical path resides inside an
/// approved OS install root with verified permissions/DACL AND matches the expected vendor
/// executable stem (`P0.1`) so a foreign binary cannot masquerade via `--version` output alone.
pub fn verify_vendor_artifact_identity(
    harness: HarnessKind,
    acp_vendor_hint: Option<&str>,
    resolved: &ResolvedBinary,
) -> DriverResult<()> {
    let expected_stem = match harness {
        HarnessKind::Codex => "codex",
        HarnessKind::ClaudeCode => "claude",
        HarnessKind::Acp => acp_vendor_hint.unwrap_or("agy"),
        HarnessKind::Byok => return Ok(()),
    };
    let stem = resolved
        .canonical_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("");
    if !stem.eq_ignore_ascii_case(expected_stem) {
        return Err(DriverError::VerificationFailed(format!(
            "resolved executable stem `{stem}` does not match expected vendor binary `{expected_stem}`"
        )));
    }
    let trusted_roots = trusted_install_roots();
    if !is_under_trusted_roots(&resolved.canonical_path, &trusted_roots) {
        return Err(DriverError::VerificationFailed(format!(
            "resolved executable `{}` does not reside inside any approved OS install root",
            resolved.canonical_path.display()
        )));
    }
    verify_candidate_path_permissions(&resolved.canonical_path)?;
    Ok(())
}

/// Computes a deterministic lowercase SHA-256 hex digest of a byte slice.
pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(digest.len() * 2);
    for byte in digest {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}

/// Computes the FULL streaming SHA-256 digest of an executable file using 256 KiB chunks (`P0.1`).
pub fn compute_file_sha256(path: &Path) -> DriverResult<String> {
    let mut file = std::fs::File::open(path).map_err(|err| {
        DriverError::BinaryUnavailable(format!(
            "unable to open executable `{}` for SHA-256 verification: {err}",
            path.display()
        ))
    })?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 256 * 1024];
    loop {
        let n = file.read(&mut buf).map_err(|err| {
            DriverError::BinaryUnavailable(format!(
                "failed reading executable `{}` for SHA-256: {err}",
                path.display()
            ))
        })?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(digest.len() * 2);
    for byte in digest {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    Ok(hex)
}

/// Returns true if a path is a Windows launcher script shim (`.cmd`, `.bat`, `.ps1`).
pub fn is_windows_script_shim(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| matches!(ext.to_ascii_lowercase().as_str(), "cmd" | "bat" | "ps1"))
        .unwrap_or(false)
}

/// Approved OS-level installation root directories. Any discovered binary (after canonicalizing
/// symlinks/junctions) MUST reside within one of these roots (`P0.1`).
pub fn trusted_install_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    #[cfg(windows)]
    {
        if let Ok(local) = env::var("LOCALAPPDATA") {
            let l = PathBuf::from(&local);
            roots.push(l.join("OpenAI").join("Codex").join("bin"));
            roots.push(l.join("Claude-Data"));
            roots.push(l.join("Microsoft").join("WinGet").join("Packages"));
            roots.push(l.join("Microsoft").join("WinGet").join("Links"));
            roots.push(l.join("Programs"));
        }
        if let Ok(profile) = env::var("USERPROFILE") {
            let p = PathBuf::from(&profile);
            roots.push(p.join(".local").join("bin"));
            roots.push(p.join(".cargo").join("bin"));
            roots.push(p.join("AppData").join("Roaming").join("npm"));
        }
        for var in ["ProgramFiles", "ProgramFiles(x86)"] {
            if let Ok(pf) = env::var(var) {
                roots.push(PathBuf::from(pf));
            }
        }
    }
    #[cfg(not(windows))]
    {
        roots.push(PathBuf::from("/usr/local/bin"));
        roots.push(PathBuf::from("/usr/bin"));
        roots.push(PathBuf::from("/opt/homebrew/bin"));
        roots.push(PathBuf::from("/opt/homebrew/Cellar"));
        if let Ok(home) = env::var("HOME") {
            let h = PathBuf::from(home);
            roots.push(h.join(".local").join("bin"));
            roots.push(h.join(".cargo").join("bin"));
        }
    }

    // Only retain existing real directories whose full ancestry is free of symlinks and
    // world-writable hops (`P0.1`).
    roots
        .into_iter()
        .filter_map(|r| {
            if !verify_install_root_ancestry(&r) {
                return None;
            }
            std::fs::canonicalize(&r).ok()
        })
        .collect()
}

fn verify_install_root_ancestry(root: &Path) -> bool {
    if !root.is_absolute() {
        return false;
    }
    let mut current = PathBuf::new();
    for comp in root.components() {
        current.push(comp);
        if matches!(
            comp,
            std::path::Component::Prefix(_) | std::path::Component::RootDir
        ) {
            continue;
        }
        let Ok(meta) = std::fs::symlink_metadata(&current) else {
            return false;
        };
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return false;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let mode = meta.mode();
            // Reject BOTH group-writable AND world-writable ancestors/roots (`0o022`, `P0.1`).
            if (mode & 0o022) != 0 {
                return false;
            }
            let uid = meta.uid();
            let euid = unsafe { unix_geteuid() };
            if uid != 0 && uid != euid {
                return false;
            }
        }
        #[cfg(windows)]
        {
            if verify_windows_path_dacl(&current).is_err() {
                return false;
            }
        }
    }
    true
}

/// Validates ownership, non-group/world-writability, Windows DACLs, and absence of symlinks
/// across every component of a canonical candidate executable path (`P0.1`).
fn verify_candidate_path_permissions(canonical_target: &Path) -> DriverResult<()> {
    let mut cur = PathBuf::new();
    let comps: Vec<_> = canonical_target.components().collect();
    for (idx, comp) in comps.iter().enumerate() {
        cur.push(comp);
        if matches!(
            comp,
            std::path::Component::Prefix(_) | std::path::Component::RootDir
        ) {
            continue;
        }
        let is_leaf = idx + 1 == comps.len();
        let meta = std::fs::symlink_metadata(&cur).map_err(|err| {
            DriverError::BinaryUnavailable(format!(
                "failed inspecting candidate path component: {err}"
            ))
        })?;
        if meta.file_type().is_symlink() {
            return Err(DriverError::BinaryUnavailable(
                "candidate executable path contains symlink component".into(),
            ));
        }
        if is_leaf && !meta.is_file() {
            return Err(DriverError::BinaryUnavailable(
                "candidate executable target is not a regular file".into(),
            ));
        }
        if !is_leaf && !meta.is_dir() {
            return Err(DriverError::BinaryUnavailable(
                "candidate executable parent is not a directory".into(),
            ));
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let mode = meta.mode();
            if (mode & 0o022) != 0 {
                return Err(DriverError::BinaryUnavailable(
                    "candidate executable or parent directory is group- or world-writable".into(),
                ));
            }
            let uid = meta.uid();
            let euid = unsafe { unix_geteuid() };
            if uid != 0 && uid != euid {
                return Err(DriverError::BinaryUnavailable(
                    "candidate executable or parent directory is owned by another user".into(),
                ));
            }
        }
        #[cfg(windows)]
        {
            verify_windows_path_dacl(&cur).map_err(|_| DriverError::UnsafeDacl)?;
        }
    }
    Ok(())
}

/// Verifies on Windows that `path` has a non-NULL DACL and does NOT grant write, modify, delete,
/// delete-child (`FILE_DELETE_CHILD`), or ownership/ACL-mutation rights to broad principals
/// (`Everyone`, `Authenticated Users`, `BUILTIN\Users`, or `Anonymous`) across both standard AND
/// conditional allow ACEs (`P0.1`).
///
/// Safety invariants:
/// - Reads `ACE_HEADER` first after alignment verification before inspecting type-specific fields.
/// - Validates `AceSize`, `IsValidSid`, and `GetLengthSid` fit strictly within `AceSize` before
///   passing any SID pointer to Win32!
/// - Fails closed on unexpected/unsupported object-allow ACE types (`5`, `11`).
#[cfg(windows)]
pub fn verify_windows_path_dacl(path: &Path) -> DriverResult<()> {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr::null_mut;
    use windows_sys::Win32::Foundation::{LocalFree, ERROR_SUCCESS};
    use windows_sys::Win32::Security::Authorization::{GetNamedSecurityInfoW, SE_FILE_OBJECT};
    use windows_sys::Win32::Security::{
        AclSizeInformation, GetAce, GetAclInformation, GetLengthSid, IsValidSid, IsWellKnownSid,
        WinAnonymousSid, WinAuthenticatedUserSid, WinBuiltinUsersSid, WinWorldSid,
        ACCESS_ALLOWED_ACE, ACE_HEADER, ACL, ACL_SIZE_INFORMATION, DACL_SECURITY_INFORMATION,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        DELETE, FILE_APPEND_DATA, FILE_DELETE_CHILD, FILE_WRITE_ATTRIBUTES, FILE_WRITE_DATA,
        FILE_WRITE_EA, WRITE_DAC, WRITE_OWNER,
    };

    const ACCESS_ALLOWED_ACE_TYPE_VAL: u8 = 0;
    const ACCESS_ALLOWED_OBJECT_ACE_TYPE_VAL: u8 = 5;
    const ACCESS_ALLOWED_CALLBACK_ACE_TYPE_VAL: u8 = 9;
    const ACCESS_ALLOWED_CALLBACK_OBJECT_ACE_TYPE_VAL: u8 = 11;
    const INHERIT_ONLY_ACE_FLAG: u8 = 0x08;
    const GENERIC_WRITE_MASK: u32 = 0x4000_0000;
    const GENERIC_ALL_MASK: u32 = 0x1000_0000;
    const UNSAFE_WRITE_MASK: u32 = FILE_WRITE_DATA
        | FILE_APPEND_DATA
        | FILE_WRITE_EA
        | FILE_WRITE_ATTRIBUTES
        | FILE_DELETE_CHILD
        | DELETE
        | WRITE_DAC
        | WRITE_OWNER
        | GENERIC_WRITE_MASK
        | GENERIC_ALL_MASK;

    struct SdGuard(*mut c_void);
    impl Drop for SdGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    LocalFree(self.0);
                }
            }
        }
    }

    let mut wide: Vec<u16> = path.as_os_str().encode_wide().collect();
    if wide.contains(&0) {
        return Err(DriverError::BinaryUnavailable(
            "Windows ACL check rejected path with embedded NUL".into(),
        ));
    }
    wide.push(0);

    let mut dacl: *mut ACL = null_mut();
    let mut sd: *mut c_void = null_mut();
    let rc = unsafe {
        GetNamedSecurityInfoW(
            wide.as_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            null_mut(),
            null_mut(),
            &mut dacl,
            null_mut(),
            &mut sd,
        )
    };
    let _sd_guard = SdGuard(sd);
    if rc != ERROR_SUCCESS {
        return Err(DriverError::BinaryUnavailable(format!(
            "Windows DACL inspection failed for `{}` (error {rc})",
            path.display()
        )));
    }
    if dacl.is_null() {
        return Err(DriverError::BinaryUnavailable(format!(
            "Windows path `{}` has NULL DACL (world-writable)",
            path.display()
        )));
    }

    let mut size_info: ACL_SIZE_INFORMATION = unsafe { std::mem::zeroed() };
    let ok = unsafe {
        GetAclInformation(
            dacl as *const ACL,
            &mut size_info as *mut ACL_SIZE_INFORMATION as *mut c_void,
            std::mem::size_of::<ACL_SIZE_INFORMATION>() as u32,
            AclSizeInformation,
        )
    };
    if ok == 0 {
        return Err(DriverError::BinaryUnavailable(format!(
            "GetAclInformation failed for `{}`",
            path.display()
        )));
    }

    let sid_offset = std::mem::offset_of!(ACCESS_ALLOWED_ACE, SidStart);
    let min_allow_ace_bytes = sid_offset + 8; // ACE_HEADER + ACCESS_MASK + min 8-byte SID header

    for idx in 0..size_info.AceCount {
        let mut ace_ptr: *mut c_void = null_mut();
        if unsafe { GetAce(dacl as *const ACL, idx, &mut ace_ptr) } == 0 || ace_ptr.is_null() {
            return Err(DriverError::BinaryUnavailable(format!(
                "GetAce failed inspecting Windows DACL for `{}`",
                path.display()
            )));
        }
        // Validate ACE_HEADER alignment & size BEFORE inspecting type-specific fields (`P0.1`).
        if (ace_ptr as usize) % std::mem::align_of::<ACE_HEADER>() != 0 {
            return Err(DriverError::BinaryUnavailable(
                "misaligned Windows ACE_HEADER pointer".into(),
            ));
        }
        let header = unsafe { &*(ace_ptr as *const ACE_HEADER) };
        let ace_size = header.AceSize as usize;
        if ace_size < std::mem::size_of::<ACE_HEADER>() {
            return Err(DriverError::BinaryUnavailable(
                "truncated Windows ACE_HEADER size".into(),
            ));
        }
        if (header.AceFlags & INHERIT_ONLY_ACE_FLAG) != 0 {
            continue;
        }
        match header.AceType {
            ACCESS_ALLOWED_ACE_TYPE_VAL | ACCESS_ALLOWED_CALLBACK_ACE_TYPE_VAL => {
                // Both standard `ACCESS_ALLOWED_ACE` (0) and conditional `ACCESS_ALLOWED_CALLBACK_ACE` (9)
                // share the exact `ACE_HEADER + ACCESS_MASK + SidStart` prefix layout per MS-DTYP!
                if (ace_ptr as usize) % std::mem::align_of::<ACCESS_ALLOWED_ACE>() != 0
                    || ace_size < min_allow_ace_bytes
                {
                    return Err(DriverError::BinaryUnavailable(
                        "malformed or misaligned Windows allow ACE".into(),
                    ));
                }
                let ace = unsafe { &*(ace_ptr as *const ACCESS_ALLOWED_ACE) };
                if (ace.Mask & UNSAFE_WRITE_MASK) == 0 {
                    continue;
                }
                let sid_ptr = unsafe { (ace_ptr as *const u8).add(sid_offset) as *mut c_void };
                if unsafe { IsValidSid(sid_ptr) } == 0 {
                    return Err(DriverError::BinaryUnavailable(
                        "invalid SID inside Windows allow ACE".into(),
                    ));
                }
                let sid_len = unsafe { GetLengthSid(sid_ptr) } as usize;
                if sid_len == 0 || sid_offset.saturating_add(sid_len) > ace_size {
                    return Err(DriverError::BinaryUnavailable(
                        "Windows allow ACE SID extent exceeds AceSize".into(),
                    ));
                }
                let is_broad = unsafe {
                    IsWellKnownSid(sid_ptr, WinWorldSid) != 0
                        || IsWellKnownSid(sid_ptr, WinAuthenticatedUserSid) != 0
                        || IsWellKnownSid(sid_ptr, WinBuiltinUsersSid) != 0
                        || IsWellKnownSid(sid_ptr, WinAnonymousSid) != 0
                };
                if is_broad {
                    return Err(DriverError::BinaryUnavailable(format!(
                        "Windows path `{}` grants write/modify/delete/ACL rights to broad local principal",
                        path.display()
                    )));
                }
            }
            ACCESS_ALLOWED_OBJECT_ACE_TYPE_VAL | ACCESS_ALLOWED_CALLBACK_OBJECT_ACE_TYPE_VAL => {
                return Err(DriverError::BinaryUnavailable(format!(
                    "Windows path `{}` contains unsupported object-allow ACE type {}",
                    path.display(),
                    header.AceType
                )));
            }
            _ => {}
        }
    }
    Ok(())
}

/// Strictly verifies on Windows that `path` has a non-NULL DACL, is owned by the current user
/// (or `SYSTEM`/`Administrators`), and grants write/modify/delete/`FILE_DELETE_CHILD`/ACL rights
/// ONLY to the current user SID, `SYSTEM`, or `BUILTIN\Administrators` - rejecting ANY other
/// named local user or group SID (`P0.3`).
#[cfg(windows)]
pub fn verify_windows_owner_only_dacl(path: &Path) -> DriverResult<()> {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr::null_mut;
    use windows_sys::Win32::Foundation::{LocalFree, ERROR_INSUFFICIENT_BUFFER, ERROR_SUCCESS};
    use windows_sys::Win32::Security::Authorization::{GetNamedSecurityInfoW, SE_FILE_OBJECT};
    use windows_sys::Win32::Security::{
        AclSizeInformation, EqualSid, GetAce, GetAclInformation, GetLengthSid, GetTokenInformation,
        IsValidSid, IsWellKnownSid, TokenUser, WinBuiltinAdministratorsSid, WinLocalSystemSid,
        ACCESS_ALLOWED_ACE, ACE_HEADER, ACL, ACL_SIZE_INFORMATION, DACL_SECURITY_INFORMATION,
        OWNER_SECURITY_INFORMATION, TOKEN_QUERY, TOKEN_USER,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        DELETE, FILE_APPEND_DATA, FILE_DELETE_CHILD, FILE_WRITE_ATTRIBUTES, FILE_WRITE_DATA,
        FILE_WRITE_EA, WRITE_DAC, WRITE_OWNER,
    };
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    const ACCESS_ALLOWED_ACE_TYPE_VAL: u8 = 0;
    const ACCESS_ALLOWED_OBJECT_ACE_TYPE_VAL: u8 = 5;
    const ACCESS_ALLOWED_CALLBACK_ACE_TYPE_VAL: u8 = 9;
    const ACCESS_ALLOWED_CALLBACK_OBJECT_ACE_TYPE_VAL: u8 = 11;
    const INHERIT_ONLY_ACE_FLAG: u8 = 0x08;
    const GENERIC_WRITE_MASK: u32 = 0x4000_0000;
    const GENERIC_ALL_MASK: u32 = 0x1000_0000;
    const UNSAFE_WRITE_MASK: u32 = FILE_WRITE_DATA
        | FILE_APPEND_DATA
        | FILE_WRITE_EA
        | FILE_WRITE_ATTRIBUTES
        | FILE_DELETE_CHILD
        | DELETE
        | WRITE_DAC
        | WRITE_OWNER
        | GENERIC_WRITE_MASK
        | GENERIC_ALL_MASK;

    struct HandleGuard(windows_sys::Win32::Foundation::HANDLE);
    impl Drop for HandleGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    windows_sys::Win32::Foundation::CloseHandle(self.0);
                }
            }
        }
    }
    struct SdGuard(*mut c_void);
    impl Drop for SdGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    LocalFree(self.0);
                }
            }
        }
    }

    // Resolve current process user SID.
    let mut raw_token = null_mut();
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut raw_token) } == 0 {
        return Err(DriverError::VerificationFailed(format!(
            "OpenProcessToken failed verifying owner-only DACL: {}",
            std::io::Error::last_os_error()
        )));
    }
    let token = HandleGuard(raw_token);
    let mut needed: u32 = 0;
    let first = unsafe { GetTokenInformation(token.0, TokenUser, null_mut(), 0, &mut needed) };
    if first == 0 {
        let err = std::io::Error::last_os_error();
        if err.raw_os_error() != Some(ERROR_INSUFFICIENT_BUFFER as i32) || needed == 0 {
            return Err(DriverError::VerificationFailed(format!(
                "GetTokenInformation size probe failed: {err}"
            )));
        }
    }
    let words = (needed as usize).div_ceil(std::mem::size_of::<u64>());
    let mut aligned_buf = vec![0u64; words];
    if unsafe {
        GetTokenInformation(
            token.0,
            TokenUser,
            aligned_buf.as_mut_ptr().cast::<c_void>(),
            needed,
            &mut needed,
        )
    } == 0
    {
        return Err(DriverError::VerificationFailed(format!(
            "GetTokenInformation(TokenUser) failed: {}",
            std::io::Error::last_os_error()
        )));
    }
    let current_user_sid = unsafe { (*(aligned_buf.as_ptr().cast::<TOKEN_USER>())).User.Sid };
    if current_user_sid.is_null() || unsafe { IsValidSid(current_user_sid) } == 0 {
        return Err(DriverError::VerificationFailed(
            "current process TokenUser SID is invalid".into(),
        ));
    }

    let is_trusted_owner_or_admin = |sid_ptr: *mut c_void| -> bool {
        unsafe {
            EqualSid(sid_ptr, current_user_sid) != 0
                || IsWellKnownSid(sid_ptr, WinLocalSystemSid) != 0
                || IsWellKnownSid(sid_ptr, WinBuiltinAdministratorsSid) != 0
        }
    };

    let mut wide: Vec<u16> = path.as_os_str().encode_wide().collect();
    if wide.contains(&0) {
        return Err(DriverError::VerificationFailed(
            "Windows owner-only DACL check rejected path with embedded NUL".into(),
        ));
    }
    wide.push(0);

    let mut owner_sid: *mut c_void = null_mut();
    let mut dacl: *mut ACL = null_mut();
    let mut sd: *mut c_void = null_mut();
    let rc = unsafe {
        GetNamedSecurityInfoW(
            wide.as_ptr(),
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
            &mut owner_sid,
            null_mut(),
            &mut dacl,
            null_mut(),
            &mut sd,
        )
    };
    let _sd_guard = SdGuard(sd);
    if rc != ERROR_SUCCESS {
        return Err(DriverError::VerificationFailed(format!(
            "Windows owner-only DACL inspection failed for `{}` (error {rc})",
            path.display()
        )));
    }
    if owner_sid.is_null()
        || unsafe { IsValidSid(owner_sid) } == 0
        || !is_trusted_owner_or_admin(owner_sid)
    {
        return Err(DriverError::VerificationFailed(format!(
            "Windows path `{}` is not owned by current user/SYSTEM/Administrators",
            path.display()
        )));
    }
    if dacl.is_null() {
        return Err(DriverError::VerificationFailed(format!(
            "Windows path `{}` has NULL DACL (world-writable)",
            path.display()
        )));
    }

    let mut size_info: ACL_SIZE_INFORMATION = unsafe { std::mem::zeroed() };
    if unsafe {
        GetAclInformation(
            dacl as *const ACL,
            &mut size_info as *mut ACL_SIZE_INFORMATION as *mut c_void,
            std::mem::size_of::<ACL_SIZE_INFORMATION>() as u32,
            AclSizeInformation,
        )
    } == 0
    {
        return Err(DriverError::VerificationFailed(format!(
            "GetAclInformation failed for `{}`",
            path.display()
        )));
    }

    let sid_offset = std::mem::offset_of!(ACCESS_ALLOWED_ACE, SidStart);
    let min_allow_ace_bytes = sid_offset + 8;

    for idx in 0..size_info.AceCount {
        let mut ace_ptr: *mut c_void = null_mut();
        if unsafe { GetAce(dacl as *const ACL, idx, &mut ace_ptr) } == 0 || ace_ptr.is_null() {
            return Err(DriverError::VerificationFailed(format!(
                "GetAce failed inspecting Windows owner-only DACL for `{}`",
                path.display()
            )));
        }
        if (ace_ptr as usize) % std::mem::align_of::<ACE_HEADER>() != 0 {
            return Err(DriverError::VerificationFailed(
                "misaligned Windows ACE_HEADER pointer".into(),
            ));
        }
        let header = unsafe { &*(ace_ptr as *const ACE_HEADER) };
        let ace_size = header.AceSize as usize;
        if ace_size < std::mem::size_of::<ACE_HEADER>() {
            return Err(DriverError::VerificationFailed(
                "truncated Windows ACE_HEADER size".into(),
            ));
        }
        if (header.AceFlags & INHERIT_ONLY_ACE_FLAG) != 0 {
            continue;
        }
        match header.AceType {
            ACCESS_ALLOWED_ACE_TYPE_VAL | ACCESS_ALLOWED_CALLBACK_ACE_TYPE_VAL => {
                if (ace_ptr as usize) % std::mem::align_of::<ACCESS_ALLOWED_ACE>() != 0
                    || ace_size < min_allow_ace_bytes
                {
                    return Err(DriverError::VerificationFailed(
                        "malformed or misaligned Windows allow ACE".into(),
                    ));
                }
                let ace = unsafe { &*(ace_ptr as *const ACCESS_ALLOWED_ACE) };
                if (ace.Mask & UNSAFE_WRITE_MASK) == 0 {
                    continue;
                }
                let sid_ptr = unsafe { (ace_ptr as *const u8).add(sid_offset) as *mut c_void };
                if unsafe { IsValidSid(sid_ptr) } == 0 {
                    return Err(DriverError::VerificationFailed(
                        "invalid SID inside Windows allow ACE".into(),
                    ));
                }
                let sid_len = unsafe { GetLengthSid(sid_ptr) } as usize;
                if sid_len == 0 || sid_offset.saturating_add(sid_len) > ace_size {
                    return Err(DriverError::VerificationFailed(
                        "Windows allow ACE SID extent exceeds AceSize".into(),
                    ));
                }
                if !is_trusted_owner_or_admin(sid_ptr) {
                    return Err(DriverError::VerificationFailed(format!(
                        "Windows path `{}` grants write/delete-child/ACL rights to non-owner principal",
                        path.display()
                    )));
                }
            }
            ACCESS_ALLOWED_OBJECT_ACE_TYPE_VAL | ACCESS_ALLOWED_CALLBACK_OBJECT_ACE_TYPE_VAL => {
                return Err(DriverError::VerificationFailed(format!(
                    "Windows path `{}` contains unsupported object-allow ACE type {}",
                    path.display(),
                    header.AceType
                )));
            }
            _ => {}
        }
    }
    Ok(())
}

#[cfg(unix)]
extern "C" {
    #[link_name = "geteuid"]
    fn unix_geteuid() -> u32;
}

fn is_under_trusted_roots(canonical_target: &Path, roots: &[PathBuf]) -> bool {
    roots.iter().any(|root| canonical_target.starts_with(root))
}

/// Verifies the file starts with a valid host OS native executable header (`P0.1`, R3 P1 #2),
/// rejecting POSIX `#!` shell scripts, Windows launcher scripts, bare `MZ` stubs, and DLLs.
pub fn verify_native_executable_magic(path: &Path) -> DriverResult<()> {
    let mut file = std::fs::File::open(path).map_err(|err| {
        DriverError::BinaryUnavailable(format!(
            "unable to open executable `{}` for native header check: {err}",
            path.display()
        ))
    })?;

    #[cfg(windows)]
    {
        use std::io::{Seek, SeekFrom};
        const IMAGE_FILE_EXECUTABLE_IMAGE: u16 = 0x0002;
        const IMAGE_FILE_DLL: u16 = 0x2000;
        const MAX_PE_HEADER_OFFSET: u32 = 16 * 1024 * 1024;

        let mut dos = [0u8; 64];
        file.read_exact(&mut dos).map_err(|err| {
            DriverError::BinaryUnavailable(format!(
                "executable `{}` is too small for Windows DOS header: {err}",
                path.display()
            ))
        })?;
        if dos[0] != b'M' || dos[1] != b'Z' {
            return Err(DriverError::BinaryUnavailable(format!(
                "refusing non-PE executable/script `{}` (unexpected DOS header {:02x?})",
                path.display(),
                &dos[..4]
            )));
        }
        let e_lfanew = u32::from_le_bytes([dos[0x3C], dos[0x3D], dos[0x3E], dos[0x3F]]);
        if !(64..=MAX_PE_HEADER_OFFSET).contains(&e_lfanew) {
            return Err(DriverError::BinaryUnavailable(format!(
                "refusing invalid Windows PE `{}` (out-of-range e_lfanew={e_lfanew})",
                path.display()
            )));
        }
        file.seek(SeekFrom::Start(u64::from(e_lfanew)))
            .map_err(|err| {
                DriverError::BinaryUnavailable(format!(
                    "failed seeking to PE header in `{}`: {err}",
                    path.display()
                ))
            })?;
        let mut pe_coff = [0u8; 24];
        file.read_exact(&mut pe_coff).map_err(|err| {
            DriverError::BinaryUnavailable(format!(
                "executable `{}` truncated before PE/COFF header: {err}",
                path.display()
            ))
        })?;
        if &pe_coff[0..4] != b"PE\0\0" {
            return Err(DriverError::BinaryUnavailable(format!(
                "refusing non-PE file `{}` (missing PE\\0\\0 signature at offset {e_lfanew})",
                path.display()
            )));
        }
        let num_sections = u16::from_le_bytes([pe_coff[6], pe_coff[7]]);
        let size_of_optional_header = u16::from_le_bytes([pe_coff[20], pe_coff[21]]);
        let characteristics = u16::from_le_bytes([pe_coff[22], pe_coff[23]]);
        if (characteristics & IMAGE_FILE_EXECUTABLE_IMAGE) == 0
            || (characteristics & IMAGE_FILE_DLL) != 0
        {
            return Err(DriverError::BinaryUnavailable(format!(
                "refusing non-executable Windows PE image `{}` (COFF characteristics=0x{characteristics:04x})",
                path.display()
            )));
        }
        if size_of_optional_header < 24 {
            return Err(DriverError::BinaryUnavailable(format!(
                "refusing truncated Windows PE optional header in `{}` (size={size_of_optional_header})",
                path.display()
            )));
        }
        let mut opt_magic_bytes = [0u8; 2];
        file.read_exact(&mut opt_magic_bytes).map_err(|err| {
            DriverError::BinaryUnavailable(format!(
                "executable `{}` truncated before PE optional header magic: {err}",
                path.display()
            ))
        })?;
        let opt_magic = u16::from_le_bytes(opt_magic_bytes);
        if opt_magic != 0x010B && opt_magic != 0x020B {
            return Err(DriverError::BinaryUnavailable(format!(
                "refusing unsupported Windows PE optional header magic 0x{opt_magic:04x} in `{}`",
                path.display()
            )));
        }
        let file_len = file
            .metadata()
            .map_err(|err| {
                DriverError::BinaryUnavailable(format!(
                    "failed inspecting Windows PE file length for `{}`: {err}",
                    path.display()
                ))
            })?
            .len();
        let min_pe_end = u64::from(e_lfanew)
            .saturating_add(24)
            .saturating_add(u64::from(size_of_optional_header))
            .saturating_add(u64::from(num_sections).saturating_mul(40));
        if file_len < min_pe_end {
            return Err(DriverError::BinaryUnavailable(format!(
                "refusing truncated Windows PE image `{}` (len={file_len} < required={min_pe_end})",
                path.display()
            )));
        }
        Ok(())
    }

    #[cfg(not(windows))]
    {
        let mut magic = [0u8; 4];
        file.read_exact(&mut magic).map_err(|err| {
            DriverError::BinaryUnavailable(format!(
                "executable `{}` is too small or unreadable for native format check: {err}",
                path.display()
            ))
        })?;

        #[cfg(target_os = "linux")]
        let valid = magic == [0x7F, b'E', b'L', b'F'];
        #[cfg(target_os = "macos")]
        let valid = matches!(
            magic,
            [0xFE, 0xED, 0xFA, 0xCE]
                | [0xCE, 0xFA, 0xED, 0xFE]
                | [0xFE, 0xED, 0xFA, 0xCF]
                | [0xCF, 0xFA, 0xED, 0xFE]
                | [0xCA, 0xFE, 0xBA, 0xBE]
                | [0xBE, 0xBA, 0xFE, 0xCA]
        );
        #[cfg(not(any(target_os = "linux", target_os = "macos")))]
        let valid = &magic[..2] != b"#!";

        if !valid {
            return Err(DriverError::BinaryUnavailable(format!(
                "refusing non-native executable/script `{}` (unexpected header {:02x?})",
                path.display(),
                magic
            )));
        }
        Ok(())
    }
}

/// Shared validator for MCP / helper native executables (`#3`):
/// - Requires an existing absolute regular file.
/// - Rejects Windows script shims (`.cmd`, `.bat`, `.ps1`, etc.).
/// - Rejects symlink or Windows reparse-point components along the entire path AND leaf.
/// - Verifies native OS executable magic bytes (PE/ELF/Mach-O) and returns the canonical path.
pub fn validate_verified_native_binary(path: &Path) -> DriverResult<PathBuf> {
    if !path.is_absolute() || is_windows_script_shim(path) {
        return Err(DriverError::VerificationFailed(format!(
            "executable `{}` must be an absolute non-shim path",
            path.display()
        )));
    }
    acr_core::artifact_fs::reject_symlink_or_reparse_ancestors_existing(path).map_err(|err| {
        match err {
            acr_core::error::CoreError::NotFound(_) => DriverError::BinaryUnavailable(format!(
                "executable `{}` is missing or unreadable: {err}",
                path.display()
            )),
            other => DriverError::VerificationFailed(format!(
                "executable `{}` failed symlink/reparse ancestor check: {other}",
                path.display()
            )),
        }
    })?;
    let meta = std::fs::symlink_metadata(path).map_err(|err| {
        DriverError::BinaryUnavailable(format!(
            "executable `{}` is missing or unreadable: {err}",
            path.display()
        ))
    })?;
    if acr_core::artifact_fs::is_symlink_or_reparse(&meta) || !meta.is_file() {
        return Err(DriverError::VerificationFailed(format!(
            "executable `{}` must be a regular non-reparse file",
            path.display()
        )));
    }
    let canon = std::fs::canonicalize(path).map_err(|err| {
        DriverError::BinaryUnavailable(format!(
            "failed canonicalizing executable `{}`: {err}",
            path.display()
        ))
    })?;
    if is_windows_script_shim(&canon) {
        return Err(DriverError::VerificationFailed(format!(
            "canonical executable `{}` is a disallowed script shim",
            canon.display()
        )));
    }
    acr_core::artifact_fs::reject_symlink_or_reparse_ancestors_existing(&canon).map_err(|err| {
        DriverError::VerificationFailed(format!(
            "canonical executable `{}` failed symlink/reparse check: {err}",
            canon.display()
        ))
    })?;
    verify_native_executable_magic(&canon)?;
    Ok(canon)
}

/// Validates an explicit executable override with the EXACT same native-binary magic, no-shim,
/// and full SHA-256 verification applied to discovered binaries (`P0.1`).
pub fn validate_explicit_executable(
    path: &Path,
    require_trusted_root: bool,
) -> DriverResult<ResolvedBinary> {
    if !path.is_absolute() || !path.is_file() {
        return Err(DriverError::BinaryUnavailable(format!(
            "explicit executable `{}` must be an existing absolute file",
            path.display()
        )));
    }
    #[cfg(windows)]
    if is_windows_script_shim(path) {
        return Err(DriverError::BinaryUnavailable(format!(
            "refusing to execute Windows script shim `{}` directly",
            path.display()
        )));
    }
    let canonical_path = std::fs::canonicalize(path).map_err(|err| {
        DriverError::BinaryUnavailable(format!(
            "failed to canonicalize `{}`: {err}",
            path.display()
        ))
    })?;
    #[cfg(windows)]
    if is_windows_script_shim(&canonical_path) {
        return Err(DriverError::BinaryUnavailable(format!(
            "resolved canonical target `{}` is a Windows script shim",
            canonical_path.display()
        )));
    }
    if require_trusted_root {
        let roots = trusted_install_roots();
        if !is_under_trusted_roots(&canonical_path, &roots) {
            return Err(DriverError::BinaryUnavailable(format!(
                "executable target `{}` escapes approved OS install roots",
                canonical_path.display()
            )));
        }
    }
    // Always verify candidate path permissions / Windows DACL & symlink-free ancestry (`P0.1`).
    verify_candidate_path_permissions(&canonical_path)?;
    verify_native_executable_magic(&canonical_path)?;
    let sha256 = compute_file_sha256(&canonical_path)?;
    Ok(ResolvedBinary {
        path: canonical_path.clone(),
        canonical_path,
        sha256,
    })
}

/// Resolves the trusted native executable for `harness` strictly under approved install roots (`P0.1`).
pub fn discover_binary(
    harness: HarnessKind,
    extra_candidates: &[String],
) -> DriverResult<ResolvedBinary> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    let trusted_roots = trusted_install_roots();

    for raw in extra_candidates {
        if let Some(expanded) = expand_trusted_candidate(raw) {
            candidates.push(expanded);
        }
    }

    match harness {
        HarnessKind::Codex => {
            #[cfg(windows)]
            if let Some(codex_exe) = discover_windows_codex_exe() {
                candidates.push(codex_exe);
            }
            if let Some(found) = search_trusted_path("codex", &trusted_roots) {
                candidates.push(found);
            }
        }
        HarnessKind::ClaudeCode => {
            #[cfg(windows)]
            candidates.extend(discover_windows_claude_candidates());
            if let Some(found) = search_trusted_path("claude", &trusted_roots) {
                candidates.push(found);
            }
        }
        HarnessKind::Acp => {
            #[cfg(windows)]
            candidates.extend(discover_windows_agy_candidates());
            for bin in ["agy", "gemini", "opencode"] {
                if let Some(found) = search_trusted_path(bin, &trusted_roots) {
                    candidates.push(found);
                }
            }
        }
        HarnessKind::Byok => {
            return Err(DriverError::Unsupported(
                "BYOK driver uses direct HTTPS REST and has no local CLI binary".into(),
            ));
        }
    }

    resolve_candidates(candidates, Some(harness), name_for_harness(harness))
}

fn name_for_harness(harness: HarnessKind) -> &'static str {
    match harness {
        HarnessKind::Codex => "codex",
        HarnessKind::ClaudeCode => "claude",
        HarnessKind::Acp => "agy",
        HarnessKind::Byok => "",
    }
}

/// Resolves a specific ACP vendor binary strictly under trusted roots.
pub fn discover_acp_vendor_binary(vendor_binary: &str) -> DriverResult<ResolvedBinary> {
    let trusted_roots = trusted_install_roots();
    let mut candidates = Vec::new();
    if vendor_binary.eq_ignore_ascii_case("agy") {
        #[cfg(windows)]
        candidates.extend(discover_windows_agy_candidates());
    }
    if let Some(p) = expand_trusted_candidate(vendor_binary) {
        candidates.push(p);
    }
    if let Some(p) = search_trusted_path(vendor_binary, &trusted_roots) {
        candidates.push(p);
    }
    resolve_candidates(candidates, None, vendor_binary)
}

fn resolve_candidates(
    candidates: Vec<PathBuf>,
    shim_for: Option<HarnessKind>,
    name: &str,
) -> DriverResult<ResolvedBinary> {
    let mut rejected = None;
    for candidate in candidates
        .into_iter()
        .filter(|path| path.is_absolute() && path.is_file())
    {
        let path = shim_for
            .and_then(|harness| unwrap_windows_shim(&candidate, harness))
            .unwrap_or(candidate);
        match validate_explicit_executable(&path, true) {
            Ok(resolved) => return Ok(resolved),
            Err(error) => rejected = Some(error),
        }
    }
    if let Some(rejected) = rejected {
        return Err(rejected);
    }
    // Diagnose an executable outside trusted roots without resolving or running it.
    if env::var_os("PATH").is_some_and(|path| {
        env::split_paths(&path)
            .filter(|dir| dir.is_absolute())
            .take(512)
            .any(|dir| {
                if cfg!(windows) {
                    dir.join(format!("{name}.exe")).is_file()
                        || dir.join(format!("{name}.cmd")).is_file()
                } else {
                    dir.join(name).is_file()
                }
            })
    }) {
        return Err(DriverError::BinaryUnavailable(
            "CLI found outside verified install roots".into(),
        ));
    }
    Err(DriverError::HarnessNotFound)
}

fn expand_trusted_candidate(raw: &str) -> Option<PathBuf> {
    let mut expanded = raw.trim().to_string();
    if expanded.is_empty() {
        return None;
    }
    if let Ok(local) = env::var("LOCALAPPDATA") {
        expanded = expanded.replace("%LOCALAPPDATA%", &local);
    }
    if let Ok(profile) = env::var("USERPROFILE").or_else(|_| env::var("HOME")) {
        expanded = expanded.replace("%USERPROFILE%", &profile);
        if let Some(rest) = expanded
            .strip_prefix("~/")
            .or_else(|| expanded.strip_prefix("~\\"))
        {
            expanded = PathBuf::from(&profile)
                .join(rest)
                .to_string_lossy()
                .into_owned();
        }
    }
    let path = PathBuf::from(expanded);
    if path.is_absolute() {
        Some(path)
    } else {
        None
    }
}

/// Searches ONLY `PATH` directories that canonically reside within `trusted_roots` (`P0.1`).
pub fn search_trusted_path(name: &str, trusted_roots: &[PathBuf]) -> Option<PathBuf> {
    let path_var = env::var_os("PATH")?;
    let mut dirs: Vec<PathBuf> = env::split_paths(&path_var)
        .filter(|dir| dir.is_absolute() && !dir.as_os_str().is_empty())
        .filter(|dir| {
            std::fs::canonicalize(dir)
                .map(|c| is_under_trusted_roots(&c, trusted_roots))
                .unwrap_or(false)
        })
        .collect();

    if let Ok(profile) = env::var("USERPROFILE").or_else(|_| env::var("HOME")) {
        let local_bin = PathBuf::from(profile).join(".local").join("bin");
        if local_bin.is_absolute() && !dirs.iter().any(|d| d == &local_bin) {
            dirs.push(local_bin);
        }
    }

    for dir in dirs {
        #[cfg(windows)]
        {
            for ext in ["exe", "EXE"] {
                let candidate = if name.to_ascii_lowercase().ends_with(".exe") {
                    dir.join(name)
                } else {
                    dir.join(format!("{name}.{ext}"))
                };
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
        #[cfg(not(windows))]
        {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

fn unwrap_windows_shim(path: &Path, harness: HarnessKind) -> Option<PathBuf> {
    if !is_windows_script_shim(path) {
        return None;
    }
    match harness {
        HarnessKind::Codex => {
            #[cfg(windows)]
            {
                discover_windows_codex_exe()
            }
            #[cfg(not(windows))]
            {
                None
            }
        }
        HarnessKind::ClaudeCode => {
            let parent = path.parent()?;
            let relative_targets = [
                parent.join("node_modules/@anthropic-ai/claude-code/bin/claude.exe"),
                parent.join(
                    "../Packages/Anthropic.ClaudeCode_Microsoft.Winget.Source_8wekyb3d8bbwe/claude.exe",
                ),
            ];
            relative_targets.into_iter().find(|p| p.is_file())
        }
        _ => None,
    }
}

#[cfg(windows)]
fn discover_windows_codex_exe() -> Option<PathBuf> {
    let local_app_data = env::var_os("LOCALAPPDATA")?;
    let bin_root = PathBuf::from(local_app_data)
        .join("OpenAI")
        .join("Codex")
        .join("bin");
    let entries = std::fs::read_dir(bin_root).ok()?;
    let mut dirs: Vec<(std::time::SystemTime, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let dir = entry.path();
        let exe = dir.join("codex.exe");
        if exe.is_file() {
            let mtime = entry
                .metadata()
                .and_then(|m| m.modified())
                .unwrap_or(std::time::UNIX_EPOCH);
            dirs.push((mtime, exe));
        }
    }
    dirs.sort_by(|a, b| b.0.cmp(&a.0));
    dirs.into_iter().next().map(|(_, exe)| exe)
}

#[cfg(windows)]
fn discover_windows_claude_candidates() -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Ok(profile) = env::var("USERPROFILE") {
        out.push(
            PathBuf::from(&profile)
                .join(".local")
                .join("bin")
                .join("claude.exe"),
        );
    }
    if let Ok(local) = env::var("LOCALAPPDATA") {
        let claude_data = PathBuf::from(&local).join("Claude-Data");
        if let Ok(entries) = std::fs::read_dir(claude_data) {
            for entry in entries.flatten() {
                let cc_root = entry.path().join("claude-code");
                if let Ok(versions) = std::fs::read_dir(cc_root) {
                    for ver in versions.flatten() {
                        let direct = ver.path().join("claude.exe");
                        if direct.is_file() {
                            out.push(direct);
                        }
                        if let Ok(archs) = std::fs::read_dir(ver.path()) {
                            for arch in archs.flatten() {
                                let exe = arch.path().join("claude.exe");
                                if exe.is_file() {
                                    out.push(exe);
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    out
}

#[cfg(windows)]
fn discover_windows_agy_candidates() -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Ok(local) = env::var("LOCALAPPDATA") {
        out.push(
            PathBuf::from(&local)
                .join("Microsoft")
                .join("WinGet")
                .join("Packages")
                .join("Google.AntigravityCLI_Microsoft.Winget.Source_8wekyb3d8bbwe")
                .join("agy.exe"),
        );
        out.push(
            PathBuf::from(&local)
                .join("Microsoft")
                .join("WinGet")
                .join("Links")
                .join("agy.exe"),
        );
    }
    out
}

struct ProbeTempDirGuard(PathBuf);

impl Drop for ProbeTempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Probes a pre-verified native binary's `--version` under sanitized env, a private per-probe
/// temp `cwd`, strict `64 KiB` fail-closed overflow rejection, concurrent stdout draining,
/// post-probe SHA-256 identity recheck, and supervised process-tree termination on every error (`P0.1`).
pub async fn probe_cli_version(resolved: &ResolvedBinary) -> DriverResult<String> {
    use tokio::io::AsyncReadExt;

    let probe_dir = env::temp_dir().join(format!("acr-version-probe-{}", uuid::Uuid::new_v4()));
    {
        #[allow(unused_mut)]
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.create(&probe_dir).map_err(|err| {
            DriverError::Transport(format!(
                "failed creating private owner-only probe cwd: {err}"
            ))
        })?;
    }
    let _probe_dir_guard = ProbeTempDirGuard(probe_dir.clone());

    // Re-verify SHA-256 right before spawning `--version`.
    let pre_sha = compute_file_sha256(&resolved.canonical_path)?;
    if pre_sha != resolved.sha256 {
        return Err(DriverError::VerificationFailed(
            "executable SHA-256 mutated before version probe".into(),
        ));
    }

    let args = vec!["--version".to_string()];
    let mut proc = crate::process::spawn_supervised_stdio(
        "version-probe".to_string(),
        &resolved.canonical_path,
        &args,
        &probe_dir,
        4999,
        &std::collections::BTreeMap::new(),
    )?;

    drop(proc.stdin);
    let mut stdout = proc.stdout;
    let read_fut = async {
        let mut buf = Vec::with_capacity(256);
        let mut chunk = [0u8; 1024];
        loop {
            match stdout.read(&mut chunk).await {
                Ok(0) => return Ok(buf),
                Ok(n) => {
                    if buf.len().saturating_add(n) > MAX_VERSION_PROBE_BYTES {
                        return Err(DriverError::BinaryUnavailable(format!(
                            "version probe stdout exceeded hard cap of {MAX_VERSION_PROBE_BYTES} bytes"
                        )));
                    }
                    buf.extend_from_slice(&chunk[..n]);
                }
                Err(err) => {
                    return Err(DriverError::Transport(format!(
                        "failed reading --version stdout: {err}"
                    )));
                }
            }
        }
    };

    // Drain stdout AND await child exit concurrently inside the bounded timeout (`P0.1`).
    let res = tokio::time::timeout(std::time::Duration::from_secs(10), async {
        tokio::join!(read_fut, proc.child.wait_status())
    })
    .await;

    match res {
        Ok((Ok(bytes), status_ok)) => {
            let (stderr_raw, stderr_eof) =
                crate::process::join_and_snapshot_stderr(&proc.stderr_ring, &mut proc.stderr_task)
                    .await;
            let stderr_str = stderr_raw.trim().to_string();
            let stderr_truncated = proc.stderr_ring.was_truncated();
            let proof = proc
                .tree_guard
                .terminate_and_verify(&mut proc.child, None)
                .await;
            let stdout_str = String::from_utf8_lossy(&bytes).trim().to_string();
            if !status_ok {
                return Err(DriverError::BinaryUnavailable(format!(
                    "version probe exited unsuccessfully (tree_dead={})",
                    proof.verified_dead
                )));
            }
            // On Windows (Job Object containment), require verified probe teardown before trusting output (`P0.1`).
            #[cfg(windows)]
            if !proof.verified_dead {
                return Err(DriverError::VerificationFailed(
                    "version probe process tree did not confirm termination".into(),
                ));
            }
            // Reject truncated OR incomplete (non-EOF) stderr fallback when stdout is empty (`P0.1`).
            let banner = if !stdout_str.is_empty() {
                stdout_str
            } else if stderr_truncated || !stderr_eof {
                return Err(DriverError::BinaryUnavailable(
                    "version probe stderr was truncated or did not reach EOF".into(),
                ));
            } else {
                stderr_str
            };
            // Post-probe SHA-256 check to detect mid-probe binary swap.
            let post_sha = compute_file_sha256(&resolved.canonical_path)?;
            if post_sha != resolved.sha256 {
                return Err(DriverError::VerificationFailed(
                    "executable SHA-256 mutated during version probe".into(),
                ));
            }
            let _ = std::fs::remove_dir_all(&probe_dir);
            Ok(banner)
        }
        Ok((Err(read_err), _)) => {
            let proof = proc
                .tree_guard
                .terminate_and_verify(&mut proc.child, None)
                .await;
            let _ =
                crate::process::join_and_snapshot_stderr(&proc.stderr_ring, &mut proc.stderr_task)
                    .await;
            Err(DriverError::BinaryUnavailable(format!(
                "{read_err} (tree_dead={})",
                proof.verified_dead
            )))
        }
        Err(_) => {
            let proof = proc
                .tree_guard
                .terminate_and_verify(&mut proc.child, None)
                .await;
            proc.stderr_task.abort();
            Err(DriverError::Timeout(format!(
                "timed out probing CLI version (tree_dead={})",
                proof.verified_dead
            )))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_real_cli_version_banners_preserving_prerelease() {
        assert_eq!(
            SemVer::parse_from_banner("2.1.330 (Claude Code)"),
            Some(SemVer::new(2, 1, 330))
        );
        assert_eq!(
            SemVer::parse_from_banner("codex-cli 0.167.0-alpha.3.2"),
            Some(SemVer {
                major: 0,
                minor: 167,
                patch: 0,
                prerelease: Some("alpha.3.2".into()),
            })
        );
        assert_eq!(
            SemVer::parse_from_banner("1.5.15"),
            Some(SemVer::new(1, 5, 15))
        );
    }

    #[test]
    fn version_policy_fails_closed_on_drift_prerelease_and_schema_mismatch() {
        let policy = VersionPolicy {
            min_supported: SemVer::new(2, 1, 280),
            max_tested_minor: (2, 1),
            expected_schema_hash: "claude-v2.1.330".into(),
            allowed_prerelease_prefix: None,
        };
        assert!(matches!(
            policy.evaluate("2.1.330 (Claude Code)", "claude-v2.1.330"),
            SchemaCompatibility::Verified { .. }
        ));
        assert!(matches!(
            policy.evaluate("2.1.330-rc.1 (Claude Code)", "claude-v2.1.330"),
            SchemaCompatibility::ReadOnlyDrift { .. }
        ));
        assert!(matches!(
            policy.evaluate("2.9.0 (Claude Code)", "claude-v2.1.330"),
            SchemaCompatibility::ReadOnlyDrift { .. }
        ));
        assert!(matches!(
            policy.evaluate("9.9.9 (Claude Code)", "mutated"),
            SchemaCompatibility::Refused { .. }
        ));
    }

    #[test]
    fn rejects_relative_executable_candidates_and_detects_shims() {
        assert!(expand_trusted_candidate("./codex.exe").is_none());
        assert!(expand_trusted_candidate("codex.exe").is_none());
        assert!(is_windows_script_shim(Path::new(r"C:\bin\codex.cmd")));
        assert!(is_windows_script_shim(Path::new(r"C:\bin\claude.ps1")));
        assert!(!is_windows_script_shim(Path::new(r"C:\bin\codex.exe")));
    }
}
