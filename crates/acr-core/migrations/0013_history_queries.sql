ALTER TABLE operations ADD COLUMN project_id TEXT;
ALTER TABLE operations ADD COLUMN started_at TEXT;
ALTER TABLE operations ADD COLUMN started_at_ms INTEGER;
ALTER TABLE operations ADD COLUMN requested_model TEXT;
ALTER TABLE operations ADD COLUMN effort TEXT;
ALTER TABLE operations ADD COLUMN error_code TEXT;
ALTER TABLE usage_samples ADD COLUMN project_id TEXT;
ALTER TABLE approvals ADD COLUMN project_id TEXT;

UPDATE operations SET project_id = (SELECT project_id FROM seat_instances WHERE seat_id = operations.seat_id);
UPDATE usage_samples SET project_id = (SELECT project_id FROM seat_instances WHERE seat_id = usage_samples.seat_id);
UPDATE approvals SET project_id = (SELECT project_id FROM seat_instances WHERE seat_id = approvals.seat_id);

CREATE TRIGGER operations_project_at_admission AFTER INSERT ON operations
WHEN NEW.project_id IS NULL
BEGIN
    UPDATE operations SET project_id = (SELECT project_id FROM seat_instances WHERE seat_id = NEW.seat_id)
    WHERE op_id = NEW.op_id;
END;

CREATE TRIGGER usage_project_at_observation AFTER INSERT ON usage_samples
WHEN NEW.project_id IS NULL
BEGIN
    UPDATE usage_samples SET project_id = (SELECT project_id FROM seat_instances WHERE seat_id = NEW.seat_id)
    WHERE id = NEW.id;
END;

CREATE TRIGGER approval_project_at_request AFTER INSERT ON approvals
WHEN NEW.project_id IS NULL
BEGIN
    UPDATE approvals SET project_id = (SELECT project_id FROM seat_instances WHERE seat_id = NEW.seat_id)
    WHERE approval_id = NEW.approval_id;
END;

CREATE INDEX operations_history ON operations(created_at_ms, op_id);
CREATE INDEX operations_seat_history ON operations(seat_id, created_at_ms, op_id);
CREATE INDEX operations_project_history ON operations(project_id, created_at_ms, op_id);
CREATE INDEX operations_session_turn ON operations(connection_id, harness_turn_id, target_thread_key);
CREATE INDEX usage_history ON usage_samples(observed_at_ms, id) WHERE harness_turn_id != '__watermark__';
CREATE INDEX usage_seat_history ON usage_samples(seat_id, observed_at_ms, id) WHERE harness_turn_id != '__watermark__';
CREATE INDEX usage_project_history ON usage_samples(project_id, observed_at_ms, id) WHERE harness_turn_id != '__watermark__';
CREATE INDEX usage_connection_turn ON usage_samples(connection_id, harness_turn_id, child_key);
CREATE INDEX usage_seat_turn ON usage_samples(seat_id, harness_turn_id, child_key);
CREATE INDEX approvals_history ON approvals(created_at_ms, approval_id);
CREATE INDEX approvals_seat_history ON approvals(seat_id, created_at_ms, approval_id);
CREATE INDEX approvals_project_history ON approvals(project_id, created_at_ms, approval_id);
CREATE INDEX approvals_connection_turn ON approvals(connection_id, turn_id, child_id);
CREATE INDEX approval_history_decisions ON approval_decisions(approval_id, decided_at_ms);
CREATE INDEX chat_operation_history ON chat_entries(operation_id, seq);
CREATE INDEX activity_project_history ON activity_log(project_id);
CREATE INDEX activity_seat_history ON activity_log(seat_id);
CREATE INDEX activity_kind_history ON activity_log(kind);
CREATE INDEX harness_native_history ON harness_sessions(seat_id, harness_session_id, created_at_ms);

CREATE TABLE quota_history (
    history_id INTEGER PRIMARY KEY AUTOINCREMENT,
    provider TEXT NOT NULL,
    account_id TEXT NOT NULL,
    limit_bucket TEXT NOT NULL,
    utilization REAL CHECK (utilization IS NULL OR utilization BETWEEN 0.0 AND 1.0),
    resets_at TEXT,
    observed_at TEXT NOT NULL,
    observed_at_ms INTEGER NOT NULL,
    source TEXT NOT NULL,
    confidence TEXT NOT NULL
);
CREATE INDEX quota_window_history ON quota_history(provider, account_id, limit_bucket, observed_at_ms, history_id);
CREATE INDEX quota_history_retention ON quota_history(observed_at_ms, history_id);

INSERT INTO quota_history (provider, account_id, limit_bucket, utilization, resets_at, observed_at,
                           observed_at_ms, source, confidence)
SELECT provider, account_id, limit_bucket, utilization, resets_at, observed_at,
       observed_at_ms, source, confidence FROM account_quotas
WHERE observed_at_ms >= (unixepoch('now') - 180 * 86400) * 1000;
