ALTER TABLE projects ADD COLUMN agent_wakes INTEGER NOT NULL DEFAULT 1 CHECK (agent_wakes IN (0, 1));
ALTER TABLE projects ADD COLUMN agent_turns_per_minute INTEGER DEFAULT 10 CHECK (agent_turns_per_minute BETWEEN 1 AND 120);
ALTER TABLE operations ADD COLUMN causal_depth INTEGER NOT NULL DEFAULT 0;
DROP TABLE wake_debounce_slots;
DROP TABLE cross_project_grants;
ALTER TABLE causal_roots DROP COLUMN wakes_used;
ALTER TABLE causal_roots DROP COLUMN max_wakes;
ALTER TABLE causal_roots ADD COLUMN project_id TEXT REFERENCES projects(id) ON DELETE CASCADE;
ALTER TABLE causal_roots ADD COLUMN starter_kind TEXT NOT NULL DEFAULT 'human';
ALTER TABLE causal_roots ADD COLUMN starter_seat_id TEXT;
ALTER TABLE causal_roots ADD COLUMN device_label TEXT;
ALTER TABLE causal_roots ADD COLUMN preview TEXT;
ALTER TABLE causal_roots ADD COLUMN turns INTEGER NOT NULL DEFAULT 0;
ALTER TABLE causal_roots ADD COLUMN last_turn_ms INTEGER;
ALTER TABLE causal_roots ADD COLUMN activity_ms INTEGER NOT NULL DEFAULT 0;
ALTER TABLE causal_roots ADD COLUMN stopped_at_ms INTEGER;
ALTER TABLE causal_roots ADD COLUMN announced_at_ms INTEGER;

UPDATE causal_roots SET
    project_id = (SELECT project_id FROM operations WHERE root_causal_id = root_id ORDER BY created_at_ms LIMIT 1),
    activity_ms = created_at_ms;
CREATE INDEX idx_chain_activity ON causal_roots(activity_ms DESC, root_id DESC);

CREATE TABLE chain_seats (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    root_id TEXT NOT NULL REFERENCES causal_roots(root_id) ON DELETE CASCADE,
    seat_id TEXT NOT NULL,
    UNIQUE(root_id, seat_id)
);

CREATE TABLE agent_inbox (
    id TEXT PRIMARY KEY,
    target_seat_id TEXT NOT NULL REFERENCES seat_instances(seat_id) ON DELETE CASCADE,
    from_seat_id TEXT REFERENCES seat_instances(seat_id) ON DELETE SET NULL,
    sender_name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('notify', 'ask', 'handoff', 'mention', 'answer')),
    text TEXT NOT NULL CHECK(length(text) BETWEEN 1 AND 1200),
    post_id TEXT NOT NULL,
    root_id TEXT NOT NULL REFERENCES causal_roots(root_id),
    depth INTEGER NOT NULL CHECK(depth > 0),
    created_at_ms INTEGER NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending', 'steered', 'in_next_turn', 'woke', 'read_on_board', 'dropped')),
    delivered_at_ms INTEGER,
    delivered_op_id TEXT,
    drop_reason TEXT,
    wait_reason TEXT NOT NULL DEFAULT 'debounce',
    next_start_ms INTEGER,
    event_pending INTEGER NOT NULL DEFAULT 1,
    UNIQUE(post_id, target_seat_id)
);
CREATE INDEX idx_inbox_pending ON agent_inbox(target_seat_id, created_at_ms) WHERE state = 'pending';
CREATE INDEX idx_inbox_chain ON agent_inbox(root_id, state, target_seat_id);

CREATE TABLE agent_delivery_seats (
    seat_id TEXT PRIMARY KEY REFERENCES seat_instances(seat_id) ON DELETE CASCADE,
    last_wake_ms INTEGER,
    last_steer_ms INTEGER
);

CREATE TABLE project_wake_buckets (
    project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
    credit INTEGER NOT NULL,
    updated_ms INTEGER NOT NULL
);

UPDATE daemon_meta SET value = json_remove(
    CASE WHEN json_extract(value, '$.wakeDebounceSeconds') = 30
        THEN json_set(value, '$.wakeDebounceSeconds', 5) ELSE value END,
    '$.defaultCausalWakeBudget'
) WHERE key = 'guild_settings' AND json_valid(value);

ALTER TABLE causal_roots ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE causal_roots ADD COLUMN announced_revision INTEGER NOT NULL DEFAULT 0;

CREATE TRIGGER inbox_chain_insert AFTER INSERT ON agent_inbox
BEGIN
    UPDATE causal_roots SET revision = revision + 1, activity_ms = MAX(activity_ms, NEW.created_at_ms)
    WHERE root_id = NEW.root_id;
END;

CREATE TRIGGER inbox_chain_update AFTER UPDATE OF state, wait_reason, next_start_ms ON agent_inbox
BEGIN
    UPDATE agent_inbox SET event_pending = 1 WHERE id = NEW.id AND NEW.state != OLD.state;
    UPDATE causal_roots SET revision = revision + 1, activity_ms = MAX(activity_ms, COALESCE(NEW.delivered_at_ms, 0))
    WHERE root_id = NEW.root_id;
END;

CREATE TABLE chain_milestones (
    root_id TEXT NOT NULL REFERENCES causal_roots(root_id) ON DELETE CASCADE,
    project_id TEXT NOT NULL,
    turns INTEGER NOT NULL,
    PRIMARY KEY(root_id, turns)
);

CREATE TRIGGER inbox_chain_turn AFTER UPDATE OF state ON operations
WHEN NEW.state != OLD.state
BEGIN
    UPDATE causal_roots SET revision = revision + 1,
        activity_ms = MAX(activity_ms, COALESCE(NEW.terminal_at_ms, NEW.created_at_ms)),
        turns = turns + CASE WHEN NEW.kind = 'agent_wake' AND NEW.state = 'accepted' AND OLD.state = 'dispatching' THEN 1 ELSE 0 END,
        last_turn_ms = CASE WHEN NEW.kind = 'agent_wake' AND NEW.state = 'accepted' AND OLD.state = 'dispatching'
            THEN MAX(COALESCE((SELECT MIN(i.delivered_at_ms) FROM agent_inbox i
                WHERE delivered_op_id = NEW.op_id AND state = 'woke'), NEW.created_at_ms),
                      COALESCE(last_turn_ms, 0)) ELSE last_turn_ms END
    WHERE (root_id = NEW.root_causal_id AND revision > 0)
       OR root_id IN (SELECT root_id FROM agent_inbox WHERE delivered_op_id = NEW.op_id);
    INSERT OR IGNORE INTO chain_milestones (root_id, project_id, turns)
    SELECT root_id, project_id, turns FROM causal_roots
    WHERE root_id = NEW.root_causal_id AND project_id IS NOT NULL AND NEW.kind = 'agent_wake'
      AND OLD.state = 'dispatching' AND NEW.state = 'accepted'
      AND (turns = 50 OR (turns > 0 AND turns % 100 = 0));
END;
CREATE INDEX idx_inbox_events ON agent_inbox(event_pending) WHERE event_pending = 1;
CREATE INDEX idx_inbox_op ON agent_inbox(delivered_op_id) WHERE delivered_op_id IS NOT NULL;
