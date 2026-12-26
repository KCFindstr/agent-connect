-- Persistent guildhouse room events (speeches, emotes, walks) so users and agents can inspect
-- past room speech history across daemon restarts.
-- Additive: a new table and indexes only.

CREATE TABLE room_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
    kind TEXT NOT NULL CHECK (kind IN ('speak', 'emote', 'move')),
    seat_id TEXT NOT NULL,
    display_name TEXT NOT NULL,
    project_id TEXT NOT NULL,
    text TEXT,
    emotion TEXT,
    emote TEXT,
    target TEXT
);

CREATE INDEX idx_room_events_project_seq ON room_events(project_id, seq DESC);
CREATE INDEX idx_room_events_kind_seq ON room_events(kind, seq DESC);
CREATE INDEX idx_room_events_seat_seq ON room_events(seat_id, seq DESC);
