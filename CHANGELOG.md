# Changelog

All notable changes to **Agent Connect! Re: Code** are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.1] - 2026-12-15

First public alpha release, following the `0.1.0-rc.1` and `0.1.1-rc.1` release candidates.

### Fixed

- Windows uninstall preserves project folders and Git worktrees. Opting into data removal clears only the default profile's Companion credentials.
- Debian prereleases now sort before their final release. The `0.1.1~rc.1` package also sorts after the previously distributed `0.1.0-rc.1` package.
- Loading older chat messages continues across long runs of tool calls and thinking entries.
- New agents no longer show a false error when their starting persona was already saved.
- Corrected character design credits and bundled the license and attribution files.
- Updated the JSON parser to `serde_json` 1.0.157 and bundled SQLite to 3.54.1.

### Added

- **3D Guildhouse Campus & Build Mode:** Isometric Three.js Guildhouse renderer with three complete art packs (`pack-fantasy`, `pack-modern`, `pack-cyberpunk`), dynamic lighting moods, layered character rigs, animated subagent helpers (including reusable idle/sleeping state), interactive Build Mode with 4-direction rotation, presets, undo/redo, and `schemaVersion: 1` JSON layout import/export.
- **Multi-CLI Orchestration Drivers:** Native Rust drivers for **Claude Code**, **OpenAI Codex CLI**, and **Antigravity (`agy`) / ACP** with mid-turn steering, live plan/task checklists, native conversation/checkpoint rewind, semantic tool-command capsules, and 5-hour / 7-day quota indicators.
- **Guild Workbench & Whiteboard:** Multi-column docked/fullscreen workbench (up to 4 split panes, MRU tab history, per-tab scroll preservation), 3-column Guild Whiteboard (Comms Feed, multi-select Quest Board, sandboxed Pinned Artifacts with `acr-artifact://` isolation), line/region diff reviews, peer `ask`/`handoff` collaboration over `acr_world` MCP, and scheduled auto-wakes.
- **Persona Studio & Persistence:** Customizable companion personas persisted in SQLite (`custom_personas`), SQLite WAL storage with `PRAGMA user_version` schema management, automated `reconcile_v1_dev_schema` self-check, and a compatibility number that lets older versions open data from compatible newer ones.
- **Optional Remote Companion & Remote PC:** Built-in LAN/reverse-proxy Companion server (disabled by default) featuring single-use QR/link pairing codes for restricted Pocket Companion sessions, Argon2id strong-passphrase sign-in for full Remote PC access, WebSocket heartbeat keepalive with flicker-free reconnect, and canonical sensitive-path blocklist enforcement.
- **Cross-Platform Desktop & Auto-Updater:** Tauri v2 desktop app (`com.rabimimi.acr`) for Windows and Linux with embedded `acr` sidecar, owner-only credential file permissions, OS process-tree isolation, and minisign-verified in-app updates.
