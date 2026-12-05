-- Which daemon process ran an epoch, so a later start can prove that its agents' processes are gone.
CREATE TABLE IF NOT EXISTS daemon_runs (
    daemon_epoch INTEGER PRIMARY KEY NOT NULL CHECK (daemon_epoch >= 1),
    pid INTEGER NOT NULL CHECK (pid >= 1),
    process_started TEXT NOT NULL,
    recorded_at TEXT NOT NULL
);

-- Set only after the operating system confirmed that the turn's process tree ended and its
-- workspace lease was released. The outcome of the turn stays unknown.
ALTER TABLE operations ADD COLUMN process_ended INTEGER NOT NULL DEFAULT 0
    CHECK (process_ended IN (0, 1));

-- Worktrees this app created. Rows outlive the seat and the project, so nothing on disk is lost.
CREATE TABLE IF NOT EXISTS managed_worktrees (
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
CREATE INDEX IF NOT EXISTS idx_managed_worktrees_project
    ON managed_worktrees (project_id, removed_at);

-- A seat whose next prompt waits for a folder that another seat is working in.
CREATE TABLE IF NOT EXISTS workspace_waits (
    seat_id TEXT PRIMARY KEY NOT NULL REFERENCES seat_instances(seat_id) ON DELETE CASCADE,
    workspace_path TEXT NOT NULL,
    since TEXT NOT NULL
);
