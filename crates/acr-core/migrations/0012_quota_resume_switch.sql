-- Whether the user turned the continuation of a stopped turn off. The row stays, so it can be
-- turned on again.
-- Additive: a column with a default.

ALTER TABLE quota_resumes ADD COLUMN paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1));
