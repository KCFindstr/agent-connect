-- Agent Connect: Re:Code — Initial Authoritative SQLite WAL Schema (v1)
-- Single serialized Rust writer task with PRAGMA journal_mode = WAL & synchronous = FULL.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS daemon_meta (
    key TEXT PRIMARY KEY NOT NULL,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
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
    collaboration_mode TEXT NOT NULL DEFAULT 'guild_swarm',
    allow_multiple_seats_per_family INTEGER NOT NULL DEFAULT 0,
    coordinator_seat_id TEXT,
    policy_revision INTEGER NOT NULL DEFAULT 1,
    whiteboard_object_id TEXT,
    orphaned_at TEXT,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS town_objects (
    id TEXT PRIMARY KEY NOT NULL,
    kind TEXT NOT NULL,
    asset_id TEXT NOT NULL,
    gx INTEGER NOT NULL,
    gz INTEGER NOT NULL,
    rot INTEGER NOT NULL DEFAULT 0,
    project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
    metadata_json TEXT NOT NULL DEFAULT '{}'
);

-- 2. Seats, Sessions & Out-of-Repo Worktrees
CREATE TABLE IF NOT EXISTS agent_presets (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    harness TEXT NOT NULL,
    canonical_model_family TEXT NOT NULL,
    model_slug TEXT NOT NULL,
    default_approval_mode TEXT NOT NULL DEFAULT 'manual',
    default_autonomy_mode TEXT NOT NULL DEFAULT 'work_focused',
    character_skin_id TEXT NOT NULL,
    system_prompt_override TEXT
);

CREATE TABLE IF NOT EXISTS seat_instances (
    seat_id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
    preset_id TEXT NOT NULL REFERENCES agent_presets(id) ON DELETE RESTRICT,
    display_name TEXT NOT NULL,
    harness TEXT NOT NULL,
    canonical_model_family TEXT NOT NULL,
    model_slug TEXT NOT NULL,
    seat_role TEXT NOT NULL DEFAULT 'lead',
    role_monogram TEXT,
    seat_object_id TEXT REFERENCES town_objects(id) ON DELETE SET NULL,
    approval_mode TEXT NOT NULL DEFAULT 'manual',
    autonomy_mode TEXT NOT NULL DEFAULT 'work_focused',
    trust_profile TEXT NOT NULL DEFAULT 'untrusted',
    keep_warm INTEGER NOT NULL DEFAULT 0,
    user_paused INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'idle_sleeping'
);

-- Enforce default invariant: at most 1 active Lead per (canonical_model_family, project_id)
CREATE UNIQUE INDEX IF NOT EXISTS idx_unique_lead_per_family_project
    ON seat_instances (project_id, canonical_model_family)
    WHERE seat_role = 'lead';

CREATE TABLE IF NOT EXISTS harness_sessions (
    id TEXT PRIMARY KEY NOT NULL,
    seat_id TEXT NOT NULL REFERENCES seat_instances(seat_id) ON DELETE CASCADE,
    harness TEXT NOT NULL,
    cli_version TEXT NOT NULL,
    harness_session_id TEXT,
    canonical_cwd TEXT NOT NULL,
    trust_profile TEXT NOT NULL,
    daemon_epoch INTEGER NOT NULL,
    conn_gen INTEGER NOT NULL,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS worktree_bindings (
    seat_id TEXT PRIMARY KEY NOT NULL REFERENCES seat_instances(seat_id) ON DELETE CASCADE,
    repo_common_dir TEXT NOT NULL,
    worktree_path TEXT NOT NULL UNIQUE,
    branch_ref TEXT NOT NULL,
    base_oid TEXT NOT NULL,
    state TEXT NOT NULL,
    writer_lease_epoch INTEGER NOT NULL DEFAULT 0
);

-- 3. Event Log, Operations, Approvals, Messages, Outbox & Command Cache
CREATE TABLE IF NOT EXISTS agent_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    seat_id TEXT NOT NULL,
    daemon_epoch INTEGER NOT NULL,
    conn_gen INTEGER NOT NULL,
    turn_id TEXT,
    raw_payload_zstd BLOB,
    normalized_kind TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_agent_events_seat_seq ON agent_events (seat_id, seq);

CREATE TABLE IF NOT EXISTS operations (
    op_id TEXT PRIMARY KEY NOT NULL,
    seat_id TEXT NOT NULL,
    principal_id TEXT NOT NULL DEFAULT 'desktop',
    client_request_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    state TEXT NOT NULL,
    harness_turn_id TEXT,
    daemon_epoch INTEGER NOT NULL,
    input_ref TEXT,
    created_at TEXT NOT NULL,
    terminal_at TEXT,
    UNIQUE (principal_id, client_request_id)
);

CREATE TABLE IF NOT EXISTS approvals (
    approval_id TEXT PRIMARY KEY NOT NULL,
    seat_id TEXT NOT NULL,
    child_id TEXT,
    daemon_epoch INTEGER NOT NULL,
    conn_gen INTEGER NOT NULL,
    native_request_id TEXT NOT NULL,
    thread_id TEXT,
    turn_id TEXT,
    item_id TEXT,
    title TEXT NOT NULL,
    canonical_payload TEXT NOT NULL,
    canonical_action_digest TEXT NOT NULL,
    cwd TEXT,
    risk_class TEXT NOT NULL,
    allowed_choices_json TEXT NOT NULL,
    state TEXT NOT NULL,
    chosen TEXT,
    decided_by TEXT,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    UNIQUE (conn_gen, native_request_id)
);

CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY NOT NULL,
    seat_id TEXT NOT NULL,
    turn_id TEXT,
    seq INTEGER NOT NULL,
    process_epoch INTEGER NOT NULL,
    cli_version TEXT NOT NULL,
    role TEXT NOT NULL,
    content_md TEXT NOT NULL,
    mentions_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tool_calls (
    tool_call_id TEXT PRIMARY KEY NOT NULL,
    seat_id TEXT NOT NULL,
    turn_id TEXT,
    parent_tool_use_id TEXT,
    tool_name TEXT NOT NULL,
    status TEXT NOT NULL,
    input_json TEXT NOT NULL,
    output_summary TEXT,
    started_at TEXT NOT NULL,
    completed_at TEXT
);

CREATE TABLE IF NOT EXISTS outbox_deliveries (
    delivery_id TEXT PRIMARY KEY NOT NULL,
    idempotency_key TEXT NOT NULL UNIQUE,
    root_id TEXT NOT NULL,
    parent_delivery_id TEXT,
    from_seat_id TEXT NOT NULL,
    to_seat_id TEXT NOT NULL,
    effect_kind TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    policy_revision INTEGER NOT NULL,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS command_catalog_cache (
    harness TEXT NOT NULL,
    cli_version TEXT NOT NULL,
    canonical_cwd TEXT NOT NULL,
    settings_hash TEXT NOT NULL,
    catalog_revision INTEGER NOT NULL,
    entries_json TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (harness, cli_version, canonical_cwd, settings_hash)
);

-- 4. Collaboration, Whiteboards & Cross-Project Grants
CREATE TABLE IF NOT EXISTS whiteboard_posts (
    post_id TEXT PRIMARY KEY NOT NULL,
    seq INTEGER NOT NULL,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    channel TEXT NOT NULL,
    source_instance_id TEXT,
    native_object_id TEXT,
    author_seat_id TEXT,
    author_label TEXT NOT NULL,
    content_md TEXT NOT NULL,
    mention_seat_ids_json TEXT NOT NULL DEFAULT '[]',
    root_causal_id TEXT,
    created_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_whiteboard_native_projection_dedup
    ON whiteboard_posts (project_id, source_instance_id, native_object_id)
    WHERE channel = 'native_projection'
      AND source_instance_id IS NOT NULL
      AND native_object_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS whiteboard_tasks (
    task_id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    description_md TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'todo',
    version INTEGER NOT NULL DEFAULT 1,
    claimed_by_seat_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS whiteboard_artifacts (
    artifact_id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    byte_size INTEGER NOT NULL,
    mime_type TEXT NOT NULL,
    source_branch TEXT,
    source_commit_sha TEXT,
    source_rel_path TEXT NOT NULL,
    blob_path TEXT NOT NULL,
    pinned_by_seat_id TEXT,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cross_project_grants (
    grant_id TEXT PRIMARY KEY NOT NULL,
    from_seat_id TEXT NOT NULL,
    to_seat_id TEXT NOT NULL,
    action TEXT NOT NULL,
    payload_digest TEXT NOT NULL,
    artifact_ids_json TEXT NOT NULL DEFAULT '[]',
    policy_revision INTEGER NOT NULL,
    consumed_at TEXT,
    expires_at TEXT NOT NULL
);

-- 5. Four Strictly Separated Measurement Ledgers
CREATE TABLE IF NOT EXISTS account_quotas (
    provider TEXT NOT NULL,
    account_id TEXT NOT NULL,
    limit_bucket TEXT NOT NULL,
    utilization REAL,
    resets_at TEXT,
    source TEXT NOT NULL,
    observed_at TEXT NOT NULL,
    confidence TEXT NOT NULL,
    PRIMARY KEY (provider, account_id, limit_bucket)
);

CREATE TABLE IF NOT EXISTS usage_samples (
    id TEXT PRIMARY KEY NOT NULL,
    seat_id TEXT NOT NULL,
    harness TEXT NOT NULL,
    model_slug TEXT NOT NULL,
    harness_turn_id TEXT NOT NULL,
    child_id TEXT NOT NULL DEFAULT '',
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    estimated_cost_usd REAL,
    is_cumulative INTEGER NOT NULL DEFAULT 0,
    observed_at TEXT NOT NULL,
    UNIQUE (seat_id, harness_turn_id, child_id)
);

CREATE TABLE IF NOT EXISTS session_context_metrics (
    seat_id TEXT NOT NULL,
    harness_session_id TEXT NOT NULL,
    context_tokens_used INTEGER NOT NULL,
    context_window_limit INTEGER NOT NULL,
    fill_ratio REAL NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (seat_id, harness_session_id)
);

CREATE TABLE IF NOT EXISTS reward_events (
    reward_id TEXT PRIMARY KEY NOT NULL,
    harness TEXT NOT NULL,
    model_slug TEXT NOT NULL,
    canonical_model_family TEXT NOT NULL,
    seat_id TEXT NOT NULL,
    amount INTEGER NOT NULL,
    snack_type TEXT NOT NULL,
    rating INTEGER,
    note TEXT,
    created_at TEXT NOT NULL
);

CREATE VIEW IF NOT EXISTS model_career_view AS
SELECT
    canonical_model_family,
    COALESCE(SUM(amount), 0) AS coins_balance,
    COUNT(*) AS total_rewards_count,
    AVG(CAST(rating AS REAL)) AS average_rating,
    MAX(created_at) AS last_rewarded_at
FROM reward_events
GROUP BY canonical_model_family;

-- 6. Remote Companion Devices & Standing Grants
CREATE TABLE IF NOT EXISTS device_grants (
    device_id TEXT PRIMARY KEY NOT NULL,
    label TEXT NOT NULL,
    scopes_json TEXT NOT NULL,
    pub_key_or_webauthn_cred TEXT,
    created_at TEXT NOT NULL,
    last_seen_at TEXT,
    revoked_at TEXT
);

CREATE TABLE IF NOT EXISTS standing_grants (
    grant_id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    seat_id TEXT,
    command_pattern TEXT NOT NULL,
    worktree_scoped INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    revoked_at TEXT
);
