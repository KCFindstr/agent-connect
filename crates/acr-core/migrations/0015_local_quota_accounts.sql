-- Fold the synthetic seat aliases and legacy Codex provider reads into the local CLI account.
UPDATE quota_history
SET provider = CASE WHEN provider = 'openai' THEN 'openai-codex' ELSE provider END,
    account_id = 'local'
WHERE (provider = 'openai-codex' AND account_id GLOB 'codex-seat-*')
   OR (provider = 'anthropic' AND account_id GLOB 'claude-seat-*')
   OR (provider = 'openai' AND account_id = 'local' AND source = 'codex.account.rate_limits');

INSERT INTO account_quotas (
    provider, account_id, limit_bucket, utilization, resets_at, resets_at_ms,
    source, observed_at, observed_at_ms, confidence
)
SELECT CASE WHEN provider = 'openai' THEN 'openai-codex' ELSE provider END,
       'local', limit_bucket, utilization, resets_at, resets_at_ms,
       source, observed_at, observed_at_ms, confidence
FROM account_quotas
WHERE (provider = 'openai-codex' AND account_id GLOB 'codex-seat-*')
   OR (provider = 'anthropic' AND account_id GLOB 'claude-seat-*')
   OR (provider = 'openai' AND account_id = 'local' AND source = 'codex.account.rate_limits')
ORDER BY observed_at_ms
ON CONFLICT (provider, account_id, limit_bucket) DO UPDATE SET
    utilization = excluded.utilization,
    resets_at = excluded.resets_at,
    resets_at_ms = excluded.resets_at_ms,
    source = excluded.source,
    observed_at = excluded.observed_at,
    observed_at_ms = excluded.observed_at_ms,
    confidence = excluded.confidence
WHERE excluded.observed_at_ms > account_quotas.observed_at_ms;

DELETE FROM account_quotas
WHERE (provider = 'openai-codex' AND account_id GLOB 'codex-seat-*')
   OR (provider = 'anthropic' AND account_id GLOB 'claude-seat-*')
   OR (provider = 'openai' AND account_id = 'local' AND source = 'codex.account.rate_limits');
