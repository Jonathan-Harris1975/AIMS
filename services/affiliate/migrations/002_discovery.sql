-- Machine observations only. Never alter curated course/match/approval records.
CREATE TABLE IF NOT EXISTS affiliate_discovery_programmes (
  campaign_id TEXT PRIMARY KEY,
  advertiser_name TEXT NOT NULL,
  observation_status TEXT NOT NULL CHECK(observation_status IN ('observed_active','not_observed_active')),
  destination_status TEXT NOT NULL CHECK(destination_status IN ('udemy_deep_link_observed','review_required')),
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  snapshot_id TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS affiliate_discovery_books (
  ebook_id INTEGER PRIMARY KEY REFERENCES affiliate_ebooks(ebook_id),
  checked_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 1,
  search_term TEXT NOT NULL,
  visible_items INTEGER NOT NULL,
  candidate_count INTEGER NOT NULL,
  coverage TEXT NOT NULL CHECK(coverage IN ('bounded_first_page','no_search_term'))
);
CREATE TABLE IF NOT EXISTS affiliate_discovery_candidates (
  ebook_id INTEGER NOT NULL REFERENCES affiliate_ebooks(ebook_id),
  campaign_id TEXT NOT NULL REFERENCES affiliate_discovery_programmes(campaign_id),
  catalog_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  title TEXT NOT NULL,
  evidence_terms TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  review_status TEXT NOT NULL DEFAULT 'pending' CHECK(review_status IN ('pending','reviewed','dismissed')),
  PRIMARY KEY(ebook_id,campaign_id,catalog_id,item_id)
);
