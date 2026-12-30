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
-- Keep 20 live pending observations per book, in addition to reviewed/dismissed
-- records. Rotate the least-recently-seen pending observation atomically on a
-- new insert; retries/upserts do not trigger rotation.
CREATE INDEX IF NOT EXISTS affiliate_discovery_pending_age
  ON affiliate_discovery_candidates(ebook_id,review_status,last_seen_at,first_seen_at);
CREATE TABLE IF NOT EXISTS affiliate_discovery_retention (
  ebook_id INTEGER PRIMARY KEY REFERENCES affiliate_ebooks(ebook_id),
  expired_pending_count INTEGER NOT NULL DEFAULT 0,
  last_expired_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS affiliate_discovery_expirations (
  expiration_id INTEGER PRIMARY KEY AUTOINCREMENT,
  ebook_id INTEGER NOT NULL REFERENCES affiliate_ebooks(ebook_id),
  campaign_id TEXT NOT NULL,
  catalog_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  title TEXT NOT NULL,
  evidence_terms TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  expired_at TEXT NOT NULL,
  reason TEXT NOT NULL CHECK(reason='pending_capacity_rotation')
);
CREATE INDEX IF NOT EXISTS affiliate_discovery_expirations_book
  ON affiliate_discovery_expirations(ebook_id,expiration_id);
CREATE TRIGGER IF NOT EXISTS affiliate_discovery_rotate_pending
AFTER INSERT ON affiliate_discovery_candidates
WHEN NEW.review_status='pending' AND
  (SELECT COUNT(*) FROM affiliate_discovery_candidates WHERE ebook_id=NEW.ebook_id AND review_status='pending')>20
BEGIN
  INSERT INTO affiliate_discovery_expirations
    (ebook_id,campaign_id,catalog_id,item_id,title,evidence_terms,first_seen_at,last_seen_at,expired_at,reason)
    SELECT ebook_id,campaign_id,catalog_id,item_id,title,evidence_terms,first_seen_at,last_seen_at,
      NEW.last_seen_at,'pending_capacity_rotation'
      FROM affiliate_discovery_candidates
      WHERE ebook_id=NEW.ebook_id AND review_status='pending' AND rowid!=NEW.rowid
      ORDER BY last_seen_at,first_seen_at,campaign_id,catalog_id,item_id LIMIT 1;
  DELETE FROM affiliate_discovery_candidates WHERE review_status='pending' AND rowid=(
    SELECT rowid FROM affiliate_discovery_candidates
      WHERE ebook_id=NEW.ebook_id AND review_status='pending' AND rowid!=NEW.rowid
      ORDER BY last_seen_at,first_seen_at,campaign_id,catalog_id,item_id LIMIT 1
  );
  INSERT INTO affiliate_discovery_retention (ebook_id,expired_pending_count,last_expired_at)
    VALUES (NEW.ebook_id,1,NEW.last_seen_at)
    ON CONFLICT(ebook_id) DO UPDATE SET expired_pending_count=expired_pending_count+1,
      last_expired_at=excluded.last_expired_at;
  DELETE FROM affiliate_discovery_expirations WHERE ebook_id=NEW.ebook_id AND expiration_id IN (
    SELECT expiration_id FROM affiliate_discovery_expirations WHERE ebook_id=NEW.ebook_id
    ORDER BY expiration_id DESC LIMIT -1 OFFSET 20
  );
END;
