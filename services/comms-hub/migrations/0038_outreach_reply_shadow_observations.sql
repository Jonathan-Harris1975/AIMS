-- Shadow classifications are not sends, outcomes, or verified labels.
-- Store bounded codes with the erasable inbound message as the sole subject link.
CREATE TABLE IF NOT EXISTS outreach_reply_shadow_observations (
  message_id TEXT PRIMARY KEY REFERENCES comms_hub_messages(id) ON DELETE CASCADE,
  baseline_category TEXT NOT NULL CHECK(baseline_category IN ('positive','guidelines_or_article_request','outline_request','published','revision_request','acknowledgement','question','other')),
  model_category TEXT CHECK(model_category IN ('interested','conditional_interest','wants_guidelines','wants_outline','wants_full_draft','different_angle','redirect','pricing_or_sponsorship','polite_decline','hard_decline','question','acknowledgement','published_notice','revision_request','ambiguous')),
  raw_confidence REAL CHECK(raw_confidence BETWEEN 0 AND 1),
  status TEXT NOT NULL CHECK(status IN ('observed','unavailable','invalid')),
  comparison TEXT NOT NULL CHECK(comparison IN ('agreement','disagreement','not_measured')),
  observed_at TEXT NOT NULL,
  CHECK((status='observed' AND model_category IS NOT NULL AND raw_confidence IS NOT NULL AND comparison<>'not_measured')
     OR (status<>'observed' AND model_category IS NULL AND raw_confidence IS NULL AND comparison='not_measured'))
);
CREATE INDEX IF NOT EXISTS idx_outreach_reply_shadow_period ON outreach_reply_shadow_observations(observed_at);
-- Suppression removes observations atomically; the same predicate is checked
-- on insertion so a late model result cannot recreate a suppressed record.
CREATE TRIGGER IF NOT EXISTS trg_outreach_reply_shadow_suppression_insert
AFTER INSERT ON comms_hub_outreach_suppression BEGIN
  DELETE FROM outreach_reply_shadow_observations WHERE message_id IN (
    SELECT m.id FROM comms_hub_messages m
    JOIN comms_hub_outreach_targets t ON t.conversation_id=m.conversation_id
    WHERE (NEW.email<>'' AND lower(t.email)=lower(NEW.email))
       OR (NEW.domain<>'' AND lower(t.domain)=lower(NEW.domain))
  ); END;
CREATE TRIGGER IF NOT EXISTS trg_outreach_reply_shadow_suppression_update
AFTER UPDATE ON comms_hub_outreach_suppression BEGIN
  DELETE FROM outreach_reply_shadow_observations WHERE message_id IN (
    SELECT m.id FROM comms_hub_messages m
    JOIN comms_hub_outreach_targets t ON t.conversation_id=m.conversation_id
    WHERE (NEW.email<>'' AND lower(t.email)=lower(NEW.email))
       OR (NEW.domain<>'' AND lower(t.domain)=lower(NEW.domain))
  ); END;
CREATE TRIGGER IF NOT EXISTS trg_outreach_reply_shadow_target_deleted
AFTER DELETE ON comms_hub_outreach_targets BEGIN
  DELETE FROM outreach_reply_shadow_observations WHERE message_id IN (
    SELECT id FROM comms_hub_messages WHERE conversation_id=OLD.conversation_id
  ); END;
