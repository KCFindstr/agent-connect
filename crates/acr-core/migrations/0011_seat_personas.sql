-- The persona each seat wears. A null persona is kept as a row, so its revision keeps counting.
CREATE TABLE IF NOT EXISTS seat_personas (
    seat_id TEXT PRIMARY KEY NOT NULL REFERENCES seat_instances(seat_id) ON DELETE CASCADE,
    persona_json TEXT,
    revision INTEGER NOT NULL CHECK (revision >= 1),
    updated_at TEXT NOT NULL
);

-- The persona revision an agent's conversation already knows about.
CREATE TABLE IF NOT EXISTS persona_deliveries (
    seat_id TEXT NOT NULL REFERENCES seat_instances(seat_id) ON DELETE CASCADE,
    harness_session_id TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision >= 0),
    active INTEGER NOT NULL CHECK (active IN (0, 1)),
    PRIMARY KEY (seat_id, harness_session_id)
);
