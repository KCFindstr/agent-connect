ALTER TABLE operations ADD COLUMN queue_revision INTEGER NOT NULL DEFAULT 1;
ALTER TABLE operations ADD COLUMN queue_priority INTEGER NOT NULL DEFAULT 0;
ALTER TABLE operations ADD COLUMN queue_claimed_epoch INTEGER;
ALTER TABLE operations ADD COLUMN admission_queue_position INTEGER;
ALTER TABLE operations ADD COLUMN stop_request_id TEXT;

CREATE INDEX operations_prompt_queue ON operations(seat_id, queue_priority, created_at_ms)
WHERE state = 'queued' AND kind = 'user_prompt';

ALTER TABLE projects ADD COLUMN file_search_path TEXT;
ALTER TABLE projects ADD COLUMN file_search_identity TEXT;
