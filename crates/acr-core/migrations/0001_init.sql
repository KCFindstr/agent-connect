-- Agent Connect: Re:Code - Authoritative SQLite WAL Schema (v1)

-- =============================================================================
-- 1. Daemon metadata & runs
-- =============================================================================

CREATE TABLE daemon_meta (
    key TEXT PRIMARY KEY NOT NULL,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0)
);

CREATE TABLE schema_migrations (
    version INTEGER PRIMARY KEY NOT NULL CHECK (version >= 1),
    name TEXT NOT NULL,
    checksum TEXT NOT NULL,
    applied_at TEXT NOT NULL,
    applied_at_ms INTEGER NOT NULL CHECK (applied_at_ms >= 0)
);

CREATE TABLE daemon_runs (
    daemon_epoch INTEGER PRIMARY KEY NOT NULL CHECK (daemon_epoch >= 1),
    pid INTEGER NOT NULL CHECK (pid >= 1),
    process_started TEXT NOT NULL,
    recorded_at TEXT NOT NULL
);

-- =============================================================================
-- 2. Guildhouse campus, projects & world topology
-- =============================================================================

CREATE TABLE town_tiles (
    gx INTEGER NOT NULL,
    gz INTEGER NOT NULL,
    tile_kind TEXT NOT NULL,
    variant TEXT,
    PRIMARY KEY (gx, gz)
);

CREATE TABLE projects (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    repo_path TEXT,
    repo_trust_hash TEXT,
    repo_trust_identity TEXT,
    project_settings_accepted TEXT,
    file_search_path TEXT,
    file_search_identity TEXT,
    accent_color TEXT NOT NULL,
    shape_glyph TEXT NOT NULL,
    collaboration_mode TEXT NOT NULL DEFAULT 'guild_swarm'
        CHECK (length(trim(collaboration_mode)) > 0),
    default_approval_mode TEXT NULL
        CHECK (default_approval_mode IS NULL OR length(trim(default_approval_mode)) > 0),
    agent_wakes INTEGER NOT NULL DEFAULT 1 CHECK (agent_wakes IN (0, 1)),
    agent_turns_per_minute INTEGER DEFAULT 10 CHECK (agent_turns_per_minute BETWEEN 1 AND 120),
    use_worktrees INTEGER NOT NULL DEFAULT 0 CHECK (use_worktrees IN (0, 1)),
    default_models TEXT NOT NULL DEFAULT '{}'
        CHECK (json_valid(default_models) AND json_type(default_models) = 'object'),
    custom_instructions_md TEXT,
    worktree_base_branch TEXT,
    worktree_branch_prefix TEXT,
    auto_cleanup_worktrees_on_retire INTEGER NOT NULL DEFAULT 0
        CHECK (auto_cleanup_worktrees_on_retire IN (0, 1)),
    default_autonomy_mode TEXT,
    wake_debounce_seconds INTEGER,
    max_concurrent_turns INTEGER,
    auto_wake_json TEXT
        CHECK (auto_wake_json IS NULL OR (json_valid(auto_wake_json) AND json_type(auto_wake_json) = 'object')),
    coordinator_seat_id TEXT,
    policy_revision INTEGER NOT NULL DEFAULT 1
        CHECK (policy_revision >= 1 AND policy_revision <= 9007199254740991),
    whiteboard_object_id TEXT,
    orphaned_at TEXT,
    created_at TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0)
);

CREATE TABLE town_objects (
    id TEXT PRIMARY KEY NOT NULL,
    kind TEXT NOT NULL CHECK (length(trim(kind)) > 0),
    asset_id TEXT NOT NULL,
    gx INTEGER NOT NULL,
    gz INTEGER NOT NULL,
    rot INTEGER NOT NULL DEFAULT 0 CHECK (typeof(rot) = 'integer' AND rot >= 0 AND rot <= 3),
    project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
    metadata_json TEXT NOT NULL DEFAULT '{}'
        CHECK (json_valid(metadata_json) AND json_type(metadata_json) = 'object')
);

CREATE TABLE build_undo_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    description TEXT NOT NULL,
    inverse_request_json TEXT NOT NULL CHECK (json_valid(inverse_request_json)),
    created_at TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL CHECK (typeof(created_at_ms) = 'integer' AND created_at_ms >= 0)
);

CREATE TABLE project_founding_requests (
    client_request_id TEXT PRIMARY KEY NOT NULL,
    draft_json TEXT NOT NULL CHECK (json_valid(draft_json)),
    project_id TEXT UNIQUE REFERENCES projects(id) ON DELETE SET NULL,
    anchored INTEGER NOT NULL DEFAULT 0 CHECK (anchored IN (0, 1))
);

-- =============================================================================
-- 3. Agent presets, seats & personas
-- =============================================================================

CREATE TABLE agent_presets (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    harness TEXT NOT NULL CHECK (length(trim(harness)) > 0),
    canonical_model_family TEXT NOT NULL,
    model_slug TEXT NOT NULL,
    default_approval_mode TEXT NOT NULL DEFAULT 'manual'
        CHECK (length(trim(default_approval_mode)) > 0),
    default_autonomy_mode TEXT NOT NULL DEFAULT 'living'
        CHECK (length(trim(default_autonomy_mode)) > 0),
    character_skin_id TEXT NOT NULL,
    system_prompt_override TEXT,
    effort TEXT,
    deleted_at TEXT
);

INSERT OR IGNORE INTO agent_presets (id, name, harness, canonical_model_family, model_slug, character_skin_id)
VALUES ('preset-gpt', 'GPT (Codex)', 'codex', 'gpt', '', 'gpt'),
       ('preset-claude', 'Claude (Claude Code)', 'claude_code', 'claude', '', 'claude'),
       ('preset-gemini', 'Gemini (ACP)', 'acp', 'gemini', '', 'gemini');

CREATE TABLE seat_instances (
    seat_id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    preset_id TEXT NOT NULL REFERENCES agent_presets(id) ON DELETE RESTRICT,
    display_name TEXT NOT NULL,
    harness TEXT NOT NULL CHECK (length(trim(harness)) > 0),
    driver_id TEXT,
    canonical_model_family TEXT NOT NULL,
    model_slug TEXT NOT NULL,
    effort TEXT,
    seat_role TEXT NOT NULL DEFAULT 'lead' CHECK (length(trim(seat_role)) > 0),
    lifecycle_state TEXT NOT NULL DEFAULT 'active' CHECK (length(trim(lifecycle_state)) > 0),
    role_monogram TEXT,
    seat_object_id TEXT REFERENCES town_objects(id) ON DELETE SET NULL,
    approval_mode TEXT NOT NULL DEFAULT 'manual'
        CHECK (length(trim(approval_mode)) > 0),
    autonomy_mode TEXT NOT NULL DEFAULT 'living'
        CHECK (length(trim(autonomy_mode)) > 0),
    trust_profile TEXT NOT NULL DEFAULT 'untrusted'
        CHECK (length(trim(trust_profile)) > 0),
    user_paused INTEGER NOT NULL DEFAULT 0 CHECK (user_paused IN (0, 1)),
    user_asleep INTEGER NOT NULL DEFAULT 0 CHECK (user_asleep IN (0, 1)),
    auto_wake_json TEXT
        CHECK (auto_wake_json IS NULL OR (json_valid(auto_wake_json) AND json_type(auto_wake_json) = 'object'))
);

CREATE TABLE seat_creation_requests (
    client_request_id TEXT PRIMARY KEY NOT NULL,
    draft_json TEXT NOT NULL CHECK (json_valid(draft_json)),
    seat_id TEXT NOT NULL REFERENCES seat_instances(seat_id) ON DELETE CASCADE
);

CREATE TABLE seat_personas (
    seat_id TEXT PRIMARY KEY NOT NULL REFERENCES seat_instances(seat_id) ON DELETE CASCADE,
    persona_json TEXT
        CHECK (persona_json IS NULL OR (json_valid(persona_json) AND json_type(persona_json) = 'object')),
    revision INTEGER NOT NULL CHECK (revision >= 1),
    updated_at TEXT NOT NULL
);

CREATE TABLE custom_personas (
    persona_id TEXT PRIMARY KEY NOT NULL,
    family TEXT NOT NULL CHECK (length(trim(family)) > 0),
    persona_json TEXT NOT NULL
        CHECK (json_valid(persona_json) AND json_type(persona_json) = 'object'),
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    deleted_at TEXT
);

CREATE TABLE persona_deliveries (
    seat_id TEXT NOT NULL REFERENCES seat_instances(seat_id) ON DELETE CASCADE,
    harness_session_id TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision >= 0),
    active INTEGER NOT NULL CHECK (active IN (0, 1)),
    PRIMARY KEY (seat_id, harness_session_id)
);

CREATE TABLE seat_cli_catalogs (
    seat_id TEXT PRIMARY KEY REFERENCES seat_instances(seat_id) ON DELETE CASCADE,
    trust TEXT NOT NULL,
    cwd TEXT NOT NULL,
    catalog_json TEXT NOT NULL CHECK (json_valid(catalog_json))
);

CREATE TABLE seat_notice_receipts (
    receipt_key TEXT PRIMARY KEY,
    recorded_at_ms INTEGER NOT NULL
);

-- =============================================================================
-- 4. Harness sessions, worktrees & workspace trust
-- =============================================================================

CREATE TABLE harness_sessions (
    connection_id TEXT PRIMARY KEY NOT NULL,
    seat_id TEXT NOT NULL REFERENCES seat_instances(seat_id) ON DELETE CASCADE,
    harness TEXT NOT NULL CHECK (length(trim(harness)) > 0),
    cli_version TEXT NOT NULL,
    schema_hash TEXT NOT NULL,
    harness_session_id TEXT,
    canonical_cwd TEXT NOT NULL,
    trust_profile TEXT NOT NULL CHECK (length(trim(trust_profile)) > 0),
    trust_settings_hash TEXT,
    daemon_epoch INTEGER NOT NULL CHECK (daemon_epoch >= 1 AND daemon_epoch <= 9007199254740991),
    conn_gen INTEGER NOT NULL CHECK (conn_gen >= 1 AND conn_gen <= 9007199254740991),
    created_at TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
    closed_at TEXT,
    approval_cutoff INTEGER NOT NULL DEFAULT 0 CHECK (approval_cutoff IN (0, 1)),
    UNIQUE (seat_id, daemon_epoch, conn_gen)
);

CREATE TABLE managed_worktrees (
    worktree_id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT NOT NULL,
    seat_id TEXT NOT NULL,
    repo_path TEXT NOT NULL,
    repo_common_dir TEXT NOT NULL,
    worktree_path TEXT NOT NULL UNIQUE,
    branch_ref TEXT NOT NULL,
    base_oid TEXT NOT NULL,
    created_at TEXT NOT NULL,
    removed_at TEXT
);

CREATE TABLE worktree_bindings (
    seat_id TEXT PRIMARY KEY NOT NULL REFERENCES seat_instances(seat_id) ON DELETE CASCADE,
    repo_common_dir TEXT NOT NULL,
    worktree_path TEXT NOT NULL,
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

CREATE TABLE workspace_trust_files (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    approved_hash TEXT NOT NULL,
    relative_path TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    bytes INTEGER NOT NULL CHECK (bytes >= 0),
    PRIMARY KEY (project_id, relative_path)
);

CREATE TABLE seat_rewind_resume (
    seat_id TEXT PRIMARY KEY REFERENCES seat_instances(seat_id) ON DELETE CASCADE,
    harness TEXT NOT NULL DEFAULT 'claude_code' CHECK (length(trim(harness)) > 0),
    source_session TEXT NOT NULL,
    resume_at TEXT,
    fork_id TEXT NOT NULL
);

CREATE TABLE seat_fork_origins (
    resume_at TEXT,
    seat_id TEXT PRIMARY KEY REFERENCES seat_instances(seat_id) ON DELETE CASCADE,
    source_session TEXT NOT NULL,
    canonical_cwd TEXT NOT NULL,
    trust_profile TEXT NOT NULL,
    fork_id TEXT NOT NULL,
    created_at TEXT NOT NULL
);

-- =============================================================================
-- 5. Operations, causal roots, chat, attachments, review & project actions
-- =============================================================================

CREATE TABLE causal_roots (
    root_id TEXT PRIMARY KEY NOT NULL,
    created_at TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
    project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
    starter_kind TEXT NOT NULL DEFAULT 'human',
    starter_seat_id TEXT,
    device_label TEXT,
    preview TEXT,
    turns INTEGER NOT NULL DEFAULT 0,
    last_turn_ms INTEGER,
    activity_ms INTEGER NOT NULL DEFAULT 0,
    stopped_at_ms INTEGER,
    announced_at_ms INTEGER,
    revision INTEGER NOT NULL DEFAULT 0,
    announced_revision INTEGER NOT NULL DEFAULT 0,
    origin_root_id TEXT
);

CREATE TABLE operations (
    op_id TEXT PRIMARY KEY NOT NULL,
    seat_id TEXT NOT NULL REFERENCES seat_instances(seat_id) ON DELETE CASCADE,
    principal_id TEXT NOT NULL,
    client_request_id TEXT NOT NULL,
    request_digest TEXT NOT NULL,
    root_causal_id TEXT NOT NULL REFERENCES causal_roots(root_id) ON DELETE CASCADE,
    target_thread_key TEXT NOT NULL DEFAULT 'lead',
    kind TEXT NOT NULL CHECK (length(trim(kind)) > 0),
    state TEXT NOT NULL CHECK (length(trim(state)) > 0),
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
    process_ended INTEGER NOT NULL DEFAULT 0 CHECK (process_ended IN (0, 1)),
    project_id TEXT,
    started_at TEXT,
    started_at_ms INTEGER,
    requested_model TEXT,
    effort TEXT,
    error_code TEXT,
    causal_depth INTEGER NOT NULL DEFAULT 0,
    queue_revision INTEGER NOT NULL DEFAULT 1,
    queue_priority INTEGER NOT NULL DEFAULT 0,
    queue_claimed_epoch INTEGER,
    admission_queue_position INTEGER,
    stop_request_id TEXT,
    admission_attachments TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(admission_attachments)),
    steered_into_operation_id TEXT,
    rewound_at TEXT,
    rewound_conversation INTEGER NOT NULL DEFAULT 0 CHECK (rewound_conversation IN (0, 1)),
    checkpoint_uuid TEXT,
    UNIQUE (principal_id, client_request_id)
);

CREATE TABLE prompt_attachment_blobs (
    sha256 TEXT PRIMARY KEY NOT NULL,
    size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
    created_at_ms INTEGER NOT NULL,
    available INTEGER NOT NULL DEFAULT 1 CHECK (available IN (0, 1))
);

CREATE TABLE prompt_attachments (
    attachment_id TEXT PRIMARY KEY NOT NULL,
    sha256 TEXT NOT NULL REFERENCES prompt_attachment_blobs(sha256) ON DELETE CASCADE,
    owner TEXT NOT NULL,
    name TEXT NOT NULL,
    mime TEXT NOT NULL,
    kind TEXT NOT NULL,
    width INTEGER,
    height INTEGER,
    created_at TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    used INTEGER NOT NULL DEFAULT 0 CHECK (used IN (0, 1))
);

CREATE TABLE operation_attachments (
    operation_id TEXT NOT NULL REFERENCES operations(op_id) ON DELETE CASCADE,
    attachment_id TEXT NOT NULL REFERENCES prompt_attachments(attachment_id) ON DELETE RESTRICT,
    position INTEGER NOT NULL,
    handed_over TEXT NOT NULL CHECK (handed_over IN ('native', 'path')),
    PRIMARY KEY (operation_id, attachment_id),
    UNIQUE (operation_id, position)
);

CREATE TABLE chat_entries (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT UNIQUE NOT NULL,
    seat_id TEXT NOT NULL REFERENCES seat_instances(seat_id) ON DELETE CASCADE,
    project_id TEXT NOT NULL,
    thread_key TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    daemon_epoch INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (length(trim(status)) > 0),
    truncated INTEGER NOT NULL CHECK (truncated IN (0, 1)),
    author_label TEXT NOT NULL DEFAULT '',
    metadata_json TEXT NOT NULL DEFAULT '{}'
        CHECK (json_valid(metadata_json) AND json_type(metadata_json) = 'object'),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE messages (
    id TEXT PRIMARY KEY NOT NULL,
    seat_id TEXT NOT NULL REFERENCES seat_instances(seat_id) ON DELETE CASCADE,
    turn_id TEXT,
    seq INTEGER NOT NULL CHECK (seq >= 0),
    daemon_epoch INTEGER NOT NULL CHECK (daemon_epoch >= 1),
    role TEXT NOT NULL,
    content_md TEXT NOT NULL,
    created_at TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0)
);

CREATE TABLE tool_calls (
    tool_call_id TEXT PRIMARY KEY NOT NULL,
    seat_id TEXT NOT NULL REFERENCES seat_instances(seat_id) ON DELETE CASCADE,
    turn_id TEXT,
    tool_name TEXT NOT NULL,
    status TEXT NOT NULL,
    input_json TEXT NOT NULL CHECK (json_valid(input_json)),
    output_summary TEXT,
    started_at TEXT NOT NULL,
    started_at_ms INTEGER NOT NULL CHECK (started_at_ms >= 0),
    completed_at TEXT,
    completed_at_ms INTEGER
);

CREATE TABLE turn_models (
    connection_id TEXT NOT NULL REFERENCES harness_sessions(connection_id) ON DELETE CASCADE,
    target_thread_key TEXT NOT NULL,
    harness_turn_id TEXT NOT NULL,
    actual_model TEXT NOT NULL,
    PRIMARY KEY (connection_id, target_thread_key, harness_turn_id)
);

CREATE TABLE turn_file_changes (
    operation_id TEXT NOT NULL REFERENCES operations(op_id) ON DELETE CASCADE,
    turn_id TEXT NOT NULL,
    path TEXT NOT NULL,
    metadata_json TEXT NOT NULL CHECK (json_valid(metadata_json)),
    patch TEXT NOT NULL,
    PRIMARY KEY (operation_id, turn_id, path)
);

CREATE TABLE project_actions (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    icon TEXT,
    steps_json TEXT NOT NULL CHECK (json_valid(steps_json)),
    inputs_json TEXT NOT NULL CHECK (json_valid(inputs_json)),
    revision INTEGER NOT NULL CHECK (revision > 0),
    position INTEGER NOT NULL CHECK (position >= 0),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE project_action_runs (
    run_id TEXT PRIMARY KEY,
    action_id TEXT NOT NULL REFERENCES project_actions(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    daemon_epoch INTEGER NOT NULL,
    principal_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('running', 'succeeded', 'failed', 'stopped', 'interrupted')),
    started_at_ms INTEGER NOT NULL,
    ended_at TEXT,
    operation_ids TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(operation_ids))
);

-- =============================================================================
-- 6. Approvals & remote Companion devices
-- =============================================================================

CREATE TABLE device_grants (
    device_id TEXT PRIMARY KEY NOT NULL,
    label TEXT NOT NULL,
    scopes_json TEXT NOT NULL CHECK (json_valid(scopes_json)),
    created_at TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
    last_seen_at TEXT,
    last_seen_at_ms INTEGER,
    revoked_at TEXT,
    revoked_at_ms INTEGER
);

CREATE TABLE companion_sessions (
    session_id_hash TEXT PRIMARY KEY NOT NULL,
    device_id TEXT NOT NULL REFERENCES device_grants(device_id) ON DELETE CASCADE,
    csrf_token TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    expires_at_ms INTEGER NOT NULL CHECK (expires_at_ms >= 0),
    created_at TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0)
);
CREATE INDEX idx_companion_sessions_device ON companion_sessions (device_id);
CREATE INDEX idx_companion_sessions_expiry ON companion_sessions (expires_at_ms);

CREATE TABLE approvals (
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
    project_id TEXT,
    expires_at TEXT,
    expires_at_ms INTEGER CHECK (expires_at_ms >= 0),
    UNIQUE (connection_id, native_request_id_kind, native_request_id_value)
);

CREATE TABLE approval_decisions (
    approval_id TEXT PRIMARY KEY NOT NULL REFERENCES approvals(approval_id) ON DELETE CASCADE,
    principal_id TEXT NOT NULL,
    client_request_id TEXT NOT NULL,
    chosen_choice TEXT NOT NULL,
    chosen_option_id TEXT,
    resolution_json TEXT CHECK (resolution_json IS NULL OR json_valid(resolution_json)),
    decided_at TEXT NOT NULL,
    decided_at_ms INTEGER NOT NULL CHECK (decided_at_ms >= 0),
    resolution_digest TEXT,
    delivery_claimed_at TEXT,
    delivery_claimed_connection_id TEXT,
    expected_daemon_epoch INTEGER,
    expected_conn_gen INTEGER,
    UNIQUE (principal_id, client_request_id)
);

-- =============================================================================
-- 7. Collaboration, inbox & Guild whiteboards
-- =============================================================================

CREATE TABLE agent_inbox (
    id TEXT PRIMARY KEY,
    target_seat_id TEXT NOT NULL REFERENCES seat_instances(seat_id) ON DELETE CASCADE,
    from_seat_id TEXT REFERENCES seat_instances(seat_id) ON DELETE SET NULL,
    sender_name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (length(trim(kind)) > 0),
    text TEXT NOT NULL CHECK (length(text) >= 1),
    post_id TEXT NOT NULL,
    root_id TEXT NOT NULL REFERENCES causal_roots(root_id) ON DELETE CASCADE,
    depth INTEGER NOT NULL CHECK (depth > 0),
    created_at_ms INTEGER NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending'
        CHECK (length(trim(state)) > 0),
    delivered_at_ms INTEGER,
    delivered_op_id TEXT,
    drop_reason TEXT,
    wait_reason TEXT NOT NULL DEFAULT 'debounce',
    next_start_ms INTEGER,
    event_pending INTEGER NOT NULL DEFAULT 1 CHECK (event_pending IN (0, 1)),
    steer_rejected INTEGER NOT NULL DEFAULT 0 CHECK (steer_rejected IN (0, 1)),
    UNIQUE (post_id, target_seat_id)
);

CREATE TABLE agent_delivery_seats (
    seat_id TEXT PRIMARY KEY REFERENCES seat_instances(seat_id) ON DELETE CASCADE,
    last_wake_ms INTEGER,
    last_steer_ms INTEGER,
    next_scheduled_wake_ms INTEGER,
    last_scheduled_wake_ms INTEGER,
    last_turn_tree_token TEXT,
    last_skip_reason TEXT
);

CREATE TABLE project_wake_buckets (
    project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
    credit INTEGER NOT NULL,
    updated_ms INTEGER NOT NULL
);

CREATE TABLE chain_milestones (
    root_id TEXT NOT NULL REFERENCES causal_roots(root_id) ON DELETE CASCADE,
    project_id TEXT NOT NULL,
    turns INTEGER NOT NULL,
    PRIMARY KEY (root_id, turns)
);

CREATE TABLE chain_seats (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    root_id TEXT NOT NULL REFERENCES causal_roots(root_id) ON DELETE CASCADE,
    seat_id TEXT NOT NULL,
    UNIQUE (root_id, seat_id)
);

CREATE TABLE whiteboard_posts (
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
    CHECK (
        channel = 'guild' OR (
            source_instance_id IS NOT NULL
            AND native_object_id IS NOT NULL
            AND native_watermark IS NOT NULL
        )
    )
);

CREATE TABLE whiteboard_project_sequences (
    project_id TEXT PRIMARY KEY NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    last_seq INTEGER NOT NULL DEFAULT 0 CHECK (typeof(last_seq) = 'integer' AND last_seq >= 0)
);

CREATE TABLE whiteboard_cursors (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    seat_id TEXT NOT NULL REFERENCES seat_instances(seat_id) ON DELETE CASCADE,
    last_read_seq INTEGER NOT NULL DEFAULT 0 CHECK (last_read_seq >= 0 AND last_read_seq <= 9007199254740991),
    updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0),
    PRIMARY KEY (project_id, seat_id)
);

CREATE TABLE whiteboard_tasks (
    task_id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    description_md TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'todo'
        CHECK (length(trim(status)) > 0),
    version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1 AND version <= 9007199254740991),
    claimed_by_seat_id TEXT REFERENCES seat_instances(seat_id) ON DELETE SET NULL,
    assignee_seen_version INTEGER NOT NULL DEFAULT 0
        CHECK (assignee_seen_version >= 0 AND assignee_seen_version <= 9007199254740991),
    last_root_causal_id TEXT REFERENCES causal_roots(root_id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
    updated_at TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0)
);

CREATE TABLE whiteboard_artifacts (
    artifact_id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    sha256 TEXT NOT NULL CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-fA-F]*'),
    byte_size INTEGER NOT NULL CHECK (byte_size >= 0 AND byte_size <= 9007199254740991),
    mime_type TEXT NOT NULL,
    provenance_kind TEXT NOT NULL CHECK (provenance_kind IN ('repository', 'generated')),
    generated_producer TEXT,
    source_branch TEXT,
    source_commit_sha TEXT,
    source_rel_path TEXT NOT NULL,
    pinned_by_seat_id TEXT REFERENCES seat_instances(seat_id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
    CHECK (
        provenance_kind = 'generated' OR (
            source_branch IS NOT NULL AND source_commit_sha IS NOT NULL
        )
    )
);

-- =============================================================================
-- 8. Measurement ledgers & activity log
-- =============================================================================

CREATE TABLE account_quotas (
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

CREATE TABLE quota_history (
    history_id INTEGER PRIMARY KEY AUTOINCREMENT,
    provider TEXT NOT NULL,
    account_id TEXT NOT NULL,
    limit_bucket TEXT NOT NULL,
    utilization REAL CHECK (utilization IS NULL OR utilization BETWEEN 0.0 AND 1.0),
    resets_at TEXT,
    observed_at TEXT NOT NULL,
    observed_at_ms INTEGER NOT NULL,
    source TEXT NOT NULL,
    confidence TEXT NOT NULL
);

CREATE TABLE usage_samples (
    id TEXT PRIMARY KEY NOT NULL,
    seat_id TEXT NOT NULL REFERENCES seat_instances(seat_id) ON DELETE CASCADE,
    harness TEXT NOT NULL CHECK (length(trim(harness)) > 0),
    model_slug TEXT NOT NULL,
    actual_model TEXT,
    connection_id TEXT REFERENCES harness_sessions(connection_id) ON DELETE SET NULL,
    project_id TEXT,
    harness_turn_id TEXT NOT NULL,
    child_key TEXT NOT NULL DEFAULT '',
    source_frame_id TEXT NOT NULL,
    accounting_mode TEXT NOT NULL CHECK (accounting_mode IN ('delta', 'cumulative_watermark')),
    input_tokens INTEGER NOT NULL DEFAULT 0 CHECK (input_tokens >= 0 AND input_tokens <= 9007199254740991),
    output_tokens INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0 AND output_tokens <= 9007199254740991),
    cache_read_tokens INTEGER NOT NULL DEFAULT 0 CHECK (cache_read_tokens >= 0 AND cache_read_tokens <= 9007199254740991),
    cache_write_tokens INTEGER NOT NULL DEFAULT 0 CHECK (cache_write_tokens >= 0 AND cache_write_tokens <= 9007199254740991),
    estimated_cost_usd REAL CHECK (estimated_cost_usd IS NULL OR estimated_cost_usd >= 0.0),
    cost_source TEXT GENERATED ALWAYS AS (
        CASE WHEN estimated_cost_usd IS NULL THEN 'none' ELSE 'reported' END
    ) VIRTUAL,
    observed_at TEXT NOT NULL,
    observed_at_ms INTEGER NOT NULL CHECK (observed_at_ms >= 0),
    UNIQUE (seat_id, harness_turn_id, child_key, source_frame_id)
);

CREATE TABLE session_context_metrics (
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

CREATE TABLE reward_events (
    reward_id TEXT PRIMARY KEY NOT NULL,
    harness TEXT NOT NULL CHECK (length(trim(harness)) > 0),
    model_slug TEXT NOT NULL,
    canonical_model_family TEXT NOT NULL,
    seat_id TEXT REFERENCES seat_instances(seat_id) ON DELETE SET NULL,
    amount INTEGER NOT NULL CHECK (amount >= -1000000 AND amount <= 1000000),
    snack_type TEXT NOT NULL CHECK (length(trim(snack_type)) > 0),
    rating INTEGER CHECK (rating IS NULL OR (rating >= 1 AND rating <= 5)),
    note TEXT,
    created_at TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0)
);

CREATE VIEW model_career_view AS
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

CREATE TABLE activity_log (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (length(trim(kind)) > 0),
    created_at TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    project_id TEXT,
    seat_id TEXT,
    title TEXT NOT NULL,
    detail TEXT
);

-- =============================================================================
-- 9. Indexes
-- =============================================================================

CREATE INDEX activity_kind_history ON activity_log(kind);
CREATE INDEX activity_seat_history ON activity_log(seat_id);
CREATE INDEX activity_turn_search_order ON activity_log(created_at_ms, id) WHERE kind = 'turn_completed';
CREATE INDEX idx_activity_log_created_at ON activity_log(created_at_ms DESC, created_at DESC);
CREATE INDEX idx_activity_log_project_created ON activity_log(project_id, created_at_ms DESC);

CREATE INDEX approval_history_decisions ON approval_decisions(approval_id, decided_at_ms);
CREATE INDEX approvals_connection_turn ON approvals(connection_id, turn_id, child_id);
CREATE INDEX approvals_history ON approvals(created_at_ms, approval_id);
CREATE INDEX approvals_project_history ON approvals(project_id, created_at_ms, approval_id);
CREATE INDEX approvals_seat_history ON approvals(seat_id, created_at_ms, approval_id);
CREATE INDEX idx_approvals_pending ON approvals(decision_state, expires_at_ms) WHERE decision_state = 'pending';
CREATE INDEX idx_approvals_pending_seat ON approvals(seat_id, decision_state, expires_at_ms);

CREATE INDEX chat_operation_history ON chat_entries(operation_id, seq);
CREATE INDEX idx_chat_entries_streaming ON chat_entries(daemon_epoch) WHERE status = 'streaming';
CREATE INDEX idx_chat_entries_seat_seq ON chat_entries(seat_id, seq);
CREATE INDEX idx_chat_seat ON chat_entries(seat_id, project_id);
CREATE INDEX idx_chat_thread_seq ON chat_entries(thread_key, seq DESC);

CREATE INDEX harness_native_history ON harness_sessions(seat_id, harness_session_id, created_at_ms);

CREATE INDEX idx_active_seats_by_project ON seat_instances(project_id)
    WHERE lifecycle_state = 'active';
CREATE INDEX idx_seat_instances_desk ON seat_instances(seat_object_id) WHERE seat_object_id IS NOT NULL;
CREATE UNIQUE INDEX idx_unique_active_lead_per_family_project
    ON seat_instances(project_id, canonical_model_family)
    WHERE seat_role = 'lead' AND lifecycle_state = 'active';
CREATE INDEX idx_town_objects_project ON town_objects(project_id) WHERE project_id IS NOT NULL;
CREATE INDEX idx_worktree_bindings_path ON worktree_bindings(worktree_path);

CREATE INDEX idx_causal_roots_origin ON causal_roots(origin_root_id, project_id) WHERE origin_root_id IS NOT NULL;
CREATE INDEX idx_chain_activity ON causal_roots(activity_ms DESC, root_id DESC);

CREATE INDEX idx_inbox_chain ON agent_inbox(root_id, state, target_seat_id);
CREATE INDEX idx_inbox_events ON agent_inbox(event_pending) WHERE event_pending = 1;
CREATE INDEX idx_inbox_op ON agent_inbox(delivered_op_id) WHERE delivered_op_id IS NOT NULL;
CREATE INDEX idx_inbox_pending ON agent_inbox(target_seat_id, created_at_ms) WHERE state = 'pending';
CREATE INDEX inbox_search_order ON agent_inbox(created_at_ms, id) WHERE kind <> 'mention';

CREATE INDEX idx_managed_worktrees_project ON managed_worktrees(project_id, removed_at);

CREATE INDEX idx_operations_queued_all ON operations(seat_id, queue_priority, created_at_ms)
    WHERE state = 'queued';
CREATE INDEX idx_operations_reconcile ON operations(daemon_epoch, state);
CREATE INDEX idx_operations_root_causal ON operations(root_causal_id);
CREATE INDEX idx_operations_seat_session_started ON operations(seat_id, harness_session_id, started_at_ms);
CREATE INDEX idx_operations_steered_into ON operations(steered_into_operation_id)
    WHERE steered_into_operation_id IS NOT NULL;
CREATE UNIQUE INDEX idx_unique_live_operation_per_seat_thread
    ON operations(seat_id, target_thread_key)
    WHERE state IN ('dispatching', 'accepted', 'cancelling', 'indeterminate');
CREATE INDEX operations_history ON operations(created_at_ms, op_id);
CREATE INDEX operations_project_history ON operations(project_id, created_at_ms, op_id);
CREATE INDEX operations_prompt_queue ON operations(seat_id, queue_priority, created_at_ms)
    WHERE state = 'queued' AND kind = 'user_prompt';
CREATE INDEX operations_review_order ON operations(seat_id, started_at_ms DESC, op_id DESC)
    WHERE harness_turn_id IS NOT NULL;
CREATE INDEX operations_seat_history ON operations(seat_id, created_at_ms, op_id);
CREATE INDEX operations_session_turn ON operations(connection_id, harness_turn_id, target_thread_key);

CREATE INDEX idx_project_action_runs_history ON project_action_runs(action_id, started_at_ms);
CREATE UNIQUE INDEX idx_project_action_single_run ON project_action_runs(action_id) WHERE state = 'running';
CREATE INDEX idx_project_actions_order ON project_actions(project_id, position, id);

CREATE INDEX idx_messages_seat ON messages(seat_id);
CREATE INDEX messages_search_order ON messages(created_at_ms, id) WHERE role IN ('user', 'assistant');
CREATE INDEX idx_tool_calls_seat ON tool_calls(seat_id);

CREATE INDEX prompt_attachment_digests ON prompt_attachments(sha256);
CREATE INDEX prompt_attachment_refs ON operation_attachments(attachment_id);

CREATE INDEX idx_whiteboard_tasks_project ON whiteboard_tasks(project_id, created_at_ms ASC);
CREATE INDEX quests_search_order ON whiteboard_tasks(updated_at_ms, task_id);
CREATE INDEX idx_whiteboard_artifacts_project ON whiteboard_artifacts(project_id, created_at_ms DESC);

CREATE INDEX idx_reward_events_family_created ON reward_events(canonical_model_family, created_at_ms DESC, reward_id DESC);

CREATE INDEX quota_history_retention ON quota_history(observed_at_ms, history_id);
CREATE INDEX quota_window_history ON quota_history(provider, account_id, limit_bucket, observed_at_ms, history_id);

CREATE INDEX usage_connection_turn ON usage_samples(connection_id, harness_turn_id, child_key);
CREATE INDEX usage_history ON usage_samples(observed_at_ms, id) WHERE harness_turn_id != '__watermark__';
CREATE INDEX usage_project_history ON usage_samples(project_id, observed_at_ms, id) WHERE harness_turn_id != '__watermark__';
CREATE INDEX usage_seat_history ON usage_samples(seat_id, observed_at_ms, id) WHERE harness_turn_id != '__watermark__';
CREATE INDEX usage_seat_turn ON usage_samples(seat_id, harness_turn_id, child_key);

CREATE UNIQUE INDEX idx_whiteboard_native_projection_dedup
    ON whiteboard_posts(project_id, source_instance_id, native_object_id)
    WHERE channel = 'native_projection';
CREATE INDEX idx_whiteboard_project_channel_seq ON whiteboard_posts(project_id, channel, seq);
CREATE INDEX whiteboard_search_order ON whiteboard_posts(created_at_ms, post_id);

-- =============================================================================
-- 10. Triggers
-- =============================================================================

CREATE TRIGGER approval_project_at_request AFTER INSERT ON approvals
WHEN NEW.project_id IS NULL
BEGIN
    UPDATE approvals SET project_id = (SELECT project_id FROM seat_instances WHERE seat_id = NEW.seat_id)
    WHERE approval_id = NEW.approval_id;
END;

CREATE TRIGGER inbox_chain_insert AFTER INSERT ON agent_inbox
BEGIN
    UPDATE causal_roots SET revision = revision + 1, activity_ms = MAX(activity_ms, NEW.created_at_ms)
    WHERE root_id = NEW.root_id;
END;

CREATE TRIGGER inbox_chain_turn AFTER UPDATE OF state ON operations
WHEN NEW.state != OLD.state
BEGIN
    UPDATE causal_roots SET revision = revision + 1,
        activity_ms = MAX(activity_ms, COALESCE(NEW.terminal_at_ms, NEW.created_at_ms)),
        turns = turns + CASE WHEN NEW.kind = 'agent_wake' AND NEW.state = 'accepted' AND OLD.state = 'dispatching' THEN 1 ELSE 0 END,
        last_turn_ms = CASE WHEN NEW.kind = 'agent_wake' AND NEW.state = 'accepted' AND OLD.state = 'dispatching'
            THEN MAX(COALESCE((SELECT MIN(i.delivered_at_ms) FROM agent_inbox i
                WHERE delivered_op_id = NEW.op_id AND state = 'woke'), NEW.created_at_ms),
                      COALESCE(last_turn_ms, 0)) ELSE last_turn_ms END
    WHERE (root_id = NEW.root_causal_id AND revision > 0)
       OR root_id IN (SELECT root_id FROM agent_inbox WHERE delivered_op_id = NEW.op_id);
    INSERT OR IGNORE INTO chain_milestones (root_id, project_id, turns)
    SELECT root_id, project_id, turns FROM causal_roots
    WHERE root_id = NEW.root_causal_id AND project_id IS NOT NULL AND NEW.kind = 'agent_wake'
      AND OLD.state = 'dispatching' AND NEW.state = 'accepted'
      AND (turns = 50 OR (turns > 0 AND turns % 100 = 0));
END;

CREATE TRIGGER inbox_chain_update AFTER UPDATE OF state, wait_reason, next_start_ms ON agent_inbox
BEGIN
    UPDATE agent_inbox SET event_pending = 1 WHERE id = NEW.id AND NEW.state != OLD.state;
    UPDATE causal_roots SET revision = revision + 1, activity_ms = MAX(activity_ms, COALESCE(NEW.delivered_at_ms, 0))
    WHERE root_id = NEW.root_id;
END;

CREATE TRIGGER operations_project_at_admission AFTER INSERT ON operations
WHEN NEW.project_id IS NULL
BEGIN
    UPDATE operations SET project_id = (SELECT project_id FROM seat_instances WHERE seat_id = NEW.seat_id)
    WHERE op_id = NEW.op_id;
END;

CREATE TRIGGER trg_harness_sessions_integer_guard_insert
BEFORE INSERT ON harness_sessions
BEGIN
    SELECT CASE
        WHEN typeof(NEW.daemon_epoch) != 'integer'
          OR typeof(NEW.conn_gen) != 'integer'
          OR typeof(NEW.created_at_ms) != 'integer'
        THEN RAISE(ABORT, 'harness_sessions daemon_epoch, conn_gen, and created_at_ms must have integer storage class')
    END;
END;

CREATE TRIGGER trg_harness_sessions_integer_guard_update
BEFORE UPDATE ON harness_sessions
BEGIN
    SELECT CASE
        WHEN typeof(NEW.daemon_epoch) != 'integer'
          OR typeof(NEW.conn_gen) != 'integer'
          OR typeof(NEW.created_at_ms) != 'integer'
        THEN RAISE(ABORT, 'harness_sessions daemon_epoch, conn_gen, and created_at_ms must have integer storage class')
    END;
END;

CREATE TRIGGER trg_operations_integer_guard_insert
BEFORE INSERT ON operations
BEGIN
    SELECT CASE
        WHEN typeof(NEW.daemon_epoch) != 'integer'
          OR (NEW.conn_gen IS NOT NULL AND typeof(NEW.conn_gen) != 'integer')
          OR typeof(NEW.created_at_ms) != 'integer'
        THEN RAISE(ABORT, 'operations daemon_epoch, conn_gen, and created_at_ms must have integer storage class')
    END;
END;

CREATE TRIGGER trg_operations_integer_guard_update
BEFORE UPDATE OF daemon_epoch, conn_gen, created_at_ms ON operations
BEGIN
    SELECT CASE
        WHEN typeof(NEW.daemon_epoch) != 'integer'
          OR (NEW.conn_gen IS NOT NULL AND typeof(NEW.conn_gen) != 'integer')
          OR typeof(NEW.created_at_ms) != 'integer'
        THEN RAISE(ABORT, 'operations daemon_epoch, conn_gen, and created_at_ms must have integer storage class')
    END;
END;

CREATE TRIGGER trg_project_active_agent_cap_insert
BEFORE INSERT ON seat_instances
WHEN NEW.lifecycle_state = 'active' AND (
    SELECT COUNT(*) FROM seat_instances
    WHERE project_id = NEW.project_id AND lifecycle_state = 'active'
) >= 64
BEGIN
    SELECT RAISE(ABORT, 'project_active_agent_cap');
END;

CREATE TRIGGER trg_project_active_agent_cap_update
BEFORE UPDATE OF project_id, lifecycle_state ON seat_instances
WHEN NEW.lifecycle_state = 'active' AND (
    SELECT COUNT(*) FROM seat_instances
    WHERE project_id = NEW.project_id AND lifecycle_state = 'active'
      AND seat_id != NEW.seat_id
) >= 64
BEGIN
    SELECT RAISE(ABORT, 'project_active_agent_cap');
END;

CREATE TRIGGER trg_project_founding_anchor_added
AFTER INSERT ON town_objects
WHEN NEW.project_id IS NOT NULL AND NEW.kind IN ('coding_desk', 'rug_pod')
BEGIN
    UPDATE project_founding_requests SET anchored = 1 WHERE project_id = NEW.project_id;
END;

CREATE TRIGGER trg_project_founding_anchor_assigned
AFTER UPDATE OF project_id, kind ON town_objects
WHEN NEW.project_id IS NOT NULL AND NEW.kind IN ('coding_desk', 'rug_pod')
BEGIN
    UPDATE project_founding_requests SET anchored = 1 WHERE project_id = NEW.project_id;
END;

CREATE TRIGGER trg_projects_topology_integrity_insert
BEFORE INSERT ON projects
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

CREATE TRIGGER trg_projects_topology_integrity_update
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

CREATE TRIGGER trg_reward_events_no_update
BEFORE UPDATE ON reward_events
WHEN NOT (
    OLD.seat_id IS NOT NULL AND NEW.seat_id IS NULL
    AND NEW.reward_id = OLD.reward_id
    AND NEW.harness = OLD.harness
    AND NEW.model_slug = OLD.model_slug
    AND NEW.canonical_model_family = OLD.canonical_model_family
    AND NEW.amount = OLD.amount
    AND NEW.snack_type = OLD.snack_type
    AND NEW.rating IS OLD.rating
    AND NEW.note IS OLD.note
    AND NEW.created_at = OLD.created_at
    AND NEW.created_at_ms = OLD.created_at_ms
)
BEGIN
    SELECT RAISE(ABORT, 'reward_events rows are immutable; delete explicitly instead of updating');
END;

CREATE TRIGGER trg_seat_delete_coordinator_guard
BEFORE DELETE ON seat_instances
WHEN EXISTS (
    SELECT 1 FROM projects p
    WHERE p.coordinator_seat_id = OLD.seat_id
)
BEGIN
    SELECT RAISE(ABORT, 'cannot delete seat while still referenced as projects.coordinator_seat_id');
END;

CREATE TRIGGER trg_seat_harness_family_immutable
BEFORE UPDATE OF harness, canonical_model_family ON seat_instances
WHEN NEW.harness != OLD.harness OR NEW.canonical_model_family != OLD.canonical_model_family
BEGIN
    SELECT RAISE(ABORT, 'seat harness and model family are immutable');
END;

CREATE TRIGGER trg_seat_instances_desk_project_insert
BEFORE INSERT ON seat_instances
WHEN NEW.seat_object_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM town_objects WHERE id = NEW.seat_object_id
        AND (project_id IS NULL OR project_id = NEW.project_id))
BEGIN
    SELECT RAISE(ABORT, 'seat station must be shared or belong to the same project');
END;

CREATE TRIGGER trg_seat_instances_desk_project_update
BEFORE UPDATE OF project_id, seat_object_id ON seat_instances
WHEN NEW.seat_object_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM town_objects WHERE id = NEW.seat_object_id
        AND (project_id IS NULL OR project_id = NEW.project_id))
BEGIN
    SELECT RAISE(ABORT, 'seat station must be shared or belong to the same project');
END;

CREATE TRIGGER trg_seat_retire_coordinator_guard
BEFORE UPDATE OF lifecycle_state, project_id ON seat_instances
WHEN (NEW.lifecycle_state != 'active' OR NEW.project_id != OLD.project_id)
  AND EXISTS (
      SELECT 1 FROM projects p
      WHERE p.coordinator_seat_id = OLD.seat_id
  )
BEGIN
    SELECT RAISE(ABORT, 'cannot retire or reassign a seat while still referenced as project coordinator_seat_id');
END;

CREATE TRIGGER trg_town_objects_desk_project_guard
BEFORE UPDATE OF project_id ON town_objects
WHEN EXISTS (
    SELECT 1 FROM seat_instances s
    WHERE s.seat_object_id = OLD.id
      AND NEW.project_id IS NOT NULL
      AND NEW.project_id != s.project_id
)
BEGIN
    SELECT RAISE(ABORT, 'cannot move a town_object referenced by seat_instances.seat_object_id to another project');
END;

CREATE TRIGGER trg_town_objects_whiteboard_delete_guard
BEFORE DELETE ON town_objects
WHEN EXISTS (
    SELECT 1 FROM projects p
    WHERE p.whiteboard_object_id = OLD.id
)
BEGIN
    SELECT RAISE(ABORT, 'cannot delete a town_object referenced as projects.whiteboard_object_id');
END;

CREATE TRIGGER trg_town_objects_whiteboard_guard
BEFORE UPDATE OF project_id, kind ON town_objects
WHEN EXISTS (
    SELECT 1 FROM projects p
    WHERE p.whiteboard_object_id = OLD.id
      AND (NEW.project_id IS NULL OR NEW.project_id != p.id OR NEW.kind != 'guild_whiteboard')
)
BEGIN
    SELECT RAISE(ABORT, 'cannot reassign or retype a town_object referenced as projects.whiteboard_object_id');
END;

CREATE TRIGGER trg_whiteboard_artifacts_immutable
BEFORE UPDATE ON whiteboard_artifacts
WHEN NOT (
    OLD.pinned_by_seat_id IS NOT NULL AND NEW.pinned_by_seat_id IS NULL
    AND NEW.artifact_id = OLD.artifact_id
    AND NEW.project_id = OLD.project_id
    AND NEW.title = OLD.title
    AND NEW.sha256 = OLD.sha256
    AND NEW.byte_size = OLD.byte_size
    AND NEW.mime_type = OLD.mime_type
    AND NEW.provenance_kind = OLD.provenance_kind
    AND NEW.generated_producer IS OLD.generated_producer
    AND NEW.source_branch IS OLD.source_branch
    AND NEW.source_commit_sha IS OLD.source_commit_sha
    AND NEW.source_rel_path = OLD.source_rel_path
    AND NEW.created_at = OLD.created_at
    AND NEW.created_at_ms = OLD.created_at_ms
)
BEGIN
    SELECT RAISE(ABORT, 'whiteboard_artifacts rows are content-addressed and immutable');
END;

CREATE TRIGGER trg_whiteboard_cursors_integrity_insert
BEFORE INSERT ON whiteboard_cursors
BEGIN
    SELECT CASE
        WHEN typeof(NEW.last_read_seq) != 'integer'
        THEN RAISE(ABORT, 'whiteboard_cursors.last_read_seq must have integer storage class')
    END;
    SELECT CASE
        WHEN NOT EXISTS (
            SELECT 1 FROM seat_instances
            WHERE seat_id = NEW.seat_id AND project_id = NEW.project_id
        )
        THEN RAISE(ABORT, 'whiteboard_cursors seat must belong to project')
    END;
END;

CREATE TRIGGER trg_whiteboard_cursors_integrity_update
BEFORE UPDATE ON whiteboard_cursors
BEGIN
    SELECT CASE
        WHEN typeof(NEW.last_read_seq) != 'integer'
        THEN RAISE(ABORT, 'whiteboard_cursors.last_read_seq must have integer storage class')
    END;
    SELECT CASE
        WHEN NOT EXISTS (
            SELECT 1 FROM seat_instances
            WHERE seat_id = NEW.seat_id AND project_id = NEW.project_id
        )
        THEN RAISE(ABORT, 'whiteboard_cursors seat must belong to project')
    END;
END;

CREATE TRIGGER trg_worktree_bindings_integer_guard_insert
BEFORE INSERT ON worktree_bindings
BEGIN
    SELECT CASE
        WHEN typeof(NEW.writer_lease_epoch) != 'integer'
        THEN RAISE(ABORT, 'worktree_bindings.writer_lease_epoch must have integer storage class')
    END;
END;

CREATE TRIGGER trg_worktree_bindings_integer_guard_update
BEFORE UPDATE ON worktree_bindings
BEGIN
    SELECT CASE
        WHEN typeof(NEW.writer_lease_epoch) != 'integer'
        THEN RAISE(ABORT, 'worktree_bindings.writer_lease_epoch must have integer storage class')
    END;
END;

CREATE TRIGGER trg_worktree_lease_delete_guard
BEFORE DELETE ON worktree_bindings
WHEN OLD.lease_holder_connection_id IS NOT NULL
  AND OLD.process_tree_verified_dead = 0
BEGIN
    SELECT RAISE(ABORT, 'cannot delete active worktree writer lease before OS-verified process tree termination');
END;

CREATE TRIGGER trg_worktree_lease_insert_guard
BEFORE INSERT ON worktree_bindings
WHEN NEW.lease_holder_connection_id IS NOT NULL
BEGIN
    SELECT CASE
        WHEN NEW.process_tree_verified_dead != 0
        THEN RAISE(ABORT, 'active held worktree writer lease must start with process_tree_verified_dead = 0')
    END;
    SELECT CASE
        WHEN NEW.process_tree_id IS NULL OR length(trim(NEW.process_tree_id)) = 0
        THEN RAISE(ABORT, 'active held worktree writer lease requires a non-empty process_tree_id')
    END;
    SELECT CASE
        WHEN typeof(NEW.writer_lease_epoch) != 'integer' OR NEW.writer_lease_epoch < 1
        THEN RAISE(ABORT, 'active held worktree writer lease requires an integer writer_lease_epoch >= 1')
    END;
    SELECT CASE
        WHEN NOT EXISTS (
            SELECT 1 FROM harness_sessions hs
            WHERE hs.connection_id = NEW.lease_holder_connection_id
              AND hs.seat_id = NEW.seat_id
              AND hs.daemon_epoch = NEW.writer_lease_epoch
              AND hs.closed_at IS NULL
        )
        THEN RAISE(ABORT, 'worktree writer lease holder must be an open harness session for the same seat and epoch')
    END;
END;

CREATE TRIGGER trg_worktree_lease_release_guard
BEFORE UPDATE ON worktree_bindings
WHEN OLD.lease_holder_connection_id IS NOT NULL
  AND OLD.process_tree_verified_dead = 0
  AND (
      NEW.lease_holder_connection_id IS NULL
      OR NEW.lease_holder_connection_id != OLD.lease_holder_connection_id
      OR NEW.released_at IS NOT NULL
      OR COALESCE(NEW.process_tree_id, '') != COALESCE(OLD.process_tree_id, '')
  )
BEGIN
    SELECT RAISE(ABORT, 'cannot release, reassign, or mutate held worktree writer lease before OS-verified process tree termination');
END;

CREATE TRIGGER usage_project_at_observation AFTER INSERT ON usage_samples
WHEN NEW.project_id IS NULL
BEGIN
    UPDATE usage_samples SET project_id = (SELECT project_id FROM seat_instances WHERE seat_id = NEW.seat_id)
    WHERE id = NEW.id;
END;
