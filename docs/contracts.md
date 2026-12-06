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
- **Per-Seat Approval Modes (`ApprovalMode`):** `manual`, `auto_workspace`, `smart`, `full_control`.
- **Per-Seat Autonomy Modes (`AutonomyMode`):** `living`, `work_focused`, `silent`.
- **Seat roles and lifecycle (`SeatRole`, `SeatLifecycleState`).** A project can have 64 active agents across all model families. Retired agents do not count. A unique partial index enforces one active `lead` per family. Create, move, summon and restore return the intended role when available and return `worker` when the same family already has an active lead. Retirement and summary forks promote the oldest active worker by rowid in the same transaction when a lead departs. Hybrid Isolated guild-board writes require a lead. Family quest targets resolve to the lead, then to the oldest active seat of the family.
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
| `list_commands` | `{ seatId }` | `CommandCatalog` | Session/policy-scoped Daemon Command Registry catalog of app-invocable commands |
| `complete_command` | `{ seatId, catalogRevision, commandId, argText, cursor }` | `CompletionCandidate[]` | Typed UTF-16 offset completions |
| `invoke_command` | `{ request: CommandInvokeRequest }` | `CommandInvokeResponse` | Server-validated dispatch, Guild result, or typed rejection |
| `admit_operation` | `{ request: OperationAdmissionRequest }` | `OperationAdmissionAck` | Unified durable/idempotent Seat, Project-Talk, or Subagent dispatch |
| `submit_prompt` | `{ payload: SubmitPromptPayload }` | `OperationAdmissionAck` | Convenience wrapper delegating to `admit_operation` |
| `show_desktop_notification` | `{ kind, title, body }` | `DesktopNotificationResult` | Submit a translated desktop notification when the main window is unfocused |
| `set_interface_scale` | `{ percent }` | `void` | Apply main-window webview zoom |
| `decide_approval` | `{ request: ApprovalDecisionRequest }` | `void` | Atomic pending-request CAS (approval or multi-question answer) |
| `set_seat_approval_mode` | `{ seatId, approvalMode }` | `void` | Live update of per-seat approval mode |
| `set_project_approval_mode` | `{ projectId, mode, expectedDaemonEpoch }` | `ProjectApprovalModeOutcome` | Save a project default and apply it to active agents |
| `set_pod_collaboration_mode` | `{ projectId, collaborationMode }` | `void` | Switch Pod between `guild_swarm`, `native_team`, `hybrid_isolated` |
| `update_project` | `{ request: UpdateProjectRequest }` | `ProjectPod` | Update Project Pod metadata, repoPath and collaboration mode |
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

`GET /api/v1/activity` accepts strictly `limit` (default 50, clamped 1..=200), `offset` (default 0, validated 0..=500), and optional `projectId`, rejecting unknown query parameters with `400 Bad Request`. The SQLite log retains 20,000 entries by default and survives daemon restarts. An explicit `projectId` outside a device's `project:` grant OR live `seat:` coverage returns `403 Forbidden`. For any resource-scoped remote Companion token (`project:`, `seat:`, or both), strict null-scope exclusion applies across BOTH HTTP `GET /api/v1/activity` and live WebSocket `activity_logged`: entries with `projectId == null` or `seatId == null` are never delivered to scoped remote tokens, and non-null entries must match all granted project and seat scopes. Companion WebSocket clients receive the persisted entry in `{"kind":"daemon_event","event":{"kind":"activity_logged","entry":...,"daemonEpoch":...}}` under the exact same resource scopes (live daemon emissions populate `daemonEpoch` with the originating daemon epoch so Tauri/WS clients can fence delayed pushes across epoch rollovers). Loopback dev HTTP uses the same query with the dev read token.

Companion and dev HTTP serve only the allowlisted `pack-default`, `pack-modern`, and `pack-cyberpunk` packs at `/assets/<pack-id>` through a fail-closed pinned-root pack handler that pins the configured root handle first, opens allowlisted pack children and asset components strictly relative to that pinned handle without following symlinks, junctions, or reparse points, and selects legacy single-pack mode only when the pinned root has no `pack-*` children and directly contains a regular non-symlink `manifest.json` (mounting strictly that single pinned directory as `/assets/pack-default` without traversing to parent sibling directories). Flat compiled bundles directly in `web/assets/` are served through a separate pinned no-follow `web/assets` directory handle (rejecting symlinked/junctioned `web/assets` directories, subdirectories like `/assets/<other>/...`, and OS-equivalent aliases like `/assets./...` with `404`), evaluating `If-None-Match` (including `*`) before `Range` processing. All pack responses (`200` and `304`, including non-HTML assets like `manifest.json`, `.webp`, and `.svg`) on BOTH Companion and dev HTTP emit strong `ETag`, `Last-Modified`, `Content-Security-Policy`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, and `Referrer-Policy: no-referrer` (plus `Cache-Control: private, no-cache` on HTML/XHTML documents), evaluating all `If-None-Match` header lines on raw bytes ahead of `If-Modified-Since`.

---

## 7. SQLite WAL Schema Overview (`crates/acr-core/migrations/0001_init.sql`)

Single authoritative database (`~/.agent-connect/guild.sqlite`) with `PRAGMA journal_mode = WAL`, `PRAGMA synchronous = FULL`, `PRAGMA foreign_keys = ON`, and `SCHEMA_VERSION` rollback guard:

- **Strict Domain & Topology Constraints:** `CHECK` constraints on every enum (including `rug_pod` Project Carpets and 4-direction axial `rot IN 0..=3` for `0=SE, 1=SW, 2=NW, 3=NE`), boolean, JSON-object column, and safe-integer counter; triggers enforcing the project-wide active agent cap, same-project `coordinator_seat_id` / `whiteboard_object_id`, and writer-lease process-tree termination before release.
- **Project Carpet Workspace Summaries & Localized Prompts:** `CampusSnapshot.projectWorkspaces` projects per-project carpet bounds, Git branch, active worktrees/seats, pending approvals, open quests, daily spend, and hourly turns. `acr_core::prompt_templates` renders localized World Skill, Project-Talk, crash recovery, subagent steer relay, and quick-prompt templates keyed by persisted `GuildSettings.locale`.
- **Durable Operations & Approvals:** Unique `(principal_id, client_request_id)`, unique active slot `idx_unique_live_operation_per_seat_thread`, connection-scoped lossless `UNIQUE (connection_id, native_request_id_kind, native_request_id_value)`, and `remote_approval_challenges` single-use consumption table.
- **Guild Activity.** Schema migration 6 adds the bounded `activity_log` table and indexes on timestamp and project.
- **Collaboration & Immutability:** `causal_roots`, `agent_inbox`, `project_wake_buckets`, `whiteboard_posts` (`UNIQUE (project_id, seq)` + mandatory non-null source/object/watermark keys on `native_projection`), `whiteboard_cursors` (durable per-seat `[Guild]` cursor), immutable `whiteboard_artifacts` (`BEFORE UPDATE` abort trigger + SHA-256 hex check).
- **Four Strictly Separated Ledgers:** `account_quotas`, `usage_samples` (deduplicated by `(seat_id, harness_turn_id, child_key, source_frame_id)` with explicit `delta | cumulative_watermark`), `session_context_metrics` (fenced by `(daemon_epoch, conn_gen)`), and strictly append-only `reward_events` (`BEFORE UPDATE` / `BEFORE DELETE` abort triggers) backing `model_career_view` (ordered by integer `created_at_ms`).

---

## 8. Engineering & Coding-Style Standards

1. **Strict Modularization & Isolation:** Small, single-responsibility modules; zero cross-layer leakage.
2. **Single Source of Truth for Types:** Update `acr-core`, `@acr/shared-types`, golden JSON tests, and `docs/contracts.md` in lockstep.
3. **Secret Hygiene:** Wrap nonces/tokens/env secrets in `RedactedSecret` (custom `Debug` emits `[REDACTED]`); never persist raw secret answers or expose internal host paths (`blob_path`, `repo_path`) to remote clients.
4. **Fail-Closed Defaults:** Untrusted workspace profile, `manual` approvals, `disabled` Companion transport, explicit `ServiceUnavailable`/`NotFound` errors instead of fabricated empty results.
5. **Strict Compiler & Test Hygiene:** Zero warnings on `cargo check --workspace`, passing `cargo test --workspace`, and zero errors on `pnpm -r typecheck`.

## 9. Chat history and desktop Project Pod founding

- Tauri `get_chat_history({ request })` and Companion `GET /api/v1/chat/history` accept `expectedDaemonEpoch`, optional `threadKey`, optional exclusive `beforeSeq`, and optional `limit` (default 32, range 1 through 100). A cursor requires a thread key. The response is `{ daemonEpoch, threads: [{ threadKey, entries, nextCursor }] }`. Each thread returns its newest matching entries in ascending sequence. `nextCursor` is the oldest returned sequence when older entries exist, or null.
- `ChatWireEntry` includes `id`, `seq`, `seatId`, `projectId`, `threadKey`, `turnId`, `createdAt`, `updatedAt`, `turnStatus` and `truncated`. The status is `streaming`, `completed`, `failed`, `interrupted` or `indeterminate`. Kinds are `user { text, clientRequestId }`, `assistant { text, authorLabel }`, `tool_call { toolName, input, output, succeeded }` and `diff { summary }`. A user entry uses the operation ID as its turn ID until a native turn is known. The nullable fields are `clientRequestId`, `output` and `succeeded`.
- Tauri `acr://event` emits `{ kind: "chat_upsert", daemonEpoch, threadKey, entries }`. Companion sends the same event inside `{ kind: "daemon_event", event }` on the authenticated read-only socket. History requires `companion:read` or `companion:*` plus applicable project and seat restrictions. Companion receives tool names and outcomes with empty inputs and null outputs.
- Tauri `create_project_pod({ request: { clientRequestId, expectedDaemonEpoch, draft } })` returns a `ProjectPod`. A draft has string fields `name`, `repoPath`, `accentColor`, `shapeGlyph` and enum `collaborationMode`. The repo path must resolve to an existing absolute directory, is stored canonically, and remains untrusted. Reuse of an idempotency key with a different draft returns `IDEMPOTENCY_CONFLICT`. A repo already assigned to a pod returns `DUPLICATE_REPO_PATH`.
- Tauri `abandon_project_pod({ projectId, expectedDaemonEpoch })` returns void on removing a newly founded pod that has never had an anchor and currently has no campus objects or seats. Creation and abandonment emit `campus_updated` with `project_created` and `project_founding_abandoned` respectively. Both commands are authorized for the main desktop window.
- Tauri `complete_local_path({ prefix })` returns up to 32 matching directory paths. It scans up to 4,096 entries in the absolute parent directory and skips symlinks and Windows reparse points.

## BE2 desktop seat management

The main Tauri window exposes the following commands. Request keys use camelCase. A rejected request returns `CoreRejection { code, message }`. Commands that return `void` serialize the Rust unit value as `null`.

| Command | Arguments | Result |
| --- | --- | --- |
| `set_seat_autonomy_mode` | `{ seatId, autonomyMode, expectedDaemonEpoch }` | `void` |
| `list_queued_prompts` | `{ seatId }` | `QueuedPrompt[]` |
| `update_queued_prompt` | `{ request: UpdateQueuedPrompt, expectedDaemonEpoch }` | `{ outcome: "updated" \| "already_started" }` |
| `cancel_queued_prompt` | `{ operationId, expectedDaemonEpoch }` | `{ outcome: "cancelled" \| "already_started" }` |
| `steer_queued_prompt` | `{ operationId, expectedDaemonEpoch }` | `{ outcome: "steered" \| "started" \| "requeued" \| "already_started" }` |
| `search_project_files` | `{ request: { projectId, seatId?, query, limit? } }` | `{ items: { path, name, kind: "file" \| "dir" }[], truncated, indexing }` |
| `set_seat_awake` | `{ seatId, awake, expectedDaemonEpoch }` | `void` |
| `create_seat` | `{ request: { expectedDaemonEpoch, clientRequestId, draft: SeatDraft } }` | `SeatInstance` |
| `update_seat` | `{ request: { expectedDaemonEpoch, seatId, ...UpdateSeatPatch } }` | `SeatInstance` |
| `retire_seat` | `{ seatId, expectedDaemonEpoch }` | `SeatInstance` |
| `relocate_seat` | `{ request: { expectedDaemonEpoch, seatId, targetProjectId, targetObjectId, strategy } }` | `SeatInstance` |
| `list_seat_presets` | `{}` | `SeatPreset[]` |
| `create_seat_preset` | `{ draft: SeatPresetDraft, expectedDaemonEpoch }` | `SeatPreset` |
| `update_seat_preset` | `{ presetId, draft: SeatPresetDraft, expectedDaemonEpoch }` | `SeatPreset` |
| `delete_seat_preset` | `{ presetId, expectedDaemonEpoch }` | `void` |
| `inspect_project_trust` | `{ projectId }` | `ProjectTrustInspection` |
| `set_project_trust` | `{ projectId, expectedHash: string \| null, trusted, expectedDaemonEpoch }` | `ProjectPod` |
| `list_devices` | `{}` | `DeviceGrant[]` |
| `revoke_device` | `{ deviceId, expectedDaemonEpoch }` | `void` |

`SeatSettings` contains `{ harness, family, modelId, effort: string | null, approvalMode, autonomyMode }`. Its harness values are `codex`, `claude_code` and `acp`. `SeatPresetDraft` contains `{ name, settings: SeatSettings }`. `SeatPreset` adds `{ id, builtIn }`. The three built-ins are `preset-gpt`, `preset-claude` and `preset-gemini`. There can be up to 64 active custom presets. Deleting a preset hides it from creation and keeps existing seat references valid.

`SeatDraft` contains `{ projectId, displayName, seatObjectId: ObjectId | null, seatRole, source }`. `source` is `{ kind: "preset", presetId }` or `{ kind: "custom", settings: SeatSettingsDraft }`. `UpdateSeatPatch` permits `displayName`, `modelId`, `effort`, `approvalMode` and `autonomyMode`. Omitted fields keep their values. An explicit `effort: null` clears the override. Desktop seats include `effort` and `userAsleep`. Model and effort are opaque identifiers of up to 160 and 80 ASCII characters respectively. An empty model uses the CLI default. A repeated create with the same request ID and draft returns the same seat. A different draft under that ID rejects with `IDEMPOTENCY_CONFLICT`.

`ProjectTrustInspection` contains `{ projectId, settingsHash, entries, untrustedLaunchLimits }`. Each entry is `{ harness, kind, name, relativePath }` with kind `hooks`, `mcp_servers`, `instruction_file`, `skill` `plugin`, `permission` or `command`. Each limit is `{ harness, reasonCode }`. Review bounds reject with `REVIEW_LIMIT_EXCEEDED`. Trust grants require the reviewed `settingsHash`. A stale proof rejects with `STALE_TRUST_HASH`. Revocation accepts a null hash. Companion principals receive `FORBIDDEN` from every BE2 daemon entry point, and Companion HTTP exposes no BE2 routes. Tauri enables `seatLifecycle`, `seatRelocation`, `workspaceTrust` and `deviceRevocation`.

The desktop uses the existing `campus_updated { daemonEpoch, reason }` event for durable changes and `seat_runtime_updated { seatId, derivedAnimation }` for live seat changes. A summary fork emits `chat_upsert { daemonEpoch, threadKey, entries }` for the new seat's summary. A promoted lead is visible on the refreshed roster and emits the usual `seat_runtime_updated` event. A create, move, summon or restore past the project cap rejects with `{ code: "POLICY_DENIED", message: "This project already has 64 agents." }`. Epoch mismatches reject with `CONFLICT`.

## BE4 harness health and setup

| Desktop IPC | Arguments | Result |
| --- | --- | --- |
| `probe_harnesses` | `{ refresh: boolean, expectedDaemonEpoch }` | `HarnessHealth[]` |
| `get_setup_state` | `{ expectedDaemonEpoch }` | `SetupState` |
| `set_setup_state` | `{ patch: { completedAt?: IsoTimestamp \| null, lastStep?: string \| null }, expectedDaemonEpoch }` | `SetupState` |
| `get_harness_sign_in_command` | `{ harness: HarnessKind }` | `"codex login" \| "claude auth login" \| "agy acp --login" \| null` |
| `inspect_repository` | `{ path: string }` | `{ isGit: boolean, branch: string \| null, dirty: boolean \| null, remoteHost: string \| null, displayName: string }` |

`HarnessHealth` contains `harness`, `displayName`, `state`, `version`, `testedVersion`, `minimumVersion`, `displayPath`, `auth`, `accountLabel`, `quota`, `models`, `reasonCode` and `checkedAt`. Version fields, path, plan label and reason are nullable. `checkedAt` is an ISO timestamp. States are `ready`, `untested_version`, `signed_out`, `outdated`, `handshake_failed`, `blocked` and `missing`. Auth is `signed_in`, `signed_out` or `unknown`. The CLI probe covers Codex, Claude Code and Antigravity.

`HarnessQuotaWindow` is `{ label: string, usedPercent: number | null, windowMinutes: number | null, resetsAt: IsoTimestamp | null }`. `HarnessModelOption` is `{ id: string, label: string, isDefault: boolean, efforts: string[] }`. The catalogue is capped at 64 entries. An empty seat `modelSlug` selects the CLI default and can be displayed using the catalogue entry with `isDefault: true`.

`harness_launch_rejected` is `{ kind: "harness_launch_rejected", daemonEpoch, seatId, rejection: CoreRejection }` on desktop. An Antigravity model rejection carries `UNSUPPORTED_MODEL`. An own lease with unverified process death carries `OWN_WRITER_LEASE_HELD` and settles the operation as failed before send. Another seat holding the requested folder puts the prompt back in the workspace queue after a 250 ms cooldown.

`harness_health_updated` is `{ kind: "harness_health_updated", daemonEpoch, health: HarnessHealth[] }` on desktop. Authenticated `GET /api/v1/harnesses` requires unrestricted `companion:read` and returns the same records with `displayPath` and `quota` omitted.

The transport methods are `probeHarnesses(refresh?)`, `getSetupState()`, `setSetupState(patch)`, `getHarnessSignInCommand(harness)` and `inspectRepository(path)`. Capability flags are `harnessHealth`, `setupState` and `repositoryInspection`. `SetupState` is `{ completedAt: IsoTimestamp | null, lastStep: string | null }`. Omitted patch fields keep their value. Explicit null clears a field. The slug accepts up to 32 ASCII letters, digits, underscores or hyphens.

Launch qualification rejection codes include `BELOW_MINIMUM`, `INVALID_CLI_VERSION`, `HANDSHAKE_FAILED`, `HARNESS_SIGNED_OUT` and `UNSUPPORTED_MODEL`. Health also reports `NOT_FOUND`, `PATH_NOT_TRUSTED`, `DACL_UNSAFE`, `PROBE_TIMEOUT` and `DRIVER_UNAVAILABLE`.

## BE3 workspaces

### Where a seat works

`SeatRuntimeSnapshot.workspace` is `SeatWorkspaceView | null`, filled in when a snapshot is read: `{ kind: "repository" | "worktree" | "app_folder", displayPath: string | null, branch: string | null, queuePosition: number | null, waitingForSeatId: SeatId | null }`. `CompanionSeatSummary.workspace` is `{ kind, branch, queuePosition } | null`. A Companion never receives a host path.

- A project without a repository uses `<data dir>/workspaces/<project id>`, created for the owner only. The operating system's temp folder is never used.
- The first seat of a project with a repository uses the repository folder itself. The choice is one database transaction (`reserve_workspace`), so two first prompts cannot both take it.
- Another seat gets its own Git worktree under `<data dir>/worktrees/<repository hash>/`, on a new branch `acr/<seat short id>`. A project has at most 16 worktrees (`WORKTREE_LIMIT`). A worktree whose folder was deleted comes back from its branch.
- A folder that cannot be split is used in turns. This covers a folder without Git, a repository without a commit, and a repository whose configuration names programs or other places to read from (filters, `include`, partial clones, `core.worktree` and similar). The later prompt stays `queued` with a `queuePosition`. A waiting seat holds at most 32 prompts (`QUEUE_FULL`). Stopping the seat cancels its waiting prompt, retiring the seat interrupts it, and a restart keeps it.

Git runs without hooks, file system monitors, lazy fetches or remote protocols, with `GIT_LFS_SKIP_SMUDGE=1` and a time limit of 120 s. Files stored in Git LFS are therefore pointer files in a worktree until the agent or the user runs `git lfs pull` there. The user's branch and uncommitted changes are never touched.

A worktree shares the project's reviewed settings only when its own settings hash is the same. Otherwise the seat starts there as `untrusted` with `manual` approval.

### Worktree commands

| Desktop IPC | Arguments | Result |
| --- | --- | --- |
| `list_project_worktrees` | `{ projectId }` | `ProjectWorktree[]` |
| `remove_worktree` | `{ request: RemoveWorktreeRequest }` | `RemoveWorktreeOutcome` |

`ProjectWorktree` includes `contentsToken: string | null`. `RemoveWorktreeRequest` is `{ worktreeId, expectedDaemonEpoch, expectedHead, discard, expectedDirty, expectedContentsToken, expectedUnmergedCommits }`. A worktree in use rejects with `WRITER_LEASE_HELD`. Uncommitted changes or commits that no other branch holds require `discard: true` and the exact listed state, including a matching non-null contents token. `expectedContentsToken` is `string | null`. The token covers Git status with all untracked files and the size and modification time of listed paths. If the token cannot be computed, work that would be lost must be cleaned up by hand. A changed state rejects with `CONFLICT`. `RemoveWorktreeOutcome` is `{ worktreeId, branch, branchKept }`. Only worktrees this app recorded can be removed. Companion principals receive `FORBIDDEN` and no Companion route exists. The capability flag is `projectWorktrees`.

### Interrupted turns

`operations.process_ended` is set only after the operating system confirmed that the turn's process tree ended and its folder lease was released. The turn's outcome stays `indeterminate`. The seat's next prompt settles it as `interrupted`, and it is never sent again. Without that proof the seat stays blocked.

`daemon_runs` records the process id and start time of each epoch. At the next start, the leases and turns of an earlier epoch are released only when that process is gone or its id belongs to a process with another start time. This holds on Windows, where a job object ends every agent with the daemon. On other systems the state is unknown and nothing is released.

### Claude's workspace check

Untrusted Claude refuses a workspace when the workspace or any ancestor contains `.claude/`, `.claude.json` or `.mcp.json`. The user's home directory itself is skipped. The signed-in user wrote its `.claude`, and the CLI loads or skips it by its own flags. Every other ancestor is still refused, below home and above it, in the given path and in the resolved one, and the workspace may not be home itself. Home comes from the operating system's account record, so neither a repository nor an environment variable can move it. An unknown home skips nothing.

Migration `0010_workspaces.sql` adds `daemon_runs`, `managed_worktrees`, `workspace_waits` and `operations.process_ended`.

## BE5 personas and room actions

### A seat's persona

A persona is text the user gave to one seat. The daemon has no catalogue and no persona wording of its own, except the frame in `crates/acr-core/src/persona_frame.json`. The snapshot carries `seatPersonas: Record<SeatId, { persona: SeatPersona | null, revision }>`. A seat that never had one has no record. After a persona was taken off, the record stays with `persona: null`. `CompanionSeatSummary.persona` is `{ personaId, strength } | null`: a Companion never receives persona text.

`SeatPersona` is `{ personaId, strength, name, selfName, userTitle, voice, examples }`. The limits count Unicode scalars: `personaId` 64 of `[A-Za-z0-9._-]`, `name` 40, `selfName` and `userTitle` 24, `voice` 1200, and up to 7 examples of 120 each per language. Control characters, invisible characters, direction overrides and line separators are removed. Only `voice` keeps line breaks. A persona without a name in either language is refused.

| Desktop IPC | Arguments | Result |
| --- | --- | --- |
| `set_seat_persona` | `{ seatId, expectedRevision, persona, expectedDaemonEpoch }` | `SeatPersonaRecord` |
| `pick_directory` | `{}` | `string \| null` |

`expectedRevision` is 0 before the first persona. Rejections are `REVISION_CONFLICT`, `INVALID_PERSONA` and `SEAT_NOT_FOUND`. Storing the same text again changes nothing. Retiring a seat removes its record. A seat that moves to another project takes its persona along. The client method is `setSeatPersona`, and the capability flag is `seatPersona` (desktop and demo). The desktop sends the default persona of a seat that has no record.

### How an agent receives it

The section is appended to the World Skill, after the safety and untrusted-data sentences, between `[Style guidance]` markers, with every line of persona text quoted. It is at most 6000 bytes. Placeholders inside user text are not expanded. Living seats use the chosen strength, the other modes use `subtle` at most, and `off` renders nothing.

- Claude takes it with `--append-system-prompt`, Codex with its developer instructions.
- ACP agents take it as the system prompt when they advertise one. Otherwise the whole guide is put once before the first prompt of a new session, between `=== Campus guide ===` and `=== End of guide ===`.
- A change during a conversation prefixes the next prompt once with the frame's `changed` or `off` note. `persona_deliveries` remembers per conversation which revision it knows, so a restart repeats nothing. Claude keeps the first run's appended prompt when it resumes (`--system-prompt-snapshot`), so the note is what reaches a resumed conversation.
- The chat history holds what the user typed. Persona text is never in logs, audit rows, tool arguments or Companion data.

### Room tools

`world_get_self`, `world_look`, `world_list_agents`, `world_recent_events`, `world_speak`, `world_emote` and `world_move_to` change nothing outside the room. They raise no approval in any mode when they come from the verified `acr_world` server. A tool name alone never counts, and every other tool asks as before, `world_message_agent` and board writes included.

| CLI | How the server is verified | How the tools are allowed |
| --- | --- | --- |
| Claude | `mcp_status` lists exactly one `acr_world`, not from a project, whose command is the one this app sent | The permission request is answered by the driver |
| Codex | The configuration file this app wrote is read back strictly | `tools.<tool>.approval_mode = "approve"` for these seven |
| ACP | The request names the server this app offered and carries only known argument keys | The single `allow_once` option is taken, unless the session was downgraded |

Claude's `--safe-mode` drops servers given with `--mcp-config`. Untrusted Claude seats therefore get the server with a `mcp_set_servers` control request after `initialize`. This was checked with Claude Code 2.1.330: it connects and lists the tools. A refusal leaves the seat without room tools and is logged. Whether the prompt is really skipped in a live turn was not checked, because no turn was started for it.

`world_move_to` takes `desk`, `object:<id>`, `seat:<id>`, the name of a station kind, or the asset id of a shared decor piece (`prop_cafe`). Reachable are this project's objects and teammates, and shared objects (no project) whose anchor is not on another project's carpet; `world_look` lists them under `stations` and `sharedFurniture`. Carpets are floor and never a target. Another project's object, seat, or anything on its carpet is refused with `other_project_area` in every scope setting; an unknown target is refused with `unknown_target` and a short list of valid ones (desk, own stations, teammates, then shared furniture). The client still routes across the whole floor, but an errand never ends on a standing spot of another project's carpet. Limits per seat are 8 speeches a minute (3 at once), 12 emotes (4 at once) and 6 moves (2 at once). A refusal is a tool result and does not end the turn.

`world_recent_events { scope?: 'project' | 'campus', after_seq?: integer, limit?: integer }` reads the in-memory room log of accepted `world_speak`, `world_emote` and `world_move_to` calls (the last 256 events, at most 30 minutes old, lost on restart). It returns `{ scope, projectScoped, latestSeq, events }`, oldest first, at most 30 per call, the caller's own events included. Each event is `{ seq, at, kind: 'speak' | 'emote' | 'move', seatId, displayName, self, sameProject, text?, emotion?, emote?, target?, projectId?, projectName? }`; `self` is true for the caller's own events. Pass the previous `latestSeq` as `after_seq` to read only newer events. Refused calls are not logged. It is read-only and approved like the other room tools.

### Project scope

`GuildSettings.scopeAgentsToProjects` (default `true`, Settings > Agents & Teamwork) decides what a `campus` scope shows:

| Tool | Scoped (`true`) | Unscoped (`false`) |
| --- | --- | --- |
| `world_list_agents { scope: 'campus' }` | other pods as `{ seatId, displayName: 'Guild Peer (Other Pod)', sameProject: false }` | every agent with `role`, `modelFamily`, `projectId`, `projectName` |
| `world_look { scope: 'campus' }` | adds `otherPods` in the anonymized form | adds `otherProjects: [{ projectId, projectName, peers, stations }]` |
| `world_recent_events { scope: 'campus' }` | other pods' events keep `kind`, `seq`, `at`, `seatId`, `self`, `emote` and `emotion`; `displayName` is anonymized and `text`, `target` and `projectId` are removed | every event in full with `projectName` |
| `world_message_agent` to another project | refused with "Messages can only be sent within the same project." | delivered, see below |

All three read tools report `projectScoped`. A `project` scope behaves the same in both settings.

A cross-project `world_message_agent` still needs an active turn. The post lands on the target project's Whiteboard, mentions only the target, and the inbox item continues the sender's chain at `depth + 1` in a bridge root of the target project (`causal_roots.origin_root_id`, migration `0032_cross_project_chains.sql`, `starterKind: 'agent'`). All hops of one conversation reuse one root per project: the root it started in for its own project and one bridge root for each other project. Stopping a root stops that project's side. The target wakes under its own project's wake switch, rate and trust gates. The result adds `crossProject: true`.

### Room events

All carry `daemonEpoch`, and a client drops those of another epoch: `seat_speech_bubble { seatId, text, emotion }`, `seat_emote { seatId, emote }`, `seat_move_requested { seatId, target }` with `target` as `desk`, `object:<id>` or `seat:<id>`, and `agent_message_sent { fromSeatId, toSeatId, mode, preview }` with a preview of at most 80 characters. They become the client events `agent_speech`, `agent_emote`, `agent_move` and `agent_message`.

### Folder dialog and installed builds

`pick_directory` opens the system's folder dialog over the main window. It returns the canonical local path, or null when the user closes it. It registers and trusts nothing. Only one dialog can be open (`CONFLICT`), and a folder that is not local or not valid UTF-8 is refused (`INVALID_INPUT`). The web view has no `dialog:` or `fs:` permission. The capability flag is `folderPicker` (desktop only).

The installer puts `acr` beside the app through `tauri.bundle.conf.json`. `node tools/desktop/prepare-sidecar.mjs` builds it first and downloads nothing. `CampusSnapshot.healthProblems` lists `room_tools_missing` when the program is not there.

Migration `0011_seat_personas.sql` adds `seat_personas` and `persona_deliveries`.

## Usage sample accounting

Desktop `get_four_ledgers` returns `{ accountQuotas, usageSamples, sessionContexts, modelCareers }`.
Each `usageSamples` entry is `{ id, seatId, harness, modelSlug, actualModel, harnessTurnId, childId, childKey, sourceFrameId, accountingMode, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, estimatedCostUsd, costSource, isCumulative, observedAt }`.
For new samples, `modelSlug` is the requested model string. `actualModel` is the provider-reported model string or `null`. Migrated samples retain their original `modelSlug` and have `actualModel: null`.
`estimatedCostUsd` retains its original name and carries only a provider-reported USD amount or `null`.
`costSource` is `"reported"` when an amount is present, including zero, and `"none"` when it is null.
`accountingMode` is `"delta"` or `"cumulative_watermark"`.
A fenced internal `turn_model_reported` driver event carries `{ turnId, actualModel }` for the reporting thread and connection.
The desktop ledger notification continues to use `{ kind: "ledger_updated", ledger: "usage" }`.

## Project metadata updates

Desktop `update_project` takes `{ request: { projectId, name?, repoPath?, accentColor?, shapeGlyph?, collaborationMode?, allowMultipleSeatsPerFamily?, expectedDaemonEpoch? } }` and returns `ProjectPod`. Companion `POST /api/v1/projects/{project_id}` takes the same metadata fields with the ID in the path and returns `CompanionProjectSummary`. `repoPath` is a nullable desktop-only field. `allowMultipleSeatsPerFamily` is deprecated for one release. Updates accept and ignore it. Current daemons return `true` in `ProjectPod` and `CompanionProjectSummary`.

`maxTurnsPerHour`, `maxTokensPerHour`, and `maxSpendUsdPerDay` are retired from both project response types. Legacy update payloads carrying these keys are accepted and the keys are ignored. Project workspace summaries continue to report `turnsThisHour` and `spendTodayUsd`. Causal-root wake limits still apply.

## BE6 history, provider usage, and inspection

List responses are `HistoryPage<T> = { items: T[], nextCursor: string | null }`. List queries accept `limit?` from 1 to 200 (default 50) and an opaque `cursor?`. Reuse a cursor with the same filters. Time ranges are RFC 3339 UTC, inclusive at `from` and exclusive at `to`. Usage and quota use observation time. Turns and approvals use creation time. Activity pages follow insertion order. History pages are newest first.

| Tauri command | Tauri arguments | Client method | Response |
|---|---|---|---|
| `query_usage` | `{ query: UsageQuery }` | `queryUsage(query)` | `HistoryPage<UsageRow>` |
| `list_turns` | `{ query: TurnQuery }` | `listTurns(query)` | `HistoryPage<TurnRow>` |
| `turn_stats` | `{ query: TurnQuery }` | `turnStats(query)` | `TurnStats` |
| `list_approval_history` | `{ query: ApprovalHistoryQuery }` | `listApprovalHistory(query)` | `HistoryPage<ApprovalHistoryRow>` |
| `get_approval_full_payload` | `{ approvalId }` | `getApprovalPayload(approvalId)` | `ApprovalFullPayloadView` |
| `list_activity_page` | `{ query: ActivityPageQuery }` | `listActivityPage(query)` | `HistoryPage<ActivityEntry>` |
| `list_quota_history` | `{ query: QuotaHistoryQuery }` | `listQuotaHistory(query)` | `HistoryPage<AccountQuotaRecord>` |
| `read_provider_usage` | `{ query: { harness, refresh? } }` | `readProviderUsage(query)` | `ProviderUsage` |
| `read_turn_transcript` | `{ query: TranscriptQuery }` | `readTurnTranscript(query)` | `TurnTranscript` |
| `get_seat_briefing` | `{ seatId }` | `getSeatBriefing(seatId)` | `SeatBriefing` |
| `get_diagnostics` | `{}` | `getDiagnostics()` | `AppDiagnostics` |

### Usage and turns

- `UsageQuery` is `{ from, to, bucket: "none" | "hour" | "day", utcOffsetMinutes, groupBy: UsageGroupKey[], projectId?, seatId?, limit?, cursor? }`. The fixed offset is in minutes east of UTC, between -840 and 840. The unique dimensions in `groupBy` may be `"project" | "seat" | "harness" | "model" | "child"`.
- A `UsageRow` is `{ keys: Partial<Record<UsageGroupKey, string | null>>, bucketStart: string | null, turns, input, output, cacheRead, cacheWrite, costUsd: number | null, unpricedTurns }`. `model` groups on the actual model. `bucketStart` is UTC and is null when unbucketed. `turns` counts distinct sampled turns within the group. `costUsd` sums reported prices and is null when the group has no reported price. `unpricedTurns` counts sampled turns without a price. Aggregation reads stored usage across the query window. The existing four-ledger snapshot still provides a recent sample tail.
- A `TurnQuery` is `{ projectId?, seatId?, kinds?: OperationKind[], states?: OperationState[], from?, to?, limit?, cursor? }`. A `TurnRow` is `{ opId, seatId, projectId, kind, state, createdAt, startedAt, terminalAt, queuedMs, durationMs, requestedModel, actualModel, effort, tokens, costUsd, toolCounts, approvals: { count, denied }, errorCode, startedBy }`. `tokens` is `{ input, output, cacheRead, cacheWrite }` or null. `toolCounts` maps at most 20 names to counts. `startedAt`, `terminalAt`, timing values, model fields, effort, cost, error, and principal may be null. New operation timing and attribution use the daemon's recorded start and session fence.
- `TurnStats` is `{ countsByState, p50DurationMs, p90DurationMs, toolTotals, otherToolCalls, approvalsByRisk, approvalsByDecision }`. It covers the entire filter and ignores paging keys. Percentiles use nearest rank over known durations and are nullable. `toolTotals` contains up to 200 names, and `otherToolCalls` counts the remainder.
- `HistoryPrincipal` is `{ kind: "desktop" }`, `{ kind: "device", deviceLabel: string | null }`, or `{ kind: "agent", seatId, rootId: string | null }`. Historic device labels are resolved from their app grants.

### Approvals, activity, and quotas

- `ApprovalHistoryQuery` is `{ projectId?, seatId?, risk?: ApprovalRiskClass, decision?: ApprovalChoice, from?, to?, limit?, cursor? }`. Rows are `{ approvalId, seatId, title, risk, chosen, decisionState, deliveryState, decidedBy, createdAt, decidedAt, waitMs }`. `chosen`, `decidedBy`, `decidedAt`, and `waitMs` are nullable. The history response contains redacted metadata. The authorized payload reader serves canonical payloads for pending and decided approvals on desktop. Its decided response carries an empty `remoteChallengeToken`; the existing remote payload route serves eligible pending approvals with a bound challenge.
- `ActivityPageQuery` is `{ projectId?, seatId?, kinds?: ActivityKind[], text?, limit?, cursor? }`. `text` matches title or detail as a literal substring. The existing `listActivity()` continues to return an array.
- `QuotaHistoryQuery` is `{ provider, accountId, bucket, from, to, limit?, cursor? }`. `AccountQuotaRecord` is `{ provider, accountId, limitBucket, utilization, resetsAt, source, observedAt, confidence }`. `utilization` is a fraction or null. Fresh provider reads use `accountId: "local"`. History retains a window sample when utilization moves by at least half a percentage point, when utilization becomes available or unavailable, or when 30 minutes have passed since the last retained sample.
- `ProviderUsage` is `{ harness, readAt, daily, lifetimeTokens, session, windows, note }`. `daily` is `{ date: "YYYY-MM-DD", tokens }[] | null`, `lifetimeTokens` is nullable, and `note` is a nullable status string. `session` is nullable and has `{ totalCostUsd, totalLinesAdded, totalLinesRemoved, modelUsage }`. Each `modelUsage` value has nullable `{ input, output, cacheRead, cacheWrite, costUsd }`. `windows` contains `{ bucket, utilization, resetsAt, windowMinutes, confidence }`, with nullable utilization, reset, and length. Provider reads use read-only CLI probes and feed the quota ledger and history. Native CLI quota samples share the `local` account series for each provider, including `openai-codex`, `anthropic`, and `google`. Ordinary Stats reads share a 1,800-second cache per harness. Explicit Refresh can read again after 30 seconds. Startup, health checks, periodic work, and Companion use no native usage reads. CLI-pushed quota updates continue through the four-ledger snapshot. Signed-out or unverified accounts return unavailable data with a status note. A quota update uses the existing `{ kind: "ledger_updated", ledger: "account_quotas" }` event.

### Desktop transcript, briefing, and diagnostics

- `TranscriptQuery` is exactly `{ opId }` or `{ seatId, harnessSessionId, turnId }`. `TurnTranscript` is `{ source: "codex" | "claude_code" | "acp" | "app", items: TranscriptItem[], truncated }`. The ordered variants are `{ kind: "user" | "agent_message" | "reasoning_summary", text }`, `{ kind: "tool_call", name, input: string | null, output: string | null }`, `{ kind: "file_change", path: string | null, summary: string | null, diff: string | null }`, and `{ kind: "approval", title, risk: ApprovalRiskClass | null, chosen: ApprovalChoice | null }`. Native reads require an app-recorded session. Unknown seat/session/turn pairs return `SEAT_NOT_FOUND`. The result is redacted in memory and capped at 500 items, 2 MiB serialized, and 64 KiB per field. A native record that cannot be safely read falls back to app-captured history with `source: "app"`.
- `SeatBriefing` is `{ seatId, current: SeatBriefingSnapshot | null, nextLaunch: SeatBriefingSnapshot }`. Each snapshot has `{ personaSection, worldPrompt, tools, workingFolder, executableDisplayPath, arguments, environmentNames, approvalSettings, sandbox, approvalMode, autonomyMode, autonomySettings, requestedModel, effort, actualModel, nativeSessionId, projectInstructionFiles, trustProfile, blockedCode, asksQuestions, userCodexMcpServers, userClaudeMcpServers }`. Text sections are `{ text, truncated } | null` with a 32 KiB UTF-8 cap. Tools are `{ name, description, needsApproval }`. Instruction files are `{ relativePath, bytes, loaded }`. `loaded` describes the harness and trust settings used for that snapshot. `arguments` masks sensitive values and internal config paths. `environmentNames` lists variable names. Both settings maps are string to string. `blockedCode` is nullable.
- `AppDiagnostics` is `{ appVersion, daemonVersion, daemonEpoch, dataDir, databasePath, databaseBytes, walBytes, growingTables, retention, logPaths, checks }`. Byte sizes are nullable. Growing tables are `{ table, rows, oldestAt: string | null }`. Where a table has no timestamp, the report includes its row count with a null `oldestAt`. Doctor checks are `{ id, status: "ok" | "warning" | "failed" | "unavailable", detail: string | null }`. Logs appear in `logPaths` when configured. `retention` is `{ activityRetention, usageRetentionDays, quotaRetentionDays }`. Guild settings accept `activityRetention` (positive integer, default 20,000) and `usageRetentionDays` (integer, default 0 for indefinite storage). Quota history keeps 180 days. Retention cleanup runs in bounded batches at startup and daily.

### Companion and loopback HTTP

All three Companion history routes require a live `companion:read` grant. Responses carry `Cache-Control: no-store` and `X-ACR-Daemon-Epoch`.

| Companion route | Query | Response |
|---|---|---|
| `GET /api/v1/usage/query` | `UsageQuery` with comma-delimited `groupBy` | `HistoryPage<UsageRow>` filtered to the active project and seat grants |
| `GET /api/v1/activity/page` | `ActivityPageQuery` with comma-delimited `kinds` | `HistoryPage<ActivityEntry>` under the existing strict activity scopes |
| `GET /api/v1/quota/history` | `QuotaHistoryQuery` | `HistoryPage<AccountQuotaRecord>` for grants without project or seat restrictions |

The authenticated Companion snapshot exposes `quotaHistoryAvailable: boolean`. The desktop and demo capability flags are `usageQuery`, `turnHistory`, `approvalHistory`, `quotaHistory`, `providerUsage`, `turnTranscript`, `seatBriefing`, and `diagnostics`. Companion enables `usageQuery` and derives `quotaHistory` from the authenticated snapshot. Its other BE6 flags are false.

The opt-in loopback development HTTP router serves `GET /api/v1/activity/page` and `POST /api/v1/history/{command}` under its existing host, origin, and token checks. POST command names are `query_usage`, `list_turns`, `turn_stats`, `list_approval_history`, `list_quota_history`, `read_provider_usage`, and `get_approval_full_payload`. The JSON body is the query itself or `{ approvalId }`. Transcript, briefing, and diagnostics require the desktop IPC authority.


### BE7 agent chains

Project snapshots include `agentWakes: boolean` and `agentTurnsPerMinute: number | null`. Missing fields on legacy snapshots use true and 10. The `update_project` patch accepts both fields. The rate accepts integers from 1 to 120 or null for an unlimited rate. Guild `wakeDebounceSeconds` accepts integers from 0 to 120 and defaults to 5. Migration 0016 converts the former default of 30 to 5.

The `agentChains` client capability exposes these methods.

| Client method | Desktop IPC and arguments | Companion | Result |
| --- | --- | --- | --- |
| `listCausalChains(query)` | `list_causal_chains({ query })` | `GET /api/v1/causal-chains` | `{ items: CausalChain[], nextCursor: string \| null }` |
| `stopCausalChain(rootId)` | `stop_causal_chain({ rootId })` | `POST /api/v1/causal-chains/:rootId/stop` | `CausalChain` |
| `stopAllCausalChains(projectId)` | `stop_all_causal_chains({ projectId })` | `POST /api/v1/causal-chains/stop-all` with `{ projectId: string \| null }` | `{ stopped: number }` |

`ChainQuery` is `{ activeOnly: boolean, projectId?: string, limit?: number, cursor?: string }`. Pagination is newest activity first. Limits are 1 to 200 with a default of 50. The output `CausalChain` contains `rootId`, `projectId`, `startedBy: { kind: 'human' | 'agent' | 'system', seatId: string | null, deviceLabel: string | null }`, `preview: string | null`, `startedAt`, `lastTurnAt: string | null`, `turns`, `seatIds`, `runningSeatIds`, `queue`, `state: 'running' | 'waiting' | 'finished' | 'stopped'`, and `stoppedAt: string | null`. Each queue entry is `{ seatId, items, reason, nextStartAt }`. Reasons are `debounce`, `rate`, `busy`, `paused`, `asleep`, `cli_not_ready`, `cli_limit`, `wakes_off`, and `next_turn`.

Events are `causal_chain_updated { daemonEpoch, chain }` and `causal_chain_long { daemonEpoch, rootId, projectId, turns }`. The latter fires at 50 turns and each multiple of 100. The wire `agent_message_sent` event adds `inboxId`, `rootId`, and `inboxState` and allows `fromSeatId: null` for a human sender. Clients emit `agent_message` and identify human senders as `human`. Inbox states are `pending`, `steered`, `in_next_turn`, `woke`, `read_on_board`, and `dropped`. Activity adds `agent_wake_started` and `agent_wake_waiting` with the wait reason in `detail`.

## BE9A workspace trust and interactive requests

- ProjectPod.repoTrustHash is nullable. A populated value represents the accepted review for the folder. Trust changes compare the reviewed settings hash at grant time. Dispatch checks the folder identity and uses the persisted trust profile for the selected folder or app-managed worktree. Native resume uses the latest session bound to the same working folder and trust profile.
- Desktop set_seat_approval_mode takes { seatId, approvalMode }. Companion POST /api/v1/seats/:seatId/approval-mode takes { clientRequestId, approvalMode }. Both return { appliesFrom } with now, next_turn or turn_interrupted. Companion replies with HTTP 200 and uses its existing authentication, CSRF and scope checks. All Companion mode increases are denied. Explicit untrusted mode increases return workspace_untrusted. Untrusted preset defaults resolve to manual.
- turn_policy_interrupted carries { kind, daemonEpoch, seatId, connectionId, reason }. Reason is workspace_untrusted for trust loss or APPROVAL_MODE_DOWNGRADED when Full Control cannot change live. Both adapters check the event epoch.
- ApprovalRecord, ApprovalFullPayloadView and CompanionPendingApprovalSummary carry expiresAt as an RFC 3339 timestamp or null. Null represents no provider deadline. A provider deadline changes pending to expired and publishes approval_resolved { kind, approvalId, seatId }. Clients refresh the seat and card state on this event.
- world_ask_user takes { question: string, options?: string[], multiSelect?: boolean, allowFreeform?: boolean }. It immediately creates a user_input_questions card with questionId question and isSecret false. A human answer queues a BE7 inbox item with kind answer and a human causal root. Pending fallback cards survive ordinary turn completion within the active daemon epoch.
- SeatBriefingSnapshot.asksQuestions is native for Claude, plan_only for Codex and none for ACP and BYOK. userCodexMcpServers contains names from effective Codex user settings observed on the live connection. Desktop AppDiagnostics.codexTrustMismatch returns { count, folders: string[] } for app-bound untrusted folders marked trusted in the Codex user config.

## BE14 project approval mode

`ProjectPod.defaultApprovalMode` is `ApprovalMode | null` in desktop snapshots and project responses. The Companion projection carries the same field. When a seat creation omits `approvalMode`, the saved project mode takes precedence over Settings and saved presets. Smart resolves to Auto Workspace for a seat whose CLI or selected model cannot use Smart. An explicit seat mode takes precedence, subject to workspace trust. Changing an individual seat leaves the saved project mode intact.

Desktop IPC `set_project_approval_mode` accepts `{ projectId, mode: ApprovalMode | null, expectedDaemonEpoch }`. Companion `POST /api/v1/projects/:projectId/approval-mode` accepts `{ mode: ApprovalMode | null, expectedDaemonEpoch }` and returns HTTP 200 with the X-ACR-Daemon-Epoch header. Both return `{ pod, seats }` as `ProjectApprovalModeOutcome`. Desktop returns a `ProjectPod`. Companion returns a scope-filtered `CompanionProjectSummary`. Each `ProjectSeatApprovalModeOutcome` is `{ seatId, approvalMode, appliesFrom: "now" | "next_turn" | "turn_interrupted" | null, skipped: "untrusted" | "remote_raise" | null }`. Skipped seats report their retained mode and a null application time.

Setting a mode commits the project revision and all applicable active seats together. `null` clears the saved mode and returns an empty seat list. An untrusted project accepts Manual and clearing. Revoking trust or changing the bound repository clears the saved mode. A CLI that interrupts a running turn to enforce a Full Control downgrade emits the existing `turn_policy_interrupted` event and returns `turn_interrupted` for that seat in the project result. The existing `campus_updated` event carries reason `project_approval_mode_changed` and the daemon epoch.

The `projectApprovalMode` transport capability is true on desktop and in the demo. The Companion snapshot advertises it for writers whose grant can cover projects. Companion checks its live grant and mutation origin and CSRF. Project increases, including increases from the Manual baseline when unset, return `POLICY_DENIED`. Clearing is also denied when it would restore a higher creation default. A seat that would be raised is skipped. Keeping an existing seat mode succeeds without writing it under every Companion approval policy. Desktop and authenticated Companion devices are the only principals that can use the individual seat setter. A seat-only grant cannot make project-wide changes.

Desktop and demo `ProjectPod` and the scope-filtered `CompanionProjectSummary` include the required field `trusted: boolean`. It reflects the stored workspace review independently of seat trust. Companion omits `repoTrustHash`. Trust changes refresh the pod through the existing epoch-fenced `campus_updated` event with reason `project_trust_changed`.

## BE9B approval modes

The tables use the wire values from `approvalModeEffects`. `asksFor` lists permission categories that may produce a user prompt, including a request the CLI reviewer escalates. `network` indicates network access in the effective default policy. User questions are routed independently of the permission mode. Harness health includes `approvalModeEffects`, `projectFilesIsolated`, `windowsSandbox`, and `smartApproval: { available, reason }`. The same availability shape is on seats and on model options that report model-level admission. The reason is `cli_version`, `model`, `account`, `not_offered`, or `null`.

### Codex

| Mode | asksFor | Sandbox | Network | Reviewer |
| --- | --- | --- | --- | --- |
| manual | edit, command, network, outside_workspace | workspace | false | user |
| auto_workspace | network, outside_workspace | workspace | false | user |
| smart | network, outside_workspace | workspace | false | cli |
| full_control | none | none | true | user |

Manual uses `approvalPolicy: "untrusted"` and `approvalsReviewer: "user"`. Auto Workspace uses `"on-request"` and `"user"`. Smart uses `"on-request"` and `"auto_review"`. These three modes request `sandbox: "workspace-write"` at thread startup and a worktree-bounded `workspaceWrite` policy with `networkAccess: false` at turn startup. The CLI can request escalation where required, including for protected paths. Full Control uses `"never"` and `danger-full-access` with the user reviewer field.

Trusted Codex project settings under `.codex/` are fingerprinted. A change is handled by the app-server trust configuration override for that launch. A Windows host without a configured sandbox can return `readOnly` despite the workspace-write request. The health probe reads `windowsSandbox/readiness` where available.

### Claude Code

| Mode | asksFor | Sandbox | Network | Reviewer |
| --- | --- | --- | --- | --- |
| manual | edit, command, network, outside_workspace | cli_default | true | user |
| auto_workspace | command, network, outside_workspace | cli_default | true | user |
| smart | edit, command, network, outside_workspace | cli_default | true | cli |
| full_control | none | none | true | user |

Claude receives `--permission-mode manual`, `acceptEdits`, `auto`, or `bypassPermissions` in mode order. The CLI normalizes `manual` to `default` and applies its permission settings. `--permission-prompt-tool stdio` remains enabled. Classifier escalations arrive through the existing host prompt. Trusted Claude seats use `--setting-sources user,project,local` and the owner-only snapshot. Snapshot files must match their accepted hashes before launch. A change to `.claude/settings.json`, `.claude/settings.local.json`, or `.mcp.json` switches that turn to the isolated project profile. It keeps the selected mode, native resume binding, prompt, user settings, user MCP, and owner-only app MCP snapshot. The current briefing marks the suppressed settings, MCP file, and `CLAUDE.local.md` as unloaded. `CLAUDE.md` and `.claude/CLAUDE.md` still load. Untrusted seats keep their existing isolated launch profile.

### Antigravity

| Mode | asksFor | Sandbox | Network | Reviewer |
| --- | --- | --- | --- | --- |
| manual | edit, command, network, outside_workspace | cli_default | false | user |
| auto_workspace | command, network, outside_workspace | cli_default | false | user |
| smart | edit, command, network, outside_workspace | cli_default | false | cli |
| full_control | none | none | true | user |

Restricted launches pass `--sandbox`. Auto Workspace selects a unique `allow_once` for verified workspace reads, searches, and eligible edits. Deletes, moves, renames, and protected agent-configuration edits go to the user. Smart sends `session/set_mode` with `{sessionId, modeId: "auto"}` only if the session offers `auto` in `modes.availableModes`. Remaining native requests go to the host permission handler. Full Control selects a unique `allow_once` in the host without passing `--dangerously-skip-permissions`. Antigravity skips the project settings fingerprint check and reports `projectFilesIsolated: false`.

### BYOK

| Mode | asksFor | Sandbox | Network | Reviewer |
| --- | --- | --- | --- | --- |
| manual | none | none | true | user |
| auto_workspace | none | none | true | user |
| smart | none | none | true | user |
| full_control | none | none | true | user |

The BYOK driver has no CLI reviewer or shell/file tool approval interface. Its network access is the provider API connection.

### Notices and settings acceptance

`seat_notice` carries `{ daemonEpoch, seatId, projectId, code, details }`. The `code` is `smart_unavailable`, `project_settings_changed`, or `codex_read_only_sandbox`. `details` is a record of strings or string arrays. The Smart notice carries `reason`. The settings notice carries `{ files: string[] }` and is emitted once per project and changed hash. The Windows notice has an empty record and is emitted once per native session. Each notice has an associated `seat_notice` activity row. The web wire guards normalize the legacy `codex_project_settings_changed` code and activity title.

The local `accept_project_settings_change` command accepts `{ projectId, expectedHash }` and returns the project pod with `projectSettings: { state: "none" | "accepted" | "changed", files: string[], currentHash: string | null }`. The fingerprint covers `.codex/**`, `.claude/settings.json`, `.claude/settings.local.json`, and `.mcp.json`, with project-relative paths. An unreadable scan uses `changed` with a null hash. The client method is `acceptProjectSettingsChange`. It is available through desktop and demo, with no companion HTTP route. A stale hash returns `STALE_TRUST_HASH`. Acceptance applies to the project root. A managed worktree whose relevant settings differ from the accepted root uses isolated config loading. Pre-upgrade trusted projects with Claude settings need one review before those files are accepted. Unavailable Smart runs as Auto Workspace for the turn while preserving the configured mode. Historical CLI decisions use `decidedBy: "cli_reviewer"`.

Human whiteboard post responses extend `WhiteboardPost` with `undelivered: SeatId[]`. The board post and other eligible mention deliveries are committed together. `world_message_agent` returns `truncated` and `limit` with successful delivery admission. `limit` is 4000 Unicode scalar values, including the truncation marker.

### Native bindings verified by the contract tests

| Mode | Codex policy | Codex thread sandbox | Codex turn sandbox | Codex reviewer | Claude permission mode |
| --- | --- | --- | --- | --- | --- |
| manual | untrusted | workspace-write | workspaceWrite | user | manual |
| auto_workspace | on-request | workspace-write | workspaceWrite | user | acceptEdits |
| smart | on-request | workspace-write | workspaceWrite | auto_review | auto |
| full_control | never | danger-full-access | dangerFullAccess | user | bypassPermissions |


## Desktop settings and notifications

- A custom seat's `SeatSettingsDraft` and a new preset's `CreateSeatPresetDraft.settings` accept optional `approvalMode` and `autonomyMode`. A founding project's `ProjectPodDraft` accepts optional `collaborationMode`. An omitted field uses the persisted Guild default. Explicit modes take precedence. Null and unknown modes are invalid. Seat creation applies the same workspace trust validation to a default approval mode as to an explicit one. Preset seats use their preset's saved modes and the existing untrusted-workspace restriction. Create retries compare the submitted draft and retain the previously created object.
- `keepAwakeOnAc` requests the Windows system execution state while the daemon has live or queued turns and the machine reports AC power. The display can sleep. The hold clears when work ends, AC is removed, the preference is disabled, or the daemon shuts down. `keepAwake` is a Windows Tauri capability. The stored `keepWarm` field is retained for compatibility and has no effect.
- `showDesktopNotification(request)` uses `DesktopNotificationRequest = { kind: DesktopNotificationKind, title: string, body: string }`. The kind is `approval`, `question`, `turn_finished`, `turn_failed`, `cli_limit`, `long_chain`, or `mention`. Rust strips control and bidi characters and takes up to 80 title and 200 body Unicode scalars. `DesktopNotificationResult` is `{ shown: true }` or `{ shown: false, reason: "focused" | "rate_limited" }`. The limit is six submissions per rolling minute. The main-window focus check occurs in Rust. The plugin has no webview permission and the IPC does not log notification text.
- `setInterfaceScale(percent)` takes a whole number from 80 to 150. The main window applies native webview zoom and disables webview zoom hotkeys. The web app persists and reapplies the value. `desktopNotifications` and `interfaceScale` are true on Tauri and false in Demo and Companion.
- Notification triggers use existing client events. For approvals and questions, observe new pending requests in `snapshot` and distinguish `tool_approval` from `user_input_questions`. For turn completion and failure, reconcile the operation from `snapshot` with `listTurns`. `harness_launch_rejected` also identifies a pre-send failure. For a CLI limit, observe a seat entering `rate_limited` or `quota_exhausted` in `snapshot`. A long chain uses `causal_chain_long`. An agent mention uses `agent_message` with `mode: "mention"` and the `inboxId` for deduplication. A posted whiteboard mention is also present in the refreshed `whiteboard` event.
- `CommandInvokeResponse` has `{ kind: "dispatched", operationId }`, `{ kind: "guild_result", message }`, and `{ kind: "rejected", code, reason }`. Catalogs omit native terminal-only commands and completion omits them too. Invocation by ID rejects with `POLICY_DENIED` and the reason `This command runs only in the CLI's own terminal.` The existing command HTTP endpoints follow the same contract.

## BE10A model selection and prompt queue

- `setSeatModel(seatId, modelId, effort)` uses `update_seat` on desktop and `POST /api/v1/seats/{seatId}/model` on Companion. The latter takes `{ expectedDaemonEpoch, modelId, effort }` and returns HTTP 204. An empty model ID uses the CLI default. A null effort clears the override. Companion requires write and both applicable resource scopes.
- Model options add `defaultEffort: string | null`, `description: string | null`, and `inputs: ("text" | "image" | "audio" | "video" | "pdf")[] | null`. Model settings apply on the next turn. `modelChange` is `"next_turn"` for these providers. `model_not_available` names the saved model without changing it.
- Admission accepts optional `mentions: { path: string }[]` and adds `delivery: "started" | "queued"` and `queuePosition: number | null` to its acknowledgement. Queue positions start at 1. `prompt_queue_updated` carries `{ daemonEpoch, seatId, prompts: QueuedPrompt[] }`. A queued prompt carries `{ operationId, seatId, text, attachments, mentions, origin, position, revision, createdAt, held }`. `UpdateQueuedPrompt` carries `{ operationId, expectedRevision, text, attachmentIds, mentions }`. Attachment handover is reserved for BE10B and queue attachments are empty in BE10A.
- Companion reads via `GET /api/v1/seats/{seatId}/prompt-queue` with read scope. It edits via `POST /api/v1/prompt-queue/update` with `{ expectedDaemonEpoch, request }` and cancels or steers via `POST /api/v1/prompt-queue/{operationId}/cancel` or `/steer` with `{ expectedDaemonEpoch }`. All three mutations require write plus the target's resource scopes. An uncertain steer returns `indeterminate` and cannot be sent again.
- Desktop and demo expose `seatModel`, `promptQueue`, and `fileMentions`. Companion advertises `seatModel` for write grants and has no file search route. Snapshots report `promptOptions: { steer: { supported, files }, attachments: null } | null`. The existing `userPaused` field means stopped by a user's interrupt.

## Prompt attachments and history search

`promptAttachments` advertises file upload, removal and reads. Desktop also exposes a native multi-select picker and a system opener. Pasted and browser-selected files upload bytes. The Windows desktop can additionally resolve paths from native drops.

`PromptAttachment` has `attachmentId`, `name`, `mime`, `kind`, `sizeBytes`, `width`, `height`, `available`, and `createdAt`. The six kinds are `image`, `audio`, `video`, `pdf`, `text`, and `other`. Dimensions are nullable integers from image headers. SVG is `text`. Limits are 25 MiB per Desktop file, 10 MiB per Companion upload, 20 files and 100 MiB per prompt, and 2 GiB of unique blobs. An unsent draft expires after seven days. Eviction selects the oldest blobs with no prompt references.

`OperationAdmissionRequest.attachmentIds` is optional. A literal prompt can have empty text when it has files. Its acknowledgement includes ordered `attachments: { attachmentId, handedOver: "native" | "path" }[]`. The admission receipt is idempotent. Queued prompts, chat entries, and turn rows carry `attachments: PromptAttachment[]`. The transcript's optional `attachmentNames: string[]` carries display names. Provider and listed model payloads expose `attachmentSupport`, and `SeatRuntimeSnapshot.promptOptions.attachments` reports the seat's six-kind map. Its values are `native`, `path`, and `none`.

Desktop IPC exposes `add_prompt_attachment`, `remove_prompt_attachment`, `read_prompt_attachment`, and `open_prompt_attachment` on the main window. Upload sends raw bytes with `X-ACR-Attachment-Name` (percent-encoded UTF-8) and `X-ACR-Daemon-Epoch`. The binary read response begins with a big-endian two-byte MIME length, followed by that many MIME bytes and the file bytes. The service adapter returns `{ mime, bytes: Uint8Array }`.

Main-window native file collection uses these epoch-fenced commands.

| Command | Arguments | Client method | Response |
| --- | --- | --- | --- |
| `pick_prompt_files` | `{ expectedDaemonEpoch, target: PromptFilesTarget \| null }` | `pickPromptFiles(target)` | `PickedPromptFiles` |
| `take_dropped_prompt_files` | `{ expectedDaemonEpoch, dropId: string, target: PromptFilesTarget \| null }` | `takeDroppedPromptFiles(dropId, target)` | `PickedPromptFiles` |

`PromptFilesTarget` is `{ projectId: ProjectId, seatId: SeatId | null }`. `PickedPromptFiles` is `{ attachments: PromptAttachment[], mentions: FileMention[], refused: RefusedPromptFile[] }`. `FileMention` is `{ path: string }`, with a slash-separated workspace-relative path. `RefusedPromptFile` is `{ name: string, reason: "folder" }`. The workspace is the project's folder or the seat's bound managed worktree. A file from the project's main checkout stays a copy when the seat is in its own worktree. Inside files and folders become mentions only after the no-follow identity and containment checks succeed. The existing safe attachment copy handles other files, including a null or unresolved target. It rejects link traversal. Outside folders are reported in `refused`. The 20-selection limit applies to the whole result, the existing byte limits apply to copies, and admission still caps the draft at 50 mentions. The composer sends `{ projectId, seatId }` for seat and Project Talk drafts and `null` elsewhere. A drop on the Windows desktop posts `{ acr: "prompt-drop", dropId }` with its files through `chrome.webview.postMessageWithAdditionalObjects`, then calls `takeDroppedPromptFiles(dropId, target)`; without that route, or when either step fails, the dropped files are added as copies.

`promptDropPaths` is true only on the Windows desktop transport. The main page posts the object `{ acr: "prompt-drop", dropId: "<uuid>" }` via `chrome.webview.postMessageWithAdditionalObjects(message, files)`. The host accepts the message from the current main webview origin with one to 20 WebView2 file objects, each with a path. It stages up to eight pending drops for 30 seconds and consumes each entry once. The command waits up to two seconds for its message and returns `INVALID_INPUT` for an unknown, used, or expired ID. Companion and the browser demo continue to accept file bytes through the upload method. Companion has no native file collection routes. The demo picker returns fixture data, including a searchable mention for a valid target.

Companion routes are `POST /api/v1/attachments`, `GET /api/v1/attachments/:attachmentId`, and `POST /api/v1/attachments/:attachmentId/remove`. Mutations require the live write grant, Origin, CSRF and the current epoch. The raw upload requires `Content-Type: application/octet-stream` and the same name header as Desktop IPC. Reads return raw bytes with `X-ACR-Attachment-Mime` and `Cache-Control: no-store`. An upload's device can read it. Other Companion devices need a live read grant covering a prompt referencing the file. Non-image resources have an attachment disposition. Removal requires zero prompt references.

Attachment rejections use `attachment_too_large`, `too_many_attachments`, `attachment_unreadable`, `attachment_store_full`, and `files_not_steerable`. A file-bearing prompt stays in the queue when its seat lacks file steering. The existing `prompt_queue_updated` event carries attachments in its queued-prompt rows.

`historySearch` advertises `searchHistory({ query, projectId?, seatId?, kinds?, cursor?, limit? })` and `chatHistoryAround({ threadKey, entryId, before, after })`. Desktop IPC names are `search_history` and `chat_history_around`. Both carry `expectedDaemonEpoch` and `query`. Companion uses `GET /api/v1/history/search` and `GET /api/v1/chat/history/around`. Search `kinds` is comma-separated for HTTP. Both replies are fenced by `X-ACR-Daemon-Epoch` and use `Cache-Control: no-store`.

Search returns `{ items: SearchHit[], nextCursor: string | null, incomplete?: boolean }`. A hit has `id`, `kind`, `projectId`, `seatId`, `title`, `snippet`, `ranges`, `at`, `threadKey`, `entryId`, and `turnId`. The kinds are `chat`, `turn`, `whiteboard`, `quest`, and `message`. Snippet ranges are UTF-16 start/end offsets. Queries are literal and case-insensitive, with 1 to 200 characters, up to 50 hits per page, and a 500 ms scan budget. The cursor continues the descending time and ID order. A chat window returns `{ entries: ChatEntry[] }` oldest first, includes the hit, and accepts up to 50 entries on each side. Absent or inaccessible entries return an empty window.

Unreadable trusted workspace identity now publishes one existing `harness_launch_rejected` event per refused prompt with `rejection: { code: "WORKSPACE_UNREADABLE", message: "project folder could not be read" }`.


## Project quests and retired agents

`projectActions` is true in Desktop, Companion and Demo. The typed client exposes the following calls. Mutating Desktop requests carry `expectedDaemonEpoch` beside the arguments in this table.

| Client call | Desktop command and arguments | Result |
| --- | --- | --- |
| `listProjectActions(projectId)` | `list_project_actions { projectId }` | `ProjectAction[]` |
| `saveProjectAction(action)` | `save_project_action { action }` | `ProjectAction` |
| `deleteProjectAction(id)` | `delete_project_action { id }` | empty |
| `reorderProjectActions(projectId, ids)` | `reorder_project_actions { projectId, ids }` | empty |
| `runProjectAction(run)` | `run_project_action { run }` | `ActionRun` |
| `stopProjectActionRun(runId)` | `stop_project_action_run { runId }` | empty |
| `listProjectActionRuns(query)` | `list_project_action_runs { query }` | `HistoryPage<ActionRun>` |
| `listRetiredSeats(projectId)` | `list_retired_seats { projectId }` | `SeatInstance[]` |
| `restoreSeat(request)` | `restore_seat { request }` | `SeatInstance` |

```ts
type ActionTarget =
  | { kind: "seat"; seatId: string }
  | { kind: "family"; family: string }
  | { kind: "lead" }
  | { kind: "project_talk" };

type ActionStep = { target: ActionTarget; text: string; waitForPrevious: boolean };
type ActionInput = { key: string; label: string; defaultValue: string };
type ActionFields = { name: string; icon: string | null; steps: ActionStep[]; inputs: ActionInput[] };
type ProjectAction = ActionFields & {
  id: string; projectId: ProjectId; revision: number; position: number;
  state: "ok" | "broken"; brokenReason: "seat_missing" | "family_missing" | null;
  lastRun: ActionRun | null; createdAt: IsoTimestamp; updatedAt: IsoTimestamp;
};
type ActionRun = {
  runId: string; actionId: string; projectId: ProjectId; stepsSent: number;
  state: "running" | "succeeded" | "failed" | "stopped" | "interrupted";
  startedAt: IsoTimestamp; endedAt: IsoTimestamp | null; operationIds: string[];
};
type SaveProjectAction = ActionFields & { id?: string; expectedRevision?: number; projectId: ProjectId };
type RunProjectAction = { id: string; inputs: Record<string, string> };
type ProjectActionRunsQuery = { actionId: string; cursor?: string; limit?: number };
type RestoreSeatRequest = { seatId: SeatId; seatObjectId?: ObjectId };
```

Companion reads use `GET /api/v1/projects/:projectId/actions` and `GET /api/v1/project-actions/runs?actionId=...&cursor=...&limit=...`. Write scope permits `POST /api/v1/project-actions/run` with `{ run, expectedDaemonEpoch }` and `POST /api/v1/project-action-runs/:runId/stop` with `{ expectedDaemonEpoch }`. Stop returns HTTP 204. These responses carry `X-ACR-Daemon-Epoch` and `Cache-Control: no-store`. Mutations use the existing Origin and CSRF checks. Desktop owns quest edits and seat restoration. Seat-scoped Companion sessions only see quests whose every step resolves to a granted seat. Project Talk resolves to the coordinator. Their run history and `lastRun` are limited to their own runs for visible quests. Quest icons allow up to 32 characters and seat IDs or family names in targets allow up to 128 characters.

The live events are `{ kind: "project_actions_updated", daemonEpoch, projectId }` and `{ kind: "project_action_run_updated", daemonEpoch, run }`. A waiting step checks on relevant project activity, queue and runtime changes, causal and inbox updates, and its own run updates, with a five-second fallback. `seatRestore` is true on Desktop and Demo. Restoring preserves seat identity and persona and returns an active seat. It checks station occupancy, the project cap and current trust. The returned `seatRole` reflects any fallback to `worker`. The normal launch process validates the saved native session on the next prompt. `campus_updated` carries reason `seat_restored`.

`move_object` accepts optional `rugSize: { w: number; h: number }` for a `rug_pod`. Each dimension is an integer from 1 through 32 in rotation-zero terms. Quarter turns swap the occupied dimensions. Place and move validate covered cells and reject overlap with another carpet. A place without size metadata uses 4 by 4. Undo restores both the position and the original size metadata, including aliases and missing dimensions.

## BE12 native commands, rewind, and change review

The command catalog is replaced by the current CLI report and cached per seat, working folder, and trust profile. Project skills require a trusted launch. Catalog entries use `skill:<name>`, `plugin:<name>`, or `plan`. Skills use `passthrough` and plan uses `mapped_rpc` with argument hint `task`. Both use the existing prompt queue. Queued edits preserve the command name and can change its arguments. The steer action moves a queued native command to the front for a separate turn.

### Claude Code 2.1.330

| Feature | Support and wire | Evidence |
| --- | --- | --- |
| Skills | Initialize `commands` plus `system/init.slash_commands` and `skills`. Send `/<name> args` in a stream-json user message. | [Agent SDK skills](https://code.claude.com/docs/en/agent-sdk/skills), installed `--setting-sources` help and recorded initialization. The command entries whose source is unspecified are unverified. Without explicit pre-execution metadata, the existing Companion shell pre-execution guard blocks Claude skill invocation. |
| Plan | `control_request.request = { subtype: "set_permission_mode", mode: "plan" }`. `can_use_tool` for `ExitPlanMode` becomes a plan approval. | Installed protocol strings and [permission modes](https://code.claude.com/docs/en/permission-modes). |
| Conversation rewind | Resume the preceding native message using `--resume <session> --resume-session-at <message> --fork-session --session-id <new UUID>` on the next launch. At the session start, open a fresh native session. | Installed help lists `--resume` and `--fork-session`; executable contains the hidden `--resume-session-at` flag. The installed parser accepted all four flags together and returned its expected missing-session error for a synthetic ID. End-to-end conversation cutover has no live model-turn verification. |
| File rewind | `CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING=1`, `--replay-user-messages`, and `{subtype:"rewind_files",user_message_id:<UUID>}`. Retains the CLI's `skippedLinks`. | [Agent SDK file checkpointing](https://code.claude.com/docs/en/agent-sdk/file-checkpointing), installed strings (also `--rewind-files`), previous isolated seeded checkpoint probe. Bash changes, subagent edits, directories and links are outside native tracking. |
| Per-file changes | Successful `Edit`, `MultiEdit`, `Write`, and `NotebookEdit` results. Prefer full native before/after text, then structured patch, then tool input replacements. | Installed `tool_use_result` and `structuredPatch` strings and stream-json fixture shapes. |

### Codex 0.167.0-alpha.3.2

| Feature | Support and wire | Evidence |
| --- | --- | --- |
| Skills | `skills/list {cwds,forceReload?}` gives `data[].skills[]`, including name, path, scope, enabled and plugin ID. Turn input contains `{type:"skill",name,path}`. | Schema generated from the installed binary with an empty temporary home. |
| Plan | `turn/start.collaborationMode = {mode:"plan",settings:{model,reasoning_effort,developer_instructions:null}}`. Completed `item/completed.item` with `type:"plan"` supplies markdown `text`. | Generated `TurnStartParams` and `ThreadItem` schemas. |
| Conversation rewind | `thread/revert {threadId,beforeTurnId}` using the native ID from the selected persisted turn. The legacy `codex:revert` catalog action uses the same daemon endpoint. | Installed schema and prior offline `thread/turns/list` and `thread/revert` probe. |
| File rewind | Unsupported. | Prior isolated protocol probe. |
| Per-file changes | `turn/diff/updated {threadId,turnId,diff}` is the aggregated patch. Completed `fileChange` items carry `changes[] {path,kind,diff}`. | Generated notification and thread item schemas. |

### Antigravity 1.5.23 over ACP

| Feature | Support and wire | Evidence |
| --- | --- | --- |
| Skills | `available_commands_update` reports commands and optional input hints. Invoke as a text block `/<name> args`. The wrapper flags commands with unspecified provenance as unverified and suppresses them on untrusted seats. | [Antigravity skills](https://www.antigravity.google/docs/skills), [ACP slash commands](https://agentclientprotocol.com/protocol/slash-commands). A clean-profile `session/new` returned `-32000 Authentication required`; command list timing and provenance on 1.5.23 remain unverified. |
| Plan | Requires CLI-advertised `modes.availableModes[].id == "plan"`; `session/set_mode {sessionId,modeId}` applies and restores it. The entry is unverified on this installation. | [Antigravity CLI modes](https://www.antigravity.google/docs/cli/modes), [ACP mode protocol](https://agentclientprotocol.com/protocol/session-modes). The clean-profile probe could initialize ACP v1 and could not create a session. |
| Conversation rewind | Unsupported. | Previous offline 1.5.23 probe: `session/fork` clones the full conversation; target hints were ignored, and `session/rewind` returned method not found. |
| File rewind | Unsupported over ACP. | Previous offline 1.5.23 probe and [terminal conversation commands](https://www.antigravity.google/docs/cli/conversations/). |
| Per-file changes | Successful ACP tool content `{type:"diff",path,oldText,newText}`. | ACP tool-call content schema and recorded-shape tests. |

### Desktop IPC and client methods

| Tauri command | Desktop and demo client | Arguments | Response |
| --- | --- | --- | --- |
| `list_rewind_points` | `listRewindPoints` | `{seatId}` | Up to 50 newest `{turnId,startedAt,prompt,conversation,files}`; prompt is capped at 200 characters. |
| `rewind_seat` | `rewindSeat` | `{request:{seatId,turnId,conversation,files,expectedDaemonEpoch}}` | `{outcome,restoredPrompt,filesRestored,skipped}`; outcome is `rewound`, `partial`, `unsupported`, `busy`, or `stale`. Prompt and count can be null. |
| `list_turn_changes` | `listTurnChanges` | `{query:{seatId,limit?,beforeTurnId?}}` | `[{turnId,startedAt,endedAt,rewoundAt,files:[{path,oldPath,kind,additions,deletions,truncated,binary,pruned}]}]`. `kind` is `added`, `modified`, `deleted` or `renamed`. |
| `get_turn_file_diff` | `getTurnFileDiff` | `{query:{seatId,turnId,path}}` | `{diff,truncated,pruned}` |
| `get_working_tree_changes` | `getWorkingTreeChanges` | `{query:{projectId,seatId?}}` | `{git,branch,files:[{path,oldPath,status,additions,deletions,binary}],truncated}`. `status` adds `untracked` and `conflicted` to the four file change kinds. |
| `get_working_tree_file_diff` | `getWorkingTreeFileDiff` | `{query:{projectId,seatId?,path}}` | `{diff,truncated,pruned:false}` |

The desktop and demo advertise `seatRewind` and `diffReview`. Companion advertises both as false, consistent with its current desktop-only `fileMentions` boundary. Its typed methods reject and there are no review HTTP routes. `SeatRuntimeSnapshot.rewind` is null before a CLI starts, then `{conversation,files,together}`. Antigravity's three values are false. Agent principals have no rewind authority.

The epoch-fenced events are `command_catalog_updated {daemonEpoch,seatId,catalogRevision}`, `turn_changes_updated {daemonEpoch,seatId,turnId}`, and `seat_rewound {daemonEpoch,seatId,turnId,conversation,files}`. The daemon stores a bounded change set at turn settlement and emits one update for that set. That write keeps patch text for the seat's newest 200 started turns, ordered by descending start time and operation ID. Older rows retain metadata with `pruned: true`, and their file-diff response has `diff: ""`. The diff summary carries the encompassing chat entry's `turnId`. Plan entries carry `kind:"plan"`, `text` and `turnId`. Plan approvals carry `requestPayload:{kind:"plan",plan,offeredChoices}`; the markdown is capped at 64 KiB. A `reject_once` decision may include `note` (up to 4096 bytes). Rewound chat entries carry `rewoundAt`; delivered agent messages are retained.

### Estimate for app-owned file snapshots

Estimate **5 to 8 engineering days** for seats with one exclusive managed Git worktree each. Establish a baseline before the first turn, capture completed, interrupted, and cancelled turns using a scratch index and private refs, enforce file and byte caps, expire scratch indexes and old refs, and validate ownership and intervening edits on restore. Request native conversation rewind first and journal file restore progress so it can resume or report conflicts after a crash. Scope nested checkouts independently. Non-Git folders need a separate manifest and bounded blob store before they can support file restore. Codex could use this with its native conversation rewind. Antigravity would only gain a separate app-owned file restore, subject to a later product decision. Shared folders would require provenance for each write and conflict-aware merges, including edits made by the user or another seat. Keep shared folders outside automatic restore.

[T3 Code scratch index](https://github.com/pingdotgg/t3code/blob/main/apps/server/src/vcs/checkpointCaptureIndex.ts), [T3 Code checkpoint capture and restore](https://github.com/pingdotgg/t3code/blob/main/apps/server/src/orchestration-v2/CheckpointService.ts), [provider-first rollback](https://github.com/pingdotgg/t3code/blob/main/apps/server/src/orchestration-v2/CheckpointRollbackService.ts), [ACP rollback capability](https://github.com/pingdotgg/t3code/blob/main/packages/provider-acp/src/server/adapter.ts).
