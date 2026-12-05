ALTER TABLE usage_samples ADD COLUMN actual_model TEXT;
ALTER TABLE usage_samples ADD COLUMN connection_id TEXT REFERENCES harness_sessions(connection_id) ON DELETE SET NULL;
ALTER TABLE usage_samples ADD COLUMN cost_source TEXT GENERATED ALWAYS AS (
    CASE WHEN estimated_cost_usd IS NULL THEN 'none' ELSE 'reported' END
) VIRTUAL;

CREATE TABLE turn_models (
    connection_id TEXT NOT NULL REFERENCES harness_sessions(connection_id) ON DELETE CASCADE,
    target_thread_key TEXT NOT NULL,
    harness_turn_id TEXT NOT NULL,
    actual_model TEXT NOT NULL,
    PRIMARY KEY (connection_id, target_thread_key, harness_turn_id)
);

-- Old Claude amounts were running totals, with generation encoded in the result frame ID.
-- NULL totals leave the last reported amount in place. A drop starts a new process baseline.
WITH candidates AS (
    SELECT id, seat_id, observed_at, observed_at_ms, estimated_cost_usd,
           substr(source_frame_id, 13, instr(substr(source_frame_id, 13), '-') - 1) AS generation,
           rowid AS insertion_order
    FROM usage_samples
    WHERE harness = 'claude_code' AND accounting_mode = 'delta'
      AND estimated_cost_usd IS NOT NULL
      AND estimated_cost_usd <= 1.7976931348623157e308
      AND source_frame_id GLOB 'claude-res-g[0-9]*-*'
      AND substr(source_frame_id, 13 + instr(substr(source_frame_id, 13), '-')) = harness_turn_id
      AND length(harness_turn_id) > 0
),
ordered AS (
    SELECT id, estimated_cost_usd,
           lag(estimated_cost_usd) OVER (
               PARTITION BY seat_id, generation ORDER BY observed_at_ms, julianday(observed_at), insertion_order
           ) AS previous
    FROM candidates
    WHERE generation NOT GLOB '*[^0-9]*' AND substr(generation, 1, 1) BETWEEN '1' AND '9'
      AND julianday(observed_at) IS NOT NULL
),
repaired AS MATERIALIZED (
    SELECT id, CASE
        WHEN previous IS NULL OR estimated_cost_usd < previous THEN estimated_cost_usd
        ELSE estimated_cost_usd - previous
    END AS cost_usd
    FROM ordered
)
UPDATE usage_samples
SET estimated_cost_usd = (SELECT cost_usd FROM repaired WHERE repaired.id = usage_samples.id)
WHERE harness = 'claude_code' AND estimated_cost_usd IS NOT NULL;
