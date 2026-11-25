-- Agent Connect: Re:Code — Initial Authoritative SQLite WAL Schema (v1)
-- Single serialized Rust writer task with PRAGMA journal_mode = WAL & synchronous = FULL.
-- Safe integer bound: all counters & sizes obey 0 <= val <= 9007199254740991 (2^53 - 1).
-- Canonical ordering: integer UTC epoch milliseconds (`*_ms`) back all ORDER BY / MAX / expiry queries.

PRAGMA foreign_keys = ON;
PRAGMA recursive_triggers = ON;

CREATE TABLE IF NOT EXISTS daemon_meta (
    key TEXT PRIMARY KEY NOT NULL,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0)
);

-- 1. World & Topology
CREATE TABLE IF NOT EXISTS town_tiles (
    gx INTEGER NOT NULL,
    gz INTEGER NOT NULL,
    tile_kind TEXT NOT NULL,
    variant TEXT,
    PRIMARY KEY (gx, gz)
);

CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    repo_path TEXT,
    repo_trust_hash TEXT,
    accent_color TEXT NOT NULL,
    shape_glyph TEXT NOT NULL,
    collaboration_mode TEXT NOT NULL DEFAULT 'guild_swarm'
        CHECK (collaboration_mode IN ('guild_swarm', 'native_team', 'hybrid_isolated')),
    allow_multiple_seats_per_family INTEGER NOT NULL DEFAULT 0
        CHECK (allow_multiple_seats_per_family IN (0, 1)),
    coordinator_seat_id TEXT,
    policy_revision INTEGER NOT NULL DEFAULT 1
        CHECK (policy_revision >= 1 AND policy_revision <= 9007199254740991),
    whiteboard_object_id TEXT,
    orphaned_at TEXT,
    created_at TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0)
);

CREATE TABLE IF NOT EXISTS town_objects (
    id TEXT PRIMARY KEY NOT NULL,
    kind TEXT NOT NULL
        CHECK (kind IN ('coding_desk', 'browser_bay', 'drawing_corner', 'research_nook', 'guild_whiteboard', 'quest_bell', 'decor')),
    asset_id TEXT NOT NULL,
    gx INTEGER NOT NULL,
    gz INTEGER NOT NULL,
    rot INTEGER NOT NULL DEFAULT 0 CHECK (rot >= 0 AND rot <= 3),
    project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
    metadata_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(metadata_json) AND json_type(metadata_json) = 'object')
);

-- 2. Seats, Sessions & Out-of-Repo Worktrees
CREATE TABLE IF NOT EXISTS agent_presets (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    harness TEXT NOT NULL CHECK (harness IN ('codex', 'claude_code', 'acp', 'byok')),
    canonical_model_family TEXT NOT NULL,
    model_slug TEXT NOT NULL,
    default_approval_mode TEXT NOT NULL DEFAULT 'manual'
        CHECK (default_approval_mode IN ('manual', 'auto_workspace', 'full_control')),
    default_autonomy_mode TEXT NOT NULL DEFAULT 'work_focused'
        CHECK (default_autonomy_mode IN ('living', 'work_focused', 'silent')),
    character_skin_id TEXT NOT NULL,
    system_prompt_override TEXT
);

CREATE TABLE IF NOT EXISTS seat_instances (
    seat_id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
    preset_id TEXT NOT NULL REFERENCES agent_presets(id) ON DELETE RESTRICT,
    display_name TEXT NOT NULL,
    harness TEXT NOT NULL CHECK (harness IN ('codex', 'claude_code', 'acp', 'byok')),
    canonical_model_family TEXT NOT NULL,
    model_slug TEXT NOT NULL,
    seat_role TEXT NOT NULL DEFAULT 'lead' CHECK (seat_role IN ('lead', 'worker')),
    lifecycle_state TEXT NOT NULL DEFAULT 'active' CHECK (lifecycle_state IN ('active', 'retired')),
    role_monogram TEXT,
    seat_object_id TEXT REFERENCES town_objects(id) ON DELETE SET NULL,
    approval_mode TEXT NOT NULL DEFAULT 'manual'
        CHECK (approval_mode IN ('manual', 'auto_workspace', 'full_control')),
    autonomy_mode TEXT NOT NULL DEFAULT 'work_focused'
        CHECK (autonomy_mode IN ('living', 'work_focused', 'silent')),
    trust_profile TEXT NOT NULL DEFAULT 'untrusted'
        CHECK (trust_profile IN ('untrusted', 'user_trusted')),
    keep_warm INTEGER NOT NULL DEFAULT 0 CHECK (keep_warm IN (0, 1)),
    user_paused INTEGER NOT NULL DEFAULT 0 CHECK (user_paused IN (0, 1))
);

-- Enforce default invariant: at most 1 ACTIVE Lead per (project_id, canonical_model_family) (P1-10)
CREATE UNIQUE INDEX IF NOT EXISTS idx_unique_active_lead_per_family_project
    ON seat_instances (project_id, canonical_model_family)
    WHERE seat_role = 'lead' AND lifecycle_state = 'active';

-- Enforce worker opt-in and max 3 active seats per family per project on INSERT and UPDATE (P1-10, F11)
CREATE TRIGGER IF NOT EXISTS trg_seat_worker_opt_in_and_cap
BEFORE INSERT ON seat_instances
WHEN NEW.lifecycle_state = 'active'
BEGIN
    SELECT CASE
        WHEN NEW.seat_role = 'worker' AND (
            SELECT allow_multiple_seats_per_family FROM projects WHERE id = NEW.project_id
        ) = 0
        THEN RAISE(ABORT, 'worker seats require project allow_multiple_seats_per_family = 1')
    END;
    SELECT CASE
        WHEN (
            SELECT COUNT(*) FROM seat_instances
            WHERE project_id = NEW.project_id
              AND canonical_model_family = NEW.canonical_model_family
              AND lifecycle_state = 'active'
        ) >= 3
        THEN RAISE(ABORT, 'maximum 3 active seats per model family per project exceeded')
    END;
END;

CREATE TRIGGER IF NOT EXISTS trg_seat_worker_opt_in_and_cap_update
BEFORE UPDATE OF project_id, canonical_model_family, seat_role, lifecycle_state ON seat_instances
WHEN NEW.lifecycle_state = 'active'
BEGIN
    SELECT CASE
        WHEN NEW.seat_role = 'worker' AND (
            SELECT allow_multiple_seats_per_family FROM projects WHERE id = NEW.project_id
        ) = 0
        THEN RAISE(ABORT, 'worker seats require project allow_multiple_seats_per_family = 1')
    END;
    SELECT CASE
        WHEN (
            SELECT COUNT(*) FROM seat_instances
            WHERE project_id = NEW.project_id
              AND canonical_model_family = NEW.canonical_model_family
              AND lifecycle_state = 'active'
              AND seat_id != NEW.seat_id
        ) >= 3
        THEN RAISE(ABORT, 'maximum 3 active seats per model family per project exceeded')
    END;
END;

-- Enforce project coordinator_seat_id and whiteboard_object_id belong to the SAME project (P1-10)
CREATE TRIGGER IF NOT EXISTS trg_projects_topology_integrity_update
BEFORE UPDATE OF coordinator_seat_id, whiteboard_object_id ON projects
BEGIN
    SELECT CASE
        WHEN NEW.coordinator_seat_id IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM seat_instances
            WHERE seat_id = NEW.coordinator_seat_id
              AND project_id = NEW.id
              AND lifecycle_state = 'active'
        )
        THEN RAISE(ABORT, 'coordinator_seat_id must reference an active seat in the same project')
    END;
    SELECT CASE
        WHEN NEW.whiteboard_object_id IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM town_objects
            WHERE id = NEW.whiteboard_object_id
              AND project_id = NEW.id
              AND kind = 'guild_whiteboard'
        )
        THEN RAISE(ABORT, 'whiteboard_object_id must reference a guild_whiteboard in the same project')
    END;
END;

CREATE TABLE IF NOT EXISTS harness_sessions (
    connection_id TEXT PRIMARY KEY NOT NULL,
    seat_id TEXT NOT NULL REFERENCES seat_instances(seat_id) ON DELETE CASCADE,
    harness TEXT NOT NULL CHECK (harness IN ('codex', 'claude_code', 'acp', 'byok')),
    cli_version TEXT NOT NULL,
    schema_hash TEXT NOT NULL,
    harness_session_id TEXT,
    canonical_cwd TEXT NOT NULL,
    trust_profile TEXT NOT NULL CHECK (trust_profile IN ('untrusted', 'user_trusted')),
    trust_settings_hash TEXT,
    daemon_epoch INTEGER NOT NULL CHECK (daemon_epoch >= 1 AND daemon_epoch <= 9007199254740991),
    conn_gen INTEGER NOT NULL CHECK (conn_gen >= 1 AND conn_gen <= 9007199254740991),
    created_at TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
    UNIQUE (seat_id, daemon_epoch, conn_gen)
);

CREATE TABLE IF NOT EXISTS worktree_bindings (
    seat_id TEXT PRIMARY KEY NOT NULL REFERENCES seat_instances(seat_id) ON DELETE CASCADE,
    repo_common_dir TEXT NOT NULL,
    worktree_path TEXT NOT NULL UNIQUE,
    branch_ref TEXT NOT NULL,
    base_oid TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('active', 'quarantined', 'orphaned', 'removing')),
    lease_holder_connection_id TEXT REFERENCES harness_sessions(connection_id) ON DELETE SET NULL,
    writer_lease_epoch INTEGER NOT NULL DEFAULT 0
        CHECK (writer_lease_epoch >= 0 AND writer_lease_epoch <= 9007199254740991),
    process_tree_id TEXT,
    process_tree_verified_dead INTEGER NOT NULL DEFAULT 1
        CHECK (process_tree_verified_dead IN (0, 1)),
    released_at TEXT
);

-- Enforce §5.1 / B2 invariant: writer lease cannot clear, reassign, or delete holder
-- until OLD.process_tree_verified_dead = 1 (two-step verified termination before release).
CREATE TRIGGER IF NOT EXISTS trg_worktree_lease_release_guard
BEFORE UPDATE OF lease_holder_connection_id, released_at ON worktree_bindings
WHEN OLD.lease_holder_connection_id IS NOT NULL
  AND (
      NEW.lease_holder_connection_id IS NULL
      OR NEW.lease_holder_connection_id != OLD.lease_holder_connection_id
  )
  AND OLD.process_tree_verified_dead = 0
BEGIN
    SELECT RAISE(ABORT, 'cannot release or reassign worktree writer lease before OS-verified process tree termination');
END;

CREATE TRIGGER IF NOT EXISTS trg_worktree_lease_delete_guard
BEFORE DELETE ON worktree_bindings
WHEN OLD.lease_holder_connection_id IS NOT NULL
  AND OLD.process_tree_verified_dead = 0
BEGIN
    SELECT RAISE(ABORT, 'cannot delete active worktree writer lease before OS-verified process tree termination');
END;

-- 3. Causal Roots, Event Log, Operations, Approvals, Messages, Outbox & Command Cache
CREATE TABLE IF NOT EXISTS causal_roots (
    root_id TEXT PRIMARY KEY NOT NULL,
    max_wakes INTEGER NOT NULL DEFAULT 6 CHECK (max_wakes >= 0 AND max_wakes <= 100),
    wakes_used INTEGER NOT NULL DEFAULT 0 CHECK (wakes_used >= 0 AND wakes_used <= max_wakes),
    created_at TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0)
);

CREATE TABLE IF NOT EXISTS wake_debounce_slots (
    target_seat_id TEXT PRIMARY KEY NOT NULL REFERENCES seat_instances(seat_id) ON DELETE CASCADE,
    root_id TEXT NOT NULL REFERENCES causal_roots(root_id) ON DELETE CASCADE,
    coalesce_until_ms INTEGER NOT NULL CHECK (coalesce_until_ms >= 0),
    pending_count INTEGER NOT NULL DEFAULT 1 CHECK (pending_count >= 1)
);

CREATE TABLE IF NOT EXISTS agent_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    seat_id TEXT NOT NULL REFERENCES seat_instances(seat_id) ON DELETE CASCADE,
    connection_id TEXT NOT NULL,
    daemon_epoch INTEGER NOT NULL CHECK (daemon_epoch >= 1 AND daemon_epoch <= 9007199254740991),
    conn_gen INTEGER NOT NULL CHECK (conn_gen >= 0 AND conn_gen <= 9007199254740991),
    turn_id TEXT,
    raw_payload_zstd BLOB,
    normalized_kind TEXT NOT NULL,
    payload_json TEXT NOT NULL CHECK (json_valid(payload_json) AND json_type(payload_json) = 'object'),
    created_at TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0)
);

CREATE INDEX IF NOT EXISTS idx_agent_events_seat_seq ON agent_events (seat_id, seq);

CREATE TABLE IF NOT EXISTS operations (
    op_id TEXT PRIMARY KEY NOT NULL,
    seat_id TEXT NOT NULL REFERENCES seat_instances(seat_id) ON DELETE CASCADE,
    principal_id TEXT NOT NULL,
    client_request_id TEXT NOT NULL,
    request_digest TEXT NOT NULL,
    root_causal_id TEXT NOT NULL REFERENCES causal_roots(root_id) ON DELETE RESTRICT,
    target_thread_key TEXT NOT NULL DEFAULT 'lead',
    kind TEXT NOT NULL CHECK (kind IN (
        'user_prompt', 'slash_command', 'agent_wake', 'project_talk',
        'subagent_direct_turn', 'subagent_relay_steer', 'pty_handoff'
    )),
    state TEXT NOT NULL CHECK (state IN (
        'queued', 'dispatching', 'accepted', 'cancelling',
        'indeterminate', 'completed', 'failed', 'interrupted'
    )),
    connection_id TEXT REFERENCES harness_sessions(connection_id) ON DELETE SET NULL,
    conn_gen INTEGER CHECK (conn_gen IS NULL OR (conn_gen >= 0 AND conn_gen <= 9007199254740991)),
    harness_session_id TEXT,
    harness_turn_id TEXT,
    daemon_epoch INTEGER NOT NULL CHECK (daemon_epoch >= 1 AND daemon_epoch <= 9007199254740991),
    input_ref TEXT,
    created_at TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
    terminal_at TEXT,
    terminal_at_ms INTEGER,
    UNIQUE (principal_id, client_request_id)
);

-- Enforce B2 invariant: multiple prompts may be 'queued', while at most 1 active execution
-- or indeterminate hold may own a (seat_id, target_thread_key) operation slot at once.
CREATE UNIQUE INDEX IF NOT EXISTS idx_unique_live_operation_per_seat_thread
    ON operations (seat_id, target_thread_key)
    WHERE state IN ('dispatching', 'accepted', 'cancelling', 'indeterminate');

-- Index for startup crash/sleep reconciliation (P1-10)
CREATE INDEX IF NOT EXISTS idx_operations_reconcile ON operations (daemon_epoch, state);

CREATE TABLE IF NOT EXISTS approvals (
    approval_id TEXT PRIMARY KEY NOT NULL,
    connection_id TEXT NOT NULL REFERENCES harness_sessions(connection_id) ON DELETE CASCADE,
    seat_id TEXT NOT NULL REFERENCES seat_instances(seat_id) ON DELETE CASCADE,
    child_id TEXT,
    daemon_epoch INTEGER NOT NULL CHECK (daemon_epoch >= 1 AND daemon_epoch <= 9007199254740991),
    conn_gen INTEGER NOT NULL CHECK (conn_gen >= 1 AND conn_gen <= 9007199254740991),
    native_request_id_kind TEXT NOT NULL CHECK (native_request_id_kind IN ('int', 'str')),
    native_request_id_value TEXT NOT NULL,
    thread_id TEXT,
    turn_id TEXT,
    item_id TEXT,
    title TEXT NOT NULL,
    request_payload_json TEXT NOT NULL CHECK (json_valid(request_payload_json)),
    canonical_payload TEXT NOT NULL,
    payload_byte_len INTEGER NOT NULL CHECK (payload_byte_len >= 0),
    canonical_action_digest TEXT NOT NULL,
    cwd TEXT,
    risk_class TEXT NOT NULL CHECK (risk_class IN ('low', 'medium', 'high')),
    allowed_choices_json TEXT NOT NULL CHECK (json_valid(allowed_choices_json)),
    decision_state TEXT NOT NULL DEFAULT 'pending'
        CHECK (decision_state IN ('pending', 'decided', 'expired')),
    delivery_state TEXT NOT NULL DEFAULT 'not_sent'
        CHECK (delivery_state IN ('not_sent', 'dispatched_to_driver', 'acked_by_vendor', 'delivery_failed')),
    vendor_resolution TEXT NOT NULL DEFAULT 'open'
        CHECK (vendor_resolution IN ('open', 'resolved_by_vendor', 'cancelled')),
    chosen TEXT,
    decided_by TEXT,
    created_at TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
    expires_at TEXT NOT NULL,
    expires_at_ms INTEGER NOT NULL CHECK (expires_at_ms >= 0),
    -- Connection-scoped lossless native request uniqueness (P0-3)
    UNIQUE (connection_id, native_request_id_kind, native_request_id_value)
);

CREATE INDEX IF NOT EXISTS idx_approvals_pending_seat
    ON approvals (seat_id, decision_state, expires_at_ms);

CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY NOT NULL,
    seat_id TEXT NOT NULL REFERENCES seat_instances(seat_id) ON DELETE CASCADE,
    turn_id TEXT,
    seq INTEGER NOT NULL CHECK (seq >= 0),
    process_epoch INTEGER NOT NULL CHECK (process_epoch >= 1),
    cli_version TEXT NOT NULL,
    role TEXT NOT NULL,
    content_md TEXT NOT NULL,
    mentions_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(mentions_json)),
    created_at TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0)
);

CREATE TABLE IF NOT EXISTS tool_calls (
    tool_call_id TEXT PRIMARY KEY NOT NULL,
    seat_id TEXT NOT NULL REFERENCES seat_instances(seat_id) ON DELETE CASCADE,
    turn_id TEXT,
    parent_tool_use_id TEXT,
    tool_name TEXT NOT NULL,
    status TEXT NOT NULL,
    input_json TEXT NOT NULL CHECK (json_valid(input_json)),
    output_summary TEXT,
    started_at TEXT NOT NULL,
    started_at_ms INTEGER NOT NULL CHECK (started_at_ms >= 0),
    completed_at TEXT,
    completed_at_ms INTEGER
);

CREATE TABLE IF NOT EXISTS outbox_deliveries (
    delivery_id TEXT PRIMARY KEY NOT NULL,
    idempotency_key TEXT NOT NULL UNIQUE,
    root_id TEXT NOT NULL REFERENCES causal_roots(root_id) ON DELETE RESTRICT,
    parent_delivery_id TEXT REFERENCES outbox_deliveries(delivery_id) ON DELETE SET NULL,
    branch_ancestors_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(branch_ancestors_json)),
    from_seat_id TEXT NOT NULL REFERENCES seat_instances(seat_id) ON DELETE CASCADE,
    to_seat_id TEXT NOT NULL REFERENCES seat_instances(seat_id) ON DELETE CASCADE,
    effect_kind TEXT NOT NULL CHECK (effect_kind IN ('notify', 'ask', 'handoff')),
    payload_json TEXT NOT NULL CHECK (json_valid(payload_json) AND json_type(payload_json) = 'object'),
    policy_revision INTEGER NOT NULL CHECK (policy_revision >= 1),
    status TEXT NOT NULL CHECK (status IN ('pending', 'delivered', 'acked', 'expired')),
    created_at TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
    expires_at TEXT NOT NULL,
    expires_at_ms INTEGER NOT NULL CHECK (expires_at_ms >= 0)
);

CREATE INDEX IF NOT EXISTS idx_outbox_status_expiry ON outbox_deliveries (status, expires_at_ms);

CREATE TABLE IF NOT EXISTS command_catalog_cache (
    harness TEXT NOT NULL CHECK (harness IN ('codex', 'claude_code', 'acp', 'byok')),
    cli_version TEXT NOT NULL,
    canonical_cwd TEXT NOT NULL,
    settings_hash TEXT NOT NULL,
    policy_revision INTEGER NOT NULL DEFAULT 1 CHECK (policy_revision >= 1),
    catalog_revision INTEGER NOT NULL CHECK (catalog_revision >= 0),
    entries_json TEXT NOT NULL CHECK (json_valid(entries_json)),
    updated_at TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0),
    PRIMARY KEY (harness, cli_version, canonical_cwd, settings_hash)
);

-- 4. Collaboration, Whiteboards & Cross-Project Grants
CREATE TABLE IF NOT EXISTS whiteboard_posts (
    post_id TEXT PRIMARY KEY NOT NULL,
    seq INTEGER NOT NULL CHECK (seq >= 1 AND seq <= 9007199254740991),
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    channel TEXT NOT NULL CHECK (channel IN ('guild', 'native_projection')),
    source_instance_id TEXT,
    native_object_id TEXT,
    native_watermark TEXT,
    author_seat_id TEXT REFERENCES seat_instances(seat_id) ON DELETE SET NULL,
    author_label TEXT NOT NULL,
    content_md TEXT NOT NULL,
    mention_seat_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(mention_seat_ids_json)),
    root_causal_id TEXT REFERENCES causal_roots(root_id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
    UNIQUE (project_id, seq),
    -- Native projections MUST carry full deduplication keys & watermark (P1-8)
    CHECK (
        channel = 'guild' OR (
            source_instance_id IS NOT NULL
            AND native_object_id IS NOT NULL
            AND native_watermark IS NOT NULL
        )
    )
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_whiteboard_native_projection_dedup
    ON whiteboard_posts (project_id, source_instance_id, native_object_id)
    WHERE channel = 'native_projection';

CREATE INDEX IF NOT EXISTS idx_whiteboard_project_channel_seq
    ON whiteboard_posts (project_id, channel, seq);

CREATE TABLE IF NOT EXISTS whiteboard_cursors (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    seat_id TEXT NOT NULL REFERENCES seat_instances(seat_id) ON DELETE CASCADE,
    last_read_seq INTEGER NOT NULL DEFAULT 0 CHECK (last_read_seq >= 0 AND last_read_seq <= 9007199254740991),
    updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0),
    PRIMARY KEY (project_id, seat_id)
);

CREATE TABLE IF NOT EXISTS whiteboard_tasks (
    task_id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    description_md TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'todo'
        CHECK (status IN ('todo', 'in_progress', 'review', 'blocked', 'done')),
    version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1 AND version <= 9007199254740991),
    claimed_by_seat_id TEXT REFERENCES seat_instances(seat_id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
    updated_at TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0)
);

CREATE TABLE IF NOT EXISTS whiteboard_artifacts (
    artifact_id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    sha256 TEXT NOT NULL CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-fA-F]*'),
    byte_size INTEGER NOT NULL CHECK (byte_size >= 0 AND byte_size <= 9007199254740991),
    mime_type TEXT NOT NULL,
    provenance_kind TEXT NOT NULL CHECK (provenance_kind IN ('repository', 'generated')),
    source_branch TEXT,
    source_commit_sha TEXT,
    source_rel_path TEXT NOT NULL,
    blob_path TEXT NOT NULL,
    pinned_by_seat_id TEXT REFERENCES seat_instances(seat_id) ON DELETE RESTRICT,
    created_at TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
    CHECK (
        provenance_kind = 'generated' OR (
            source_branch IS NOT NULL AND source_commit_sha IS NOT NULL
        )
    )
);

-- Enforce immutability of pinned artifact content & provenance (P1-9, F10)
CREATE TRIGGER IF NOT EXISTS trg_whiteboard_artifacts_immutable
BEFORE UPDATE ON whiteboard_artifacts
BEGIN
    SELECT RAISE(ABORT, 'whiteboard_artifacts rows are content-addressed and immutable');
END;

CREATE TRIGGER IF NOT EXISTS trg_whiteboard_artifacts_no_delete
BEFORE DELETE ON whiteboard_artifacts
BEGIN
    SELECT RAISE(ABORT, 'whiteboard_artifacts rows are immutable and cannot be replaced or deleted');
END;

CREATE TABLE IF NOT EXISTS cross_project_grants (
    grant_id TEXT PRIMARY KEY NOT NULL,
    from_seat_id TEXT NOT NULL REFERENCES seat_instances(seat_id) ON DELETE CASCADE,
    to_seat_id TEXT NOT NULL REFERENCES seat_instances(seat_id) ON DELETE CASCADE,
    action TEXT NOT NULL,
    payload_digest TEXT NOT NULL,
    artifact_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(artifact_ids_json)),
    policy_revision INTEGER NOT NULL CHECK (policy_revision >= 1),
    consumed_at TEXT,
    consumed_at_ms INTEGER,
    expires_at TEXT NOT NULL,
    expires_at_ms INTEGER NOT NULL CHECK (expires_at_ms >= 0)
);

-- 5. Four Strictly Separated Measurement Ledgers (P1-11)
CREATE TABLE IF NOT EXISTS account_quotas (
    provider TEXT NOT NULL,
    account_id TEXT NOT NULL,
    limit_bucket TEXT NOT NULL,
    utilization REAL CHECK (utilization IS NULL OR (utilization >= 0.0 AND utilization <= 1.0)),
    resets_at TEXT,
    resets_at_ms INTEGER,
    source TEXT NOT NULL,
    observed_at TEXT NOT NULL,
    observed_at_ms INTEGER NOT NULL CHECK (observed_at_ms >= 0),
    confidence TEXT NOT NULL CHECK (confidence IN ('authoritative', 'estimated', 'stale', 'unavailable')),
    PRIMARY KEY (provider, account_id, limit_bucket)
);

CREATE TABLE IF NOT EXISTS usage_samples (
    id TEXT PRIMARY KEY NOT NULL,
    seat_id TEXT NOT NULL REFERENCES seat_instances(seat_id) ON DELETE CASCADE,
    harness TEXT NOT NULL CHECK (harness IN ('codex', 'claude_code', 'acp', 'byok')),
    model_slug TEXT NOT NULL,
    harness_turn_id TEXT NOT NULL,
    child_key TEXT NOT NULL DEFAULT '',
    source_frame_id TEXT NOT NULL,
    accounting_mode TEXT NOT NULL CHECK (accounting_mode IN ('delta', 'cumulative_watermark')),
    input_tokens INTEGER NOT NULL DEFAULT 0 CHECK (input_tokens >= 0 AND input_tokens <= 9007199254740991),
    output_tokens INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0 AND output_tokens <= 9007199254740991),
    cache_read_tokens INTEGER NOT NULL DEFAULT 0 CHECK (cache_read_tokens >= 0 AND cache_read_tokens <= 9007199254740991),
    cache_write_tokens INTEGER NOT NULL DEFAULT 0 CHECK (cache_write_tokens >= 0 AND cache_write_tokens <= 9007199254740991),
    estimated_cost_usd REAL CHECK (estimated_cost_usd IS NULL OR estimated_cost_usd >= 0.0),
    observed_at TEXT NOT NULL,
    observed_at_ms INTEGER NOT NULL CHECK (observed_at_ms >= 0),
    UNIQUE (seat_id, harness_turn_id, child_key, source_frame_id)
);

CREATE TABLE IF NOT EXISTS session_context_metrics (
    seat_id TEXT NOT NULL REFERENCES seat_instances(seat_id) ON DELETE CASCADE,
    harness_session_id TEXT NOT NULL,
    daemon_epoch INTEGER NOT NULL CHECK (daemon_epoch >= 1),
    conn_gen INTEGER NOT NULL CHECK (conn_gen >= 1),
    context_tokens_used INTEGER NOT NULL CHECK (context_tokens_used >= 0 AND context_tokens_used <= 9007199254740991),
    context_window_limit INTEGER NOT NULL CHECK (context_window_limit > 0 AND context_window_limit <= 9007199254740991),
    fill_ratio REAL NOT NULL CHECK (fill_ratio >= 0.0 AND fill_ratio <= 1.0),
    updated_at TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0),
    PRIMARY KEY (seat_id, harness_session_id)
);

CREATE TABLE IF NOT EXISTS reward_events (
    reward_id TEXT PRIMARY KEY NOT NULL,
    harness TEXT NOT NULL CHECK (harness IN ('codex', 'claude_code', 'acp', 'byok')),
    model_slug TEXT NOT NULL,
    canonical_model_family TEXT NOT NULL,
    seat_id TEXT NOT NULL REFERENCES seat_instances(seat_id) ON DELETE RESTRICT,
    amount INTEGER NOT NULL CHECK (amount >= -1000000 AND amount <= 1000000),
    snack_type TEXT NOT NULL CHECK (snack_type IN ('guild_coin', 'mana_parfait', 'honey_scone', 'mvp_crown')),
    rating INTEGER CHECK (rating IS NULL OR (rating >= 1 AND rating <= 5)),
    note TEXT,
    created_at TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0)
);

-- Enforce strict append-only immutability on reward_events (P1-11)
CREATE TRIGGER IF NOT EXISTS trg_reward_events_no_update
BEFORE UPDATE ON reward_events
BEGIN
    SELECT RAISE(ABORT, 'reward_events is strictly append-only');
END;

CREATE TRIGGER IF NOT EXISTS trg_reward_events_no_delete
BEFORE DELETE ON reward_events
BEGIN
    SELECT RAISE(ABORT, 'reward_events is strictly append-only');
END;

CREATE VIEW IF NOT EXISTS model_career_view AS
SELECT
    canonical_model_family,
    COALESCE(SUM(amount), 0) AS coins_balance,
    COUNT(*) AS total_rewards_count,
    AVG(CAST(rating AS REAL)) AS average_rating,
    MAX(created_at_ms) AS last_rewarded_at_ms,
    (
        SELECT r2.created_at
        FROM reward_events r2
        WHERE r2.canonical_model_family = reward_events.canonical_model_family
        ORDER BY r2.created_at_ms DESC, r2.reward_id DESC
        LIMIT 1
    ) AS last_rewarded_at
FROM reward_events
GROUP BY canonical_model_family;

-- 6. Remote Companion Devices & Standing Grants
CREATE TABLE IF NOT EXISTS device_grants (
    device_id TEXT PRIMARY KEY NOT NULL,
    label TEXT NOT NULL,
    scopes_json TEXT NOT NULL CHECK (json_valid(scopes_json)),
    pub_key_or_webauthn_cred TEXT,
    created_at TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
    last_seen_at TEXT,
    last_seen_at_ms INTEGER,
    revoked_at TEXT,
    revoked_at_ms INTEGER
);

CREATE TABLE IF NOT EXISTS remote_approval_challenges (
    challenge_token TEXT PRIMARY KEY NOT NULL,
    approval_id TEXT NOT NULL REFERENCES approvals(approval_id) ON DELETE CASCADE,
    approver_device_id TEXT NOT NULL REFERENCES device_grants(device_id) ON DELETE CASCADE,
    canonical_action_digest TEXT NOT NULL,
    payload_byte_len INTEGER NOT NULL CHECK (payload_byte_len >= 0),
    consumed_at_ms INTEGER,
    expires_at_ms INTEGER NOT NULL CHECK (expires_at_ms >= 0)
);

CREATE TABLE IF NOT EXISTS standing_grants (
    grant_id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    seat_id TEXT REFERENCES seat_instances(seat_id) ON DELETE CASCADE,
    canonical_workspace_path TEXT NOT NULL,
    command_pattern TEXT NOT NULL,
    worktree_scoped INTEGER NOT NULL DEFAULT 1 CHECK (worktree_scoped IN (0, 1)),
    created_at TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
    expires_at TEXT NOT NULL,
    expires_at_ms INTEGER NOT NULL CHECK (expires_at_ms >= 0),
    revoked_at TEXT,
    revoked_at_ms INTEGER
);
