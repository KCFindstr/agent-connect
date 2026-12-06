-- "No worktrees": agents share the project folder and take turns instead of each getting a worktree.
ALTER TABLE projects ADD COLUMN no_worktrees INTEGER NOT NULL DEFAULT 0 CHECK (no_worktrees IN (0, 1));
