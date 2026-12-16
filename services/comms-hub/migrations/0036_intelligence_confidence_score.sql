-- Exact, bounded pre-action score. Existing decisions remain NULL; no
-- backfill from confidence bands and no claim that a raw score is calibrated.
ALTER TABLE comms_hub_decision_records ADD COLUMN confidence_score REAL
  CHECK(confidence_score IS NULL OR (typeof(confidence_score) IN ('real','integer') AND confidence_score BETWEEN 0 AND 1));
