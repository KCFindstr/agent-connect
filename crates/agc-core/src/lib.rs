//! Core domain contracts for Agent Connect: Re:Code.
//!
//! This crate is strictly isolated from harness I/O, HTTP/WebSocket servers,
//! and desktop shell APIs. Every downstream crate (`agc-drivers`, `agc-daemon`,
//! `agc-cli`, `src-tauri`) imports its canonical types from here.

pub mod causal;
pub mod commands;
pub mod domain;
pub mod error;
pub mod ids;
pub mod ledgers;
pub mod policy;
pub mod runtime;
pub mod store;
pub mod whiteboard;
