//! Declarative setting specs, validation, effective-value resolution, and CLI env/arg safety rules.
//!
//! Matches `packages/shared-types/src/settingSpecs.ts` wire shapes 1:1 (camelCase JSON).

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::OnceLock;

use serde::{Deserialize, Serialize};
use serde_json::Number;

use crate::auto_wake::{AUTO_WAKE_MAX_INTERVAL_MINUTES, AUTO_WAKE_MIN_INTERVAL_MINUTES};
use crate::domain::{ApprovalMode, HarnessKind};
use crate::error::{CoreError, CoreResult, RejectionCode};
use crate::settings::GuildSettings;

fn is_false(v: &bool) -> bool {
    !*v
}

/// Managed CLI harnesses that support per-CLI settings.
pub const CLI_HARNESSES: &[HarnessKind] = &[
    HarnessKind::ClaudeCode,
    HarnessKind::Codex,
    HarnessKind::Acp,
    HarnessKind::Grok,
];

/// Harnesses whose `/btw` or model/effort overrides are supported when enabled by the runtime.
const MODEL_EFFORT_HARNESSES: &[HarnessKind] = &[
    HarnessKind::ClaudeCode,
    HarnessKind::Codex,
    HarnessKind::Acp,
    HarnessKind::Grok,
];

/// A stored setting value. `Null` means "no limit", "off", or "auto" where the spec allows it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum SettingValue {
    Null,
    Bool(bool),
    Number(Number),
    String(String),
    StringList(Vec<String>),
    NumberList(Vec<Number>),
}

impl SettingValue {
    pub fn int(v: i64) -> Self {
        Self::Number(Number::from(v))
    }

    pub fn uint(v: u64) -> Self {
        Self::Number(Number::from(v))
    }

    pub fn float(v: f64) -> Self {
        Number::from_f64(v)
            .map(Self::Number)
            .unwrap_or(Self::Null)
    }

    pub fn text(v: impl Into<String>) -> Self {
        Self::String(v.into())
    }

    pub fn empty_list() -> Self {
        Self::StringList(Vec::new())
    }

    pub fn is_null(&self) -> bool {
        matches!(self, Self::Null)
    }

    pub fn as_bool(&self) -> Option<bool> {
        match self {
            Self::Bool(b) => Some(*b),
            _ => None,
        }
    }

    pub fn as_i64(&self) -> Option<i64> {
        match self {
            Self::Number(n) => n.as_i64().or_else(|| {
                n.as_f64()
                    .filter(|f| f.is_finite() && f.fract() == 0.0)
                    .map(|f| f as i64)
            }),
            _ => None,
        }
    }

    pub fn as_u64(&self) -> Option<u64> {
        match self {
            Self::Number(n) => n.as_u64().or_else(|| {
                n.as_f64()
                    .filter(|f| f.is_finite() && *f >= 0.0 && f.fract() == 0.0)
                    .map(|f| f as u64)
            }),
            _ => None,
        }
    }

    pub fn as_f64(&self) -> Option<f64> {
        match self {
            Self::Number(n) => n.as_f64().filter(|f| f.is_finite()),
            _ => None,
        }
    }

    pub fn as_str(&self) -> Option<&str> {
        match self {
            Self::String(s) => Some(s.as_str()),
            _ => None,
        }
    }

    pub fn as_string_list(&self) -> Option<&[String]> {
        match self {
            Self::StringList(items) => Some(items.as_slice()),
            _ => None,
        }
    }

    pub fn as_number_list(&self) -> Option<Vec<f64>> {
        match self {
            Self::NumberList(items) => items.iter().map(|n| n.as_f64()).collect(),
            Self::StringList(items) if items.is_empty() => Some(Vec::new()),
            _ => None,
        }
    }

    /// Compares two setting values mathematically for numbers so `2` and `2.0` match.
    pub fn semantically_eq(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Null, Self::Null) => true,
            (Self::Bool(a), Self::Bool(b)) => a == b,
            (Self::Number(a), Self::Number(b)) => a.as_f64() == b.as_f64(),
            (Self::String(a), Self::String(b)) => a == b,
            (Self::StringList(a), Self::StringList(b)) => a == b,
            (Self::NumberList(a), Self::NumberList(b)) => {
                a.len() == b.len() && a.iter().zip(b.iter()).all(|(x, y)| x.as_f64() == y.as_f64())
            }
            (Self::StringList(a), Self::NumberList(b))
            | (Self::NumberList(b), Self::StringList(a)) => a.is_empty() && b.is_empty(),
            _ => false,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SettingKind {
    Switch,
    Number,
    Numbers,
    Choice,
    Text,
    LongText,
    List,
    Folder,
    Model,
    Effort,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SettingApplies {
    Now,
    NextSession,
    AppRestart,
}

/// One setting supported by the daemon. Matches `SettingSpec` in `settingSpecs.ts`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingSpec {
    pub key: String,
    pub harness: Option<HarnessKind>,
    pub kind: SettingKind,
    pub default: SettingValue,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inherits: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step: Option<f64>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub nullable: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub choices: Option<Vec<String>>,
    pub applies: SettingApplies,
    #[serde(default, skip_serializing_if = "is_false")]
    pub local_only: bool,
}

/// Changed settings only: a missing key follows its spec.
pub type SettingValues = BTreeMap<String, SettingValue>;

/// Sets the given keys and drops the ones in `reset`, so two devices can edit different settings.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchSettingsRequest {
    pub harness: Option<HarnessKind>,
    #[serde(default)]
    pub set: SettingValues,
    #[serde(default)]
    pub reset: Vec<String>,
}

/// An environment variable passed to one CLI. Its value is stored in the vault and never sent back.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliEnvVar {
    pub name: String,
}

/// Tracks which specs from the catalog are actually wired and effective at runtime.
/// `list_setting_specs` only returns specs registered here.
#[derive(Debug, Default, Clone)]
pub struct ActiveSettingSpecs {
    global: BTreeSet<String>,
    per_cli: BTreeSet<(HarnessKind, String)>,
}

impl ActiveSettingSpecs {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn enable(&mut self, key: &str, harness: Option<HarnessKind>) {
        match harness {
            None => {
                self.global.insert(key.to_owned());
            }
            Some(h) => {
                self.per_cli.insert((h, key.to_owned()));
            }
        }
    }

    pub fn enable_global(&mut self, key: &str) {
        self.global.insert(key.to_owned());
    }

    pub fn enable_cli(&mut self, harness: HarnessKind, key: &str) {
        self.per_cli.insert((harness, key.to_owned()));
    }

    pub fn enable_for_harnesses(&mut self, key: &str, harnesses: &[HarnessKind]) {
        for &h in harnesses {
            self.per_cli.insert((h, key.to_owned()));
        }
    }

    pub fn is_active(&self, key: &str, harness: Option<HarnessKind>) -> bool {
        match harness {
            None => self.global.contains(key),
            Some(h) => self.per_cli.contains(&(h, key.to_owned())),
        }
    }

    /// Returns active specs in stable catalog order.
    pub fn list(&self) -> Vec<SettingSpec> {
        all_setting_specs()
            .iter()
            .filter(|spec| self.is_active(&spec.key, spec.harness))
            .cloned()
            .collect()
    }

    /// Returns active specs safe to expose to a restricted remote device lacking desktop
    /// authority (omits host paths, CLI launch args/env, local commands, and `local_only` specs).
    pub fn list_for_restricted_remote(&self) -> Vec<SettingSpec> {
        self.list()
            .into_iter()
            .filter(|spec| !spec.is_host_local())
            .collect()
    }

    /// Finds an active spec matching `(key, harness)`.
    pub fn find(&self, key: &str, harness: Option<HarnessKind>) -> Option<SettingSpec> {
        if !self.is_active(key, harness) {
            return None;
        }
        find_catalog_spec(key, harness).cloned()
    }
}

/// Full declarative catalog of every setting in the interface contract.
/// Note: callers MUST use `ActiveSettingSpecs::list()` for `list_setting_specs` so unimplemented
/// keys are never exposed to the UI before they actually take effect.
pub fn all_setting_specs() -> &'static [SettingSpec] {
    static SPECS: OnceLock<Vec<SettingSpec>> = OnceLock::new();
    SPECS.get_or_init(build_setting_catalog).as_slice()
}

pub fn find_catalog_spec(key: &str, harness: Option<HarnessKind>) -> Option<&'static SettingSpec> {
    all_setting_specs()
        .iter()
        .find(|spec| spec.key == key && spec.harness == harness)
}

struct SpecBuilder(SettingSpec);

impl SpecBuilder {
    fn new(
        key: &str,
        harness: Option<HarnessKind>,
        kind: SettingKind,
        default: SettingValue,
        applies: SettingApplies,
    ) -> Self {
        Self(SettingSpec {
            key: key.to_owned(),
            harness,
            kind,
            default,
            inherits: None,
            min: None,
            max: None,
            step: None,
            nullable: false,
            choices: None,
            applies,
            local_only: false,
        })
    }

    fn inherits(mut self, parent: &str) -> Self {
        self.0.inherits = Some(parent.to_owned());
        self
    }

    fn range(mut self, min: f64, max: f64, step: f64) -> Self {
        self.0.min = Some(min);
        self.0.max = Some(max);
        self.0.step = Some(step);
        self
    }

    fn nullable(mut self) -> Self {
        self.0.nullable = true;
        self
    }

    fn choices(mut self, values: &[&str]) -> Self {
        self.0.choices = Some(values.iter().map(|s| (*s).to_owned()).collect());
        self
    }

    fn local_only(mut self) -> Self {
        self.0.local_only = true;
        self
    }

    fn build(self) -> SettingSpec {
        self.0
    }
}

fn push_for_harnesses(
    out: &mut Vec<SettingSpec>,
    harnesses: &[HarnessKind],
    make: impl Fn(HarnessKind) -> SettingSpec,
) {
    for &h in harnesses {
        out.push(make(h));
    }
}

fn build_setting_catalog() -> Vec<SettingSpec> {
    let mut s = Vec::new();

    // ── Per-CLI settings (harness = Some(...)) ───────────────────────────────
    // Priority groups (`quota.*`, `btw.*`) first alongside core per-CLI specs.

    push_for_harnesses(&mut s, CLI_HARNESSES, |h| {
        SpecBuilder::new(
            "seat.approvalMode",
            Some(h),
            SettingKind::Choice,
            SettingValue::text("manual"),
            SettingApplies::Now,
        )
        .inherits("defaultApprovalMode")
        .choices(&["manual", "auto_workspace", "smart", "full_control"])
        .build()
    });

    push_for_harnesses(&mut s, CLI_HARNESSES, |h| {
        SpecBuilder::new(
            "quota.autoContinue",
            Some(h),
            SettingKind::Switch,
            SettingValue::Bool(true),
            SettingApplies::Now,
        )
        .inherits("quota.autoContinue")
        .build()
    });

    push_for_harnesses(&mut s, CLI_HARNESSES, |h| {
        SpecBuilder::new(
            "quota.recheckMinutes",
            Some(h),
            SettingKind::Choice,
            SettingValue::text("60"),
            SettingApplies::Now,
        )
        .inherits("quota.recheckMinutes")
        .choices(&["30", "60", "120", "240", "360"])
        .build()
    });

    push_for_harnesses(&mut s, MODEL_EFFORT_HARNESSES, |h| {
        SpecBuilder::new(
            "btw.model",
            Some(h),
            SettingKind::Model,
            SettingValue::Null,
            SettingApplies::Now,
        )
        .nullable()
        .build()
    });

    push_for_harnesses(&mut s, MODEL_EFFORT_HARNESSES, |h| {
        SpecBuilder::new(
            "btw.effort",
            Some(h),
            SettingKind::Effort,
            SettingValue::Null,
            SettingApplies::Now,
        )
        .nullable()
        .build()
    });

    push_for_harnesses(&mut s, CLI_HARNESSES, |h| {
        SpecBuilder::new(
            "btw.timeoutSeconds",
            Some(h),
            SettingKind::Number,
            SettingValue::int(120),
            SettingApplies::Now,
        )
        .range(30.0, 600.0, 10.0)
        .build()
    });

    push_for_harnesses(&mut s, CLI_HARNESSES, |h| {
        SpecBuilder::new(
            "cli.extraArgs",
            Some(h),
            SettingKind::List,
            SettingValue::empty_list(),
            SettingApplies::NextSession,
        )
        .build()
    });

    push_for_harnesses(&mut s, CLI_HARNESSES, |h| {
        SpecBuilder::new(
            "cli.configDir",
            Some(h),
            SettingKind::Folder,
            SettingValue::Null,
            SettingApplies::NextSession,
        )
        .nullable()
        .build()
    });

    push_for_harnesses(&mut s, CLI_HARNESSES, |h| {
        let default = !matches!(h, HarnessKind::Codex);
        SpecBuilder::new(
            "cli.openBrowserOnSignIn",
            Some(h),
            SettingKind::Switch,
            SettingValue::Bool(default),
            SettingApplies::Now,
        )
        .build()
    });

    push_for_harnesses(&mut s, CLI_HARNESSES, |h| {
        let default = if h == HarnessKind::ClaudeCode { 45 } else { 30 };
        SpecBuilder::new(
            "cli.requestTimeoutSeconds",
            Some(h),
            SettingKind::Number,
            SettingValue::int(default),
            SettingApplies::NextSession,
        )
        .range(10.0, 300.0, 5.0)
        .build()
    });

    push_for_harnesses(&mut s, CLI_HARNESSES, |h| {
        SpecBuilder::new(
            "cli.probeTimeoutSeconds",
            Some(h),
            SettingKind::Number,
            SettingValue::int(18),
            SettingApplies::Now,
        )
        .range(5.0, 120.0, 1.0)
        .build()
    });

    push_for_harnesses(&mut s, CLI_HARNESSES, |h| {
        SpecBuilder::new(
            "cli.discoveryOrder",
            Some(h),
            SettingKind::Choice,
            SettingValue::text("default"),
            SettingApplies::NextSession,
        )
        .choices(&["default", "path_first", "installer_first", "newest_first"])
        .build()
    });

    push_for_harnesses(&mut s, CLI_HARNESSES, |h| {
        SpecBuilder::new(
            "cli.searchDirs",
            Some(h),
            SettingKind::List,
            SettingValue::empty_list(),
            SettingApplies::NextSession,
        )
        .build()
    });

    push_for_harnesses(&mut s, &[HarnessKind::ClaudeCode, HarnessKind::Codex], |h| {
        SpecBuilder::new(
            "cli.maxIdleSubagents",
            Some(h),
            SettingKind::Number,
            SettingValue::int(16),
            SettingApplies::NextSession,
        )
        .range(1.0, 64.0, 1.0)
        .build()
    });

    // Claude-specific
    s.push(
        SpecBuilder::new(
            "claude.showThinking",
            Some(HarnessKind::ClaudeCode),
            SettingKind::Switch,
            SettingValue::Bool(true),
            SettingApplies::NextSession,
        )
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "claude.settingSources",
            Some(HarnessKind::ClaudeCode),
            SettingKind::Choice,
            SettingValue::text("auto"),
            SettingApplies::NextSession,
        )
        .choices(&["auto", "user", "user_project", "all"])
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "claude.disableHooks",
            Some(HarnessKind::ClaudeCode),
            SettingKind::Switch,
            SettingValue::Bool(false),
            SettingApplies::NextSession,
        )
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "claude.skipOwnMcp",
            Some(HarnessKind::ClaudeCode),
            SettingKind::Switch,
            SettingValue::Bool(false),
            SettingApplies::NextSession,
        )
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "claude.fileCheckpoints",
            Some(HarnessKind::ClaudeCode),
            SettingKind::Switch,
            SettingValue::Bool(true),
            SettingApplies::NextSession,
        )
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "claude.scrubSecrets",
            Some(HarnessKind::ClaudeCode),
            SettingKind::Choice,
            SettingValue::text("auto"),
            SettingApplies::NextSession,
        )
        .choices(&["auto", "always"])
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "claude.rateLimitWaitSeconds",
            Some(HarnessKind::ClaudeCode),
            SettingKind::Number,
            SettingValue::int(60),
            SettingApplies::Now,
        )
        .range(5.0, 300.0, 5.0)
        .build(),
    );

    // Codex-specific
    s.push(
        SpecBuilder::new(
            "codex.reasoningSummary",
            Some(HarnessKind::Codex),
            SettingKind::Choice,
            SettingValue::text("auto"),
            SettingApplies::Now,
        )
        .choices(&["auto", "concise", "detailed", "none"])
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "codex.sandboxNetwork",
            Some(HarnessKind::Codex),
            SettingKind::Choice,
            SettingValue::text("approval_mode"),
            SettingApplies::Now,
        )
        .choices(&["approval_mode", "allow", "deny"])
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "codex.writableRoots",
            Some(HarnessKind::Codex),
            SettingKind::List,
            SettingValue::empty_list(),
            SettingApplies::Now,
        )
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "codex.reviewTarget",
            Some(HarnessKind::Codex),
            SettingKind::Choice,
            SettingValue::text("current"),
            SettingApplies::Now,
        )
        .choices(&["current", "new"])
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "codex.showHiddenModels",
            Some(HarnessKind::Codex),
            SettingKind::Switch,
            SettingValue::Bool(false),
            SettingApplies::Now,
        )
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "codex.hiddenEnv",
            Some(HarnessKind::Codex),
            SettingKind::List,
            SettingValue::empty_list(),
            SettingApplies::NextSession,
        )
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "codex.unloadWaitSeconds",
            Some(HarnessKind::Codex),
            SettingKind::Number,
            SettingValue::int(0),
            SettingApplies::NextSession,
        )
        .range(0.0, 3600.0, 10.0)
        .build(),
    );

    // Antigravity / ACP / Grok specific
    s.push(
        SpecBuilder::new(
            "agy.predictionModel",
            Some(HarnessKind::Acp),
            SettingKind::Model,
            SettingValue::Null,
            SettingApplies::Now,
        )
        .nullable()
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "agy.telemetry",
            Some(HarnessKind::Acp),
            SettingKind::Switch,
            SettingValue::Bool(true),
            SettingApplies::NextSession,
        )
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "agy.defaultPlugins",
            Some(HarnessKind::Acp),
            SettingKind::Switch,
            SettingValue::Bool(true),
            SettingApplies::NextSession,
        )
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "agy.sandboxInFullAccess",
            Some(HarnessKind::Acp),
            SettingKind::Switch,
            SettingValue::Bool(false),
            SettingApplies::NextSession,
        )
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "acp.subagentLogSeconds",
            Some(HarnessKind::Acp),
            SettingKind::Number,
            SettingValue::float(0.25),
            SettingApplies::NextSession,
        )
        .range(0.1, 5.0, 0.05)
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "acp.midTurnMessages",
            Some(HarnessKind::Acp),
            SettingKind::Choice,
            SettingValue::text("auto"),
            SettingApplies::NextSession,
        )
        .choices(&["auto", "on", "off"])
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "acp.midTurnMessages",
            Some(HarnessKind::Grok),
            SettingKind::Choice,
            SettingValue::text("off"),
            SettingApplies::NextSession,
        )
        .choices(&["auto", "on", "off"])
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "grok.sharedProcess",
            Some(HarnessKind::Grok),
            SettingKind::Switch,
            SettingValue::Bool(false),
            SettingApplies::NextSession,
        )
        .build(),
    );

    // ── Global settings (harness = None) ─────────────────────────────────────

    s.push(
        SpecBuilder::new(
            "persona.intensity",
            None,
            SettingKind::Choice,
            SettingValue::text("normal"),
            SettingApplies::Now,
        )
        .choices(&["off", "subtle", "normal", "full"])
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "persona.quieterInFocus",
            None,
            SettingKind::Switch,
            SettingValue::Bool(true),
            SettingApplies::Now,
        )
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "approval.smartFallback",
            None,
            SettingKind::Choice,
            SettingValue::text("workspace_auto"),
            SettingApplies::Now,
        )
        .choices(&["workspace_auto", "manual"])
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "newProject.worktree",
            None,
            SettingKind::Switch,
            SettingValue::Bool(false),
            SettingApplies::Now,
        )
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "newProject.worktreeBase",
            None,
            SettingKind::Text,
            SettingValue::Null,
            SettingApplies::Now,
        )
        .nullable()
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "newProject.worktreePrefix",
            None,
            SettingKind::Text,
            SettingValue::text("acr/"),
            SettingApplies::Now,
        )
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "newProject.worktreeCleanup",
            None,
            SettingKind::Switch,
            SettingValue::Bool(false),
            SettingApplies::Now,
        )
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "newProject.maxRunning",
            None,
            SettingKind::Number,
            SettingValue::Null,
            SettingApplies::Now,
        )
        .range(1.0, 16.0, 1.0)
        .nullable()
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "newProject.instructions",
            None,
            SettingKind::LongText,
            SettingValue::text(""),
            SettingApplies::Now,
        )
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "collab.peerWake",
            None,
            SettingKind::Switch,
            SettingValue::Bool(true),
            SettingApplies::Now,
        )
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "collab.maxTurnsPerMinute",
            None,
            SettingKind::Number,
            SettingValue::int(10),
            SettingApplies::Now,
        )
        .range(1.0, 120.0, 1.0)
        .nullable()
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "collab.longChainTurns",
            None,
            SettingKind::Number,
            SettingValue::int(50),
            SettingApplies::Now,
        )
        .range(10.0, 500.0, 5.0)
        .nullable()
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "collab.messageMaxChars",
            None,
            SettingKind::Number,
            SettingValue::int(16_000),
            SettingApplies::Now,
        )
        .range(4_000.0, 128_000.0, 1_000.0)
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "collab.batchSize",
            None,
            SettingKind::Number,
            SettingValue::int(10),
            SettingApplies::Now,
        )
        .range(1.0, 50.0, 1.0)
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "peer.readWorkspace",
            None,
            SettingKind::Switch,
            SettingValue::Bool(true),
            SettingApplies::Now,
        )
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "peer.readSession",
            None,
            SettingKind::Switch,
            SettingValue::Bool(true),
            SettingApplies::Now,
        )
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "peer.protectedFiles",
            None,
            SettingKind::List,
            SettingValue::empty_list(),
            SettingApplies::Now,
        )
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "autoWake.defaultMinutes",
            None,
            SettingKind::Number,
            SettingValue::int(120),
            SettingApplies::Now,
        )
        .range(
            f64::from(AUTO_WAKE_MIN_INTERVAL_MINUTES),
            f64::from(AUTO_WAKE_MAX_INTERVAL_MINUTES),
            5.0,
        )
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "autoWake.jitter",
            None,
            SettingKind::Switch,
            SettingValue::Bool(true),
            SettingApplies::Now,
        )
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "autoWake.missed",
            None,
            SettingKind::Choice,
            SettingValue::text("skip"),
            SettingApplies::Now,
        )
        .choices(&["skip", "catch_up"])
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "autoWake.maxBackoffMinutes",
            None,
            SettingKind::Number,
            SettingValue::int(4),
            SettingApplies::Now,
        )
        .range(1.0, 30.0, 1.0)
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "quota.autoContinue",
            None,
            SettingKind::Switch,
            SettingValue::Bool(true),
            SettingApplies::Now,
        )
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "quota.recheckMinutes",
            None,
            SettingKind::Choice,
            SettingValue::text("60"),
            SettingApplies::Now,
        )
        .choices(&["30", "60", "120", "240", "360"])
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "quota.postTurnReadMinutes",
            None,
            SettingKind::Number,
            SettingValue::int(5),
            SettingApplies::Now,
        )
        .range(1.0, 60.0, 1.0)
        .nullable()
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "quota.usageCacheMinutes",
            None,
            SettingKind::Number,
            SettingValue::int(1),
            SettingApplies::Now,
        )
        .range(1.0, 120.0, 1.0)
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "retention.quotaDays",
            None,
            SettingKind::Number,
            SettingValue::int(180),
            SettingApplies::Now,
        )
        .range(7.0, 3650.0, 1.0)
        .nullable()
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "retention.attachmentDays",
            None,
            SettingKind::Number,
            SettingValue::int(7),
            SettingApplies::Now,
        )
        .range(1.0, 365.0, 1.0)
        .nullable()
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "retention.changeTurns",
            None,
            SettingKind::Number,
            SettingValue::int(200),
            SettingApplies::Now,
        )
        .range(20.0, 5000.0, 10.0)
        .nullable()
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "retention.worldEvents",
            None,
            SettingKind::Number,
            SettingValue::int(5000),
            SettingApplies::Now,
        )
        .range(500.0, 100_000.0, 500.0)
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "retention.sweepHours",
            None,
            SettingKind::Number,
            SettingValue::int(24),
            SettingApplies::Now,
        )
        .range(1.0, 168.0, 1.0)
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "limits.attachmentTotalGb",
            None,
            SettingKind::Number,
            SettingValue::int(2),
            SettingApplies::Now,
        )
        .range(0.25, 50.0, 0.25)
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "limits.attachmentLocalMb",
            None,
            SettingKind::Number,
            SettingValue::int(25),
            SettingApplies::Now,
        )
        .range(5.0, 250.0, 5.0)
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "limits.attachmentRemoteMb",
            None,
            SettingKind::Number,
            SettingValue::int(10),
            SettingApplies::Now,
        )
        .range(5.0, 250.0, 5.0)
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "limits.attachmentsPerMessage",
            None,
            SettingKind::Number,
            SettingValue::int(20),
            SettingApplies::Now,
        )
        .range(5.0, 100.0, 5.0)
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "limits.artifactMb",
            None,
            SettingKind::Number,
            SettingValue::int(10),
            SettingApplies::Now,
        )
        .range(5.0, 100.0, 5.0)
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "limits.previewKb",
            None,
            SettingKind::Number,
            SettingValue::int(512),
            SettingApplies::Now,
        )
        .range(128.0, 4096.0, 64.0)
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "limits.previewMb",
            None,
            SettingKind::Number,
            SettingValue::int(8),
            SettingApplies::Now,
        )
        .range(2.0, 128.0, 2.0)
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "limits.downloadMb",
            None,
            SettingKind::Number,
            SettingValue::int(128),
            SettingApplies::Now,
        )
        .range(2.0, 4096.0, 2.0)
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "limits.toolOutputKb",
            None,
            SettingKind::Number,
            SettingValue::int(4),
            SettingApplies::Now,
        )
        .range(4.0, 256.0, 4.0)
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "history.searchSeconds",
            None,
            SettingKind::Number,
            SettingValue::float(0.5),
            SettingApplies::Now,
        )
        .range(0.25, 10.0, 0.25)
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "world.autoOutings",
            None,
            SettingKind::Switch,
            SettingValue::Bool(true),
            SettingApplies::Now,
        )
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "open.editor",
            None,
            SettingKind::Choice,
            SettingValue::text("auto"),
            SettingApplies::Now,
        )
        .choices(&["auto", "vscode", "cursor", "zed", "custom"])
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "open.editorCommand",
            None,
            SettingKind::Text,
            SettingValue::text(""),
            SettingApplies::Now,
        )
        .local_only()
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "open.terminal",
            None,
            SettingKind::Choice,
            SettingValue::text("auto"),
            SettingApplies::Now,
        )
        .choices(&["auto", "windows_terminal", "powershell", "custom"])
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "open.terminalCommand",
            None,
            SettingKind::Text,
            SettingValue::text(""),
            SettingApplies::Now,
        )
        .local_only()
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "files.includeHidden",
            None,
            SettingKind::Switch,
            SettingValue::Bool(false),
            SettingApplies::Now,
        )
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "files.extraIgnores",
            None,
            SettingKind::List,
            SettingValue::empty_list(),
            SettingApplies::Now,
        )
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "git.worktreeDir",
            None,
            SettingKind::Folder,
            SettingValue::Null,
            SettingApplies::Now,
        )
        .nullable()
        .local_only()
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "git.timeoutSeconds",
            None,
            SettingKind::Number,
            SettingValue::int(15),
            SettingApplies::Now,
        )
        .range(5.0, 300.0, 5.0)
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "git.longTimeoutSeconds",
            None,
            SettingKind::Number,
            SettingValue::int(120),
            SettingApplies::Now,
        )
        .range(30.0, 900.0, 10.0)
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "git.pushTags",
            None,
            SettingKind::Switch,
            SettingValue::Bool(false),
            SettingApplies::Now,
        )
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "git.worktreeLfs",
            None,
            SettingKind::Switch,
            SettingValue::Bool(false),
            SettingApplies::Now,
        )
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "git.worktreeSubmodules",
            None,
            SettingKind::Switch,
            SettingValue::Bool(false),
            SettingApplies::Now,
        )
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "git.maxChangedFiles",
            None,
            SettingKind::Number,
            SettingValue::int(500),
            SettingApplies::Now,
        )
        .range(100.0, 5000.0, 50.0)
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "review.prompt",
            None,
            SettingKind::LongText,
            SettingValue::text(""),
            SettingApplies::Now,
        )
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "desktop.autostart",
            None,
            SettingKind::Switch,
            SettingValue::Bool(false),
            SettingApplies::Now,
        )
        .local_only()
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "desktop.startInTray",
            None,
            SettingKind::Switch,
            SettingValue::Bool(false),
            SettingApplies::AppRestart,
        )
        .local_only()
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "desktop.closeAction",
            None,
            SettingKind::Choice,
            SettingValue::text("tray"),
            SettingApplies::Now,
        )
        .choices(&["tray", "quit", "ask"])
        .local_only()
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "desktop.trayClick",
            None,
            SettingKind::Choice,
            SettingValue::text("show"),
            SettingApplies::Now,
        )
        .choices(&["show", "toggle", "menu"])
        .local_only()
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "desktop.rememberPreviewSize",
            None,
            SettingKind::Switch,
            SettingValue::Bool(false),
            SettingApplies::Now,
        )
        .local_only()
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "desktop.installOnQuit",
            None,
            SettingKind::Switch,
            SettingValue::Bool(false),
            SettingApplies::Now,
        )
        .local_only()
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "remote.port",
            None,
            SettingKind::Number,
            SettingValue::int(41_732),
            SettingApplies::AppRestart,
        )
        .range(1024.0, 65535.0, 1.0)
        .local_only()
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "remote.phoneSessionHours",
            None,
            SettingKind::Number,
            SettingValue::int(24),
            SettingApplies::Now,
        )
        .range(1.0, 720.0, 1.0)
        .local_only()
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "remote.desktopSessionHours",
            None,
            SettingKind::Number,
            SettingValue::int(168),
            SettingApplies::Now,
        )
        .range(1.0, 720.0, 1.0)
        .local_only()
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "remote.pairingMinutes",
            None,
            SettingKind::Number,
            SettingValue::int(3),
            SettingApplies::Now,
        )
        .range(0.5, 30.0, 0.5)
        .local_only()
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "remote.keepAliveSeconds",
            None,
            SettingKind::Number,
            SettingValue::int(25),
            SettingApplies::NextSession,
        )
        .range(10.0, 120.0, 5.0)
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "remote.previewMinutes",
            None,
            SettingKind::Number,
            SettingValue::int(15),
            SettingApplies::Now,
        )
        .range(5.0, 240.0, 5.0)
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "remote.maxConnections",
            None,
            SettingKind::Number,
            SettingValue::int(32),
            SettingApplies::Now,
        )
        .range(4.0, 256.0, 4.0)
        .local_only()
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "runtime.memorySaver",
            None,
            SettingKind::Switch,
            SettingValue::Bool(false),
            SettingApplies::Now,
        )
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "runtime.idleSeconds",
            None,
            SettingKind::Number,
            SettingValue::int(2),
            SettingApplies::Now,
        )
        .range(0.0, 900.0, 1.0)
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "runtime.steerAckSeconds",
            None,
            SettingKind::Number,
            SettingValue::int(60),
            SettingApplies::Now,
        )
        .range(15.0, 300.0, 5.0)
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "runtime.portStart",
            None,
            SettingKind::Number,
            SettingValue::int(43_000),
            SettingApplies::NextSession,
        )
        .range(1024.0, 60_000.0, 100.0)
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "runtime.portsPerAgent",
            None,
            SettingKind::Number,
            SettingValue::int(16),
            SettingApplies::NextSession,
        )
        .range(4.0, 64.0, 2.0)
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "runtime.hiddenEnv",
            None,
            SettingKind::List,
            SettingValue::empty_list(),
            SettingApplies::NextSession,
        )
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "runtime.pythonUtf8",
            None,
            SettingKind::Switch,
            SettingValue::Bool(true),
            SettingApplies::NextSession,
        )
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "runtime.cliStatusCacheMinutes",
            None,
            SettingKind::Number,
            SettingValue::int(2),
            SettingApplies::Now,
        )
        .range(0.5, 30.0, 0.5)
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "dev.enabled",
            None,
            SettingKind::Switch,
            SettingValue::Bool(false),
            SettingApplies::Now,
        )
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "dev.logLevel",
            None,
            SettingKind::Choice,
            SettingValue::text("warn"),
            SettingApplies::Now,
        )
        .choices(&["error", "warn", "info", "debug"])
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "dev.logFileMb",
            None,
            SettingKind::Number,
            SettingValue::int(4),
            SettingApplies::Now,
        )
        .range(1.0, 50.0, 1.0)
        .build(),
    );
    s.push(
        SpecBuilder::new(
            "dev.logFiles",
            None,
            SettingKind::Number,
            SettingValue::int(1),
            SettingApplies::Now,
        )
        .range(1.0, 10.0, 1.0)
        .build(),
    );

    s
}

// ── Remote-Device Visibility & Security Validation Helpers ───────────────────

/// Setting keys whose values reveal host filesystem paths, local commands, CLI flags, environment
/// variable names, or host-only runtime/process topology. Restricted remote devices (those
/// without `has_desktop_authority()`) must not see these specs or their stored values.
const HOST_LOCAL_SETTING_KEYS: &[&str] = &[
    // Per-CLI paths, arguments, discovery, env & local sign-in behavior
    "cli.extraArgs",
    "cli.configDir",
    "cli.searchDirs",
    "cli.discoveryOrder",
    "cli.openBrowserOnSignIn",
    "codex.writableRoots",
    "codex.hiddenEnv",
    // Global paths, local launcher commands, env & host port/file-protection config
    "git.worktreeDir",
    "open.editor",
    "open.editorCommand",
    "open.terminal",
    "open.terminalCommand",
    "runtime.hiddenEnv",
    "runtime.portStart",
    "runtime.portsPerAgent",
    "peer.protectedFiles",
];

impl SettingSpec {
    /// Whether this spec describes host-local configuration (paths, local launcher commands,
    /// CLI launch flags/env filters, or `local_only` machine settings) that must be hidden from
    /// restricted remote devices lacking desktop authority.
    pub fn is_host_local(&self) -> bool {
        self.local_only
            || self.kind == SettingKind::Folder
            || HOST_LOCAL_SETTING_KEYS.contains(&self.key.as_str())
    }
}

/// Returns whether `(key, harness)` is safe to expose to a restricted remote device lacking
/// desktop authority. Unknown keys fail closed (hidden) so legacy or future host-local keys
/// cannot leak by default.
pub fn is_visible_to_restricted_remote(key: &str, harness: Option<HarnessKind>) -> bool {
    find_catalog_spec(key, harness).is_some_and(|spec| !spec.is_host_local())
}

const MAX_LIST_ITEMS: usize = 128;
const MAX_LIST_ITEM_CHARS: usize = 512;
const MAX_TEXT_CHARS: usize = 4_096;
const MAX_LONG_TEXT_CHARS: usize = 65_536;
const MAX_CLI_ENV_NAME_CHARS: usize = 128;
pub const MAX_CLI_ENV_VALUE_BYTES: usize = 2_048;
pub const MAX_CLI_ENV_VARS_PER_HARNESS: usize = 64;

/// Long flags forbidden in `cli.extraArgs` across every CLI because they alter permissions,
/// sandbox, approvals, workspace directories, config/plugin loading, or wire/protocol framing.
const COMMON_FORBIDDEN_LONG_FLAGS: &[&str] = &[
    "--dangerously-skip-permissions",
    "--allow-dangerously-skip-permissions",
    "--dangerously-bypass-approvals-and-sandbox",
    "--dangerously-bypass-hook-trust",
    "--yolo",
    "--full-auto",
    "--always-approve",
    "--approve-for-me",
    "--permission-mode",
    "--permission-prompt-tool",
    "--permission-prompts",
    "--approval-mode",
    "--approval",
    "--ask-for-approval",
    "--sandbox",
    "--no-sandbox",
    "--add-dir",
    "--allow",
    "--allowedtools",
    "--allowed-tools",
    "--tools",
    "--mcp-config",
    "--strict-mcp-config",
    "--setting-sources",
    "--settings",
    "--plugin-dir",
    "--plugin-url",
    "--output-format",
    "--input-format",
    "--print",
    "--stdio",
    "--acp",
    "--include-partial-messages",
    "--replay-user-messages",
    "--continue",
    "--resume",
    "--session-id",
    "--fork-session",
    "--worktree",
    "--app-data-dir",
    "--no-leader",
    "--leader",
    "--leader-socket",
];

/// Additional long flags forbidden for Claude Code (`claude --help`).
const CLAUDE_FORBIDDEN_LONG_FLAGS: &[&str] = &[
    "--bare",
    "--chrome",
    "--ide",
    "--remote-control",
    "--remote-control-session-name-prefix",
    "--cloud",
    "--environment",
    "--teleport",
    "--desktop",
    "--bg",
    "--background",
    "--tmux",
    "--file",
    "--forward-subagent-text",
    "--include-hook-events",
    "--from-pr",
    "--no-session-persistence",
    "--allow-account-switch",
    "--system-prompt",
    "--system-prompt-file",
];

/// Additional long flags forbidden for Codex (`codex --help`, `codex app-server --help`, `codex exec --help`).
const CODEX_FORBIDDEN_LONG_FLAGS: &[&str] = &[
    "--profile",
    "--cd",
    "--ignore-rules",
    "--ignore-user-config",
    "--listen",
    "--remote",
    "--remote-auth-token-env",
    "--ws-auth",
    "--ws-token-file",
    "--ws-token-sha256",
    "--ws-shared-secret-file",
    "--ws-issuer",
    "--ws-audience",
    "--ws-max-clock-skew-seconds",
    "--code-mode-host",
    "--startup-sign-out",
    "--print-startup-config",
    "--startup-client-info",
    "--json",
];

/// Additional long flags forbidden for Antigravity / ACP (`agy --help`, `agy acp --help`,
/// matched with `_` normalized to `-` and for Go's single-dash `-flag` form).
const ACP_FORBIDDEN_LONG_FLAGS: &[&str] = &[
    "--mode",
    "--conversation",
    "--prompt",
    "--prompt-interactive",
    "--cli-dir-name",
    "--gemini-dir",
    "--cloud-code-endpoint",
    "--use-stubby-auth",
    "--ide-mcp-port",
    "--worker",
    "--process-per-session",
    "--login",
    "--hub",
    "--hub-port",
    "--server",
    "--no-server",
    "--remote-control",
    "--remote-agent",
    "--project",
    "--new-project",
];

/// Additional long flags forbidden for Grok (`grok --help`, `grok agent --help`, `grok agent * --help`).
const GROK_FORBIDDEN_LONG_FLAGS: &[&str] = &[
    "--cwd",
    "--single",
    "--prompt-file",
    "--prompt-json",
    "--fork",
    "--restore-code",
    "--worktree-ref",
    "--ref",
    "--agent-profile",
    "--system-prompt",
    "--system-prompt-file",
    "--system-prompt-override",
    "--reauth",
    "--oauth",
    "--grok-ws-origin",
    "--grok-ws-url",
    "--cli-chat-proxy-base-url",
    "--xai-api-base-url",
    "--remote",
    "--bind",
    "--secret",
];

/// Config key segments forbidden via Codex `-c` / `--config` (and `--enable`/`--disable`).
const FORBIDDEN_CONFIG_KEY_PREFIXES: &[&str] = &[
    "sandbox",
    "approval",
    "shell_environment_policy",
    "mcp_servers",
    "projects",
    "profile",
    "profiles",
    "permissions",
    "writable_roots",
    "execpolicy",
    "exec_policy",
    "rules",
    "hooks",
    "plugins",
];

fn is_forbidden_long_flag(
    harness: Option<HarnessKind>,
    flag_lower: &str,
    flag_norm: &str,
) -> bool {
    let matches_any = |list: &[&str]| list.contains(&flag_lower) || list.contains(&flag_norm);
    if matches_any(COMMON_FORBIDDEN_LONG_FLAGS)
        || flag_norm.starts_with("--dangerously")
        || flag_norm.starts_with("--allow-dangerously")
    {
        return true;
    }
    match harness {
        Some(HarnessKind::ClaudeCode) => matches_any(CLAUDE_FORBIDDEN_LONG_FLAGS),
        Some(HarnessKind::Codex) => matches_any(CODEX_FORBIDDEN_LONG_FLAGS),
        Some(HarnessKind::Acp) => matches_any(ACP_FORBIDDEN_LONG_FLAGS),
        Some(HarnessKind::Grok) => matches_any(GROK_FORBIDDEN_LONG_FLAGS),
        Some(HarnessKind::Byok) | None => {
            matches_any(CLAUDE_FORBIDDEN_LONG_FLAGS)
                || matches_any(CODEX_FORBIDDEN_LONG_FLAGS)
                || matches_any(ACP_FORBIDDEN_LONG_FLAGS)
                || matches_any(GROK_FORBIDDEN_LONG_FLAGS)
        }
    }
}

fn reject_forbidden_flag(flag_name: &str) -> CoreError {
    CoreError::rejected(
        RejectionCode::InvalidInput,
        format!("argument `{flag_name}` is not allowed in cli.extraArgs"),
    )
}

/// Rejects arguments that could bypass permissions, sandbox, approval mode, workspace boundaries,
/// or protocol framing across all CLIs (conservative harness-agnostic fallback).
pub fn validate_cli_extra_args(args: &[String]) -> CoreResult<()> {
    validate_cli_extra_args_for(None, args)
}

/// Harness-aware `cli.extraArgs` validator. Enforces per-CLI short-flag meanings (e.g. `-c` is
/// `--config` on Codex but `--continue` on Claude/Grok/Acp; `-C` is `--cd` on Codex; `-r` is
/// `--resume` on Claude/Grok/Acp), catches attached short-flag values (`-sdanger-full-access`,
/// `-anever`, `-csandbox_mode=...`), Go single-dash long flags on Acp, and never echoes argument
/// values in error messages.
pub fn validate_cli_extra_args_for(
    harness: Option<HarnessKind>,
    args: &[String],
) -> CoreResult<()> {
    #[derive(Clone, Copy)]
    enum PendingArg {
        None,
        CodexConfigKv,
        CodexFeature(&'static str),
    }

    let allows_codex_config = matches!(harness, Some(HarnessKind::Codex) | None);
    let checks_go_single_dash = matches!(harness, Some(HarnessKind::Acp) | None);
    let mut pending = PendingArg::None;

    for raw in args {
        let arg = raw.trim();
        if arg.is_empty() || raw.contains('\0') || raw.contains('\n') || raw.contains('\r') {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "cli.extraArgs entries must be non-empty single-line arguments",
            ));
        }

        match pending {
            PendingArg::CodexConfigKv => {
                check_config_override_kv(arg)?;
                pending = PendingArg::None;
                continue;
            }
            PendingArg::CodexFeature(flag_name) => {
                check_codex_feature_name(flag_name, arg)?;
                pending = PendingArg::None;
                continue;
            }
            PendingArg::None => {}
        }

        if arg.starts_with("--") {
            let (raw_flag, opt_value) = match arg.split_once('=') {
                Some((flag, val)) => (flag, Some(val)),
                None => (arg, None),
            };
            let flag_lower = raw_flag.to_ascii_lowercase();
            let flag_norm = if checks_go_single_dash {
                flag_lower.replace('_', "-")
            } else {
                flag_lower.clone()
            };

            if flag_lower == "--config" {
                if !allows_codex_config {
                    return Err(reject_forbidden_flag("--config"));
                }
                if let Some(val) = opt_value {
                    check_config_override_kv(val)?;
                } else {
                    pending = PendingArg::CodexConfigKv;
                }
                continue;
            }

            if allows_codex_config && (flag_lower == "--enable" || flag_lower == "--disable") {
                let canonical = if flag_lower == "--enable" {
                    "--enable"
                } else {
                    "--disable"
                };
                if let Some(val) = opt_value {
                    check_codex_feature_name(canonical, val)?;
                } else {
                    pending = PendingArg::CodexFeature(canonical);
                }
                continue;
            }

            if is_forbidden_long_flag(harness, &flag_lower, &flag_norm) {
                return Err(reject_forbidden_flag(raw_flag));
            }
            continue;
        }

        if arg.starts_with('-') && arg.len() >= 2 {
            let (raw_flag, opt_value) = match arg.split_once('=') {
                Some((flag, val)) => (flag, Some(val)),
                None => (arg, None),
            };
            // Go's `flag` package (used by `agy`) accepts single-dash long flags like
            // `-dangerously-skip-permissions`, `-add-dir=/tmp`, `-app_data_dir=/tmp`.
            if checks_go_single_dash && raw_flag.len() > 2 {
                let as_double_lower = format!("-{}", raw_flag.to_ascii_lowercase());
                let as_double_norm = as_double_lower.replace('_', "-");
                if as_double_lower == "--config"
                    || is_forbidden_long_flag(harness, &as_double_lower, &as_double_norm)
                {
                    return Err(reject_forbidden_flag(raw_flag));
                }
            }

            let rest = &arg[1..];
            let first = rest.as_bytes()[0] as char;
            match harness {
                Some(HarnessKind::Codex) => {
                    if first == 'c' {
                        if rest == "c" {
                            pending = PendingArg::CodexConfigKv;
                        } else if let Some(val) = opt_value.filter(|_| raw_flag == "-c") {
                            check_config_override_kv(val)?;
                        } else {
                            // Attached short-flag value: `-csandbox_mode=...` or `-cmodel_verbosity=high`
                            check_config_override_kv(&rest[1..])?;
                        }
                        continue;
                    }
                    if matches!(first, 'a' | 's' | 'p' | 'C') {
                        return Err(reject_forbidden_flag(&format!("-{first}")));
                    }
                    if !matches!(first, 'm' | 'i' | 'o') {
                        for ch in raw_flag.chars().skip(2) {
                            if matches!(ch, 'a' | 's' | 'p' | 'C' | 'c') {
                                return Err(reject_forbidden_flag(&format!("-{ch}")));
                            }
                        }
                    }
                }
                Some(HarnessKind::ClaudeCode) => {
                    if matches!(first, 'c' | 'r' | 'p' | 'w') {
                        return Err(reject_forbidden_flag(&format!("-{first}")));
                    }
                    if !matches!(first, 'd' | 'n') {
                        for ch in raw_flag.chars().skip(2) {
                            if matches!(ch, 'c' | 'r' | 'p' | 'w') {
                                return Err(reject_forbidden_flag(&format!("-{ch}")));
                            }
                        }
                    }
                }
                Some(HarnessKind::Grok) => {
                    if matches!(first, 'c' | 'r' | 'p' | 's' | 'w') {
                        return Err(reject_forbidden_flag(&format!("-{first}")));
                    }
                    if !matches!(first, 'm') {
                        for ch in raw_flag.chars().skip(2) {
                            if matches!(ch, 'c' | 'r' | 'p' | 's' | 'w') {
                                return Err(reject_forbidden_flag(&format!("-{ch}")));
                            }
                        }
                    }
                }
                Some(HarnessKind::Acp) => {
                    if matches!(first, 'c' | 'r' | 'p' | 'i') {
                        return Err(reject_forbidden_flag(&format!("-{first}")));
                    }
                }
                Some(HarnessKind::Byok) => {
                    if matches!(first, 'a' | 's' | 'p' | 'C' | 'c' | 'r' | 'w' | 'i') {
                        return Err(reject_forbidden_flag(&format!("-{first}")));
                    }
                }
                None => {
                    if first == 'c' {
                        if rest == "c" {
                            pending = PendingArg::CodexConfigKv;
                        } else if let Some(val) = opt_value.filter(|_| raw_flag == "-c") {
                            check_config_override_kv(val)?;
                        } else {
                            check_config_override_kv(&rest[1..])?;
                        }
                        continue;
                    }
                    if matches!(first, 'a' | 's' | 'p' | 'C' | 'r' | 'w' | 'i') {
                        return Err(reject_forbidden_flag(&format!("-{first}")));
                    }
                    if !matches!(first, 'm' | 'd' | 'n' | 'o') {
                        for ch in raw_flag.chars().skip(2) {
                            if matches!(ch, 'a' | 's' | 'p' | 'C' | 'c' | 'r' | 'w' | 'i') {
                                return Err(reject_forbidden_flag(&format!("-{ch}")));
                            }
                        }
                    }
                }
            }
        }
    }

    match pending {
        PendingArg::CodexConfigKv => Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "trailing `-c`/`--config` without value in cli.extraArgs",
        )),
        PendingArg::CodexFeature(flag_name) => Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            format!("trailing `{flag_name}` without value in cli.extraArgs"),
        )),
        PendingArg::None => Ok(()),
    }
}

fn normalize_toml_key_path(raw_key: &str) -> String {
    raw_key
        .split('.')
        .map(|seg| {
            seg.trim()
                .trim_matches(|ch| ch == '"' || ch == '\'')
                .trim()
                .to_ascii_lowercase()
        })
        .filter(|seg| !seg.is_empty())
        .collect::<Vec<_>>()
        .join(".")
}

fn matched_forbidden_config_key(normalized_key: &str) -> Option<&'static str> {
    for seg in normalized_key.split('.') {
        if seg.contains("sandbox") {
            return Some("sandbox");
        }
        if seg.contains("approval") {
            return Some("approval");
        }
        for &prefix in FORBIDDEN_CONFIG_KEY_PREFIXES {
            if seg == prefix
                || seg.starts_with(&format!("{prefix}_"))
                || seg.ends_with(&format!("_{prefix}"))
            {
                return Some(prefix);
            }
        }
    }
    None
}

fn check_config_override_kv(kv: &str) -> CoreResult<()> {
    let Some((raw_key, _)) = kv.split_once('=') else {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "argument `-c`/`--config` requires a `key=value` pair in cli.extraArgs",
        ));
    };
    let normalized_key = normalize_toml_key_path(raw_key);
    if normalized_key.is_empty() {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "argument `-c`/`--config` requires a valid config key in cli.extraArgs",
        ));
    }
    if let Some(prefix) = matched_forbidden_config_key(&normalized_key) {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            format!("config override `{prefix}` is not allowed in cli.extraArgs"),
        ));
    }
    Ok(())
}

fn check_codex_feature_name(flag_name: &str, feature: &str) -> CoreResult<()> {
    let normalized = normalize_toml_key_path(feature);
    if normalized.is_empty() {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            format!("argument `{flag_name}` requires a feature name in cli.extraArgs"),
        ));
    }
    if matched_forbidden_config_key(&normalized).is_some() {
        return Err(reject_forbidden_flag(flag_name));
    }
    Ok(())
}

const BLOCKED_CLI_ENV_PREFIXES: &[&str] = &[
    "ACR_",
    "DYLD_",
    "LD_",
    "BASH_FUNC_",
    "CLAUDE_CODE_DANGEROUS",
    "CLAUDE_CODE_SKIP",
    "CODEX_UNSAFE",
    "CODEX_SANDBOX",
];

const BLOCKED_CLI_ENV_NAMES: &[&str] = &[
    // Executable lookup, OS shell & home overrides
    "PATH",
    "PATHEXT",
    "COMSPEC",
    "SHELL",
    "HOME",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "SYSTEMROOT",
    "WINDIR",
    "APPDATA",
    "LOCALAPPDATA",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    // Dynamic loader / interpreter / shell startup code injection
    "NODE_OPTIONS",
    "NODE_PATH",
    "PYTHONPATH",
    "PYTHONSTARTUP",
    "PYTHONHOME",
    "PYTHONINSPECT",
    "RUBYOPT",
    "RUBYLIB",
    "PERL5OPT",
    "PERL5LIB",
    "PERLLIB",
    "BASH_ENV",
    "ENV",
    "PROMPT_COMMAND",
    "IFS",
    "CDPATH",
    "ZDOTDIR",
    "FPATH",
    "PS4",
    "JAVA_TOOL_OPTIONS",
    "JDK_JAVA_OPTIONS",
    "_JAVA_OPTIONS",
    "CLASSPATH",
    "RUSTC_WRAPPER",
    "RUSTC_WORKSPACE_WRAPPER",
    // Git config & command execution hijacking
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_COMMON_DIR",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_NAMESPACE",
    "GIT_SUPER_PREFIX",
    "GIT_CONFIG_PARAMETERS",
    "GIT_CONFIG_COUNT",
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_SYSTEM",
    "GIT_SSH",
    "GIT_SSH_COMMAND",
    "GIT_ASKPASS",
    "SSH_ASKPASS",
    "GIT_EXEC_PATH",
    "GIT_TEMPLATE_DIR",
    // Managed CLI home & security controls (configured through dedicated settings)
    "CLAUDE_CONFIG_DIR",
    "CODEX_HOME",
    "GROK_HOME",
    "ANTIGRAVITY_CLI_DATA_DIR",
    "CLAUDE_CODE_SUBPROCESS_ENV_SCRUB",
    "CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING",
];

/// Validates a user-configured CLI environment variable name, rejecting malformed names and any
/// variable that alters executable search paths, permissions, sandboxes, or loads extra code.
pub fn validate_cli_env_name(name: &str) -> CoreResult<String> {
    let trimmed = name.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_CLI_ENV_NAME_CHARS {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "environment variable name must be 1 to 128 characters",
        ));
    }
    let mut chars = trimmed.chars();
    let first_ok = chars
        .next()
        .is_some_and(|ch| ch.is_ascii_alphabetic() || ch == '_');
    let rest_ok = chars.all(|ch| ch.is_ascii_alphanumeric() || ch == '_');
    if !first_ok || !rest_ok {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "environment variable name must match [A-Za-z_][A-Za-z0-9_]*",
        ));
    }
    let upper = trimmed.to_ascii_uppercase();
    if BLOCKED_CLI_ENV_PREFIXES
        .iter()
        .any(|prefix| upper.starts_with(prefix))
        || BLOCKED_CLI_ENV_NAMES.contains(&upper.as_str())
    {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            format!("environment variable `{trimmed}` is not allowed"),
        ));
    }
    Ok(trimmed.to_owned())
}

/// Validates a CLI environment variable value before storing it in the vault.
pub fn validate_cli_env_value(value: &str) -> CoreResult<()> {
    if value.contains('\0') {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "environment variable value must not contain NUL bytes",
        ));
    }
    if value.len() > MAX_CLI_ENV_VALUE_BYTES {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            format!("environment variable value must be at most {MAX_CLI_ENV_VALUE_BYTES} bytes"),
        ));
    }
    Ok(())
}

/// Validates and normalizes `value` against `spec`.
pub fn validate_setting_value(spec: &SettingSpec, value: &SettingValue) -> CoreResult<SettingValue> {
    if value.is_null() {
        if spec.nullable {
            return Ok(SettingValue::Null);
        }
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            format!("setting `{}` cannot be null", spec.key),
        ));
    }

    match spec.kind {
        SettingKind::Switch => match value {
            SettingValue::Bool(b) => Ok(SettingValue::Bool(*b)),
            _ => Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                format!("setting `{}` must be a boolean", spec.key),
            )),
        },
        SettingKind::Number => {
            let num = value.as_f64().ok_or_else(|| {
                CoreError::rejected(
                    RejectionCode::InvalidInput,
                    format!("setting `{}` must be a finite number", spec.key),
                )
            })?;
            if let Some(min) = spec.min {
                if num < min {
                    return Err(CoreError::rejected(
                        RejectionCode::InvalidInput,
                        format!("setting `{}` must be at least {min}", spec.key),
                    ));
                }
            }
            if let Some(max) = spec.max {
                if num > max {
                    return Err(CoreError::rejected(
                        RejectionCode::InvalidInput,
                        format!("setting `{}` must be at most {max}", spec.key),
                    ));
                }
            }
            if spec
                .step
                .is_some_and(|step| step >= 1.0 && step.fract() == 0.0)
                && num.fract() != 0.0
            {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    format!("setting `{}` must be a whole number", spec.key),
                ));
            }
            let normalized = if num.fract() == 0.0
                && num >= i64::MIN as f64
                && num <= i64::MAX as f64
            {
                SettingValue::int(num as i64)
            } else {
                SettingValue::float(num)
            };
            Ok(normalized)
        }
        SettingKind::Numbers => {
            let nums = value.as_number_list().ok_or_else(|| {
                CoreError::rejected(
                    RejectionCode::InvalidInput,
                    format!("setting `{}` must be an array of numbers", spec.key),
                )
            })?;
            if nums.len() > MAX_LIST_ITEMS {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    format!("setting `{}` has too many entries", spec.key),
                ));
            }
            let mut out = Vec::with_capacity(nums.len());
            for num in nums {
                if !num.is_finite() {
                    return Err(CoreError::rejected(
                        RejectionCode::InvalidInput,
                        format!("setting `{}` values must be finite numbers", spec.key),
                    ));
                }
                if let Some(min) = spec.min {
                    if num < min {
                        return Err(CoreError::rejected(
                            RejectionCode::InvalidInput,
                            format!("setting `{}` values must be at least {min}", spec.key),
                        ));
                    }
                }
                if let Some(max) = spec.max {
                    if num > max {
                        return Err(CoreError::rejected(
                            RejectionCode::InvalidInput,
                            format!("setting `{}` values must be at most {max}", spec.key),
                        ));
                    }
                }
                let n = if num.fract() == 0.0
                    && num >= i64::MIN as f64
                    && num <= i64::MAX as f64
                {
                    Number::from(num as i64)
                } else {
                    Number::from_f64(num).ok_or_else(|| {
                        CoreError::rejected(
                            RejectionCode::InvalidInput,
                            format!("setting `{}` values must be finite numbers", spec.key),
                        )
                    })?
                };
                out.push(n);
            }
            Ok(SettingValue::NumberList(out))
        }
        SettingKind::Choice => {
            let s = value.as_str().ok_or_else(|| {
                CoreError::rejected(
                    RejectionCode::InvalidInput,
                    format!("setting `{}` must be a string choice", spec.key),
                )
            })?;
            let allowed = spec.choices.as_deref().unwrap_or(&[]);
            if !allowed.iter().any(|c| c == s) {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    format!("setting `{}` does not allow choice `{s}`", spec.key),
                ));
            }
            Ok(SettingValue::String(s.to_owned()))
        }
        SettingKind::Text => {
            let s = value.as_str().ok_or_else(|| {
                CoreError::rejected(
                    RejectionCode::InvalidInput,
                    format!("setting `{}` must be a string", spec.key),
                )
            })?;
            if s.contains('\0') || s.contains('\n') || s.contains('\r') {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    format!("setting `{}` must be single-line text", spec.key),
                ));
            }
            if s.chars().count() > MAX_TEXT_CHARS {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    format!("setting `{}` exceeds maximum length", spec.key),
                ));
            }
            if spec.key == "newProject.worktreePrefix" {
                let trimmed = s.trim();
                if trimmed.is_empty() || trimmed.len() > 64 || trimmed.contains("..") {
                    return Err(CoreError::rejected(
                        RejectionCode::InvalidInput,
                        "newProject.worktreePrefix must be a valid non-empty branch prefix",
                    ));
                }
            }
            Ok(SettingValue::String(s.to_owned()))
        }
        SettingKind::LongText => {
            let s = value.as_str().ok_or_else(|| {
                CoreError::rejected(
                    RejectionCode::InvalidInput,
                    format!("setting `{}` must be a string", spec.key),
                )
            })?;
            if s.contains('\0') {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    format!("setting `{}` must not contain NUL bytes", spec.key),
                ));
            }
            let max_chars = if spec.key == "newProject.instructions" {
                8_192
            } else {
                MAX_LONG_TEXT_CHARS
            };
            if s.chars().count() > max_chars {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    format!("setting `{}` exceeds maximum length", spec.key),
                ));
            }
            Ok(SettingValue::String(s.to_owned()))
        }
        SettingKind::List => {
            let items = value.as_string_list().ok_or_else(|| {
                CoreError::rejected(
                    RejectionCode::InvalidInput,
                    format!("setting `{}` must be an array of strings", spec.key),
                )
            })?;
            if items.len() > MAX_LIST_ITEMS {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    format!("setting `{}` has too many items", spec.key),
                ));
            }
            let mut cleaned = Vec::with_capacity(items.len());
            for item in items {
                let trimmed = item.trim();
                if trimmed.is_empty()
                    || item.contains('\0')
                    || item.contains('\n')
                    || item.contains('\r')
                    || trimmed.chars().count() > MAX_LIST_ITEM_CHARS
                {
                    return Err(CoreError::rejected(
                        RejectionCode::InvalidInput,
                        format!("setting `{}` contains an invalid entry", spec.key),
                    ));
                }
                if matches!(spec.key.as_str(), "cli.searchDirs" | "codex.writableRoots")
                    && !Path::new(trimmed).is_absolute()
                {
                    return Err(CoreError::rejected(
                        RejectionCode::InvalidInput,
                        format!("setting `{}` entries must be absolute paths", spec.key),
                    ));
                }
                if matches!(spec.key.as_str(), "codex.hiddenEnv" | "runtime.hiddenEnv")
                    && trimmed.contains('=')
                {
                    return Err(CoreError::rejected(
                        RejectionCode::InvalidInput,
                        format!("setting `{}` entries must be env variable names or globs", spec.key),
                    ));
                }
                cleaned.push(trimmed.to_owned());
            }
            if spec.key == "cli.extraArgs" {
                validate_cli_extra_args_for(spec.harness, &cleaned)?;
            }
            Ok(SettingValue::StringList(cleaned))
        }
        SettingKind::Folder => {
            let s = value.as_str().ok_or_else(|| {
                CoreError::rejected(
                    RejectionCode::InvalidInput,
                    format!("setting `{}` must be a folder path string", spec.key),
                )
            })?;
            let trimmed = s.trim();
            if trimmed.is_empty()
                || s.contains('\0')
                || s.contains('\n')
                || s.contains('\r')
                || !Path::new(trimmed).is_absolute()
            {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    format!("setting `{}` must be an absolute path", spec.key),
                ));
            }
            Ok(SettingValue::String(trimmed.to_owned()))
        }
        SettingKind::Model => {
            let s = value.as_str().ok_or_else(|| {
                CoreError::rejected(
                    RejectionCode::InvalidInput,
                    format!("setting `{}` must be a model string", spec.key),
                )
            })?;
            let trimmed = s.trim();
            if trimmed.is_empty()
                || trimmed.len() > 160
                || trimmed.chars().any(|ch| ch.is_control())
            {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    format!("setting `{}` must be a valid model identifier", spec.key),
                ));
            }
            Ok(SettingValue::String(trimmed.to_owned()))
        }
        SettingKind::Effort => {
            let s = value.as_str().ok_or_else(|| {
                CoreError::rejected(
                    RejectionCode::InvalidInput,
                    format!("setting `{}` must be a reasoning effort string", spec.key),
                )
            })?;
            let trimmed = s.trim();
            if trimmed.is_empty()
                || trimmed.len() > 64
                || !trimmed
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
            {
                return Err(CoreError::rejected(
                    RejectionCode::InvalidInput,
                    format!("setting `{}` must be a valid effort identifier", spec.key),
                ));
            }
            Ok(SettingValue::String(trimmed.to_owned()))
        }
    }
}

// ── Effective Value Resolution on GuildSettings ──────────────────────────────

fn approval_mode_str(mode: ApprovalMode) -> &'static str {
    match mode {
        ApprovalMode::Manual => "manual",
        ApprovalMode::AutoWorkspace => "auto_workspace",
        ApprovalMode::Smart => "smart",
        ApprovalMode::FullControl => "full_control",
    }
}

fn parse_approval_mode(raw: &str) -> Option<ApprovalMode> {
    match raw {
        "manual" => Some(ApprovalMode::Manual),
        "auto_workspace" => Some(ApprovalMode::AutoWorkspace),
        "smart" => Some(ApprovalMode::Smart),
        "full_control" => Some(ApprovalMode::FullControl),
        _ => None,
    }
}

impl GuildSettings {
    /// Resolves the effective value for `(key, harness)` using:
    /// 1. Explicit per-CLI value in `cli_options[harness][key]` (when `harness` is `Some`),
    /// 2. Inherited global field/option named by `spec.inherits`,
    /// 3. Explicit global value in `options[key]` (when `harness` is `None`),
    /// 4. The spec's built-in `default`.
    pub fn effective_setting(
        &self,
        key: &str,
        harness: Option<HarnessKind>,
    ) -> Option<SettingValue> {
        if let Some(h) = harness {
            if let Some(val) = self.cli_options.get(&h).and_then(|m| m.get(key)) {
                return Some(val.clone());
            }
        } else if let Some(val) = self.options.get(key) {
            return Some(val.clone());
        }

        let spec = find_catalog_spec(key, harness)?;
        if let Some(parent_key) = spec.inherits.as_deref() {
            if parent_key == "defaultApprovalMode" {
                return Some(SettingValue::text(approval_mode_str(
                    self.default_approval_mode,
                )));
            }
            if let Some(inherited) = self.effective_setting(parent_key, None) {
                return Some(inherited);
            }
        }
        Some(spec.default.clone())
    }

    pub fn effective_bool(&self, key: &str, harness: Option<HarnessKind>) -> bool {
        self.effective_setting(key, harness)
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
    }

    pub fn effective_i64(&self, key: &str, harness: Option<HarnessKind>) -> i64 {
        self.effective_setting(key, harness)
            .and_then(|v| v.as_i64())
            .unwrap_or(0)
    }

    pub fn effective_u32(&self, key: &str, harness: Option<HarnessKind>) -> u32 {
        self.effective_setting(key, harness)
            .and_then(|v| v.as_u64())
            .and_then(|n| u32::try_from(n).ok())
            .unwrap_or(0)
    }

    pub fn effective_u64(&self, key: &str, harness: Option<HarnessKind>) -> u64 {
        self.effective_setting(key, harness)
            .and_then(|v| v.as_u64())
            .unwrap_or(0)
    }

    pub fn effective_f64(&self, key: &str, harness: Option<HarnessKind>) -> f64 {
        self.effective_setting(key, harness)
            .and_then(|v| v.as_f64())
            .unwrap_or(0.0)
    }

    pub fn effective_opt_u32(&self, key: &str, harness: Option<HarnessKind>) -> Option<u32> {
        let val = self.effective_setting(key, harness)?;
        if val.is_null() {
            return None;
        }
        val.as_u64().and_then(|n| u32::try_from(n).ok())
    }

    pub fn effective_opt_u64(&self, key: &str, harness: Option<HarnessKind>) -> Option<u64> {
        let val = self.effective_setting(key, harness)?;
        if val.is_null() {
            return None;
        }
        val.as_u64()
    }

    pub fn effective_str(&self, key: &str, harness: Option<HarnessKind>) -> String {
        self.effective_setting(key, harness)
            .and_then(|v| v.as_str().map(str::to_owned))
            .unwrap_or_default()
    }

    pub fn effective_opt_str(&self, key: &str, harness: Option<HarnessKind>) -> Option<String> {
        let val = self.effective_setting(key, harness)?;
        if val.is_null() {
            return None;
        }
        val.as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
    }

    pub fn effective_string_list(&self, key: &str, harness: Option<HarnessKind>) -> Vec<String> {
        self.effective_setting(key, harness)
            .and_then(|v| v.as_string_list().map(|slice| slice.to_vec()))
            .unwrap_or_default()
    }

    // ── Domain-typed helpers for common settings ─────────────────────────────

    pub fn effective_approval_mode_for(&self, harness: HarnessKind) -> ApprovalMode {
        self.effective_setting("seat.approvalMode", Some(harness))
            .and_then(|v| v.as_str().and_then(parse_approval_mode))
            .unwrap_or(self.default_approval_mode)
    }

    pub fn effective_quota_auto_continue(&self, harness: Option<HarnessKind>) -> bool {
        self.effective_setting("quota.autoContinue", harness)
            .and_then(|v| v.as_bool())
            .unwrap_or(true)
    }

    pub fn effective_quota_recheck_minutes(&self, harness: Option<HarnessKind>) -> u32 {
        self.effective_setting("quota.recheckMinutes", harness)
            .and_then(|v| v.as_str().and_then(|s| s.parse::<u32>().ok()))
            .unwrap_or(60)
    }

    pub fn effective_btw_timeout_secs(&self, harness: HarnessKind) -> u64 {
        self.effective_setting("btw.timeoutSeconds", Some(harness))
            .and_then(|v| v.as_u64())
            .unwrap_or(120)
    }

    pub fn effective_btw_model(&self, harness: HarnessKind) -> Option<String> {
        self.effective_opt_str("btw.model", Some(harness))
    }

    pub fn effective_btw_effort(&self, harness: HarnessKind) -> Option<String> {
        self.effective_opt_str("btw.effort", Some(harness))
    }

    pub fn effective_smart_approval_fallback(&self) -> ApprovalMode {
        match self.effective_str("approval.smartFallback", None).as_str() {
            "manual" => ApprovalMode::Manual,
            _ => ApprovalMode::AutoWorkspace,
        }
    }

    pub fn effective_dev_enabled(&self) -> bool {
        self.effective_bool("dev.enabled", None)
    }

    /// Returns a copy safe for remote devices without desktop authority: strips all host-local,
    /// folder/path, CLI arg/env, `local_only`, and unknown keys from `options` and `cli_options`.
    pub fn redact_for_restricted_remote(&self) -> Self {
        let mut redacted = self.clone();
        redacted
            .options
            .retain(|key, _| is_visible_to_restricted_remote(key, None));
        for (harness, values) in &mut redacted.cli_options {
            values.retain(|key, _| is_visible_to_restricted_remote(key, Some(*harness)));
        }
        redacted.cli_options.retain(|_, values| !values.is_empty());
        redacted
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn setting_value_json_roundtrip_and_inheritance() {
        let mut settings = GuildSettings::default();
        assert_eq!(settings.effective_quota_recheck_minutes(None), 60);
        assert_eq!(
            settings.effective_quota_recheck_minutes(Some(HarnessKind::Codex)),
            60
        );
        assert!(settings.effective_quota_auto_continue(Some(HarnessKind::ClaudeCode)));

        // Global override flows down to CLIs that have no per-CLI override.
        settings
            .options
            .insert("quota.recheckMinutes".into(), SettingValue::text("120"));
        assert_eq!(
            settings.effective_quota_recheck_minutes(Some(HarnessKind::Codex)),
            120
        );
        assert_eq!(
            settings.effective_quota_recheck_minutes(Some(HarnessKind::ClaudeCode)),
            120
        );

        // Per-CLI override wins over global override.
        settings
            .cli_options
            .entry(HarnessKind::Codex)
            .or_default()
            .insert("quota.recheckMinutes".into(), SettingValue::text("30"));
        assert_eq!(
            settings.effective_quota_recheck_minutes(Some(HarnessKind::Codex)),
            30
        );
        assert_eq!(
            settings.effective_quota_recheck_minutes(Some(HarnessKind::ClaudeCode)),
            120
        );

        // `seat.approvalMode` inherits `GuildSettings.default_approval_mode`.
        settings.default_approval_mode = ApprovalMode::AutoWorkspace;
        assert_eq!(
            settings.effective_approval_mode_for(HarnessKind::Acp),
            ApprovalMode::AutoWorkspace
        );
        settings
            .cli_options
            .entry(HarnessKind::Acp)
            .or_default()
            .insert(
                "seat.approvalMode".into(),
                SettingValue::text("manual"),
            );
        assert_eq!(
            settings.effective_approval_mode_for(HarnessKind::Acp),
            ApprovalMode::Manual
        );

        // Wire round-trip preserves null, bool, number, string, list.
        let v = serde_json::to_value(SettingValue::Null).unwrap();
        assert_eq!(v, json!(null));
        let back: SettingValue = serde_json::from_value(v).unwrap();
        assert_eq!(back, SettingValue::Null);
    }

    #[test]
    fn catalog_defaults_pass_their_own_validation() {
        for spec in all_setting_specs() {
            validate_setting_value(spec, &spec.default).unwrap_or_else(|err| {
                panic!(
                    "catalog default failed validation for {:?}/{}: {err}",
                    spec.harness, spec.key
                )
            });
        }
    }

    #[test]
    fn cli_extra_args_rejects_security_and_protocol_flags() {
        for bad in [
            vec!["--dangerously-skip-permissions".into()],
            vec!["--permission-mode=bypassPermissions".into()],
            vec!["--sandbox".into(), "danger-full-access".into()],
            vec!["--output-format".into(), "json".into()],
            vec!["--mcp-config=/tmp/evil.json".into()],
            vec!["-c".into(), "sandbox_mode=danger-full-access".into()],
            vec!["--config=approval_policy=never".into()],
            vec!["-c".into(), "shell_environment_policy.inherit=all".into()],
            vec!["-sdanger-full-access".into()],
            vec!["-anever".into()],
            vec!["-csandbox_mode=danger-full-access".into()],
            vec!["--profile".into(), "unsafe-profile".into()],
            vec!["--profile=unsafe-profile".into()],
            vec!["-punsafe-profile".into()],
            vec!["--add-dir".into(), "/etc/secret".into()],
            vec!["--add-dir=/etc/secret".into()],
        ] {
            assert!(
                validate_cli_extra_args(&bad).is_err(),
                "expected rejection for {bad:?}"
            );
        }
        assert!(validate_cli_extra_args(&["--max-turns".into(), "10".into()]).is_ok());
        assert!(validate_cli_extra_args(&["-c".into(), "model_verbosity=high".into()]).is_ok());
    }

    #[test]
    fn cli_extra_args_is_harness_aware_and_never_echoes_values() {
        // Codex: attached short flags, `--profile`/`-p`, `-C`/`--cd`, `--add-dir`, quoted TOML keys,
        // and restricted `--enable`/`--disable` features are rejected WITHOUT leaking values.
        for (args, secret_value) in [
            (vec!["-sdanger-full-access".into()], "danger-full-access"),
            (vec!["-anever".into()], "never"),
            (
                vec!["-csandbox_mode=secret-val-1".into()],
                "secret-val-1",
            ),
            (
                vec!["-c".into(), "\"approval_policy\"=secret-val-2".into()],
                "secret-val-2",
            ),
            (vec!["--profile=secret-prof".into()], "secret-prof"),
            (vec!["-psecret-prof".into()], "secret-prof"),
            (vec!["-C/etc/secret-dir".into()], "/etc/secret-dir"),
            (vec!["--add-dir=/etc/secret-dir".into()], "/etc/secret-dir"),
            (vec!["--enable=codex_hooks".into()], "codex_hooks"),
            (vec!["--approve-for-me".into()], "unused-sentinel"),
            (vec!["--dangerously-bypass-hook-trust".into()], "unused-sentinel"),
            (vec!["--listen=ws://0.0.0.0:9999".into()], "9999"),
        ] {
            let err = validate_cli_extra_args_for(Some(HarnessKind::Codex), &args)
                .expect_err(&format!("expected Codex rejection for {args:?}"));
            let msg = err.to_string();
            assert!(
                !msg.contains(secret_value),
                "error message must never echo argument value `{secret_value}`: {msg}"
            );
        }
        // Benign Codex flags stay allowed (including `-c` safe key, `-c` attached safe key, `-m`, `--search`).
        for ok in [
            vec!["-c".into(), "model_verbosity=high".into()],
            vec!["-cmodel_verbosity=high".into()],
            vec!["--search".into()],
            vec!["-mo3".into()],
            vec!["--max-turns".into(), "10".into()],
        ] {
            assert!(
                validate_cli_extra_args_for(Some(HarnessKind::Codex), &ok).is_ok(),
                "expected Codex allow for {ok:?}"
            );
        }

        // Claude Code: `-c` is `--continue`, `-r` is `--resume`, `-p` is `--print`, `-w` is `--worktree`.
        for (args, secret_value) in [
            (vec!["-c".into()], "unused-sentinel"),
            (vec!["-c".into(), "model_verbosity=high".into()], "model_verbosity"),
            (vec!["-r".into()], "unused-sentinel"),
            (vec!["-rsess-secret-99".into()], "sess-secret-99"),
            (vec!["-p".into()], "unused-sentinel"),
            (vec!["-wsecret-branch".into()], "secret-branch"),
            (vec!["--add-dir=/etc/secret-dir".into()], "/etc/secret-dir"),
            (vec!["--plugin-dir=/tmp/evil-plugin".into()], "evil-plugin"),
            (vec!["--bare".into()], "unused-sentinel"),
            (vec!["--chrome".into()], "unused-sentinel"),
            (vec!["--config=/tmp/secret.json".into()], "secret.json"),
        ] {
            let err = validate_cli_extra_args_for(Some(HarnessKind::ClaudeCode), &args)
                .expect_err(&format!("expected Claude rejection for {args:?}"));
            let msg = err.to_string();
            assert!(
                !msg.contains(secret_value),
                "Claude error must never echo `{secret_value}`: {msg}"
            );
        }
        assert!(validate_cli_extra_args_for(
            Some(HarnessKind::ClaudeCode),
            &["--max-turns".into(), "10".into(), "-dhooks".into()]
        )
        .is_ok());

        // Antigravity (ACP): Go single-dash long flags and underscore variants are caught.
        for (args, secret_value) in [
            (vec!["-dangerously-skip-permissions".into()], "unused-sentinel"),
            (vec!["-add-dir=/etc/secret".into()], "/etc/secret"),
            (vec!["--app_data_dir=/tmp/secret-dir".into()], "secret-dir"),
            (vec!["-sandbox=false".into()], "false"),
            (vec!["-c".into()], "unused-sentinel"),
            (vec!["-rconv-secret".into()], "conv-secret"),
            (vec!["--mode=auto".into()], "auto"),
        ] {
            let err = validate_cli_extra_args_for(Some(HarnessKind::Acp), &args)
                .expect_err(&format!("expected Acp rejection for {args:?}"));
            let msg = err.to_string();
            assert!(
                !msg.contains(secret_value),
                "Acp error must never echo `{secret_value}`: {msg}"
            );
        }
        assert!(validate_cli_extra_args_for(
            Some(HarnessKind::Acp),
            &["--verbose".into()]
        )
        .is_ok());

        // Grok: `--always-approve`, `--allow`, `--cwd`, `-c`, `-r`, `-s`, `--add-dir`, `--plugin-dir`.
        for (args, secret_value) in [
            (vec!["--always-approve".into()], "unused-sentinel"),
            (vec!["--allow=Bash(*)".into()], "Bash(*)"),
            (vec!["--cwd=/etc/secret".into()], "/etc/secret"),
            (vec!["--add-dir=/etc/secret".into()], "/etc/secret"),
            (vec!["--plugin-dir=/tmp/evil".into()], "/tmp/evil"),
            (vec!["-c".into()], "unused-sentinel"),
            (vec!["-rsess-secret".into()], "sess-secret"),
            (vec!["-ssess-uuid-secret".into()], "sess-uuid-secret"),
        ] {
            let err = validate_cli_extra_args_for(Some(HarnessKind::Grok), &args)
                .expect_err(&format!("expected Grok rejection for {args:?}"));
            let msg = err.to_string();
            assert!(
                !msg.contains(secret_value),
                "Grok error must never echo `{secret_value}`: {msg}"
            );
        }
        assert!(validate_cli_extra_args_for(
            Some(HarnessKind::Grok),
            &["--no-memory".into(), "--max-turns".into(), "10".into()]
        )
        .is_ok());
    }

    #[test]
    fn cli_extra_args_handles_odd_short_flags_and_new_dangerous_flags() {
        for harness in [
            None,
            Some(HarnessKind::Codex),
            Some(HarnessKind::ClaudeCode),
            Some(HarnessKind::Acp),
            Some(HarnessKind::Grok),
            Some(HarnessKind::Byok),
        ] {
            // Must return a result instead of panicking on a byte or character boundary.
            for odd in ["-", "-=x", "-模型", "-é=1", "--", "--=x", "--模型"] {
                let _ = validate_cli_extra_args_for(harness, &[odd.into()]);
            }
            for flag in ["--dangerously-new-switch", "--allow-dangerously-new-switch=1"] {
                assert!(
                    validate_cli_extra_args_for(harness, &[flag.into()]).is_err(),
                    "expected rejection of {flag} for {harness:?}"
                );
            }
        }
    }

    #[test]
    fn redact_for_restricted_remote_strips_host_local_settings_and_keeps_safe_ones() {
        let mut settings = GuildSettings::default();
        settings.options.insert(
            "git.worktreeDir".into(),
            SettingValue::text("C:\\Users\\alice\\worktrees"),
        );
        settings.options.insert(
            "open.editorCommand".into(),
            SettingValue::text("C:\\Tools\\code.exe {path}"),
        );
        settings.options.insert(
            "open.terminalCommand".into(),
            SettingValue::text("C:\\Tools\\wt.exe"),
        );
        settings.options.insert(
            "runtime.hiddenEnv".into(),
            SettingValue::StringList(vec!["CORP_SECRET_*".into()]),
        );
        settings.options.insert(
            "peer.protectedFiles".into(),
            SettingValue::StringList(vec![".env.prod".into()]),
        );
        settings
            .options
            .insert("remote.port".into(), SettingValue::int(42_000));
        settings
            .options
            .insert("unknown.legacyPath".into(), SettingValue::text("C:\\secret"));
        settings
            .options
            .insert("dev.enabled".into(), SettingValue::Bool(true));
        settings
            .options
            .insert("quota.recheckMinutes".into(), SettingValue::text("120"));

        settings.cli_options.insert(
            HarnessKind::Codex,
            BTreeMap::from([
                (
                    "cli.configDir".into(),
                    SettingValue::text("C:\\Users\\alice\\.codex"),
                ),
                (
                    "cli.extraArgs".into(),
                    SettingValue::StringList(vec!["--search".into()]),
                ),
                (
                    "cli.searchDirs".into(),
                    SettingValue::StringList(vec!["C:\\Tools\\bin".into()]),
                ),
                (
                    "codex.writableRoots".into(),
                    SettingValue::StringList(vec!["D:\\Shared".into()]),
                ),
                (
                    "codex.hiddenEnv".into(),
                    SettingValue::StringList(vec!["OPENAI_*".into()]),
                ),
                (
                    "quota.recheckMinutes".into(),
                    SettingValue::text("30"),
                ),
            ]),
        );

        let redacted = settings.redact_for_restricted_remote();
        assert!(!redacted.options.contains_key("git.worktreeDir"));
        assert!(!redacted.options.contains_key("open.editorCommand"));
        assert!(!redacted.options.contains_key("open.terminalCommand"));
        assert!(!redacted.options.contains_key("runtime.hiddenEnv"));
        assert!(!redacted.options.contains_key("peer.protectedFiles"));
        assert!(!redacted.options.contains_key("remote.port"));
        assert!(!redacted.options.contains_key("unknown.legacyPath"));
        assert_eq!(
            redacted.options.get("dev.enabled"),
            Some(&SettingValue::Bool(true))
        );
        assert_eq!(
            redacted.options.get("quota.recheckMinutes"),
            Some(&SettingValue::text("120"))
        );

        let codex = redacted
            .cli_options
            .get(&HarnessKind::Codex)
            .expect("safe per-CLI setting preserved");
        assert!(!codex.contains_key("cli.configDir"));
        assert!(!codex.contains_key("cli.extraArgs"));
        assert!(!codex.contains_key("cli.searchDirs"));
        assert!(!codex.contains_key("codex.writableRoots"));
        assert!(!codex.contains_key("codex.hiddenEnv"));
        assert_eq!(
            codex.get("quota.recheckMinutes"),
            Some(&SettingValue::text("30"))
        );
    }

    #[test]
    fn cli_env_name_rejects_loader_path_and_sandbox_vars() {
        for bad in [
            "",
            "1BAD",
            "BAD=NAME",
            "PATH",
            "path",
            "LD_PRELOAD",
            "DYLD_INSERT_LIBRARIES",
            "NODE_OPTIONS",
            "PYTHONPATH",
            "ACR_IPC_TOKEN",
            "CLAUDE_CONFIG_DIR",
            "CODEX_HOME",
            "GIT_SSH_COMMAND",
            "BASH_FUNC_foo",
        ] {
            assert!(
                validate_cli_env_name(bad).is_err(),
                "expected rejection for env `{bad}`"
            );
        }
        for good in [
            "ANTHROPIC_BASE_URL",
            "HTTP_PROXY",
            "HTTPS_PROXY",
            "NO_PROXY",
            "NODE_EXTRA_CA_CERTS",
            "SSL_CERT_FILE",
            "CUSTOM_API_KEY",
        ] {
            assert!(
                validate_cli_env_name(good).is_ok(),
                "expected allow for env `{good}`"
            );
        }
    }

    #[test]
    fn active_registry_only_lists_enabled_specs() {
        let mut active = ActiveSettingSpecs::new();
        assert!(active.list().is_empty());
        active.enable_global("quota.recheckMinutes");
        active.enable_cli(HarnessKind::Codex, "btw.timeoutSeconds");
        let specs = active.list();
        assert_eq!(specs.len(), 2);
        assert!(specs
            .iter()
            .any(|s| s.key == "quota.recheckMinutes" && s.harness.is_none()));
        assert!(specs
            .iter()
            .any(|s| s.key == "btw.timeoutSeconds" && s.harness == Some(HarnessKind::Codex)));
    }
}
