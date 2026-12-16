-- Content-free, scope-level lesson lifecycle. Supporting evidence is resolved
-- via the existing erasable decision-subject links, never copied into memory.
CREATE TABLE IF NOT EXISTS comms_hub_intelligence_lessons (
  lesson_id TEXT PRIMARY KEY,
  channel TEXT NOT NULL CHECK(channel IN ('chat','email','form','facebook','instagram','youtube','linkedin','x','threads','tiktok','other')),
  intent_code TEXT NOT NULL CHECK(intent_code IN ('general_enquiry','case_study_contribution','podcast_contribution','support_request','commercial_enquiry','complaint','social_engagement','spam','unknown')),
  category TEXT NOT NULL CHECK(category IN ('factual','tone','policy','timing','overreach','underreach')),
  state TEXT NOT NULL CHECK(state IN ('candidate','retired','deleted')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(channel,intent_code,category)
);
-- A retired or deleted scope is a permanent, content-free tombstone. Nothing
-- in this migration allows an instruction to become active or grants sending.
