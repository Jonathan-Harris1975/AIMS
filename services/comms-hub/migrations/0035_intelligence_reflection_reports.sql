PRAGMA foreign_keys = ON;

-- Aggregate weekly reflection only. It contains no message bodies, addresses,
-- contact identifiers, model prompts or provider metadata.
CREATE TABLE IF NOT EXISTS comms_hub_intelligence_reflection_reports (
  report_id TEXT PRIMARY KEY,
  week_key TEXT NOT NULL UNIQUE,
  period_from TEXT NOT NULL,
  period_to TEXT NOT NULL,
  generated_at TEXT NOT NULL,
  report_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_comms_hub_intelligence_reflection_age
  ON comms_hub_intelligence_reflection_reports(generated_at);

INSERT OR IGNORE INTO comms_hub_retention_policies (
  id, policy_key, channel, retain_days, action, legal_hold_tag, active,
  created_by, created_at, updated_at
) VALUES (
  'ret_intelligence_reflection_365', 'intelligence_reflection_365', 'any', 365, 'delete',
  NULL, 1, 'migration:0035', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
);
