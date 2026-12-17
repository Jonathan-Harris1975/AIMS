-- Redacted result of evaluating the single code-owned 0.86 to 0.88 candidate.
-- NULL is missing evidence. Inherits the existing decision row's retention and erasure.
ALTER TABLE comms_hub_decision_records ADD COLUMN confidence_candidate_decision TEXT
  CHECK(confidence_candidate_decision IS NULL OR confidence_candidate_decision IN ('v1_keep','v1_hold'));
