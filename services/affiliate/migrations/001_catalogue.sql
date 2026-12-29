CREATE TABLE IF NOT EXISTS affiliate_programs (
  provider TEXT PRIMARY KEY,
  network TEXT NOT NULL,
  approval_status TEXT NOT NULL CHECK (approval_status IN ('reported_approved','pending','rejected','active','inactive')),
  programme_id TEXT,
  tracking_url TEXT,
  deep_link_status TEXT NOT NULL DEFAULT 'unverified' CHECK (deep_link_status IN ('unverified','allowed','denied')),
  branded_link_status TEXT NOT NULL DEFAULT 'unverified' CHECK (branded_link_status IN ('unverified','allowed','denied')),
  checked_at TEXT,
  last_error TEXT,
  website_release_enabled INTEGER NOT NULL DEFAULT 0 CHECK (website_release_enabled = 0)
);
CREATE TABLE IF NOT EXISTS affiliate_courses (
  course_id TEXT PRIMARY KEY,
  provider TEXT NOT NULL REFERENCES affiliate_programs(provider),
  canonical_url TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  creator TEXT NOT NULL,
  topic TEXT,
  level TEXT,
  duration TEXT,
  rating REAL CHECK (rating IS NULL OR rating BETWEEN 0 AND 5),
  review_count INTEGER CHECK (review_count IS NULL OR review_count >= 0),
  curriculum TEXT,
  quality_evidence TEXT,
  published_update TEXT,
  limitations TEXT,
  priority TEXT,
  creator_screening TEXT,
  creator_evidence TEXT,
  creator_status TEXT NOT NULL DEFAULT 'pending' CHECK (creator_status IN ('pending','verified_independent','excluded')),
  quality_status TEXT NOT NULL DEFAULT 'pending' CHECK (quality_status IN ('pending','verified','rejected')),
  source_checked_at TEXT,
  availability_status TEXT NOT NULL DEFAULT 'unverified' CHECK (availability_status IN ('unverified','available','unavailable','transient')),
  availability_checked_at TEXT,
  link_status TEXT NOT NULL DEFAULT 'pending' CHECK (link_status IN ('pending','generating','generated','uncertain','rejected')),
  affiliate_url TEXT UNIQUE,
  generated_at TEXT,
  link_error TEXT,
  claim_token TEXT,
  claim_expires_at TEXT,
  attribution_status TEXT NOT NULL DEFAULT 'unverified' CHECK (attribution_status IN ('unverified','verified')),
  branded_url TEXT,
  launch_status TEXT NOT NULL DEFAULT 'hold' CHECK (launch_status = 'hold'),
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS affiliate_courses_link_queue ON affiliate_courses(provider,link_status,course_id);
CREATE TABLE IF NOT EXISTS affiliate_ebooks (
  ebook_id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  book_url TEXT NOT NULL UNIQUE,
  coverage TEXT NOT NULL CHECK (coverage IN ('direct_candidate','supporting_only','research_required')),
  best_course_id TEXT REFERENCES affiliate_courses(course_id),
  best_fit INTEGER CHECK (best_fit IS NULL OR best_fit BETWEEN 0 AND 100),
  remaining_gap TEXT,
  discovery_status TEXT NOT NULL DEFAULT 'pending' CHECK (discovery_status IN ('pending','researched')),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS affiliate_matches (
  ebook_id INTEGER NOT NULL REFERENCES affiliate_ebooks(ebook_id),
  course_id TEXT NOT NULL REFERENCES affiliate_courses(course_id),
  pairing_role TEXT NOT NULL CHECK (pairing_role IN ('primary','alternative','supporting')),
  match_type TEXT NOT NULL CHECK (match_type IN ('direct_candidate','supporting_only')),
  topic_score INTEGER NOT NULL CHECK (topic_score BETWEEN 0 AND 50),
  learning_score INTEGER NOT NULL CHECK (learning_score BETWEEN 0 AND 30),
  audience_score INTEGER NOT NULL CHECK (audience_score BETWEEN 0 AND 20),
  fit_score INTEGER NOT NULL CHECK (fit_score = topic_score + learning_score + audience_score),
  rationale TEXT,
  limitations TEXT,
  source_checked_at TEXT,
  PRIMARY KEY (ebook_id,course_id)
);
CREATE INDEX IF NOT EXISTS affiliate_matches_course ON affiliate_matches(course_id);
CREATE TABLE IF NOT EXISTS affiliate_sync_state (
  state_key TEXT PRIMARY KEY,
  state_value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS affiliate_sync_runs (
  run_id TEXT PRIMARY KEY,
  started_at TEXT NOT NULL,
  completed_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('running','completed','blocked','failed')),
  generated_count INTEGER NOT NULL DEFAULT 0,
  uncertain_count INTEGER NOT NULL DEFAULT 0,
  rejected_count INTEGER NOT NULL DEFAULT 0,
  new_books INTEGER NOT NULL DEFAULT 0,
  reason TEXT
);
CREATE INDEX IF NOT EXISTS affiliate_sync_runs_time ON affiliate_sync_runs(started_at);
