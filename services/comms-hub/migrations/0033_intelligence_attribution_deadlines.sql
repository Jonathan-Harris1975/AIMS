-- Give existing and future pending attribution a bounded observation window.
-- The transition is performed by the existing daily MAST-owned housekeeping loop.
UPDATE comms_hub_attribution_projection
SET due_at = CASE
  WHEN d.channel = 'chat' THEN datetime(d.occurred_at, '+1 hour')
  WHEN d.action_class = 'held' THEN datetime(d.occurred_at, '+7 days')
  ELSE datetime(d.occurred_at, '+14 days')
END
FROM comms_hub_decision_records d
WHERE d.decision_id = comms_hub_attribution_projection.decision_id
  AND comms_hub_attribution_projection.status = 'pending'
  AND comms_hub_attribution_projection.due_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_comms_hub_attribution_projection_expiry
  ON comms_hub_attribution_projection(status, due_at, decision_id);
