# Agent Connect: Re:Code — Module Boundaries, Wire Contracts & Coding Standards

This document defines the canonical architecture boundaries, Rust ↔ TypeScript DTO contracts, local/remote control-plane protocols, SQLite WAL schema overview, and engineering standards for the `agent-connect` monorepo.

---

## 1. Monorepo Module Boundaries & Strict Isolation

Dependencies are strictly acyclic. Every crate and package owns one well-defined responsibility:

```text
crates/agc-core        (zero I/O, zero HTTP/Tauri/harness dependencies)
   ▲            ▲
   │            │
crates/agc-drivers    (AgentDriver trait, manifests, normalized DriverEvent/DriverRequest)
   ▲
   │
crates/agc-daemon     (Unified scheduler, SQLite WAL writer, private IPC, Worktrees, axum Companion)
   ▲            ▲
   │            │
crates/agc-cli  apps/desktop/src-tauri
(`agc` binary)  (Tauri v2 shell: narrow IPC, tray, strict CSP, isolated preview WebView)

packages/shared-types  (1:1 TypeScript mirror of Rust IPC/HTTP/WS contracts)
   ▲
   │
apps/web               (Vite + React + Tailwind + Zustand + PixiJS v8 UI)

assets/ & tools/asset-pipeline/   (Art pipeline & modular CC BY-NC-SA 4.0 asset packs)
```

### Hard Isolation Rules
1. **`crates/agc-core` MUST NEVER depend on** `axum`, `sqlx`, `tauri`, `clap`, or any harness transport. It holds pure data contracts, state-machine invariants, SQL migration DDL (`migrations/0001_init.sql`), and async storage traits.
2. **`crates/agc-drivers` MUST NEVER depend on** `agc-daemon`, SQLite, or Tauri. Drivers translate wire protocols (Codex JSONL, Claude `stream-json`, ACP JSON-RPC, BYOK SSE) into normalized `DriverEvent` envelopes and accept `DriverRequest` commands.
3. **`crates/agc-daemon` is the SINGLE authoritative runtime writer**:
   - Owns the single serialized SQLite WAL writer task.
   - Owns the 5-axis runtime state machine, unified priority scheduler, out-of-repo Git worktrees (`~/.agent-connect/worktrees/<repo-hash>/<seat-id>`), private local IPC (Named Pipe / UDS), and the opt-in `axum` Remote Companion server.
4. **`apps/desktop/src-tauri` is a thin privileged shell**:
   - Exposes narrow `#[tauri::command]` wrappers delegating directly to `DaemonHandle`.
   - Enforces strict CSP on `main` and **zero Tauri capabilities** on secondary `preview-*` WebViews (`capabilities/default.json` binds exclusively to `windows: ["main"]`).
5. **`packages/shared-types` is the single frontend contract source of truth**:
   - `apps/web` imports every domain, runtime, command, whiteboard, ledger, and IPC type exclusively from `@agc/shared-types`. Never duplicate DTO interfaces inside `apps/web`.

---

## 2. Serialization Conventions (Rust ↔ TypeScript)

| Construct | Rust `serde` Attribute | TypeScript Representation | Example |
| :--- | :--- | :--- | :--- |
| Struct fields | `#[serde(rename_all = "camelCase")]` | `camelCase` interface properties | `seatId`, `daemonEpoch`, `connGen` |
| Plain string enums | `#[serde(rename_all = "snake_case")]` | `snake_case` string literal union | `"guild_swarm"`, `"auto_workspace"`, `"work_focused"` |
| Rejection codes | `#[serde(rename_all = "SCREAMING_SNAKE_CASE")]` | `SCREAMING_SNAKE_CASE` union | `"STALE_CATALOG"`, `"STALE_CONN_GEN"` |
| Tagged unions | `#[serde(tag = "kind", rename_all = "snake_case")]` | Discriminated union on `kind` | `{ kind: "rate_limited", bucket, resetAt }` |
| Timestamps | `chrono::DateTime<chrono::Utc>` | `IsoTimestamp` (`string`, RFC 3339 UTC) | `"2026-11-24T15:00:00Z"` |
| Nullable fields | `Option<T>` | `T \| null` | `harnessTurnId: string \| null` |

---

## 3. Shared Domain & 5-Axis Runtime Contracts

### 3.1 Core Modes
- **Project-Pod Collaboration Modes (`CollaborationMode`):** `guild_swarm` (default cross-vendor), `native_team` (single-vendor native cockpit), `hybrid_isolated` (per-seat isolated worktree + Lead bridge).
- **Per-Seat Approval Modes (`ApprovalMode`):** `manual` (safe default), `auto_workspace`, `full_control` (explicit opt-in, visibly badged).
- **Per-Seat Autonomy Modes (`AutonomyMode`):** `living`, `work_focused` (coding default; blocks reward stats), `silent` (omits `agc_world` MCP).
- **Seat Roles (`SeatRole`):** `lead` (strictly max 1 per `(canonical_model_family, project_id)` enforced by unique partial index) and opt-in `worker` (max 3 per family/pod).

### 3.2 Five Orthogonal Runtime Axes (`SeatRuntimeSnapshot`)
1. **Transport & Session Binding:** `transport` (`stopped|starting|connected|draining|backoff|faulted`), `binding` (`unbound|binding|bound`), fenced by `SessionFence { daemonEpoch, connGen, harnessSessionId }`, plus durable `userPaused`.
2. **Operation Slot:** `activeOperation` (`queued -> dispatching -> accepted -> terminal`, plus `cancelling` and `indeterminate`). Max 1 Guild-dispatched operation per seat thread; never blind-retries `indeterminate` work after crash/sleep.
3. **Concurrent Approvals Set:** `pendingApprovals[]` keyed by `(connGen, nativeRequestId)` carrying full non-truncated `canonicalPayload`, `payloadByteLen`, `canonicalActionDigest`, `riskClass`, and atomic `pending -> decided` CAS.
4. **Workspace Writer Lease:** `writerLease` independent of process liveness; release requires OS-verified termination of the previous process tree.
5. **First-Class `AuthState`:** `ok | expired | rate_limited | quota_exhausted | unknown` pausing dispatch instead of causing retry storms.

`derivedAnimation` (`idle_sleeping | ready_hot | running_turn | awaiting_approval`) is computed purely for PixiJS visuals.

---

## 4. Narrow Tauri Desktop IPC Contract (`apps/desktop/src-tauri`)

Defined in `apps/desktop/src-tauri/src/ipc_commands.rs`, `preview.rs`, and mirrored in `packages/shared-types/src/ipc.ts` (`TauriIpcContract`):

| Command | Input | Output | Purpose |
| :--- | :--- | :--- | :--- |
| `get_campus_snapshot` | `{}` | `CampusSnapshot` | Full campus world + pods + seats + 5-axis runtimes |
| `get_seat_runtime` | `{ seatId }` | `SeatRuntimeSnapshot \| null` | Latest 5-axis runtime snapshot for one seat |
| `list_commands` | `{ seatId }` | `CommandCatalog` | Daemon Command Registry catalog (`catalogRevision`, `stale`, `cached`, `entries[]`) |
| `complete_command` | `{ seatId, catalogRevision, commandId, argText, cursor }` | `CompletionCandidate[]` | Typed argument completions |
| `invoke_command` | `{ request: CommandInvokeRequest }` | `CommandInvokeResponse` | Server-validated dispatch, `TerminalHandoffLease`, Guild result, or typed rejection |
| `submit_prompt` | `{ payload: SubmitPromptPayload }` | `SubmitPromptAck` | Human prompt / direct addressable subagent turn (preempts agent wakes) |
| `decide_approval` | `{ request: ApprovalDecisionRequest }` | `void` | Fenced approval decision (`daemonEpoch`, `connGen`, `canonicalActionDigest`) |
| `set_seat_approval_mode` | `{ seatId, approvalMode }` | `void` | Live update of per-seat approval mode |
| `set_pod_collaboration_mode` | `{ projectId, collaborationMode }` | `void` | Switch Pod between `guild_swarm`, `native_team`, `hybrid_isolated` |
| `open_preview_webview` | `{ previewId, url, title? }` | `void` | Launches unprivileged `preview-*` WebView (strictly `http://localhost` / `127.0.0.1`) |
| `close_preview_webview` | `{ previewId }` | `void` | Closes secondary preview WebView |

---

## 5. Private Local IPC (`agc mcp serve` & `agc` CLI ↔ `agc-daemon`)

- **Transport:** Zero loopback TCP.
  - **Windows:** Named Pipe `\\.\pipe\agent-connect-daemon-v1` with `FILE_FLAG_FIRST_PIPE_INSTANCE`, `PIPE_REJECT_REMOTE_CLIENTS`, explicit current-user-SID DACL, and `GetNamedPipeClientProcessId` verification against the seat's Job Object / process tree.
  - **macOS / Linux:** Unix Domain Socket (`~/.agent-connect/run/daemon.sock`, `0700` dir, `0600` socket) with `SO_PEERCRED` / `LOCAL_PEERPID` check.
- **Bootstrap Authentication:** One-time bootstrap nonce written strictly inside the `0600`/owner-ACL MCP server `env` block (never in harness env, argv, or logs). Consumed once via `LocalIpcMessage::Handshake` to establish a connection-bound `LocalIpcSession`.
- **Frozen Tool Surface:** `agc mcp serve` freezes `tools/list` for the lifetime of a harness session (lowest-common-denominator flat JSON Schema, zero `$ref`/`anyOf`/`oneOf`) and enforces `policy_revision` in the daemon at call time.

---

## 6. Remote Companion HTTP & WebSocket Contract (`axum`)

Disabled by default (`CompanionTransportMode::Disabled`). Served on a dedicated HTTPS origin (LAN HTTPS, Tailscale HTTPS, or Named Cloudflare Tunnel + Cloudflare Access — unauthenticated Quick Tunnels are forbidden).

| Endpoint | Method | Auth / Security Rules | Payload / Behavior |
| :--- | :--- | :--- | :--- |
| `/api/v1/health` | `GET` | Companion origin | `CompanionHealthResponse { status, daemonEpoch }` |
| `/api/v1/snapshot` | `GET` | Authenticated session cookie | `CampusSnapshot` |
| `/api/v1/seats/{seat_id}/prompt` | `POST` | Session + exact `Origin` + CSRF + `clientRequestId` | `PromptSubmitRequest` → `202 Accepted` (`AcceptedResponse`) |
| `/api/v1/approvals/{approval_id}/decide` | `POST` | Session + Origin + CSRF + `ActionDigestBinding` + `fullPayloadAcknowledged` + `RemoteApprovalPolicy` | `ApprovalDecisionRequest` → `204 No Content` or `409 Conflict` |
| `/api/v1/ws` | `GET` (WS) | Authenticated session (revoking device closes WS atomically) | **Strictly read-only** server-push `CompanionWsEvent` stream; client write frames ignored/rejected |

---

## 7. SQLite WAL Schema Overview (`crates/agc-core/migrations/0001_init.sql`)

Single authoritative database (`~/.agent-connect/guild.sqlite`) with `PRAGMA journal_mode = WAL`, `PRAGMA synchronous = FULL`, WAL-aware online backups prior to migrations, and strict `SCHEMA_VERSION` rollback guards:

1. **Metadata:** `daemon_meta` (tracks monotonic `daemon_epoch` and schema version).
2. **World & Topology:** `town_tiles`, `projects`, `town_objects`.
3. **Seats, Sessions & Worktrees:** `agent_presets`, `seat_instances` (enforcing unique Lead per `(project_id, canonical_model_family)`), `harness_sessions`, `worktree_bindings`.
4. **Event Log, Operations & Outbox:** `agent_events`, `operations` (idempotent on `(principal_id, client_request_id)`), `approvals` (unique on `(conn_gen, native_request_id)`), `messages`, `tool_calls`, `outbox_deliveries` (idempotent on `idempotency_key`), `command_catalog_cache`.
5. **Collaboration & Grants:** `whiteboard_posts` (`guild` vs read-only `native_projection` deduplicated by `(project_id, source_instance_id, native_object_id)`), `whiteboard_tasks` (optimistic locking on `version`), `whiteboard_artifacts` (immutable SHA-256 blobs), `cross_project_grants` (one-shot atomic consumption).
6. **Four Strictly Separated Ledgers:**
   - `account_quotas` (provider account rate-limit windows)
   - `usage_samples` (deduplicated per `(seat_id, harness_turn_id, child_id)`)
   - `session_context_metrics` (live session window fill ratio)
   - `reward_events` (append-only) + `model_career_view` SQL VIEW (derived `coins_balance`, never a mutable counter)
7. **Remote Companion Security:** `device_grants`, `standing_grants`.

---

## 8. Engineering & Coding-Style Standards

1. **Strict Modularization & Small Cohesive Files:** Keep every module focused on a single concern (e.g., `runtime.rs` only for 5-axis runtime, `causal.rs` only for anti-wake-storm budgets). Avoid monolithic "god files".
2. **Single Source of Truth for Types:** All Rust DTOs live in `agc-core` (or `agc-drivers` for driver wire abstractions); all TypeScript DTOs live in `@agc/shared-types`. Any schema change MUST update both Rust, TypeScript, and this document in the same commit.
3. **Zero Duplication:** Share `ToolHandler`, `CommandCatalog`, and `DaemonHandle` logic across Desktop IPC, Local IPC, and Remote Companion endpoints.
4. **Fail-Closed Security Defaults:** Untrusted workspace profile by default; `manual` approval mode by default; Remote Companion `disabled` by default; `world_look` screenshots `off` by default; unrecognized CLI schema drift enters read-only/refused mode.
5. **Strict Compiler Hygiene:**
   - Rust: zero warnings on `cargo check --workspace` (and `cargo clippy --workspace` as modules grow). Never use `.unwrap()` in daemon/driver runtime paths; propagate typed `CoreError` / `DriverError`.
   - TypeScript: `strict: true` and `noUncheckedIndexedAccess: true` across all packages; zero `any` in contracts; `pnpm -r typecheck` must pass with zero errors.
6. **No Dirty Repo Side Effects:** Never write `SKILL.md` or `.worktrees/` into a user's managed repository. All daemon artifacts, caches, and worktrees live under `~/.agent-connect/`.
