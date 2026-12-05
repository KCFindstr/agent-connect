ALTER TABLE agent_presets ADD COLUMN effort TEXT;
ALTER TABLE agent_presets ADD COLUMN deleted_at TEXT;
ALTER TABLE seat_instances ADD COLUMN effort TEXT;
ALTER TABLE seat_instances ADD COLUMN user_asleep INTEGER NOT NULL DEFAULT 0 CHECK (user_asleep IN (0, 1));

INSERT OR IGNORE INTO agent_presets (id, name, harness, canonical_model_family, model_slug, character_skin_id)
VALUES ('preset-gpt', 'GPT (Codex)', 'codex', 'gpt', 'gpt-5.4', 'gpt'),
       ('preset-claude', 'Claude (Claude Code)', 'claude_code', 'claude', 'claude-sonnet-4-5', 'claude'),
       ('preset-gemini', 'Gemini (ACP)', 'acp', 'gemini', 'gemini-2.5-pro', 'gemini');

CREATE TABLE seat_creation_requests (
    client_request_id TEXT PRIMARY KEY NOT NULL,
    draft_json TEXT NOT NULL,
    seat_id TEXT NOT NULL REFERENCES seat_instances(seat_id) ON DELETE RESTRICT
);

DROP INDEX idx_unique_active_lead_per_family_project;
CREATE INDEX idx_active_lead_per_family_project
    ON seat_instances (project_id, canonical_model_family)
    WHERE seat_role = 'lead' AND lifecycle_state = 'active';

CREATE TRIGGER trg_seat_lead_limit_insert
BEFORE INSERT ON seat_instances
WHEN NEW.seat_role = 'lead' AND NEW.lifecycle_state = 'active'
    AND (SELECT allow_multiple_seats_per_family FROM projects WHERE id = NEW.project_id) = 0
    AND EXISTS (SELECT 1 FROM seat_instances WHERE project_id = NEW.project_id
        AND canonical_model_family = NEW.canonical_model_family
        AND seat_role = 'lead' AND lifecycle_state = 'active')
BEGIN
    SELECT RAISE(ABORT, 'duplicate active lead per model family and project');
END;

CREATE TRIGGER trg_seat_lead_limit_update
BEFORE UPDATE OF project_id, canonical_model_family, seat_role, lifecycle_state ON seat_instances
WHEN NEW.seat_role = 'lead' AND NEW.lifecycle_state = 'active'
    AND (SELECT allow_multiple_seats_per_family FROM projects WHERE id = NEW.project_id) = 0
    AND EXISTS (SELECT 1 FROM seat_instances WHERE project_id = NEW.project_id
        AND canonical_model_family = NEW.canonical_model_family
        AND seat_role = 'lead' AND lifecycle_state = 'active' AND seat_id != NEW.seat_id)
BEGIN
    SELECT RAISE(ABORT, 'duplicate active lead per model family and project');
END;

CREATE TRIGGER trg_projects_lead_opt_out_guard
BEFORE UPDATE OF allow_multiple_seats_per_family ON projects
WHEN NEW.allow_multiple_seats_per_family = 0 AND OLD.allow_multiple_seats_per_family = 1
    AND EXISTS (SELECT 1 FROM seat_instances WHERE project_id = NEW.id
        AND seat_role = 'lead' AND lifecycle_state = 'active'
        GROUP BY canonical_model_family HAVING COUNT(*) > 1)
BEGIN
    SELECT RAISE(ABORT, 'cannot disable multiple seats while duplicate active leads exist');
END;

CREATE TRIGGER trg_seat_harness_family_immutable
BEFORE UPDATE OF harness, canonical_model_family ON seat_instances
WHEN NEW.harness != OLD.harness OR NEW.canonical_model_family != OLD.canonical_model_family
BEGIN
    SELECT RAISE(ABORT, 'seat harness and model family are immutable');
END;

-- The map supports shared stations as well as stations assigned to the seat's own project.
DROP TRIGGER trg_seat_instances_desk_project_insert;
DROP TRIGGER trg_seat_instances_desk_project_update;

CREATE TRIGGER trg_seat_instances_desk_project_insert
BEFORE INSERT ON seat_instances
WHEN NEW.seat_object_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM town_objects WHERE id = NEW.seat_object_id
        AND (project_id IS NULL OR project_id = NEW.project_id))
BEGIN
    SELECT RAISE(ABORT, 'seat station must be shared or belong to the same project');
END;

CREATE TRIGGER trg_seat_instances_desk_project_update
BEFORE UPDATE OF project_id, seat_object_id ON seat_instances
WHEN NEW.seat_object_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM town_objects WHERE id = NEW.seat_object_id
        AND (project_id IS NULL OR project_id = NEW.project_id))
BEGIN
    SELECT RAISE(ABORT, 'seat station must be shared or belong to the same project');
END;
