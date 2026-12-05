PRAGMA legacy_alter_table = ON;

ALTER TABLE agent_presets RENAME TO agent_presets_previous;

CREATE TABLE agent_presets (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    harness TEXT NOT NULL CHECK (harness IN ('codex', 'claude_code', 'acp', 'byok')),
    canonical_model_family TEXT NOT NULL,
    model_slug TEXT NOT NULL,
    default_approval_mode TEXT NOT NULL DEFAULT 'manual'
        CHECK (default_approval_mode IN ('manual', 'auto_workspace', 'smart', 'full_control')),
    default_autonomy_mode TEXT NOT NULL DEFAULT 'work_focused'
        CHECK (default_autonomy_mode IN ('living', 'work_focused', 'silent')),
    character_skin_id TEXT NOT NULL,
    system_prompt_override TEXT
, effort TEXT, deleted_at TEXT);

INSERT INTO agent_presets SELECT * FROM agent_presets_previous;
DROP TABLE agent_presets_previous;

ALTER TABLE seat_instances RENAME TO seat_instances_previous;

CREATE TABLE seat_instances (
    seat_id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
    preset_id TEXT NOT NULL REFERENCES agent_presets(id) ON DELETE RESTRICT,
    display_name TEXT NOT NULL,
    harness TEXT NOT NULL CHECK (harness IN ('codex', 'claude_code', 'acp', 'byok')),
    canonical_model_family TEXT NOT NULL,
    model_slug TEXT NOT NULL,
    seat_role TEXT NOT NULL DEFAULT 'lead' CHECK (seat_role IN ('lead', 'worker')),
    lifecycle_state TEXT NOT NULL DEFAULT 'active' CHECK (lifecycle_state IN ('active', 'retired')),
    role_monogram TEXT,
    seat_object_id TEXT REFERENCES town_objects(id) ON DELETE SET NULL,
    approval_mode TEXT NOT NULL DEFAULT 'manual'
        CHECK (approval_mode IN ('manual', 'auto_workspace', 'smart', 'full_control')),
    autonomy_mode TEXT NOT NULL DEFAULT 'work_focused'
        CHECK (autonomy_mode IN ('living', 'work_focused', 'silent')),
    trust_profile TEXT NOT NULL DEFAULT 'untrusted'
        CHECK (trust_profile IN ('untrusted', 'user_trusted')),
    keep_warm INTEGER NOT NULL DEFAULT 0 CHECK (keep_warm IN (0, 1)),
    user_paused INTEGER NOT NULL DEFAULT 0 CHECK (user_paused IN (0, 1))
, effort TEXT, user_asleep INTEGER NOT NULL DEFAULT 0 CHECK (user_asleep IN (0, 1)));

INSERT INTO seat_instances SELECT * FROM seat_instances_previous;
DROP TABLE seat_instances_previous;

CREATE TRIGGER trg_seat_worker_opt_in_and_cap
BEFORE INSERT ON seat_instances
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
        ) >= 3
        THEN RAISE(ABORT, 'maximum 3 active seats per model family per project exceeded')
    END;
END;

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

CREATE TRIGGER trg_seat_instances_protect_pinned_artifacts
BEFORE DELETE ON seat_instances
WHEN EXISTS (
    SELECT 1 FROM whiteboard_artifacts WHERE pinned_by_seat_id = OLD.seat_id
)
BEGIN
    SELECT RAISE(ABORT, 'cannot delete seat referenced by immutable whiteboard_artifacts (ON DELETE RESTRICT parity)');
END;

CREATE TRIGGER trg_seat_delete_coordinator_guard
BEFORE DELETE ON seat_instances
WHEN EXISTS (
    SELECT 1 FROM projects p
    WHERE p.coordinator_seat_id = OLD.seat_id
)
BEGIN
    SELECT RAISE(ABORT, 'cannot delete seat while still referenced as projects.coordinator_seat_id');
END;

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

CREATE TRIGGER trg_seat_harness_family_immutable
BEFORE UPDATE OF harness, canonical_model_family ON seat_instances
WHEN NEW.harness != OLD.harness OR NEW.canonical_model_family != OLD.canonical_model_family
BEGIN
    SELECT RAISE(ABORT, 'seat harness and model family are immutable');
END;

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

PRAGMA legacy_alter_table = OFF;
