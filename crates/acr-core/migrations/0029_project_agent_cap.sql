DROP TRIGGER IF EXISTS trg_seat_worker_opt_in_and_cap;
DROP TRIGGER IF EXISTS trg_seat_worker_opt_in_and_cap_update;
DROP TRIGGER IF EXISTS trg_projects_opt_out_guard;
DROP TRIGGER IF EXISTS trg_projects_lead_opt_out_guard;
DROP TRIGGER IF EXISTS trg_seat_lead_limit_insert;
DROP TRIGGER IF EXISTS trg_seat_lead_limit_update;

-- Older opt-in projects could have several leads. Preserve the first lead and every seat.
UPDATE seat_instances
SET seat_role = 'worker'
WHERE lifecycle_state = 'active' AND seat_role = 'lead'
  AND rowid NOT IN (
      SELECT MIN(rowid) FROM seat_instances
      WHERE lifecycle_state = 'active' AND seat_role = 'lead'
      GROUP BY project_id, canonical_model_family
  );

DROP INDEX IF EXISTS idx_active_lead_per_family_project;
CREATE UNIQUE INDEX idx_unique_active_lead_per_family_project
    ON seat_instances (project_id, canonical_model_family)
    WHERE seat_role = 'lead' AND lifecycle_state = 'active';

-- Keep in sync with MAX_ACTIVE_AGENTS_PER_PROJECT. The migration is immutable once deployed.
CREATE INDEX idx_active_seats_by_project ON seat_instances (project_id)
    WHERE lifecycle_state = 'active';

CREATE TRIGGER trg_project_active_agent_cap_insert
BEFORE INSERT ON seat_instances
WHEN NEW.lifecycle_state = 'active' AND (
    SELECT COUNT(*) FROM seat_instances
    WHERE project_id = NEW.project_id AND lifecycle_state = 'active'
) >= 64
BEGIN
    SELECT RAISE(ABORT, 'project_active_agent_cap');
END;

CREATE TRIGGER trg_project_active_agent_cap_update
BEFORE UPDATE OF project_id, lifecycle_state ON seat_instances
WHEN NEW.lifecycle_state = 'active' AND (
    SELECT COUNT(*) FROM seat_instances
    WHERE project_id = NEW.project_id AND lifecycle_state = 'active'
      AND seat_id != NEW.seat_id
) >= 64
BEGIN
    SELECT RAISE(ABORT, 'project_active_agent_cap');
END;

UPDATE projects SET allow_multiple_seats_per_family = 1;
