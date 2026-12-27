//! Cross-adapter external behavior contract replay suite for `ClaudeCodeDriver`,
//! `CodexDriver`, and `GenericAcpDriver` (Antigravity + Grok).
//!
//! Organized by protocol (`claude`, `codex`, `acp`) over shared duplex/channel helpers
//! (`common`) inside a single integration test binary (`cross_adapter_contract_replay`).

mod acp;
mod claude;
mod codex;
mod common;
