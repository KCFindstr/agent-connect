CREATE TABLE prompt_attachment_blobs (
    sha256 TEXT PRIMARY KEY NOT NULL,
    size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
    created_at_ms INTEGER NOT NULL,
    available INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE prompt_attachments (
    attachment_id TEXT PRIMARY KEY NOT NULL,
    sha256 TEXT NOT NULL REFERENCES prompt_attachment_blobs(sha256) ON DELETE CASCADE,
    owner TEXT NOT NULL,
    name TEXT NOT NULL,
    mime TEXT NOT NULL,
    kind TEXT NOT NULL,
    width INTEGER,
    height INTEGER,
    created_at TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    used INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX prompt_attachment_digests ON prompt_attachments(sha256);

CREATE TABLE operation_attachments (
    operation_id TEXT NOT NULL REFERENCES operations(op_id) ON DELETE CASCADE,
    attachment_id TEXT NOT NULL REFERENCES prompt_attachments(attachment_id) ON DELETE RESTRICT,
    position INTEGER NOT NULL,
    handed_over TEXT NOT NULL CHECK (handed_over IN ('native', 'path')),
    PRIMARY KEY (operation_id, attachment_id),
    UNIQUE (operation_id, position)
);

CREATE INDEX prompt_attachment_refs ON operation_attachments(attachment_id);

ALTER TABLE operations ADD COLUMN admission_attachments TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(admission_attachments));
