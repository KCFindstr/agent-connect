# Developer Guide

**English** | [简体中文](./dev-guide.zh-CN.md) | [Back to README](../README.md)

This guide covers setting up a local development environment, repository layout, running and testing the Rust + Tauri + React workspace, building desktop bundles, the GitHub Actions release workflow, i18n rules, and security invariants for **Agent Connect! Re: Code**.

See also: [Architecture & Driver Protocols](./architecture.md) | [User Guide](./user-guide.md)

---

## 1. Prerequisites

- **Rust:** Stable toolchain (`rustup`, `cargo`, `rustc`) supporting Rust 2021 edition.
- **Node.js & pnpm:** Node.js `22+` and `pnpm` (`packageManager: pnpm@12.14.0`).
- **Tauri v2 OS dependencies:**
  - **Windows:** Visual Studio C++ Build Tools (MSVC) and WebView2 Runtime (pre-installed on Windows 10/11).
  - **macOS:** Xcode Command Line Tools (`xcode-select --install`).
  - **Linux:** WebKitGTK (`libwebkit2gtk-4.1-dev`), `libayatana-appindicator3-dev`, `libxdo-dev`, `librsvg2-dev`, `pkg-config`, and standard build essentials.
- **Optional (Packaging):** `@tauri-apps/cli` or `cargo-tauri` for building installers.
- **Optional (Visual tools):** Google Chrome (or Chromium, override via `CHROME_PATH`) for `tools/docs/capture-screenshots.mjs` and `tools/rig-film/render.mjs`.

---

## 2. Repository Layout

```text
agent-connect/
├── apps/
│   ├── desktop/src-tauri/   # Tauri v2 desktop shell, ACL permissions, tray, preview WebView
│   └── web/                 # Vite + React 19 + Tailwind CSS + Zustand + Three.js frontend
├── assets/
│   ├── pack-fantasy/        # Core character rigs, portraits, UI icons, fantasy hall (CC BY-NC-SA 4.0)
│   ├── pack-modern/         # Modern Studio 3D scene pack (CC BY-NC-SA 4.0)
│   └── pack-cyberpunk/      # Cyberpunk Loft 3D scene pack (CC BY-NC-SA 4.0)
├── crates/
│   ├── acr-core/            # Pure domain types, 5-axis runtime contracts, SQLite WAL store
│   ├── acr-drivers/         # AgentDriver trait + Codex, Claude Code, ACP, BYOK, and Fake drivers
│   ├── acr-daemon/          # Single-writer runtime daemon, scheduler, worktrees, IPC, Companion HTTP/WS
│   └── acr-cli/             # `acr` binary: `acr mcp serve`, `companion`, `doctor`, `layout`, `world`, `board`, `stats`, `daemon`
├── docs/                    # User guide, developer guide, architecture & policy bindings, screenshots
├── packages/
│   └── shared-types/        # Strict 1:1 TypeScript DTOs mirroring Rust wire contracts
└── tools/
    ├── asset-pipeline/      # Asset generation and verification helpers
    ├── desktop/             # `dev.mjs`, `prepare-sidecar.mjs`, `verify-updater-manifest.mjs`
    ├── docs/                # `capture-screenshots.mjs` (headless Chrome doc screenshot tool)
    └── rig-film/            # Character animation sheet renderer (headless Chrome + Python Pillow)
```

---

## 3. Running Locally

### Full Desktop Stack (Recommended)

```bash
pnpm install
pnpm dev
```

`pnpm dev` runs the following steps through `tools/desktop/dev.mjs`.

1. Starts the Vite dev server (`apps/web`) strictly on `http://localhost:1420`.
2. Builds the `acr` CLI sidecar and desktop app together with `cargo build -p acr-cli -p acr-desktop --bins` so they share the daemon build.
3. Launches the `acr-desktop` executable directly from the path Cargo reports.

### Frontend-Only Demo Sandbox

To iterate quickly on UI or 3D campus rendering without starting the Rust daemon:

```bash
pnpm dev:web
```

Open `http://localhost:1420` in a browser. When Tauri IPC is absent, `apps/web` automatically boots the local in-browser **Demo Sandbox** with seeded projects, companions, approvals, diffs, and artifacts.

### Useful `acr` CLI Commands

```bash
cargo run -p acr-cli -- doctor
cargo run -p acr-cli -- doctor --json
cargo run -p acr-cli -- layout export --out layout.json
cargo run -p acr-cli -- daemon run
cargo run -p acr-cli -- companion status
cargo run -p acr-cli -- companion pair --desktop --ttl 300
```

---

## 4. Testing & Verification

Run these checks before opening a pull request or cutting a release:

### TypeScript & Frontend

```bash
pnpm typecheck                  # `pnpm -r typecheck` across shared-types and web
pnpm test:web                   # Web unit tests, i18n key parity, and zh-CN glossary checks
pnpm build:web                  # Type-check + production Vite bundle (`apps/web/dist`)
```

### Rust Workspace

```bash
cargo check --workspace --tests
cargo test -p acr-core --features sqlite
cargo test -p acr-daemon
cargo test -p acr-drivers
cargo test -p acr-cli
cargo test -p acr-desktop       # Includes `command_permissions` Tauri ACL parity test
```

> **Note:** `crates/acr-drivers/tests/m0_contract_lab.rs` validates that the native approval-mode bindings in code match the documented table in `docs/architecture.md`. Update both together if a native CLI policy flag changes.

---

## 5. Production Builds & GitHub Actions Releases

### Local Desktop Installer Build

```bash
pnpm package:desktop
```

`tools/desktop/package-desktop.mjs` runs `tools/desktop/prepare-sidecar.mjs` (compiling `acr` in `--release --locked` mode for the target triple and placing `acr-<target-triple>[.exe]` where `tauri.bundle.conf.json` picks it up as an `externalBin`) and builds the Tauri installer with the Companion web assets. If `TAURI_SIGNING_PRIVATE_KEY` / `TAURI_SIGNING_PRIVATE_KEY_PATH` is unset locally, it automatically uses `~/.tauri/agent-connect.key` when its `.pub` matches `tauri.conf.json`, or falls back to building an unsigned local installer outside CI.

### Automated Release Pipeline (`.github/workflows/release.yml`)

Releases are automated via GitHub Actions with workflow-level `permissions: contents: read` (only the `publish` job elevates to `contents: write`):

- **Version Bump & Tag Integrity Checks:** Before tagging a release, bump the version in `Cargo.toml` (`[workspace.package].version`), `apps/desktop/src-tauri/tauri.conf.json`, `apps/web/package.json`, `packages/shared-types/package.json`, and root `package.json`. The `prepare` job fails fast if any manifest disagrees with the release tag or if an existing remote tag points to a different commit.
- **Continuous Integration (`.github/workflows/ci.yml`):** Pull requests and pushes to `main` automatically run `pnpm typecheck`, `pnpm test:web`, `pnpm build:web`, and Rust workspace checks (`cargo check --workspace --tests` plus `acr-core`, `acr-drivers`, and `acr-daemon` tests).
- **Triggers:** Pushing a SemVer tag matching `v*` (for example `v0.2.0` or `v0.2.0-rc.1`) or triggering the workflow manually via **`workflow_dispatch`** (supporting optional `tag`, `prerelease`, `draft`, and `build_only` inputs).
- **Build Rehearsal:** Run **Release** on the default branch with `build_only` selected to upload installers as workflow artifacts and warm pnpm/Rust caches without publishing to GitHub Releases.
- Before publishing, push the release commit to `main` and wait for CI to pass for that exact SHA. Include the workspace version updates in `Cargo.lock`. CI checks the dependency advisories and Debian package ordering.
- Use `pnpm package:desktop` for local Linux builds. Both the local wrapper and CI run `tools/desktop/finalize-deb.sh` with `dpkg-deb` to convert prereleases such as `0.1.1-rc.1` to `0.1.1~rc.1` in Debian metadata and re-sign changed packages. Keep SemVer for tags, filenames, binaries and updater signatures. Run `bash tools/desktop/test-deb.sh` on Debian or Ubuntu to test upgrade ordering.
- **Build, Signing & Publish Matrix:** Builds `@acr/web`, runs `node tools/desktop/prepare-sidecar.mjs <target>`, builds Tauri bundles across **Windows x64** (multi-language NSIS `.exe`), **Linux x64** (`.AppImage`, `.deb`, `.rpm`), and experimental **macOS arm64 + x64** (`.dmg` installers plus `.app.tar.gz` updater bundles; a failed macOS build does not block the release) with `productName: "Agent Connect ReCode"`, signs updater artifacts with `TAURI_SIGNING_PRIVATE_KEY` (minisign), generates `latest.json`, verifies every platform signature and signed version against the embedded public key via `node tools/desktop/verify-updater-manifest.mjs release-assets apps/desktop/src-tauri/tauri.conf.json`, generates `SHA256SUMS.txt`, and publishes via `gh release`. Unsigned OS code-signing builds work out of the box; optional Apple notarization and Windows signing secrets are documented in `.github/workflows/release.yml`.
- **Native In-App Auto-Updater:** Desktop builds wrap `tauri-plugin-updater` behind main-window-only `check_for_updates`, `download_update`, and `install_update` commands (`apps/desktop/src-tauri/src/updater.rs`). The updater checks `releases/latest/download/latest.json`, verifies minisign signatures (`requireSignedVersion: true`) while streaming `acr://update-progress`, drains `daemon.graceful_shutdown()` before installing, and wires into the HUD `Update vX.Y.Z` pill and **Settings -> About -> Updates** (`AppUpdateSection.tsx`, with auto-download toggle and configurable check interval).

---

## 6. Coding Standards & i18n Conventions

### TypeScript & Wire Contracts

- **Single Source of Truth:** Define all IPC, HTTP, and WebSocket payload types in `packages/shared-types` in lockstep with `crates/acr-core` and the conventions in `docs/architecture.md`.
- **Zero Unsafe Type Casts:** Do **not** use `as` or `as unknown as` casts to coerce daemon responses, JSON payloads, or wire frames. Use generic IPC helpers and explicit runtime type guards (`apps/web/src/services/wireGuards.ts`).
- **No Em-Dashes (`U+2014`):** Do not use Unicode em-dash (`U+2014`) across code comments, i18n strings, YAML workflows, or Markdown docs; use ASCII hyphens `-`, colons, or parentheses instead.

### Database Changes

Older apps must be able to open data from newer ones, so every schema change is a new numbered step in `MIGRATIONS` (`crates/acr-core/src/sqlite/mod.rs`). Never edit `0001_init.sql` or any other released step.

- **Additive steps (the default):** Only new tables, new indexes, and new columns that are nullable or have a default. Repeat the previous step's `min_app_version`. Older apps leave the new columns empty, so read them as optional.
- **Breaking steps (rare):** Renames, removals, type changes, required columns without a default, unique indexes or triggers on existing tables, and new meanings for existing values. Raise `min_app_version` to the release that ships the step.
- **Checks:** `cargo test -p acr-core --features sqlite` fails if `0001_init.sql` changes or a step breaks the structure without raising `min_app_version`. It cannot detect a new meaning for existing values.

### Localization (`i18n`)

Frontend strings live in 5 domain pairs under `apps/web/src/i18n/`:

- `en.core.ts` / `zh-CN.core.ts`
- `en.campus.ts` / `zh-CN.campus.ts`
- `en.inspector.ts` / `zh-CN.inspector.ts`
- `en.settings.ts` / `zh-CN.settings.ts`
- `en.demo.ts` / `zh-CN.demo.ts`

Rules enforced by TypeScript and `pnpm test:web`:

1. `en` is the canonical key source (`TranslationKey`); `zh-CN` must maintain 100% key parity.
2. Interpolation placeholders use `{name}` syntax and must match between locales.
3. `zh-CN` copy must use the approved project glossary (enforced by unit tests in `apps/web`):
   - Use **`公会小屋`** for the Guildhouse / campus space.
   - Use **`远程随行`**, **`伙伴详情`**, **`项目对话`**, and **`工作区自动`**.
   - Use **`轮次`** for turns, and keep **`Token`**, **`Worktree`**, and **`Hook`** untranslated.
   - Use square quotes **`「...」`** for UI terms and modes.

---

## 7. Security Invariants Checklist

Every PR touching IPC, drivers, previews, updates, or Remote Companion must preserve these boundaries:

1. **Tauri Command ACL Parity:** Every `#[tauri::command]` registered in `apps/desktop/src-tauri/src/lib.rs` must be listed in `build.rs` (`AppManifest::commands`), explicitly granted to `main` in `capabilities/default.json`, and pass `cargo test -p acr-desktop`.
2. **HTML Artifact & Preview Isolation:**
   - Desktop HTML artifact and inline chat previews run over the dedicated read-only `acr-artifact://` custom protocol (`apps/desktop/src-tauri/src/artifact_protocol.rs`), serving only `GET` requests from the `main` webview with authoritative HTTP CSP (`connect-src 'none'`, `form-action 'none'`, `frame-src 'none'`, `object-src 'none'`), `X-Content-Type-Options: nosniff`, and containment-verified `_ws` subresources. Opt-in external `https:` assets (`allow_artifact_external_assets` / `register_inline_html_preview`) must only be granted via privileged Tauri IPC (or project trust), never via URL query parameters.
   - Non-desktop/Companion HTML artifact previews (`apps/web/src/features/shared/artifactPreview.tsx`) must use `<iframe sandbox="allow-scripts" referrerPolicy="no-referrer" srcDoc={...} />` with injected defense-in-depth `<meta http-equiv="Content-Security-Policy">` and must **never** include `allow-same-origin`, `allow-top-navigation`, `allow-popups`, or `allow-forms`.
   - Secondary `preview-*` WebViews carry zero Tauri capabilities, lock navigation to a daemon-registered origin, deny popups, and run incognito.
3. **External Link & Update Verification:** External links (`open_external_url`) and fallback update release links (`updater.rs` + `services/updater.ts`) must pass strict credential-free `https://` validation (`https://github.com/KCFindstr/agent-connect/releases/...` for update links); in-app updater packages must pass minisign signature and signed-version verification (`requireSignedVersion: true`).
4. **Fail-Closed Defaults & Approval Integrity:** New repositories start untrusted (`manual` approval mode); Remote Companion starts `disabled`; approval commands reveal bidi controls (`bidiSafe.tsx`).
5. **Process & Path Containment:** Spawn native binaries directly without shell wrappers (reject Windows `.cmd`/`.bat`/`.ps1` shims), isolate child process trees with Win32 Job Objects / POSIX process groups, keep Git hooks/fsmonitor disabled during workspace inspection, and reject symlink/reparse traversal when reading artifacts or serving asset packs.
6. **Secret Hygiene:** Wrap tokens/passphrases in `RedactedSecret`, hash Companion passphrases with Argon2id, and never leak host paths, persona text, or secret user answers into logs or Remote Companion payloads.

---

## 8. Documentation & Visual Tools

### Regenerating Documentation Screenshots

`tools/docs/capture-screenshots.mjs` launches Vite + headless Google Chrome via CDP, drives the Demo Sandbox in both `en` and `zh-CN`, writes updated PNGs to `docs/images/`, and automatically removes its temporary Chrome profile directory on exit:

```bash
# Capture all EN and zh-CN screenshots into docs/images/
node tools/docs/capture-screenshots.mjs

# Capture only one locale or attach to an already-running dev server
node tools/docs/capture-screenshots.mjs --locales en
node tools/docs/capture-screenshots.mjs --url http://127.0.0.1:1420
```

### Character Animation Verification (`tools/rig-film`)

See [`tools/rig-film/README.md`](../tools/rig-film/README.md) to render looping character rig animation sheets directly with the app's `RigAnimator`.
