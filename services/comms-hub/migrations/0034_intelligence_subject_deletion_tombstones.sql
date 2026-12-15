-- Keep opaque subject references whose links were erased so historical backups
-- can be scrubbed again when restored. No address or message content is stored.
CREATE TABLE IF NOT EXISTS comms_hub_intelligence_subject_tombstones (
  subject_type TEXT NOT NULL CHECK(subject_type IN ('comms_contact','comms_conversation','outreach_target','book_feature_opportunity','book_feature_outbox','source_action','source_outcome')),
  subject_ref TEXT NOT NULL CHECK(length(subject_ref) BETWEEN 1 AND 200),
  deleted_at TEXT NOT NULL,
  PRIMARY KEY(subject_type, subject_ref)
);

CREATE TRIGGER IF NOT EXISTS trg_comms_hub_intelligence_tombstone_unlinked_subject
BEFORE DELETE ON comms_hub_decision_subject_links
BEGIN
  INSERT OR IGNORE INTO comms_hub_intelligence_subject_tombstones(subject_type,subject_ref,deleted_at)
  VALUES (OLD.subject_type, OLD.subject_ref, strftime('%Y-%m-%dT%H:%M:%fZ','now'));
END;
