-- Agent Connect: Re:Code — Migration v3 (P0-02, P0-03, P0-04, P1-07, P1-09, P1-15, P1-18)
-- Executed atomically inside a single SQLite transaction alongside `schema_version = 3`.
-- Repairs existing v2 databases (fixing the broken `created_by_seat_id` trigger column),
-- enforces bidirectional topology & integer storage class invariants, adds approval delivery
-- claiming & resolution digest columns, monotonic whiteboard sequences, and durable undo log.

-- 1. P0-02: Repair artifact-author RESTRICT parity trigger (`pinned_by_seat_id`, not `created_by_seat_id`).
DROP TRIGGER IF EXISTS trg_seat_instances_protect_pinned_artifacts;
CREATE TRIGGER trg_seat_instances_protect_pinned_artifacts
BEFORE DELETE ON seat_instances
WHEN EXISTS (
    SELECT 1 FROM whiteboard_artifacts WHERE pinned_by_seat_id = OLD.seat_id
)
BEGIN
    SELECT RAISE(ABORT, 'cannot delete seat referenced by immutable whiteboard_artifacts (ON DELETE RESTRICT parity)');
END;

-- 2. P0-03: Tighten worktree writer-lease insert guard to match session daemon_epoch as well.
DROP TRIGGER IF EXISTS trg_worktree_lease_insert_guard;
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

-- 3. P1-09: Bidirectional topology integrity (whiteboard deletion & seat-to-desk project consistency).
DROP TRIGGER IF EXISTS trg_town_objects_whiteboard_delete_guard;
CREATE TRIGGER trg_town_objects_whiteboard_delete_guard
BEFORE DELETE ON town_objects
WHEN EXISTS (
    SELECT 1 FROM projects p
    WHERE p.whiteboard_object_id = OLD.id
)
BEGIN
    SELECT RAISE(ABORT, 'cannot delete a town_object referenced as projects.whiteboard_object_id');
END;

DROP TRIGGER IF EXISTS trg_town_objects_desk_project_guard;
CREATE TRIGGER trg_town_objects_desk_project_guard
BEFORE UPDATE OF project_id ON town_objects
WHEN EXISTS (
    SELECT 1 FROM seat_instances s
    WHERE s.seat_object_id = OLD.id
      AND (NEW.project_id IS NULL OR NEW.project_id != s.project_id)
)
BEGIN
    SELECT RAISE(ABORT, 'cannot move a town_object referenced by seat_instances.seat_object_id to another project');
END;

DROP TRIGGER IF EXISTS trg_seat_instances_desk_project_insert;
CREATE TRIGGER trg_seat_instances_desk_project_insert
BEFORE INSERT ON seat_instances
WHEN NEW.seat_object_id IS NOT NULL
BEGIN
    SELECT CASE
        WHEN NOT EXISTS (
            SELECT 1 FROM town_objects o
            WHERE o.id = NEW.seat_object_id
              AND o.project_id = NEW.project_id
        )
        THEN RAISE(ABORT, 'seat_instances.seat_object_id must reference a town_object in the same project')
    END;
END;

DROP TRIGGER IF EXISTS trg_seat_instances_desk_project_update;
CREATE TRIGGER trg_seat_instances_desk_project_update
BEFORE UPDATE OF project_id, seat_object_id ON seat_instances
WHEN NEW.seat_object_id IS NOT NULL
BEGIN
    SELECT CASE
        WHEN NOT EXISTS (
            SELECT 1 FROM town_objects o
            WHERE o.id = NEW.seat_object_id
              AND o.project_id = NEW.project_id
        )
        THEN RAISE(ABORT, 'seat_instances.seat_object_id must reference a town_object in the same project')
    END;
END;

-- 4. P1-15: Enforce strict SQLite INTEGER storage class on epoch/generation counters (block REAL 1.5).
DROP TRIGGER IF EXISTS trg_harness_sessions_integer_guard_insert;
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

DROP TRIGGER IF EXISTS trg_harness_sessions_integer_guard_update;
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

DROP TRIGGER IF EXISTS trg_worktree_bindings_integer_guard_insert;
CREATE TRIGGER trg_worktree_bindings_integer_guard_insert
BEFORE INSERT ON worktree_bindings
BEGIN
    SELECT CASE
        WHEN typeof(NEW.writer_lease_epoch) != 'integer'
        THEN RAISE(ABORT, 'worktree_bindings.writer_lease_epoch must have integer storage class')
    END;
END;

DROP TRIGGER IF EXISTS trg_worktree_bindings_integer_guard_update;
CREATE TRIGGER trg_worktree_bindings_integer_guard_update
BEFORE UPDATE ON worktree_bindings
BEGIN
    SELECT CASE
        WHEN typeof(NEW.writer_lease_epoch) != 'integer'
        THEN RAISE(ABORT, 'worktree_bindings.writer_lease_epoch must have integer storage class')
    END;
END;

-- 5. P0-04: Full-resolution digest, single-flight delivery claim, and browser-session challenge binding.
ALTER TABLE approval_decisions ADD COLUMN resolution_digest TEXT;
ALTER TABLE approval_decisions ADD COLUMN delivery_claimed_at TEXT;
ALTER TABLE approval_decisions ADD COLUMN delivery_claimed_connection_id TEXT;
ALTER TABLE approval_decisions ADD COLUMN expected_daemon_epoch INTEGER;
ALTER TABLE approval_decisions ADD COLUMN expected_conn_gen INTEGER;

ALTER TABLE remote_approval_challenges ADD COLUMN session_id TEXT;

-- 6. P1-07: Monotonic per-project whiteboard sequence counter (prevents reuse after deletion).
CREATE TABLE IF NOT EXISTS whiteboard_project_sequences (
    project_id TEXT PRIMARY KEY NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    last_seq INTEGER NOT NULL DEFAULT 0 CHECK (typeof(last_seq) = 'integer' AND last_seq >= 0)
);

INSERT OR IGNORE INTO whiteboard_project_sequences (project_id, last_seq)
SELECT project_id, COALESCE(MAX(seq), 0)
FROM whiteboard_posts
GROUP BY project_id;

-- 7. P1-18: Durable Build-Mode Undo stack surviving daemon restart.
CREATE TABLE IF NOT EXISTS build_undo_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    description TEXT NOT NULL,
    inverse_request_json TEXT NOT NULL CHECK (json_valid(inverse_request_json)),
    created_at TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL CHECK (typeof(created_at_ms) = 'integer' AND created_at_ms >= 0)
);
