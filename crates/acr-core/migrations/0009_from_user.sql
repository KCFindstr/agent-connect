-- Marks what the user wrote, so agents can tell it from text by other agents. A missing
-- `author_seat_id` / `from_seat_id` does not prove it: deleting a seat also clears those.
-- Additive: older apps leave the default 0, which means "not known to be from the user".
ALTER TABLE whiteboard_posts ADD COLUMN from_user INTEGER NOT NULL DEFAULT 0
    CHECK (from_user IN (0, 1));
ALTER TABLE agent_inbox ADD COLUMN from_user INTEGER NOT NULL DEFAULT 0
    CHECK (from_user IN (0, 1));

-- One dropped live update used to mark every later message of the session as cut. Nothing is cut
-- below 64 KB, so clear the mark on shorter messages of completed turns.
UPDATE chat_entries SET truncated = 0
WHERE truncated = 1 AND status = 'completed'
  AND NOT EXISTS (SELECT 1 FROM messages m
                  WHERE m.id = chat_entries.id AND length(CAST(m.content_md AS BLOB)) >= 65000)
  AND NOT EXISTS (SELECT 1 FROM tool_calls t
                  WHERE t.tool_call_id = chat_entries.id
                    AND (length(CAST(t.input_json AS BLOB)) >= 65000
                         OR length(CAST(t.output_summary AS BLOB)) >= 65000));
