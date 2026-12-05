CREATE TABLE project_actions (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    icon TEXT,
    steps_json TEXT NOT NULL,
    inputs_json TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK(revision > 0),
    position INTEGER NOT NULL CHECK(position >= 0),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX idx_project_actions_order ON project_actions(project_id, position, id);

CREATE TABLE project_action_runs (
    run_id TEXT PRIMARY KEY,
    action_id TEXT NOT NULL REFERENCES project_actions(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    daemon_epoch INTEGER NOT NULL,
    principal_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('running', 'succeeded', 'failed', 'stopped', 'interrupted')),
    started_at_ms INTEGER NOT NULL,
    ended_at TEXT,
    operation_ids TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX idx_project_action_runs_history ON project_action_runs(action_id, started_at_ms);
CREATE UNIQUE INDEX idx_project_action_single_run ON project_action_runs(action_id) WHERE state = 'running';

ALTER TABLE operations ADD COLUMN steered_into_operation_id TEXT;
