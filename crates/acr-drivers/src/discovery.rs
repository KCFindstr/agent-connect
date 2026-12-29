//! Executable discovery, script-shim and relative-path rejection, semantic version parsing,
//! and bounded `--version` probing.
//!
//! Security invariants:
//! - Rejects Windows launcher script shims (`.cmd`, `.bat`, `.ps1`) on raw and canonical paths
//!   to prevent `cmd.exe` argument injection.
//! - Rejects repo-relative and non-absolute paths on explicit overrides and ignores relative
//!   `PATH` entries when searching for executables.
//! - Runs `--version` under sanitized env, temp `cwd`, 10 s timeout, process-tree containment,
//!   and a 64 KiB output cap.

use std::collections::BTreeMap;
use std::env;
use std::path::{Path, PathBuf};
use std::time::Duration;

use acr_core::domain::HarnessKind;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::protocol::{DriverError, DriverResult};

/// Maximum bytes read from `--version` stdout/stderr probes (`64 KiB`).
const MAX_VERSION_PROBE_BYTES: usize = 64 * 1024;

/// Parsed semantic version preserving optional prerelease identifier.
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

    /// Extracts the first `MAJOR.MINOR.PATCH[-PRERELEASE]` token from any CLI version string.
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

/// Discovered executable with its canonical realpath.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedBinary {
    pub path: PathBuf,
    pub canonical_path: PathBuf,
}

/// Minimum supported SemVer policy enforced before live handshake negotiation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VersionPolicy {
    pub min_supported: SemVer,
}

/// Verifies that the resolved executable's file stem matches the expected vendor binary name.
pub fn verify_vendor_artifact_identity(
    harness: HarnessKind,
    acp_vendor_hint: Option<&str>,
    resolved: &ResolvedBinary,
) -> DriverResult<()> {
    let stem = resolved
        .canonical_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("");
    match harness {
        HarnessKind::Codex => {
            if !stem.eq_ignore_ascii_case("codex") {
                return Err(DriverError::VerificationFailed(format!(
                    "resolved executable stem `{stem}` does not match expected vendor binary `codex`"
                )));
            }
        }
        HarnessKind::ClaudeCode => {
            if !stem.eq_ignore_ascii_case("claude") {
                return Err(DriverError::VerificationFailed(format!(
                    "resolved executable stem `{stem}` does not match expected vendor binary `claude`"
                )));
            }
        }
        HarnessKind::Acp => {
            let allowed: &[&str] = match acp_vendor_hint.filter(|h| !h.trim().is_empty()) {
                Some(hint) => {
                    if !stem.eq_ignore_ascii_case(hint) {
                        return Err(DriverError::VerificationFailed(format!(
                            "resolved executable stem `{stem}` does not match expected vendor binary `{hint}`"
                        )));
                    }
                    return Ok(());
                }
                None => &["agy", "gemini", "opencode"],
            };
            if !allowed.iter().any(|bin| stem.eq_ignore_ascii_case(bin)) {
                return Err(DriverError::VerificationFailed(format!(
                    "resolved executable stem `{stem}` does not match any supported ACP vendor binary ({})",
                    allowed.join(", ")
                )));
            }
        }
        HarnessKind::Grok => {
            if !stem.eq_ignore_ascii_case("grok") {
                return Err(DriverError::VerificationFailed(format!(
                    "resolved executable stem `{stem}` does not match expected vendor binary `grok`"
                )));
            }
        }
        HarnessKind::Byok => return Ok(()),
    }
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

/// Returns true if a path is a Windows launcher script shim (`.cmd`, `.bat`, `.ps1`).
pub fn is_windows_script_shim(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| matches!(ext.to_ascii_lowercase().as_str(), "cmd" | "bat" | "ps1"))
        .unwrap_or(false)
}

/// Validates an executable path: requires an existing absolute regular file and rejects Windows
/// script shims (`.cmd`, `.bat`, `.ps1`) on both the input path and its canonical target.
pub fn validate_executable(path: &Path) -> DriverResult<ResolvedBinary> {
    if !path.is_absolute() {
        return Err(DriverError::BinaryUnavailable(format!(
            "executable `{}` must be an absolute path",
            path.display()
        )));
    }
    if is_windows_script_shim(path) {
        return Err(DriverError::BinaryUnavailable(format!(
            "refusing to execute Windows script shim `{}` directly",
            path.display()
        )));
    }
    if !path.is_file() {
        return Err(DriverError::BinaryUnavailable(format!(
            "executable `{}` does not exist or is not a regular file",
            path.display()
        )));
    }
    let canonical_path = std::fs::canonicalize(path).map_err(|err| {
        DriverError::BinaryUnavailable(format!(
            "failed to canonicalize `{}`: {err}",
            path.display()
        ))
    })?;
    if is_windows_script_shim(&canonical_path) {
        return Err(DriverError::BinaryUnavailable(format!(
            "resolved canonical target `{}` is a Windows script shim",
            canonical_path.display()
        )));
    }
    if !canonical_path.is_file() {
        return Err(DriverError::BinaryUnavailable(format!(
            "canonical executable `{}` is not a regular file",
            canonical_path.display()
        )));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&canonical_path)
            .map_err(|err| {
                DriverError::BinaryUnavailable(format!(
                    "failed inspecting permissions for `{}`: {err}",
                    canonical_path.display()
                ))
            })?
            .permissions()
            .mode();
        if mode & 0o111 == 0 {
            return Err(DriverError::BinaryUnavailable(format!(
                "executable `{}` does not have execute permission bits set",
                canonical_path.display()
            )));
        }
    }
    Ok(ResolvedBinary {
        path: canonical_path.clone(),
        canonical_path,
    })
}

/// User-configurable discovery order and extra absolute search directories (`cli.discoveryOrder`,
/// `cli.searchDirs`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DiscoveryOptions {
    pub order: crate::runtime_settings::DiscoveryOrder,
    pub search_dirs: Vec<PathBuf>,
}

fn search_dirs_for_binary(dirs: &[PathBuf], name: &str) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for dir in dirs {
        if !dir.is_absolute() {
            continue;
        }
        #[cfg(windows)]
        {
            for ext in ["exe", "EXE"] {
                let candidate = if name.to_ascii_lowercase().ends_with(".exe") {
                    dir.join(name)
                } else {
                    dir.join(format!("{name}.{ext}"))
                };
                if candidate.is_file() {
                    out.push(candidate);
                    break;
                }
            }
        }
        #[cfg(not(windows))]
        {
            let candidate = dir.join(name);
            if candidate.is_file() {
                out.push(candidate);
            }
        }
    }
    out
}

fn order_discovered_candidates(
    order: crate::runtime_settings::DiscoveryOrder,
    search_dir_hits: Vec<PathBuf>,
    installer_hits: Vec<PathBuf>,
    path_hits: Vec<PathBuf>,
    default_ordered: Vec<PathBuf>,
) -> Vec<PathBuf> {
    use crate::runtime_settings::DiscoveryOrder;
    let mut out = search_dir_hits;
    match order {
        DiscoveryOrder::Default => out.extend(default_ordered),
        DiscoveryOrder::PathFirst => {
            out.extend(path_hits);
            out.extend(installer_hits);
        }
        DiscoveryOrder::InstallerFirst => {
            out.extend(installer_hits);
            out.extend(path_hits);
        }
        DiscoveryOrder::NewestFirst => {
            let mut combined = installer_hits;
            combined.extend(path_hits);
            out.extend(sort_codex_candidates_newest_first(combined));
        }
    }
    out
}

/// Resolves the executable for `harness` from known vendor install paths and absolute `PATH`
/// entries, rejecting relative paths and Windows script shims.
pub fn discover_binary(
    harness: HarnessKind,
    extra_candidates: &[String],
) -> DriverResult<ResolvedBinary> {
    discover_binary_with_options(harness, extra_candidates, &DiscoveryOptions::default())
}

pub fn discover_binary_with_options(
    harness: HarnessKind,
    extra_candidates: &[String],
    options: &DiscoveryOptions,
) -> DriverResult<ResolvedBinary> {
    let mut explicit_candidates: Vec<PathBuf> = Vec::new();

    for raw in extra_candidates {
        if let Some(expanded) = expand_candidate(raw) {
            explicit_candidates.push(expanded);
        }
    }

    let (search_dir_hits, installer_hits, path_hits, default_ordered) = match harness {
        HarnessKind::Codex => {
            let sd = search_dirs_for_binary(&options.search_dirs, "codex");
            let path_hits: Vec<PathBuf> = search_path("codex").into_iter().collect();
            #[cfg(windows)]
            let (installer_hits, default_ordered) = {
                let mut installer = discover_windows_codex_appx_exes();
                if let Some(local_app_data) = env::var_os("LOCALAPPDATA") {
                    let bin_root = PathBuf::from(local_app_data)
                        .join("OpenAI")
                        .join("Codex")
                        .join("bin");
                    let direct = bin_root.join("codex.exe");
                    if direct.is_file() {
                        installer.push(direct);
                    }
                    if let Ok(entries) = std::fs::read_dir(bin_root) {
                        for entry in entries.flatten() {
                            let exe = entry.path().join("codex.exe");
                            if exe.is_file() {
                                installer.push(exe);
                            }
                        }
                    }
                }
                let mut combined = installer.clone();
                combined.extend(path_hits.iter().cloned());
                (installer, sort_codex_candidates_newest_first(combined))
            };
            #[cfg(not(windows))]
            let (installer_hits, default_ordered) = (Vec::new(), path_hits.clone());
            (sd, installer_hits, path_hits, default_ordered)
        }
        HarnessKind::ClaudeCode => {
            let sd = search_dirs_for_binary(&options.search_dirs, "claude");
            #[cfg(windows)]
            let installer_hits = discover_windows_claude_candidates();
            #[cfg(not(windows))]
            let installer_hits = Vec::new();
            let path_hits: Vec<PathBuf> = search_path("claude").into_iter().collect();
            let mut default_ordered = installer_hits.clone();
            default_ordered.extend(path_hits.iter().cloned());
            (sd, installer_hits, path_hits, default_ordered)
        }
        HarnessKind::Acp => {
            let mut sd = Vec::new();
            for bin in ["agy", "gemini", "opencode"] {
                sd.extend(search_dirs_for_binary(&options.search_dirs, bin));
            }
            #[cfg(windows)]
            let installer_hits = discover_windows_agy_candidates();
            #[cfg(not(windows))]
            let installer_hits = Vec::new();
            let mut path_hits = Vec::new();
            for bin in ["agy", "gemini", "opencode"] {
                if let Some(found) = search_path(bin) {
                    path_hits.push(found);
                }
            }
            let mut default_ordered = installer_hits.clone();
            default_ordered.extend(path_hits.iter().cloned());
            (sd, installer_hits, path_hits, default_ordered)
        }
        HarnessKind::Grok => {
            let sd = search_dirs_for_binary(&options.search_dirs, "grok");
            let installer_hits = discover_grok_home_candidates();
            let path_hits: Vec<PathBuf> = search_path("grok").into_iter().collect();
            let mut default_ordered = path_hits.clone();
            default_ordered.extend(installer_hits.iter().cloned());
            (sd, installer_hits, path_hits, default_ordered)
        }
        HarnessKind::Byok => {
            return Err(DriverError::Unsupported(
                "BYOK driver uses direct HTTPS REST and has no local CLI binary".into(),
            ));
        }
    };

    explicit_candidates.extend(order_discovered_candidates(
        options.order,
        search_dir_hits,
        installer_hits,
        path_hits,
        default_ordered,
    ));

    resolve_candidates(explicit_candidates, Some(harness), name_for_harness(harness))
}

fn discover_grok_home_candidates() -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Some(home) = crate::home::os_home_dir() {
        #[cfg(windows)]
        {
            out.push(home.join(".grok").join("bin").join("grok.exe"));
        }
        #[cfg(not(windows))]
        {
            out.push(home.join(".grok").join("bin").join("grok"));
        }
    }
    out
}

fn name_for_harness(harness: HarnessKind) -> &'static str {
    match harness {
        HarnessKind::Codex => "codex",
        HarnessKind::ClaudeCode => "claude",
        HarnessKind::Acp => "agy",
        HarnessKind::Grok => "grok",
        HarnessKind::Byok => "",
    }
}

/// Resolves a specific ACP vendor binary from known vendor install paths and absolute `PATH` entries.
pub fn discover_acp_vendor_binary(vendor_binary: &str) -> DriverResult<ResolvedBinary> {
    discover_acp_vendor_binary_with_options(vendor_binary, &DiscoveryOptions::default())
}

pub fn discover_acp_vendor_binary_with_options(
    vendor_binary: &str,
    options: &DiscoveryOptions,
) -> DriverResult<ResolvedBinary> {
    let search_dir_hits = search_dirs_for_binary(&options.search_dirs, vendor_binary);
    let mut installer_hits = Vec::new();
    if vendor_binary.eq_ignore_ascii_case("agy") {
        #[cfg(windows)]
        installer_hits.extend(discover_windows_agy_candidates());
    }
    if vendor_binary.eq_ignore_ascii_case("grok") {
        installer_hits.extend(discover_grok_home_candidates());
    }
    let mut path_hits = Vec::new();
    if let Some(p) = expand_candidate(vendor_binary) {
        path_hits.push(p);
    }
    if let Some(p) = search_path(vendor_binary) {
        path_hits.push(p);
    }
    let mut default_ordered = Vec::new();
    if vendor_binary.eq_ignore_ascii_case("grok") {
        default_ordered.extend(path_hits.iter().cloned());
        default_ordered.extend(installer_hits.iter().cloned());
    } else {
        default_ordered.extend(installer_hits.iter().cloned());
        default_ordered.extend(path_hits.iter().cloned());
    }
    let candidates = order_discovered_candidates(
        options.order,
        search_dir_hits,
        installer_hits,
        path_hits,
        default_ordered,
    );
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
        match validate_executable(&path) {
            Ok(resolved) => return Ok(resolved),
            Err(error) => rejected = Some(error),
        }
    }
    if let Some(rejected) = rejected {
        return Err(rejected);
    }
    // Diagnose a Windows script shim on PATH when no direct `.exe` was found.
    #[cfg(windows)]
    if !name.is_empty()
        && env::var_os("PATH").is_some_and(|path| {
            env::split_paths(&path)
                .filter(|dir| dir.is_absolute())
                .take(512)
                .any(|dir| {
                    ["cmd", "bat", "ps1"]
                        .iter()
                        .any(|ext| dir.join(format!("{name}.{ext}")).is_file())
                })
        })
    {
        return Err(DriverError::BinaryUnavailable(format!(
            "refusing to execute Windows script shim for `{name}` from PATH"
        )));
    }
    let _ = name;
    Err(DriverError::HarnessNotFound)
}

fn expand_candidate(raw: &str) -> Option<PathBuf> {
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

/// Searches absolute `PATH` directories (plus `~/.local/bin`) for `name`, ignoring relative `PATH`
/// entries and never returning Windows `.cmd`/`.bat`/`.ps1` script shims.
pub fn search_path(name: &str) -> Option<PathBuf> {
    let mut dirs: Vec<PathBuf> = env::var_os("PATH")
        .map(|path_var| {
            env::split_paths(&path_var)
                .filter(|dir| dir.is_absolute() && !dir.as_os_str().is_empty())
                .collect()
        })
        .unwrap_or_default();

    if let Ok(profile) = env::var("USERPROFILE").or_else(|_| env::var("HOME")) {
        let home_path = PathBuf::from(profile);
        for extra in [
            home_path.join(".local").join("bin"),
            home_path.join(".cargo").join("bin"),
            home_path.join(".bun").join("bin"),
            home_path.join(".volta").join("bin"),
            home_path.join(".npm-global").join("bin"),
        ] {
            if extra.is_absolute() && !dirs.iter().any(|d| d == &extra) {
                dirs.push(extra);
            }
        }
    }
    // macOS GUI apps launched from Finder/Dock inherit a minimal PATH (`/usr/bin:/bin:...`)
    // that omits Homebrew and common user-installed CLI prefixes.
    #[cfg(target_os = "macos")]
    {
        for sys_dir in [PathBuf::from("/opt/homebrew/bin"), PathBuf::from("/usr/local/bin")] {
            if !dirs.iter().any(|d| d == &sys_dir) {
                dirs.push(sys_dir);
            }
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
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    if std::fs::metadata(&candidate)
                        .map(|m| m.permissions().mode() & 0o111 != 0)
                        .unwrap_or(false)
                    {
                        return Some(candidate);
                    }
                }
                #[cfg(not(unix))]
                {
                    return Some(candidate);
                }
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
                discover_windows_codex_candidates().into_iter().next()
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
fn discover_windows_codex_candidates() -> Vec<PathBuf> {
    let mut found = discover_windows_codex_appx_exes();
    if let Some(local_app_data) = env::var_os("LOCALAPPDATA") {
        let bin_root = PathBuf::from(local_app_data)
            .join("OpenAI")
            .join("Codex")
            .join("bin");
        let direct = bin_root.join("codex.exe");
        if direct.is_file() {
            found.push(direct);
        }
        if let Ok(entries) = std::fs::read_dir(bin_root) {
            for entry in entries.flatten() {
                let exe = entry.path().join("codex.exe");
                if exe.is_file() {
                    found.push(exe);
                }
            }
        }
    }
    if let Some(path_exe) = search_path("codex") {
        found.push(path_exe);
    }
    sort_codex_candidates_newest_first(found)
}

/// Discovers native `codex.exe` bundled inside the MSIX / Microsoft Store Codex Desktop package
/// (`OpenAI.Codex_*\\app\\resources\\codex.exe`) via the per-user AppModel registry key (no admin
/// privilege or subprocess required).
#[cfg(windows)]
fn discover_windows_codex_appx_exes() -> Vec<PathBuf> {
    use std::ffi::OsString;
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use windows_sys::Win32::Foundation::{ERROR_NO_MORE_ITEMS, ERROR_SUCCESS};
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegEnumKeyExW, RegGetValueW, RegOpenKeyExW, HKEY, HKEY_CURRENT_USER, KEY_READ,
        RRF_RT_REG_SZ,
    };

    const PACKAGES_KEY: &str = r"Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppModel\Repository\Packages";
    const VALUE_NAME: &str = "PackageRootFolder";
    const MAX_PACKAGES_SCAN: u32 = 4096;

    let key_wide: Vec<u16> = std::ffi::OsStr::new(PACKAGES_KEY)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let value_wide: Vec<u16> = std::ffi::OsStr::new(VALUE_NAME)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    let mut root_key: HKEY = std::ptr::null_mut();
    // SAFETY: `key_wide` is NUL-terminated UTF-16 and `root_key` is a valid out-pointer.
    let status = unsafe {
        RegOpenKeyExW(
            HKEY_CURRENT_USER,
            key_wide.as_ptr(),
            0,
            KEY_READ,
            &mut root_key,
        )
    };
    if status != ERROR_SUCCESS || root_key.is_null() {
        return Vec::new();
    }

    let mut out = Vec::new();
    let mut name_buf = vec![0u16; 512];
    for index in 0..MAX_PACKAGES_SCAN {
        let mut name_len = name_buf.len() as u32;
        // SAFETY: `root_key` is an open registry key and `name_buf` has capacity `name_len`.
        let enum_status = unsafe {
            RegEnumKeyExW(
                root_key,
                index,
                name_buf.as_mut_ptr(),
                &mut name_len,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
        };
        if enum_status == ERROR_NO_MORE_ITEMS {
            break;
        }
        if enum_status != ERROR_SUCCESS {
            continue;
        }
        let subkey_os = OsString::from_wide(&name_buf[..name_len as usize]);
        let subkey_str = subkey_os.to_string_lossy();
        if !subkey_str
            .get(..13)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("OpenAI.Codex_"))
        {
            continue;
        }

        let mut subkey_wide: Vec<u16> = name_buf[..name_len as usize].to_vec();
        subkey_wide.push(0);
        let mut data_bytes: u32 = 0;
        // SAFETY: Queries required byte size for `PackageRootFolder` under `root_key\subkey`.
        let size_status = unsafe {
            RegGetValueW(
                root_key,
                subkey_wide.as_ptr(),
                value_wide.as_ptr(),
                RRF_RT_REG_SZ,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                &mut data_bytes,
            )
        };
        if size_status != ERROR_SUCCESS || data_bytes < 2 || data_bytes > 32 * 1024 {
            continue;
        }
        let mut data_buf = vec![0u16; (data_bytes as usize).div_ceil(2)];
        let mut actual_bytes = (data_buf.len() * 2) as u32;
        // SAFETY: `data_buf` is sized to `actual_bytes` bytes for the UTF-16 registry string.
        let read_status = unsafe {
            RegGetValueW(
                root_key,
                subkey_wide.as_ptr(),
                value_wide.as_ptr(),
                RRF_RT_REG_SZ,
                std::ptr::null_mut(),
                data_buf.as_mut_ptr().cast(),
                &mut actual_bytes,
            )
        };
        if read_status != ERROR_SUCCESS {
            continue;
        }
        let used_u16 = (actual_bytes as usize / 2).min(data_buf.len());
        let trimmed = match data_buf[..used_u16].iter().position(|&ch| ch == 0) {
            Some(nul) => &data_buf[..nul],
            None => &data_buf[..used_u16],
        };
        if trimmed.is_empty() {
            continue;
        }
        let pkg_root = PathBuf::from(OsString::from_wide(trimmed));
        let exe = pkg_root.join("app").join("resources").join("codex.exe");
        if exe.is_file() {
            out.push(exe);
        }
    }

    // SAFETY: `root_key` was opened by `RegOpenKeyExW` above.
    unsafe {
        RegCloseKey(root_key);
    }
    out
}

fn sort_codex_candidates_newest_first(candidates: Vec<PathBuf>) -> Vec<PathBuf> {
    let mut ranked: Vec<(std::time::SystemTime, PathBuf)> = Vec::new();
    for path in candidates {
        if !path.is_file() {
            continue;
        }
        if ranked.iter().any(|(_, existing)| existing == &path) {
            continue;
        }
        let mtime = path
            .metadata()
            .and_then(|m| m.modified())
            .unwrap_or(std::time::UNIX_EPOCH);
        ranked.push((mtime, path));
    }
    ranked.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    ranked.into_iter().map(|(_, path)| path).collect()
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

async fn read_capped_probe_stream<R: tokio::io::AsyncRead + Unpin>(
    reader: Option<R>,
) -> DriverResult<Vec<u8>> {
    use tokio::io::AsyncReadExt;

    let Some(reader) = reader else {
        return Ok(Vec::new());
    };
    let mut buf = Vec::with_capacity(256);
    reader
        .take((MAX_VERSION_PROBE_BYTES + 1) as u64)
        .read_to_end(&mut buf)
        .await
        .map_err(|err| DriverError::Transport(format!("failed reading --version output: {err}")))?;
    if buf.len() > MAX_VERSION_PROBE_BYTES {
        return Err(DriverError::BinaryUnavailable(format!(
            "version probe output exceeded hard cap of {MAX_VERSION_PROBE_BYTES} bytes"
        )));
    }
    Ok(buf)
}

struct ProbeTreeGuard {
    #[cfg(windows)]
    job: crate::process::WindowsJobObject,
    #[cfg(unix)]
    pgid: i32,
}

impl ProbeTreeGuard {
    fn attach(
        #[cfg(windows)] job: crate::process::WindowsJobObject,
        child: &mut tokio::process::Child,
    ) -> DriverResult<Self> {
        #[cfg(windows)]
        {
            if let Some(handle) = child.raw_handle() {
                if let Err(err) = job.assign_process(handle) {
                    // A fast probe may exit before Job assignment; only fail if it is still live.
                    if !matches!(child.try_wait(), Ok(Some(_))) {
                        return Err(err);
                    }
                }
            }
            Ok(Self { job })
        }
        #[cfg(unix)]
        {
            let pgid = child
                .id()
                .and_then(|id| i32::try_from(id).ok())
                .filter(|&p| p > 0)
                .unwrap_or(0);
            Ok(Self { pgid })
        }
        #[cfg(not(any(windows, unix)))]
        {
            let _ = child;
            Ok(Self {})
        }
    }

    fn kill_tree(&mut self) {
        #[cfg(windows)]
        {
            let _ = self.job.terminate(1);
        }
        #[cfg(unix)]
        if self.pgid > 0 {
            let pgid = std::mem::replace(&mut self.pgid, 0);
            unsafe {
                libc::killpg(pgid, libc::SIGKILL);
            }
        }
    }

    fn disarm(&mut self) {
        #[cfg(unix)]
        {
            self.pgid = 0;
        }
    }
}

impl Drop for ProbeTreeGuard {
    fn drop(&mut self) {
        // Windows Job Object terminates its tree automatically via JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE.
        #[cfg(unix)]
        self.kill_tree();
    }
}

/// Probes a validated executable's `--version` using a bounded command with sanitized env,
/// temp `cwd`, 10-second timeout, process-tree containment, and capped 64 KiB stdout/stderr reads.
pub async fn probe_cli_version(resolved: &ResolvedBinary) -> DriverResult<String> {
    run_bounded_probe(
        &resolved.canonical_path,
        &["--version"],
        Duration::from_secs(10),
    )
    .await
}

async fn run_bounded_probe(
    executable: &Path,
    args: &[&str],
    timeout: Duration,
) -> DriverResult<String> {
    let mut command = tokio::process::Command::new(executable);
    command
        .args(args)
        .current_dir(env::temp_dir())
        .env_clear()
        .envs(crate::process::build_sanitized_env(0, &BTreeMap::new()))
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(unix)]
    {
        command.process_group(0);
    }

    #[cfg(windows)]
    let job = crate::process::WindowsJobObject::create_strict()?;
    let mut child = command.spawn().map_err(|err| {
        DriverError::BinaryUnavailable(format!(
            "failed spawning `{}` --version: {err}",
            executable.display()
        ))
    })?;
    let mut tree_guard = match ProbeTreeGuard::attach(
        #[cfg(windows)]
        job,
        &mut child,
    ) {
        Ok(guard) => guard,
        Err(err) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            return Err(err);
        }
    };

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let probed = tokio::time::timeout(timeout, async {
        let (stdout_bytes, stderr_bytes) = tokio::try_join!(
            read_capped_probe_stream(stdout),
            read_capped_probe_stream(stderr),
        )?;
        let status = child.wait().await.map_err(|err| {
            DriverError::Transport(format!("failed waiting on --version probe: {err}"))
        })?;
        Ok::<_, DriverError>((stdout_bytes, stderr_bytes, status))
    })
    .await;

    let (stdout_bytes, stderr_bytes, status) = match probed {
        Ok(Ok(parts)) => {
            tree_guard.disarm();
            parts
        }
        Ok(Err(err)) => {
            tree_guard.kill_tree();
            let _ = child.kill().await;
            let _ = child.wait().await;
            return Err(err);
        }
        Err(_) => {
            tree_guard.kill_tree();
            let _ = child.kill().await;
            let _ = child.wait().await;
            return Err(DriverError::Timeout("timed out probing CLI version".into()));
        }
    };
    drop(tree_guard);

    if !status.success() {
        return Err(DriverError::BinaryUnavailable(format!(
            "version probe exited with status {status}"
        )));
    }
    let stdout_str = String::from_utf8_lossy(&stdout_bytes).trim().to_string();
    if !stdout_str.is_empty() {
        Ok(stdout_str)
    } else {
        Ok(String::from_utf8_lossy(&stderr_bytes).trim().to_string())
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
    fn rejects_relative_executable_candidates_and_detects_shims() {
        assert!(expand_candidate("./codex.exe").is_none());
        assert!(expand_candidate("codex.exe").is_none());
        assert!(validate_executable(Path::new("./codex.exe")).is_err());
        assert!(validate_executable(Path::new("codex.exe")).is_err());
        assert!(is_windows_script_shim(Path::new(r"C:\bin\codex.cmd")));
        assert!(is_windows_script_shim(Path::new(r"C:\bin\claude.bat")));
        assert!(is_windows_script_shim(Path::new(r"C:\bin\claude.ps1")));
        assert!(!is_windows_script_shim(Path::new(r"C:\bin\codex.exe")));
    }

    #[test]
    fn validate_executable_rejects_script_shims_and_accepts_absolute_file() {
        let dir = env::temp_dir().join(format!("acr-disc-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let shim = dir.join("codex.cmd");
        std::fs::write(&shim, "@echo off\r\n").unwrap();
        assert!(validate_executable(&shim).is_err());

        let current = env::current_exe().unwrap();
        let resolved = validate_executable(&current).expect("current test binary should validate");
        assert_eq!(
            resolved.canonical_path,
            std::fs::canonicalize(&current).unwrap()
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn bounded_probe_captures_output_and_kills_child_tree_on_timeout() {
        #[cfg(windows)]
        let (shell, echo_args, hang_args): (&Path, &[&str], &[&str]) = (
            Path::new(r"C:\Windows\System32\cmd.exe"),
            &["/c", "echo", "1.2.3"],
            &["/c", "ping", "-n", "10", "127.0.0.1"],
        );
        #[cfg(unix)]
        let (shell, echo_args, hang_args): (&Path, &[&str], &[&str]) = (
            Path::new("/bin/sh"),
            &["-c", "echo 1.2.3"],
            &["-c", "sleep 10 & wait"],
        );

        let output = run_bounded_probe(shell, echo_args, Duration::from_secs(5))
            .await
            .expect("fast probe should succeed");
        assert_eq!(output, "1.2.3");

        let started = std::time::Instant::now();
        let err = run_bounded_probe(shell, hang_args, Duration::from_millis(250))
            .await
            .expect_err("hanging child tree must time out");
        assert!(
            matches!(err, DriverError::Timeout(_)),
            "unexpected: {err:?}"
        );
        assert!(
            started.elapsed() < Duration::from_secs(4),
            "process-tree kill should prevent waiting on orphaned grandchild"
        );
    }

    #[test]
    fn sort_codex_candidates_prefers_newest_existing_binary_and_deduplicates() {
        let dir = env::temp_dir().join(format!("acr-codex-sort-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let older = dir.join("old_codex.exe");
        let newer = dir.join("new_codex.exe");
        let missing = dir.join("missing_codex.exe");
        std::fs::write(&older, b"old").unwrap();
        std::thread::sleep(Duration::from_millis(30));
        std::fs::write(&newer, b"new").unwrap();

        let ranked = sort_codex_candidates_newest_first(vec![
            older.clone(),
            missing,
            newer.clone(),
            newer.clone(),
        ]);
        assert_eq!(ranked, vec![newer, older]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn discovery_options_respect_search_dirs_and_candidate_order() {
        use crate::runtime_settings::DiscoveryOrder;

        let dir = env::temp_dir().join(format!("acr-disc-order-{}", uuid::Uuid::new_v4()));
        let search_dir = dir.join("search");
        let installer_dir = dir.join("installer");
        let path_dir = dir.join("path");
        std::fs::create_dir_all(&search_dir).unwrap();
        std::fs::create_dir_all(&installer_dir).unwrap();
        std::fs::create_dir_all(&path_dir).unwrap();

        let search_bin = search_dir.join("codex.exe");
        let installer_bin = installer_dir.join("codex.exe");
        let path_bin = path_dir.join("codex.exe");
        std::fs::write(&search_bin, b"search").unwrap();
        std::thread::sleep(Duration::from_millis(25));
        std::fs::write(&installer_bin, b"installer").unwrap();
        std::thread::sleep(Duration::from_millis(25));
        std::fs::write(&path_bin, b"path").unwrap();

        let path_first = order_discovered_candidates(
            DiscoveryOrder::PathFirst,
            vec![search_bin.clone()],
            vec![installer_bin.clone()],
            vec![path_bin.clone()],
            vec![installer_bin.clone(), path_bin.clone()],
        );
        assert_eq!(
            path_first,
            vec![search_bin.clone(), path_bin.clone(), installer_bin.clone()]
        );

        let installer_first = order_discovered_candidates(
            DiscoveryOrder::InstallerFirst,
            vec![search_bin.clone()],
            vec![installer_bin.clone()],
            vec![path_bin.clone()],
            vec![path_bin.clone(), installer_bin.clone()],
        );
        assert_eq!(
            installer_first,
            vec![search_bin.clone(), installer_bin.clone(), path_bin.clone()]
        );

        let newest_first = order_discovered_candidates(
            DiscoveryOrder::NewestFirst,
            vec![search_bin.clone()],
            vec![installer_bin.clone()],
            vec![path_bin.clone()],
            vec![installer_bin.clone(), path_bin.clone()],
        );
        assert_eq!(
            newest_first,
            vec![search_bin, path_bin, installer_bin]
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}
