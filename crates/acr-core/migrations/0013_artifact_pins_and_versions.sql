-- Artifact pin state and version history (`02f3ab9f` and `bc5f96e6`).
-- Additive: `whiteboard_artifacts` stays immutable; missing pin row means `pinned = 1`;
-- version 1 lives in `whiteboard_artifacts` and versions >= 2 live in `whiteboard_artifact_versions`.

CREATE TABLE IF NOT EXISTS whiteboard_artifact_pins (
    artifact_id TEXT PRIMARY KEY REFERENCES whiteboard_artifacts(artifact_id) ON DELETE CASCADE,
    pinned INTEGER NOT NULL DEFAULT 1 CHECK (pinned IN (0, 1)),
    updated_at TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS whiteboard_artifact_versions (
    artifact_id TEXT NOT NULL REFERENCES whiteboard_artifacts(artifact_id) ON DELETE CASCADE,
    version INTEGER NOT NULL CHECK (version >= 2),
    title TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    byte_size INTEGER NOT NULL CHECK (byte_size >= 0),
    mime_type TEXT NOT NULL,
    provenance_kind TEXT NOT NULL CHECK (provenance_kind IN ('repository', 'generated')),
    generated_producer TEXT,
    source_branch TEXT,
    source_commit_sha TEXT,
    source_rel_path TEXT NOT NULL,
    saved_by_seat_id TEXT REFERENCES seat_instances(seat_id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    PRIMARY KEY (artifact_id, version)
);

CREATE INDEX IF NOT EXISTS idx_whiteboard_artifact_versions_latest
    ON whiteboard_artifact_versions(artifact_id, version DESC);
