-- A forward-only checkpoint: legacy rows (NULL chain_sequence) are retained
-- exactly as stored. The legacy anchor is a handover reference, not proof that
-- earlier history is a single verifiable chain.
ALTER TABLE comms_hub_audit_events ADD COLUMN chain_sequence INTEGER;
ALTER TABLE comms_hub_audit_events ADD COLUMN idempotency_fingerprint TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_comms_hub_audit_forward_sequence ON comms_hub_audit_events(chain_sequence) WHERE chain_sequence IS NOT NULL;
CREATE TABLE IF NOT EXISTS comms_hub_audit_forward_head (
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  legacy_anchor_sha256 TEXT,
  started_at TEXT NOT NULL,
  chain_sha256 TEXT,
  chain_sequence INTEGER NOT NULL CHECK(chain_sequence >= 0)
);
INSERT INTO comms_hub_audit_forward_head(singleton,legacy_anchor_sha256,started_at,chain_sha256,chain_sequence)
SELECT 1, anchor, strftime('%Y-%m-%dT%H:%M:%fZ','now'), anchor, 0 FROM (
  SELECT COALESCE(
    (SELECT chain_sha256 FROM comms_hub_audit_events ORDER BY occurred_at DESC,id DESC LIMIT 1),
    (SELECT last_chain_sha256 FROM comms_hub_audit_archive_segments ORDER BY last_occurred_at DESC,id DESC LIMIT 1)
  ) AS anchor
);
-- Fresh receipt identities stay deduplicated when audit payloads are archived.
-- Only opaque identifiers, hashes and receipt time are retained; no raw details.
CREATE TABLE IF NOT EXISTS comms_hub_audit_receipt_dedup (
  id TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  chain_previous_sha256 TEXT,
  chain_sha256 TEXT NOT NULL
);
-- The head check and head advancement are part of the same INSERT statement.
-- Old-runtime writers during rollout are protected too; stale predecessors
-- abort, and successfully admitted events get an explicit append sequence.
CREATE TRIGGER IF NOT EXISTS trg_comms_hub_audit_forward_admit
BEFORE INSERT ON comms_hub_audit_events
WHEN NEW.chain_sequence IS NOT NULL OR (NEW.action='autonomous_reply_sent' AND NEW.idempotency_fingerprint IS NULL) OR NOT EXISTS (
  SELECT 1 FROM comms_hub_audit_forward_head WHERE singleton=1 AND chain_sha256 IS NEW.chain_previous_sha256
)
BEGIN SELECT RAISE(ABORT, 'audit_forward_head_conflict'); END;
CREATE TRIGGER IF NOT EXISTS trg_comms_hub_audit_forward_append
AFTER INSERT ON comms_hub_audit_events BEGIN
  UPDATE comms_hub_audit_events SET chain_sequence=(SELECT chain_sequence+1 FROM comms_hub_audit_forward_head WHERE singleton=1) WHERE id=NEW.id; UPDATE comms_hub_audit_forward_head SET chain_sha256=NEW.chain_sha256,chain_sequence=chain_sequence+1 WHERE singleton=1; INSERT INTO comms_hub_audit_receipt_dedup(id,fingerprint,occurred_at,chain_previous_sha256,chain_sha256) SELECT NEW.id,NEW.idempotency_fingerprint,NEW.occurred_at,NEW.chain_previous_sha256,NEW.chain_sha256 WHERE NEW.idempotency_fingerprint IS NOT NULL; END;
