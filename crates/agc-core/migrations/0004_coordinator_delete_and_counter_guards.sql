-- Agent Connect: Re:Code — Migration v4 (P1-09, P1-15)
-- Executed atomically inside a single SQLite transaction alongside `schema_version = 4`.
-- Adds coordinator deletion guard (blocking dangling `projects.coordinator_seat_id`) and
-- integer storage class guards on `operations` epoch/generation counters.

-- 1. P1-09: Block deleting a seat while still referenced as `projects.coordinator_seat_id`.
DROP TRIGGER IF EXISTS trg_seat_delete_coordinator_guard;
CREATE TRIGGER trg_seat_delete_coordinator_guard
BEFORE DELETE ON seat_instances
WHEN EXISTS (
    SELECT 1 FROM projects p
    WHERE p.coordinator_seat_id = OLD.seat_id
)
BEGIN
    SELECT RAISE(ABORT, 'cannot delete seat while still referenced as projects.coordinator_seat_id');
END;

-- 2. P1-15: Enforce strict INTEGER storage class on `operations` daemon_epoch and conn_gen.
DROP TRIGGER IF EXISTS trg_operations_integer_guard_insert;
CREATE TRIGGER trg_operations_integer_guard_insert
BEFORE INSERT ON operations
BEGIN
    SELECT CASE
        WHEN typeof(NEW.daemon_epoch) != 'integer'
          OR (NEW.conn_gen IS NOT NULL AND typeof(NEW.conn_gen) != 'integer')
          OR typeof(NEW.created_at_ms) != 'integer'
        THEN RAISE(ABORT, 'operations daemon_epoch, conn_gen, and created_at_ms must have integer storage class')
    END;
END;

DROP TRIGGER IF EXISTS trg_operations_integer_guard_update;
CREATE TRIGGER trg_operations_integer_guard_update
BEFORE UPDATE OF daemon_epoch, conn_gen, created_at_ms ON operations
BEGIN
    SELECT CASE
        WHEN typeof(NEW.daemon_epoch) != 'integer'
          OR (NEW.conn_gen IS NOT NULL AND typeof(NEW.conn_gen) != 'integer')
          OR typeof(NEW.created_at_ms) != 'integer'
        THEN RAISE(ABORT, 'operations daemon_epoch, conn_gen, and created_at_ms must have integer storage class')
    END;
END;
