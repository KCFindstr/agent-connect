-- A peer message to another project continues the sender's chain in a bridge root owned by the
-- target project. `origin_root_id` names the chain family, so every hop between the same two
-- projects reuses one root per project and stopping it stops that side of the conversation.
-- No foreign key: deleting the origin's project must never be blocked by another project's chain.
ALTER TABLE causal_roots ADD COLUMN origin_root_id TEXT;
CREATE INDEX idx_causal_roots_origin ON causal_roots(origin_root_id, project_id) WHERE origin_root_id IS NOT NULL;
