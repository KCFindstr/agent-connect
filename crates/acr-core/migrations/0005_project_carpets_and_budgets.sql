-- Agent Connect: Re:Code: Migration v5 (Project Carpet `rug_pod` station kind & per-project budget caps)
-- Executed atomically inside a single SQLite transaction alongside `schema_version = 5`
-- (with `PRAGMA foreign_keys = OFF` bracketed outside the transaction and `PRAGMA foreign_key_check`
-- verified inside before commit).

-- 1. Drop triggers on other tables that reference `town_objects` before rebuilding `town_objects`
--    (SQLite 12-step table-rebuild requirement so `ALTER TABLE ... RENAME TO` validates cleanly).
DROP TRIGGER IF EXISTS trg_projects_topology_integrity_insert;
DROP TRIGGER IF EXISTS trg_projects_topology_integrity_update;
DROP TRIGGER IF EXISTS trg_seat_instances_desk_project_insert;
DROP TRIGGER IF EXISTS trg_seat_instances_desk_project_update;

-- 2. Rebuild `town_objects` adding `'rug_pod'` to `kind` CHECK constraint while preserving all rows
--    and strict 4-direction axial rotation `rot IN 0..=3` (`0=SE, 1=SW, 2=NW, 3=NE`).
CREATE TABLE town_objects_v5 (
    id TEXT PRIMARY KEY NOT NULL,
    kind TEXT NOT NULL
        CHECK (kind IN (
            'coding_desk',
            'browser_bay',
            'drawing_corner',
            'research_nook',
            'guild_whiteboard',
            'quest_bell',
            'decor',
            'rug_pod'
        )),
    asset_id TEXT NOT NULL,
    gx INTEGER NOT NULL,
    gz INTEGER NOT NULL,
    rot INTEGER NOT NULL DEFAULT 0 CHECK (typeof(rot) = 'integer' AND rot >= 0 AND rot <= 3),
    project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
    metadata_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(metadata_json) AND json_type(metadata_json) = 'object')
);

INSERT INTO town_objects_v5 (id, kind, asset_id, gx, gz, rot, project_id, metadata_json)
SELECT
    id,
    kind,
    asset_id,
    gx,
    gz,
    CASE
        WHEN typeof(rot) IN ('integer', 'real') AND rot >= 0 AND rot <= 3
        THEN CAST(ROUND(rot) AS INTEGER)
        ELSE rot
    END,
    project_id,
    metadata_json
FROM town_objects;

DROP TABLE town_objects;
ALTER TABLE town_objects_v5 RENAME TO town_objects;

-- 3. Reinstall all topology integrity triggers on `town_objects`, `projects`, and `seat_instances`.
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

CREATE TRIGGER trg_town_objects_whiteboard_delete_guard
BEFORE DELETE ON town_objects
WHEN EXISTS (
    SELECT 1 FROM projects p
    WHERE p.whiteboard_object_id = OLD.id
)
BEGIN
    SELECT RAISE(ABORT, 'cannot delete a town_object referenced as projects.whiteboard_object_id');
END;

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

CREATE TRIGGER trg_projects_topology_integrity_update
BEFORE UPDATE OF coordinator_seat_id, whiteboard_object_id ON projects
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

-- 4. Add optional per-Project Pod budget limit columns configurable via `update_project`.
ALTER TABLE projects ADD COLUMN max_turns_per_hour INTEGER
    CHECK (max_turns_per_hour IS NULL OR (typeof(max_turns_per_hour) = 'integer' AND max_turns_per_hour >= 1 AND max_turns_per_hour <= 4294967295));
ALTER TABLE projects ADD COLUMN max_tokens_per_hour INTEGER
    CHECK (max_tokens_per_hour IS NULL OR (typeof(max_tokens_per_hour) = 'integer' AND max_tokens_per_hour >= 1 AND max_tokens_per_hour <= 9007199254740991));
ALTER TABLE projects ADD COLUMN max_spend_usd_per_day REAL
    CHECK (max_spend_usd_per_day IS NULL OR (typeof(max_spend_usd_per_day) IN ('integer', 'real') AND max_spend_usd_per_day >= 0.0 AND max_spend_usd_per_day <= 1000000.0));

-- 5. Backfill durable internal `__watermark__` baselines from legacy v4 Codex cumulative_watermark
--    rows (`codex-tu-g<conn_gen>-*`) by selecting the single latest `harness_sessions` row
--    (including unbound rows) for `(seat_id, conn_gen)` at or before `u.observed_at_ms`, then
--    validating non-empty `harness_session_id` and `closed_at` afterward (or using `child_key`
--    directly for child threads). Unresolved samples remain visible without seeding any watermark
--    so reused `conn_gen` across daemon epochs never contaminates another thread (R16/R17 P1).
WITH matched AS (
    SELECT
        u.seat_id,
        u.harness,
        u.model_slug,
        u.child_key,
        u.input_tokens,
        u.output_tokens,
        u.cache_read_tokens,
        u.cache_write_tokens,
        u.estimated_cost_usd,
        u.observed_at,
        u.observed_at_ms,
        (
            SELECT hs2.connection_id
            FROM harness_sessions hs2
            WHERE hs2.seat_id = u.seat_id
              AND u.source_frame_id LIKE ('codex-tu-g' || hs2.conn_gen || '-%')
              AND hs2.created_at_ms <= u.observed_at_ms
            ORDER BY hs2.created_at_ms DESC, hs2.daemon_epoch DESC, hs2.connection_id DESC
            LIMIT 1
        ) AS matched_conn_id
    FROM usage_samples u
    WHERE u.harness = 'codex'
      AND u.accounting_mode = 'cumulative_watermark'
      AND u.harness_turn_id != '__watermark__'
      AND u.source_frame_id LIKE 'codex-tu-g%'
),
resolved AS (
    SELECT
        m.seat_id,
        m.harness,
        m.model_slug,
        m.child_key,
        m.input_tokens,
        m.output_tokens,
        m.cache_read_tokens,
        m.cache_write_tokens,
        m.estimated_cost_usd,
        m.observed_at,
        m.observed_at_ms,
        COALESCE(
            NULLIF(m.child_key, ''),
            CASE
                WHEN hs.harness_session_id IS NOT NULL
                 AND hs.harness_session_id != ''
                 AND (hs.closed_at IS NULL OR julianday(m.observed_at) <= julianday(hs.closed_at))
                THEN hs.harness_session_id
                ELSE NULL
            END,
            ''
        ) AS resolved_tid
    FROM matched m
    LEFT JOIN harness_sessions hs
      ON hs.connection_id = m.matched_conn_id
)
INSERT OR IGNORE INTO usage_samples (
    id, seat_id, harness, model_slug, harness_turn_id, child_key, source_frame_id,
    accounting_mode, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
    estimated_cost_usd, observed_at, observed_at_ms
)
SELECT
    'wm:' || seat_id || ':' || child_key || ':codex-thread-' || resolved_tid || '-cum',
    seat_id,
    harness,
    MAX(model_slug),
    '__watermark__',
    child_key,
    'codex-thread-' || resolved_tid || '-cum',
    'cumulative_watermark',
    MAX(input_tokens),
    MAX(output_tokens),
    MAX(cache_read_tokens),
    MAX(cache_write_tokens),
    MAX(estimated_cost_usd),
    MAX(observed_at),
    MAX(observed_at_ms)
FROM resolved
WHERE resolved_tid != ''
GROUP BY seat_id, child_key, resolved_tid;
