//! Zero-token live handshake smoke tests against the real local binaries installed on this host:
//! - `codex.exe` (`0.167.0-alpha.3.2`) -> `initialize` + `initialized` + `account/rateLimits/read`
//! - `claude.exe` (`2.1.330`) -> `initialize` + `get_usage`
//! - `agy.exe` (`1.5.15`) -> `initialize` + `session/new`
//!
//! Marked `#[ignore]` so CI machines without vendor CLIs stay green. Run locally via:
//! `cargo test -p agc-drivers --test live_handshakes -- --ignored --nocapture`

use agc_drivers::acp::{AcpVendor, GenericAcpDriver};
use agc_drivers::claude::ClaudeCodeDriver;
use agc_drivers::codex::CodexDriver;
use agc_drivers::{AgentDriver, SchemaCompatibility};

#[tokio::test]
#[ignore = "requires local codex.exe binary"]
async fn live_codex_zero_token_handshake_and_rate_limits() {
    let driver = CodexDriver::new();
    let compat = driver
        .probe_compatibility()
        .await
        .expect("codex version probe");
    assert!(
        matches!(compat, SchemaCompatibility::Verified { .. }),
        "expected Verified codex compatibility, got {compat:?}"
    );
    let (init, rl) = driver
        .probe_live_handshake()
        .await
        .expect("codex app-server live handshake");
    println!(
        "[LIVE CODEX] userAgent={} ordinaryUsageAllowed={:?}",
        init.user_agent, rl.ordinary_usage_allowed
    );
    assert!(!init.user_agent.is_empty());
}

#[tokio::test]
#[ignore = "requires local claude.exe binary"]
async fn live_claude_zero_token_initialize_and_get_usage() {
    let driver = ClaudeCodeDriver::new();
    let compat = driver
        .probe_compatibility()
        .await
        .expect("claude version probe");
    assert!(
        matches!(compat, SchemaCompatibility::Verified { .. }),
        "expected Verified claude compatibility, got {compat:?}"
    );
    let (init, usage) = driver
        .probe_live_handshake()
        .await
        .expect("claude stream-json live handshake");
    let ver = init
        .get("claude_code_version")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let has_rate_limits = usage.get("rate_limits").is_some();
    println!("[LIVE CLAUDE] claude_code_version={ver} rate_limits_present={has_rate_limits}");
    assert!(!ver.is_empty());
    assert!(has_rate_limits);
}

#[tokio::test]
#[ignore = "requires local agy.exe binary"]
async fn live_agy_acp_zero_token_initialize_and_session_new() {
    let driver = GenericAcpDriver::new(AcpVendor::Antigravity);
    let compat = driver
        .probe_compatibility()
        .await
        .expect("agy version probe");
    assert!(
        matches!(compat, SchemaCompatibility::Verified { .. }),
        "expected Verified agy compatibility, got {compat:?}"
    );
    let (init, session_id) = driver
        .probe_live_handshake()
        .await
        .expect("agy acp live handshake");
    println!(
        "[LIVE AGY ACP] name={:?} version={:?} resume={} sysPromptAppend={} steer={} sessionId={session_id}",
        init.agent_info.as_ref().map(|i| &i.name),
        init.agent_info.as_ref().and_then(|i| i.version.as_deref()),
        init.supports_resume(),
        init.supports_agy_system_prompt_append(),
        init.supports_agy_prompt_steering(),
    );
    assert!(init.supports_resume());
    assert!(init.supports_agy_system_prompt_append());
    assert!(init.supports_agy_prompt_steering());
    assert!(!session_id.is_empty());
}
