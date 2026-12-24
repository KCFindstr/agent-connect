-- Agent mailbox and Whiteboard notices (GitHub issue #32). Non-essential events (treats, headpats,
-- peer gifts, arcade records) land in the recipient's mailbox and as a notice on the project
-- Whiteboard. Neither ever wakes an agent: agents read the mailbox with `world_read_mailbox`.
-- Additive: two nullable `whiteboard_posts` columns and a new table.

-- A notice post is a `guild` post with these set. Older apps read it as a plain system post.
ALTER TABLE whiteboard_posts ADD COLUMN notice_kind TEXT;
ALTER TABLE whiteboard_posts ADD COLUMN notice_json TEXT
    CHECK (notice_json IS NULL OR (json_valid(notice_json) AND json_type(notice_json) = 'object'));

-- `seq` gives a strict order for keyset pages, even when two items share a timestamp.
CREATE TABLE agent_mailbox_items (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    item_id TEXT NOT NULL UNIQUE,
    seat_id TEXT NOT NULL REFERENCES seat_instances(seat_id) ON DELETE CASCADE,
    project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
    kind TEXT NOT NULL CHECK (length(kind) > 0),
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    metadata_json TEXT NOT NULL DEFAULT '{}'
        CHECK (json_valid(metadata_json) AND json_type(metadata_json) = 'object'),
    -- What the item is about (a treat id for treats), so an undo can retract it.
    source_ref TEXT,
    whiteboard_post_id TEXT REFERENCES whiteboard_posts(post_id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
    read_at TEXT
);
CREATE INDEX idx_agent_mailbox_seat_read_seq ON agent_mailbox_items(seat_id, read_at, seq DESC);
CREATE INDEX idx_agent_mailbox_seat_kind_seq ON agent_mailbox_items(seat_id, kind, seq DESC);
CREATE INDEX idx_agent_mailbox_source_ref ON agent_mailbox_items(source_ref) WHERE source_ref IS NOT NULL;
CREATE INDEX idx_whiteboard_posts_notice ON whiteboard_posts(project_id, notice_kind) WHERE notice_kind IS NOT NULL;
-- Retention pruning walks one seat's items newest first.
CREATE INDEX idx_agent_mailbox_seat_seq ON agent_mailbox_items(seat_id, seq DESC);
-- Deleting a post (undo, project cleanup) finds its mailbox items without a scan.
CREATE INDEX idx_agent_mailbox_post ON agent_mailbox_items(whiteboard_post_id);
-- An undo finds its notice even after retention pruned the mailbox item.
CREATE INDEX idx_whiteboard_posts_notice_source
    ON whiteboard_posts(json_extract(notice_json, '$.metadata.sourceRef')) WHERE notice_kind IS NOT NULL;
