use std::sync::Arc;
use std::time::{Duration, Instant};

use tokio::sync::{broadcast, mpsc, oneshot, watch};

use acr_core::domain::HarnessKind;
use acr_core::error::{CoreError, CoreResult, RejectionCode};
use acr_core::harness_health::{
    cli_sign_in_spec, CliSignInSpec, HarnessAuth, HarnessHealth, HarnessInstallState,
    HarnessQuotaWindow, HarnessSignInPhase, HarnessSignInResult, HarnessSignInStatus, SetupState,
    SetupStatePatch,
};
use acr_core::ids::DaemonEpoch;
use acr_core::policy::Principal;
use acr_core::runtime::AuthState;
use acr_drivers::{AgentDriver, DriverRegistry};
use chrono::{DateTime, Utc};

use crate::{DaemonEvent, DaemonHandle};

pub(crate) const HARNESSES: [HarnessKind; 4] = [
    HarnessKind::Codex,
    HarnessKind::ClaudeCode,
    HarnessKind::Acp,
    HarnessKind::Grok,
];
const REFRESH_INTERVAL: Duration = Duration::from_secs(15);
const CACHE_INTERVAL: Duration = Duration::from_secs(120);

#[derive(Default)]
pub(crate) struct HealthCache(Option<(Instant, Vec<HarnessHealth>)>);

impl HealthCache {
    pub(crate) fn clear(&mut self) {
        self.0 = None;
    }
}

pub(crate) struct StdinSubmission {
    pub(crate) line: String,
    pub(crate) ack: oneshot::Sender<Result<(), String>>,
}

pub(crate) struct ActiveHarnessSignIn {
    pub(crate) cancel_tx: Arc<watch::Sender<bool>>,
    pub(crate) stdin_tx: Option<mpsc::Sender<StdinSubmission>>,
}

#[derive(Default)]
struct SignInStreamState {
    auth_url: Option<String>,
    needs_input: bool,
    input_prompt: Option<String>,
    user_code: Option<String>,
    tail: Option<String>,
}

pub(crate) fn local_auth_key(harness: HarnessKind) -> &'static str {
    match harness {
        HarnessKind::Codex => "codex",
        HarnessKind::ClaudeCode => "claude_code",
        HarnessKind::Acp => "acp",
        HarnessKind::Grok => "grok",
        HarnessKind::Byok => "byok",
    }
}

const SIGNED_OUT: &str = "HARNESS_SIGNED_OUT";

pub(crate) fn signed_out_state() -> AuthState {
    AuthState::Expired {
        reason: Some(SIGNED_OUT.into()),
    }
}

pub(crate) fn is_signed_out(state: &AuthState) -> bool {
    matches!(state, AuthState::Expired { reason: Some(reason) } if reason == SIGNED_OUT)
}

fn at_limit(window: &HarnessQuotaWindow, now: DateTime<Utc>) -> bool {
    window.gate.blocked() && window.resets_at.is_none_or(|at| at > now)
}

/// A live bucket such as `codex:five_hour` and a probe window such as `primary` (300 minutes) name
/// the same limit when their labels match or both state the same length and the live bucket belongs
/// to the CLI's main limit.
fn same_window(bucket: &str, window: &HarnessQuotaWindow) -> bool {
    if bucket == window.gate.auth_bucket(&window.label) {
        return true;
    }
    let (limit, slot) = bucket.split_once(':').unwrap_or(("", bucket));
    if !matches!(limit, "" | "codex") {
        return false;
    }
    // Codex names no window when it refuses a turn before its first report. That covers its main limit.
    if slot == window.label
        || bucket == "codex" && matches!(window.label.as_str(), "primary" | "secondary")
    {
        return true;
    }
    let minutes = match slot {
        "five_hour" => Some(300),
        "seven_day" | "weekly" => Some(10080),
        other => other
            .strip_suffix('m')
            .and_then(|count| count.parse::<u32>().ok()),
    };
    minutes.is_some() && minutes == window.window_minutes
}

/// The state a seat has after a probe, or `None` when the probe proves nothing about it. A probe
/// clears only what it can disprove: a sign-out when an account is shown, and a used-up quota when
/// the same window is below its limit or past its reset. It never clears a rate limit.
pub(crate) fn auth_after_probe(
    current: &AuthState,
    health: &HarnessHealth,
    model: Option<&str>,
) -> Option<AuthState> {
    match health.auth {
        HarnessAuth::Unknown => return None,
        HarnessAuth::SignedOut => return Some(signed_out_state()),
        HarnessAuth::SignedIn => {}
    }
    let current = match current {
        AuthState::RateLimited { bucket, .. } | AuthState::QuotaExhausted { bucket, .. }
            if model.is_some()
                && !acr_core::harness_health::quota_bucket_applies(bucket, model) =>
        {
            &AuthState::Ok
        }
        _ => current,
    };
    let exhausted = health
        .quota
        .iter()
        .filter(|window| window.gate.applies_to(model) && at_limit(window, health.checked_at))
        .max_by_key(|window| (window.resets_at.is_none(), window.resets_at))
        .map(|window| AuthState::QuotaExhausted {
            bucket: window.gate.auth_bucket(&window.label),
            reset_at: window.resets_at,
        });
    if let AuthState::RateLimited { bucket, reset_at } = current {
        let past_reset = reset_at.is_some_and(|at| at <= health.checked_at);
        let mut named = health
            .quota
            .iter()
            .filter(|window| window.gate.applies_to(model) && same_window(bucket, window));
        let overage = named.clone().any(|window| window.gate.using_overage);
        // A manual reset card or plan reset drops the same window below 100% (or past its own
        // reset) while reporting `limited == Some(false)`.
        let window_reset = named.clone().next().is_some()
            && named.all(|window| {
                !at_limit(window, health.checked_at)
                    && window.gate.limited == Some(false)
                    && (window
                        .used_percent
                        .is_some_and(|used| used.is_finite() && used < 100.0)
                        || window.resets_at.is_some_and(|at| at <= health.checked_at))
            });
        return match (past_reset || overage || window_reset, exhausted) {
            (true, Some(state)) => Some(state),
            (true, None) => Some(AuthState::Ok),
            (false, _) => None,
        };
    }
    match current {
        AuthState::QuotaExhausted { bucket, reset_at } => {
            let past_reset = reset_at.is_some_and(|at| at <= health.checked_at);
            let mut named = health
                .quota
                .iter()
                .filter(|window| window.gate.applies_to(model) && same_window(bucket, window));
            let disproved = past_reset
                || named.clone().next().is_some()
                    && named.all(|window| {
                        !at_limit(window, health.checked_at)
                            && (window.gate.limited == Some(false)
                                || window.gate.using_overage
                                || window.resets_at.is_some_and(|at| at <= health.checked_at))
                    });
            match (disproved, exhausted) {
                (_, Some(state)) => Some(state),
                (true, None) => Some(AuthState::Ok),
                (false, None) => None,
            }
        }
        AuthState::Expired { .. } if !is_signed_out(current) => None,
        _ => Some(exhausted.unwrap_or(AuthState::Ok)),
    }
}

pub(crate) async fn probe_drivers(
    drivers: [Option<Arc<dyn AgentDriver>>; 4],
) -> Vec<HarnessHealth> {
    probe_drivers_with_settings(
        drivers,
        &acr_drivers::DriverRuntimeSettingsHandle::default(),
    )
    .await
}

pub(crate) async fn probe_drivers_with_settings(
    drivers: [Option<Arc<dyn AgentDriver>>; 4],
    driver_settings: &acr_drivers::DriverRuntimeSettingsHandle,
) -> Vec<HarnessHealth> {
    async fn probe(
        harness: HarnessKind,
        driver: Option<Arc<dyn AgentDriver>>,
        driver_settings: &acr_drivers::DriverRuntimeSettingsHandle,
    ) -> HarnessHealth {
        if let Some(driver) = driver {
            let snap = driver_settings.snapshot();
            let outer_timeout = snap
                .common_for(harness)
                .probe_timeout
                .saturating_add(Duration::from_secs(7));
            let mut health = tokio::time::timeout(outer_timeout, driver.probe_health())
                .await
                .unwrap_or_else(|_| {
                    let mut health =
                        HarnessHealth::new(harness, HarnessInstallState::HandshakeFailed);
                    health.reason_code = Some("PROBE_TIMEOUT".into());
                    health
                });
            health.executable_override = driver
                .executable_override()
                .map(|path| path.to_string_lossy().into_owned());
            if harness == HarnessKind::Grok {
                enrich_grok_health(&mut health, driver.executable_override(), driver_settings)
                    .await;
            }
            return health;
        }
        let mut health = HarnessHealth::new(harness, HarnessInstallState::Blocked);
        health.reason_code = Some("DRIVER_UNAVAILABLE".into());
        health
    }

    let [codex, claude, acp, grok] = drivers;
    let (codex, claude, acp, grok) = tokio::join!(
        probe(HarnessKind::Codex, codex, driver_settings),
        probe(HarnessKind::ClaudeCode, claude, driver_settings),
        probe(HarnessKind::Acp, acp, driver_settings),
        probe(HarnessKind::Grok, grok, driver_settings),
    );
    vec![codex, claude, acp, grok]
}

fn parse_grok_models_auth(output: &str) -> HarnessAuth {
    let lower = output.to_ascii_lowercase();
    if lower.contains("you are logged in") {
        return HarnessAuth::SignedIn;
    }
    if lower.contains("not logged in")
        || lower.contains("not authenticated")
        || lower.contains("grok login")
        || lower.contains("unauthorized")
        || lower.contains("authentication required")
        || lower.contains("api key")
    {
        return HarnessAuth::SignedOut;
    }
    HarnessAuth::Unknown
}

fn grok_config_supports_permission(toml_text: &str) -> bool {
    let mut section: Option<&str> = None;
    let mut support_permission = false;
    let mut local_auto_approve = false;
    for raw_line in toml_text.lines() {
        let line = raw_line.split('#').next().unwrap_or("").trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            section = Some(line[1..line.len() - 1].trim());
            continue;
        }
        let Some((key, val)) = line.split_once('=') else {
            continue;
        };
        let key = key.trim();
        let val = val.trim();
        match section {
            Some("features") if key == "support_permission" => {
                support_permission = val.eq_ignore_ascii_case("true");
            }
            None if key == "permission_mode" => {
                let unquoted = val.trim_matches(|c| c == '"' || c == '\'').trim();
                if unquoted.eq_ignore_ascii_case("auto")
                    || unquoted.eq_ignore_ascii_case("bypassPermissions")
                    || unquoted.eq_ignore_ascii_case("dontAsk")
                {
                    local_auto_approve = true;
                }
            }
            None if key == "always_approve" => {
                if val.eq_ignore_ascii_case("true") {
                    local_auto_approve = true;
                }
            }
            _ => {}
        }
    }
    support_permission && !local_auto_approve
}

async fn enrich_grok_health(
    health: &mut HarnessHealth,
    override_path: Option<&std::path::Path>,
    driver_settings: &acr_drivers::DriverRuntimeSettingsHandle,
) {
    if !matches!(
        health.state,
        HarnessInstallState::Ready | HarnessInstallState::UntestedVersion
    ) {
        return;
    }
    let snap = driver_settings.snapshot();
    let common = snap.common_for(HarnessKind::Grok);
    let grok_config_dir = common.config_dir.clone();
    if health.auth != HarnessAuth::SignedIn {
        let override_str = override_path.and_then(|p| p.to_str());
        let disc_opts = acr_drivers::discovery::DiscoveryOptions {
            order: common.discovery_order,
            search_dirs: common.search_dirs,
        };
        if let Ok(resolved) =
            resolve_sign_in_binary_with_options(HarnessKind::Grok, override_str, &disc_opts)
        {
            let cli_env = driver_settings.load_cli_env(HarnessKind::Grok);
            let mut harness_env = std::collections::BTreeMap::new();
            if let Some(dir) = &grok_config_dir {
                harness_env.insert(
                    "GROK_HOME".to_string(),
                    acr_core::ids::RedactedSecret::new(dir.to_string_lossy().into_owned()),
                );
            }
            if let Some(combined) = acr_drivers::health::read_probe_combined_output_with_env(
                &resolved,
                &["models"],
                Duration::from_secs(6),
                &cli_env,
                &harness_env,
                &snap.process,
            )
            .await
            {
                match parse_grok_models_auth(&combined) {
                    HarnessAuth::SignedIn => {
                        health.auth = HarnessAuth::SignedIn;
                    }
                    HarnessAuth::SignedOut => {
                        health.auth = HarnessAuth::SignedOut;
                        health.state = HarnessInstallState::SignedOut;
                        health.reason_code = Some(SIGNED_OUT.into());
                        return;
                    }
                    HarnessAuth::Unknown => {}
                }
            }
        }
    }
    if health.reason_code.is_none() {
        let grok_home = grok_config_dir
            .or_else(|| {
                std::env::var_os("GROK_HOME")
                    .filter(|path| !path.is_empty())
                    .map(std::path::PathBuf::from)
            })
            .or_else(|| acr_drivers::home::os_home_dir().map(|home| home.join(".grok")));
        let permission_enabled = grok_home
            .map(|home| home.join("config.toml"))
            .and_then(|path| acr_core::artifact_fs::read_no_follow_bounded(&path, 128 * 1024).ok())
            .and_then(|bytes| String::from_utf8(bytes).ok())
            .is_some_and(|text| grok_config_supports_permission(&text));
        if !permission_enabled {
            health.reason_code = Some("GROK_PERMISSION_APPROVALS_DISABLED".into());
        }
    }
}

/// Read-only entry point shared with doctor. The registry never starts a model turn.
pub async fn probe_local_harnesses() -> Vec<HarnessHealth> {
    let mut registry = DriverRegistry::new();
    let _ = acr_drivers::register_builtin_drivers(&mut registry);
    probe_drivers(HARNESSES.map(|harness| registry.get(harness))).await
}

impl DaemonHandle {
    pub async fn set_harness_executable(
        &self,
        principal: &Principal,
        harness: HarnessKind,
        path: Option<String>,
        epoch: DaemonEpoch,
    ) -> CoreResult<Vec<HarnessHealth>> {
        self.require_desktop(principal, Some(epoch))?;
        if !HARNESSES.contains(&harness) {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "this harness does not use a CLI executable",
            ));
        }
        let path = tokio::task::spawn_blocking(move || {
            if let Some(path) = &path {
                use acr_drivers::discovery::{
                    validate_executable, verify_vendor_artifact_identity,
                };
                let check = validate_executable(std::path::Path::new(path))
                    .and_then(|binary| verify_vendor_artifact_identity(harness, None, &binary));
                check.map_err(|err| {
                    CoreError::rejected(
                        RejectionCode::InvalidInput,
                        friendly_executable_error(harness, &err),
                    )
                })?;
            }
            Ok::<_, CoreError>(path)
        })
        .await
        .map_err(|err| CoreError::Storage(err.to_string()))??;

        let mut cache = self.harness_health_cache.lock().await;
        self.store()
            .set_harness_executable(harness, path.as_deref())
            .await?;
        cache.0 = None;
        self.runtime().replace_harness_driver(harness, path).await;
        Ok(self.refresh_harness_health(&mut cache).await)
    }

    pub async fn probe_harnesses(
        &self,
        principal: &Principal,
        refresh: bool,
        epoch: DaemonEpoch,
    ) -> CoreResult<Vec<HarnessHealth>> {
        self.require_desktop(principal, Some(epoch))?;
        Ok(self.read_harness_health(refresh).await)
    }

    pub(crate) async fn read_harness_health(&self, refresh: bool) -> Vec<HarnessHealth> {
        let ttl = if refresh {
            REFRESH_INTERVAL
        } else {
            let mins = self
                .store()
                .load_guild_settings()
                .await
                .ok()
                .map(|s| {
                    s.effective_f64("runtime.cliStatusCacheMinutes", None)
                        .clamp(0.5, 30.0)
                })
                .unwrap_or(CACHE_INTERVAL.as_secs_f64() / 60.0);
            Duration::from_secs_f64(mins * 60.0)
        };
        let mut cache = self.harness_health_cache.lock().await;
        if let Some((checked, results)) = &cache.0 {
            if checked.elapsed() < ttl {
                return results.clone();
            }
        }
        self.refresh_harness_health(&mut cache).await
    }

    async fn refresh_harness_health(&self, cache: &mut HealthCache) -> Vec<HarnessHealth> {
        let health = self.runtime().probe_harness_health().await;
        cache.0 = Some((Instant::now(), health.clone()));
        let _ = self.events_tx.send(DaemonEvent::HarnessHealthUpdated {
            daemon_epoch: self.daemon_epoch(),
            health: health.clone(),
        });
        health
    }

    pub async fn get_setup_state(
        &self,
        principal: &Principal,
        epoch: DaemonEpoch,
    ) -> CoreResult<SetupState> {
        self.require_desktop(principal, Some(epoch))?;
        self.store().load_setup_state().await
    }

    pub async fn set_setup_state(
        &self,
        principal: &Principal,
        patch: SetupStatePatch,
        epoch: DaemonEpoch,
    ) -> CoreResult<SetupState> {
        self.require_desktop(principal, Some(epoch))?;
        let state = self.store().patch_setup_state(patch).await?;
        let _ = self.events_tx.send(DaemonEvent::SetupStateUpdated {
            daemon_epoch: self.daemon_epoch(),
        });
        Ok(state)
    }

    pub async fn cancel_harness_sign_in(
        &self,
        principal: &Principal,
        harness: HarnessKind,
        epoch: DaemonEpoch,
    ) -> CoreResult<()> {
        self.require_desktop(principal, Some(epoch))?;
        let active = self.harness_sign_ins.lock().await.remove(&harness);
        if let Some(entry) = active {
            let _ = entry.cancel_tx.send(true);
        }
        Ok(())
    }

    pub async fn submit_harness_sign_in_input(
        &self,
        principal: &Principal,
        harness: HarnessKind,
        input: &str,
        epoch: DaemonEpoch,
    ) -> CoreResult<()> {
        self.require_desktop(principal, Some(epoch))?;
        let trimmed = input.trim();
        if trimmed.is_empty() || trimmed.len() > 4096 || trimmed.contains(['\0', '\r', '\n']) {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "Paste a single-line sign-in code from your browser.",
            ));
        }
        let stdin_tx = self
            .harness_sign_ins
            .lock()
            .await
            .get(&harness)
            .and_then(|entry| entry.stdin_tx.clone());
        let Some(stdin_tx) = stdin_tx else {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "No sign-in is waiting for a code.",
            ));
        };
        let (ack_tx, ack_rx) = oneshot::channel();
        stdin_tx
            .send(StdinSubmission {
                line: trimmed.to_owned(),
                ack: ack_tx,
            })
            .await
            .map_err(|_| {
                CoreError::rejected(
                    RejectionCode::InvalidInput,
                    "The sign-in process is no longer accepting input.",
                )
            })?;
        match ack_rx.await {
            Ok(Ok(())) => Ok(()),
            Ok(Err(msg)) => Err(CoreError::rejected(RejectionCode::ServiceUnavailable, msg)),
            Err(_) => Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "The sign-in process closed before receiving the code.",
            )),
        }
    }

    pub async fn start_harness_sign_in(
        &self,
        principal: &Principal,
        harness: HarnessKind,
        epoch: DaemonEpoch,
    ) -> CoreResult<HarnessSignInResult> {
        use tokio::io::AsyncReadExt;
        use tokio::process::Command;

        self.require_desktop(principal, Some(epoch))?;
        let Some(spec) = cli_sign_in_spec(harness) else {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "this CLI does not support interactive sign-in",
            ));
        };
        let setting_open_browser = self
            .store()
            .load_guild_settings()
            .await
            .ok()
            .map(|s| s.effective_bool("cli.openBrowserOnSignIn", Some(harness)))
            .unwrap_or(spec.auto_open_url);
        let auto_open_url = if principal.is_remote() {
            false
        } else {
            setting_open_browser
        };
        let suppress_host_browser =
            principal.is_remote() || (!setting_open_browser && spec.auto_open_url);

        // Register the sticky cancellation + stdin handle BEFORE executable discovery so an early
        // Cancel arriving while resolving the binary is never missed.
        let (cancel_tx, mut cancel_rx) = watch::channel(false);
        let cancel_tx = Arc::new(cancel_tx);
        let (stdin_tx, stdin_rx) = if spec.accepts_code_input {
            let (tx, rx) = mpsc::channel::<StdinSubmission>(8);
            (Some(tx), Some(rx))
        } else {
            (None, None)
        };
        {
            let mut active = self.harness_sign_ins.lock().await;
            if let Some(prev) = active.insert(
                harness,
                ActiveHarnessSignIn {
                    cancel_tx: Arc::clone(&cancel_tx),
                    stdin_tx,
                },
            ) {
                let _ = prev.cancel_tx.send(true);
            }
        }

        let _ = self.events_tx.send(DaemonEvent::HarnessSignInUpdated {
            daemon_epoch: self.daemon_epoch(),
            harness,
            phase: HarnessSignInPhase::Starting,
            auth_url: None,
            auto_open_url,
            accepts_code_input: spec.accepts_code_input,
            needs_input: false,
            input_prompt: None,
            user_code: None,
            message: None,
        });

        let override_path = match self.store().harness_executable(harness).await {
            Ok(path) => path,
            Err(err) => {
                self.remove_sign_in_handle(harness, &cancel_tx).await;
                let _ = self.events_tx.send(DaemonEvent::HarnessSignInUpdated {
                    daemon_epoch: self.daemon_epoch(),
                    harness,
                    phase: HarnessSignInPhase::Finished,
                    auth_url: None,
                    auto_open_url,
                    accepts_code_input: spec.accepts_code_input,
                    needs_input: false,
                    input_prompt: None,
                    user_code: None,
                    message: Some(err.to_string()),
                });
                return Err(err);
            }
        };
        let driver_snap = self.runtime().driver_settings().snapshot();
        let common_cfg = driver_snap.common_for(harness);
        let disc_opts = acr_drivers::discovery::DiscoveryOptions {
            order: common_cfg.discovery_order,
            search_dirs: common_cfg.search_dirs.clone(),
        };
        let binary = match tokio::task::spawn_blocking(move || {
            resolve_sign_in_binary_with_options(harness, override_path.as_deref(), &disc_opts)
        })
        .await
        {
            Ok(Ok(binary)) => binary,
            Ok(Err(err)) => {
                self.remove_sign_in_handle(harness, &cancel_tx).await;
                let msg = friendly_executable_error(harness, &err);
                let _ = self.events_tx.send(DaemonEvent::HarnessSignInUpdated {
                    daemon_epoch: self.daemon_epoch(),
                    harness,
                    phase: HarnessSignInPhase::Finished,
                    auth_url: None,
                    auto_open_url,
                    accepts_code_input: spec.accepts_code_input,
                    needs_input: false,
                    input_prompt: None,
                    user_code: None,
                    message: Some(msg.clone()),
                });
                return Err(CoreError::rejected(RejectionCode::ServiceUnavailable, msg));
            }
            Err(err) => {
                self.remove_sign_in_handle(harness, &cancel_tx).await;
                let msg = err.to_string();
                let _ = self.events_tx.send(DaemonEvent::HarnessSignInUpdated {
                    daemon_epoch: self.daemon_epoch(),
                    harness,
                    phase: HarnessSignInPhase::Finished,
                    auth_url: None,
                    auto_open_url,
                    accepts_code_input: spec.accepts_code_input,
                    needs_input: false,
                    input_prompt: None,
                    user_code: None,
                    message: Some(msg.clone()),
                });
                return Err(CoreError::Storage(msg));
            }
        };

        // Sticky cancellation check: if Cancel arrived during discovery, abort cleanly without spawning.
        if *cancel_rx.borrow() {
            self.remove_sign_in_handle(harness, &cancel_tx).await;
            let health = self.read_harness_health(false).await;
            let message = Some("Sign-in cancelled.".into());
            let _ = self.events_tx.send(DaemonEvent::HarnessSignInUpdated {
                daemon_epoch: self.daemon_epoch(),
                harness,
                phase: HarnessSignInPhase::Finished,
                auth_url: None,
                auto_open_url,
                accepts_code_input: spec.accepts_code_input,
                needs_input: false,
                input_prompt: None,
                user_code: None,
                message: message.clone(),
            });
            return Ok(HarnessSignInResult {
                harness,
                status: HarnessSignInStatus::Cancelled,
                auth_url: None,
                message,
                health,
            });
        }

        let (agy_update_key, agy_update_value) = acr_drivers::process::AGY_DISABLE_AUTO_UPDATE_ENV;
        let mut command = Command::new(&binary.canonical_path);
        command
            .args(spec.args)
            .env(agy_update_key, agy_update_value)
            .stdin(if spec.accepts_code_input {
                std::process::Stdio::piped()
            } else {
                std::process::Stdio::null()
            })
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        if let Some(config_dir) = &common_cfg.config_dir {
            let dir_str = config_dir.to_string_lossy().into_owned();
            match harness {
                HarnessKind::ClaudeCode => {
                    command.env("CLAUDE_CONFIG_DIR", dir_str);
                }
                HarnessKind::Codex => {
                    command.env("CODEX_HOME", dir_str);
                }
                HarnessKind::Acp => {
                    command.env("ANTIGRAVITY_CLI_DATA_DIR", &dir_str);
                    command.args(["--app-data-dir", &dir_str]);
                }
                HarnessKind::Grok => {
                    command.env("GROK_HOME", dir_str);
                }
                HarnessKind::Byok => {}
            }
        }
        for (name, secret) in self.runtime().driver_settings().load_cli_env(harness) {
            command.env(name, secret.expose_secret());
        }
        if suppress_host_browser {
            // Never launch a browser window on the host PC when sign-in was started remotely;
            // the remote user clicks "Open sign-in link" in their own browser.
            command.env("BROWSER", "false").env("NO_BROWSER", "1");
        }
        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(err) => {
                self.remove_sign_in_handle(harness, &cancel_tx).await;
                let msg = format!("Could not launch CLI sign-in: {err}");
                let _ = self.events_tx.send(DaemonEvent::HarnessSignInUpdated {
                    daemon_epoch: self.daemon_epoch(),
                    harness,
                    phase: HarnessSignInPhase::Finished,
                    auth_url: None,
                    auto_open_url,
                    accepts_code_input: spec.accepts_code_input,
                    needs_input: false,
                    input_prompt: None,
                    user_code: None,
                    message: Some(msg.clone()),
                });
                return Err(CoreError::Storage(msg));
            }
        };

        let shared_state = Arc::new(tokio::sync::Mutex::new(SignInStreamState::default()));
        let stdin_task = match (child.stdin.take(), stdin_rx) {
            (Some(mut child_stdin), Some(mut rx)) => {
                let state_slot = Arc::clone(&shared_state);
                Some(tokio::spawn(async move {
                    while let Some(StdinSubmission { line, ack }) = rx.recv().await {
                        let res = write_sign_in_stdin_line(&mut child_stdin, &line).await;
                        let failed = res.is_err();
                        if !failed {
                            // Clear needs_input so if the CLI rejects the code and prompts again,
                            // the new prompt emits a fresh needs_input=true update.
                            let mut guard = state_slot.lock().await;
                            guard.needs_input = false;
                            guard.input_prompt = None;
                        }
                        let _ = ack.send(res);
                        if failed {
                            break;
                        }
                    }
                }))
            }
            _ => None,
        };
        let events_tx = self.events_tx.clone();
        let daemon_epoch = self.daemon_epoch();

        let spawn_reader = |mut stream: Box<dyn tokio::io::AsyncRead + Unpin + Send>,
                            state_slot: Arc<tokio::sync::Mutex<SignInStreamState>>,
                            tx: broadcast::Sender<DaemonEvent>| {
            tokio::spawn(async move {
                let mut buf = [0u8; 2048];
                let mut pending = String::new();
                let mut total_bytes = 0usize;
                const MAX_STREAM_BYTES: usize = 128 * 1024;
                const MAX_PENDING_BYTES: usize = 8192;

                while total_bytes < MAX_STREAM_BYTES {
                    let Ok(n) = stream.read(&mut buf).await else {
                        break;
                    };
                    if n == 0 {
                        break;
                    }
                    total_bytes = total_bytes.saturating_add(n);
                    let chunk = String::from_utf8_lossy(&buf[..n]);
                    pending.push_str(&chunk);
                    if pending.len() > MAX_PENDING_BYTES {
                        let keep_from = pending.len().saturating_sub(MAX_PENDING_BYTES);
                        let boundary = pending
                            .char_indices()
                            .find(|(idx, _)| *idx >= keep_from)
                            .map(|(idx, _)| idx)
                            .unwrap_or(pending.len());
                        pending.drain(..boundary);
                    }

                    let mut emit_snapshot: Option<(
                        Option<String>,
                        bool,
                        Option<String>,
                        Option<String>,
                    )> = None;
                    {
                        let mut guard = state_slot.lock().await;
                        let mut changed = false;
                        while let Some(pos) = pending.find(['\n', '\r']) {
                            let line = pending[..pos].to_owned();
                            pending.drain(..=pos);
                            if ingest_sign_in_text(&mut guard, &line, true, spec) {
                                changed = true;
                            }
                        }
                        if !pending.is_empty()
                            && ingest_sign_in_text(&mut guard, &pending, false, spec)
                        {
                            changed = true;
                        }
                        if changed {
                            emit_snapshot = Some((
                                guard.auth_url.clone(),
                                guard.needs_input,
                                guard.input_prompt.clone(),
                                guard.user_code.clone(),
                            ));
                        }
                    }

                    if let Some((auth_url, needs_input, input_prompt, user_code)) = emit_snapshot {
                        let _ = tx.send(DaemonEvent::HarnessSignInUpdated {
                            daemon_epoch,
                            harness,
                            phase: HarnessSignInPhase::WaitingForBrowser,
                            auth_url,
                            auto_open_url,
                            accepts_code_input: spec.accepts_code_input,
                            needs_input,
                            input_prompt,
                            user_code,
                            message: None,
                        });
                    }
                }

                if !pending.is_empty() {
                    let mut guard = state_slot.lock().await;
                    if ingest_sign_in_text(&mut guard, &pending, true, spec) {
                        let _ = tx.send(DaemonEvent::HarnessSignInUpdated {
                            daemon_epoch,
                            harness,
                            phase: HarnessSignInPhase::WaitingForBrowser,
                            auth_url: guard.auth_url.clone(),
                            auto_open_url,
                            accepts_code_input: spec.accepts_code_input,
                            needs_input: guard.needs_input,
                            input_prompt: guard.input_prompt.clone(),
                            user_code: guard.user_code.clone(),
                            message: None,
                        });
                    }
                }
            })
        };

        let stdout_task = child.stdout.take().map(|stdout| {
            spawn_reader(
                Box::new(stdout),
                Arc::clone(&shared_state),
                events_tx.clone(),
            )
        });
        let stderr_task = child.stderr.take().map(|stderr| {
            spawn_reader(
                Box::new(stderr),
                Arc::clone(&shared_state),
                events_tx.clone(),
            )
        });

        let _ = self.events_tx.send(DaemonEvent::HarnessSignInUpdated {
            daemon_epoch: self.daemon_epoch(),
            harness,
            phase: HarnessSignInPhase::WaitingForBrowser,
            auth_url: None,
            auto_open_url,
            accepts_code_input: spec.accepts_code_input,
            needs_input: false,
            input_prompt: None,
            user_code: None,
            message: None,
        });

        const SIGN_IN_TIMEOUT: Duration = Duration::from_secs(300);
        let outcome = tokio::select! {
            res = child.wait() => match res {
                Ok(status) if status.success() => HarnessSignInStatus::Succeeded,
                Ok(_) => HarnessSignInStatus::Failed,
                Err(_) => HarnessSignInStatus::Failed,
            },
            _ = wait_cancelled(&mut cancel_rx) => {
                let _ = child.kill().await;
                let _ = child.wait().await;
                HarnessSignInStatus::Cancelled
            }
            _ = tokio::time::sleep(SIGN_IN_TIMEOUT) => {
                let _ = child.kill().await;
                let _ = child.wait().await;
                HarnessSignInStatus::TimedOut
            }
        };

        self.remove_sign_in_handle(harness, &cancel_tx).await;
        if let Some(task) = stdin_task {
            task.abort();
        }
        if let Some(task) = stdout_task {
            let _ = tokio::time::timeout(Duration::from_millis(250), task).await;
        }
        if let Some(task) = stderr_task {
            let _ = tokio::time::timeout(Duration::from_millis(250), task).await;
        }

        let (auth_url, tail) = {
            let guard = shared_state.lock().await;
            (guard.auth_url.clone(), guard.tail.clone())
        };
        let message = match outcome {
            HarnessSignInStatus::Succeeded => None,
            HarnessSignInStatus::Cancelled => Some("Sign-in cancelled.".into()),
            HarnessSignInStatus::TimedOut => Some("Sign-in timed out after 5 minutes.".into()),
            HarnessSignInStatus::Failed => {
                Some(tail.unwrap_or_else(|| "Sign-in did not complete.".into()))
            }
        };

        let health = if outcome == HarnessSignInStatus::Succeeded {
            let mut cache = self.harness_health_cache.lock().await;
            cache.0 = None;
            self.refresh_harness_health(&mut cache).await
        } else {
            self.read_harness_health(false).await
        };

        let _ = self.events_tx.send(DaemonEvent::HarnessSignInUpdated {
            daemon_epoch: self.daemon_epoch(),
            harness,
            phase: HarnessSignInPhase::Finished,
            auth_url: auth_url.clone(),
            auto_open_url,
            accepts_code_input: spec.accepts_code_input,
            needs_input: false,
            input_prompt: None,
            user_code: None,
            message: message.clone(),
        });

        Ok(HarnessSignInResult {
            harness,
            status: outcome,
            auth_url,
            message,
            health,
        })
    }

    async fn remove_sign_in_handle(&self, harness: HarnessKind, handle: &Arc<watch::Sender<bool>>) {
        let mut active = self.harness_sign_ins.lock().await;
        if active
            .get(&harness)
            .is_some_and(|existing| Arc::ptr_eq(&existing.cancel_tx, handle))
        {
            active.remove(&harness);
        }
    }
}

async fn wait_cancelled(rx: &mut watch::Receiver<bool>) {
    loop {
        if *rx.borrow_and_update() {
            return;
        }
        if rx.changed().await.is_err() {
            return;
        }
    }
}

fn harness_expected_binary(harness: HarnessKind) -> &'static str {
    match harness {
        HarnessKind::Codex => "codex",
        HarnessKind::ClaudeCode => "claude",
        HarnessKind::Acp => "agy",
        HarnessKind::Grok => "grok",
        HarnessKind::Byok => "cli",
    }
}

pub(crate) fn friendly_executable_error(
    harness: HarnessKind,
    err: &acr_drivers::DriverError,
) -> String {
    let expected = harness_expected_binary(harness);
    match err {
        acr_drivers::DriverError::VerificationFailed(_) => {
            if cfg!(windows) {
                format!("That file is not the {expected} executable. Choose `{expected}.exe`.")
            } else {
                format!("That file is not the {expected} executable. Choose `{expected}`.")
            }
        }
        acr_drivers::DriverError::BinaryUnavailable(detail) => {
            let lower = detail.to_ascii_lowercase();
            if lower.contains("shim") {
                format!(
                    "Choose the native {expected} executable directly instead of a script shim (.cmd, .bat, or .ps1)."
                )
            } else {
                format!(
                    "Could not use that file as the {expected} CLI. Check that it exists and is executable."
                )
            }
        }
        acr_drivers::DriverError::HarnessNotFound => {
            format!("Could not find the {expected} CLI on this machine.")
        }
        _ => format!("Could not verify that file as the {expected} CLI."),
    }
}

fn resolve_sign_in_binary_with_options(
    harness: HarnessKind,
    override_path: Option<&str>,
    options: &acr_drivers::discovery::DiscoveryOptions,
) -> acr_drivers::DriverResult<acr_drivers::discovery::ResolvedBinary> {
    use acr_drivers::discovery::{
        discover_acp_vendor_binary_with_options, discover_binary_with_options, validate_executable,
        verify_vendor_artifact_identity,
    };
    let resolved = if let Some(path) = override_path {
        validate_executable(std::path::Path::new(path))?
    } else {
        match harness {
            HarnessKind::Acp => discover_acp_vendor_binary_with_options("agy", options)?,
            HarnessKind::Grok => discover_acp_vendor_binary_with_options("grok", options)?,
            other => discover_binary_with_options(other, &[], options)?,
        }
    };
    verify_vendor_artifact_identity(harness, None, &resolved)?;
    Ok(resolved)
}

fn strip_ansi_escapes(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\x1b' {
            if chars.peek() == Some(&'[') {
                chars.next();
                for next in chars.by_ref() {
                    if ('@'..='~').contains(&next) {
                        break;
                    }
                }
            }
            continue;
        }
        out.push(ch);
    }
    out
}

async fn write_sign_in_stdin_line<W: tokio::io::AsyncWrite + Unpin>(
    writer: &mut W,
    line: &str,
) -> Result<(), String> {
    use tokio::io::AsyncWriteExt;
    let payload = format!("{line}\n");
    writer
        .write_all(payload.as_bytes())
        .await
        .map_err(|err| format!("Could not deliver code to the CLI: {err}"))?;
    writer
        .flush()
        .await
        .map_err(|err| format!("Could not deliver code to the CLI: {err}"))
}

fn is_allowed_auth_url(candidate: &str, allowed_hosts: &[&str]) -> bool {
    let Some(after_scheme) = candidate.strip_prefix("https://") else {
        return false;
    };
    let (authority, rest) = match after_scheme.find(['/', '?', '#']) {
        Some(idx) => (&after_scheme[..idx], &after_scheme[idx..]),
        None => (after_scheme, ""),
    };
    if authority.is_empty() || authority.contains('@') {
        return false;
    }
    let host = authority
        .split(':')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    let host_matches = allowed_hosts
        .iter()
        .any(|allowed| host == *allowed || host.ends_with(&format!(".{allowed}")));
    if !host_matches {
        return false;
    }
    if host.starts_with("auth.") || host.starts_with("accounts.") || host.starts_with("login.") {
        return true;
    }
    let path = rest
        .split(['?', '#'])
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    path.contains("/oauth")
        || path.contains("/login")
        || path.contains("/auth")
        || path.contains("/signin")
        || path.contains("/sign-in")
        || path.contains("/device")
        || path.contains("/authorize")
        || path.contains("/sso")
}

fn extract_https_auth_url(line: &str, allowed_hosts: &[&str]) -> Option<String> {
    let mut cursor = line;
    while let Some(start) = cursor.find("https://") {
        let rest = &cursor[start..];
        let end = rest
            .find(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | '<' | '>' | ')' | ']'))
            .unwrap_or(rest.len());
        let candidate = rest[..end].trim_end_matches(['.', ',', ';']);
        if candidate.len() > "https://".len()
            && candidate.len() <= 2048
            && is_allowed_auth_url(candidate, allowed_hosts)
        {
            return Some(candidate.to_owned());
        }
        let advance = start + end.max("https://".len());
        if advance >= cursor.len() {
            break;
        }
        cursor = &cursor[advance..];
    }
    None
}

fn url_requires_manual_code(url: &str) -> bool {
    let Some((_, query_and_frag)) = url.split_once('?') else {
        return false;
    };
    let query = query_and_frag.split('#').next().unwrap_or("");
    for pair in query.split('&') {
        let Some((key, raw_value)) = pair.split_once('=') else {
            continue;
        };
        if !key.eq_ignore_ascii_case("redirect_uri") {
            continue;
        }
        let decoded = raw_value
            .replace("%3A", ":")
            .replace("%3a", ":")
            .replace("%2F", "/")
            .replace("%2f", "/")
            .to_ascii_lowercase();
        if decoded == "urn:ietf:wg:oauth:2.0:oob"
            || decoded.starts_with("urn:ietf:wg:oauth:2.0:oob:")
        {
            return true;
        }
        if decoded.starts_with("https://")
            && (decoded.contains("/code/callback")
                || decoded.contains("/oauth/code")
                || decoded.contains("/auth/code"))
        {
            return true;
        }
    }
    false
}

fn detect_code_prompt(text: &str) -> Option<String> {
    let trimmed = text.trim();
    if trimmed.is_empty() || trimmed.len() > 240 || trimmed.starts_with("https://") {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    let asks_for_code = lower.contains("paste code")
        || lower.contains("paste the code")
        || lower.contains("code here")
        || lower.contains("enter code")
        || lower.contains("enter the code")
        || lower.contains("enter authorization code")
        || lower.contains("callback code")
        || ((lower.contains("authorization code")
            || lower.contains("authentication code")
            || lower.contains("verification code")
            || lower.contains("auth code"))
            && (lower.contains("enter")
                || lower.contains("paste")
                || trimmed.ends_with(':')
                || trimmed.ends_with('>')));
    asks_for_code.then(|| acr_core::redaction::redact_sensitive_text(trimmed))
}

fn extract_device_user_code(line: &str) -> Option<String> {
    let lower = line.to_ascii_lowercase();
    if !lower.contains("code") || lower.contains("https://") {
        return None;
    }
    for token in line.split(|c: char| {
        c.is_whitespace()
            || matches!(
                c,
                '"' | '\'' | '`' | '(' | ')' | '[' | ']' | ':' | ',' | '.'
            )
    }) {
        let Some((left, right)) = token.split_once('-') else {
            continue;
        };
        if (3..=6).contains(&left.len())
            && (3..=6).contains(&right.len())
            && left
                .chars()
                .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
            && right
                .chars()
                .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
            && (left.chars().any(|c| c.is_ascii_digit())
                || right.chars().any(|c| c.is_ascii_digit()))
        {
            return Some(token.to_owned());
        }
    }
    None
}

fn ingest_sign_in_text(
    state: &mut SignInStreamState,
    raw: &str,
    is_complete_line: bool,
    spec: CliSignInSpec,
) -> bool {
    let clean = strip_ansi_escapes(raw);
    let trimmed = clean.trim();
    if trimmed.is_empty() {
        return false;
    }

    let mut changed = false;
    if is_complete_line {
        if state.auth_url.is_none() {
            if let Some(url) = extract_https_auth_url(trimmed, spec.auth_url_hosts) {
                if spec.accepts_code_input && url_requires_manual_code(&url) && !state.needs_input {
                    state.needs_input = true;
                }
                state.auth_url = Some(url);
                changed = true;
            }
        }
        if state.user_code.is_none() {
            if let Some(code) = extract_device_user_code(trimmed) {
                state.user_code = Some(code);
                changed = true;
            }
        }
    }

    if spec.accepts_code_input {
        if let Some(prompt) = detect_code_prompt(trimmed) {
            if !state.needs_input || state.input_prompt.as_deref() != Some(prompt.as_str()) {
                state.needs_input = true;
                state.input_prompt = Some(prompt);
                changed = true;
            }
        }
    }

    if is_complete_line && !trimmed.contains("https://") && trimmed.len() <= 240 {
        state.tail = Some(acr_core::redaction::redact_sensitive_text(trimmed));
    }

    changed
}

#[cfg(test)]
mod tests {
    use super::*;

    fn health(
        auth: HarnessAuth,
        windows: &[(&str, Option<f64>, Option<u32>, i64)],
    ) -> HarnessHealth {
        let mut health = HarnessHealth::new(HarnessKind::Codex, HarnessInstallState::Ready);
        health.auth = auth;
        health.quota = windows
            .iter()
            .map(|(label, used, minutes, reset_in)| HarnessQuotaWindow {
                label: (*label).into(),
                gate: acr_core::harness_health::QuotaGate {
                    limited: used.map(|_| false),
                    ..Default::default()
                },
                used_percent: *used,
                window_minutes: *minutes,
                resets_at: (*reset_in != 0)
                    .then(|| health.checked_at + chrono::Duration::seconds(*reset_in)),
            })
            .collect();
        health
    }

    fn exhausted(bucket: &str) -> AuthState {
        AuthState::QuotaExhausted {
            bucket: bucket.into(),
            reset_at: None,
        }
    }

    #[test]
    fn friendly_executable_error_hides_internal_oracle_jargon() {
        let msg = friendly_executable_error(
            HarnessKind::ClaudeCode,
            &acr_drivers::DriverError::VerificationFailed(
                "resolved executable stem `notepad` does not match expected vendor binary `claude`"
                    .into(),
            ),
        );
        assert!(!msg.contains("schema drift"));
        assert!(!msg.contains("oracle"));
        assert!(msg.contains("claude"));
    }

    #[test]
    fn extracts_only_provider_login_urls_and_ignores_help_links() {
        let acp_spec = cli_sign_in_spec(HarnessKind::Acp).unwrap();
        let raw = "\x1b[36mOpen this link:\x1b[0m https://accounts.google.com/o/oauth2/auth?client_id=123&scope=openid.";
        let clean = strip_ansi_escapes(raw);
        assert_eq!(
            extract_https_auth_url(&clean, acp_spec.auth_url_hosts).as_deref(),
            Some("https://accounts.google.com/o/oauth2/auth?client_id=123&scope=openid")
        );

        let claude_spec = cli_sign_in_spec(HarnessKind::ClaudeCode).unwrap();
        let mut state = SignInStreamState::default();
        // Docs, GitHub, marketing, and spoofed userinfo URLs must be ignored.
        assert!(!ingest_sign_in_text(
            &mut state,
            "Troubleshooting: https://docs.anthropic.com/en/docs/claude-code/login",
            true,
            claude_spec,
        ));
        assert!(!ingest_sign_in_text(
            &mut state,
            "See https://claude.ai/pricing or https://claude.ai@evil.example/oauth/authorize",
            true,
            claude_spec,
        ));
        assert_eq!(state.auth_url, None);

        // Actual provider login URL printed later is captured.
        assert!(ingest_sign_in_text(
            &mut state,
            "Help: https://github.com/anthropics/claude-code Login: https://claude.ai/oauth/authorize?client_id=1&redirect_uri=https%3A%2F%2Fconsole.anthropic.com%2Foauth%2Fcode%2Fcallback",
            true,
            claude_spec,
        ));
        assert_eq!(
            state.auth_url.as_deref(),
            Some("https://claude.ai/oauth/authorize?client_id=1&redirect_uri=https%3A%2F%2Fconsole.anthropic.com%2Foauth%2Fcode%2Fcallback")
        );
        // Manual code callback URL sets needs_input even before a TTY prompt arrives.
        assert!(state.needs_input);

        // Browser-only localhost callback (Codex) launches its own browser and never requests terminal code entry.
        let codex_spec = cli_sign_in_spec(HarnessKind::Codex).unwrap();
        assert!(!codex_spec.auto_open_url);
        let mut codex_state = SignInStreamState::default();
        assert!(ingest_sign_in_text(
            &mut codex_state,
            "https://auth.openai.com/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback",
            true,
            codex_spec,
        ));
        assert!(codex_state.auth_url.is_some());
        assert!(!codex_state.needs_input);
    }

    #[test]
    fn detects_interactive_code_prompt_even_without_trailing_newline() {
        let claude_spec = cli_sign_in_spec(HarnessKind::ClaudeCode).unwrap();
        let mut state = SignInStreamState::default();
        assert!(ingest_sign_in_text(
            &mut state,
            "\x1b[1mPaste code here if prompted > \x1b[0m",
            false,
            claude_spec,
        ));
        assert!(state.needs_input);
        assert_eq!(
            state.input_prompt.as_deref(),
            Some("Paste code here if prompted >")
        );
        // Partial chunks must never capture a truncated URL before newline.
        assert!(!ingest_sign_in_text(
            &mut state,
            "https://claude.ai/oauth/authorize?code_challenge=partial",
            false,
            claude_spec,
        ));
        assert_eq!(state.auth_url, None);
        assert!(ingest_sign_in_text(
            &mut state,
            "https://claude.ai/oauth/authorize?code_challenge=complete",
            true,
            claude_spec,
        ));
        assert_eq!(
            state.auth_url.as_deref(),
            Some("https://claude.ai/oauth/authorize?code_challenge=complete")
        );
    }

    #[tokio::test]
    async fn stdin_line_delivery_reports_write_errors() {
        let mut ok_sink = Vec::new();
        assert!(write_sign_in_stdin_line(&mut ok_sink, "abc#xyz")
            .await
            .is_ok());
        assert_eq!(ok_sink, b"abc#xyz\n");

        let (mut writer, reader) = tokio::io::duplex(8);
        drop(reader);
        assert!(write_sign_in_stdin_line(&mut writer, "abc#xyz")
            .await
            .is_err());
    }

    #[test]
    fn extracts_device_user_code_from_prompt_line() {
        assert_eq!(
            extract_device_user_code("Enter one-time code ABCD-1234 in your browser.").as_deref(),
            Some("ABCD-1234")
        );
        assert_eq!(
            extract_device_user_code("Visit https://auth.example.com/device?code=ABCD-1234"),
            None
        );
    }

    #[test]
    fn a_probe_never_clears_a_rate_limit_or_a_quota_it_has_no_evidence_about() {
        let limited = AuthState::RateLimited {
            bucket: "five_hour".into(),
            reset_at: None,
        };
        let signed_in = health(HarnessAuth::SignedIn, &[]);
        assert_eq!(auth_after_probe(&limited, &signed_in, None), None);
        let full = health(
            HarnessAuth::SignedIn,
            &[("five_hour", Some(100.0), Some(300), 60)],
        );
        assert_eq!(auth_after_probe(&limited, &full, None), None);
        let elapsed_rate_limit = AuthState::RateLimited {
            bucket: "five_hour".into(),
            reset_at: Some(signed_in.checked_at - chrono::Duration::seconds(1)),
        };
        assert_eq!(
            auth_after_probe(&elapsed_rate_limit, &signed_in, None),
            Some(AuthState::Ok),
            "a rate limit whose reset_at has passed clears on probe"
        );
        let future_rate_limit = AuthState::RateLimited {
            bucket: "five_hour".into(),
            reset_at: Some(signed_in.checked_at + chrono::Duration::seconds(300)),
        };
        assert_eq!(auth_after_probe(&future_rate_limit, &signed_in, None), None);
        assert_eq!(auth_after_probe(&future_rate_limit, &full, None), None);
        let reset_card = health(
            HarnessAuth::SignedIn,
            &[("five_hour", Some(0.0), Some(300), 18_000)],
        );
        assert_eq!(
            auth_after_probe(&future_rate_limit, &reset_card, None),
            Some(AuthState::Ok),
            "a rate limit clears early when the same window resets below 100% and reports allowed"
        );
        assert_eq!(
            auth_after_probe(&exhausted("five_hour"), &signed_in, None),
            None
        );
        let other = health(
            HarnessAuth::SignedIn,
            &[("seven_day", Some(10.0), Some(10080), 60)],
        );
        assert_eq!(
            auth_after_probe(&exhausted("five_hour"), &other, None),
            None
        );
        let unstated = health(HarnessAuth::SignedIn, &[("five_hour", None, Some(300), 60)]);
        assert_eq!(
            auth_after_probe(&exhausted("five_hour"), &unstated, None),
            None
        );
        let unknown = health(HarnessAuth::Unknown, &[("five_hour", Some(1.0), None, 60)]);
        assert_eq!(
            auth_after_probe(&exhausted("five_hour"), &unknown, None),
            None
        );
    }

    #[test]
    fn a_probe_clears_a_quota_only_through_the_same_window() {
        for (bucket, label, minutes) in [
            ("five_hour", "five_hour", Some(300)),
            ("codex:five_hour", "primary", Some(300)),
            ("codex:seven_day", "secondary", Some(10080)),
            ("codex:60m", "primary", Some(60)),
            ("codex:primary", "primary", None),
            ("codex", "secondary", Some(10080)),
        ] {
            let below = health(HarnessAuth::SignedIn, &[(label, Some(42.0), minutes, 60)]);
            assert_eq!(
                auth_after_probe(&exhausted(bucket), &below, None),
                Some(AuthState::Ok),
                "{bucket}"
            );
            let reset = health(HarnessAuth::SignedIn, &[(label, Some(100.0), minutes, -60)]);
            assert_eq!(
                auth_after_probe(&exhausted(bucket), &reset, None),
                Some(AuthState::Ok),
                "{bucket} past its reset"
            );
        }
        let spark = health(
            HarnessAuth::SignedIn,
            &[("primary", Some(1.0), Some(300), 60)],
        );
        assert_eq!(
            auth_after_probe(&exhausted("codex_spark:five_hour"), &spark, None),
            None,
            "a separate limit stays used up"
        );
        let past = AuthState::QuotaExhausted {
            bucket: "codex_spark:five_hour".into(),
            reset_at: Some(spark.checked_at - chrono::Duration::seconds(1)),
        };
        assert_eq!(auth_after_probe(&past, &spark, None), Some(AuthState::Ok));
    }

    #[test]
    fn limits_are_compared_safely_and_sign_outs_recover_only_with_an_account() {
        for used in [100.0, 100.000_1, 250.0] {
            let full = health(HarnessAuth::SignedIn, &[("primary", Some(used), None, 60)]);
            assert_eq!(
                auth_after_probe(&AuthState::Unknown, &full, None),
                Some(AuthState::Ok)
            );
        }
        for used in [f64::NAN, f64::INFINITY, 99.999] {
            let fine = health(HarnessAuth::SignedIn, &[("primary", Some(used), None, 60)]);
            assert_eq!(
                auth_after_probe(&AuthState::Unknown, &fine, None),
                Some(AuthState::Ok)
            );
        }
        let signed_in = health(HarnessAuth::SignedIn, &[]);
        assert_eq!(
            auth_after_probe(&signed_out_state(), &signed_in, None),
            Some(AuthState::Ok)
        );
        assert_eq!(
            auth_after_probe(
                &signed_out_state(),
                &health(HarnessAuth::Unknown, &[]),
                None
            ),
            None
        );
        let other = AuthState::Expired {
            reason: Some("SOMETHING_ELSE".into()),
        };
        assert_eq!(auth_after_probe(&other, &signed_in, None), None);
        assert_eq!(
            auth_after_probe(&AuthState::Ok, &health(HarnessAuth::SignedOut, &[]), None),
            Some(signed_out_state())
        );
    }

    #[test]
    fn reported_quota_blocks_only_the_matching_model_without_overage() {
        let quota = |status: &str, overage: bool| {
            let mut probe = health(
                HarnessAuth::SignedIn,
                &[("seven_day_sonnet", Some(100.0), Some(10080), 60)],
            );
            probe.quota[0].gate = acr_core::harness_health::QuotaGate::from_status(
                &serde_json::json!({"status": status, "isUsingOverage": overage, "model": "sonnet"}),
                &serde_json::Value::Null,
                None,
            );
            probe
        };
        assert!(matches!(
            auth_after_probe(
                &AuthState::Ok,
                &quota("limited", false),
                Some("claude-sonnet-5")
            ),
            Some(AuthState::QuotaExhausted { .. })
        ));
        for (status, overage, model) in [
            ("limited", false, "claude-opus-5"),
            ("rejected", true, "claude-sonnet-5"),
            ("allowed", false, "claude-sonnet-5"),
        ] {
            assert_eq!(
                auth_after_probe(&AuthState::Ok, &quota(status, overage), Some(model)),
                Some(AuthState::Ok)
            );
        }
    }

    #[test]
    fn grok_models_auth_and_permission_config_parsing() {
        assert_eq!(
            parse_grok_models_auth("You are logged in as dev@x.ai\ngrok-4.6"),
            HarnessAuth::SignedIn
        );
        assert_eq!(
            parse_grok_models_auth("Error: not logged in. Run `grok login --oauth`"),
            HarnessAuth::SignedOut
        );
        assert_eq!(
            parse_grok_models_auth("You are not authenticated."),
            HarnessAuth::SignedOut
        );
        assert_eq!(parse_grok_models_auth("grok-4.6"), HarnessAuth::Unknown);

        assert!(grok_config_supports_permission(
            "[features]\nsupport_permission = true\n"
        ));
        assert!(grok_config_supports_permission(
            "permission_mode = \"default\"\n[features]\nsupport_permission = true\n"
        ));
        assert!(!grok_config_supports_permission(
            "permission_mode = \"auto\"\n[features]\nsupport_permission = true\n"
        ));
        assert!(!grok_config_supports_permission(
            "permission_mode = \"bypassPermissions\"\n[features]\nsupport_permission = true\n"
        ));
        assert!(!grok_config_supports_permission(
            "always_approve = true\n[features]\nsupport_permission = true\n"
        ));
        assert!(!grok_config_supports_permission(
            "[features]\nsupport_permission = false\n"
        ));
        assert!(!grok_config_supports_permission(
            "[other]\nsupport_permission = true\n"
        ));
        assert!(!grok_config_supports_permission(
            "[features]\n# support_permission = true\n"
        ));
    }

    #[test]
    fn grok_weekly_quota_probe_tracks_exhaustion_overage_and_recovery() {
        let mut ok_probe = health(HarnessAuth::SignedIn, &[("weekly", Some(1.0), Some(10080), 600)]);
        ok_probe.quota[0].gate.limited = Some(false);
        assert_eq!(auth_after_probe(&AuthState::Ok, &ok_probe, None), Some(AuthState::Ok));

        let mut exhausted_probe =
            health(HarnessAuth::SignedIn, &[("weekly", Some(100.0), Some(10080), 600)]);
        exhausted_probe.quota[0].gate.limited = Some(true);
        let exhausted = auth_after_probe(&AuthState::Ok, &exhausted_probe, None);
        assert!(matches!(
            exhausted,
            Some(AuthState::QuotaExhausted { ref bucket, .. }) if bucket == "weekly"
        ));

        // Prepaid / on-demand headroom lifts the hard block even at 100% included usage.
        let mut overage_probe = exhausted_probe.clone();
        overage_probe.quota[0].gate.using_overage = true;
        assert_eq!(
            auth_after_probe(exhausted.as_ref().unwrap(), &overage_probe, None),
            Some(AuthState::Ok)
        );

        // Once the weekly period resets below 100%, recovery clears QuotaExhausted.
        assert_eq!(
            auth_after_probe(exhausted.as_ref().unwrap(), &ok_probe, None),
            Some(AuthState::Ok)
        );
    }
}
