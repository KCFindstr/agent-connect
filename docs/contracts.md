# Agent Connect: Re:Code: Module Boundaries, Wire Contracts & Coding Standards

This document defines the canonical architecture boundaries, Rust ↔ TypeScript DTO contracts, local/remote control-plane protocols, SQLite WAL schema overview, and engineering standards for the `agent-connect` monorepo.

---

## 1. Monorepo Module Boundaries & Strict Isolation

Dependencies are strictly acyclic. Every crate and package owns one well-defined responsibility:

```text
crates/acr-core        (zero I/O, zero HTTP/Tauri/harness dependencies)
   ▲            ▲
   │            │
crates/acr-drivers    (AgentDriver trait, VerifiedLaunchPlan, FencedDriverEvent, M0 FakeDriver)
   ▲
   │
crates/acr-daemon     (Single SQLite WAL writer, durable admission, unified scheduler,
                       private IPC, Worktrees, authenticated axum Companion server)
   ▲            ▲
   │            │
crates/acr-cli  apps/desktop/src-tauri
(`acr` binary)  (Tauri v2 shell: app-command ACL manifest, narrow IPC, tray shutdown,
                 strict CSP, isolated origin-locked incognito preview WebView)

packages/shared-types  (1:1 TypeScript mirror of Rust IPC/HTTP/WS contracts)
   ▲
   │
apps/web               (Vite + React + Tailwind + Zustand + Three.js 3D UI)

assets/ & tools/asset-pipeline/   (Art pipeline & modular CC BY-NC-SA 4.0 asset packs)
```

### Hard Isolation Rules
1. **`crates/acr-core` MUST NEVER depend on** `axum`, `sqlx`, `tauri`, `clap`, or any harness transport. It holds pure data contracts, state-machine invariants, SQL migration DDL (`migrations/0001_init.sql`), and async storage traits.
2. **`crates/acr-drivers` MUST NEVER depend on** `acr-daemon`, SQLite, or Tauri. Drivers require a `VerifiedLaunchPlan` before spawning and emit `FencedDriverEvent` envelopes across separated guaranteed `control` and coalesced `deltas` channels.
3. **`crates/acr-daemon` is the SINGLE authoritative runtime writer**:
   - Owns the single serialized SQLite WAL (`synchronous = FULL`, `foreign_keys = ON`) writer connection and monotonic persisted `daemon_epoch`.
   - Owns durable per-principal idempotent operation admission (`admit_operation`), atomic pending-approval CAS, unified single-mutex priority scheduler, out-of-repo Git worktrees (`~/.agent-connect/worktrees/<repo-hash>/<seat-id>`), private local IPC (Named Pipe / UDS), and the fail-closed opt-in `axum` Remote Companion server.
4. **`apps/desktop/src-tauri` is a thin privileged shell**:
   - Generates an explicit **app-command ACL manifest** in `build.rs` and binds minimal explicit permissions (`allow-*` commands + `core:event:default`, `core:window:allow-{show,hide,set-focus}`) strictly to `windows: ["main"]`.
   - Secondary `preview-*` WebViews receive **zero Tauri capabilities**, require a daemon-registered exact origin (excluding `:1420` dev origin and Companion origins), reject URL credentials, lock every navigation via `on_navigation`, deny popups via `on_new_window`, and isolate storage via `incognito(true)`.
   - Tray Quit routes through `DaemonHandle::graceful_shutdown()` before exiting; ordinary window close hides to tray.
5. **`packages/shared-types` is the single frontend contract source of truth**:
   - `apps/web` imports every domain, runtime, command, whiteboard, ledger, and IPC type exclusively from `@acr/shared-types`.

---

## 2. Serialization, Integer & Timestamp Conventions (Rust ↔ SQLite ↔ TypeScript)

| Construct | Rust `serde` Attribute | TypeScript Representation | Golden Wire Example |
| :--- | :--- | :--- | :--- |
| Struct fields | `#[serde(rename_all = "camelCase")]` | `camelCase` interface properties | `seatId`, `daemonEpoch`, `connGen` |
| Plain string enums | `#[serde(rename_all = "snake_case")]` | `snake_case` string literal union | `"guild_swarm"`, `"auto_workspace"`, `"work_focused"` |
| Rejection codes | `#[serde(rename_all = "SCREAMING_SNAKE_CASE")]` | `SCREAMING_SNAKE_CASE` union | `"STALE_CATALOG"`, `"IDEMPOTENCY_CONFLICT"` |
| **Tagged unions** | **`#[serde(tag = "kind", rename_all = "snake_case", rename_all_fields = "camelCase")]`** | Discriminated union on `kind` with `camelCase` payload fields | `{"kind":"rate_limited","bucket":"five_hour","resetAt":"2026-11-24T15:00:00Z"}` |
| Native request IDs | `NativeRequestId` (`Int \| Str`) | `{ kind: "int"; value: number } \| { kind: "str"; value: string }` | `{"kind":"int","value":42}` |
| Counters & sizes | `i64` bounded to `[0, 9_007_199_254_740_991]` (`2^53 - 1`) | `number` (`<= MAX_SAFE_JS_INT`) | `daemonEpoch`, `connGen`, `seq`, `version`, `byteSize`, token totals |
| Wire timestamps | `chrono::DateTime<chrono::Utc>` (RFC 3339 UTC) | `IsoTimestamp` (`string`) | `"2026-11-24T15:00:00Z"` |
| SQLite time ordering | `*_ms INTEGER NOT NULL` (UTC epoch milliseconds) | Not exposed separately; backs `ORDER BY` / `MAX` / expiry | Eliminates variable fractional-second text sort bugs |
| Errors across IPC/HTTP | `CoreRejection { code, message }` | `CoreRejection` | `{"code":"STALE_CONN_GEN","message":"..."}` |

### Golden Tagged-Union Fixtures (`acr-core` & `acr-daemon` unit-tested)
- `AuthState::RateLimited`: `{"kind":"rate_limited","bucket":"five_hour","resetAt":"2026-11-24T15:00:00Z"}`
- `CommandInvokeResponse::Dispatched`: `{"kind":"dispatched","operationId":"op-123"}`
- `CompanionWsEvent::Hello`: `{"kind":"hello","daemonEpoch":7}`

---

## 3. Shared Domain, 5-Axis Runtime & Durable Admission Contracts

### 3.1 Core Modes & Typed Targets
- **Project-Pod Collaboration Modes (`CollaborationMode`):** `guild_swarm`, `native_team`, `hybrid_isolated`.
- **Per-Seat Approval Modes (`ApprovalMode`):** `manual`, `auto_workspace`, `full_control`.
- **Per-Seat Autonomy Modes (`AutonomyMode`):** `living`, `work_focused`, `silent`.
- **Seat Roles & Lifecycle (`SeatRole`, `SeatLifecycleState`):** `lead` (strictly max 1 **active** Lead per `(project_id, canonical_model_family)` via unique partial index) and opt-in `worker` (enforced by SQLite trigger requiring `allow_multiple_seats_per_family = 1` and max 3 active seats per family/project).
- **Typed Dispatch Targets (`DispatchTarget`):** `seat`, `project_talk`, `subagent_direct` (with typed `ChildAddressHandle`: `codex_thread`, `claude_teammate`, `acp_session`, `agy_worker`, `parent_relay_only`), and `subagent_steer_via_lead`.

### 3.2 Durable Per-Principal Operation Admission (`admit_operation`)
Both Desktop IPC and Companion HTTP route mutations through `DaemonHandle::admit_operation(authenticated_principal, request)`:
1. Computes SHA-256 `request_digest` of the canonical request.
2. Under ONE SQLite transaction, checks `(principal_id, client_request_id)`:
   - Identical digest retry → returns stored `OperationAdmissionAck { deduplicated: true, operationId, rootCausalId }`.
   - Mismatched digest reuse → rejects with `IDEMPOTENCY_CONFLICT`.
3. Resolves target seat / Project-Talk coordinator / child thread scope, persists a server-owned `causal_roots` row + `queued` `operations` row (enforcing partial unique index `idx_unique_live_operation_per_seat_thread`), commits, and enqueues into `UnifiedScheduler`.

### 3.3 Five Orthogonal Runtime Axes (`SeatRuntimeSnapshot`)
1. **Transport & Session Binding:** Fenced by `SessionFence { connectionId, seatId, daemonEpoch, connGen, harnessSessionId }`.
2. **Operation Slot:** Validated finite state machine (`queued -> dispatching -> accepted -> terminal`, plus `cancelling` and `indeterminate`). Unique live slot per `(seat_id, target_thread_key)` in SQLite.
3. **Concurrent Pending Approvals & Multi-Question Queue:** Uniquely scoped per `(connection_id, native_request_id_kind, native_request_id_value)` with independent `decisionState`, `deliveryState`, and `vendorResolution`. Supports both `tool_approval` (with opaque `offeredChoices[]`) and multi-question `user_input_questions` (with `isSecret` masking and log/replay exclusion).
4. **Workspace Writer Lease:** Bound to `holderConnectionId` & `processTreeId`; SQLite `BEFORE UPDATE` trigger blocks release while `process_tree_verified_dead = 0`.
5. **First-Class `AuthState`:** Scoped to `(provider, account_id)` on `DriverEvent::AuthStateChanged`.

---

## 4. Narrow Tauri Desktop IPC Contract (`apps/desktop/src-tauri`)

All custom commands are enumerated in `build.rs` (`AppManifest::commands`) and granted strictly to `main` in `capabilities/default.json`. Every command returns typed `Result<T, CoreRejection>`:

| Command | Input | Output | Purpose |
| :--- | :--- | :--- | :--- |
| `get_campus_snapshot` | `{}` | `CampusSnapshot` | Full desktop campus state |
| `get_seat_runtime` | `{ seatId }` | `SeatRuntimeSnapshot \| null` | Latest 5-axis runtime snapshot |
| `list_commands` | `{ seatId }` | `CommandCatalog` | Session/policy-scoped Daemon Command Registry catalog |
| `complete_command` | `{ seatId, catalogRevision, commandId, argText, cursor }` | `CompletionCandidate[]` | Typed UTF-16 offset completions |
| `invoke_command` | `{ request: CommandInvokeRequest }` | `CommandInvokeResponse` | Server-validated dispatch, opaque `TerminalHandoffLease`, Guild result, or typed rejection |
| `admit_operation` | `{ request: OperationAdmissionRequest }` | `OperationAdmissionAck` | Unified durable/idempotent Seat, Project-Talk, or Subagent dispatch |
| `submit_prompt` | `{ payload: SubmitPromptPayload }` | `OperationAdmissionAck` | Convenience wrapper delegating to `admit_operation` |
| `decide_approval` | `{ request: ApprovalDecisionRequest }` | `void` | Atomic pending-request CAS (approval or multi-question answer) |
| `set_seat_approval_mode` | `{ seatId, approvalMode }` | `void` | Live update of per-seat approval mode |
| `set_pod_collaboration_mode` | `{ projectId, collaborationMode }` | `void` | Switch Pod between `guild_swarm`, `native_team`, `hybrid_isolated` |
| `update_project` | `{ request: UpdateProjectRequest }` | `ProjectPod` | Update Project Pod metadata, repoPath, collaboration mode, multi-seat opt-in, and budget caps |
| `list_activity` | `{ limit?, projectId? }` | `ActivityEntry[]` | Recent durable Guild activity entries, newest first |
| `open_preview_webview` | `{ previewId, url, title? }` | `void` | Launches isolated `preview-*` WebView locked to daemon-registered origin |
| `close_preview_webview` | `{ previewId }` | `void` | Closes secondary preview WebView |

### Atomic Build Mode edits

`BuildEditRequest::Batch` uses `{"kind":"batch","label":"...","edits":[...]}`. The label is trimmed, must contain 1 to 120 Unicode characters, and must be a single line without control characters. Batches accept 1 to 256 child edits and reject nesting. Coordinates on tile and object edits must stay within `-32..=64` and `SetTile` enforces the allowlisted floor tile kinds. The edits execute in order inside one transaction. A successful edit or batch creates one durable Undo entry. Undo applies the inverses in reverse order and transactionally restores each affected project's original orphan timestamp, `seat_object_id` bindings, and `whiteboard_object_id` bindings while keeping `policy_revision` strictly monotonic. A child failure rolls back the entire batch.

Loopback dev HTTP accepts batches through `POST /api/v1/build/edit`. Authenticated `POST /api/v1/build/undo` consumes the latest Undo entry and returns it as JSON, or returns `null` when the log is empty.

---

## 5. Private Local IPC (`acr mcp serve` & `acr` CLI ↔ `acr-daemon`)

- **Transport:** Zero loopback TCP. Windows Named Pipe (`FILE_FLAG_FIRST_PIPE_INSTANCE`, `PIPE_REJECT_REMOTE_CLIENTS`, explicit current-user-SID DACL, `GetNamedPipeClientProcessId` + Job verification) or Unix Domain Socket (`0700` dir / `0600` socket, `SO_PEERCRED` / `LOCAL_PEERPID`).
- **Strict Principal Separation:** Peer PID is ALWAYS extracted from the OS kernel (never caller-supplied). Post-handshake connections transition into distinct `AuthenticatedPeer::SeatMcp` (`SeatMcpMessage` only) or `AuthenticatedPeer::LocalUser` (`LocalUserMessage` only) states.
- **Bounded Framing & Lifecycle:** Hard `16 MiB` frame cap (`MAX_IPC_FRAME_BYTES`), strict JSON-RPC `2.0` error codes, `Uninitialized -> Initialized` gating, and frozen session `tools/list` schema.

### Local diagnostics and campus layouts

- **`acr doctor [--json] [--data-dir <path>] [--db <path>] [--checkpoint]`** reports directory access, SQLite health, schema version, daemon epoch, table counts, and storage telemetry. It scans `PATH` for `claude`, `codex`, `gemini`, and `git` without executing them. The DB and any SQLite sidecars must be regular, single-link files reached without following symlinks, junctions, or other reparse points. Plain doctor inspects a private snapshot without changing any source SQLite files. Doctor validates both WAL-index headers whenever SHM exists. If SHM publishes committed frames, doctor verifies the WAL header and the cumulative checksum of every frame through the published commit boundary. Missing, short, or corrupt WAL data for those frames fails inspection. Without SHM, doctor copies the verified WAL for SQLite recovery in the snapshot. On Unix, in-process inspection returns a conflict while an ACR SQLite connection holds the source DB open. A separate CLI process can inspect a running daemon's database. If doctor cannot obtain a stable snapshot, inspection fails. JSON reports file read access in `databaseReadable` and inspection failures in `databaseError`. Storage telemetry includes `dbFileBytes`, `walFileBytes`, `shmFileBytes`, `pageSize`, `pageCount`, `freelistCount`, and `estimatedFreeBytes` (freelist pages times page size). Absent sidecars have null sizes.
- **`acr doctor --checkpoint`** requires an existing DB and the same dual writer lease as daemon startup and offline layout import. Stop the daemon before running it. Doctor samples `walBytesBefore` before opening SQLite and refuses a nonempty rollback journal that could require recovery. It runs `PRAGMA wal_checkpoint(TRUNCATE)` in the existing journal mode, samples `walBytesAfter` after closing SQLite, then performs a read-only inspection. Both output modes retain the busy status, log and checkpointed frame counts, and before and after WAL sizes once SQLite returns its checkpoint row. JSON puts these fields under `checkpoint`. A missing DB, a busy result, or a later cleanup or stat error appears in `checkpointError` and causes a nonzero exit. If the final WAL size cannot be verified, `walBytesAfter` is null.
- **Writer leases across upgrades.** Daemon startup, offline layout import, and offline checkpoint take exclusive OS locks on both the verified DB file and its legacy `.lock` sibling (the DB extension replaced by `.lock`). The lock sibling is opened relative to the pinned DB parent and must be a regular, single-link file. Contention on either lock blocks the writer. Holding both locks coordinates binaries that use either lease during upgrades. On Unix, the DB lease uses `flock`, and its descriptor stays open through SQLite close. SQLite sidecar deletion requires a pinned parent directory owned by the effective user with group and other write permissions disabled.
- **`acr layout export [--out <file>] [--db <path>]`** resolves directory aliases at the export entry point, opens the DB leaf and its sidecars without following links, and reads the floor and unbound decor in one read-only SQLite snapshot. It emits pretty JSON to stdout or atomically replaces a sibling destination file, refusing reparse points, symlinks, and any output matching or aliasing the DB or its `-wal`, `-shm`, `-journal`, or `.lock` siblings.
- **`acr layout import <file> [--db <path>]`** requires a regular non-symlink file capped at `1 MiB` (`MAX_LAYOUT_IMPORT_BYTES = 1_048_576`) before deserialization across both CLI and daemon LocalUser `layout.import` IPC (measuring raw UTF-8 layout payload bytes before JSON parsing), validates the incoming layout, and atomically replaces the floor and unbound decor in the existing database (including replacing invalid legacy out-of-bounds snapshots). Offline imports use the dual writer lease in maintenance mode without advancing `daemon_epoch` or running daemon crash recovery. If the running daemon owns the requested database, the CLI routes through authenticated `layout.import` LocalUser IPC. LocalUser IPC also supports `layout.export`.
- **`CampusLayoutExport`** carries `schemaVersion: 1`, `exportedAt`, `tiles`, and `decor`. Imports accept up to 4,096 unique tiles of kind `tile_wood`, `tile_stone`, `tile_accent`, or `rug_pod`, and up to 256 unique unbound decor objects. Coordinates range from -32 through 64 and rotations from 0 through 3. The import preserves seats, projects, and station objects. An imported decor ID that collides with a protected object produces a conflict. Each successful import is reversible in one Undo, including layouts with more than 256 changes.

---

## 6. Remote Companion HTTP & WebSocket Contract (`axum`)

Fail-closed by default: `build_companion_router` refuses to construct when `transportMode == "disabled"` or `allowedOrigin` is not an explicit `https://` origin.

| Endpoint | Method | Auth / Security Rules | Payload / Behavior |
| :--- | :--- | :--- | :--- |
| `/api/v1/health` | `GET` | Companion origin | `CompanionHealthResponse { status, daemonEpoch }` |
| `/api/v1/snapshot` | `GET` | Active non-revoked `DeviceGrant` | Scope-filtered `CompanionCampusSnapshot` (omits host paths & raw payloads) |
| `/api/v1/activity` | `GET` | Active non-revoked `DeviceGrant` with `companion:read` | `ActivityEntry[]`, newest first, with optional `limit` and `projectId` |
| `/api/v1/operations` | `POST` | Device auth + exact `Origin` + CSRF | `OperationAdmissionRequest` → `202 Accepted` (`OperationAdmissionAck`) |
| `/api/v1/approvals/{approval_id}/payload` | `GET` | Active non-revoked `DeviceGrant` | `ApprovalFullPayloadView` + server-issued single-use `remoteChallengeToken` |
| `/api/v1/approvals/{approval_id}/decide` | `POST` | Device auth + Origin + CSRF + `Path == Body` + `RemoteApprovalPolicy` + one-use `remoteChallengeToken` | `ApprovalDecisionRequest` → `204 No Content` |
| `/api/v1/projects/{project_id}` | `POST` | Device auth + `companion:write` + project scope + Origin + CSRF (forbids remote `repoPath` edits) | `UpdateProjectRequest` body → `CompanionProjectSummary` |
| `/api/v1/ws` | `GET` (WS) | Active non-revoked `DeviceGrant` (`DeviceWsRegistry` closes WS atomically on revoke/shutdown) | **Strictly read-only** `CompanionWsEvent` stream; closes immediately on any client write frame |

### Guild activity and static packs

`ActivityEntry` contains `id`, `kind`, `createdAt`, `projectId`, `seatId`, `title`, and `detail`. Project, seat, and detail are nullable. The timeline records turn start and completion, approval requests and resolutions, subagent spawn and finish, whiteboard updates (posts, task creation, status transitions, artifact pins), rewards, and build edits using safe fixed summaries and reviewed structured fields (never arbitrary free-text batch labels, whiteboard message text, or raw task titles). Text is additionally redacted and bounded before persistence.

`GET /api/v1/activity` accepts strictly `limit` (default 50, clamped 1..=200), `offset` (default 0, validated 0..=500), and optional `projectId`, rejecting unknown query parameters with `400 Bad Request`. The SQLite log retains the latest 500 entries and survives daemon restarts. An explicit `projectId` outside a device's `project:` grant OR live `seat:` coverage returns `403 Forbidden`. For any resource-scoped remote Companion token (`project:`, `seat:`, or both), strict null-scope exclusion applies across BOTH HTTP `GET /api/v1/activity` and live WebSocket `activity_logged`: entries with `projectId == null` or `seatId == null` are never delivered to scoped remote tokens, and non-null entries must match all granted project and seat scopes. Companion WebSocket clients receive the persisted entry in `{"kind":"daemon_event","event":{"kind":"activity_logged","entry":...,"daemonEpoch":...}}` under the exact same resource scopes (live daemon emissions populate `daemonEpoch` with the originating daemon epoch so Tauri/WS clients can fence delayed pushes across epoch rollovers). Loopback dev HTTP uses the same query with the dev read token.

Companion and dev HTTP serve only the allowlisted `pack-default`, `pack-modern`, and `pack-cyberpunk` packs at `/assets/<pack-id>` through a fail-closed pinned-root pack handler that pins the configured root handle first, opens allowlisted pack children and asset components strictly relative to that pinned handle without following symlinks, junctions, or reparse points, and selects legacy single-pack mode only when the pinned root has no `pack-*` children and directly contains a regular non-symlink `manifest.json` (mounting strictly that single pinned directory as `/assets/pack-default` without traversing to parent sibling directories). Flat compiled bundles directly in `web/assets/` are served through a separate pinned no-follow `web/assets` directory handle (rejecting symlinked/junctioned `web/assets` directories, subdirectories like `/assets/<other>/...`, and OS-equivalent aliases like `/assets./...` with `404`), evaluating `If-None-Match` (including `*`) before `Range` processing. All pack responses (`200` and `304`, including non-HTML assets like `manifest.json`, `.webp`, and `.svg`) on BOTH Companion and dev HTTP emit strong `ETag`, `Last-Modified`, `Content-Security-Policy`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, and `Referrer-Policy: no-referrer` (plus `Cache-Control: private, no-cache` on HTML/XHTML documents), evaluating all `If-None-Match` header lines on raw bytes ahead of `If-Modified-Since`.

---

## 7. SQLite WAL Schema Overview (`crates/acr-core/migrations/0001_init.sql`)

Single authoritative database (`~/.agent-connect/guild.sqlite`) with `PRAGMA journal_mode = WAL`, `PRAGMA synchronous = FULL`, `PRAGMA foreign_keys = ON`, and `SCHEMA_VERSION` rollback guard:

- **Strict Domain & Topology Constraints:** `CHECK` constraints on every enum (including `rug_pod` Project Carpets and 4-direction axial `rot IN 0..=3` for `0=SE, 1=SW, 2=NW, 3=NE`), boolean, JSON-object column, and safe-integer counter; triggers enforcing worker opt-in, max 3 active seats per family/project, same-project `coordinator_seat_id` / `whiteboard_object_id`, and writer-lease process-tree termination before release.
- **Project Carpet Workspace Summaries & Localized Prompts:** `CampusSnapshot.projectWorkspaces` projects per-project carpet bounds, Git branch, active worktrees/seats, pending approvals, open quests, daily spend, and hourly turns. `acr_core::prompt_templates` renders localized World Skill, Project-Talk, crash recovery, subagent steer relay, and quick-prompt templates keyed by persisted `GuildSettings.locale`.
- **Durable Operations & Approvals:** Unique `(principal_id, client_request_id)`, unique active slot `idx_unique_live_operation_per_seat_thread`, connection-scoped lossless `UNIQUE (connection_id, native_request_id_kind, native_request_id_value)`, and `remote_approval_challenges` single-use consumption table.
- **Guild Activity.** Schema migration 6 adds the bounded `activity_log` table and indexes on timestamp and project.
- **Collaboration & Immutability:** `causal_roots` (`wakes_used <= max_wakes`), `wake_debounce_slots`, `whiteboard_posts` (`UNIQUE (project_id, seq)` + mandatory non-null source/object/watermark keys on `native_projection`), `whiteboard_cursors` (durable per-seat `[Guild]` cursor), immutable `whiteboard_artifacts` (`BEFORE UPDATE` abort trigger + SHA-256 hex check), and `cross_project_grants`.
- **Four Strictly Separated Ledgers:** `account_quotas`, `usage_samples` (deduplicated by `(seat_id, harness_turn_id, child_key, source_frame_id)` with explicit `delta | cumulative_watermark`), `session_context_metrics` (fenced by `(daemon_epoch, conn_gen)`), and strictly append-only `reward_events` (`BEFORE UPDATE` / `BEFORE DELETE` abort triggers) backing `model_career_view` (ordered by integer `created_at_ms`).

---

## 8. Engineering & Coding-Style Standards

1. **Strict Modularization & Isolation:** Small, single-responsibility modules; zero cross-layer leakage.
2. **Single Source of Truth for Types:** Update `acr-core`, `@acr/shared-types`, golden JSON tests, and `docs/contracts.md` in lockstep.
3. **Secret Hygiene:** Wrap nonces/tokens/env secrets in `RedactedSecret` (custom `Debug` emits `[REDACTED]`); never persist raw secret answers or expose internal host paths (`blob_path`, `repo_path`) to remote clients.
4. **Fail-Closed Defaults:** Untrusted workspace profile, `manual` approvals, `disabled` Companion transport, explicit `ServiceUnavailable`/`NotFound` errors instead of fabricated empty results.
5. **Strict Compiler & Test Hygiene:** Zero warnings on `cargo check --workspace`, passing `cargo test --workspace`, and zero errors on `pnpm -r typecheck`.
