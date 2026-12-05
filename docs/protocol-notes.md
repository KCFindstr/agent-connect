# Agent Connect: Re:Code - Wire Protocol & Driver Engineering Reference

> **Purpose:** Implementation-ready protocol specification for `crates/acr-drivers`, `crates/acr-core`, and the M0 Contract Lab.
> **Sources Verified:**
> 1. `production_design_spec.md` (v3.1 §3–§6, §11)
> 2. Local Codex schema dump (`codex-protocol/`, `106 ClientRequest`, `86 ServerNotification`, `10 ServerRequest`, `1 ClientNotification`)
> 3. `github.com/pingdotgg/t3code` (`main` branch - `CodexAdapterV2.ts`, `ClaudeAdapterV2.ts`, `AntigravityAdapterV2.ts`, `AcpSessionRuntime.ts`, `AntigravityAcpSupport.ts`, `AntigravityProtocol.ts`, `AntigravityChildWork.ts`, `ProviderRuntimeRecoveryService.ts`, `ProviderAdapter.ts`, `codexLaunchArgs.ts`, `ClaudeExecutable.ts`, `windowsVerbatimSpawn.ts`, `providerProcesses.ts`, and `orchestration-v2/testkit/fixtures/*`)
> 4. Live read-only binary probes executed on this Windows host against:
>    - `C:\Users\chang\.local\bin\claude.exe` - **`2.1.330 (Claude Code)`**
>    - `C:\Users\chang\.local\bin\codex.cmd` → `C:\Users\chang\AppData\Local\OpenAI\Codex\bin\f71a721e0e6193a9\codex.exe` - **`codex-cli 0.167.0-alpha.3.2`**
>    - `C:\Users\chang\AppData\Local\Microsoft\WinGet\Packages\Google.AntigravityCLI_Microsoft.Winget.Source_8wekyb3d8bbwe\agy.EXE` - **`1.5.15`**

---

## 1. Critical Live-Binary Findings & Spec v3.1 Delta Alerts

Before writing driver code, note these **live-verified behaviors** that refine or correct assumptions in `production_design_spec.md`:

| # | Harness | Live Finding | Required Driver Action |
|---|---|---|---|
| **1** | **Claude `2.1.330`** | `--help` lists `--permission-mode` choices as `acceptEdits \| auto \| bypassPermissions \| manual \| dontAsk \| plan` (`"default"` is still accepted as a hidden alias and reported back as `"current_permission_mode": "default"`, while `--permission-prompts` defaults to `"host"`). | Pass `--permission-mode manual` (or accept both `"manual"` and `"default"` in `system:init` / `initialize` verification). Always pass `--permission-prompts host` explicitly so future CLI defaults cannot silently auto-deny. |
| **2** | **Claude `2.1.330`** | **Zero-token raw stdio `control_request` works directly in Rust (no Node SDK needed!).** Sending `{"type":"control_request","request_id":"r1","request":{"subtype":"initialize"}}` immediately returns `commands[]` (102), `agents[]`, `models[]` (with `supportsEffort`, `supportedEffortLevels`), `account`, `pid`, `claude_code_version`, `current_permission_mode`, `capabilities[]`. Sending `{"subtype":"get_usage"}` immediately returns live `rate_limits.five_hour` & `rate_limits.seven_day` windows at **zero LLM token cost**! | Run `initialize` and `get_usage` over raw stdio immediately on session spawn before dispatching Turn 1. Correlate `control_response` strictly by `response.request_id` - **live test proved responses arrive out of order** (`interrupt` returned before `set_model`). |
| **3** | **Claude `2.1.330`** | New `--forward-subagent-text` flag forwards subagent text & thinking blocks as `assistant`/`user` messages with `parent_tool_use_id` set (works with `-p --output-format=stream-json`). `--append-system-prompt-file` and `--permission-prompt-tool stdio` also work, **BUT** per `t3code` (`ClaudeAdapterV2.ts:2572`), if you pass `appendSystemPrompt` in the `initialize` `control_request`, Claude overwrites CLI `--append-system-prompt[-file]` text! | Pass `--forward-subagent-text` + `--include-partial-messages` for rich subagent observability. Never split appended prompts across both CLI flags and `initialize.appendSystemPrompt` - pick one single source (recommended: `--append-system-prompt-file` only, omitting `appendSystemPrompt` from `initialize`). |
| **4** | **Codex `0.167.0-alpha.3.2`** | `codex app-server` omits `"jsonrpc": "2.0"` on all messages, attaches `"emittedAtMs"` on notifications, and **pushes unsolicited notifications** (`remoteControl/status/changed`, `account/updated`, `configWarning`) **between** a client request and its response. Server-initiated requests (`item/*/requestApproval`) use an **independent integer `id` sequence starting at `0`**. | Never assume FIFO `readline()` after sending a request! Run a single demux reader loop that routes: (a) messages with `id` + (`result` \| `error`) → pending client request map; (b) messages with `id` + `method` → `ServerRequest` handler; (c) messages with `method` only → `ServerNotification` bus. |
| **5** | **Codex `0.167.0-alpha.3.2`** | `codex.cmd` is a batch launcher scanning `%LOCALAPPDATA%\OpenAI\Codex\bin\<hash>\codex.exe` sorted by `/o-d` (newest dir first). Spawning `codex.cmd` through `cmd.exe` breaks quoting, Job Object containment, and Ctrl-C/kill cleanup. | Resolve `%LOCALAPPDATA%\OpenAI\Codex\bin\*\codex.exe` directly in Rust (newest directory mtime / semver) and spawn `codex.exe app-server -c thread_unload_delay_secs=0` directly with `CREATE_NO_WINDOW`. |
| **6** | **AGY ACP `1.5.15`** | `initialize` returns **both** camelCase (`loadSession`, `sessionCapabilities`) and snake_case (`load_session`, `session_capabilities`), plus `_meta.antigravity: { tier: true, systemPrompt: { append: true } }`. `session/new` accepts `_meta.antigravity.systemPrompt.append` and immediately pushes `available_commands_update` and `usage_update` (`used`, `size: 1048576`). | Keep `clientCapabilities.fs.writeTextFile = false` and `terminal = false` (`t3code` proved advertising `writeTextFile: true` causes `agy` to replace diff edits with whole-file `client_edit_file`!). Keep `agy` session mode on `default` (or `auto` when advertised) and enforce `Manual`/`Auto`/`Full Control` live in our `session/request_permission` handler (`agy` rejects `yolo` and `auto_edit` mode IDs!). |

---

## 2. Concrete Edge Cases & Patterns Learned from `pingdotgg/t3code`

Every item below was extracted directly from production workarounds in `pingdotgg/t3code`:

### 2.1 Codex `app-server` Edge Cases (`CodexAdapterV2.ts`, `codexLaunchArgs.ts`, `CodexMcpElicitation.ts`)

1. **Always pass `-c thread_unload_delay_secs=0` (`codexLaunchArgs.ts:15-21`):**
   - Codex has its own unload delay after `thread/unsubscribe`, which stacks with client lifecycle management and keeps per-thread writer locks and child MCP processes alive unexpectedly.
2. **Per-thread writer lock across `CODEX_HOME` (`CodexAdapterV2.ts:460-461`):**
   - Codex holds an exclusive per-thread writer lock for as long as a thread stays loaded in *any* `app-server` sharing the same `CODEX_HOME`. Trying to resume a thread still loaded elsewhere returns a conflict error.
   - Similarly (`L7881-7882`): Codex refuses `thread/resume` on an archived thread until `thread/unarchive`, AND refuses `thread/resume` on a thread still unloading after `thread/unsubscribe` until `thread/closed` arrives! Track `pending_unload: HashSet<ThreadId>` and wait for `thread/closed` before re-resuming.
   - Archive unloads **inline without emitting `thread/closed`** (`L8645`) - clear `pending_unload` on `thread/archive` completion.
3. **Queued turns ACK with `startedAt: null` (`CodexAdapterV2.ts:9057`, `tool_call_restricted_granular` fixture):**
   - `turn/start` response returns `{ turn: { id, status: "inProgress", startedAt: null } }` when queued, and only later emits `turn/started` with a non-null `startedAt` epoch timestamp.
   - **Rule:** If user clicks Stop between `turn/start` response and `turn/started`, wait for `turn/started` before sending `turn/interrupt`, and ignore late `turn/started` after an interrupted start (`L8463`).
   - **Rule:** Native notifications can arrive *before* the `turn/start` RPC response registers the turn in local state (`L2859`) - register provisional turn tracking / buffer early notifications briefly rather than dropping them!
4. **Never block notification routing on outbound RPCs (`CodexAdapterV2.ts:6880`):**
   - If your stdout demux loop awaits a client RPC (e.g., `thread/read`) inline while handling a notification, you will **deadlock** because the response can only be read by that same stdout loop! Always spawn/dispatch notification side-effects onto a separate Tokio task.
5. **Resume discards effort; every `turn/start` must carry per-turn policy (`CodexAdapterV2.ts:283, 1009, 1015-1017`):**
   - `thread/resume` discards pinned reasoning effort; always send `effort` on `turn/start`.
   - Omitting `approvalsReviewer` on resume preserves the previous Auto reviewer; send `approvalsReviewer: "user"` explicitly when enforcing Guild `Manual` / granular approvals.
   - `turn/steer` carries **no** settings or `additionalContext` (`L8248, L8579`) - any unsent context notes must be folded into the `input` items of `turn/steer`.
6. **Granular approval policy (`CodexAdapterV2.ts:6213`, `AskForApproval` schema):**
   - `approvalPolicy` can be `"untrusted" | "on-request" | "never"` OR `{ "granular": { "mcp_elicitations": bool, "request_permissions": bool, "rules": bool, "sandbox_approval": bool, "skill_approval": bool } }`.
   - Under `on-request` or granular policies, Codex may send **both** `item/fileChange/requestApproval` (where modern requests omit file paths because paths were already emitted on `item/started` for that `itemId` - `L1467`!) and `item/permissions/requestApproval` (where Codex may list a path in both legacy `read`/`write` arrays and modern `entries` - `L270, L747`). Always correlate approval requests with the cached `ThreadItem` by `itemId`!
7. **Interrupting a parent turn must interrupt the whole collab lineage (`CodexAdapterV2.ts:6907, 8733-9012`):**
   - Stopping a root turn does **not** automatically kill running child `collabAgentToolCall` turns or late descendants. Track active child `threadId -> turnId` lineage, issue `turn/interrupt` across the lineage, terminate tracked terminals, and serialize native `turn/completed` against the Stop grace timer (`L2493`) so only one path emits terminal state.
   - Note (`L7311`): Codex does not automatically wake a completed parent turn when a late background child completes; idle release (`thread/unsubscribe`) kills exec sessions, background terminals, and subagents living inside the `app-server` process (`L5664, L8287-8289`).
8. **Lone UTF-16 surrogate hang (`CodexAdapterV2.ts:567`):**
   - Codex rejects a `turn/start` containing a lone UTF-16 surrogate and **never answers it** (hanging the RPC forever). In Rust (`&str` is valid UTF-8), never truncate strings by byte index or UTF-16 code units; always slice on `char_indices()`.
9. **Compaction & stream error edge cases (`CodexAdapterV2.ts:2162, 6747, 7192`):**
   - Failed compaction can end a turn **without** `item/completed` for the `contextCompaction` item (`L7192`).
   - Exhausted stream retries / 429s may surface as error type `"other"` or `responseTooManyFailedAttempts` before any `account/rateLimits/updated` snapshot arrives (`L5286, L6747, L7481`).
10. **Dot-splitting on `-c` overrides & MCP startup timing (`CodexAdapterV2.ts:1692, 1731, 2332`):**
    - Codex splits `-c` config override keys on every dot (`.`) - quote keys containing dots (e.g. MCP server names) in TOML!
    - Codex starts stdio MCP servers per thread outside the shell sandbox policy (`L1731`), and emits `mcpServer/startupStatus/updated` during `thread/start` *before* any turn context exists (`L2332`).
11. **`thread/revert` & `thread/fork` require a loaded thread (`CodexAdapterV2.ts:9398-9399`):**
    - Always ensure the thread is loaded (`thread/resume` with its saved `cwd`/`model`) before invoking `thread/revert`.

### 2.2 Claude Code `stream-json` Edge Cases (`ClaudeAdapterV2.ts`, `ClaudeExecutable.ts`, `claudeUsageLimits.ts`)

1. **Out-of-order `control_response` & unbounded control-request waits (`ClaudeAdapterV2.ts:385`, live probe):**
   - Control requests can complete out of order and have no CLI-side timeout (the CLI waits up to 30 s per MCP server during startup). Always correlate by `request_id` with a host-side timeout (`>= 45s` for `initialize`, `15s` for runtime controls).
2. **`settings.json` `env` beats process `env` (`ClaudeAdapterV2.ts:2553`):**
   - User `~/.claude/settings.json` `env` keys override environment variables passed to `Command::env(...)`. If a setting must reliably win, pass it via `--settings <json>` (which takes precedence over settings files) or `--setting-sources user` in Untrusted Profile A.
3. **Auto-compaction threshold quirk (`ClaudeAdapterV2.ts:281-283`):**
   - Claude compacts `33,000` tokens short of the configured autocompact window (e.g., `150,000` window → `117,000` threshold). Track context fill honestly against the model's real context window, not the compaction trigger.
4. **Prompt echoing & mid-turn steering correlation (`ClaudeAdapterV2.ts:5045-5055, 12634-12643, 12858, 12925, 14595-14693`):**
   - Always stamp every outbound `{"type":"user", ...}` message with a **fresh UUID** (`uuid` field) - Claude skips previously recorded prompt UUIDs in persistent sessions (`L13969`).
   - Pass `--replay-user-messages` or inspect `system:status.user_message_uuids` / `command_lifecycle` (`state: "queued" | "started"`) to prove whether Claude accepted a steer into the current turn or queued it as a follow-up turn!
   - **Critical race (`L14680-14693`):** Register the steer UUID *before* writing to stdin (Claude can finish the steer turn before write returns). If a steer arrives right as a turn is ending, Claude may emit a `result` for the old turn followed by a new turn echoing the steer UUID - check echoed UUIDs so a foreign `result` never prematurely settles the user's steer!
   - **Deadlock trap (`L12925, L13177`):** Claude blocks prompt echoes while waiting for a `can_use_tool` or MCP elicitation response; flush any held UI frames immediately when an approval/elicitation arrives!
5. **Subagent lifecycle (`task_started`, `task_progress`, `task_notification`, `parent_tool_use_id`) (`ClaudeAdapterV2.ts:388, 6409-6428, 14510`):**
   - Frames carrying `parent_tool_use_id` can arrive **before** the `system:task_started` frame that registers that `tool_use_id` (`L6411`) - buffer orphan child frames by `parent_tool_use_id` until `task_started` arrives!
   - A background subagent (`is_backgrounded: true`) can outlive the parent turn's `result`! When it finishes later, Claude automatically emits `system:task_notification` (`status: "completed" | "stopped" | "failed"`, `output_file`, `summary`, `usage`) and triggers an autonomous wake turn (`system:init` → `system:status` → `result`) **without** a new user prompt! Look at `claude_background_subagent_lifecycle` fixture: `system:init` is emitted **at the start of EVERY turn/wake**, not just once per process!
6. **Rate-limit throttling & hidden blocked payload (`ClaudeAdapterV2.ts:5084-5099`):**
   - Claude throttles duplicate `rate_limit_event` frames, **but** repeats rate-limit info on blocked assistant responses under `api_error_params.rate_limit_info` (`status: "rejected"`, `rateLimitType`, `resetsAt`, `overageStatus`, `isUsingOverage`). Parse **both** `rate_limit_event`, `get_usage`, and `assistant.api_error_params.rate_limit_info`!
7. **Live CLI self-update detection (`ClaudeExecutable.ts:77-105`):**
   - `claude update` can repoint the binary symlink/file while a long-lived session is running. Record `fs::canonicalize(exe_path)` + `claude_code_version` at spawn time and compare on reconnect/resume.
8. **Root `bypassPermissions` refusal & missing `--resume` store (`ClaudeAdapterV2.ts:406-409, 1764-1779, 14792`):**
   - Claude refuses `--permission-mode bypassPermissions` when running as root/Administrator, reporting the reason **only on `stderr`** (and process `exit` may fire before the last `stderr` bytes drain - always await the `stderr` drainer task before classifying exit failures!).
   - Metadata-only session JSONL files cannot be resumed (`--resume` fails with a result error + stderr); detect and offer a clean summary fork.
9. **MCP tool name normalization ambiguity (`ClaudeAdapterV2.ts:1091, 15032`):**
   - Claude normalizes dots to underscores (`refresh.weather` → `refresh_weather`) and splits `mcp__<server>__<tool>` on the first `__`, so `acr_world` tool names MUST use single underscores only (e.g., `world_get_self`, never double `__` or dots!) and server name `acr_world` must have no `__`.
10. **Denied `ExitPlanMode` (`ClaudeAdapterV2.ts:13623`) & MCP Elicitation `cancel` vs `decline` (`L13168-13171`):**
    - Denying `ExitPlanMode` leaves Claude in `plan` mode; do not assume mode reverted.
    - For unanswered/aborted MCP elicitations, reply `"cancel"` (dismissed), reserving `"decline"` strictly for an explicit user refusal.
11. **Zero token leakage via stdin/config (`ClaudeAdapterV2.ts:1701`):**
    - Never pass MCP auth tokens in CLI `argv` or inherited process `env`; place the one-time bootstrap nonce strictly in the `0600`/owner-ACL `--mcp-config` JSON server `env` block.

### 2.3 AGY ACP (`1.5.15`) & Generic ACP Edge Cases (`AcpSessionRuntime.ts`, `AntigravityAdapterV2.ts`, `AntigravityAcpSupport.ts`, `AntigravityProtocol.ts`, `AntigravityChildWork.ts`)

1. **Never advertise `clientCapabilities.fs.writeTextFile: true` for `agy` (`AntigravityAcpSupport.ts:133-138`):**
   - Advertising `writeTextFile: true` causes `agy acp` to abandon its clean native diff editor and emit whole-file `client_edit_file` RPCs. Keep `fs: { readTextFile: false, writeTextFile: false }, terminal: false` (unless explicitly serving attachments via `readTextFile`, in which case you MUST also implement `makeAntigravityReadRepair` because `agy` fails to emit `tool_call_update(completed)` after a client-served `fs/read_text_file` - `AntigravityAdapterV2.ts:167-194`!).
2. **Session modes vs live policy (`AntigravityAcpSupport.ts:156-226`):**
   - `agy acp` rejects `yolo` and `auto_edit` via `session/set_mode`, and rejects `auto` when the session does not advertise `auto` in `availableModes`. Keep `agy`'s native mode on `default` (or `auto` if advertised and user selected `Auto`), and answer `session/request_permission` directly from the seat's live Guild Approval Mode (`Manual` → prompt user; `Auto (Workspace)` → auto-allow `acr_world` MCP & workspace edits, ask on shell/external; `Full Control` → auto-allow with `allow_once`, or launch with `--dangerously-skip-permissions` only when explicitly chosen).
   - Recognize `agy`'s two MCP approval request title formats (`L186-208`):
     - Direct: `^Run mcp_<server>_<tool>\??$` (reject if `rawInput.CommandLine` is present!)
     - Proxied (`call_mcp_tool`): `^MCP Tool <tool>\??$` with `rawInput.ServerName == "<server>"` and `rawInput.ToolName == "<tool>"`.
3. **Mid-turn steering (`AntigravityAcpSupport.ts:76-84`, `AntigravityAdapterV2.ts:260`):**
   - On `agy acp >= 1.5.0`, sending a second `session/prompt` while a turn is running **steers** the live turn natively! Do **not** cancel-and-restart on steer - `session/cancel` kills `agy`'s running subagents and background commands (`L257-260`).
4. **Post-settle continuations & detached wakes (`AntigravityAdapterV2.ts:244-259`):**
   - Background commands (`run_command`) and `schedule` timers outlive `session/prompt`! When one completes later, `agy` wakes with **no `session/prompt` RPC open**, streams `session/update` frames, may send `session/request_permission`, and **terminates the reply with a `usage_update` (no `session/prompt` response ever arrives)**!
   - `agy` occasionally loses the terminal notification for a background command - enforce a 30-minute safety hold timeout (`postSettleCommandHold`) and a 15-minute `promptInactivityTimeout` (paused during active tools/approvals).
5. **Cancel race prevention (`AcpSessionRuntime.ts:2629-2644, 2955-2956`):**
   - ACP agents drop a `session/cancel` that arrives *before* the `session/prompt` it targets. Hold a per-session dispatch permit so `session/cancel` waits until `session/prompt` has been flushed to stdin, and prevent any next `session/prompt` from racing ahead of the cancel!
   - Also per spec §3.4: upon sending `session/cancel`, reply `{"outcome": {"outcome": "cancelled"}}` to any open `session/request_permission` requests and await the original `session/prompt` response (`stopReason: "cancelled"`).
6. **`session/resume` vs `session/load` & replay-idle fallback (`AcpSessionRuntime.ts:82-83, 118, 1327-1340, 1816, 2058`):**
   - Prefer `session/resume` when `sessionCapabilities.resume` is present (`agy 1.5.15` supports it!) because `session/load` replays the entire historical `session/update` stream.
   - When using `session/load` (e.g., `gemini --acp` or `opencode acp`), quarantine replayed notifications so historical tool calls never trigger live side effects, and add a replay-idle fallback timer in case an ACP agent finishes streaming history without replying to `session/load`!
7. **ACP v1 vs v2 mode/model selection (`AcpSessionRuntime.ts:2962-2964`, `AntigravityAcpSupport.ts:244-291`):**
   - Prefer `session/set_config_option` (`configId: "model"`, `configId: "mode"`, `category: "thought_level"`). Fall back to `session/set_mode` only for ACP v1 agents (like older `gemini-cli`) that advertise `modes` without `configOptions`.
   - Never overwrite a user's saved model selection with the cold default returned by `session/resume` (`L290`).
8. **16 KiB stderr auth URLs (`AcpSessionRuntime.ts:94`):**
   - `agy acp` can emit a ~16 KiB Google OAuth authorization URL on `stderr`. Never truncate `stderr` lines at 4 KiB; keep at least a 64 KiB line/ring buffer per process.
9. **AGY native subagents (`AntigravityAdapterV2.ts:110-138`, `AntigravityChildWork.ts:50, 805`):**
   - `agy 1.5` launches one subagent per `invoke_subagent` tool call with flat `rawInput` (earlier versions sent a batch), and **does not emit child `sessionId`s over ACP** (so `invoke_subagent` subagents map to Tier 1 Approvals + Tier 3 Steer-via-Lead unless an explicit Swarm `@worker` handle is active).

### 2.4 Cross-Provider Crash Recovery & Subagent Projection (`ProviderRuntimeRecoveryService.ts`, `subagentProjection.ts`)

1. **Crash-loop circuit breaker (`ProviderRuntimeRecoveryService.ts:471, 998`):**
   - Track crash attempt counts per `operation_id` so a prompt that deterministically crashes the daemon/harness never retries forever, while normal app upgrades do not consume crash allowance.
2. **No provider process survives daemon crash (`ProviderRuntimeRecoveryService.ts:777, 890`):**
   - On startup recovery, any open native subagents and pending approval callbacks from prior `daemon_epoch` / `conn_gen` can never report completion - mark them `Indeterminate` / `Expired` immediately, and let Codex `thread/read` reconcile parent turn outcomes.
3. **UTF-16-safe / char-boundary title truncation (`subagentProjection.ts:43-50`):**
   - Always truncate titles/previews on Unicode scalar boundaries (`chars().take(N)`), never raw bytes.

---

## 3. Exact Wire Protocols & Rust `serde` Structs

All wire structs below use `#[serde(rename_all = "camelCase")]` unless marked `snake_case` (Claude Code is `snake_case` with a few camelCase exceptions like `apiKeySource` / `permissionMode` in `system:init`!). Always add `#[serde(default)]` on optional fields and use an `#[serde(other)] Unknown` fallback variant on incoming enums so minor CLI additions never crash deserialization (while logging schema drift for Gate `G10`).

### 3.1 Codex `app-server` (`codex-cli 0.167.0-alpha.3.2`)

#### Spawn Contract
- **Binary:** Direct `codex.exe` (resolved from `%LOCALAPPDATA%\OpenAI\Codex\bin\<latest>\codex.exe` on Windows; explicit path / trusted `PATH` on macOS/Linux). **Never spawn `codex.cmd`.**
- **Args:**
  ```text
  codex.exe app-server --stdio -c thread_unload_delay_secs=0 -c shell_environment_policy.exclude=["ACR_*"]
  ```
  *(Optional `-c mcp_servers.acr_world.command="..."` / `args=[...]` / `env={...}` or TOML-escaped per-thread `config` overrides in both `thread/start` and `thread/resume`.)*
- **Transport:** Raw stdio **NDJSON** (one JSON object per `\n`, **NO `"jsonrpc"` field**).

#### Handshake & Core Lifecycle
1. Client → Server: `initialize` (client id `1`)
   ```json
   {"id":1,"method":"initialize","params":{"clientInfo":{"name":"agent-connect","title":"Agent Connect","version":"0.1.0"},"capabilities":{"experimentalApi":true}}}
   ```
2. Server → Client: `{"id":1,"result":{"userAgent":"agent-connect/0.167.0-alpha.3.2 (Windows ...)","codexHome":"C:\\Users\\...\\.codex","platformFamily":"windows","platformOs":"windows"}}`
3. Client → Server: `{"method":"initialized"}` *(Notification - no `id`, no `params`)*
4. Optional startup probes (demux loop must already be running to absorb unsolicited `remoteControl/status/changed`, `account/updated`, `configWarning`!):
   - `{"id":2,"method":"account/rateLimits/read","params":{}}`
   - `{"id":3,"method":"model/list","params":{}}`
   - `{"id":4,"method":"skills/extraRoots/set","params":{"extraRoots":["C:\\Users\\...\\.agent-connect\\skills\\world"]}}`

#### Approval Mode Mapping (Guild → Codex `thread/start` & `turn/start`)
| Guild Mode | `approvalPolicy` | `sandbox` / `sandboxPolicy` | `approvalsReviewer` |
|---|---|---|---|
| **`Manual`** | `"on-request"` (or `{"granular":{"sandbox_approval":true,"rules":true,"skill_approval":true,"request_permissions":true,"mcp_elicitations":true}}`) | `workspaceWrite` (`sandbox: "workspace-write"`) | `"user"` |
| **`Auto (Workspace)`** | `"on-request"` | `workspaceWrite` (`writableRoots: [seat_worktree]`, `networkAccess: false`) | `"user"` (or omit / `"guardian_subagent"` if opted in) |
| **`Full Control`** | `"never"` | `dangerFullAccess` (`sandbox: "danger-full-access"`) | `"user"` |

#### Key Rust `serde` Structs (`crates/acr-drivers/src/codex/wire.rs`)
```rust
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;

/// Codex omits `"jsonrpc"` on the wire. RequestId can be integer or string.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(untagged)]
pub enum CodexRequestId {
    Int(i64),
    Str(String),
}

/// Outbound JSON-RPC request (no `jsonrpc` field).
#[derive(Debug, Serialize)]
pub struct CodexOutboundRequest<P: Serialize> {
    pub id: CodexRequestId,
    pub method: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub params: Option<P>,
}

/// Outbound JSON-RPC notification (e.g. `initialized`).
#[derive(Debug, Serialize)]
pub struct CodexOutboundNotification<P: Serialize> {
    pub method: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub params: Option<P>,
}

/// Outbound reply to a ServerRequest (approvals, user input, elicitation).
#[derive(Debug, Serialize)]
pub struct CodexOutboundResponse<R: Serialize> {
    pub id: CodexRequestId,
    pub result: R,
}

/// Inbound frame discriminated by presence of `id`, `method`, `result`, `error`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexInboundFrame {
    pub id: Option<CodexRequestId>,
    pub method: Option<String>,
    pub params: Option<Value>,
    pub result: Option<Value>,
    pub error: Option<CodexRpcError>,
    pub emitted_at_ms: Option<i64>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CodexRpcError {
    pub code: i64,
    pub message: String,
    pub data: Option<Value>,
}

// --- ClientRequest Params (verified against codex-protocol v2 schemas) ---

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InitializeParams {
    pub client_info: ClientInfo,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<InitializeCapabilities>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientInfo {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub version: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InitializeCapabilities {
    pub experimental_api: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub opt_out_notification_methods: Option<Vec<String>>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadStartParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub approval_policy: Option<AskForApproval>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub approvals_reviewer: Option<String>, // "user" | "guardian_subagent"
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sandbox: Option<String>, // "read-only" | "workspace-write" | "danger-full-access"
    #[serde(skip_serializing_if = "Option::is_none")]
    pub developer_instructions: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub config: Option<HashMap<String, Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ephemeral: Option<bool>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadResumeParams {
    pub thread_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub approval_policy: Option<AskForApproval>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub approvals_reviewer: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sandbox: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub developer_instructions: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub config: Option<HashMap<String, Value>>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadReadParams {
    pub thread_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub include_turns: Option<bool>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadTurnsListParams {
    pub thread_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub items_view: Option<String>, // "notLoaded" | "summary" | "full"
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum AskForApproval {
    Simple(String), // "untrusted" | "on-request" | "never"
    Granular {
        granular: GranularApproval,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GranularApproval {
    pub sandbox_approval: bool,
    pub rules: bool,
    pub mcp_elicitations: bool,
    #[serde(default)]
    pub skill_approval: bool,
    #[serde(default)]
    pub request_permissions: bool,
}

#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum CodexUserInput {
    Text {
        text: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        text_elements: Vec<Value>,
    },
    Skill {
        name: String,
        path: String,
    },
    LocalImage {
        path: String,
    },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnStartParams {
    pub thread_id: String,
    pub input: Vec<CodexUserInput>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_user_message_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>, // "low" | "medium" | "high" | "xhigh" | "max"
    #[serde(skip_serializing_if = "Option::is_none")]
    pub approval_policy: Option<AskForApproval>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub approvals_reviewer: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sandbox_policy: Option<Value>,
}

/// Steer works on BOTH root threadId AND any child collab threadId!
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnSteerParams {
    pub thread_id: String,
    pub expected_turn_id: String,
    pub input: Vec<CodexUserInput>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_user_message_id: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnInterruptParams {
    pub thread_id: String,
    pub turn_id: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewStartParams {
    pub thread_id: String,
    pub target: ReviewTarget,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delivery: Option<String>, // "inline" | "detached"
}

#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ReviewTarget {
    UncommittedChanges,
    BaseBranch { branch: String },
    Commit { sha: String, #[serde(skip_serializing_if = "Option::is_none")] title: Option<String> },
    Custom { instructions: String },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillsExtraRootsSetParams {
    pub extra_roots: Vec<String>,
}

// --- ServerRequest Approvals & Collab Subagents ---

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandExecutionApprovalParams {
    pub thread_id: String,
    pub turn_id: String,
    pub item_id: String,
    pub started_at_ms: i64,
    pub approval_id: Option<String>,
    pub command: Option<String>,
    pub cwd: Option<String>,
    pub reason: Option<String>,
    #[serde(default)]
    pub command_actions: Vec<Value>,
    pub network_approval_context: Option<Value>,
    pub proposed_execpolicy_amendment: Option<Vec<String>>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandExecutionApprovalResponse {
    pub decision: CommandApprovalDecision,
}

#[derive(Debug, Serialize)]
#[serde(untagged)]
pub enum CommandApprovalDecision {
    Simple(&'static str), // "accept" | "acceptForSession" | "decline" | "cancel"
    AcceptWithExecpolicyAmendment {
        #[serde(rename = "acceptWithExecpolicyAmendment")]
        amendment: ExecpolicyAmendmentBody,
    },
}

#[derive(Debug, Serialize)]
pub struct ExecpolicyAmendmentBody {
    pub execpolicy_amendment: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileChangeApprovalParams {
    pub thread_id: String,
    pub turn_id: String,
    pub item_id: String,
    pub started_at_ms: i64,
    pub reason: Option<String>,
    pub grant_root: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct FileChangeApprovalResponse {
    pub decision: &'static str, // "accept" | "acceptForSession" | "decline" | "cancel"
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionsApprovalParams {
    pub thread_id: String,
    pub turn_id: String,
    pub item_id: String,
    pub cwd: String,
    pub started_at_ms: i64,
    pub reason: Option<String>,
    pub permissions: Value,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionsApprovalResponse {
    pub permissions: Value, // Echo granted subset (empty object `{}` denies)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>, // "turn" | "session"
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolRequestUserInputParams {
    pub thread_id: String,
    pub turn_id: String,
    pub item_id: String,
    pub is_blocking: bool,
    pub auto_resolution_ms: Option<u64>,
    pub questions: Vec<CodexUserQuestion>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexUserQuestion {
    pub id: String,
    pub header: String,
    pub question: String,
    #[serde(default)]
    pub is_other: bool,
    #[serde(default)]
    pub is_secret: bool,
    pub options: Option<Vec<CodexQuestionOption>>,
}

#[derive(Debug, Deserialize)]
pub struct CodexQuestionOption {
    pub label: String,
    pub description: String,
}

#[derive(Debug, Serialize)]
pub struct ToolRequestUserInputResponse {
    pub answers: HashMap<String, ToolRequestUserInputAnswer>,
}

#[derive(Debug, Serialize)]
pub struct ToolRequestUserInputAnswer {
    pub answers: Vec<String>,
}

/// CollabAgentToolCall & SubAgentActivity items emitted via `item/started` & `item/completed`.
/// Every `receiver_thread_id` is a first-class Codex Thread supporting direct `turn/start`,
/// `turn/steer`, and `turn/interrupt`!
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollabAgentToolCallItem {
    pub id: String,
    pub tool: String, // spawnAgent | sendInput | sendMessage | followupTask | resumeAgent | wait | interruptAgent | closeAgent | listAgents
    pub status: String, // inProgress | completed | failed | interrupted
    pub sender_thread_id: String,
    pub receiver_thread_ids: Vec<String>,
    pub prompt: Option<String>,
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
    pub agents_states: HashMap<String, CollabAgentState>,
}

#[derive(Debug, Deserialize)]
pub struct CollabAgentState {
    pub status: String, // pendingInit | running | interrupted | completed | errored | shutdown | notFound
    pub message: Option<String>,
}

/// Rate-limit snapshot from `account/rateLimits/read` or `account/rateLimits/updated`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexRateLimitsEnvelope {
    pub ordinary_usage_allowed: Option<bool>,
    pub rate_limits: Option<CodexRateLimitSnapshot>,
    #[serde(default)]
    pub rate_limits_by_limit_id: HashMap<String, CodexRateLimitSnapshot>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexRateLimitSnapshot {
    pub limit_id: Option<String>,
    pub plan_type: Option<String>,
    pub rate_limit_reached_type: Option<String>,
    pub primary: Option<CodexRateLimitWindow>,
    pub secondary: Option<CodexRateLimitWindow>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexRateLimitWindow {
    pub used_percent: f64,
    pub window_duration_mins: Option<u32>,
    pub resets_at: Option<i64>, // Unix epoch SECONDS
}
```

---

### 3.2 Claude Code (`2.1.330` Raw Stdio `stream-json` - Pure Rust)

#### Spawn Contract (Verified on `claude.exe 2.1.330`)
- **Binary:** Direct `claude.exe` (`C:\Users\chang\.local\bin\claude.exe`; never `.cmd`/`.bat`/`.ps1` shims).
- **Profile A (Untrusted Workspace - Default):**
  ```text
  claude.exe -p
    --input-format stream-json --output-format stream-json --verbose
    --include-partial-messages --forward-subagent-text --replay-user-messages
    --setting-sources user
    --strict-mcp-config --mcp-config <0600-temp-acr_world-only.json>
    --plugin-dir <daemon-pinned-world-plugin-dir>
    --append-system-prompt-file <daemon-world-prompt.txt>
    --permission-mode manual --permission-prompts host
  ```
  *(Note: For extreme untrusted read-only analysis, `--restricted` can also be added, which strips Bash/PowerShell/WebFetch, ignores user/project/local settings, confines file tools to `cwd`/`--add-dir`, and refuses `bypassPermissions`.)*
- **Profile B (User-Trusted Workspace - SHA-256 hash-pinned):**
  Same flags, except `--setting-sources user,project,local`, `cwd = <canonical_seat_worktree>`, `--mcp-config <daemon-composed-approved-mcps.json> --strict-mcp-config`, and optional `--resume <session_id>` (ONLY when `cwd` and `repo_trust_hash` match!).
- **Approval Mode Mapping:**
  - `Manual` → `--permission-mode manual --permission-prompts host` (live switch: `set_permission_mode("manual")`)
  - `Auto (Workspace)` → `--permission-mode acceptEdits --permission-prompts host` (or `"auto"`)
  - `Full Control` → `--permission-mode bypassPermissions --allow-dangerously-skip-permissions` (visibly badged!)

#### Startup Handshake & Zero-Token Probes
1. Immediately write `control_request` `initialize` to stdin (omit `appendSystemPrompt` so `--append-system-prompt-file` is not overwritten!):
   ```json
   {"type":"control_request","request_id":"ctrl_1","request":{"subtype":"initialize"}}
   ```
2. Optionally write `{"type":"control_request","request_id":"ctrl_2","request":{"subtype":"get_usage"}}` and `{"type":"control_request","request_id":"ctrl_3","request":{"subtype":"mcp_status"}}`.
3. Wait for `control_response` matching `ctrl_1`. Verify `claude_code_version`, `current_permission_mode`, `commands[]`, `agents[]`, `models[]`, `account`.
4. **System:Init Verification Oracle (Before/On Turn 1):** When the first `{"type":"system","subtype":"init",...}` frame arrives on Turn 1, validate `mcp_servers[]`, `plugins[]`, `skills[]`, `agents[]`, `slash_commands[]`, and `cwd` against the approved manifest; **kill process immediately** on any undeclared entry!

#### Raw Control Protocol & Turn/Steer Messages
- **Send User Prompt / Mid-Turn Steer (always with fresh UUID!):**
  ```json
  {
    "type": "user",
    "message": { "role": "user", "content": "Implement X" },
    "parent_tool_use_id": null,
    "uuid": "301cffa7-d83e-49db-bbd8-1312e0e79c4e"
  }
  ```
- **Outbound Control Requests (Client → Claude):**
  - `{"type":"control_request","request_id":"...","request":{"subtype":"initialize"}}`
  - `{"type":"control_request","request_id":"...","request":{"subtype":"get_usage"}}`
  - `{"type":"control_request","request_id":"...","request":{"subtype":"mcp_status"}}`
  - `{"type":"control_request","request_id":"...","request":{"subtype":"set_permission_mode","mode":"acceptEdits"}}`
  - `{"type":"control_request","request_id":"...","request":{"subtype":"set_model","model":"claude-sonnet-5-5"}}`
  - `{"type":"control_request","request_id":"...","request":{"subtype":"interrupt"}}` → replies `{"still_queued":[]}`
- **Inbound Permission Prompt (`can_use_tool`, Claude → Client):**
  ```json
  {
    "type": "control_request",
    "request_id": "req_abc123",
    "request": {
      "subtype": "can_use_tool",
      "tool_name": "Bash",
      "input": { "command": "cargo test" },
      "permission_suggestions": [],
      "blocked_path": null,
      "tool_use_id": "toolu_01..."
    }
  }
  ```
- **Outbound Permission Reply (Client → Claude):**
  - Allow:
    ```json
    {
      "type": "control_response",
      "response": {
        "subtype": "success",
        "request_id": "req_abc123",
        "response": {
          "behavior": "allow",
          "updatedInput": { "command": "cargo test" }
        }
      }
    }
    ```
    *(For `AskUserQuestion`, pass user answers inside `updatedInput: { ...original_input, answers: { "<question>": "<selected>" } }`!)*
  - Deny:
    ```json
    {
      "type": "control_response",
      "response": {
        "subtype": "success",
        "request_id": "req_abc123",
        "response": {
          "behavior": "deny",
          "message": "Denied by Guild Master",
          "interrupt": false
        }
      }
    }
    ```

#### Key Rust `serde` Structs (`crates/acr-drivers/src/claude/wire.rs`)
```rust
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Serialize)]
pub struct ClaudeControlRequestOut<R: Serialize> {
    #[serde(rename = "type")]
    pub kind: &'static str, // "control_request"
    pub request_id: String,
    pub request: R,
}

#[derive(Debug, Serialize)]
#[serde(tag = "subtype", rename_all = "snake_case")]
pub enum ClaudeControlBodyOut {
    Initialize,
    GetUsage,
    McpStatus,
    SetPermissionMode { mode: String },
    SetModel { model: String },
    Interrupt,
}

#[derive(Debug, Serialize)]
pub struct ClaudeUserMessageOut {
    #[serde(rename = "type")]
    pub kind: &'static str, // "user"
    pub message: ClaudeUserInner,
    pub parent_tool_use_id: Option<String>,
    pub uuid: String,
}

#[derive(Debug, Serialize)]
pub struct ClaudeUserInner {
    pub role: &'static str, // "user"
    pub content: Value,     // String or Vec<ContentBlock>
}

#[derive(Debug, Serialize)]
pub struct ClaudeControlResponseOut {
    #[serde(rename = "type")]
    pub kind: &'static str, // "control_response"
    pub response: ClaudeControlResponseInnerOut,
}

#[derive(Debug, Serialize)]
#[serde(tag = "subtype", rename_all = "snake_case")]
pub enum ClaudeControlResponseInnerOut {
    Success {
        request_id: String,
        response: Value,
    },
    Error {
        request_id: String,
        error: String,
    },
}

/// Top-level inbound stream-json frame from `claude.exe`.
#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ClaudeInboundFrame {
    ControlResponse {
        response: ClaudeControlResponseIn,
    },
    ControlRequest {
        request_id: String,
        request: ClaudeInboundControlBody,
    },
    System(ClaudeSystemEvent),
    CommandLifecycle {
        command_uuid: String,
        state: String, // "queued" | "started"
        uuid: Option<String>,
        session_id: Option<String>,
    },
    StreamEvent {
        event: Value,
        session_id: Option<String>,
        parent_tool_use_id: Option<String>,
        uuid: Option<String>,
        ttft_ms: Option<u64>,
    },
    Assistant {
        message: Value,
        parent_tool_use_id: Option<String>,
        session_id: Option<String>,
        uuid: Option<String>,
        api_error_params: Option<Value>, // Check `.rate_limit_info` when blocked!
    },
    User {
        message: Value,
        parent_tool_use_id: Option<String>,
        session_id: Option<String>,
        uuid: Option<String>,
    },
    Result(ClaudeResultEvent),
    RateLimitEvent {
        rate_limit_info: Value,
        session_id: Option<String>,
        uuid: Option<String>,
    },
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Deserialize)]
pub struct ClaudeControlResponseIn {
    pub subtype: String, // "success" | "error"
    pub request_id: String,
    pub response: Option<Value>,
    pub error: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "subtype", rename_all = "snake_case")]
pub enum ClaudeInboundControlBody {
    CanUseTool {
        tool_name: String,
        input: Value,
        #[serde(default)]
        permission_suggestions: Vec<Value>,
        blocked_path: Option<String>,
        tool_use_id: Option<String>,
    },
    #[serde(other)]
    Other,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "subtype", rename_all = "snake_case")]
pub enum ClaudeSystemEvent {
    Init {
        session_id: String,
        cwd: String,
        model: String,
        claude_code_version: String,
        #[serde(rename = "permissionMode")]
        permission_mode: Option<String>,
        #[serde(default)]
        tools: Vec<String>,
        #[serde(default)]
        mcp_servers: Vec<Value>,
        #[serde(default)]
        slash_commands: Vec<String>,
        #[serde(default)]
        terminal_slash_commands: Vec<String>,
        #[serde(default)]
        skills: Vec<String>,
        #[serde(default)]
        agents: Vec<String>,
        #[serde(default)]
        plugins: Vec<Value>,
        #[serde(default)]
        capabilities: Vec<String>,
    },
    Status {
        status: Option<String>, // "requesting" | "compacting" | null
        session_id: Option<String>,
        #[serde(default)]
        user_message_uuids: Vec<String>,
    },
    TaskStarted {
        task_id: String,
        tool_use_id: Option<String>,
        description: Option<String>,
        subagent_type: Option<String>,
        #[serde(default)]
        is_backgrounded: bool,
        spawn_depth: Option<u32>,
        task_type: Option<String>, // "local_agent" | ...
        prompt: Option<String>,
    },
    TaskProgress {
        task_id: String,
        tool_use_id: Option<String>,
        description: Option<String>,
        last_tool_name: Option<String>,
        usage: Option<Value>,
    },
    TaskNotification {
        task_id: String,
        tool_use_id: Option<String>,
        status: String, // "completed" | "stopped" | "failed"
        output_file: Option<String>,
        summary: Option<String>,
        usage: Option<Value>,
    },
    ApiRetry {
        attempt: u32,
        max_retries: u32,
        retry_delay_ms: u64,
        error_status: Option<u16>,
        error: Option<String>,
    },
    CompactBoundary {
        compact_metadata: Option<Value>,
        session_id: Option<String>,
    },
    #[serde(other)]
    Other,
}

#[derive(Debug, Deserialize)]
pub struct ClaudeResultEvent {
    pub subtype: Option<String>, // "success" | "error_max_turns" | "error_during_execution"
    pub is_error: Option<bool>,
    pub stop_reason: Option<String>,
    pub session_id: String,
    pub total_cost_usd: Option<f64>,
    pub duration_api_ms: Option<u64>,
    pub usage: Option<Value>,
    pub result: Option<String>,
}
```

---

### 3.3 AGY ACP (`agy.exe 1.5.15`) & `GenericAcpDriver`

#### Spawn Contract (Verified on `agy.exe 1.5.15`)
- **AGY:** `agy.exe acp --stdio` *(add `--process-per-session` if multiplexing multiple seats on one front process, or spawn 1 `agy.exe acp --stdio` per seat for strict Job Object isolation; add `--sandbox` in Untrusted/Auto modes; add `--dangerously-skip-permissions` ONLY in explicit `Full Control` mode)*.
- **Gemini CLI:** `gemini --acp`
- **OpenCode:** `opencode acp`
- **Transport:** Standard JSON-RPC 2.0 NDJSON over stdio (`"jsonrpc": "2.0"` required!).

#### Handshake & Session Lifecycle (Verified Live)
1. `initialize` (client id `1`):
   ```json
   {
     "jsonrpc": "2.0",
     "id": 1,
     "method": "initialize",
     "params": {
       "protocolVersion": 1,
       "clientCapabilities": {
         "fs": { "readTextFile": false, "writeTextFile": false },
         "terminal": false
       },
       "clientInfo": { "name": "agent-connect", "version": "0.1.0" }
     }
   }
   ```
2. Negotiate capabilities from `result.agentCapabilities`:
   - `supports_resume`: `sessionCapabilities.resume.is_some() || session_capabilities.resume.is_some()`
   - `supports_load`: `loadSession || load_session || sessionCapabilities.load.is_some()`
   - `supports_agy_system_prompt_append`: `_meta.antigravity.systemPrompt.append == true`
   - `steers_with_prompt`: `agentInfo.name.contains("Antigravity") && semver(agentInfo.version) >= (1, 5, 0)`
3. `session/new` (or `session/resume` if restoring an existing `sessionId` and `supports_resume`):
   ```json
   {
     "jsonrpc": "2.0",
     "id": 2,
     "method": "session/new",
     "params": {
       "cwd": "C:\\Users\\chang\\.agent-connect\\worktrees\\<hash>\\<seat>",
       "mcpServers": [
         {
           "name": "acr_world",
           "command": "C:\\Program Files\\AgentConnect\\acr.exe",
           "args": ["mcp", "serve"],
           "env": [{ "name": "ACR_BOOTSTRAP_NONCE", "value": "<one-time-nonce>" }]
         }
       ],
       "_meta": {
         "antigravity": {
           "systemPrompt": { "append": "<World Skill Instructions>" }
         }
       }
     }
   }
   ```
   *Live response includes `sessionId`, `models.availableModels[]` (e.g. `gemini-4-neon-high`, `gemini-4-carbon-medium`), `modes`, `configOptions`, immediately followed by `session/update` notifications: `available_commands_update` (`/goal`, `/compact`, `/schedule`, `/browser`, `/plan`, `/grill-me`, `/teamwork`, `/learn`, ...) and `usage_update` (`{"used":0,"size":1048576}`).*
4. `session/prompt`:
   ```json
   {
     "jsonrpc": "2.0",
     "id": 3,
     "method": "session/prompt",
     "params": {
       "sessionId": "<sessionId>",
       "prompt": [{ "type": "text", "text": "Fix the build" }]
     }
   }
   ```
5. `session/cancel` (Notification - no `id`!):
   ```json
   {"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"<sessionId>"}}
   ```
6. `session/request_permission` (Server → Client Request) & Reply:
   ```json
   // Inbound:
   {"jsonrpc":"2.0","id":7,"method":"session/request_permission","params":{"sessionId":"...","toolCall":{"toolCallId":"tc_1","title":"Run mcp_acr_world_board_post?","kind":"other","rawInput":{}},"options":[{"optionId":"allow_once","name":"Allow once","kind":"allow_once"},{"optionId":"allow_always","name":"Allow always","kind":"allow_always"},{"optionId":"reject_once","name":"Reject","kind":"reject_once"}]}}
   // Outbound Allow:
   {"jsonrpc":"2.0","id":7,"result":{"outcome":{"outcome":"selected","optionId":"allow_once"}}}
   // Outbound Cancel (when turn is cancelled):
   {"jsonrpc":"2.0","id":7,"result":{"outcome":{"outcome":"cancelled"}}}
   ```

#### Key Rust `serde` Structs (`crates/acr-drivers/src/acp/wire.rs`)
```rust
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Serialize)]
pub struct AcpRequest<P: Serialize> {
    pub jsonrpc: &'static str, // "2.0"
    pub id: i64,
    pub method: &'static str,
    pub params: P,
}

#[derive(Debug, Serialize)]
pub struct AcpNotification<P: Serialize> {
    pub jsonrpc: &'static str, // "2.0"
    pub method: &'static str,
    pub params: P,
}

#[derive(Debug, Serialize)]
pub struct AcpResponse<R: Serialize> {
    pub jsonrpc: &'static str, // "2.0"
    pub id: Value,             // Echo exact JSON-RPC id (number or string)
    pub result: R,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpInitializeResult {
    pub protocol_version: u32,
    pub agent_info: Option<AcpAgentInfo>,
    #[serde(default)]
    pub agent_capabilities: AcpAgentCapabilities,
    #[serde(default)]
    pub auth_methods: Vec<Value>,
}

#[derive(Debug, Deserialize)]
pub struct AcpAgentInfo {
    pub name: String,
    pub version: Option<String>,
}

/// Handles BOTH camelCase and snake_case emitted by `agy acp 1.5.15`.
#[derive(Debug, Default, Deserialize)]
pub struct AcpAgentCapabilities {
    #[serde(default, alias = "loadSession")]
    pub load_session: bool,
    #[serde(default, alias = "promptCapabilities")]
    pub prompt_capabilities: Option<Value>,
    #[serde(default, alias = "sessionCapabilities")]
    pub session_capabilities: Option<AcpSessionCapabilities>,
    #[serde(rename = "_meta")]
    pub meta: Option<Value>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpSessionCapabilities {
    pub resume: Option<Value>,
    pub load: Option<Value>,
    pub close: Option<Value>,
    pub list: Option<Value>,
    pub additional_directories: Option<Value>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpSessionUpdateParams {
    pub session_id: String,
    pub update: AcpSessionUpdate,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "sessionUpdate", rename_all = "snake_case")]
pub enum AcpSessionUpdate {
    AgentMessageChunk { content: Value },
    AgentThoughtChunk { content: Value },
    ToolCall {
        #[serde(rename = "toolCallId")]
        tool_call_id: String,
        title: Option<String>,
        kind: Option<String>,
        status: Option<String>,
        #[serde(rename = "rawInput")]
        raw_input: Option<Value>,
    },
    ToolCallUpdate {
        #[serde(rename = "toolCallId")]
        tool_call_id: String,
        status: Option<String>,
        title: Option<String>,
        content: Option<Value>,
        #[serde(rename = "rawOutput")]
        raw_output: Option<Value>,
    },
    Plan { entries: Vec<Value> },
    AvailableCommandsUpdate {
        #[serde(rename = "availableCommands", default)]
        available_commands: Vec<AcpAvailableCommand>,
    },
    UsageUpdate {
        used: Option<u64>,
        size: Option<u64>,
    },
    CurrentModeUpdate {
        #[serde(rename = "currentModeId")]
        current_mode_id: String,
    },
    ConfigOptionUpdate {
        #[serde(rename = "configOptions", default)]
        config_options: Vec<Value>,
    },
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Deserialize)]
pub struct AcpAvailableCommand {
    pub name: String,
    #[serde(default)]
    pub description: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpRequestPermissionParams {
    pub session_id: String,
    pub tool_call: Value,
    #[serde(default)]
    pub options: Vec<AcpPermissionOption>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpPermissionOption {
    pub option_id: String,
    pub name: String,
    pub kind: String, // "allow_once" | "allow_always" | "reject_once" | "reject_always"
}

#[derive(Debug, Serialize)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub enum AcpPermissionOutcome {
    Selected {
        #[serde(rename = "optionId")]
        option_id: String,
    },
    Cancelled,
}
```

---

## 4. Windows-Specific Process, Pipe & Sandbox Traps (Rust Checklist)

| # | Trap | What Breaks If Ignored | Mandatory Rust Implementation |
|---|---|---|---|
| **1** | **Spawning `.cmd` / `.bat` / `.ps1` shims (`codex.cmd`, npm/WinGet `claude.cmd`)** | Spawning via `cmd.exe /c` mangles JSON/prompt quoting, breaks `CTRL_C`/process-tree kills (orphaning the real `.exe` child), and fails when `CreateProcessW` is invoked without a shell (`t3code` `ClaudeExecutable.ts:10-75`). | Resolve native `.exe` directly before spawn: (a) for Codex, check `%LOCALAPPDATA%\OpenAI\Codex\bin\*\codex.exe` (newest dir first) before falling back to trusted `PATH`; (b) for Claude, resolve `.cmd` shim sibling `node_modules\@anthropic-ai\claude-code\bin\claude.exe` or `..\Packages\Anthropic.ClaudeCode_*\claude.exe`; (c) for AGY, resolve `agy.exe` via WinGet/PATH directly. Refuse `.cmd`/`.bat`/`.ps1` unless explicitly wrapped in a verified fallback. |
| **2** | **Flashing console windows (`CREATE_NO_WINDOW`)** | Every seat spawn or `git` subprocess flashes a black `conhost.exe` window on the user's desktop. | On Windows, set `.creation_flags(0x0800_0000)` (`CREATE_NO_WINDOW`) on every `tokio::process::Command` (and **never** set `DETACHED_PROCESS` - per `t3code` `AcpSessionRuntime.ts:1550`, `detached` gives the child its own console and breaks stdio pipes!). |
| **3** | **Orphaned child trees & Writer Lease violation** | Killing only the direct child PID leaves `node`, `cargo`, `vite`, or Codex background terminals alive holding file locks on the seat's Git worktree. | Create a Win32 **Job Object** per seat (`CreateJobObjectW` + `SetInformationJobObject(JobObjectExtendedLimitInformation)` with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE \| JOB_OBJECT_LIMIT_BREAKAWAY_OK` - `BREAKAWAY_OK` prevents nested Codex sandbox jobs from failing on Windows 10/11!). Spawn suspended (`CREATE_SUSPENDED \| CREATE_NO_WINDOW`), `AssignProcessToJobObject`, then `ResumeThread` so no grandchild can race out before assignment. Verify `TerminateJobObject` + zero active processes before releasing `WorkspaceWriterLease`. |
| **4** | **Full `stderr` pipe deadlock** | Chatty CLIs (or `agy`'s 16 KiB OAuth URL, or Claude debug/error output) fill the 4 KiB Windows anonymous pipe buffer and deadlock `stdout` writes. | Always spawn a dedicated Tokio `stderr` drain task per child process into a bounded ring buffer (keep ≥ 64 KiB tail, strip secrets before logging) and **await the stderr task** after child exit before classifying exit errors (`ClaudeAdapterV2.ts:1779`). |
| **5** | **Large NDJSON lines & CRLF line endings** | Multi-MB file diffs, tool outputs, or `system:init` payloads exceed fixed small line buffers; Windows CLIs may emit `\r\n`. | Use `tokio::io::BufReader` with `read_until(b'\n', &mut buf)` and a hard safety ceiling (e.g., `64 MiB` per line, truncating/faulting safely rather than OOMing). Trim trailing `b'\r'` and `b'\n'` before `serde_json::from_slice`, and ignore empty/whitespace-only lines. Always set `PYTHONUTF8=1` / UTF-8 codepage assumptions (never decode with Windows-1252). |
| **6** | **Windows Named Pipe Squatting & Impersonation (`acr mcp serve`)** | A non-privileged process or remote SMB client could pre-create or connect to `\\.\pipe\agent-connect-*`. | Create the daemon pipe with `FILE_FLAG_FIRST_PIPE_INSTANCE \| FILE_FLAG_OVERLAPPED`, `PIPE_REJECT_REMOTE_CLIENTS`, and an explicit **current-user-SID DACL** (`SECURITY_ATTRIBUTES`). Clients (`acr mcp serve`) open with `SECURITY_SQOS_PRESENT \| SECURITY_IDENTIFICATION`. Daemon validates `GetNamedPipeClientProcessId` against the seat's Job Object / tracked process tree and consumes the one-time bootstrap nonce atomically. |
| **7** | **MAX_PATH & Worktree Port Collisions** | Deep worktree paths fail Git/Cargo/Node on Windows; parallel seats running dev servers collide on `:3000`. | Place managed worktrees under short root `%USERPROFILE%\.agent-connect\wt\<8-char-hash>\<seat>` with `git config core.longpaths true`. Assign a deterministic per-seat `PORT_BASE` (e.g. `4100 + seat_index * 100`) in the seat environment. |
| **8** | **OS Sleep / Hibernate Socket & Pipe Staleness** | After Windows Modern Standby / Sleep, child processes may be wedged or have expired OAuth sessions while pipes still look open. | Listen for `WM_POWERBROADCAST` (`PBT_APMRESUMEAUTOMATIC` / `PBT_APMRESUMESUSPEND`) in Tauri/daemon; on wake, immediately expire pending approvals, probe transport liveness, and run `Indeterminate` reconciliation (`Codex thread/read`) before draining outbox queues. |

---

## 5. M0 Contract Lab - Recorded Fixture Shapes & Replay Harness Design

Follow `t3code`'s battle-tested NDJSON replay format (`apps/server/src/orchestration-v2/testkit/fixtures/*`), where each fixture file is an ordered NDJSON transcript of:
- `{"type":"transcript_start","provider":"codex|claude|acp","cli_version":"...","scenario":"..."}`
- `{"type":"expect_outbound","label":"...","frame":{...}}` - asserts exact JSON shape the Rust driver wrote to stdin
- `{"type":"emit_inbound","label":"...","frame":{...}}` - feeds exact recorded stdout JSON line into the Rust driver
- `{"type":"inject_fault","fault":"crash_mid_turn|drop_pipe|os_sleep|duplicate_frame|reorder_control_response|stale_approval_click"}` - drives chaos gates `G1`–`G4`
- `{"type":"runtime_exit","exit_code":0,"stderr_tail":"..."}`

### Required M0 Fixture Suite (`crates/acr-drivers/tests/fixtures/`)

| Fixture File | Gates Covered | Exact Recorded Wire Sequence to Include |
|---|---|---|
| `codex_0.167_handshake_and_approval.ndjson` | `G2`, `G4`, `G10` | `initialize` → result → `initialized` → unsolicited `remoteControl/status/changed` + `configWarning` → `account/rateLimits/read` → `thread/start` → `turn/start` (`startedAt: null`) → `turn/started` (`startedAt: 1790297006`) → `item/started(fileChange)` → `item/fileChange/requestApproval(id:0)` → outbound `{"id":0,"result":{"decision":"accept"}}` → `serverRequest/resolved(requestId:0)` → `item/completed(fileChange)` → `turn/completed`. |
| `codex_0.167_collab_subagent_direct_chat.ndjson` | `G4` | Parent `item/started(collabAgentToolCall, tool:"spawnAgent", receiverThreadIds:["child-1"])` → `thread/started(id:"child-1", parentThreadId:"root-1")` → `item/commandExecution/requestApproval` on `threadId:"child-1"` → direct `turn/steer` to `threadId:"child-1"` with matching & stale `expectedTurnId` (verifying clean rejection on stale ID). |
| `codex_0.167_interrupt_and_crash_reconcile.ndjson` | `G1`, `G3` | `turn/start` → `item/started(commandExecution)` → `inject_fault(crash_mid_turn)` → restart with incremented `daemon_epoch` + `conn_gen` → stale approval rejected (`G2`) → `thread/read(includeTurns:true)` reconciles into `Indeterminate` (never blind-retrying!) until explicit user decision. |
| `claude_2.1.330_init_oracle_and_control_reorder.ndjson` | `G7`, `G10` | Outbound `control_request(initialize)` + `get_usage` + `set_model` + `interrupt` → inbound `control_response` returned **out of order** → Turn 1 `system:init` containing undeclared `mcp_servers` entry → verify Oracle aborts process immediately before Turn 1 executes. |
| `claude_2.1.330_background_subagent_and_rate_limit.ndjson` | `G3`, `G4` | Outbound `user(uuid:"u1")` → `command_lifecycle(queued → started)` → `system:init` → `stream_event` with `parent_tool_use_id` arriving **before** `system:task_started` (verifying orphan buffering!) → `system:task_started(is_backgrounded:true)` → `result(success)` → post-turn `system:task_progress` → `system:task_notification(completed)` → autonomous wake (`system:init` → `result`) → `system:api_retry(429)` + `rate_limit_event` + blocked `assistant.api_error_params.rate_limit_info` transitioning Axis 5 `AuthState` to `RateLimited`. |
| `agy_1.5.15_acp_permission_steer_and_detached_wake.ndjson` | `G2`, `G3`, `G4` | `initialize` (camelCase + snake_case + `_meta.antigravity.systemPrompt.append`) → `session/new` → `available_commands_update` + `usage_update` → `session/prompt` → `session/request_permission(Run mcp_acr_world_board_post?)` → mid-turn steer via second `session/prompt` → `session/cancel` waiting on dispatch permit → detached background wake ending on `usage_update` with no `session/prompt` response. |
| `schema_drift_unknown_version.ndjson` | `G10` | Unrecognized `claude_code_version: "9.9.9"` or mutated Codex `initialize` shape → verify driver fails closed into read-only/refused mode without crashing or guessing. |

### Chat capture and reconciliation

The dispatch worker consumes the bounded display lanes across its session lifetime using the same epoch, seat, connection and generation checks as control events. Completion snapshots have their own bounded queue. Codex uses completed assistant items and complete terminal item lists when provided. Claude uses assistant text blocks and successful result text when no lead assistant frame supplied text. ACP and BYOK stream text through the delta lane. Overflow in a display lane or bounded pre-ack buffer marks potentially incomplete entries as truncated. A complete turn snapshot replaces provisional deltas.

Schema migration 7 gives chat entries a shared SQLite sequence and records content in the existing messages and tool calls tables. Prompt history is saved with operation admission. Streaming writes are batched by the dispatch worker at a 100 ms interval, then flushed on settlement. A prior-epoch stream without a terminal status is recovered as indeterminate and truncated. Lead, child and pod threads have distinct keys. History and live tool details are redacted for Companion, and diff summaries contain counts without file paths or patch content.

## BE2 runtime and trust review

- The user Stop request is recorded with the active turn fence and sets the existing stopped flag in the same transaction. The next user prompt, steer, or native command clears the flag. Explicit sleep remains independent.
- Relocation checks station kind, ownership and occupancy in the same write transaction. A station can be shared or assigned to the destination project. Moving a seat with live or uncertain work fails with `CONFLICT`. A cross-project `summary_fork` archives the prior seat in its project and starts a fresh seat with a short operational summary in its chat. `summon_new` leaves the source running. Both start with manual approval and inherit the destination project’s reviewed trust when present.
- Retirement pauses the seat and signals its supervisor. The supervisor closes the session, verifies process-tree death, expires connection-bound pending approvals, and releases the writer lease. If verification fails, retirement keeps the seat and its station held for recovery. Successful retirement settles queued operations, frees the station and keeps the original chat and ledger history.
- The review reads only known project-relative locations through pinned directory handles. It allows up to 4,096 visited nodes, 1,024 inventory rows, eight nested directory levels and 16 MiB across the review. Symlinks, reparse points, unreadable files and over-limit inventories reject. Only names, kinds and repo-relative paths leave the daemon.
- The review hash is `acr-be4:` followed by a lowercase SHA-256 digest over reviewed paths and file bytes. Trusted launches recheck the digest for the actual working directory. Claude also derives its existing hooks and MCP hash from the captured bytes and verifies its launch snapshot separately. Missing and legacy proofs launch under Untrusted settings with manual approval and a fresh session. Untrusted Codex overrides project trust for the working directory and its ancestors. Antigravity ACP exposes `PROJECT_CUSTOMIZATIONS_MAY_LOAD` because its native sandbox does not give this adapter a complete project customization isolation switch.
- Founding and repository updates reject Windows device and volume namespaces, store normalized canonical drive or UNC paths, and compare canonical paths case-insensitively on Windows.

## BE4 native harness probing

- The tested minimums and pinned versions are Codex `0.167.0-alpha.3.2`, Claude Code `2.1.330` and Antigravity `1.5.15`. For newer builds, launch requires a zero-turn protocol handshake. Qualification is keyed by the verified executable SHA-256 and its version banner. Launch retains the existing executable identity proof and records the verified version in the session row.
- Codex health reads `account/read` with refresh disabled and `model/list`. Claude health reads initialize metadata and JSON auth status. ACP health reads session config options from `session/new`. The daemon retains only plan labels from a fixed allowlist. Usage queries are reserved for desktop Stats.
- Each dashboard probe batch runs at most once per 15 seconds, returns a cached result for ordinary reads for two minutes, and runs each harness under a bounded timeout. Desktop refresh and setup calls use the daemon epoch. Companion health omits local paths and quota.
- Antigravity sends the configured model at both fresh session and resume startup using `session/set_config_option`. A rejected selection fails bootstrap with `UNSUPPORTED_MODEL`. Empty model slugs select native defaults. Migration 9 updates the three built-in presets and the matching starter seats without evidence of a prior run.
- Repository inspection uses a bounded local Git invocation with an isolated metadata snapshot, hooks and fsmonitor disabled, and network protocols disabled. The origin is reduced to its host. The current desktop dependency graph has no dialog plugin.

## Per-turn accounting

- Claude `result.total_cost_usd` is a process running total. The driver subtracts the previous reported amount for the connection generation. A lower amount starts a process baseline. A result carrying a total advances the baseline even when it carries no token usage. Models come from singleton result model usage or the verified init.
- Antigravity ACP reports token deltas in each `session/prompt` result’s `usage` object. `outputTokens` already includes `thoughtTokens`. The `usage_update` notification continues to supply context-window utilization. ACP prompt results carry no USD amount.
- Codex usage carries no USD amount. Model observations come from app-server thread or turn data. Usage samples retain the requested model independently.

## Native reporting and transcript reads

- Desktop Stats caches each harness read for 30 minutes and can explicitly Refresh after 30 seconds. Native turn quota updates come from provider-pushed events. Startup, health probes, and Companion never issue a usage query. Migration 22 removes stale `openai-codex` rows whose bucket starts with `by_id:`. Current CLI reports can recreate distinct buckets.

- Codex provider reporting verifies an account with `account/read` and `refreshToken: false` before calling `account/usage/read` and `account/rateLimits/read`. The reader forwards bounded daily buckets and lifetime tokens, along with normalized windows. The transcript reader initializes app-server and calls `thread/read` with `includeTurns: true`. It verifies the returned thread and turn.
- Claude provider reporting checks `auth status --json` before issuing `control_request get_usage`. The response allowlist is numeric session totals, per-model usage, and rate windows. Account data, behavior recommendations, and `fix.messages` stay inside the driver. Transcripts are read from UUID-named session logs under the CLI's projects folder. The reader pins the folder and file handles, rejects symlinks and reparse points, and scans under byte and line limits.
- Antigravity provider reporting runs `agy usage --json` after the ACP probe confirms a signed-in account. It reports quota windows. When account proof is unavailable, the result carries `ACCOUNT_NOT_VERIFIED`. ACP `session/load` may replay commands. The transcript reader uses app-captured records until an adapter can prove read-only replay.
- Native transcript reads use recorded seat, connection, and session provenance. The requested session ID must pass UUID validation before filesystem access. Results are redacted in memory. The daemon stores no additional transcript data and exposes the read through desktop IPC.


### BE7 peer delivery and permissions

`world_message_agent` accepts `to_seat_id`, `message`, and `mode` (`notify`, `ask`, `handoff`, or `answer`). The daemon derives lineage from the sender's active fenced operation. It ignores legacy `root_id` arguments. The daemon refuses cross-project messages. Same-project messages and mentions are queued durably and sent as quoted peer data. A successful tool response acknowledges the queue write with `{ delivered: false, deliveryPostId, toSeatId, mode, wakeStatus: 'pending' }`. Full inboxes yield `{ result: 'inbox full, try again later' }`.

The inbox limits pending items to 500 per seat, text to 4000 characters per item, and deliveries to 10 items and 6000 characters. Pending items can join a live turn, wake their target, or prefix its next turn. Live steers use the current daemon epoch, connection generation and vendor turn ID. A steer with an unknown outcome is settled without retry. A definite steer rejection returns the item to the pending queue with steering disabled. The item can wake its target after the active turn settles. Board reads atomically mark returned pending posts read for that seat.

A project token bucket refills continuously and spends at send time. Its credit and refill timestamp survive daemon restarts. Starting and steering use the target's existing approval and workspace constraints. The drivers share the exact verified-server allowlist for the six existing room tools and `board_read`, `board_post`, `board_claim_task`, `board_update_task`, `board_pin_artifact`, and `world_message_agent`. The daemon checks project, autonomy, seat role, board, and artifact policy at call time.

## BE9A offline protocol observations

- Codex app-server 0.167.0-alpha.3.2 accepted a single inline projects override. With workspace-write, untrusted ancestors produced a disabled project layer and had no project model or effective MCP server. Exact-folder trusted mode loaded both. Neither probe created a user config. config/read with includeLayers is the runtime oracle. Missing or unsafe provenance rejects with CODEX_PROJECT_CONFIG_ACTIVE before turn/start.
- Codex experimentalFeature/list advertised hooks as stable and showed it disabled under features.hooks=false. The installed build did not advertise default_mode_request_user_input. item/tool/requestUserInput is normalized as a question and its autoResolutionMs supplies an optional deadline.
- Claude Code 2.1.330 offers the stdio permission prompt path. AskUserQuestion is a user-input request in each permission mode. The isolated profile uses empty settings sources. Trusted seats use native user, project, and local settings sources alongside the owner-only snapshot.
- Antigravity 1.5.23 agy acp --help and initialize advertised tool permissions, session methods and prompt capabilities, without a native question capability. A question-shaped session/request_permission becomes a question card whose selection is sent as an opaque ACP option ID. Generic fallback uses world_ask_user.
- Native probes initialized clients and read config or features in temporary homes without login or model turns. Codex documents AGENTS.md discovery before work. The Antigravity initialization did not expose GEMINI.md provenance.

Claude references [project settings isolation](https://platform.claude.com/cookbook/claude-agent-sdk-scheduled-repository-reviewer-scheduled-repository-reviewer) and [user input](https://code.claude.com/docs/en/agent-sdk/user-input). Codex references [configuration layers](https://github.com/openai/codex/blob/main/codex-rs/config/src/loader/README.md) and [AGENTS.md discovery](https://learn.chatgpt.com/docs/agent-configuration/agents-md). ACP reference [tool calls](https://agentclientprotocol.com/protocol/v1/tool-calls).

### BE9B offline CLI probes

Temporary configuration homes, no login, and no model turn were used for these observations.

- Codex 0.167.0-alpha.3.2 generated v2 schemas with `approvalPolicy` and `approvalsReviewer` in both thread and turn startup requests. The reviewer enum includes `user` and `auto_review`. The steer schema requires `expectedTurnId`. An initialized thread without an active turn returned JSON-RPC `-32600` with `no active turn to steer`. The Windows readiness request returned `notConfigured`, and `thread/start` returned `sandbox.type: "readOnly"` after requesting workspace-write. A Smart thread also returned `approvalPolicy: "on-request"` and `approvalsReviewer: "auto_review"`. Its notification schema reports completed automatic reviews on `item/autoApprovalReview/completed`.
- Claude Code 2.1.330 initialized with `--permission-mode auto --permission-prompt-tool stdio` and reported `current_permission_mode: "auto"`. The model inventory reports `supportsAutoMode`. The CLI accepted `--setting-sources user,project,local` with the snapshot and exposed fixture MCP servers with `user` and `project` scopes. The isolated launch returned neither fixture MCP server. Offline `get_settings` showed the user hook and both the project and snapshot settings. `get_context_usage` with `detail: "summary"` listed the user and project `CLAUDE.md` and project `CLAUDE.local.md` without a model turn. The isolated profile listed no memory files.
- Antigravity 1.5.23 `agy acp --help` reported `--include-default-customizations` and `--sandbox`. The stdio session advertised `auto` in `modes.availableModes` and acknowledged a `session/set_mode` request with `modeId: "auto"` in the temporary home. Project settings isolation was unverified.

Quota utilization remains a measurement. The inbox gate uses an applicable CLI limit status, ignores overage or active credit usage, and applies model-scoped limits to the reported model.

### BE9C Claude offline launch check

Claude Code 2.1.330 was initialized in temporary configuration homes without login or a model turn. The changed-project profile replaces `--setting-sources user,project,local` with `--setting-sources user --add-dir <canonical seat cwd>` and sets `CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD=1` for that child. The owner-only snapshot supplies the application MCP config. Workspace settings and servers are excluded from the snapshot. The CLI retained user hooks and MCP, including when user settings approved all project MCP servers. The `--strict-mcp-config` variant suppressed user MCP too.

Offline `get_context_usage` with `detail: "summary"` reported the root and .claude project CLAUDE.md and project rules with the same-directory add-dir. CLAUDE.local.md was unloaded. The isolated launch checks `get_settings` for effective hooks, permissions and their sources, and `mcp_status` for user and app server provenance before dispatch. Missing or unsafe provenance returns `CODEX_PROJECT_CONFIG_ACTIVE`.

With native sources enabled, Claude reported a project MCP server copied into the owner-only snapshot as dynamic, even when its native project config also declared it. The trusted launch checks the captured workspace files against the accepted per-file hashes before copying them. It accepts dynamic server names from that reviewed snapshot and keeps the existing native scope checks.

## BE10A offline CLI observations

| CLI | Native method | Restores files | Reachable through the wrapper | Follow-up for an undo feature |
| --- | --- | --- | --- | --- |
| Codex 0.167.0-alpha.3.2 | `thread/turns/list` followed by `thread/revert { threadId, beforeTurnId }` | No | Yes, `codex:revert` | Would need separate file checkpointing |
| Claude Code 2.1.330 | Stream-JSON `rewind_files { user_message_id, dry_run }` with `CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING=1` | Yes, verified after resume with a seeded checkpoint | No | Enable checkpoints, persist native user message IDs, and authorize the workspace restore |
| Antigravity 1.5.23 | Terminal `/rewind` | Yes, terminal | No | Would need an ACP method or separate file checkpointing |

Codex's generated schema describes a persisted conversation rewind. The installed schema uses `beforeTurnId`, and `thread/rollback` is absent. Its app-server initialize reply contains no slash-command catalog. Antigravity required authentication for `session/new`, so the picker reports the current model's effort values and leaves the other entries empty unless the CLI supplies levels per model.

Claude advertises `usage` under `commands` in initialize. The wrapper treats it as terminal-only. Claude's CLI rejected `--enable-file-checkpointing`. With the environment flag, a made-up ID returned `{"canRewind":false,"error":"No file checkpoint found for this message."}`. With a correctly named synthetic backup and its recorded parent directory, a fresh `--resume` process found the checkpoint. The dry run listed one file and one insertion and deletion. The live control response was `{"canRewind":true,"skippedLinks":0}`, and the temporary file returned to its original contents. No model turn was sent.

## Prompt attachment envelopes

Codex uses `{ "type": "localImage", "path": "..." }` when its model advertises image input. The pinned Codex input schema has no native audio item. Claude stream-json uses `image` or `document` blocks with `source: { type: "base64", media_type, data }`. Unsupported files and files exceeding the bounded native frame budget use the path handover. ACP selects `image`, `audio`, embedded `resource` or `resource_link` using the negotiated prompt capabilities. The adapters retain their existing launch policy and fence checks.

Path lines have the form `Attachment: <name>, <mime>, <path>`. Paths point to read-only copies in the daemon's private run storage. History retains display metadata and the transcript export carries names. Attachments target the selected CLI. Peer messages contain the original text.

Migration 0025 adds ordinary newest-first indexes. Search scans existing chat, turn activity, whiteboard, quest and inbox rows. Migration 0026 adds attachment blob metadata and per-operation references.


## Project quest execution and file mentions

Migration 0027 stores open and historical quest runs in SQLite. The admission transaction writes each prompt and advances its run together. A stop and a new admission therefore have a defined order even when they race. Stops leave admitted prompts in their normal lifecycle. Starting a new daemon epoch marks older running quests interrupted. A run succeeds at admission of its last step.

Project Talk uses a durable coordinator operation and correlates direct inbox wakes with the originating post. The runner waits for that operation and any turns the post wakes. Inbox delivery into an existing turn leaves that turn's original ownership in place. Quest input substitution operates on the prompt text, with Project Talk mention routing determined from the saved template before substitutions. A queued prompt that steers into an existing turn carries that operation's ID for wait tracking.

Codex sends file mentions within its text input on start and steer. It preserves the typed `@path` and appends the JSON-encoded paths on the `Workspace paths:` line. ACP resource links encode a Windows UNC folder as `file://server/share/...`. Search retains up to 400 candidates per fuzzy tier before consulting the filesystem.

### BE12 offline evidence

Codex schema generation used `codex app-server generate-json-schema --out <temporary-directory> --experimental` on 0.167.0-alpha.3.2. Claude 2.1.330's `--help` exposed the stream-json replay and fork options; the executable exposed `set_permission_mode`, `rewind_files`, `user_message_id`, `skippedLinks`, `--rewind-files` and `--resume-session-at`. Claude accepted the combined resume and fork flags and reported a missing conversation for the synthetic session ID. An isolated Antigravity 1.5.23 ACP v1 handshake succeeded, then `session/new` returned `-32000 Authentication required`. No login, model turn, or provider terminal interaction was used.

Working-tree commands run against scratch Git metadata, with `--no-pager --no-optional-locks --literal-pathspecs`, and diff disables external diff and text conversion. New untracked text patches are assembled from bounded no-follow reads. Per-turn diff assembly uses `similar` for three lines of context when a CLI provides old and new text. The lockfile did not contain a line-diff crate. Unified patches are capped at 256 KiB per file and 2 MiB per turn.

## Keep-awake and quest visibility

Keep-awake counts live dispatching, accepted, and cancelling operations. Queued work uses the dispatcher's readiness query, including the cleanup it performs for stale claims and ended indeterminate operations. The quota hold applies to queued user prompts.

When starting a quest, an authenticated seat-scoped Companion device gets `{ code: "NOT_FOUND", message: "Quest not found" }` for a quest with an unavailable or out-of-scope target. Target visibility is checked against the live grant before validating inputs. Project Talk mentions use that same grant.

## Project approval mode

Schema migration 0030 adds nullable `projects.default_approval_mode` with a CHECK for the four approval modes. Upgrades use the existing WAL-aware backup and numbered migration path.

A project approval change holds the project policy lock and commits the saved mode, policy revision and seat changes in one SQLite write transaction. After commit, the daemon uses the same fenced live path as an individual seat change. When the driver cannot enforce a Full Control downgrade on its running session, the existing policy interruption stops that turn. A client disconnect leaves application to live sessions running.
