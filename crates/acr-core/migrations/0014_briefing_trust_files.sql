CREATE TABLE workspace_trust_files (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    approved_hash TEXT NOT NULL,
    relative_path TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    bytes INTEGER NOT NULL CHECK (bytes >= 0),
    PRIMARY KEY (project_id, relative_path)
);
