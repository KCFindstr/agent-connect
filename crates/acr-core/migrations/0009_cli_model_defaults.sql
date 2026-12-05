UPDATE seat_instances
SET model_slug = ''
WHERE project_id = 'proj-starter-guild'
  AND (seat_id, preset_id, harness, model_slug) IN (
    ('seat-claude-lead', 'preset-claude', 'claude_code', 'claude-sonnet-4-5'),
    ('seat-gpt-lead', 'preset-gpt', 'codex', 'gpt-5.4'),
    ('seat-gemini-lead', 'preset-gemini', 'acp', 'gemini-2.5-pro')
  )
  AND NOT EXISTS (
    SELECT 1 FROM harness_sessions hs WHERE hs.seat_id = seat_instances.seat_id
  )
  AND NOT EXISTS (
    SELECT 1 FROM operations op WHERE op.seat_id = seat_instances.seat_id
      AND op.state IN ('accepted', 'cancelling', 'indeterminate', 'completed', 'interrupted')
  );

UPDATE agent_presets
SET model_slug = ''
WHERE (id, harness, model_slug) IN (
  ('preset-claude', 'claude_code', 'claude-sonnet-4-5'),
  ('preset-gpt', 'codex', 'gpt-5.4'),
  ('preset-gemini', 'acp', 'gemini-2.5-pro')
);
