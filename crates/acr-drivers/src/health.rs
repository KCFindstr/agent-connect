use std::future::Future;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use acr_core::error::RejectionCode;
use acr_core::harness_health::{
    HarnessAuth, HarnessHealth, HarnessInstallState as State, HarnessModelOption,
    HarnessQuotaWindow,
};
use serde_json::Value;
use tokio::sync::Mutex;

use crate::discovery::{
    compute_file_sha256, probe_cli_version, ResolvedBinary, SemVer, VersionPolicy,
};
use crate::manifest::{DriverManifest, SchemaCompatibility};
use crate::protocol::{DriverError, DriverResult};

const PROBE_TIMEOUT: Duration = Duration::from_secs(12);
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

struct CachedProbe {
    sha256: String,
    version: String,
    checked: Instant,
    result: ProbeResult,
    qualified: bool,
}

#[derive(Default)]
pub(crate) struct LiveProbeCache(Mutex<Option<CachedProbe>>);

impl LiveProbeCache {
    async fn discard_changed_identity(&self, binary: &ResolvedBinary, version: Option<&str>) {
        let mut cache = self.0.lock().await;
        if cache.as_ref().is_some_and(|entry| {
            entry.sha256 != binary.sha256 || Some(entry.version.as_str()) != version
        }) {
            *cache = None;
        }
    }

    async fn recent_failure(&self, binary: &ResolvedBinary, banner: &str) -> Option<DriverError> {
        let cache = self.0.lock().await;
        let entry = cache.as_ref().filter(|entry| {
            entry.sha256 == binary.sha256
                && entry.version == banner
                && entry.checked.elapsed() < DETAILS_TTL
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
        probe: impl FnOnce() -> F,
    ) -> (ProbeResult, bool)
    where
        F: Future<Output = DriverResult<ProbeDetails>>,
    {
        let mut cached = self.0.lock().await;
        let matching = cached
            .as_ref()
            .filter(|entry| entry.sha256 == binary.sha256 && entry.version == banner);
        if let Some(entry) = matching {
            if entry.checked.elapsed() < DETAILS_TTL || (!read_details && entry.qualified) {
                return (entry.result.clone(), entry.qualified);
            }
        }
        let result = if compute_file_sha256(&binary.canonical_path).ok().as_deref()
            == Some(binary.sha256.as_str())
        {
            match tokio::time::timeout(PROBE_TIMEOUT, probe()).await {
                Ok(Ok(details)) => ProbeResult::Passed(details),
                Ok(Err(DriverError::AuthRequired)) => ProbeResult::SignedOut,
                _ => ProbeResult::Failed,
            }
        } else {
            ProbeResult::Failed
        };
        let unchanged = compute_file_sha256(&binary.canonical_path).ok().as_deref()
            == Some(binary.sha256.as_str());
        let (result, qualified) = if unchanged {
            let passed = matches!(result, ProbeResult::Passed(_));
            (result, passed)
        } else {
            (ProbeResult::Failed, false)
        };
        *cached = Some(CachedProbe {
            sha256: binary.sha256.clone(),
            version: banner.to_owned(),
            checked: Instant::now(),
            result: result.clone(),
            qualified,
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

#[derive(Clone, Copy, PartialEq, Eq)]
enum VersionAdmission {
    Pinned,
    NeedsHandshake,
}

fn version_admission(
    policy: &VersionPolicy,
    manifest: &DriverManifest,
    banner: &str,
    observed_schema: &str,
) -> Result<VersionAdmission, RejectionCode> {
    let version = SemVer::parse_from_banner(banner)
        .filter(|value| {
            version_text(value).len() <= 64
                && value.prerelease.as_deref().is_none_or(|pre| {
                    pre.split('.').all(|part| {
                        !part.is_empty()
                            && part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
                    })
                })
        })
        .ok_or(RejectionCode::InvalidCliVersion)?;
    let pinned = SemVer::parse_from_banner(&manifest.pinned_cli_version)
        .ok_or(RejectionCode::InvalidCliVersion)?;
    if version < policy.min_supported
        || (version.cmp(&pinned).is_eq()
            && version.prerelease.is_some()
            && pinned.prerelease.is_none())
    {
        return Err(RejectionCode::BelowMinimum);
    }
    if version == pinned && observed_schema == manifest.schema_hash {
        return Ok(VersionAdmission::Pinned);
    }
    if version == pinned {
        return Err(RejectionCode::InvalidCliVersion);
    }
    if version.cmp(&pinned).is_eq() {
        if let (Some(current), Some(tested)) = (version.prerelease, pinned.prerelease) {
            if prerelease_cmp(&current, &tested).is_lt() {
                return Err(RejectionCode::BelowMinimum);
            }
        }
    }
    Ok(VersionAdmission::NeedsHandshake)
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
    pub observe_schema: fn(&str) -> String,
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
        let banner = self.version(binary).await;
        self.cache
            .discard_changed_identity(binary, banner.as_deref().ok())
            .await;
        let banner = banner?;
        let observed = (self.observe_schema)(&banner);
        let admission = version_admission(self.policy, self.manifest, &banner, &observed)
            .map_err(DriverError::HarnessRejected)?;
        if admission == VersionAdmission::Pinned {
            if let Some(error) = self.cache.recent_failure(binary, &banner).await {
                return Err(error);
            }
        } else {
            let (result, qualified) = self.cache.check(binary, &banner, false, probe).await;
            if matches!(result, ProbeResult::SignedOut)
                || matches!(result, ProbeResult::Passed(ref details) if details.auth == HarnessAuth::SignedOut)
            {
                return Err(DriverError::AuthRequired);
            }
            if !qualified {
                return Err(DriverError::HarnessRejected(RejectionCode::HandshakeFailed));
            }
        }
        let version = SemVer::parse_from_banner(&banner).expect("admission parsed the version");
        Ok((version_text(&version), self.manifest.schema_hash.clone()))
    }

    pub async fn compatibility<F>(
        &self,
        binary: &ResolvedBinary,
        probe: impl FnOnce() -> F,
    ) -> DriverResult<SchemaCompatibility>
    where
        F: Future<Output = DriverResult<ProbeDetails>>,
    {
        match self.qualify(binary, probe).await {
            Ok((cli_version, schema_hash)) => Ok(SchemaCompatibility::Verified {
                cli_version,
                schema_hash,
            }),
            Err(err @ (DriverError::HarnessRejected(_) | DriverError::AuthRequired)) => {
                Ok(SchemaCompatibility::Refused {
                    cli_version: None,
                    reason: err.to_string(),
                })
            }
            Err(err) => Err(err),
        }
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
            Err(DriverError::UnsafeDacl) => {
                return finish(health, State::Blocked, Some("DACL_UNSAFE"))
            }
            Err(_) => return finish(health, State::Blocked, Some("PATH_NOT_TRUSTED")),
        };
        health.display_path = Some(display_path(&binary.canonical_path));
        let banner = self.version(&binary).await;
        self.cache
            .discard_changed_identity(&binary, banner.as_deref().ok())
            .await;
        let Ok(banner) = banner else {
            return finish(health, State::Outdated, Some("INVALID_CLI_VERSION"));
        };
        health.version = SemVer::parse_from_banner(&banner).map(|_| {
            banner
                .chars()
                .filter(|ch| !ch.is_control())
                .take(64)
                .collect()
        });
        let observed = (self.observe_schema)(&banner);
        let admission = match version_admission(self.policy, self.manifest, &banner, &observed) {
            Ok(admission) => admission,
            Err(RejectionCode::BelowMinimum) => {
                return finish(health, State::Outdated, Some("BELOW_MINIMUM"))
            }
            Err(_) => return finish(health, State::Outdated, Some("INVALID_CLI_VERSION")),
        };
        let (result, _) = self
            .cache
            .check(&binary, &banner, true, || probe(binary.clone()))
            .await;
        match result {
            ProbeResult::Passed(details) => {
                health.auth = details.auth;
                health.account_label = details.account_label;
                health.quota = details.quota;
                health.models = details.models;
                health.acp_attachment_capabilities = details.acp_attachment_capabilities;
                if self.manifest.harness == acr_core::domain::HarnessKind::Acp {
                    health.attachment_support = health.acp_attachment_capabilities.support();
                }
                health.smart_approval = details.smart_approval;
                if let Some(status) = details.windows_sandbox {
                    health.windows_sandbox = status;
                }
                if health.auth == HarnessAuth::SignedOut {
                    finish(health, State::SignedOut, Some("HARNESS_SIGNED_OUT"))
                } else if admission == VersionAdmission::Pinned {
                    finish(health, State::Ready, None)
                } else {
                    finish(health, State::UntestedVersion, None)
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
        let support = if health.harness == acr_core::domain::HarnessKind::Acp {
            health.attachment_support.clone()
        } else {
            acr_core::attachments::attachment_support(health.harness, model.inputs.as_deref())
        };
        if model.is_default {
            // The provider capability uses its default model when one is identified.
            if health.harness != acr_core::domain::HarnessKind::Acp {
                health.attachment_support = support.clone();
            }
        }
        model.attachment_support = Some(support);
    }
    if state == State::Outdated {
        health.smart_approval = acr_core::approval_modes::SmartApproval::unavailable(
            acr_core::approval_modes::SmartUnavailableReason::CliVersion,
        );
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

pub(crate) async fn read_probe_json(
    binary: &ResolvedBinary,
    cwd: &Path,
    args: &[&str],
) -> Option<Value> {
    use tokio::io::AsyncReadExt;
    const MAX_BYTES: u64 = 65536;
    let args = args.iter().map(|arg| (*arg).to_owned()).collect::<Vec<_>>();
    if compute_file_sha256(&binary.canonical_path).ok()? != binary.sha256 {
        return None;
    }
    let mut process = crate::process::spawn_supervised_stdio(
        "harness-status-probe".into(),
        &binary.canonical_path,
        &args,
        cwd,
        4993,
        &Default::default(),
    )
    .ok()?;
    let _stderr = crate::transport::AbortOnDrop::new(process.stderr_task);
    drop(process.stdin);
    let mut bytes = Vec::new();
    let mut stdout = process.stdout.take(MAX_BYTES + 1);
    let read = tokio::time::timeout(Duration::from_secs(3), stdout.read_to_end(&mut bytes)).await;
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
    serde_json::from_slice(&bytes).ok()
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
        let mut binary = ResolvedBinary {
            path: executable.clone(),
            canonical_path: executable.clone(),
            sha256: compute_file_sha256(&executable).unwrap(),
        };
        let driver = CodexDriver::new();
        let policy = VersionPolicy {
            min_supported: SemVer::new(0, 167, 0),
            max_tested_minor: (0, 167),
            expected_schema_hash: driver.manifest().schema_hash.clone(),
            allowed_prerelease_prefix: Some("alpha.3".into()),
        };
        let cache = LiveProbeCache::default();
        let probe = HarnessProbe {
            manifest: driver.manifest(),
            policy: &policy,
            cache: &cache,
            observe_schema: |banner| {
                crate::discovery::qualify_observed_schema_hash(
                    acr_core::domain::HarnessKind::Codex,
                    banner,
                )
            },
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
                "codex-cli 0.167.0-alpha.3.2",
                r#"{"auth":"signed_in"}"#,
                State::Ready,
                None,
            ),
            (
                "codex-cli 0.168.0",
                r#"{"auth":"signed_in"}"#,
                State::UntestedVersion,
                None,
            ),
            (
                "codex-cli 0.169.0",
                r#"{"auth":"signed_out"}"#,
                State::SignedOut,
                Some("HARNESS_SIGNED_OUT"),
            ),
            (
                "codex-cli 0.167.0-alpha.3.1",
                "unused",
                State::Outdated,
                Some("BELOW_MINIMUM"),
            ),
            (
                "not-a-version",
                "unused",
                State::Outdated,
                Some("INVALID_CLI_VERSION"),
            ),
            (
                "codex-cli 0.170.0",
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
        assert_eq!(
            probe
                .health(Err(DriverError::HarnessNotFound), live)
                .await
                .state,
            State::Missing
        );
        let blocked = probe.health(Err(DriverError::UnsafeDacl), live).await;
        assert_eq!(blocked.state, State::Blocked);
        assert_eq!(blocked.reason_code.as_deref(), Some("DACL_UNSAFE"));

        std::fs::write(&version, "codex-cli 0.171.0").unwrap();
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
        binary.sha256 = compute_file_sha256(&executable).unwrap();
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
}
