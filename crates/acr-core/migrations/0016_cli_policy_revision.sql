-- The public project revision orders UI snapshots and optimistic writes.
-- Only explicitly session-neutral edits preserve the CLI/MCP fence. All
-- existing revisions and all other policy increments still invalidate it.
ALTER TABLE projects ADD COLUMN session_neutral_updates INTEGER NOT NULL DEFAULT 0
    CHECK (session_neutral_updates >= 0 AND session_neutral_updates < policy_revision);
ALTER TABLE projects ADD COLUMN cli_policy_revision INTEGER
    GENERATED ALWAYS AS (policy_revision - session_neutral_updates) VIRTUAL;
