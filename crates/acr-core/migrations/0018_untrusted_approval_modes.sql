ALTER TABLE projects ADD COLUMN repo_trust_identity TEXT;
ALTER TABLE harness_sessions ADD COLUMN approval_cutoff INTEGER NOT NULL DEFAULT 0 CHECK (approval_cutoff IN (0, 1));

-- Historic placeholders never represented a completed workspace review.
UPDATE projects SET repo_trust_hash = NULL
WHERE repo_trust_hash IS NOT NULL AND (
    substr(repo_trust_hash, 1, 8) <> 'acr-be4:' OR length(repo_trust_hash) <> 72
    OR substr(repo_trust_hash, 9) GLOB '*[^0-9a-f]*'
);

CREATE TABLE seat_approval_mode_audit (
    id INTEGER PRIMARY KEY,
    seat_id TEXT NOT NULL,
    previous_mode TEXT NOT NULL,
    approval_mode TEXT NOT NULL,
    reason TEXT NOT NULL,
    recorded_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

INSERT INTO seat_approval_mode_audit (seat_id, previous_mode, approval_mode, reason)
SELECT s.seat_id, s.approval_mode, 'manual', 'workspace_untrusted'
FROM seat_instances s JOIN projects p ON p.id = s.project_id
WHERE s.approval_mode <> 'manual' AND (p.repo_trust_hash IS NULL OR s.trust_profile = 'untrusted');

UPDATE seat_instances SET approval_mode = 'manual'
WHERE seat_id IN (SELECT seat_id FROM seat_approval_mode_audit);

UPDATE seat_instances SET trust_profile = 'untrusted'
WHERE project_id IN (SELECT id FROM projects WHERE repo_trust_hash IS NULL);
