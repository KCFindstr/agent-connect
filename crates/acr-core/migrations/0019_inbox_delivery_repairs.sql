DROP TRIGGER inbox_chain_insert;
DROP TRIGGER inbox_chain_update;
DROP TRIGGER inbox_chain_turn;
DROP INDEX idx_inbox_pending;
DROP INDEX idx_inbox_chain;
ALTER TABLE agent_inbox RENAME TO agent_inbox_previous;

CREATE TABLE agent_inbox (
    id TEXT PRIMARY KEY,
    target_seat_id TEXT NOT NULL REFERENCES seat_instances(seat_id) ON DELETE CASCADE,
    from_seat_id TEXT REFERENCES seat_instances(seat_id) ON DELETE SET NULL,
    sender_name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('notify', 'ask', 'handoff', 'mention', 'answer')),
    text TEXT NOT NULL CHECK(length(text) BETWEEN 1 AND 4000),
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
    steer_rejected INTEGER NOT NULL DEFAULT 0 CHECK(steer_rejected IN (0, 1)),
    UNIQUE(post_id, target_seat_id)
);
CREATE INDEX idx_inbox_pending ON agent_inbox(target_seat_id, created_at_ms) WHERE state = 'pending';
CREATE INDEX idx_inbox_chain ON agent_inbox(root_id, state, target_seat_id);

INSERT INTO agent_inbox (id, target_seat_id, from_seat_id, sender_name, kind, text, post_id, root_id, depth, created_at_ms, state, delivered_at_ms, delivered_op_id, drop_reason, wait_reason, next_start_ms, event_pending, steer_rejected)
SELECT id, target_seat_id, from_seat_id, sender_name, kind, text, post_id, root_id, depth, created_at_ms, state, delivered_at_ms, delivered_op_id,
       drop_reason, CASE WHEN state = 'pending' AND wait_reason = 'next_turn' AND drop_reason = 'steer_not_accepted'
                         AND (SELECT stopped_at_ms IS NULL FROM causal_roots WHERE causal_roots.root_id = agent_inbox_previous.root_id)
                         THEN 'busy' ELSE wait_reason END,
       next_start_ms, event_pending, drop_reason IS 'steer_not_accepted'
FROM agent_inbox_previous;
DROP TABLE agent_inbox_previous;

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

-- BE7 classified folderless projects as untrusted and parked these rows indefinitely.
UPDATE agent_inbox
SET wait_reason = 'busy', next_start_ms = NULL, drop_reason = NULL
WHERE state = 'pending' AND wait_reason = 'next_turn' AND drop_reason = 'project_untrusted'
  AND EXISTS (
      SELECT 1 FROM causal_roots c JOIN projects p ON p.id = c.project_id
      WHERE c.root_id = agent_inbox.root_id AND c.stopped_at_ms IS NULL AND NULLIF(p.repo_path, '') IS NULL
  );
