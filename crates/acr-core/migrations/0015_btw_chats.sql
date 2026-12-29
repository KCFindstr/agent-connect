-- Persistent multi-session `/btw` side chats, their entries, and attachment references (`8e33e769`).
-- Purely additive: only new tables and indexes.

CREATE TABLE btw_chats (
    btw_id TEXT PRIMARY KEY NOT NULL,
    seat_id TEXT NOT NULL REFERENCES seat_instances(seat_id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    title TEXT NOT NULL DEFAULT '',
    phase TEXT NOT NULL CHECK (phase IN ('starting', 'streaming', 'completed', 'cancelled', 'failed')),
    turn INTEGER NOT NULL CHECK (turn >= 1),
    forked_from_session INTEGER NOT NULL DEFAULT 0 CHECK (forked_from_session IN (0, 1)),
    error TEXT,
    next_seq INTEGER NOT NULL DEFAULT 0 CHECK (next_seq >= 0),
    created_at TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
    updated_at TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0)
);
CREATE INDEX idx_btw_chats_seat_created ON btw_chats (seat_id, created_at_ms ASC, btw_id ASC);
CREATE INDEX idx_btw_chats_project ON btw_chats (project_id);

CREATE TABLE btw_entries (
    btw_id TEXT NOT NULL REFERENCES btw_chats(btw_id) ON DELETE CASCADE,
    entry_id TEXT NOT NULL,
    turn INTEGER NOT NULL CHECK (turn >= 1),
    seq INTEGER NOT NULL CHECK (seq >= 1),
    entry_json TEXT NOT NULL CHECK (json_valid(entry_json)),
    PRIMARY KEY (btw_id, entry_id)
);
CREATE INDEX idx_btw_entries_order ON btw_entries (btw_id, seq ASC, entry_id ASC);
CREATE INDEX idx_btw_entries_turn ON btw_entries (btw_id, turn);

CREATE TABLE btw_attachments (
    btw_id TEXT NOT NULL REFERENCES btw_chats(btw_id) ON DELETE CASCADE,
    turn INTEGER NOT NULL CHECK (turn >= 1),
    attachment_id TEXT NOT NULL REFERENCES prompt_attachments(attachment_id) ON DELETE RESTRICT,
    position INTEGER NOT NULL CHECK (position >= 0),
    PRIMARY KEY (btw_id, turn, attachment_id),
    UNIQUE (btw_id, turn, position)
);
CREATE INDEX idx_btw_attachments_attachment ON btw_attachments (attachment_id);
