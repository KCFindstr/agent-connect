//! Live driver and child-process runtime settings synchronized from `GuildSettings` and
//! `CliEnvStore`.
//!
//! Every field's `Default` matches the exact historical hardcoded driver behavior so default
//! settings produce identical command lines, timeouts, discovery order, and security invariants.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};
use std::time::Duration;

use acr_core::domain::HarnessKind;
use acr_core::ids::RedactedSecret;
use acr_core::setting_specs::{
    validate_cli_env_name, validate_cli_env_value, validate_cli_extra_args_for, CLI_HARNESSES,
};
use acr_core::settings::GuildSettings;

/// Controls candidate precedence during CLI executable auto-discovery (`cli.discoveryOrder`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum DiscoveryOrder {
    #[default]
    Default,
    PathFirst,
    InstallerFirst,
    NewestFirst,
}

impl DiscoveryOrder {
    pub fn parse(raw: &str) -> Self {
        match raw.trim() {
            "path_first" => Self::PathFirst,
            "installer_first" => Self::InstallerFirst,
            "newest_first" => Self::NewestFirst,
            _ => Self::Default,
        }
    }
}

/// Claude Code `--setting-sources` mode (`claude.settingSources`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ClaudeSettingSources {
    /// Untrusted workspaces pass `--setting-sources user`; trusted workspaces omit the flag.
    #[default]
    Auto,
    /// Always pass `--setting-sources user`.
    User,
    /// Trusted workspaces pass `--setting-sources user,project`; untrusted remain locked to `user`.
    UserProject,
    /// Trusted workspaces load all sources (`user,project,local`); untrusted remain locked to `user`.
    All,
}

impl ClaudeSettingSources {
    pub fn parse(raw: &str) -> Self {
        match raw.trim() {
            "user" => Self::User,
            "user_project" => Self::UserProject,
            "all" => Self::All,
            _ => Self::Auto,
        }
    }
}

/// Claude Code subprocess credential scrubbing mode (`claude.scrubSecrets`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ClaudeScrubSecrets {
    /// Set `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` when provider credentials are present.
    #[default]
    Auto,
    /// Always set `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1`.
    Always,
}

impl ClaudeScrubSecrets {
    pub fn parse(raw: &str) -> Self {
        match raw.trim() {
            "always" => Self::Always,
            _ => Self::Auto,
        }
    }
}

/// Codex `turn/start` reasoning summary detail (`codex.reasoningSummary`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum CodexReasoningSummary {
    #[default]
    Auto,
    Concise,
    Detailed,
    None,
}

impl CodexReasoningSummary {
    pub fn parse(raw: &str) -> Self {
        match raw.trim() {
            "concise" => Self::Concise,
            "detailed" => Self::Detailed,
            "none" => Self::None,
            _ => Self::Auto,
        }
    }

    pub const fn as_wire_str(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::Concise => "concise",
            Self::Detailed => "detailed",
            Self::None => "none",
        }
    }
}

/// Codex `workspaceWrite` network access override (`codex.sandboxNetwork`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum CodexSandboxNetwork {
    /// Follow approval mode + user Codex `config.toml` (`Manual` denies, `AutoWorkspace`/`Smart` inherit).
    #[default]
    ApprovalMode,
    /// Allow network inside `workspaceWrite` sandboxed turns.
    Allow,
    /// Deny network inside `workspaceWrite` sandboxed turns.
    Deny,
}

impl CodexSandboxNetwork {
    pub fn parse(raw: &str) -> Self {
        match raw.trim() {
            "allow" => Self::Allow,
            "deny" => Self::Deny,
            _ => Self::ApprovalMode,
        }
    }
}

/// Codex `/review` delivery target (`codex.reviewTarget`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum CodexReviewTarget {
    #[default]
    Current,
    New,
}

impl CodexReviewTarget {
    pub fn parse(raw: &str) -> Self {
        match raw.trim() {
            "new" => Self::New,
            _ => Self::Current,
        }
    }

    pub const fn wire_delivery(self) -> &'static str {
        match self {
            Self::Current => "inline",
            Self::New => "detached",
        }
    }
}

/// ACP mid-turn prompt steering policy (`acp.midTurnMessages`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum AcpMidTurnMessages {
    #[default]
    Auto,
    On,
    Off,
}

impl AcpMidTurnMessages {
    pub fn parse(raw: &str, default: Self) -> Self {
        match raw.trim() {
            "auto" => Self::Auto,
            "on" => Self::On,
            "off" => Self::Off,
            _ => default,
        }
    }

    pub fn resolve(self, negotiated_auto: bool) -> bool {
        match self {
            Self::Auto => negotiated_auto,
            Self::On => true,
            Self::Off => false,
        }
    }
}

/// Global child-process environment policy (`runtime.hiddenEnv`, `runtime.pythonUtf8`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcessEnvPolicy {
    /// Additional host env names or `*` wildcard globs stripped on top of the built-in blocklist.
    pub extra_hidden_env: Vec<String>,
    /// Whether to force `PYTHONUTF8=1` in spawned child environments.
    pub python_utf8: bool,
}

impl Default for ProcessEnvPolicy {
    fn default() -> Self {
        Self {
            extra_hidden_env: Vec::new(),
            python_utf8: true,
        }
    }
}

/// Common per-CLI settings shared across Claude, Codex, Antigravity (ACP), and Grok.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommonCliSettings {
    pub extra_args: Vec<String>,
    pub config_dir: Option<PathBuf>,
    pub request_timeout: Duration,
    pub probe_timeout: Duration,
    pub discovery_order: DiscoveryOrder,
    pub search_dirs: Vec<PathBuf>,
    pub max_idle_subagents: usize,
}

impl CommonCliSettings {
    pub fn default_for(harness: HarnessKind) -> Self {
        let request_secs = if harness == HarnessKind::ClaudeCode {
            45
        } else {
            30
        };
        Self {
            extra_args: Vec::new(),
            config_dir: None,
            request_timeout: Duration::from_secs(request_secs),
            probe_timeout: Duration::from_secs(18),
            discovery_order: DiscoveryOrder::Default,
            search_dirs: Vec::new(),
            max_idle_subagents: 16,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClaudeDriverSettings {
    pub show_thinking: bool,
    pub setting_sources: ClaudeSettingSources,
    pub disable_hooks: bool,
    pub skip_own_mcp: bool,
    pub file_checkpoints: bool,
    pub scrub_secrets: ClaudeScrubSecrets,
    pub rate_limit_wait_secs: u64,
}

impl Default for ClaudeDriverSettings {
    fn default() -> Self {
        Self {
            show_thinking: true,
            setting_sources: ClaudeSettingSources::Auto,
            disable_hooks: false,
            skip_own_mcp: false,
            file_checkpoints: true,
            scrub_secrets: ClaudeScrubSecrets::Auto,
            rate_limit_wait_secs: 60,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CodexDriverSettings {
    pub reasoning_summary: CodexReasoningSummary,
    pub sandbox_network: CodexSandboxNetwork,
    pub writable_roots: Vec<PathBuf>,
    pub review_target: CodexReviewTarget,
    pub show_hidden_models: bool,
    pub hidden_env: Vec<String>,
    pub unload_wait_secs: u64,
}

impl Default for CodexDriverSettings {
    fn default() -> Self {
        Self {
            reasoning_summary: CodexReasoningSummary::Auto,
            sandbox_network: CodexSandboxNetwork::ApprovalMode,
            writable_roots: Vec::new(),
            review_target: CodexReviewTarget::Current,
            show_hidden_models: false,
            hidden_env: Vec::new(),
            unload_wait_secs: 0,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgyDriverSettings {
    pub prediction_model: Option<String>,
    pub telemetry: bool,
    pub default_plugins: bool,
    pub sandbox_in_full_access: bool,
    pub subagent_log_interval: Duration,
    pub mid_turn_messages: AcpMidTurnMessages,
}

impl Default for AgyDriverSettings {
    fn default() -> Self {
        Self {
            prediction_model: None,
            telemetry: true,
            default_plugins: true,
            sandbox_in_full_access: false,
            subagent_log_interval: Duration::from_millis(250),
            mid_turn_messages: AcpMidTurnMessages::Auto,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GrokDriverSettings {
    pub mid_turn_messages: AcpMidTurnMessages,
    pub shared_process: bool,
}

impl Default for GrokDriverSettings {
    fn default() -> Self {
        Self {
            mid_turn_messages: AcpMidTurnMessages::Off,
            shared_process: false,
        }
    }
}

/// Immutable snapshot of all driver-relevant settings derived from `GuildSettings`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DriverRuntimeSettings {
    pub process: ProcessEnvPolicy,
    pub common: BTreeMap<HarnessKind, CommonCliSettings>,
    pub claude: ClaudeDriverSettings,
    pub codex: CodexDriverSettings,
    pub agy: AgyDriverSettings,
    pub grok: GrokDriverSettings,
}

impl Default for DriverRuntimeSettings {
    fn default() -> Self {
        let mut common = BTreeMap::new();
        for &h in CLI_HARNESSES {
            common.insert(h, CommonCliSettings::default_for(h));
        }
        Self {
            process: ProcessEnvPolicy::default(),
            common,
            claude: ClaudeDriverSettings::default(),
            codex: CodexDriverSettings::default(),
            agy: AgyDriverSettings::default(),
            grok: GrokDriverSettings::default(),
        }
    }
}

fn sanitize_abs_path(raw: &str) -> Option<PathBuf> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || raw.contains('\0') || raw.contains('\n') || raw.contains('\r') {
        return None;
    }
    let path = PathBuf::from(trimmed);
    path.is_absolute().then_some(path)
}

fn sanitize_abs_path_list(items: Vec<String>) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for item in items {
        if let Some(path) = sanitize_abs_path(&item) {
            if !out.contains(&path) {
                out.push(path);
            }
        }
    }
    out
}

fn sanitize_env_patterns(items: Vec<String>) -> Vec<String> {
    let mut out = Vec::new();
    for item in items {
        let trimmed = item.trim();
        if !trimmed.is_empty()
            && !trimmed.contains('\0')
            && !trimmed.contains('=')
            && !trimmed.contains('\n')
            && !trimmed.contains('\r')
            && !out.iter().any(|existing: &String| existing == trimmed)
        {
            out.push(trimmed.to_owned());
        }
    }
    out
}

impl DriverRuntimeSettings {
    /// Projects `GuildSettings` into a validated driver runtime snapshot.
    pub fn from_guild_settings(settings: &GuildSettings) -> Self {
        let process = ProcessEnvPolicy {
            extra_hidden_env: sanitize_env_patterns(
                settings.effective_string_list("runtime.hiddenEnv", None),
            ),
            python_utf8: settings.effective_bool("runtime.pythonUtf8", None),
        };

        let mut common = BTreeMap::new();
        for &harness in CLI_HARNESSES {
            let defaults = CommonCliSettings::default_for(harness);
            let raw_extra_args = settings.effective_string_list("cli.extraArgs", Some(harness));
            let extra_args =
                if validate_cli_extra_args_for(Some(harness), &raw_extra_args).is_ok() {
                    raw_extra_args
                } else {
                    Vec::new()
                };
            let config_dir = settings
                .effective_opt_str("cli.configDir", Some(harness))
                .as_deref()
                .and_then(sanitize_abs_path);
            let request_secs = settings
                .effective_u64("cli.requestTimeoutSeconds", Some(harness))
                .clamp(10, 300);
            let probe_secs = settings
                .effective_u64("cli.probeTimeoutSeconds", Some(harness))
                .clamp(5, 120);
            let discovery_order = DiscoveryOrder::parse(
                &settings.effective_str("cli.discoveryOrder", Some(harness)),
            );
            let search_dirs =
                sanitize_abs_path_list(settings.effective_string_list("cli.searchDirs", Some(harness)));
            let max_idle_subagents = if matches!(harness, HarnessKind::ClaudeCode | HarnessKind::Codex)
            {
                (settings.effective_u64("cli.maxIdleSubagents", Some(harness)) as usize)
                    .clamp(1, 64)
            } else {
                defaults.max_idle_subagents
            };
            common.insert(
                harness,
                CommonCliSettings {
                    extra_args,
                    config_dir,
                    request_timeout: Duration::from_secs(request_secs),
                    probe_timeout: Duration::from_secs(probe_secs),
                    discovery_order,
                    search_dirs,
                    max_idle_subagents,
                },
            );
        }

        let claude = ClaudeDriverSettings {
            show_thinking: settings.effective_bool("claude.showThinking", Some(HarnessKind::ClaudeCode)),
            setting_sources: ClaudeSettingSources::parse(&settings.effective_str(
                "claude.settingSources",
                Some(HarnessKind::ClaudeCode),
            )),
            disable_hooks: settings.effective_bool("claude.disableHooks", Some(HarnessKind::ClaudeCode)),
            skip_own_mcp: settings.effective_bool("claude.skipOwnMcp", Some(HarnessKind::ClaudeCode)),
            file_checkpoints: settings.effective_bool(
                "claude.fileCheckpoints",
                Some(HarnessKind::ClaudeCode),
            ),
            scrub_secrets: ClaudeScrubSecrets::parse(&settings.effective_str(
                "claude.scrubSecrets",
                Some(HarnessKind::ClaudeCode),
            )),
            rate_limit_wait_secs: settings
                .effective_u64("claude.rateLimitWaitSeconds", Some(HarnessKind::ClaudeCode))
                .clamp(5, 300),
        };

        let codex = CodexDriverSettings {
            reasoning_summary: CodexReasoningSummary::parse(&settings.effective_str(
                "codex.reasoningSummary",
                Some(HarnessKind::Codex),
            )),
            sandbox_network: CodexSandboxNetwork::parse(&settings.effective_str(
                "codex.sandboxNetwork",
                Some(HarnessKind::Codex),
            )),
            writable_roots: sanitize_abs_path_list(
                settings.effective_string_list("codex.writableRoots", Some(HarnessKind::Codex)),
            ),
            review_target: CodexReviewTarget::parse(&settings.effective_str(
                "codex.reviewTarget",
                Some(HarnessKind::Codex),
            )),
            show_hidden_models: settings.effective_bool(
                "codex.showHiddenModels",
                Some(HarnessKind::Codex),
            ),
            hidden_env: sanitize_env_patterns(
                settings.effective_string_list("codex.hiddenEnv", Some(HarnessKind::Codex)),
            ),
            unload_wait_secs: settings
                .effective_u64("codex.unloadWaitSeconds", Some(HarnessKind::Codex))
                .clamp(0, 3600),
        };

        let subagent_log_secs = settings
            .effective_f64("acp.subagentLogSeconds", Some(HarnessKind::Acp))
            .clamp(0.1, 5.0);
        let agy = AgyDriverSettings {
            prediction_model: settings.effective_opt_str("agy.predictionModel", Some(HarnessKind::Acp)),
            telemetry: settings.effective_bool("agy.telemetry", Some(HarnessKind::Acp)),
            default_plugins: settings.effective_bool("agy.defaultPlugins", Some(HarnessKind::Acp)),
            sandbox_in_full_access: settings.effective_bool(
                "agy.sandboxInFullAccess",
                Some(HarnessKind::Acp),
            ),
            subagent_log_interval: Duration::from_secs_f64(subagent_log_secs),
            mid_turn_messages: AcpMidTurnMessages::parse(
                &settings.effective_str("acp.midTurnMessages", Some(HarnessKind::Acp)),
                AcpMidTurnMessages::Auto,
            ),
        };

        let grok = GrokDriverSettings {
            mid_turn_messages: AcpMidTurnMessages::parse(
                &settings.effective_str("acp.midTurnMessages", Some(HarnessKind::Grok)),
                AcpMidTurnMessages::Off,
            ),
            shared_process: settings.effective_bool("grok.sharedProcess", Some(HarnessKind::Grok)),
        };

        Self {
            process,
            common,
            claude,
            codex,
            agy,
            grok,
        }
    }

    pub fn common_for(&self, harness: HarnessKind) -> CommonCliSettings {
        self.common
            .get(&harness)
            .cloned()
            .unwrap_or_else(|| CommonCliSettings::default_for(harness))
    }

    pub fn config_dir_for(&self, harness: HarnessKind) -> Option<&Path> {
        self.common
            .get(&harness)
            .and_then(|c| c.config_dir.as_deref())
    }
}

/// Callback supplying decrypted vault-backed per-CLI environment overrides for child launches.
pub type CliEnvLoader =
    Arc<dyn Fn(HarnessKind) -> BTreeMap<String, RedactedSecret> + Send + Sync>;

/// Thread-safe handle shared between `RuntimeManager` and all built-in harness drivers.
#[derive(Clone)]
pub struct DriverRuntimeSettingsHandle {
    inner: Arc<RwLock<DriverRuntimeSettings>>,
    cli_env_loader: Arc<RwLock<Option<CliEnvLoader>>>,
    /// Per-harness generation bumped whenever account-affecting settings (`cli.configDir`,
    /// `cli.discoveryOrder`, `cli.searchDirs`, `runtime.hiddenEnv`, CLI env vars, or binary
    /// overrides) change so passive driver/daemon caches invalidate immediately.
    account_generations: Arc<RwLock<BTreeMap<HarnessKind, u64>>>,
}

impl Default for DriverRuntimeSettingsHandle {
    fn default() -> Self {
        Self::new(DriverRuntimeSettings::default())
    }
}

impl std::fmt::Debug for DriverRuntimeSettingsHandle {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DriverRuntimeSettingsHandle")
            .field("settings", &self.snapshot())
            .finish()
    }
}

impl DriverRuntimeSettingsHandle {
    pub fn new(initial: DriverRuntimeSettings) -> Self {
        Self {
            inner: Arc::new(RwLock::new(initial)),
            cli_env_loader: Arc::new(RwLock::new(None)),
            account_generations: Arc::new(RwLock::new(BTreeMap::new())),
        }
    }

    pub fn snapshot(&self) -> DriverRuntimeSettings {
        self.inner
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// Returns the current account/environment generation for `harness`.
    pub fn account_generation(&self, harness: HarnessKind) -> u64 {
        self.account_generations
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .get(&harness)
            .copied()
            .unwrap_or(0)
    }

    /// Bumps the account/environment generation for `harness` (or all CLI harnesses when `None`).
    pub fn bump_account_generation(&self, harness: Option<HarnessKind>) {
        let mut gens = self
            .account_generations
            .write()
            .unwrap_or_else(|e| e.into_inner());
        match harness {
            Some(h) => {
                let entry = gens.entry(h).or_insert(0);
                *entry = entry.wrapping_add(1);
            }
            None => {
                for &h in CLI_HARNESSES {
                    let entry = gens.entry(h).or_insert(0);
                    *entry = entry.wrapping_add(1);
                }
            }
        }
    }

    pub fn replace(&self, next: DriverRuntimeSettings) {
        let prev = {
            let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
            std::mem::replace(&mut *guard, next.clone())
        };
        if prev.process.extra_hidden_env != next.process.extra_hidden_env {
            self.bump_account_generation(None);
            return;
        }
        for &h in CLI_HARNESSES {
            let before = prev.common_for(h);
            let after = next.common_for(h);
            if before.config_dir != after.config_dir
                || before.discovery_order != after.discovery_order
                || before.search_dirs != after.search_dirs
            {
                self.bump_account_generation(Some(h));
            }
        }
    }

    pub fn update_from_guild_settings(&self, settings: &GuildSettings) {
        self.replace(DriverRuntimeSettings::from_guild_settings(settings));
    }

    pub fn set_cli_env_loader(&self, loader: CliEnvLoader) {
        *self
            .cli_env_loader
            .write()
            .unwrap_or_else(|e| e.into_inner()) = Some(loader);
    }

    /// Loads validated vault-backed CLI env secrets for `harness`. Never logs values.
    pub fn load_cli_env(&self, harness: HarnessKind) -> BTreeMap<String, RedactedSecret> {
        let loader = self
            .cli_env_loader
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let Some(loader) = loader else {
            return BTreeMap::new();
        };
        let raw = loader(harness);
        let mut validated = BTreeMap::new();
        for (name, secret) in raw {
            if validate_cli_env_name(&name).is_ok()
                && validate_cli_env_value(secret.expose_secret()).is_ok()
            {
                validated.insert(name, secret);
            }
        }
        validated
    }

    /// Merges per-CLI vault env vars underneath per-seat `overrides` (seat overrides win).
    pub fn merged_env_overrides(
        &self,
        harness: HarnessKind,
        overrides: &BTreeMap<String, RedactedSecret>,
    ) -> BTreeMap<String, RedactedSecret> {
        let mut merged = self.load_cli_env(harness);
        for (k, v) in overrides {
            merged.insert(k.clone(), v.clone());
        }
        merged
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use acr_core::setting_specs::SettingValue;

    #[test]
    fn default_guild_settings_produce_exact_baseline_driver_settings() {
        let derived = DriverRuntimeSettings::from_guild_settings(&GuildSettings::default());
        assert_eq!(derived, DriverRuntimeSettings::default());
        assert!(derived.process.python_utf8);
        assert!(derived.process.extra_hidden_env.is_empty());
        assert_eq!(
            derived.common_for(HarnessKind::ClaudeCode).request_timeout,
            Duration::from_secs(45)
        );
        assert_eq!(
            derived.common_for(HarnessKind::Codex).request_timeout,
            Duration::from_secs(30)
        );
        assert_eq!(
            derived.common_for(HarnessKind::Acp).probe_timeout,
            Duration::from_secs(18)
        );
        assert_eq!(derived.agy.mid_turn_messages, AcpMidTurnMessages::Auto);
        assert_eq!(derived.grok.mid_turn_messages, AcpMidTurnMessages::Off);
        assert!(!derived.grok.shared_process);
    }

    #[test]
    fn from_guild_settings_parses_overrides_and_drops_unsafe_extra_args() {
        let mut gs = GuildSettings::default();
        gs.options
            .insert("runtime.pythonUtf8".into(), SettingValue::Bool(false));
        gs.options.insert(
            "runtime.hiddenEnv".into(),
            SettingValue::StringList(vec!["SECRET_*".into(), "BAD=VAL".into()]),
        );
        let abs = std::env::temp_dir().to_string_lossy().into_owned();
        gs.cli_options.insert(
            HarnessKind::ClaudeCode,
            BTreeMap::from([
                ("claude.showThinking".into(), SettingValue::Bool(false)),
                ("claude.disableHooks".into(), SettingValue::Bool(true)),
                ("claude.skipOwnMcp".into(), SettingValue::Bool(true)),
                ("claude.fileCheckpoints".into(), SettingValue::Bool(false)),
                (
                    "claude.scrubSecrets".into(),
                    SettingValue::text("always"),
                ),
                (
                    "claude.settingSources".into(),
                    SettingValue::text("user_project"),
                ),
                ("claude.rateLimitWaitSeconds".into(), SettingValue::int(120)),
                ("cli.requestTimeoutSeconds".into(), SettingValue::int(90)),
                ("cli.probeTimeoutSeconds".into(), SettingValue::int(40)),
                ("cli.maxIdleSubagents".into(), SettingValue::int(8)),
                ("cli.configDir".into(), SettingValue::text(abs.clone())),
                (
                    "cli.extraArgs".into(),
                    SettingValue::StringList(vec!["--max-turns".into(), "5".into()]),
                ),
            ]),
        );
        gs.cli_options.insert(
            HarnessKind::Codex,
            BTreeMap::from([
                // Forbidden flag in extraArgs must be dropped defensively.
                (
                    "cli.extraArgs".into(),
                    SettingValue::StringList(vec!["--yolo".into()]),
                ),
                (
                    "codex.reasoningSummary".into(),
                    SettingValue::text("detailed"),
                ),
                ("codex.sandboxNetwork".into(), SettingValue::text("allow")),
                ("codex.reviewTarget".into(), SettingValue::text("new")),
                ("codex.showHiddenModels".into(), SettingValue::Bool(true)),
                ("codex.unloadWaitSeconds".into(), SettingValue::int(600)),
            ]),
        );
        gs.cli_options.insert(
            HarnessKind::Grok,
            BTreeMap::from([
                ("grok.sharedProcess".into(), SettingValue::Bool(true)),
                ("acp.midTurnMessages".into(), SettingValue::text("on")),
            ]),
        );

        let derived = DriverRuntimeSettings::from_guild_settings(&gs);
        assert!(!derived.process.python_utf8);
        assert_eq!(derived.process.extra_hidden_env, vec!["SECRET_*"]);
        assert!(!derived.claude.show_thinking);
        assert!(derived.claude.disable_hooks);
        assert!(derived.claude.skip_own_mcp);
        assert!(!derived.claude.file_checkpoints);
        assert_eq!(derived.claude.scrub_secrets, ClaudeScrubSecrets::Always);
        assert_eq!(
            derived.claude.setting_sources,
            ClaudeSettingSources::UserProject
        );
        assert_eq!(derived.claude.rate_limit_wait_secs, 120);
        assert_eq!(
            derived.common_for(HarnessKind::ClaudeCode).extra_args,
            vec!["--max-turns", "5"]
        );
        assert!(derived.common_for(HarnessKind::Codex).extra_args.is_empty());
        assert_eq!(
            derived.codex.reasoning_summary,
            CodexReasoningSummary::Detailed
        );
        assert_eq!(derived.codex.sandbox_network, CodexSandboxNetwork::Allow);
        assert_eq!(derived.codex.review_target, CodexReviewTarget::New);
        assert!(derived.codex.show_hidden_models);
        assert_eq!(derived.codex.unload_wait_secs, 600);
        assert!(derived.grok.shared_process);
        assert_eq!(derived.grok.mid_turn_messages, AcpMidTurnMessages::On);
    }
}
