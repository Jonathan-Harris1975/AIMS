PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS comms_hub_decision_records (
  id TEXT PRIMARY KEY,
  decision_key TEXT NOT NULL UNIQUE,
  service TEXT NOT NULL CHECK(service IN ('comms_hub','outreach_guest_article','outreach_book_feature')),
  conversation_id TEXT,
  contact_id TEXT,
  channel TEXT NOT NULL,
  decision_kind TEXT NOT NULL,
  decision_version TEXT NOT NULL,
  policy_version TEXT,
  intent TEXT NOT NULL,
  proposed_action TEXT NOT NULL CHECK(proposed_action IN ('autonomous_reply','hold','clarify','suppress','review','route','qualify','moderate','operator_reply','outreach_pitch','outreach_follow_up','outreach_reply','outreach_article')),
  confidence REAL CHECK(confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),
  risk REAL CHECK(risk IS NULL OR (risk >= 0 AND risk <= 1)),
  eligible INTEGER NOT NULL CHECK(eligible IN (0,1)),
  hold_reason TEXT,
  feature_snapshot_json TEXT NOT NULL DEFAULT '{}',
  alternative_scores_json TEXT NOT NULL DEFAULT '{}',
  predicted_outcomes_json TEXT NOT NULL DEFAULT '{}',
  gates_evaluated_json TEXT NOT NULL DEFAULT '{}',
  parameter_set_version TEXT,
  prompt_version TEXT,
  model_id TEXT,
  cost_status TEXT NOT NULL DEFAULT 'unknown' CHECK(cost_status IN ('measured','unknown','not_applicable')),
  cost_usd REAL CHECK(cost_usd IS NULL OR cost_usd >= 0),
  cost_provider TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_comms_hub_intelligence_decisions_time
  ON comms_hub_decision_records(created_at, service, channel);
CREATE INDEX IF NOT EXISTS idx_comms_hub_intelligence_decisions_contact
  ON comms_hub_decision_records(contact_id, created_at);
CREATE INDEX IF NOT EXISTS idx_comms_hub_intelligence_decisions_conversation
  ON comms_hub_decision_records(conversation_id, created_at);

CREATE TABLE IF NOT EXISTS comms_hub_outcome_events (
  id TEXT PRIMARY KEY,
  decision_id TEXT NOT NULL REFERENCES comms_hub_decision_records(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL CHECK(event_type IN (
  'held_for_review','auto_sent','human_override','operator_sent','delivery_accepted','delivery_confirmed','delivery_unknown',
    'delivery_deferred','delivery_failed','follow_up_skipped','visitor_continued','visitor_repeated_question',
    'visitor_complaint','visitor_confusion','visitor_frustration','human_requested','resolved',
    'form_offered','converted','social_response','moderation_reversed','reply_received',
    'positive_reply','reply_classified','redirected','out_of_office','guidelines_requested','outline_requested',
    'draft_requested','decline','opt_out','bounce','complaint','article_accepted','published',
    'qualification_passed','qualification_rejected','routing_selected','routing_held','moderation_applied',
    'revision_requested','quality_error','content_published','content_reconciliation_required','attribution_pending','attribution_observed',
    'attribution_expired_no_signal','attribution_confounded'
  )),
  source_type TEXT NOT NULL,
  source_ref_sha256 TEXT NOT NULL,
  trust_class TEXT NOT NULL CHECK(trust_class IN ('system_observed','operator_verified','external_unverified','proxy')),
  attribution_status TEXT NOT NULL CHECK(attribution_status IN ('direct','attributed','unattributed','pending','confounded')),
  outcome_status TEXT NOT NULL CHECK(outcome_status IN ('pending','observed','expired_no_signal','confounded')),
  occurred_at TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  UNIQUE(decision_id, event_type, source_ref_sha256)
);

CREATE INDEX IF NOT EXISTS idx_comms_hub_intelligence_events_time
  ON comms_hub_outcome_events(occurred_at, event_type, outcome_status);
CREATE INDEX IF NOT EXISTS idx_comms_hub_intelligence_events_decision
  ON comms_hub_outcome_events(decision_id, occurred_at);

CREATE TRIGGER IF NOT EXISTS trg_comms_hub_intelligence_decisions_no_update BEFORE UPDATE ON comms_hub_decision_records BEGIN SELECT RAISE(ABORT, 'intelligence decision records are append-only'); END;

CREATE TRIGGER IF NOT EXISTS trg_comms_hub_intelligence_events_no_update BEFORE UPDATE ON comms_hub_outcome_events BEGIN SELECT RAISE(ABORT, 'intelligence outcome events are append-only'); END;

INSERT OR IGNORE INTO comms_hub_retention_policies
  (id, policy_key, channel, retain_days, action, active, created_by, created_at, updated_at)
VALUES
  ('retention-intelligence-ledger-v1', 'intelligence-ledger-v1', 'intelligence_ledger', 365, 'delete', 1,
   'migration-0032', strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now'));
