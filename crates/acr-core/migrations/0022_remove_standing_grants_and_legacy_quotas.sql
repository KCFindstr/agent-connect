DROP TABLE standing_grants;

DELETE FROM account_quotas
WHERE provider = 'openai-codex' AND limit_bucket GLOB 'by_id:*';
