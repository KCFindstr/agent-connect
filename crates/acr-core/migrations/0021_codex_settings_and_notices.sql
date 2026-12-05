ALTER TABLE projects ADD COLUMN codex_settings_accepted TEXT;

CREATE TABLE seat_notice_receipts (
    receipt_key TEXT PRIMARY KEY,
    recorded_at_ms INTEGER NOT NULL
);

ALTER TABLE activity_log RENAME TO activity_log_previous;

CREATE TABLE activity_log (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN (
        'turn_started',
        'turn_completed',
        'agent_wake_started',
        'agent_wake_waiting',
        'approval_requested',
        'approval_resolved',
        'subagent_spawned',
        'subagent_finished',
        'whiteboard_updated',
        'reward_granted',
        'build_edited',
        'seat_notice'
    )),
    created_at TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    project_id TEXT,
    seat_id TEXT,
    title TEXT NOT NULL,
    detail TEXT
);

INSERT INTO activity_log (rowid, id, kind, created_at, created_at_ms, project_id, seat_id, title, detail)
SELECT rowid, id, kind, created_at, created_at_ms, project_id, seat_id, title, detail
FROM activity_log_previous;
DROP TABLE activity_log_previous;

CREATE INDEX idx_activity_log_created_at ON activity_log (created_at_ms DESC, created_at DESC);
CREATE INDEX idx_activity_log_project_created ON activity_log (project_id, created_at_ms DESC);
CREATE INDEX activity_project_history ON activity_log(project_id);
CREATE INDEX activity_seat_history ON activity_log(seat_id);
CREATE INDEX activity_kind_history ON activity_log(kind);
