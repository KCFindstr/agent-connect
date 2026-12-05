ALTER TABLE projects RENAME COLUMN codex_settings_accepted TO project_settings_accepted;

UPDATE seat_notice_receipts
SET receipt_key = json_set(receipt_key, '$[0]', 'project_settings_changed')
WHERE json_extract(receipt_key, '$[0]') = 'codex_project_settings_changed';
