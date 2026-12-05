-- Ordinary time indexes support a bounded newest-first scan.
CREATE INDEX messages_search_order ON messages(created_at_ms, id) WHERE role IN ('user', 'assistant');
CREATE INDEX activity_turn_search_order ON activity_log(created_at_ms, id) WHERE kind = 'turn_completed';
CREATE INDEX whiteboard_search_order ON whiteboard_posts(created_at_ms, post_id);
CREATE INDEX quests_search_order ON whiteboard_tasks(updated_at_ms, task_id);
CREATE INDEX inbox_search_order ON agent_inbox(created_at_ms, id) WHERE kind <> 'mention';
