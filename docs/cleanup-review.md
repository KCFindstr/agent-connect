# Cleanup & Simplification Review Guide (`8294e49..d6dbb07`)

> **Purpose:** High-level summary of 9 atomic cleanup and review-fix commits on `main` (unpushed) so a reviewer (e.g., Claude) can inspect each commit independently via `git show <hash>`.
> **Base commit:** `8294e49` -> **`HEAD`:** `d6dbb07`
> **Cumulative delta:** ~**-18,340 net LoC** across the 7 cleanup commits + 2 review-fix commits (`07e4b3d`, `d6dbb07`).
> **Fresh-start note:** Because 32 incremental SQLite migrations were squashed into a single fresh `SCHEMA_VERSION = 1` schema (`f4e129f`), delete any existing local dev database (`guild.sqlite*`) before launching the daemon.

---

## Commit Overview (Chronological Order)

| # | Commit | Scope | Net LoC | High-Level Summary |
| :-: | :--- | :--- | :---: | :--- |
| 1 | `050e2f3` | `acr-core`, `acr-cli`, `docs` | `-1,825` | Remove pre-`main` C-FFI SQLite VFS syscall hooks & legacy dual-lock upgrade lease |
| 2 | `c7bb872` | `acr-core`, `acr-cli`, `acr-daemon`, `docs` | `-5,240` | Remove 3,096-LoC `unicode_nfd.rs` & `NtCreateFile` layout-export TOCTOU fortress |
| 3 | `fee55de` | `acr-drivers`, `acr-daemon` | `-1,624` | Simplify CLI binary discovery & remove dead `VersionPolicy::evaluate()` / `ReadOnlyDrift` |
| 4 | `12ffa59` | `apps/web` (state, i18n, persona, services) | `-2,680` | Remove legacy storage/persona shims, slim wire guards for local IPC, consolidate i18n, fix mojibake |
| 5 | `ae34e4b` | `apps/web` (campus, build-mode, UI) | `-2,489` | Remove runtime manifest parsers, 672-LoC Canvas2D fallback art & dead campus shims |
| 6 | `f4e129f` | `acr-core`, `acr-daemon`, `acr-cli`, `shared-types`, `apps/web` | `-4,119` | Squash 32 SQLite migrations -> fresh v1 schema, drop unused tables & legacy compat fields, simplify `acr doctor` |
| 7 | `e462410` | `acr-daemon`, `acr-cli`, `acr-drivers`, `acr-core`, `src-tauri`, `shared-types`, `apps/web` | `-767` | Remove MCP golden SHA-256 hash, `LocalUser` JSON duplicate-key lexer, doc-table parser test & dead shims |
| 8 | `07e4b3d` | `acr-core`, `acr-daemon`, `acr-drivers` | `+203` | Claude review fixes: update 2 `release_gates` tests, guard `acr doctor` `immutable=1` with `.lock`, restore `--version` child-tree kill, strip `0001_init.sql` em-dash |
| 9 | `d6dbb07` | `apps/web`, `shared-types` | `+201` | Claude review fixes: eliminate casts in `tauriBridge.ts` & `assetPacks.ts`, use i18n keys for demo turn activity, strip stray em-dash |

---

## Detailed Commit Breakdown & Review Focus

### 1. `050e2f3` - `refactor(core): remove custom SQLite VFS syscall hooks and legacy dual-lock lease`
- **Removed:** `crates/acr-core/src/sqlite/{vfs.rs, vfs_unix.rs, vfs_windows.rs, unix_files.rs}` (pre-`main` `.CRT$XCU`/`.init_array` syscall monkey-patching, undocumented SQLite private C-struct casts, and hardcoded `sqlite3_sourceid()` version lock); raw `LockFileEx`/`flock` dual-lock choreography in `sqlite/mod.rs` and legacy dual-lease tests.
- **Replaced with:** Single sibling `.lock` file using standard `std::fs::File::try_lock()` held cleanly in `DiskWriterLease` and released on `SqliteStore::close()` / drop.
- **Review focus:** Confirm writer-lease lock acquisition/release lifecycle in `crates/acr-core/src/sqlite/mod.rs` and `acr doctor --checkpoint` contention behavior in `crates/acr-cli/tests/diagnostics_layout.rs`.

### 2. `c7bb872` - `refactor(core): remove unicode_nfd and NtCreateFile layout-export fortress`
- **Removed:** `crates/acr-core/src/unicode_nfd.rs` (3,096-LoC hand-rolled Unicode 16.0.0 NFD table used only for APFS absent-filename collision checking on `acr layout export`); `ProtectedExportTarget`, `PinnedDbSource`, `PrivateSqliteDirectory`, `write_layout_export_atomic_safe`, and `set_before_existing_export_lock_hook_for_test` (~2,100 LoC of `NtCreateFile` / `FILE_DISPOSITION_INFO` layout-export ceremony in `artifact_fs.rs`).
- **Replaced with:** `write_layout_export_atomic(dest, db_path, bytes)` (~60 LoC) refusing symlinks/non-regular targets and DB/`-wal`/`-shm`/`-journal`/`.lock` siblings via canonicalized parent + `os_filenames_equivalent`, writing via sibling temp file + `sync_all` + atomic rename.
- **Strictly kept:** `read_contained_workspace_artifact` (symlink/reparse & traversal rejection + 10 MiB cap), `PinnedContainmentRoot` (untrusted workspace reads & Companion static serving), `FileIdentity` DB binding, and `reject_symlink_or_reparse_ancestors*`.
- **Review focus:** Verify `write_layout_export_atomic` sibling/symlink checks in `crates/acr-core/src/artifact_fs.rs` and confirm no containment regressions in `read_contained_workspace_artifact` or `PinnedContainmentRoot`.

### 3. `fee55de` - `refactor(drivers): simplify CLI binary discovery and remove dead VersionPolicy/ReadOnlyDrift`
- **Removed:**
  - 4-6x full-binary streaming SHA-256 hashing of CLI/`git` executables per launch (`discovery.rs`, `health.rs`, `protocol.rs`, `repository_inspection.rs`); `LiveProbeCache` now keys on `(canonical_path, mtime, file_len)`.
  - 420-LoC raw Win32 DACL parser (`verify_windows_path_dacl` / `verify_windows_owner_only_dacl`), hardcoded `trusted_install_roots()` (which blocked Scoop/nvm/fnm/custom-drive user installs), and redundant post-create directory re-auditing in `claude/wire.rs`.
  - 144-LoC custom PE/COFF/ELF/Mach-O header parser (`verify_native_executable_magic`) and redundant `validate_verified_native_binary` re-calls on `acr.exe`.
  - Hardcoded exact patch-version lock table, dead `VersionPolicy::evaluate()`, dead `SchemaCompatibility::ReadOnlyDrift`, `schema_drift_unknown_version.ndjson`, and zero-prod-caller `RuntimeManager::probe_driver_compatibility` / `AgentDriver::probe_compatibility`.
  - Heavy temp-dir/`verified_dead` ceremony on `--version` probes (process-tree kill on timeout was subsequently restored cleanly via `ProbeTreeGuard` in `07e4b3d`).
- **Behavior note:** A CLI reporting the exact tested version now counts as `Ready` without requiring a stored binary SHA-256 hash match or extra live probe (acceptable for a local app).
- **Strictly kept:** Windows `.cmd`/`.bat`/`.ps1` script-shim rejection on raw & canonical paths, relative-path/relative-`PATH` rejection, `min_supported` SemVer + live handshake negotiation in `health.rs`, and full Windows Job Objects / POSIX `setpgid` + positive env allowlist in `process.rs` for real agent launches.
- **Review focus:** Check `validate_executable`, `search_path`, and `probe_cli_version` in `crates/acr-drivers/src/discovery.rs` (together with `07e4b3d`) and `health.rs` cache invalidation.

### 4. `12ffa59` - `refactor(web): remove legacy storage/persona shims, slim wire guards, and consolidate i18n`
- **Removed:**
  - `RETIRED_PRESET_IDS` auto-migration in `apps/web/src/persona/`.
  - `uiStore.ts` legacy single-key fallback, 14-key `localStorage` split, and `failedWriteBaselines` diffing -> collapsed into one JSON key (`acr.ui`).
  - `ambientAudio.ts` legacy 2-key storage fallback, Wave-3 `hudText` pre-merge shim (`zh-CN.hud.ts`), old-daemon `list_activity` fallbacks (`isUnboundTauriCommandError` & 404/405/501 swallow), and `?c=` legacy query alias.
  - `historyGuards.ts` (213 LoC), `reviewGuards.ts` (59 LoC), and getter-TOCTOU / `Object.getOwnPropertyDescriptor` / `unicodeScalarCount` / `Date#setUTCFullYear` / brittle `accountLabel` regex / triple `activity_logged` cloning from `wireGuards.ts` (1,628 -> 310 LoC).
- **Simplified & fixed:**
  - Consolidated 34 fragmented `i18n/{en,zh-CN}.*.ts` files -> 5 clean domain pairs (`core`, `campus`, `inspector`, `settings`, `demo`) + 2 root index files with 100% key/value parity.
  - Trusted in-process typed Rust Tauri IPC directly in `tauriBridge.ts` (casts subsequently eliminated in `d6dbb07`) while keeping slim shape/discriminator guards for Remote Companion HTTP/WS.
  - Fixed corrupted mojibake (`??????`) at `apps/web/src/services/demoSandbox.ts:392, 396` (switched to i18n keys in `d6dbb07`).
- **Strictly kept:** `bidiSafe.tsx`, `FullCommandGate.tsx` scroll-to-end gate, and approval UTF-8 byte-length checks were **not touched**.

### 5. `ae34e4b` - `refactor(campus): remove dead asset shims, runtime manifest parsers, and Canvas2D fallback art`
- **Removed:**
  - Runtime first-party JSON parsers (`campus/manifestParsers.ts`, `jsonDecode.ts`, `fallbackManifests.ts` - 887 LoC) -> static bundled `rigs.json` and `furniture.json` are now imported directly via `campus/assetPacks.ts` (double casts subsequently removed in `d6dbb07`) and validated in unit tests (`tileMapLayer.test.ts`).
  - 672 LoC of hand-drawn Canvas2D fallback art in `ProceduralTextures.ts` (kept only the 6 real utility textures + a 9-line missing-texture placeholder).
  - Unused `PackManifest` (`manifest.json`) fetch/parse & `onAssetsReady`, triple-duplicated `FALLBACK_ACCENT_TILE_SPEC`, dead loose-cup rig branch, dead `layers.seat` single-view schema & `desk_front.webp` fallback, dead HTML5 DnD (`dragPayload.ts` / `CROSSPET_DRAG_MIME`), dead `rotateCamera`, `hitTestScreen`, `wallSprites`, `WIDE_DECOR_IDS`, and legacy `width`/`height` rug aliases (unified into `rugBounds`).
- **Simplified:** Slimmed `layoutTransfer.ts` (dropped `FORBIDDEN_OWN_KEYS`/sparse-array checks, reused `download.ts`), replaced 4-stage fixpoint solver in `roomPresets.ts` with a single occupied-cell pass, and replaced `BuildModeSessionFence` in `BuildModeDock.tsx` with a simple `mountedRef` guard.
- **Review focus:** Check `apps/web/src/campus/assetPacks.ts` (with `d6dbb07`), `roomPresets.ts` collision logic, and `layoutTransfer.ts` validation.

### 6. `f4e129f` - `refactor(core): squash 32 migrations to fresh v1 schema, drop legacy compat fields, and simplify doctor diagnostics`
- **Squashed DB schema:** Collapsed `migrations/0001..0032` into one clean `crates/acr-core/migrations/0001_init.sql` (`SCHEMA_VERSION = 1`), removing `apply_table_rebuild_migration`, `verify_topology_integrity_tx`, and legacy upgrade tests (along with the historical migration DDL for tables already dropped in earlier migrations `0016`/`0022`: `standing_grants`, `wake_debounce_slots`, `cross_project_grants`).
- **Dropped live unused tables & traits:** Removed `seat_approval_mode_audit`, `outbox_deliveries`, `command_catalog_cache`, `agent_events` (write-only, never read, never pruned by `retain_history_batch`), unused `projects.max_*` budget columns, and dead `EventStore`/`LedgerStore`/`WorldStore` traits (also dropped `async-trait` from `acr-core`).
- **Dropped legacy compat paths (Rust + TS lockstep):** v4 `cumulative_watermark` CTE / `watermark_spend` / `UNION ALL` read branch (live `CumulativeWatermark` -> `__watermark__` delta conversion preserved); `allow_multiple_seats_per_family` / `allowMultipleSeatsPerFamily`; `SeatInstance.keep_warm` / `keepWarm`; `StoredBuildUndoPayload::Legacy`; legacy `width`/`height` rug aliases; legacy OOB layout bypass; `#[serde(alias = "paused")]`; `CompanionPodFieldState` cross-store shim; optionality on `ProjectPod` wake/approval fields.
- **Simplified `acr doctor` (`sqlite/diagnostics.rs`):** Replaced ~340 LoC of manual binary SHM/WAL header/frame-checksum parsing & full-DB SHA-256 snapshot copying with direct read-only SQLite inspection + `PRAGMA quick_check` + `fs::metadata` sizes, keeping symlink/reparse checks, hot-journal guard, and `--checkpoint` single-`.lock` lease (`immutable=1` lock race subsequently closed in `07e4b3d`).

### 7. `e462410` - `refactor(daemon,cli): remove MCP golden hash, LocalUser JSON lexer, and deprecated wire/Tauri shims`
- **Removed over-defense ceremony:**
  - `GOLDEN_FROZEN_MCP_SCHEMA_HASH` & IPC `tool_manifest_schema_hash` handshake (`lib.rs`, `mcp_tools.rs`, `ipc.rs`, `mcp_shim.rs`) - kept structural schema checks (`< 64` tools, non-empty descriptions, no `$ref`/`anyOf`/`oneOf`).
  - Brittle `contracts_tables_match_provider_effects` Markdown pipe-table test (`approval_modes.rs`).
  - 275-LoC `validate_raw_local_user_frame` custom streaming JSON duplicate-key lexer on OS-authenticated `LocalUser` IPC (`ipc_transport.rs`) - kept `MAX_LAYOUT_IMPORT_BYTES` and `FileIdentity` checks.
- **Removed dead/legacy shims:** Legacy single-pack static asset root fallback (`companion.rs`); moved test-only `HmacCloudflareAccessVerifier` out of production `auth.rs` into `release_gates.rs`; removed `auth::session_expires_at`, `state::undo_build_edit`, dead `LocalIpcServer` stub, `codex_project_settings_changed` alias, `ACR_BOOTSTRAP_NONCE` env fallback, unused `byok::generate_image_artifact` stub, unused Tauri `submit_prompt` command + `submit_prompt.toml` (kept `admit_operation`), and legacy 2-arg `setProjectTrust` overload.

### 8. `07e4b3d` - `fix(rust): fix release_gates tests, lock doctor immutable mode, and kill --version child trees`
- **`release_gates.rs` (53/53 green):** Updated `companion_spa_security_headers_and_csp` to point `static_assets_dir` at a parent packs folder containing `pack-default/`, and removed the stale legacy-OOB replacement section from `build_mode_enforces_layout_bounds_and_export_parity`.
- **`acr doctor` `immutable=1` lock safety (`sqlite/{mod.rs, diagnostics.rs}`):** Added `DiskWriterLease::try_acquire`; `inspect_database` now acquires `.lock` before re-checking WAL/SHM and using `immutable=1`, holding `.lock` until immediately after `conn.close().await`. When `.lock` is held by a running daemon, it falls back to normal `read_only(true)` (`immutable=false`). Covered by new unit test `inspect_database_requires_writer_lease_for_immutable_mode`.
- **`--version` probe process-tree kill (`discovery.rs`, `process.rs`):** Added lightweight `ProbeTreeGuard` (Windows Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`; Unix `process_group(0)` + `killpg(SIGKILL)` on timeout/error/drop) and unit test `bounded_probe_captures_output_and_kills_child_tree_on_timeout`.
- **Em-dash cleanup:** Removed `U+2014` from `crates/acr-core/migrations/0001_init.sql:1`.

### 9. `d6dbb07` - `fix(web): remove tauriBridge/assetPacks casts and use i18n keys for demo turn activity`
- **Zero casts in `tauriBridge.ts`:** Generically typed `TauriInternals`, `listenTauriEvent<DaemonEvent>`, and aligned `ActivityPageQuery.kinds` to `ActivityWireKind[]` in `packages/shared-types/src/history.ts`, removing both `payload as unknown as DaemonEvent` and `query as TauriArgs<"list_activity_page">["query"]`.
- **Zero casts in `assetPacks.ts`:** Replaced all 4 `as unknown as Raw*Json` double casts with direct TypeScript structural checking of the imported JSON manifests plus explicit narrowers.
- **Demo turn i18n parity (`demoSandbox.ts`):** Replaced hardcoded `开始了一个轮次` / `完成了本轮` / `的回合已中止` with `translate(locale, "activity.kind.turn_started")` (`轮次开始`), `translate(locale, "activity.kind.turn_completed")` (`轮次完成`), and `translate(locale, "actions.run.interrupted")` (`已中断`).
- **Em-dash cleanup:** Removed stray `U+2014` in `apps/web/src/features/companion/unlockFlow.ts:2`.

---

## Explicitly Left Untouched
- **All genuine security boundaries:** Approval Display Integrity (`bidiSafe.tsx`, `FullCommandGate.tsx`, UTF-8 byte-length check), Local IPC Named Pipe SDDL/PID, Job Objects/process-tree containment, Companion RS256 JWKS/Argon2id/CSRF/Origin/live scope checks, workspace path containment, Windows `.cmd`/`.bat`/`.ps1` shim rejection, git hook/fsmonitor blocking, and `(daemon_epoch, conn_gen)` session fencing.
- **Pre-existing unrelated test:** `crates/acr-drivers/tests/claude_home_isolation.rs` (fails on this repo because tracked `.claude/launch.json` sits above `target/tmp`; left untouched for Claude).
- **Optional feature/UX decisions deferred:** `preview-*` WebView, `ByokApiDriver`, `TrustReviewModal`, `StatsModal`/`SetupWizardModal`, and deeper Phase 3/4 structural refactors.

---

## Verification Matrix (at `HEAD` `d6dbb07`)

| Check | Result | Notes |
| :--- | :--- | :--- |
| `cargo check --workspace --tests` | **PASS** | 0 errors |
| `cargo test -p acr-core --features sqlite` | **PASS** | 61 passed (53 lib + 8 `be11`), 0 failed |
| `cargo test -p acr-daemon --lib --test be5_personas --test be2_desktop_management` | **PASS** | 111 passed (66 lib + 20 `be2` + 25 `be5`), 0 failed |
| `cargo test -p acr-daemon --test release_gates` | **PASS** | **53/53 passed**, 0 failed |
| `cargo test -p acr-drivers --lib --test be12_native_reports --test chat_frames --test world_tools --test m0_contract_lab` | **PASS** | 91 passed, 0 failed, 1 ignored (`claude_home_isolation` not run; pre-existing) |
| `cargo test -p acr-cli` | **PASS** | 16 passed, 0 failed, 1 ignored (`child_process_helper`) |
| `pnpm -r typecheck` | **PASS** | 0 errors |
| `pnpm --filter @acr/web test` | **PASS** | 35/35 suites + `2094/2094` i18n parity + `zh-CN` Token wording |
| `pnpm --filter @acr/web build` | **PASS** | Clean production Vite bundle (`2096` modules) |
