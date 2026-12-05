ALTER TABLE operations ADD COLUMN rewound_at TEXT;
ALTER TABLE operations ADD COLUMN rewound_conversation INTEGER NOT NULL DEFAULT 0 CHECK (rewound_conversation IN (0, 1));
ALTER TABLE operations ADD COLUMN checkpoint_uuid TEXT;

CREATE TABLE turn_file_changes (
    operation_id TEXT NOT NULL REFERENCES operations(op_id) ON DELETE CASCADE,
    turn_id TEXT NOT NULL,
    path TEXT NOT NULL,
    metadata_json TEXT NOT NULL CHECK (json_valid(metadata_json)),
    patch TEXT NOT NULL,
    PRIMARY KEY (operation_id, turn_id, path)
);

CREATE INDEX operations_review_order ON operations(seat_id, started_at_ms DESC, op_id DESC)
    WHERE harness_turn_id IS NOT NULL;

CREATE TABLE seat_cli_catalogs (
    seat_id TEXT PRIMARY KEY REFERENCES seat_instances(seat_id) ON DELETE CASCADE,
    trust TEXT NOT NULL,
    cwd TEXT NOT NULL,
    catalog_json TEXT NOT NULL CHECK (json_valid(catalog_json))
);

CREATE TABLE claude_rewind_resume (
    seat_id TEXT PRIMARY KEY REFERENCES seat_instances(seat_id) ON DELETE CASCADE,
    source_session TEXT NOT NULL,
    resume_at TEXT,
    fork_id TEXT NOT NULL
);
