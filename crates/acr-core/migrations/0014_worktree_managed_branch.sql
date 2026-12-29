-- Track whether a worktree branch was created by Agent Connect so custom
-- `worktree_branch_prefix` values auto-clean merged app-created branches
-- without ever deleting user-created branches (`ef64191b`).
ALTER TABLE managed_worktrees
    ADD COLUMN branch_created_by_app INTEGER NOT NULL DEFAULT 0 CHECK (branch_created_by_app IN (0, 1));

UPDATE managed_worktrees
SET branch_created_by_app = 1
WHERE branch_ref GLOB 'refs/heads/acr/*';
