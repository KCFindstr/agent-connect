-- A turn that a CLI's usage limit stopped, to be continued when the limit resets. One per agent:
-- a newer turn replaces or removes it.
-- Additive: a new table only.

CREATE TABLE quota_resumes (
    seat_id TEXT PRIMARY KEY NOT NULL REFERENCES seat_instances(seat_id) ON DELETE CASCADE,
    -- The stopped turn, and the CLI session it must continue in.
    operation_id TEXT NOT NULL REFERENCES operations(op_id) ON DELETE CASCADE,
    turn_id TEXT NOT NULL,
    harness_session_id TEXT NOT NULL,
    -- The limit as the CLI reported it (`AuthState`).
    hold_json TEXT NOT NULL CHECK (json_valid(hold_json)),
    -- The operation that continues it, once queued.
    continued_by TEXT,
    created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0)
);
