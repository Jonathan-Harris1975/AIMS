-- Phase 1 ledger foundation. Event facts contain only bounded, structured
-- decision data. Person and source references live in a separate erasable map.
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS comms_hub_decision_records (
  decision_id TEXT PRIMARY KEY,
  service_key TEXT NOT NULL CHECK(service_key IN ('comms_hub','outreach')),
  channel TEXT NOT NULL CHECK(channel IN ('chat','email','form','facebook','instagram','youtube','linkedin','x','threads','tiktok','other')),
  intent_code TEXT NOT NULL CHECK(intent_code IN ('general_enquiry','case_study_contribution','podcast_contribution','support_request','commercial_enquiry','complaint','social_engagement','spam','unknown','outreach_pitch','outreach_reply')),
  action_class TEXT NOT NULL CHECK(action_class IN ('held','reviewed','autonomous','outreach_send','outreach_reply')),
  decision_code TEXT NOT NULL,
  risk_band TEXT CHECK(risk_band IN ('low','medium','high','unknown')),
  confidence_band TEXT CHECK(confidence_band IN ('low','medium','high','unknown')),
  policy_version TEXT CHECK(policy_version IS NULL OR length(policy_version) BETWEEN 1 AND 80),
  parameter_version TEXT CHECK(parameter_version IS NULL OR length(parameter_version) BETWEEN 1 AND 80),
  occurred_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_comms_hub_decision_period
  ON comms_hub_decision_records(service_key, channel, occurred_at);

CREATE TABLE IF NOT EXISTS comms_hub_outcome_events (
  outcome_event_id TEXT PRIMARY KEY,
  decision_id TEXT NOT NULL REFERENCES comms_hub_decision_records(decision_id) ON DELETE CASCADE,
  outcome_code TEXT NOT NULL,
  source_class TEXT NOT NULL CHECK(source_class IN ('system','operator','recipient','provider','proxy')),
  trust_level TEXT NOT NULL CHECK(trust_level IN ('authoritative','trusted','proxy','untrusted')),
  occurred_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_comms_hub_outcome_decision_time
  ON comms_hub_outcome_events(decision_id, occurred_at);

CREATE TABLE IF NOT EXISTS comms_hub_attribution_status_events (
  status_event_id TEXT PRIMARY KEY,
  decision_id TEXT NOT NULL REFERENCES comms_hub_decision_records(decision_id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK(status IN ('pending','observed','expired_no_signal','confounded','missing')),
  reason_code TEXT,
  occurred_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_comms_hub_attribution_events_decision_time
  ON comms_hub_attribution_status_events(decision_id, occurred_at);

CREATE TABLE IF NOT EXISTS comms_hub_attribution_projection (
  decision_id TEXT PRIMARY KEY REFERENCES comms_hub_decision_records(decision_id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK(status IN ('pending','observed','expired_no_signal','confounded','missing')),
  due_at TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_comms_hub_attribution_projection_status_due
  ON comms_hub_attribution_projection(status, due_at);

CREATE TABLE IF NOT EXISTS comms_hub_operator_corrections (
  correction_id TEXT PRIMARY KEY,
  decision_id TEXT NOT NULL REFERENCES comms_hub_decision_records(decision_id) ON DELETE CASCADE,
  correction_category TEXT NOT NULL CHECK(correction_category IN ('factual','tone','policy','timing','overreach','underreach')),
  correction_type TEXT NOT NULL CHECK(correction_type IN ('edited','retracted','overridden')),
  actor_role TEXT NOT NULL CHECK(actor_role IN ('admin','reviewer','operator')),
  occurred_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_comms_hub_correction_decision_time
  ON comms_hub_operator_corrections(decision_id, occurred_at);

CREATE TRIGGER IF NOT EXISTS trg_comms_hub_decision_records_immutable_update BEFORE UPDATE ON comms_hub_decision_records BEGIN SELECT RAISE(ABORT, 'comms_hub_decision_records are append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_comms_hub_decision_records_immutable_delete BEFORE DELETE ON comms_hub_decision_records BEGIN SELECT RAISE(ABORT, 'comms_hub_decision_records are append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_comms_hub_outcome_events_immutable_update BEFORE UPDATE ON comms_hub_outcome_events BEGIN SELECT RAISE(ABORT, 'comms_hub_outcome_events are append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_comms_hub_outcome_events_immutable_delete BEFORE DELETE ON comms_hub_outcome_events BEGIN SELECT RAISE(ABORT, 'comms_hub_outcome_events are append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_comms_hub_attribution_events_immutable_update BEFORE UPDATE ON comms_hub_attribution_status_events BEGIN SELECT RAISE(ABORT, 'comms_hub_attribution_status_events are append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_comms_hub_attribution_events_immutable_delete BEFORE DELETE ON comms_hub_attribution_status_events BEGIN SELECT RAISE(ABORT, 'comms_hub_attribution_status_events are append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_comms_hub_operator_corrections_immutable_update BEFORE UPDATE ON comms_hub_operator_corrections BEGIN SELECT RAISE(ABORT, 'comms_hub_operator_corrections are append-only'); END;
CREATE TRIGGER IF NOT EXISTS trg_comms_hub_operator_corrections_immutable_delete BEFORE DELETE ON comms_hub_operator_corrections BEGIN SELECT RAISE(ABORT, 'comms_hub_operator_corrections are append-only'); END;

-- This relation is the only place that keeps a decision linked to a person or
-- source object. It contains IDs only, never addresses or message content, and
-- is deleted on contact/conversation erasure or suppression.
CREATE TABLE IF NOT EXISTS comms_hub_decision_subject_links (
  decision_id TEXT NOT NULL REFERENCES comms_hub_decision_records(decision_id) ON DELETE CASCADE,
  subject_type TEXT NOT NULL CHECK(subject_type IN ('comms_contact','comms_conversation','outreach_target','book_feature_opportunity','book_feature_outbox','source_action','source_outcome')),
  subject_ref TEXT NOT NULL CHECK(length(subject_ref) BETWEEN 1 AND 200),
  created_at TEXT NOT NULL,
  PRIMARY KEY(decision_id, subject_type, subject_ref)
);
CREATE INDEX IF NOT EXISTS idx_comms_hub_decision_subject_ref
  ON comms_hub_decision_subject_links(subject_type, subject_ref);
CREATE UNIQUE INDEX IF NOT EXISTS idx_comms_hub_decision_source_ref
  ON comms_hub_decision_subject_links(subject_type, subject_ref)
  WHERE subject_type IN ('source_action','source_outcome');

-- Suppression removes person-linked decision references atomically with the
-- existing suppression write. Event facts remain content-free and unlinked.
CREATE TRIGGER IF NOT EXISTS trg_comms_hub_intelligence_unlink_suppressed_insert AFTER INSERT ON comms_hub_outreach_suppression BEGIN DELETE FROM comms_hub_decision_subject_links WHERE decision_id IN (SELECT decision_id FROM comms_hub_decision_subject_links WHERE (subject_type = 'comms_contact' AND subject_ref IN (SELECT id FROM comms_hub_contacts WHERE (NEW.email <> '' AND lower(primary_email) = lower(NEW.email)) OR (NEW.domain <> '' AND lower(substr(primary_email, instr(primary_email, '@') + 1)) = lower(NEW.domain)))) OR (subject_type = 'comms_conversation' AND subject_ref IN (SELECT c.id FROM comms_hub_conversations c JOIN comms_hub_contacts p ON p.id = c.contact_id WHERE (NEW.email <> '' AND lower(p.primary_email) = lower(NEW.email)) OR (NEW.domain <> '' AND lower(substr(p.primary_email, instr(p.primary_email, '@') + 1)) = lower(NEW.domain)))) OR (subject_type = 'outreach_target' AND subject_ref IN (SELECT id FROM comms_hub_outreach_targets WHERE (NEW.email <> '' AND lower(email) = lower(NEW.email)) OR (NEW.domain <> '' AND lower(domain) = lower(NEW.domain)))) OR (subject_type = 'book_feature_opportunity' AND subject_ref IN (SELECT op.id FROM book_feature_opportunities op JOIN book_feature_organisations org ON org.id = op.organisation_id WHERE NEW.domain <> '' AND lower(org.official_domain) = lower(NEW.domain))) OR (subject_type = 'book_feature_outbox' AND subject_ref IN (SELECT ob.id FROM book_feature_outbox ob WHERE NEW.email <> '' AND lower(ob.contact_id) = lower(NEW.email)))); END;
