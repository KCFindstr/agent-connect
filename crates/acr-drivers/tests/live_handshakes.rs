//! Isolated live protocol smoke tests. Each starts the installed CLI with an empty temporary
//! home and sends initialization only. No model turns, auth or usage requests are issued.

use acr_drivers::acp::{AcpVendor, GenericAcpDriver};
use acr_drivers::claude::ClaudeCodeDriver;
use acr_drivers::codex::CodexDriver;

#[tokio::test]
#[ignore = "requires installed Codex CLI"]
async fn live_codex_initialize() {
    let (init, _) = CodexDriver::new()
        .probe_live_handshake()
        .await
        .expect("Codex initialize");
    assert!(!init.user_agent.is_empty());
}

#[tokio::test]
#[ignore = "requires installed Claude Code CLI"]
async fn live_claude_initialize() {
    let (init, _) = ClaudeCodeDriver::new()
        .probe_live_handshake()
        .await
        .expect("Claude initialize");
    assert!(init["models"].is_array());
}

#[tokio::test]
#[ignore = "requires installed Antigravity CLI"]
async fn live_agy_initialize() {
    let (init, _) = GenericAcpDriver::new(AcpVendor::Antigravity)
        .probe_live_handshake()
        .await
        .expect("ACP initialize");
    assert!(init.supports_resume());
    assert!(init.supports_agy_system_prompt_append());
    assert!(init.supports_agy_prompt_steering());
}
