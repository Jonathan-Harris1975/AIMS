-- Additive provider-handoff custody for fresh autonomous sends only.
-- Existing deliveries are neither reclassified nor backfilled.
ALTER TABLE comms_hub_channel_outbound_actions ADD COLUMN autonomous_policy_key TEXT;
ALTER TABLE comms_hub_channel_outbound_actions ADD COLUMN autonomous_draft_id TEXT;
ALTER TABLE comms_hub_social_outbound_actions ADD COLUMN autonomous_policy_key TEXT;
ALTER TABLE comms_hub_social_outbound_actions ADD COLUMN autonomous_draft_id TEXT;
CREATE INDEX IF NOT EXISTS idx_channel_autonomous_policy_window
  ON comms_hub_channel_outbound_actions(autonomous_policy_key,status,updated_at);
CREATE INDEX IF NOT EXISTS idx_social_autonomous_policy_window
  ON comms_hub_social_outbound_actions(autonomous_policy_key,status,updated_at);
