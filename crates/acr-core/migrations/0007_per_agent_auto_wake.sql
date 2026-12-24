-- Per-agent auto-wake (docs/design/agent-auto-wakes.md). Each seat gets one optional config in
-- `auto_wake_config_json`. The old guild default and project/seat overrides are resolved field by
-- field (seat, then project, then guild, then default) into that config, then cleared, so an older
-- app opening this database sees auto-wake Off instead of stale schedules. Old columns stay.

ALTER TABLE seat_instances ADD COLUMN auto_wake_config_json TEXT
    CHECK (auto_wake_config_json IS NULL OR (json_valid(auto_wake_config_json) AND json_type(auto_wake_config_json) = 'object'));

-- Last logical cron occurrence the scheduler consumed (fired, skipped or retried), so cron
-- schedules resume from the right occurrence after a restart.
ALTER TABLE agent_delivery_seats ADD COLUMN last_cron_occurrence_ms INTEGER;

WITH guild(g) AS (
    SELECT (SELECT CASE WHEN json_valid(value) AND json_type(value, '$.autoWake') = 'object'
                        THEN value -> '$.autoWake' END
            FROM daemon_meta WHERE key = 'guild_settings')
),
layers AS (
    SELECT s.seat_id, s.autonomy_mode,
           CASE WHEN json_valid(s.auto_wake_json) THEN s.auto_wake_json END AS sw,
           CASE WHEN json_valid(p.auto_wake_json) THEN p.auto_wake_json END AS pw,
           guild.g AS gw
    FROM seat_instances s
    LEFT JOIN projects p ON p.id = s.project_id
    CROSS JOIN guild
),
resolved AS (
    SELECT seat_id, autonomy_mode,
        CASE WHEN json_type(sw, '$.intervalMinutes') IS NOT NULL THEN sw -> '$.intervalMinutes'
             WHEN json_type(pw, '$.intervalMinutes') IS NOT NULL THEN pw -> '$.intervalMinutes'
             WHEN json_type(gw, '$.intervalMinutes') IS NOT NULL THEN gw -> '$.intervalMinutes'
             ELSE 'null' END AS interval_json,
        CASE WHEN json_type(sw, '$.prompt') IS NOT NULL THEN sw -> '$.prompt'
             WHEN json_type(pw, '$.prompt') IS NOT NULL THEN pw -> '$.prompt'
             WHEN json_type(gw, '$.prompt') IS NOT NULL THEN gw -> '$.prompt'
             ELSE '{"kind":"builtin","key":"look_around"}' END AS prompt_json,
        CASE WHEN json_type(sw, '$.audience') IS NOT NULL THEN sw ->> '$.audience'
             WHEN json_type(pw, '$.audience') IS NOT NULL THEN pw ->> '$.audience'
             WHEN json_type(gw, '$.audience') IS NOT NULL THEN gw ->> '$.audience'
             ELSE 'living' END AS audience,
        CASE WHEN json_type(sw, '$.activeHours') IS NOT NULL THEN sw -> '$.activeHours'
             WHEN json_type(pw, '$.activeHours') IS NOT NULL THEN pw -> '$.activeHours'
             WHEN json_type(gw, '$.activeHours') IS NOT NULL THEN gw -> '$.activeHours'
             ELSE 'null' END AS active_hours_json,
        CASE WHEN json_type(sw, '$.skipWhenQuiet') IS NOT NULL THEN sw -> '$.skipWhenQuiet'
             WHEN json_type(pw, '$.skipWhenQuiet') IS NOT NULL THEN pw -> '$.skipWhenQuiet'
             WHEN json_type(gw, '$.skipWhenQuiet') IS NOT NULL THEN gw -> '$.skipWhenQuiet'
             ELSE 'true' END AS skip_json
    FROM layers
)
UPDATE seat_instances
SET auto_wake_config_json = json_object(
        -- Work-focused agents did not wake under the Living audience: keep the config, but Off.
        'enabled', json(CASE WHEN resolved.autonomy_mode = 'work_focused' AND resolved.audience = 'living'
                             THEN 'false' ELSE 'true' END),
        'schedule', json_object('kind', 'interval', 'minutes', json(resolved.interval_json)),
        'prompt', json(resolved.prompt_json),
        'activeHours', json(resolved.active_hours_json),
        'skipWhenQuiet', json(resolved.skip_json))
FROM resolved
WHERE resolved.seat_id = seat_instances.seat_id
  AND json_type(resolved.interval_json) = 'integer'
  AND CAST(resolved.interval_json AS INTEGER) BETWEEN 5 AND 525600;

UPDATE projects SET auto_wake_json = NULL WHERE auto_wake_json IS NOT NULL;
UPDATE seat_instances SET auto_wake_json = NULL WHERE auto_wake_json IS NOT NULL;
UPDATE daemon_meta SET value = json_remove(value, '$.autoWake')
WHERE key = 'guild_settings' AND json_valid(value) AND json_type(value, '$.autoWake') IS NOT NULL;
