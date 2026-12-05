-- Legacy deadlines were synthesized by the app. They have no vendor provenance.
DROP INDEX idx_approvals_pending_seat;
ALTER TABLE approvals DROP COLUMN expires_at;
ALTER TABLE approvals DROP COLUMN expires_at_ms;
ALTER TABLE approvals ADD COLUMN expires_at TEXT;
ALTER TABLE approvals ADD COLUMN expires_at_ms INTEGER CHECK (expires_at_ms >= 0);
CREATE INDEX idx_approvals_pending_seat ON approvals (seat_id, decision_state, expires_at_ms);
