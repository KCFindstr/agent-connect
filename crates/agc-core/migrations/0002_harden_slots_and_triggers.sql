-- Agent Connect: Re:Code — Migration v2 (P0-02, P0-03, P0-04, P1-07, P1-09, P1-15, F10)
-- Executed atomically inside a single SQLite transaction alongside `schema_version = 2`.
-- Replaces legacy v1 indexes and triggers so upgraded v1 databases enforce the exact same
-- safety invariants as fresh v2 databases.

-- 0. Track explicit session closure on harness_sessions for call-time live fencing (P0-03, P0-08).
ALTER TABLE harness_sessions ADD COLUMN closed_at TEXT;

-- 1. Replace legacy v1 live-operation slot index (which previously blocked 2nd 'queued' prompt).
DROP INDEX IF EXISTS idx_unique_live_operation_per_seat_thread;
CREATE UNIQUE INDEX idx_unique_live_operation_per_seat_thread
    ON operations (seat_id, target_thread_key)
    WHERE state IN ('dispatching', 'accepted', 'cancelling', 'indeterminate');

-- 2. Replace legacy v1 writer-lease triggers to block invalid held inserts, reassignment,
--    timestamp/tree tampering while held, and direct/cascade DELETE until verified dead (P0-03).
DROP TRIGGER IF EXISTS trg_worktree_lease_insert_guard;
DROP TRIGGER IF EXISTS trg_worktree_lease_release_guard;
DROP TRIGGER IF EXISTS trg_worktree_lease_delete_guard;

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
        WHEN NOT EXISTS (
            SELECT 1 FROM harness_sessions hs
            WHERE hs.connection_id = NEW.lease_holder_connection_id
              AND hs.seat_id = NEW.seat_id
              AND hs.closed_at IS NULL
        )
        THEN RAISE(ABORT, 'worktree writer lease holder must be an open harness session for the same seat')
    END;
END;

CREATE TRIGGER trg_worktree_lease_release_guard
BEFORE UPDATE ON worktree_bindings
WHEN OLD.lease_holder_connection_id IS NOT NULL
  AND OLD.process_tree_verified_dead = 0
  AND (
      NEW.lease_holder_connection_id IS NULL
      OR NEW.lease_holder_connection_id != OLD.lease_holder_connection_id
      OR NEW.released_at IS NOT NULL
      OR COALESCE(NEW.process_tree_id, '') != COALESCE(OLD.process_tree_id, '')
  )
BEGIN
    SELECT RAISE(ABORT, 'cannot release, reassign, or mutate held worktree writer lease before OS-verified process tree termination');
END;

CREATE TRIGGER trg_worktree_lease_delete_guard
BEFORE DELETE ON worktree_bindings
WHEN OLD.lease_holder_connection_id IS NOT NULL
  AND OLD.process_tree_verified_dead = 0
BEGIN
    SELECT RAISE(ABORT, 'cannot delete active worktree writer lease before OS-verified process tree termination');
END;

-- 3. Strengthen topology triggers for both sides of project/seat/whiteboard relations (P1-09).
DROP TRIGGER IF EXISTS trg_projects_opt_out_guard;
CREATE TRIGGER trg_projects_opt_out_guard
BEFORE UPDATE OF allow_multiple_seats_per_family ON projects
WHEN OLD.allow_multiple_seats_per_family = 1
  AND NEW.allow_multiple_seats_per_family = 0
  AND EXISTS (
      SELECT 1 FROM seat_instances
      WHERE project_id = NEW.id
        AND seat_role = 'worker'
        AND lifecycle_state = 'active'
  )
BEGIN
    SELECT RAISE(ABORT, 'cannot disable allow_multiple_seats_per_family while active worker seats exist');
END;

DROP TRIGGER IF EXISTS trg_projects_topology_integrity_insert;
CREATE TRIGGER trg_projects_topology_integrity_insert
BEFORE INSERT ON projects
BEGIN
    SELECT CASE
        WHEN NEW.coordinator_seat_id IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM seat_instances
            WHERE seat_id = NEW.coordinator_seat_id
              AND project_id = NEW.id
              AND lifecycle_state = 'active'
        )
        THEN RAISE(ABORT, 'coordinator_seat_id must reference an active seat in the same project')
    END;
    SELECT CASE
        WHEN NEW.whiteboard_object_id IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM town_objects
            WHERE id = NEW.whiteboard_object_id
              AND project_id = NEW.id
              AND kind = 'guild_whiteboard'
        )
        THEN RAISE(ABORT, 'whiteboard_object_id must reference a guild_whiteboard in the same project')
    END;
END;

DROP TRIGGER IF EXISTS trg_seat_retire_coordinator_guard;
CREATE TRIGGER trg_seat_retire_coordinator_guard
BEFORE UPDATE OF lifecycle_state, project_id ON seat_instances
WHEN (NEW.lifecycle_state != 'active' OR NEW.project_id != OLD.project_id)
  AND EXISTS (
      SELECT 1 FROM projects p
      WHERE p.coordinator_seat_id = OLD.seat_id
  )
BEGIN
    SELECT RAISE(ABORT, 'cannot retire or reassign a seat while still referenced as project coordinator_seat_id');
END;

DROP TRIGGER IF EXISTS trg_town_objects_whiteboard_guard;
CREATE TRIGGER trg_town_objects_whiteboard_guard
BEFORE UPDATE OF project_id, kind ON town_objects
WHEN EXISTS (
    SELECT 1 FROM projects p
    WHERE p.whiteboard_object_id = OLD.id
      AND (NEW.project_id IS NULL OR NEW.project_id != p.id OR NEW.kind != 'guild_whiteboard')
)
BEGIN
    SELECT RAISE(ABORT, 'cannot reassign or retype a town_object referenced as projects.whiteboard_object_id');
END;

DROP TRIGGER IF EXISTS trg_seat_worker_opt_in_and_cap_update;
CREATE TRIGGER trg_seat_worker_opt_in_and_cap_update
BEFORE UPDATE OF project_id, canonical_model_family, seat_role, lifecycle_state ON seat_instances
WHEN NEW.lifecycle_state = 'active'
BEGIN
    SELECT CASE
        WHEN NEW.seat_role = 'worker' AND (
            SELECT allow_multiple_seats_per_family FROM projects WHERE id = NEW.project_id
        ) = 0
        THEN RAISE(ABORT, 'worker seats require project allow_multiple_seats_per_family = 1')
    END;
    SELECT CASE
        WHEN (
            SELECT COUNT(*) FROM seat_instances
            WHERE project_id = NEW.project_id
              AND canonical_model_family = NEW.canonical_model_family
              AND lifecycle_state = 'active'
              AND seat_id != NEW.seat_id
        ) >= 3
        THEN RAISE(ABORT, 'maximum 3 active seats per model family per project exceeded')
    END;
END;

-- 4. Ensure whiteboard_artifacts immutability & author RESTRICT parity on upgraded v1 DBs (P0-02, F10).
DROP TRIGGER IF EXISTS trg_whiteboard_artifacts_no_delete;
CREATE TRIGGER trg_whiteboard_artifacts_no_delete
BEFORE DELETE ON whiteboard_artifacts
BEGIN
    SELECT RAISE(ABORT, 'whiteboard_artifacts rows are immutable and cannot be replaced or deleted');
END;

DROP TRIGGER IF EXISTS trg_seat_instances_protect_pinned_artifacts;
CREATE TRIGGER trg_seat_instances_protect_pinned_artifacts
BEFORE DELETE ON seat_instances
WHEN EXISTS (
    SELECT 1 FROM whiteboard_artifacts WHERE pinned_by_seat_id = OLD.seat_id
)
BEGIN
    SELECT RAISE(ABORT, 'cannot delete seat referenced by immutable whiteboard_artifacts (ON DELETE RESTRICT parity)');
END;

-- 5. Enforce composite project membership & integer storage class on whiteboard_cursors (P1-07, P1-15).
DROP TRIGGER IF EXISTS trg_whiteboard_cursors_integrity_insert;
CREATE TRIGGER trg_whiteboard_cursors_integrity_insert
BEFORE INSERT ON whiteboard_cursors
BEGIN
    SELECT CASE
        WHEN typeof(NEW.last_read_seq) != 'integer'
        THEN RAISE(ABORT, 'whiteboard_cursors.last_read_seq must have integer storage class')
    END;
    SELECT CASE
        WHEN NOT EXISTS (
            SELECT 1 FROM seat_instances
            WHERE seat_id = NEW.seat_id AND project_id = NEW.project_id
        )
        THEN RAISE(ABORT, 'whiteboard_cursors seat must belong to project')
    END;
END;

DROP TRIGGER IF EXISTS trg_whiteboard_cursors_integrity_update;
CREATE TRIGGER trg_whiteboard_cursors_integrity_update
BEFORE UPDATE ON whiteboard_cursors
BEGIN
    SELECT CASE
        WHEN typeof(NEW.last_read_seq) != 'integer'
        THEN RAISE(ABORT, 'whiteboard_cursors.last_read_seq must have integer storage class')
    END;
    SELECT CASE
        WHEN NOT EXISTS (
            SELECT 1 FROM seat_instances
            WHERE seat_id = NEW.seat_id AND project_id = NEW.project_id
        )
        THEN RAISE(ABORT, 'whiteboard_cursors seat must belong to project')
    END;
END;

-- 6. Approval decision audit & resolution persistence table (idempotent on principal + client_request_id, P0-04).
CREATE TABLE IF NOT EXISTS approval_decisions (
    approval_id TEXT PRIMARY KEY NOT NULL REFERENCES approvals(approval_id) ON DELETE CASCADE,
    principal_id TEXT NOT NULL,
    client_request_id TEXT NOT NULL,
    chosen_choice TEXT NOT NULL,
    chosen_option_id TEXT,
    resolution_json TEXT,
    decided_at TEXT NOT NULL,
    decided_at_ms INTEGER NOT NULL CHECK (decided_at_ms >= 0),
    UNIQUE (principal_id, client_request_id)
);
