//! Pure-Rust Core Daemon library for Agent Connect: Re:Code.
//!
//! Can be embedded directly inside the Tauri v2 desktop shell OR launched
//! standalone via `agc-daemon` for headless/testing workflows.

pub mod companion;
pub mod config;
pub mod ipc;
pub mod scheduler;
pub mod state;
pub mod worktree;

pub use config::{DaemonConfig, IpcEndpoint};
pub use state::DaemonHandle;
