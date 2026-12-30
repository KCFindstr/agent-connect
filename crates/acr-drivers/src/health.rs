use std::future::Future;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime};

use acr_core::error::RejectionCode;
use acr_core::harness_health::{
    HarnessAuth, HarnessHealth, HarnessInstallState as State, HarnessModelOption,
    HarnessQuotaWindow,
};
use serde_json::Value;
use tokio::sync::Mutex;

use crate::discovery::{probe_cli_version, ResolvedBinary, SemVer, VersionPolicy};
use crate::manifest::DriverManifest;
use crate::protocol::{DriverError, DriverResult};

#[cfg(test)]
const PROBE_TIMEOUT: Duration = Duration::from_secs(18);
const DETAILS_TTL: Duration = Duration::from_secs(15);

#[derive(Clone, Default)]
pub(crate) struct ProbeDetails {
    pub smart_approval: acr_core::approval_modes::SmartApproval,
    pub windows_sandbox: Option<acr_core::approval_modes::WindowsSandbox>,
    pub auth: HarnessAuth,
    pub account_label: Option<String>,
    pub quota: Vec<HarnessQuotaWindow>,
    pub models: Vec<HarnessModelOption>,
    pub provider_usage: Option<acr_core::history::ProviderUsage>,
    pub acp_attachment_capabilities: acr_core::attachments::AcpAttachmentCapabilities,
}

#[derive(Clone)]
enum ProbeResult {
    Passed(ProbeDetails),
    SignedOut,
    Failed,
}

#[derive(Clone, PartialEq, Eq)]
struct BinaryCacheKey {
    canonical_path: PathBuf,
    modified: Option<SystemTime>,
    file_len: u64,
}

impl BinaryCacheKey {
    fn from_binary(binary: &ResolvedBinary) -> Option<Self> {
        let meta = std::fs::metadata(&binary.canonical_path).ok()?;
        Some(Self {
            canonical_path: binary.canonical_path.clone(),
            modified: meta.modified().ok(),
            file_len: meta.len(),
        })
    }
}

struct CachedProbe {
    key: BinaryCacheKey,
    version: String,
    checked: Instant,
    result: ProbeResult,
    qualified: bool,
    has_details: bool,
}

#[derive(Default)]
pub(crate) struct LiveProbeCache(Mutex<Option<CachedProbe>>);

impl LiveProbeCache {
    async fn discard_changed_identity(&self, binary: &ResolvedBinary, version: Option<&str>) {
        let key = BinaryCacheKey::from_binary(binary);
        let mut cache = self.0.lock().await;
        if cache.as_ref().is_some_and(|entry| {
            key.as_ref() != Some(&entry.key) || Some(entry.version.as_str()) != version
        }) {
            *cache = None;
        }
    }

    async fn recent_failure(&self, binary: &ResolvedBinary, banner: &str) -> Option<DriverError> {
        let key = BinaryCacheKey::from_binary(binary)?;
        let cache = self.0.lock().await;
        let entry = cache.as_ref().filter(|entry| {
            entry.key == key && entry.version == banner && entry.checked.elapsed() < DETAILS_TTL
        })?;
        match &entry.result {
            ProbeResult::Failed => {
                Some(DriverError::HarnessRejected(RejectionCode::HandshakeFailed))
            }
            ProbeResult::SignedOut => Some(DriverError::AuthRequired),
            ProbeResult::Passed(details) if details.auth == HarnessAuth::SignedOut => {
                Some(DriverError::AuthRequired)
            }
            _ => None,
        }
    }

    async fn check<F>(
        &self,
        binary: &ResolvedBinary,
        banner: &str,
        read_details: bool,
        probe_timeout: Duration,
        probe: impl FnOnce() -> F,
    ) -> (ProbeResult, bool)
    where
        F: Future<Output = DriverResult<ProbeDetails>>,
    {
        let mut cached = self.0.lock().await;
        let Some(key) = BinaryCacheKey::from_binary(binary) else {
            return (ProbeResult::Failed, false);
        };
        let matching = cached
            .as_ref()
            .filter(|entry| entry.key == key && entry.version == banner);
        if let Some(entry) = matching {
            let fresh_for_caller =
                entry.checked.elapsed() < DETAILS_TTL && (!read_details || entry.has_details);
            if fresh_for_caller || (!read_details && entry.qualified) {
                return (entry.result.clone(), entry.qualified);
            }
        }
        let result = match tokio::time::timeout(probe_timeout, probe()).await {
            Ok(Ok(details)) => ProbeResult::Passed(details),
            Ok(Err(DriverError::AuthRequired)) => ProbeResult::SignedOut,
            _ => ProbeResult::Failed,
        };
        let qualified = matches!(result, ProbeResult::Passed(_));
        *cached = Some(CachedProbe {
            key,
            version: banner.to_owned(),
            checked: Instant::now(),
            result: result.clone(),
            qualified,
            has_details: read_details,
        });
        (result, qualified)
    }
}

fn version_text(version: &SemVer) -> String {
    let mut text = format!("{}.{}.{}", version.major, version.minor, version.patch);
    if let Some(pre) = &version.prerelease {
        text.push('-');
        text.push_str(pre);
    }
    text
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum VersionRelation {
    Pinned,
    CompatiblePatch,
    Newer,
    Older,
    Unknown,
}

fn classify_version(
    policy: &VersionPolicy,
    manifest: &DriverManifest,
    banner: Option<&str>,
) -> VersionRelation {
    let Some(banner) = banner else {
        return VersionRelation::Unknown;
    };
    let Some(version) = SemVer::parse_from_banner(banner).filter(|value| {
        version_text(value).len() <= 64
            && value.prerelease.as_deref().is_none_or(|pre| {
                pre.split('.').all(|part| {
                    !part.is_empty() && part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
                })
            })
    }) else {
        return VersionRelation::Unknown;
    };
    let Some(pinned) = SemVer::parse_from_banner(&manifest.pinned_cli_version) else {
        return VersionRelation::Unknown;
    };
    if version < policy.min_supported
        || (version.cmp(&pinned).is_eq()
            && version.prerelease.is_some()
            && pinned.prerelease.is_none())
    {
        return VersionRelation::Older;
    }
    if version == pinned || version < pinned {
        return VersionRelation::Pinned;
    }
    if version.cmp(&pinned).is_eq() {
        if let (Some(current), Some(tested)) =
            (version.prerelease.as_deref(), pinned.prerelease.as_deref())
        {
            if prerelease_cmp(current, tested).is_lt() {
                return VersionRelation::Older;
            }
        }
    }
    if version.major == pinned.major && version.minor == pinned.minor && version.prerelease.is_none()
    {
        return VersionRelation::CompatiblePatch;
    }
    VersionRelation::Newer
}

fn cli_version_label(banner: Option<&str>) -> String {
    let Some(banner) = banner else {
        return "unknown".to_string();
    };
    if let Some(version) = SemVer::parse_from_banner(banner) {
        return version_text(&version);
    }
    let sanitized: String = banner
        .trim()
        .chars()
        .filter(|ch| !ch.is_control())
        .take(64)
        .collect();
    if sanitized.is_empty() {
        "unknown".to_string()
    } else {
        sanitized
    }
}

fn prerelease_cmp(current: &str, tested: &str) -> std::cmp::Ordering {
    use std::cmp::Ordering;
    for (first, second) in current.split('.').zip(tested.split('.')) {
        let ordering = match (first.parse::<u64>(), second.parse::<u64>()) {
            (Ok(a), Ok(b)) => a.cmp(&b),
            (Ok(_), Err(_)) => Ordering::Less,
            (Err(_), Ok(_)) => Ordering::Greater,
            (Err(_), Err(_)) => first.cmp(second),
        };
        if !ordering.is_eq() {
            return ordering;
        }
    }
    current.split('.').count().cmp(&tested.split('.').count())
}

pub(crate) struct HarnessProbe<'a> {
    pub manifest: &'a DriverManifest,
    pub policy: &'a VersionPolicy,
    pub cache: &'a LiveProbeCache,
    pub probe_timeout: Duration,
}

impl HarnessProbe<'_> {
    async fn version(&self, binary: &ResolvedBinary) -> DriverResult<String> {
        probe_cli_version(binary).await.map_err(|err| match err {
            DriverError::Protocol(_) | DriverError::VerificationFailed(_) => err,
            _ => DriverError::HarnessRejected(RejectionCode::InvalidCliVersion),
        })
    }

    pub async fn qualify<F>(
        &self,
        binary: &ResolvedBinary,
        probe: impl FnOnce() -> F,
    ) -> DriverResult<(String, String)>
    where
        F: Future<Output = DriverResult<ProbeDetails>>,
    {
        let banner_opt = self.version(binary).await.ok();
        let cache_banner = banner_opt.as_deref().unwrap_or("");
        self.cache
            .discard_changed_identity(binary, Some(cache_banner))
            .await;
        let relation = classify_version(self.policy, self.manifest, banner_opt.as_deref());
        if relation == VersionRelation::Pinned {
            if let Some(error) = self.cache.recent_failure(binary, cache_banner).await {
                return Err(error);
            }
        } else {
            // Version mismatches (older, newer, or unrecognized banners) are visual notices only:
            // always try the live protocol handshake instead of rejecting by version string.
            let (result, qualified) = self
                .cache
                .check(binary, cache_banner, false, self.probe_timeout, probe)
                .await;
            if matches!(result, ProbeResult::SignedOut)
                || matches!(result, ProbeResult::Passed(ref details) if details.auth == HarnessAuth::SignedOut)
            {
                return Err(DriverError::AuthRequired);
            }
            if !qualified {
                return Err(DriverError::HarnessRejected(RejectionCode::HandshakeFailed));
            }
        }
        Ok((
            cli_version_label(banner_opt.as_deref()),
            self.manifest.schema_hash.clone(),
        ))
    }

    pub async fn health<F>(
        &self,
        binary: DriverResult<ResolvedBinary>,
        probe: impl FnOnce(ResolvedBinary) -> F,
    ) -> HarnessHealth
    where
        F: Future<Output = DriverResult<ProbeDetails>>,
    {
        let mut health = HarnessHealth::new(self.manifest.harness, State::Blocked);
        health.tested_version = Some(self.manifest.pinned_cli_version.clone());
        health.minimum_version = Some(
            if (
                self.policy.min_supported.major,
                self.policy.min_supported.minor,
                self.policy.min_supported.patch,
            ) == SemVer::parse_from_banner(&self.manifest.pinned_cli_version)
                .map(|v| (v.major, v.minor, v.patch))
                .unwrap_or_default()
            {
                self.manifest.pinned_cli_version.clone()
            } else {
                version_text(&self.policy.min_supported)
            },
        );
        let binary = match binary {
            Ok(binary) => binary,
            Err(DriverError::HarnessNotFound) => {
                return finish(health, State::Missing, Some("NOT_FOUND"))
            }
            Err(_) => return finish(health, State::Blocked, Some("PATH_NOT_TRUSTED")),
        };
        health.display_path = Some(display_path(&binary.canonical_path));
        let banner_opt = self.version(&binary).await.ok();
        let cache_banner = banner_opt.as_deref().unwrap_or("");
        self.cache
            .discard_changed_identity(&binary, Some(cache_banner))
            .await;
        health.version = banner_opt.as_deref().and_then(|banner| {
            SemVer::parse_from_banner(banner).map(|_| {
                banner
                    .chars()
                    .filter(|ch| !ch.is_control())
                    .take(64)
                    .collect()
            })
        });
        let relation = classify_version(self.policy, self.manifest, banner_opt.as_deref());
        let (result, _) = self
            .cache
            .check(
                &binary,
                cache_banner,
                true,
                self.probe_timeout,
                || probe(binary.clone()),
            )
            .await;
        match result {
            ProbeResult::Passed(details) => {
                health.auth = details.auth;
                health.account_label = details.account_label;
                health.quota = details.quota;
                health.models = details.models;
                health.acp_attachment_capabilities = details.acp_attachment_capabilities;
                if matches!(
                    self.manifest.harness,
                    acr_core::domain::HarnessKind::Acp | acr_core::domain::HarnessKind::Grok
                ) {
                    health.attachment_support = health.acp_attachment_capabilities.support();
                }
                health.smart_approval = details.smart_approval;
                if let Some(status) = details.windows_sandbox {
                    health.windows_sandbox = status;
                }
                if health.auth == HarnessAuth::SignedOut {
                    finish(health, State::SignedOut, Some("HARNESS_SIGNED_OUT"))
                } else {
                    match relation {
                        VersionRelation::Pinned | VersionRelation::CompatiblePatch => {
                            finish(health, State::Ready, None)
                        }
                        VersionRelation::Newer => finish(health, State::UntestedVersion, None),
                        VersionRelation::Older => {
                            finish(health, State::Outdated, Some("BELOW_MINIMUM"))
                        }
                        VersionRelation::Unknown => {
                            finish(health, State::UntestedVersion, Some("INVALID_CLI_VERSION"))
                        }
                    }
                }
            }
            ProbeResult::SignedOut => {
                health.auth = HarnessAuth::SignedOut;
                finish(health, State::SignedOut, Some("HARNESS_SIGNED_OUT"))
            }
            ProbeResult::Failed => finish(health, State::HandshakeFailed, Some("HANDSHAKE_FAILED")),
        }
    }
}

fn finish(mut health: HarnessHealth, state: State, reason: Option<&str>) -> HarnessHealth {
    health.state = state;
    for model in &mut health.models {
        let is_acp = matches!(
            health.harness,
            acr_core::domain::HarnessKind::Acp | acr_core::domain::HarnessKind::Grok
        );
        let support = if is_acp {
            health.attachment_support.clone()
        } else {
            acr_core::attachments::attachment_support(health.harness, model.inputs.as_deref())
        };
        if model.is_default {
            // The provider capability uses its default model when one is identified.
            if !is_acp {
                health.attachment_support = support.clone();
            }
        }
        model.attachment_support = Some(support);
    }
    health.reason_code = reason.map(str::to_owned);
    health.checked_at = chrono::Utc::now();
    health
}

fn display_path(path: &Path) -> String {
    let text = path.to_string_lossy();
    let text = text.strip_prefix(r"\\?\").unwrap_or(&text);
    let home = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME"));
    if let Ok(home) = home {
        #[cfg(windows)]
        if let Some((prefix, rest)) = text.split_at_checked(home.len()) {
            if prefix.eq_ignore_ascii_case(&home)
                && (rest.is_empty() || rest.starts_with(['/', '\\']))
            {
                return format!("~{rest}")
                    .chars()
                    .filter(|ch| !ch.is_control())
                    .take(4096)
                    .collect();
            }
        }
        if let Ok(relative) = Path::new(text).strip_prefix(&home) {
            return Path::new("~")
                .join(relative)
                .to_string_lossy()
                .chars()
                .filter(|ch| !ch.is_control())
                .take(4096)
                .collect();
        }
    }
    text.chars()
        .filter(|ch| !ch.is_control())
        .take(4096)
        .collect()
}

pub(crate) struct ProbeWorkspace(pub PathBuf);

impl ProbeWorkspace {
    pub fn new() -> DriverResult<Self> {
        let dir = std::env::temp_dir().join(format!("acr-harness-probe-{}", uuid::Uuid::new_v4()));
        #[allow(unused_mut)]
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder
            .create(&dir)
            .map_err(|_| DriverError::Transport("cannot create probe directory".into()))?;
        Ok(Self(dir))
    }
}

impl Drop for ProbeWorkspace {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

pub(crate) struct ProbeTasks(pub [tokio::task::AbortHandle; 3]);

impl Drop for ProbeTasks {
    fn drop(&mut self) {
        for task in &self.0 {
            task.abort();
        }
    }
}

pub(crate) fn model_field(value: Option<&Value>, max: usize) -> Option<String> {
    let value = value?.as_str()?;
    (!value.trim().is_empty()
        && value.chars().count() <= max
        && !value.chars().any(char::is_control))
    .then(|| value.to_owned())
}

pub(crate) fn model_option(
    model: &Value,
    id_key: &str,
    label_key: &str,
    is_default: bool,
    efforts: Vec<String>,
) -> Option<HarnessModelOption> {
    let id = model_field(model.get(id_key), 160)?;
    let label = model_field(model.get(label_key), 160).unwrap_or_else(|| id.clone());
    Some(HarnessModelOption {
        quota_model_slug: None,
        attachment_support: None,
        smart_approval: None,
        id,
        label,
        is_default,
        efforts,
        efforts_unverified: false,
        default_effort: model_field(
            model
                .get("defaultReasoningEffort")
                .or_else(|| model.get("defaultEffort")),
            80,
        ),
        description: model_field(model.get("description"), 512),
        inputs: model
            .get("inputModalities")
            .and_then(Value::as_array)
            .map(|inputs| {
                use acr_core::harness_health::ModelInput;
                [
                    ("text", ModelInput::Text),
                    ("image", ModelInput::Image),
                    ("audio", ModelInput::Audio),
                    ("video", ModelInput::Video),
                    ("pdf", ModelInput::Pdf),
                ]
                .into_iter()
                .filter_map(|(name, input)| {
                    inputs
                        .iter()
                        .any(|value| value.as_str() == Some(name))
                        .then_some(input)
                })
                .collect()
            }),
    })
}

/// Vendors report a percentage that can pass 100 at a limit. NaN, infinite and negative values say
/// nothing and are dropped.
pub(crate) fn used_percent(value: f64) -> Option<f64> {
    (value.is_finite() && value >= 0.0).then(|| value.min(100.0))
}

pub(crate) fn plan_label(vendor: &str, plan: &str) -> Option<String> {
    let plan = match plan.to_ascii_lowercase().as_str() {
        "free" => "Free",
        "plus" => "Plus",
        "pro" => "Pro",
        "team" => "Team",
        "business" => "Business",
        "enterprise" => "Enterprise",
        "edu" => "Edu",
        "max" => "Max",
        "ultra" => "Ultra",
        _ => return None,
    };
    Some(format!("{vendor} {plan}"))
}

pub(crate) async fn read_probe_stdout(
    binary: &ResolvedBinary,
    cwd: &Path,
    args: &[&str],
    timeout: Duration,
) -> Option<Vec<u8>> {
    read_probe_stdout_with_env(binary, cwd, args, timeout, &std::collections::BTreeMap::new()).await
}

pub(crate) async fn read_probe_stdout_with_env(
    binary: &ResolvedBinary,
    cwd: &Path,
    args: &[&str],
    timeout: Duration,
    harness_env: &std::collections::BTreeMap<String, acr_core::ids::RedactedSecret>,
) -> Option<Vec<u8>> {
    read_probe_stdout_with_env_and_policy(
        binary,
        cwd,
        args,
        timeout,
        &Default::default(),
        harness_env,
        &crate::runtime_settings::ProcessEnvPolicy::default(),
    )
    .await
}

pub(crate) async fn read_probe_stdout_with_env_and_policy(
    binary: &ResolvedBinary,
    cwd: &Path,
    args: &[&str],
    timeout: Duration,
    env_allowlist: &std::collections::BTreeMap<String, acr_core::ids::RedactedSecret>,
    harness_env: &std::collections::BTreeMap<String, acr_core::ids::RedactedSecret>,
    policy: &crate::runtime_settings::ProcessEnvPolicy,
) -> Option<Vec<u8>> {
    use tokio::io::AsyncReadExt;
    const MAX_BYTES: u64 = 65536;
    let args = args.iter().map(|arg| (*arg).to_owned()).collect::<Vec<_>>();
    let mut process = crate::process::spawn_supervised_stdio_with_policy(
        "harness-status-probe".into(),
        &binary.canonical_path,
        &args,
        cwd,
        4993,
        env_allowlist,
        harness_env,
        policy,
    )
    .ok()?;
    let _stderr = crate::transport::AbortOnDrop::new(process.stderr_task);
    drop(process.stdin);
    let mut bytes = Vec::new();
    let mut stdout = process.stdout.take(MAX_BYTES + 1);
    let read = tokio::time::timeout(timeout, stdout.read_to_end(&mut bytes)).await;
    let proof = process
        .tree_guard
        .terminate_and_verify(&mut process.child, None)
        .await;
    if cfg!(windows) && !proof.verified_dead {
        return None;
    }
    let size = read.ok()?.ok()?;
    if size as u64 > MAX_BYTES {
        return None;
    }
    Some(bytes)
}

/// Runs a supervised short-lived CLI probe with process-tree containment and bounded stdout +
/// redacted stderr capture, terminating the entire process tree on completion or timeout.
pub async fn read_probe_combined_output(
    binary: &ResolvedBinary,
    args: &[&str],
    timeout: Duration,
) -> Option<String> {
    read_probe_combined_output_with_env(
        binary,
        args,
        timeout,
        &Default::default(),
        &Default::default(),
        &crate::runtime_settings::ProcessEnvPolicy::default(),
    )
    .await
}

pub async fn read_probe_combined_output_with_env(
    binary: &ResolvedBinary,
    args: &[&str],
    timeout: Duration,
    env_allowlist: &std::collections::BTreeMap<String, acr_core::ids::RedactedSecret>,
    harness_env: &std::collections::BTreeMap<String, acr_core::ids::RedactedSecret>,
    policy: &crate::runtime_settings::ProcessEnvPolicy,
) -> Option<String> {
    use tokio::io::AsyncReadExt;
    const MAX_BYTES: u64 = 65536;
    let probe_dir = ProbeWorkspace::new().ok()?;
    let args = args.iter().map(|arg| (*arg).to_owned()).collect::<Vec<_>>();
    let mut process = crate::process::spawn_supervised_stdio_with_policy(
        "harness-status-probe".into(),
        &binary.canonical_path,
        &args,
        &probe_dir.0,
        4993,
        env_allowlist,
        harness_env,
        policy,
    )
    .ok()?;
    let stderr_ring = process.stderr_ring.clone();
    let mut stderr_task = crate::transport::AbortOnDrop::new(process.stderr_task);
    drop(process.stdin);
    let mut bytes = Vec::new();
    let mut stdout = process.stdout.take(MAX_BYTES + 1);
    let read = tokio::time::timeout(timeout, stdout.read_to_end(&mut bytes)).await;
    let proof = process
        .tree_guard
        .terminate_and_verify(&mut process.child, None)
        .await;
    stderr_task
        .join_or_abort_bounded(Duration::from_millis(200), Duration::from_millis(50))
        .await;
    if cfg!(windows) && !proof.verified_dead {
        return None;
    }
    let size = read.ok()?.ok()?;
    if size as u64 > MAX_BYTES {
        return None;
    }
    let stdout_text = String::from_utf8_lossy(&bytes);
    let stderr_text = stderr_ring.snapshot_redacted();
    Some(format!("{stdout_text}\n{stderr_text}"))
}

pub(crate) async fn read_probe_json_timeout(
    binary: &ResolvedBinary,
    cwd: &Path,
    args: &[&str],
    timeout: Duration,
) -> Option<Value> {
    let bytes = read_probe_stdout(binary, cwd, args, timeout).await?;
    serde_json::from_slice(&bytes).ok()
}

pub(crate) async fn read_probe_json_with_env_and_policy(
    binary: &ResolvedBinary,
    cwd: &Path,
    args: &[&str],
    timeout: Duration,
    env_allowlist: &std::collections::BTreeMap<String, acr_core::ids::RedactedSecret>,
    harness_env: &std::collections::BTreeMap<String, acr_core::ids::RedactedSecret>,
    policy: &crate::runtime_settings::ProcessEnvPolicy,
) -> Option<Value> {
    let bytes = read_probe_stdout_with_env_and_policy(
        binary,
        cwd,
        args,
        timeout,
        env_allowlist,
        harness_env,
        policy,
    )
    .await?;
    serde_json::from_slice(&bytes).ok()
}

#[cfg(test)]
pub(crate) async fn read_probe_json(
    binary: &ResolvedBinary,
    cwd: &Path,
    args: &[&str],
) -> Option<Value> {
    read_probe_json_timeout(binary, cwd, args, Duration::from_secs(5)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn used_percent_drops_impossible_values_and_keeps_an_overrun_at_the_limit() {
        assert_eq!(used_percent(0.0), Some(0.0));
        assert_eq!(used_percent(99.5), Some(99.5));
        assert_eq!(used_percent(100.4), Some(100.0));
        for value in [-0.1, f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
            assert_eq!(used_percent(value), None);
        }
    }

    #[test]
    fn version_between_minimum_and_pinned_counts_as_tested() {
        use crate::{claude::ClaudeCodeDriver, AgentDriver};
        let driver = ClaudeCodeDriver::new();
        let policy = VersionPolicy {
            min_supported: SemVer::new(2, 1, 340),
        };
        assert_eq!(
            classify_version(&policy, driver.manifest(), Some("2.1.339 (Claude Code)")),
            VersionRelation::Older
        );
        assert_eq!(
            classify_version(&policy, driver.manifest(), Some("2.1.340 (Claude Code)")),
            VersionRelation::Pinned
        );
        assert_eq!(
            classify_version(&policy, driver.manifest(), Some("2.1.346 (Claude Code)")),
            VersionRelation::Pinned
        );
        assert_eq!(
            classify_version(&policy, driver.manifest(), Some("2.1.347 (Claude Code)")),
            VersionRelation::CompatiblePatch
        );
        assert_eq!(
            classify_version(&policy, driver.manifest(), Some("2.2.0 (Claude Code)")),
            VersionRelation::Newer
        );
    }

    #[tokio::test]
    async fn native_fixture_maps_all_health_states_and_keys_handshake_cache() {
        use crate::{codex::CodexDriver, AgentDriver};
        let scratch = ProbeWorkspace::new().unwrap();
        let source = scratch.0.join("fixture.rs");
        let executable = scratch.0.join(if cfg!(windows) {
            "fixture.exe"
        } else {
            "fixture"
        });
        std::fs::write(&source, r#"
            fn main() {
                let exe = std::env::current_exe().unwrap();
                let path = exe.with_extension(if std::env::args().nth(1).as_deref() == Some("--version") {
                    "version"
                } else {
                    "status"
                });
                print!("{}", std::fs::read_to_string(path).unwrap());
            }
        "#).unwrap();
        assert!(std::process::Command::new("rustc")
            .args([source.as_os_str(), "-o".as_ref(), executable.as_os_str()])
            .status()
            .unwrap()
            .success());
        let version = executable.with_extension("version");
        let status = executable.with_extension("status");
        let binary = ResolvedBinary {
            path: executable.clone(),
            canonical_path: executable.clone(),
        };
        let driver = CodexDriver::new();
        let policy = VersionPolicy {
            min_supported: SemVer::new(0, 167, 0),
        };
        let cache = LiveProbeCache::default();
        let probe = HarnessProbe {
            manifest: driver.manifest(),
            policy: &policy,
            cache: &cache,
            probe_timeout: PROBE_TIMEOUT,
        };
        let cwd = &scratch.0;
        let live = |binary: ResolvedBinary| async move {
            match read_probe_json(&binary, cwd, &["handshake"])
                .await
                .as_ref()
                .and_then(|value| value.get("auth"))
                .and_then(Value::as_str)
            {
                Some("signed_in") => Ok(ProbeDetails {
                    auth: HarnessAuth::SignedIn,
                    ..Default::default()
                }),
                Some("signed_out") => Err(DriverError::AuthRequired),
                _ => Err(DriverError::Protocol(
                    "fixture returned invalid shape".into(),
                )),
            }
        };
        for (banner, reply, state, reason) in [
            (
                "codex-cli 0.180.0-alpha.5.1",
                r#"{"auth":"signed_in"}"#,
                State::Ready,
                None,
            ),
            (
                "codex-cli 0.180.0",
                r#"{"auth":"signed_in"}"#,
                State::Ready,
                None,
            ),
            (
                "codex-cli 0.181.0",
                r#"{"auth":"signed_in"}"#,
                State::UntestedVersion,
                None,
            ),
            (
                "codex-cli 0.182.0",
                r#"{"auth":"signed_out"}"#,
                State::SignedOut,
                Some("HARNESS_SIGNED_OUT"),
            ),
            (
                "codex-cli 0.166.9",
                r#"{"auth":"signed_in"}"#,
                State::Outdated,
                Some("BELOW_MINIMUM"),
            ),
            (
                "not-a-version",
                r#"{"auth":"signed_in"}"#,
                State::UntestedVersion,
                Some("INVALID_CLI_VERSION"),
            ),
            (
                "codex-cli 0.166.0",
                r#"{"changed":true}"#,
                State::HandshakeFailed,
                Some("HANDSHAKE_FAILED"),
            ),
            (
                "codex-cli 0.183.0",
                r#"{"changed":true}"#,
                State::HandshakeFailed,
                Some("HANDSHAKE_FAILED"),
            ),
        ] {
            std::fs::write(&version, banner).unwrap();
            std::fs::write(&status, reply).unwrap();
            let health = probe.health(Ok(binary.clone()), live).await;
            assert_eq!(health.state, state, "{banner}");
            assert_eq!(health.reason_code.as_deref(), reason);
        }
        // Older and unrecognized version banners still qualify when the live handshake passes.
        for banner in ["codex-cli 0.166.0", "not-a-version"] {
            std::fs::write(&version, banner).unwrap();
            std::fs::write(&status, r#"{"auth":"signed_in"}"#).unwrap();
            assert!(
                probe
                    .qualify(&binary, || live(binary.clone()))
                    .await
                    .is_ok(),
                "{banner} should qualify when handshake passes"
            );
        }
        assert_eq!(
            probe
                .health(Err(DriverError::HarnessNotFound), live)
                .await
                .state,
            State::Missing
        );
        let blocked = probe
            .health(Err(DriverError::BinaryUnavailable("shim".into())), live)
            .await;
        assert_eq!(blocked.state, State::Blocked);
        assert_eq!(blocked.reason_code.as_deref(), Some("PATH_NOT_TRUSTED"));

        // Must be newer than `CODEX_PINNED_VERSION`: pinned-or-older banners skip the live
        // handshake, so only a newer banner exercises the identity-keyed handshake cache.
        std::fs::write(&version, "codex-cli 0.181.0").unwrap();
        std::fs::write(&status, r#"{"auth":"signed_in"}"#).unwrap();
        assert!(probe
            .qualify(&binary, || live(binary.clone()))
            .await
            .is_ok());
        std::fs::write(&status, r#"{"changed":true}"#).unwrap();
        assert!(probe
            .qualify(&binary, || async { panic!("cached live handshake reran") })
            .await
            .is_ok());
        let mut bytes = std::fs::read(&executable).unwrap();
        bytes.push(0);
        std::fs::write(&executable, bytes).unwrap();
        assert!(matches!(
            probe.qualify(&binary, || live(binary.clone())).await,
            Err(DriverError::HarnessRejected(RejectionCode::HandshakeFailed))
        ));

        for file in [
            source,
            executable,
            version,
            status,
            scratch.0.join("fixture.pdb"),
        ] {
            let _ = std::fs::remove_file(file);
        }
    }

    #[tokio::test]
    async fn qualify_cache_does_not_poison_health_details_probe() {
        let scratch = ProbeWorkspace::new().unwrap();
        let file = scratch.0.join("fake-bin");
        std::fs::write(&file, b"bin").unwrap();
        let binary = ResolvedBinary {
            path: file.clone(),
            canonical_path: file.clone(),
        };
        let cache = LiveProbeCache::default();
        let runs = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));

        // 1. qualify() populates the cache without usage/quota details (`read_details = false`).
        let runs_q = runs.clone();
        let (res_q, qualified) = cache
            .check(&binary, "1.5.30", false, Duration::from_secs(15), move || {
                runs_q.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                async { Ok(ProbeDetails::default()) }
            })
            .await;
        assert!(qualified);
        assert!(matches!(res_q, ProbeResult::Passed(ref d) if d.quota.is_empty()));
        assert_eq!(runs.load(std::sync::atomic::Ordering::SeqCst), 1);

        // 2. Immediate health() (`read_details = true`) MUST NOT reuse the quota-less qualify cache.
        let runs_h1 = runs.clone();
        let (res_h1, _) = cache
            .check(&binary, "1.5.30", true, Duration::from_secs(15), move || {
                runs_h1.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                async {
                    let mut details = ProbeDetails::default();
                    details.quota.push(HarnessQuotaWindow {
                        label: "gemini-5h".into(),
                        used_percent: Some(12.5),
                        window_minutes: Some(300),
                        resets_at: None,
                        gate: Default::default(),
                    });
                    Ok(details)
                }
            })
            .await;
        assert_eq!(runs.load(std::sync::atomic::Ordering::SeqCst), 2);
        assert!(matches!(res_h1, ProbeResult::Passed(ref d) if d.quota.len() == 1));

        // 3. Subsequent health() within DETAILS_TTL reuses the populated details cache.
        let runs_h2 = runs.clone();
        let (res_h2, _) = cache
            .check(&binary, "1.5.30", true, Duration::from_secs(15), move || {
                runs_h2.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                async { panic!("details cache should have been reused") }
            })
            .await;
        assert_eq!(runs.load(std::sync::atomic::Ordering::SeqCst), 2);
        assert!(matches!(res_h2, ProbeResult::Passed(ref d) if d.quota.len() == 1));

        let _ = std::fs::remove_file(file);
    }
}
