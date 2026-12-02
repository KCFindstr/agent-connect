CREATE TABLE IF NOT EXISTS activity_log (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN (
        'turn_started',
        'turn_completed',
        'approval_requested',
        'approval_resolved',
        'subagent_spawned',
        'subagent_finished',
        'whiteboard_updated',
        'reward_granted',
        'build_edited'
    )),
    created_at TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    project_id TEXT,
    seat_id TEXT,
    title TEXT NOT NULL,
    detail TEXT
);

CREATE INDEX IF NOT EXISTS idx_activity_log_created_at
    ON activity_log (created_at_ms DESC, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_activity_log_project_created
    ON activity_log (project_id, created_at_ms DESC);
