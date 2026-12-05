CREATE TABLE project_founding_requests (
    client_request_id TEXT PRIMARY KEY NOT NULL,
    draft_json TEXT NOT NULL CHECK (json_valid(draft_json)),
    project_id TEXT UNIQUE REFERENCES projects(id) ON DELETE SET NULL,
    anchored INTEGER NOT NULL DEFAULT 0 CHECK (anchored IN (0, 1))
);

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

CREATE TABLE chat_entries (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT UNIQUE NOT NULL,
    seat_id TEXT NOT NULL REFERENCES seat_instances(seat_id) ON DELETE CASCADE,
    project_id TEXT NOT NULL,
    thread_key TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    daemon_epoch INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('streaming', 'completed', 'failed', 'interrupted', 'indeterminate')),
    truncated INTEGER NOT NULL CHECK (truncated IN (0, 1)),
    author_label TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX idx_chat_thread_seq ON chat_entries (thread_key, seq DESC);
CREATE INDEX idx_chat_seat ON chat_entries (seat_id, project_id);
